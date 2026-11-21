import {
  PREVIEW_MAX_HEIGHT,
  PREVIEW_SCALES,
  previewRenderScale,
  type Frame,
  type PreviewScale,
} from '../shared/types.ts'
import * as storage from './storage.ts'
import { store } from './store.ts'
import { stampRender } from './frameCompose.ts'
import { renderStamp, stampCurrent, type RenderStamp } from './styleVersion.ts'

/**
 * Persisted dashboard previews: `thumb/<frameId>.jpg` in byte storage,
 * stale-while-revalidate on top.
 *
 * The stored object survives redeploys — which wipe the in-process image
 * cache — so a dashboard never shows blank tiles waiting on Chromium: a
 * possibly-stale thumbnail is served instantly and refreshed in the
 * background. The key is deliberately unversioned; freshness lives in the
 * `written` map (frameId → what the stored thumb was rendered from: the
 * frame's version and what its canvas supplied, styleVersion.ts), and beside
 * each thumbnail in `thumb/<frameId>.ver`, read back once per frame after a
 * restart. Without that sidecar a restart forgot every version, and the
 * first visit to a big canvas re-rendered each frame it showed (the editor's
 * culled frames show these previews, hundreds a page). What a canvas supplies
 * is counted in memory only, so a thumb of a frame that uses tokens or
 * components is of unknown age after a restart, as is one stored before the
 * sidecar existed: served at once and re-rendered in the background, never a
 * blank tile.
 *
 * Beside the card thumbnail a frame has one stored picture per level of the
 * editor's preview pyramid (PREVIEW_SCALES in shared/types.ts): the whole
 * frame at that scale, as WebP, for the canvas to show in place of the live
 * document. Each is rendered when first asked for and kept the same way,
 * with its own stamp; every function here takes the level, and none means
 * the card thumbnail.
 */

/** What all the bookkeeping below is keyed by: a frame's card thumbnail, or
 *  one level of its preview pyramid. */
const slot = (frameId: string, level?: PreviewScale) => (level === undefined ? frameId : `${frameId}@${level}`)

/** what the stored thumb was rendered from: the frame's version and what its canvas
 *  supplied to it (styleVersion.ts); absent = unknown */
const written = new Map<string, RenderStamp>()

/** A finished render: the bytes, and what they were drawn from (the copy of the
 *  frame the render read when it started, and what its canvas supplied then). An
 *  edit landing while it ran makes that older than the frame. */
export interface Picture {
  buf: Buffer
  stamp: RenderStamp
}

/** Whether a picture shows the frame as it is now. */
export function shows(picture: Pick<Picture, 'stamp'>, frame: Frame): boolean {
  return stampCurrent(frame, picture.stamp)
}

/** Fill in a render's stamp from the copy of the frame it read: its version is that
 *  copy's (an edit queued behind the render must leave the bytes stale), and what the
 *  canvas supplied is read now. */
export function stampDrawn(stamp: RenderStamp, source: Frame): RenderStamp {
  stamp.updatedAt = source.updatedAt
  if (source.rendered === undefined) delete stamp.rendered
  else stamp.rendered = source.rendered
  return stampRender(stamp, source)
}
/** in-flight render+persist per frame — concurrent callers share it */
const pending = new Map<string, Promise<Picture>>()
/** background revalidation throttle: an agent saving every few seconds
 *  must not turn each dashboard poll into a Chromium render */
const lastAttempt = new Map<string, number>()
const MIN_REVALIDATE_MS = 30_000
/** frames purged mid-render — a pending create must not re-persist them */
const dead = new Set<string>()

/* storage keys are `<name>.<ext>` with no further dots (storage.ts), so a
   level goes into the extension: thumb/<id>.p25 is the 0.25 picture */
const keyFor = (frameId: string, level?: PreviewScale) =>
  level === undefined ? `thumb/${frameId}.jpg` : `thumb/${frameId}.p${level * 100}`
