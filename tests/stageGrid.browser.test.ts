import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot'
import { fixtureUrl, openBrowser, type TestBrowser } from './browser'
import { GRID_ZOOM_DRIFT } from '../src/lib/stageGrid'
import type { Canvas } from '../shared/types'

/* The stage's pixel grid keeps the period it was painted at while the zoom
   moves (the transform carries the ratio), and gets the exact period once
   the camera rests (stageGrid.ts). */

declare global {
  interface Window {
    seedPages: (canvas: Canvas) => void
  }
}

const canvas: Canvas = {
  id: 'c',
  name: 'Grid',
  pages: [{ id: 'p', name: 'Main' }],
  frames: [
    {
      id: 'f0',
      canvasId: 'c',
      pageId: 'p',
      name: 'Frame',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      html: '<body>grid</body>',
      createdAt: 0,
      updatedAt: 1,
      updatedBy: 'User',
    },
  ],
  createdAt: 0,
  updatedAt: 0,
}

const setViewport = (page: Page, vp: { x: number; y: number; zoom: number }) =>
  page.evaluate(
    `window.testImport('/src/lib/store.ts').then(({ useStore }) => { useStore.getState().setViewport(${JSON.stringify(vp)}) })`,
  )
const grids = (page: Page) =>
  page.evaluate(() => {
    const pixels = document.querySelector<HTMLElement>('[data-pixel-grid="paper"]')
    return {
      pixels: { hidden: pixels?.hidden, size: pixels?.style.backgroundSize, transform: pixels?.style.transform },
    }
  })
const rest = () => new Promise((r) => setTimeout(r, 400))
/** the numbers in a style value (the browser keeps six significant digits) */
const nums = (value: string | undefined) => (value?.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(Number)
const close = (value: string | undefined, expected: number[]) => {
  const got = nums(value)
  expect(got).toHaveLength(expected.length)
  got.forEach((n, i) => expect(n).toBeCloseTo(expected[i]!, 3))
}

describe.skipIf(!findBrowserPath())('the stage pixel grid while zooming', () => {
  let browser: TestBrowser
  let page: Page
  beforeAll(async () => {
    browser = await openBrowser()
    page = await browser.newPage()
    await page.setViewport({ width: 1200, height: 800 })
    await page.goto(fixtureUrl('pages.html'))
    await page.waitForFunction(() => typeof window.seedPages === 'function')
    await page.evaluate((c) => window.seedPages(c), canvas)
    await setViewport(page, { x: 0, y: 0, zoom: 4 })
    await rest()
  }, 60_000)
  afterAll(async () => {
    await page?.close()
    await browser?.close()
  })

  it('paints the pixel grid at the exact zoom at rest', async () => {
    const { pixels } = await grids(page)
    expect(pixels).toMatchObject({ hidden: false, size: '4px 4px', transform: 'translate(-4px, -4px)' })
  }, 30_000)

  it('scales the pixel grid for a zoom step inside the band, and paints it exactly at rest', async () => {
    const zoom = 4 * (1 + (GRID_ZOOM_DRIFT - 1) / 2)
    await setViewport(page, { x: 0, y: 0, zoom })
    const moving = (await grids(page)).pixels
    close(moving.size, [4, 4])
    expect(moving.transform).toContain('scale(')
    close(moving.transform?.replace(/^.*scale/, ''), [zoom / 4])
    await rest()
    const still = (await grids(page)).pixels
    close(still.size, [zoom, zoom])
    expect(still.transform).not.toContain('scale')
  }, 30_000)

  it('paints again when a zoom leaves the band', async () => {
    await setViewport(page, { x: 0, y: 0, zoom: 4 })
    await rest()
    /* zooming out a grid is never shrunk: it is painted one band below */
    await setViewport(page, { x: 0, y: 0, zoom: 3.9 })
    const below = 3.9 / GRID_ZOOM_DRIFT
    close((await grids(page)).pixels.size, [below, below])
    /* zooming in past the band it is painted at the camera's zoom */
    await setViewport(page, { x: 0, y: 0, zoom: 4.8 })
    close((await grids(page)).pixels.size, [4.8, 4.8])
    await rest()
  }, 30_000)

  it('leaves the period alone on a pan', async () => {
    await setViewport(page, { x: 0, y: 0, zoom: 4 })
    await rest()
    await setViewport(page, { x: 10, y: 20, zoom: 4 })
    const { pixels } = await grids(page)
    expect(pixels.size).toBe('4px 4px')
    expect(pixels.transform).toBe('translate(-2px, -4px)')
  }, 30_000)
})
