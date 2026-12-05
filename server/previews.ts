import { env } from './env.ts'
import type { Frame, PreviewScale } from '../shared/types.ts'
import * as thumbs from './thumbs.ts'
import { store } from './store.ts'
import { renderStamp, stampCurrent, type RenderStamp } from './styleVersion.ts'

/**
 * Everything behind GET /i/<frameId>.<ext> except HTTP: the in-process
 * image cache, the render rate limit, and the dispatch between the three
 * ways an image can be produced (persisted thumbnail, preview render,
 * full-size render). The route stays thin — params, auth callback,
 * headers — and this module stays testable without a server.
 *
 * Freshness model, one layer per lifetime:
 *  - imgCache: per-process, ~minutes. Holds the render *promise*, not the
 *    buffer, so concurrent requests for the same key share one render.
 *    May serve a just-revalidated thumb's previous bytes for up to
 *    IMG_CACHE_MS — accepted, previews only claim minutes-freshness.
 *  - thumbs (previews only): persisted across deploys, stale-while-
 *    revalidate. See thumbs.ts.
 *  - a full-size render is never persisted; it exists for og:image embeds
 *    and downloads, and is only ever cached here.
 */

/* `stamp`: the frame's own version and what its canvas supplied to the render
   (styleVersion.ts), so a change to a token it names or to a component it uses, which
   writes no frame, still retires the image, and a change to anything else does not */
const imgCache = new Map<string, { buf: Promise<Buffer>; stamp: RenderStamp; at: number }>()
const IMG_CACHE_MS = 5 * 60_000
const IMG_CACHE_MAX = 200

/* Renders boot Chromium pages; cached serves and persisted-thumb serves are
   cheap and never metered. The budget is per IP because its purpose is
   anonymous hotlink abuse — authenticated users bypass it (verified by the
   caller, and only checked when the budget is actually exhausted). */
const renderHits = new Map<string, number[]>()
const RENDERS_PER_MIN = env.PREVIEW_RENDERS_PER_MIN

export interface ImageRequest {
  ext: 'png' | 'jpg' | 'webp'
  /** output density, already parsed and fitted (shared/exportScale.ts) */
  scale: number
  quality: number
  /** dashboard-card variant: small, clipped, jpeg, persisted. Only
   *  meaningful for jpg — a png?preview would serve jpeg bytes under an
   *  image/png content-type, so the flag is ignored there. */
  preview: boolean
  /** a layer export: the CSS selector of the element to cut the render to */
  layer?: string
  /** the level of the editor's preview pyramid asked for (?preview&s=):
   *  the whole frame at that scale, persisted like the card thumbnail.
   *  The only thing a webp is. */
  level?: PreviewScale
  /** the frame version the URL names (?v=), if any. The editor's culled
   *  frames ask for the current one and show nothing else until the next
   *  edit, so a thumbnail known to be older is not an answer to them. */
  version?: number
  ip: string
  /** consulted only when the render budget is exhausted */
  isAuthenticated: () => Promise<boolean>
}

/** `fresh`: the bytes were rendered from the frame as it is now (a stored
 *  thumbnail may be served stale while its re-render runs). */
export type ImageResult = { status: 'ok'; buf: Buffer; fresh: boolean } | { status: 'rate-limited' }