const versionKeyFor = (frameId: string, level?: PreviewScale) =>
  level === undefined ? `thumb/${frameId}.ver` : `thumb/${frameId}.p${level * 100}ver`
const mimeFor = (level?: PreviewScale) => (level === undefined ? 'image/jpeg' : 'image/webp')

/* The sidecar: the stamp as JSON. Versions of what a canvas supplies are
   counters of this process, so they are not kept: a stamp read back is current
   only when its render used none of them (dependencies: []). A bare number is
   the frame version a thumb was stored under before stamps; its age is unknown. */
const sidecar = ({ updatedAt, rendered, dependencies }: RenderStamp) =>
  Buffer.from(JSON.stringify({ updatedAt, rendered, dependencies }))
function readSidecar(text: string | undefined): RenderStamp | undefined {
  try {
    const read = JSON.parse(text ?? '') as Partial<RenderStamp> | null
    if (!read || typeof read !== 'object' || typeof read.updatedAt !== 'number') return undefined
    const dependencies = Array.isArray(read.dependencies)
      ? read.dependencies.filter((d) => typeof d === 'string')
      : undefined
    return {
      updatedAt: read.updatedAt,
      ...(typeof read.rendered === 'number' ? { rendered: read.rendered } : {}),
      /* none: as the render's own; some: unknown versions, so never current */
      ...(dependencies && dependencies.length === 0
        ? { dependencies, versions: '' }
        : { dependencies: dependencies ?? ['unknown'] }),
    }
  } catch {
    return undefined
  }
}

/** a stamp whose currency can be judged: one this process took, or one read back that used nothing a canvas supplies */
const judged = (stamp: RenderStamp | undefined) => stamp?.versions !== undefined

/* Global bound on concurrent preview renders. Per-frame dedupe caps repeat
   requests but not breadth: a post-restart dashboard of 50 stale canvases
   (or an anonymous crawler walking known frame URLs) would otherwise launch
   50 Chromium pages at once. Excess renders queue, they are not dropped. */
const MAX_CONCURRENT_RENDERS = 3
let active = 0
const waiting: Array<() => void> = []

/* lazy like every other screenshot.ts consumer (dev never pays for
   puppeteer-core until the first render), but single-flight */
let screenshot: Promise<typeof import('./screenshot.ts')> | undefined
const loadScreenshot = () => (screenshot ??= import('./screenshot.ts'))

/** The preview render: card-sized, clipped, cheap — matches what /i/?preview
 *  serves, because this IS what /i/?preview serves. A level of the pyramid
 *  is the whole frame at that scale instead. */
async function render(frame: Frame, stamp: RenderStamp, level?: PreviewScale): Promise<Buffer> {
  if (active >= MAX_CONCURRENT_RENDERS) await new Promise<void>((r) => waiting.push(r))
  active++
  try {
    const { renderFrame } = await loadScreenshot()
    /* the html is read when the render starts, not when it was queued */
    const source = await store.renderSource(frame)
    stampDrawn(stamp, source)
    /* A level of the pyramid is the whole frame, unclipped, at that scale.
       WebP at 90 because the picture stands in for the live document right
       beside live ones: JPEG at 70 rings around every glyph and hairline,
       and WebP at 90 is clean at half the bytes of JPEG at 90 or PNG. */
    if (level !== undefined)
      return await renderFrame(source, previewRenderScale(source, level), { type: 'webp', quality: 90 })
    return await renderFrame(source, Math.min(1, 640 / source.width), {
      type: 'jpeg',
      quality: 70,
      maxHeight: PREVIEW_MAX_HEIGHT,
      /* a dashboard tile can wait; an agent's screenshot should not */
      priority: 'background',
    })
  } finally {
    active--
    waiting.shift()?.()
  }
}

/** Render now, persist, and return the picture. Deduped per frame and level;
 *  rejects on render failure (the caller decides what a failed render means). A
 *  caller that joins a render already running gets that render's stamp, which may
 *  be older than the frame it passed: check with `shows`. */
