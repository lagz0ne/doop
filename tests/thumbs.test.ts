import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'

/* Deferred renders so tests control when Chromium "finishes" */
const mocks = vi.hoisted(() => ({
  renderFrame: vi.fn(),
  putObject: vi.fn(),
  getObject: vi.fn(),
  deleteObject: vi.fn(),
}))

vi.mock('../server/screenshot.ts', () => ({ renderFrame: mocks.renderFrame }))
/* what a render is supplied by its canvas is read off the store; here every frame names one token */
vi.mock('../server/frameCompose.ts', () => ({
  stampRender: (stamp: RenderStamp, source: Frame) =>
    stampDependencies(source.canvasId, stamp, [tokenDependency('--ink')]),
}))
vi.mock('../server/storage.ts', () => ({
  putObject: mocks.putObject,
  getObject: mocks.getObject,
  deleteObject: mocks.deleteObject,
}))

import * as thumbs from '../server/thumbs.ts'
import { bumpStyle, stampDependencies, tokenDependency, type RenderStamp } from '../server/styleVersion.ts'

const frame = (id: string): Frame =>
  ({
    id,
    canvasId: 'c',
    name: id,
    x: 0,
    y: 0,
    width: 1280,
    height: 900,
    html: '',
    updatedAt: 1,
    updatedBy: 't',
  }) as Frame

function deferredRenders() {
  const resolvers: Array<(b: Buffer) => void> = []
  mocks.renderFrame.mockImplementation(() => new Promise<Buffer>((r) => resolvers.push(r)))
  return resolvers
}

/* thumbs sets no timers and every mock here answers in promise callbacks, so one turn of the event loop
   runs all the work started so far: a count read after it is final, not a guess */
const tick = () => new Promise((r) => setImmediate(r))

/** what was last written to a sidecar, read back as JSON */
const sidecarOf = (key: string) =>
  JSON.parse(
    String((mocks.putObject.mock.calls.filter((c) => c[0] === key).at(-1)?.[1] as Buffer | undefined) ?? 'null'),
  ) as {
    updatedAt: number
    dependencies?: string[]
    design?: string
  } | null

beforeEach(() => {
  mocks.renderFrame.mockReset()
  mocks.putObject.mockReset().mockResolvedValue(undefined)
  mocks.getObject.mockReset().mockResolvedValue(null)
  mocks.deleteObject.mockReset().mockResolvedValue(undefined)
})

