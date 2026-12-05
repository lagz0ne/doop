import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'

/* Mock only the leaves (Chromium, byte storage) — previews.ts and thumbs.ts
 * run for real, so these tests cover the integrated dispatch: cache → stored
 * thumb → rate limit → render. */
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

import { getImage, primeImage } from '../server/previews.ts'
import * as thumbs from '../server/thumbs.ts'
import { bumpStyle, renderStamp, stampDependencies, tokenDependency, type RenderStamp } from '../server/styleVersion.ts'

let seq = 0
const frame = (over: Partial<Frame> = {}): Frame =>
  ({
    id: `f${seq++}`,
    canvasId: 'c',
    name: 'f',
    x: 0,
    y: 0,
    width: 1280,
    height: 900,
    html: '',
    updatedAt: 1,
    updatedBy: 't',
    ...over,
  }) as Frame

const anon = () => Promise.resolve(false)
const authed = () => Promise.resolve(true)
const req = (over: Partial<Parameters<typeof getImage>[1]> = {}): Parameters<typeof getImage>[1] => ({
  ext: 'jpg',
  scale: 1,
  quality: 90,
  preview: false,
  ip: `ip${seq++}`,
  isAuthenticated: anon,
  ...over,
})

beforeEach(() => {
  mocks.renderFrame.mockReset().mockResolvedValue(Buffer.from('rendered'))
  mocks.putObject.mockReset().mockResolvedValue(undefined)
  mocks.getObject.mockReset().mockResolvedValue(null)
  mocks.deleteObject.mockReset().mockResolvedValue(undefined)
})