/** May reject when the render itself fails — the caller owns the 500. */
export async function getImage(frame: Frame, req: ImageRequest): Promise<ImageResult> {
  const level = req.ext === 'webp' ? req.level : undefined
  if (req.ext === 'webp' && level === undefined) throw new Error('a webp image is a preview level: ?preview&s=')
  const preview = level !== undefined || (req.preview && req.ext === 'jpg')
  const key =
    level !== undefined
      ? `${frame.id}:level:${level}`
      : imageKey(frame.id, req.ext, req.scale, req.ext === 'jpg' ? req.quality : '', preview, req.layer)
  const cached = imgCache.get(key)
  let pending = cached && stampCurrent(frame, cached.stamp) && Date.now() - cached.at < IMG_CACHE_MS ? cached.buf : null

  /* previews first try the persisted thumbnail: survives redeploys, serves
     instantly even when stale (thumbs revalidates in the background), and
     costs no Chromium boot — so it isn't metered either */
  let fresh = true
  /* A render reads the frame when it starts, and one already running is
     shared: an edit landing meanwhile leaves its bytes a version behind.
     They are still the best picture there is, but neither fresh (the route
     would pin them for good under the new version) nor kept as this one. */
  const current = (rendering: Promise<thumbs.Picture>, again = true): Promise<Buffer> =>
    rendering.then((picture) => {
      const entry = imgCache.get(key)
      if (!thumbs.shows(picture, frame)) {
        /* It joined a render of an older version (the background drawing, server/prerender.ts,
           or a request before the edit). The URL names the frame's version and the canvas keeps
           its answer until the next edit, so while the frame is still at that version, draw it:
           the next render reads the html as it is when it starts. */
        if (again && req.version === frame.updatedAt) return current(thumbs.create(frame, level), false)
        fresh = false
        if (entry?.buf === pending) imgCache.delete(key)
        /* a render this request joined was stamped by whoever started it */
      } else if (entry?.buf === pending) entry.stamp = picture.stamp
      return picture.buf
    })
  if (!pending && preview) {
    const stored = await thumbs.getStored(frame, level)
    /* A request for exactly this version, answered from a thumbnail on record
       as older, would pin the old picture on a frame that shows it until its
       next edit: that one waits for the render instead (deduped and capped in
       thumbs.ts; metered like any render, and served stale when over budget).
       Everything else gets the stored bytes at once, stale or not. */
    const mustRender =
      !!stored &&
      !stored.fresh &&
      stored.known &&
      req.version === frame.updatedAt &&
      (await consumeRenderBudget(req.ip, req.isAuthenticated))
    if (mustRender) {
      const stamp = renderStamp(frame)
      pending = current(thumbs.create(frame, level, stamp))
      remember(key, pending, stamp)
    } else if (stored) {
      pending = Promise.resolve(stored.buf)
      fresh = stored.fresh
      /* stale bytes are not remembered: the next request should find the
         re-render, not five more minutes of the old picture */
      if (fresh) remember(key, pending, thumbs.stampOf(frame, level) ?? renderStamp(frame))
    }
  }

  if (!pending) {
    if (!(await consumeRenderBudget(req.ip, req.isAuthenticated))) return { status: 'rate-limited' }
    /* what the render is supplied is known once it reads the frame's HTML: until then the
       stamp is the frame's version alone */
    const stamp = renderStamp(frame)
    pending = preview
      ? /* renders AND persists — the next cold start serves from storage */
        current(thumbs.create(frame, level, stamp))
      : loadScreenshot().then(async ({ renderFrame }) => {
          const source = await store.renderSource(frame)
          thumbs.stampDrawn(stamp, source)
          return renderFrame(source, req.scale, {
            type: req.ext === 'jpg' ? 'jpeg' : 'png',
            quality: req.quality,
            layer: req.layer,
          })
        })
    remember(key, pending, stamp)
  }

  return { status: 'ok', buf: await pending, fresh }
}

function imageKey(
  id: string,
  ext: 'png' | 'jpg' | 'webp',
  scale: number,
  quality: number | '',
  preview: boolean,
  layer = '',
): string {
  return `${id}:${ext}:${scale}:${quality}:${preview ? 'p' : ''}:${layer}`
}

/** Seeds the cache with a render another path already paid for. The MCP
 *  screenshot tool renders through `renderFrame` directly, and the ChatGPT
 *  preview card loads `/i/<id>.png` right after it from a cookie-less sandbox
 *  iframe — anonymous, so metered. Priming turns that load into a free
 *  cached serve instead of a second render against the per-IP budget. */
export function primeImage(frame: Frame, scale: number, png: Buffer, stamp: RenderStamp): void {
  remember(imageKey(frame.id, 'png', scale, '', false), Promise.resolve(png), stamp)
}

function remember(key: string, pending: Promise<Buffer>, stamp: RenderStamp) {
  imgCache.set(key, { buf: pending, stamp, at: Date.now() })
  /* a failed render must not be served for IMG_CACHE_MS — drop it so the
     next request retries */
  pending.catch(() => {
    if (imgCache.get(key)?.buf === pending) imgCache.delete(key)
  })
  if (imgCache.size > IMG_CACHE_MAX) {
    const oldest = [...imgCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) imgCache.delete(oldest[0])
  }
}

async function consumeRenderBudget(ip: string, isAuthenticated: () => Promise<boolean>): Promise<boolean> {
  const now = Date.now()
  const hits = (renderHits.get(ip) ?? []).filter((t) => now - t < 60_000)
  if (hits.length >= RENDERS_PER_MIN) return isAuthenticated()
  hits.push(now)
  renderHits.set(ip, hits)
  return true
}

/* lazy so dev never pays for puppeteer-core until the first render;
   single-flight because concurrent import() of one module can serialize */
let screenshot: Promise<typeof import('./screenshot.ts')> | undefined
const loadScreenshot = () => (screenshot ??= import('./screenshot.ts'))