describe('thumbs', () => {
  it('bounds concurrent renders globally — breadth across frames cannot fan out unbounded', async () => {
    const resolvers = deferredRenders()
    const all = Array.from({ length: 10 }, (_, i) => thumbs.create(frame(`cap-${i}`)))
    await tick()
    expect(mocks.renderFrame).toHaveBeenCalledTimes(3)

    /* finishing one admits exactly one waiter — never a burst */
    resolvers[0]!(Buffer.from('x'))
    await tick()
    expect(mocks.renderFrame).toHaveBeenCalledTimes(4)

    for (let i = 1; i < 10; i++) {
      resolvers[i]?.(Buffer.from('x'))
      await tick()
    }
    await Promise.all(all)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(10)
  })

  it('does not persist a thumb for a frame purged mid-render', async () => {
    const resolvers = deferredRenders()
    const p = thumbs.create(frame('purged-mid-render'))
    await tick()
    thumbs.purge('purged-mid-render')
    resolvers[0]!(Buffer.from('late'))
    await p
    await tick()
    expect(mocks.putObject).not.toHaveBeenCalled()
  })

  it('deletes its own write when purge lands during the put', async () => {
    const resolvers = deferredRenders()
    let finishPut!: () => void
    mocks.putObject.mockImplementation(() => new Promise<void>((r) => (finishPut = r)))
    const p = thumbs.create(frame('purged-during-put'))
    await tick()
    resolvers[0]!(Buffer.from('x'))
    await tick() /* now inside putObject */
    thumbs.purge('purged-during-put')
    finishPut()
    await p
    await tick()
    expect(mocks.deleteObject).toHaveBeenCalledWith('thumb/purged-during-put.jpg')
  })

  it('a stored thumb is stale once what the canvas supplies its frame changes, with no frame written', async () => {
    mocks.renderFrame.mockResolvedValue(Buffer.from('rendered'))
    mocks.getObject.mockResolvedValue(Buffer.from('rendered'))
    const f = { ...frame('restyled-frame'), canvasId: 'restyled' }
    await thumbs.create(f)
    /* past the revalidation throttle */
    const later = Date.now() + 60_000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    await thumbs.getStored(f)
    await tick()
    /* a token the frame does not name changes nothing for it */
    bumpStyle('restyled', tokenDependency('--brand'))
    await thumbs.getStored(f)
    await tick()
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
    bumpStyle('restyled', tokenDependency('--ink'))
    await thumbs.getStored(f)
    await tick()
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    vi.restoreAllMocks()
  })

  it('getStored serves stored bytes and refreshes stale ones in the background, deduped', async () => {
    deferredRenders()
    mocks.getObject.mockResolvedValue(Buffer.from('stale'))
    const f = frame('stale-frame')
    const [a, b] = await Promise.all([thumbs.getStored(f), thumbs.getStored(f)])
    expect(a?.buf.toString()).toBe('stale')
    expect(b?.buf.toString()).toBe('stale')
    expect(a?.fresh).toBe(false)
    await tick()
    /* one background refresh, not one per request (dedupe + throttle) */
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
  })

  it('stores the version beside the thumbnail', async () => {
    mocks.renderFrame.mockResolvedValue(Buffer.from('jpg'))
    await thumbs.create(frame('versioned'))
    expect(mocks.putObject).toHaveBeenCalledWith('thumb/versioned.jpg', Buffer.from('jpg'), 'image/jpeg')
    expect(sidecarOf('thumb/versioned.ver')).toMatchObject({ updatedAt: 1, dependencies: ['token:--ink'] })
  })

  it('records the version the render read, not the one an edit made while it ran', async () => {
    const resolvers = deferredRenders()
    const f = frame('edited-mid-render')
    const p = thumbs.create(f, 0.25)
    await tick()
    Object.assign(f, { html: '<p>edited</p>', updatedAt: 2 })
    resolvers[0]!(Buffer.from('of 1'))
    expect((await p).stamp.updatedAt).toBe(1)
    await tick()
    expect(sidecarOf('thumb/edited-mid-render.p25ver')).toMatchObject({ updatedAt: 1 })
    expect(thumbs.shows(await p, f)).toBe(false)
  })

  it('knows a stored thumbnail is current after a restart, and does not render it again', async () => {
    /* nothing in memory for this frame: only storage knows its version */
    mocks.getObject.mockImplementation((key: string) =>
      Promise.resolve(Buffer.from(key.endsWith('.ver') ? '{"updatedAt":1,"dependencies":[]}' : 'kept')),
    )
    const stored = await thumbs.getStored(frame('after-restart'))
    expect(stored).toEqual({ buf: Buffer.from('kept'), fresh: true, known: true })
    await tick()
    expect(mocks.renderFrame).not.toHaveBeenCalled()
  })

  it('reads a sidecar from before stamps (a bare version) as of unknown age', async () => {
    /* the refresh it starts completes: a render left pending holds one of the renderer's
       three places for the rest of the file */
    mocks.renderFrame.mockResolvedValue(Buffer.from('redrawn'))
    mocks.getObject.mockImplementation((key: string) =>
      Promise.resolve(Buffer.from(key.endsWith('.ver') ? '1' : 'legacy')),
    )
    const stored = await thumbs.getStored(frame('legacy-sidecar'))
    expect(stored).toEqual({ buf: Buffer.from('legacy'), fresh: false, known: false })
    await tick()
  })

  it('keeps a picture current when the frame only moved, and not when its design or its supplies changed', async () => {
    mocks.renderFrame.mockResolvedValue(Buffer.from('drawn'))
    const f = { ...frame('moved'), canvasId: 'moved', html: '<p>a</p>' }
    const picture = await thumbs.create(f, 0.25)
    mocks.renderFrame.mockClear()
    mocks.getObject.mockImplementation((key: string) => Promise.resolve(key.endsWith('ver') ? null : Buffer.from('b')))
    /* a move, a rename: the version moves on, the design does not */
    Object.assign(f, { x: 400, name: 'renamed', updatedAt: 2 })
    expect(thumbs.shows(picture, f)).toBe(true)
    expect((await thumbs.getStored(f, 0.25))?.fresh).toBe(true)
    /* the new version is recorded, so a restart knows it too */
    expect(sidecarOf('thumb/moved.p25ver')).toMatchObject({ updatedAt: 2, design: picture.stamp.design })
    await tick()
    expect(mocks.renderFrame).not.toHaveBeenCalled()
    /* a resize or an html change is a new design */
    Object.assign(f, { width: 1000, updatedAt: 3 })
    expect(thumbs.shows(picture, f)).toBe(false)
    Object.assign(f, { width: 1280, html: '<p>b</p>', updatedAt: 4 })
    expect(thumbs.shows(picture, f)).toBe(false)
    /* the same design supplied another value of a token it names is another picture */
    Object.assign(f, { html: '<p>a</p>', updatedAt: 5 })
    expect(thumbs.shows(picture, f)).toBe(true)
    bumpStyle('moved', tokenDependency('--ink'))
    expect(thumbs.shows(picture, f)).toBe(false)
  })

  it('re-renders a stored thumbnail whose version is behind the frame', async () => {
    deferredRenders()
    mocks.getObject.mockImplementation((key: string) =>
      Promise.resolve(Buffer.from(key.endsWith('.ver') ? '{"updatedAt":0,"dependencies":[]}' : 'old')),
    )
    const stored = await thumbs.getStored(frame('behind'))
    expect(stored).toEqual({ buf: Buffer.from('old'), fresh: false, known: true })
    await tick()
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
  })

  it('knows a picture from before a restart is old once the frame was edited, though it used a token', async () => {
    /* a token's version is a counter of the process that drew the picture, so after a restart a picture
       that used one is of unknown age while the frame is as it was; once the frame is another design,
       the picture is old whatever the token's value */
    mocks.renderFrame.mockResolvedValue(Buffer.from('redrawn'))
    mocks.getObject.mockImplementation((key: string) =>
      Promise.resolve(
        Buffer.from(key.endsWith('ver') ? '{"updatedAt":1,"dependencies":["token:--ink"],"design":"before"}' : 'kept'),
      ),
    )
    const unchanged = { ...frame('restart-unchanged'), html: '<p>a</p>' }
    expect(await thumbs.getStored(unchanged, 0.25)).toEqual({ buf: Buffer.from('kept'), fresh: false, known: false })
    const edited = { ...frame('restart-edited'), html: '<p>b</p>', updatedAt: 2 }
    expect(await thumbs.getStored(edited, 0.25)).toEqual({ buf: Buffer.from('kept'), fresh: false, known: true })
    await tick()
  })

  /* the editor's preview pyramid: one stored picture per level, beside the
     card thumbnail and independent of it */
  it('renders a pyramid level as the whole frame at that scale, in webp, under its own key', async () => {
    mocks.renderFrame.mockResolvedValue(Buffer.from('webp'))
    await thumbs.create(frame('level'), 0.5)
    expect(mocks.renderFrame).toHaveBeenCalledWith(expect.anything(), 0.5, { type: 'webp', quality: 90 })
    expect(mocks.putObject).toHaveBeenCalledWith('thumb/level.p50', Buffer.from('webp'), 'image/webp')
    expect(sidecarOf('thumb/level.p50ver')).toMatchObject({ updatedAt: 1 })
  })

  it('renders a huge frame below the level it was asked at, within the picture limits', async () => {
    mocks.renderFrame.mockResolvedValue(Buffer.from('webp'))
    await thumbs.create({ ...frame('strip'), width: 40_000, height: 400 }, 1)
    const scale = mocks.renderFrame.mock.calls[0]![1] as number
    expect(scale).toBeCloseTo(0.4) // 16000 px on the long side
  })

  it('keeps each level and the card thumbnail apart: one being current says nothing of another', async () => {
    mocks.renderFrame.mockResolvedValue(Buffer.from('new'))
    const f = frame('apart')
    await thumbs.create(f, 0.25)
    mocks.renderFrame.mockClear()
    mocks.getObject.mockImplementation((key: string) => Promise.resolve(key.endsWith('ver') ? null : Buffer.from('b')))
    expect((await thumbs.getStored(f, 0.25))?.fresh).toBe(true)
    expect((await thumbs.getStored(f, 1))?.fresh).toBe(false)
    expect((await thumbs.getStored(f))?.fresh).toBe(false)
    await tick()
    /* the two that were not current are refreshed, each as itself */
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    expect(mocks.renderFrame).toHaveBeenCalledWith(expect.anything(), 1, { type: 'webp', quality: 90 })
    expect(mocks.renderFrame).toHaveBeenCalledWith(expect.anything(), 0.5, expect.objectContaining({ type: 'jpeg' }))
  })

  it('purges every level with the frame', () => {
    thumbs.purge('gone')
    const deleted = mocks.deleteObject.mock.calls.map((c) => c[0] as string).sort()
    expect(deleted).toEqual(
      [
        'thumb/gone.jpg',
        'thumb/gone.ver',
        ...[25, 50, 100].flatMap((p) => [`thumb/gone.p${p}`, `thumb/gone.p${p}ver`]),
      ].sort(),
    )
  })
})