describe('getImage', () => {
  it('png?preview does a full png render, never the jpeg thumb path', async () => {
    const r = await getImage(frame(), req({ ext: 'png', preview: true }))
    expect(r.status).toBe('ok')
    expect(mocks.renderFrame).toHaveBeenCalledWith(expect.anything(), 1, expect.objectContaining({ type: 'png' }))
    expect(mocks.getObject).not.toHaveBeenCalled()
    expect(mocks.putObject).not.toHaveBeenCalled()
  })

  it('webp?preview&s= renders that level of the pyramid and persists it', async () => {
    const f = frame()
    const r = await getImage(f, req({ ext: 'webp', preview: true, level: 0.5 }))
    expect(r).toEqual({ status: 'ok', buf: Buffer.from('rendered'), fresh: true })
    expect(mocks.renderFrame).toHaveBeenCalledWith(expect.anything(), 0.5, { type: 'webp', quality: 90 })
    expect(mocks.putObject).toHaveBeenCalledWith(`thumb/${f.id}.p50`, expect.anything(), 'image/webp')
    /* a second request for the level is the cached render; another level is its own */
    await getImage(f, req({ ext: 'webp', preview: true, level: 0.5 }))
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
    await getImage(f, req({ ext: 'webp', preview: true, level: 1 }))
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
  })

  it('refuses a webp that names no level', async () => {
    await expect(getImage(frame(), req({ ext: 'webp', preview: true }))).rejects.toThrow()
  })

  it('jpg?preview renders card-size and persists the thumb', async () => {
    const f = frame()
    const r = await getImage(f, req({ preview: true }))
    expect(r.status).toBe('ok')
    expect(mocks.renderFrame).toHaveBeenCalledWith(
      expect.anything(),
      0.5, // 640 / 1280
      expect.objectContaining({ type: 'jpeg', quality: 70, maxHeight: 1200 }),
    )
    /* the thumb is persisted before the image is answered */
    expect(mocks.putObject).toHaveBeenCalledWith(`thumb/${f.id}.jpg`, expect.anything(), 'image/jpeg')
  })

  it('caches per frame version — one render serves repeat requests, an update re-renders', async () => {
    const f = frame()
    const r = req()
    await getImage(f, r)
    await getImage(f, r)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
    await getImage({ ...f, updatedAt: 2 }, r)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
  })

  it('a change to what the canvas supplies the frame retires the image, though no frame was written', async () => {
    const f = frame({ canvasId: 'restyled' })
    const r = req()
    await getImage(f, r)
    /* the token it names changed value: the frame's updatedAt did not move */
    bumpStyle('restyled', tokenDependency('--ink'))
    await getImage(f, r)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    await getImage(f, r)
    /* a token it does not name, and another canvas's token of the same name, are not its */
    bumpStyle('restyled', tokenDependency('--brand'))
    bumpStyle('elsewhere', tokenDependency('--ink'))
    await getImage(f, r)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
  })

  it('a failed render is not cached — the next request retries', async () => {
    mocks.renderFrame.mockRejectedValueOnce(new Error('chromium died'))
    const f = frame()
    const r = req()
    await expect(getImage(f, r)).rejects.toThrow('chromium died')
    await expect(getImage(f, r)).resolves.toMatchObject({ status: 'ok' })
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
  })

  it('meters anonymous renders per IP but lets authenticated users through', async () => {
    const ip = 'shared-proxy-ip'
    for (let i = 0; i < 12; i++) {
      expect((await getImage(frame(), req({ ip }))).status).toBe('ok')
    }
    expect((await getImage(frame(), req({ ip }))).status).toBe('rate-limited')
    expect((await getImage(frame(), req({ ip, isAuthenticated: authed }))).status).toBe('ok')
  })

  it('serves a stored thumb without consuming render budget', async () => {
    const ip = 'exhausted-ip'
    for (let i = 0; i < 12; i++) await getImage(frame(), req({ ip }))
    mocks.getObject.mockResolvedValue(Buffer.from('stored'))
    const r = await getImage(frame(), req({ ip, preview: true }))
    expect(r.status).toBe('ok')
    expect(r.status === 'ok' && r.buf.toString()).toBe('stored')
  })

  it('a request for the current version that joins a render of an older one waits for a render of its own', async () => {
    /* the background drawing (server/prerender.ts) started on version 1; the frame was edited while it
       ran, and the canvas asked for version 2. The older picture is no answer to that URL: the canvas
       keeps it until the next edit. */
    const finish: Array<(b: Buffer) => void> = []
    mocks.renderFrame.mockImplementation(() => new Promise<Buffer>((r) => finish.push(r)))
    const f = frame({ html: '<p>one</p>' })
    const background = thumbs.create(f, 0.25, undefined, 'background')
    await new Promise((r) => setImmediate(r))
    Object.assign(f, { html: '<p>two</p>', updatedAt: 2 })
    const asked = getImage(f, req({ ext: 'webp', preview: true, level: 0.25, version: 2, isAuthenticated: authed }))
    await new Promise((r) => setImmediate(r))
    finish[0]!(Buffer.from('of one'))
    await background
    await new Promise((r) => setImmediate(r))
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    finish[1]!(Buffer.from('of two'))
    expect(await asked).toEqual({ status: 'ok', buf: Buffer.from('of two'), fresh: true })
  })

  it('does not wait for another render when the frame moved past the version asked for', async () => {
    const finish: Array<(b: Buffer) => void> = []
    mocks.renderFrame.mockImplementation(() => new Promise<Buffer>((r) => finish.push(r)))
    const f = frame({ html: '<p>one</p>' })
    const background = thumbs.create(f, 0.25, undefined, 'background')
    await new Promise((r) => setImmediate(r))
    Object.assign(f, { html: '<p>two</p>', updatedAt: 2 })
    const asked = getImage(f, req({ ext: 'webp', preview: true, level: 0.25, version: 2, isAuthenticated: authed }))
    await new Promise((r) => setImmediate(r))
    /* version 3 lands: the canvas will ask for it, so version 2's answer may be what there is */
    Object.assign(f, { html: '<p>three</p>', updatedAt: 3 })
    finish[0]!(Buffer.from('of one'))
    await background
    expect(await asked).toEqual({ status: 'ok', buf: Buffer.from('of one'), fresh: false })
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
  })

  it('primeImage seeds the png cache so the card load after a screenshot is not metered', async () => {
    const ip = 'chatgpt-card-ip'
    for (let i = 0; i < 12; i++) await getImage(frame(), req({ ip }))
    const f = frame()
    primeImage(f, 1, Buffer.from('from-the-tool'), renderStamp(f))
    const png = req({ ip, ext: 'png', scale: 1 })
    const r = await getImage(f, png)
    expect(r.status).toBe('ok')
    expect(r.status === 'ok' && r.buf.toString()).toBe('from-the-tool')
    expect(mocks.renderFrame).toHaveBeenCalledTimes(12)
    /* the prime is per frame version: an edit needs a real render again */
    expect((await getImage({ ...f, updatedAt: 2 }, png)).status).toBe('rate-limited')
  })
})