export function create(frame: Frame, level?: PreviewScale, stamp = renderStamp(frame)): Promise<Picture> {
  const id = slot(frame.id, level)
  const inflight = pending.get(id)
  if (inflight) return inflight
  lastAttempt.set(id, Date.now())
  /* the stamp is filled in as the render reads the frame's HTML (stampDrawn): a change
     landing while it runs leaves the picture stale */
  const p = render(frame, stamp, level).then(async (buf) => {
    /* persist is best-effort: a bucket hiccup must not fail the response
       that only needed the bytes */
    try {
      if (!dead.has(frame.id)) {
        await storage.putObject(keyFor(frame.id, level), buf, mimeFor(level))
        written.set(id, stamp)
        /* purge may have run during the put — its delete can land before
           our write finishes, so re-check and clean up our own orphan */
        if (dead.has(frame.id)) await storage.deleteObject(keyFor(frame.id, level))
        else await storage.putObject(versionKeyFor(frame.id, level), sidecar(stamp), 'text/plain')
      }
    } catch (e) {
      console.error(`thumb persist failed for ${id}:`, e)
    }
    return { buf, stamp }
  })
  pending.set(id, p)
  p.catch(() => {}).finally(() => pending.delete(id))
  return p
}

/** The stored thumbnail, if there is one. When it is stale — or its
 *  freshness is unknown after a restart — a background re-render is kicked
 *  off (throttled, deduped, errors logged and swallowed) and the stored
 *  bytes are returned anyway: stale beats blank. Returns null when nothing
 *  is stored yet. */
export async function getStored(
  frame: Frame,
  level?: PreviewScale,
): Promise<{ buf: Buffer; fresh: boolean; known: boolean } | null> {
  const id = slot(frame.id, level)
  let buf: Buffer | null
  try {
    buf = await storage.getObject(keyFor(frame.id, level))
  } catch (e) {
    console.error(`thumb read failed for ${id}:`, e)
    return null
  }
  if (!buf) {
    /* the map claimed fresh but the object is gone (manual purge, new
       bucket) — forget, so the caller falls through to a live render */
    written.delete(id)
    return null
  }
  const stamp = await recall(frame, level)
  const fresh = stampCurrent(frame, stamp)
  const throttled = Date.now() - (lastAttempt.get(id) ?? 0) < MIN_REVALIDATE_MS
  if (!fresh && !throttled && !pending.has(id))
    create(frame, level).catch((e) => console.error(`thumb revalidate failed for ${id}:`, e))
  /* `known`: what it was rendered from is on record and can be judged (a
     thumbnail of unknown age is not known to be old) */
  return { buf, fresh, known: judged(stamp) }
}

/** What the stored thumb was rendered from. After a restart that is on
 *  storage, not in memory: read once. */
async function recall(frame: Frame, level?: PreviewScale): Promise<RenderStamp | undefined> {
  const id = slot(frame.id, level)
  if (!written.has(id)) {
    const stored = readSidecar((await storage.getObject(versionKeyFor(frame.id, level)).catch(() => null))?.toString())
    if (stored && !written.has(id)) written.set(id, stored)
  }
  return written.get(id)
}

/** What the stored thumb of this frame was rendered from, when that is known and still current. */
export function stampOf(frame: Frame, level?: PreviewScale): RenderStamp | undefined {
  const stamp = written.get(slot(frame.id, level))
  return stampCurrent(frame, stamp) ? stamp : undefined
}

/** Frame (or its whole canvas) is gone — drop the derived object too, so the
 *  thumb folder holds only live frames. Best-effort fire-and-forget. */
export function purge(frameId: string): void {
  dead.add(frameId)
  for (const level of [undefined, ...PREVIEW_SCALES]) {
    written.delete(slot(frameId, level))
    lastAttempt.delete(slot(frameId, level))
    storage.deleteObject(keyFor(frameId, level)).catch(() => {})
    storage.deleteObject(versionKeyFor(frameId, level)).catch(() => {})
  }
}
