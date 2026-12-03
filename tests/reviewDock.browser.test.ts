import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot'
import { openBrowser, type TestBrowser } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

/* The reviewer layout's dock on a desktop (FULL_UI off, wider than md): the
   page picker names the page shown and the faces trigger holds the faces and
   its chevron. Both are toolbar buttons widened past the toolbar's square
   28px; v0.17 moved that square from sm to md, which an sm override no
   longer undid, so both were pinned at 28px and the page's name was cut to
   nothing. */

const dock = '[aria-label="Canvas dock"]'
const PAGE = 'Review notes'

describe.skipIf(!findBrowserPath())('the reviewer dock on a desktop', () => {
  let browser: TestBrowser
  let page: Page
  beforeAll(async () => {
    browser = await openBrowser()
    page = await browser.newPage()
    await page.setViewport({ width: 1280, height: 800 })
    await page.evaluateOnNewDocument(() => localStorage.setItem('doop:full-ui', 'off'))
    await openCanvasPage(page, [canvasFrame({ id: 'f', name: 'Frame', x: 0, y: 0, width: 600, height: 400 })], '', {
      pages: [{ id: 'p1', name: PAGE }],
    })
    await page.waitForSelector(dock)
  }, 60_000)
  afterAll(async () => {
    await page?.close()
    await browser?.close()
  })

  /** the trigger's width, and whether each of its texts shows whole */
  const measure = (label: string) =>
    page.$eval(`${dock} [aria-label="${label}"]`, (el) => ({
      width: el.getBoundingClientRect().width,
      text: [...el.querySelectorAll('span')]
        .filter((span) => span.children.length === 0 && span.textContent)
        .map((span) => ({
          text: span.textContent,
          whole: span.scrollWidth <= span.clientWidth && span.clientWidth > 0,
        })),
    }))

  it('names the page shown, whole, in the page picker', async () => {
    const picker = await measure(`Page: ${PAGE}`)
    expect(picker.text).toEqual([{ text: PAGE, whole: true }])
    expect(picker.width).toBeGreaterThan(80)
  })

  it('gives the faces trigger room for a face and its chevron', async () => {
    const menu = await measure('Comments, people, share and settings')
    /* a 24px face, the gap and the 14px chevron, inside its padding */
    expect(menu.width).toBeGreaterThan(24 + 14)
  })
})
