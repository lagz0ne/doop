import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { roleOf, toolAllowed, useStore, type Viewport } from '../lib/store'
import { usePaper, type Paper } from '../lib/paper'
import { roleAllows } from '../../shared/canvasRole'
import { onViewCommand } from '../lib/viewMenu'
import type { Frame } from '../../shared/types'
import { usePageCanvas, currentPageCanvas, usePageLoading } from '../lib/pages'
import { sendWs } from '../lib/ws'
import { wheelScrollUnder } from '../lib/wheelScroll'
import { throttle } from '../lib/throttle'
import { createPortal, flushSync } from 'react-dom'
import { FrameFailed, FrameSlot, HiddenFrameView } from './FrameView'
import { ErrorBoundary } from './ui/error-boundary'
import { CanvasComments, type CanvasComposeAt } from './CanvasComments'
import { placeComposer } from '../lib/composerPlacement'
import { isCanvasComment, type CanvasComment } from '../../shared/comments'
import { elementIdSelector, isElementId } from '../../shared/elementId'
import { resolveFrameLink } from '../lib/elementLink'
import { openExternal } from '../lib/desktop'
import { canvasPages, framePageId } from '../../shared/pages'
import { FlowOverlay } from './FlowOverlay'
import { PrototypeOverlay } from './PrototypeOverlay'
import { PrototypeAnchorPreview } from './PrototypeAnchorPreview'
import { GhostFrames } from './GhostFrames'
import { Cursors } from './Cursors'
import { FollowFrame } from './FollowFrame'
import {
  agentFollowFrame,
  agentFollowInputsChanged,
  agentFollowKey,
  cameraOnCursor,
  cameraToFollow,
  followedAgent,
} from '../lib/follow'
import { MeasureOverlay } from './MeasureOverlay'
import { SnapGuides } from './SnapGuides'
import { GuideLines, Rulers } from './Rulers'
import { useIsMobile } from '../hooks/use-mobile'
import { isMenuTarget, isTypingTarget, MOD_KEY, pressedKey } from '../lib/keys'
import { cn } from '../lib/utils'
import { commentCursorStyle } from '../lib/commentCursor'
import { gesture } from '../lib/gesture'
import { useTouchHold } from '../lib/touchHold'
import { hasFrameClip, pasteFrameAtScreen } from '../lib/frameClipboard'
import { MenuHint } from './ui/menu'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from './ui/context-menu'
import { Toolbar, ToolbarButton, ToolbarDivider, ToolbarHighlight } from './ui/toolbar'
import { ZoomControls } from './ZoomControls'
import { Tooltip } from './ui/tooltip'
import { Pressable } from './ui/pressable'
import {
  BoxIcon,
  CircleIcon,
  CommentIcon,
  CursorIcon,
  EditModeIcon,
  FrameIcon,
  HandIcon,
  PrototypeModeIcon,
  TextIcon,
  VectorIcon,
  ZoomInIcon,
} from './ui/icons'
import { TOOLS, isDrawingTool, resolvePointerAction, toolForKey, type Tool } from '../lib/tools'
import { useCanvasDrawing } from './CanvasDrawing'
import { CommentThreadLayer, FrameLabelLayer } from './FrameLabelLayer'
import { pixelGridLines } from './PixelGrid'
import { gpuFrameAt } from '../lib/gpuPictures'
import { StagePictures } from './StagePictures'
import { startRenderRecorder } from '../lib/renderTrialClient'
import { sceneInView } from '../lib/renderTrial'
import { chromeZoomStale, layoutZoomFor } from '../lib/layoutZoom'
import { GRID_ZOOM_DRIFT, gridPaintZoom, gridStale, gridTransform } from '../lib/stageGrid'
import { zoomPicturesActive, zoomPicturesEnabled, zoomPicturesEnd, zoomPicturesStart } from '../lib/zoomPictures'
import { useT, type PlainMessageKey } from '../lib/i18n'
import { NO_INSETS, fitBox, fitColumnStart, type StageInsets } from '../lib/viewFit'
import { spaceWouldScroll } from '../lib/spaceScroll'
import { ZOOM_DRAG_MIN, ZOOM_TOOL_STEP, zoomAtPoint, zoomToBox } from '../lib/zoomTool'
import { isCanvasElement } from '../lib/drawing'
import { backdropIds, backdropsEnabled } from '../lib/backdrops'
import {
  computeLiveFrames,
  cullingEnabled,
  pinnedBySelection,
  sharpPreviews,
  useLiveFrames,
  type FrameBox,
} from '../lib/liveFrames'
import { cullShells, SHELL_SETTLE_MS, shellBox, shellCullingEnabled } from '../lib/shellCull'

const MIN_ZOOM = 0.08
/* how long the camera holds still before the chrome inside the world is put
   back to its exact screen size (see chromeZoomStale) */
const CHROME_ZOOM_REST_MS = 120
/* The settled world is laid out at up to this zoom too (layoutZoomFor), so
   the desktop app stays sharp all the way in. That costs little: WebKit and
   Chromium both tile what is on screen, so backing memory follows the
   viewport rather than the zoom, and frame documents never re-lay out (each
   iframe undoes the zoom). Mirrored by FOLLOW_MAX_ZOOM. */
const MAX_ZOOM = 16
const MAX_PAGE_CAMERAS = 64

/* The Comment tool's cursor wins over everything under the stage — frames
   included, like the Hand tool's grab — except inside the comment UI itself
   (pins, composer, threads: `data-comment-ui`), which keeps its own cursors. */
const COMMENT_CURSOR = 'cursor-comment! [&_:not([data-comment-ui]_*)]:cursor-comment!'
/* the Zoom tool's magnifier, forced over the frames the same way */
const ZOOM_CURSOR = {
  in: 'cursor-zoom-in! [&_:not([data-comment-ui]_*)]:cursor-zoom-in!',
  out: 'cursor-zoom-out! [&_:not([data-comment-ui]_*)]:cursor-zoom-out!',
} as const
/* The Path tool's pen, forced over the frames the same way; the badge follows
   what a press would do (src/styles.css draws them) */
const PEN_CURSOR = {
  pen: 'cursor-pen! [&_:not([data-comment-ui]_*)]:cursor-pen!',
  'pen-close': 'cursor-pen-close! [&_:not([data-comment-ui]_*)]:cursor-pen-close!',
  'pen-anchor': 'cursor-pen-anchor! [&_:not([data-comment-ui]_*)]:cursor-pen-anchor!',
} as const

const NO_FRAMES: Frame[] = []

/* The world is laid out at CSS zoom k, the settled camera zoom, and its
   transform carries only what the camera has moved since. WebKit rasterizes a
   composited layer at its CSS size and stretches it under a scale transform,
   so a world scaled by its transform alone went soft in the desktop app past
   100%. The element's own zoom also scales its translate, hence the /k. */
function worldTransform(vp: Viewport, k: number): string {
  return `translate(${vp.x / k}px, ${vp.y / k}px) scale(${vp.zoom / k})`
}

/* The pixel grid, as Figma draws it zoomed in: a hairline on every design-px
   boundary. Below PIXEL_GRID_FROM the cells are too small to read as anything
   but a tint, so it fades in from there and is fully on at PIXEL_GRID_FULL. */
const PIXEL_GRID_FROM = 3
const PIXEL_GRID_FULL = 5

function pixelGridOpacity(zoom: number): number {
  return Math.min(1, Math.max(0, (zoom - PIXEL_GRID_FROM) / (PIXEL_GRID_FULL - PIXEL_GRID_FROM)))
}

/** The canvas-pinned root comment a ?comment= link names, if it is loaded. */
function linkedCanvasComment(id: string | null): CanvasComment | null {
  if (!id) return null
  const c = useStore.getState().comments.find((x) => x.id === id)
  return c && isCanvasComment(c) && !c.parentId ? c : null
}

/* controls that space presses natively */
const PRESSABLE = 'button, [role="button"], [role="switch"], [role="checkbox"], [role="tab"]'

/* a drag that starts on the stage (pan, marquee) keeps the browser from
   selecting text in the chrome it passes over: pointer capture redirects the
   events, not the selection. Counted, since two fingers can pan at once.
   Returns the release for when the drag ends. */
let selectionLocks = 0
function refuseSelection(e: Event) {
  e.preventDefault()
}
/* The lock refuses the selection where it starts (selectstart) instead of
   switching user-select off on the root: that property is inherited, so
   setting it restyled every element of the page, panels included, on the
   press and again on the release of each drag (twice ~1900 elements on a
   page of 188 frames, with the Hand tool on every press). */
function lockTextSelection(): () => void {
  if (selectionLocks++ === 0) {
    document.addEventListener('selectstart', refuseSelection, true)
    window.getSelection()?.removeAllRanges()
  }
  let released = false
  return () => {
    if (released) return
    released = true
    if (--selectionLocks > 0) return
    document.removeEventListener('selectstart', refuseSelection, true)
  }
}

/* A press on the canvas cancels its pointerdown (picks, drags), and with it
   the browser's move of focus: a field outside the stage (a Design panel
   value, a layer being renamed) would keep its draft and its caret while the
   selection moves on under it. Blurring it before anything on the canvas runs
   saves the draft to what it was typed for, as leaving the field does. Focus
   inside the stage (a frame being edited, a comment composer) is the stage's. */
function leaveOutsideField(e: React.PointerEvent<HTMLElement>) {
  const field = document.activeElement
  if (e.button !== 0 || !e.isPrimary || !(field instanceof HTMLElement)) return
  if (!e.currentTarget.contains(field)) field.blur()
}

/* zoom to an absolute level pivoting on the view center — the world point in
   the middle of the stage stays in the middle */
function zoomCentered(el: HTMLElement, next: number) {
  const cx = el.clientWidth / 2
  const cy = el.clientHeight / 2
  const vp = useStore.getState().viewport
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next))
  const scale = zoom / vp.zoom
  useStore.getState().setViewport({
    x: cx - (cx - vp.x) * scale,
    y: cy - (cy - vp.y) * scale,
    zoom,
  })
}

export const TOOL_ICONS: Record<Tool, React.ReactNode> = {
  select: <CursorIcon />,
  hand: <HandIcon />,
  zoom: <ZoomInIcon />,
  comment: <CommentIcon />,
  rectangle: <BoxIcon />,
  circle: <CircleIcon />,
  path: <VectorIcon />,
  text: <TextIcon />,
  frame: <FrameIcon />,
}

/** At most this many frame documents start booting in one animation frame
 *  (see the culling effect in Stage)… */
const BOOTS_PER_FRAME = 2
/** …and only one while the frames that carry them come late. A boot costs the
 *  editor's main thread 12-17 ms on a loaded machine (a FrameView's first
 *  render, plus the iframe's initial empty document, made in this process
 *  before its real one starts in the frames'), so two of them were a 30 ms
 *  task: a dropped frame for each pair, up to a dozen in a row as the
 *  camera came to rest. A frame is late past this many ms since the last. */
const BOOT_FRAME_BUDGET_MS = 20

const sendCursor = throttle((x: number, y: number) => sendWs({ type: 'cursor', x, y }), 50)
/* the camera is shared so others can follow it — same cadence as the cursor */
/* The stage's size as its ResizeObserver last reported it. The camera path
   must not read clientWidth: it runs right after the camera's style writes,
   where a layout read forces the whole canvas through style and layout
   synchronously, once per wheel event instead of once per frame. */
const stageSize = { width: 0, height: 0 }
function measuredStage(el: HTMLElement): { width: number; height: number } {
  if (stageSize.width === 0 && stageSize.height === 0) {
    stageSize.width = el.clientWidth
    stageSize.height = el.clientHeight
  }
  return stageSize
}

const sendViewport = throttle((vp: { x: number; y: number; zoom: number }, el: HTMLElement) => {
  const { width, height } = measuredStage(el)
  sendWs({
    type: 'viewport',
    viewport: { ...vp, pageId: useStore.getState().activePageId ?? undefined, width, height },
  })
}, 50)

/** The stage's own paint when the page has a colour. */
function paperStyle(paper: Paper): CSSProperties {
  return paper.background ? { background: paper.background } : {}
}

export function Stage({
  onAddFrame,
  insets = NO_INSETS,
  bounds,
  docked = false,
  hideTools = false,
  toolsElsewhere = false,
  zoomSlot = null,
}: {
  onAddFrame: () => void
  /** px the top bar, floating panels and islands cover at each of the
   *  stage's edges — fits centre in what is left, and there is no room
   *  under them for a comment composer */
  insets?: StageInsets
  /** where the stage sits inside the page when it is not the whole of it:
   *  docked panels leave it the gap between their columns */
  bounds?: StageInsets
  /** the panels are docked, so the tool rail is a full-height column too */
  docked?: boolean
  hideTools?: boolean
  /** the reviewer layout draws the tools in its dock (CanvasDock.tsx): no
   *  tool rail here */
  toolsElsewhere?: boolean
  /** where the zoom control goes when it is part of the dock rather than
   *  floating over the canvas */
  zoomSlot?: HTMLElement | null
}) {
  const ref = useRef<HTMLDivElement>(null)
  /* read by the fit callbacks, which outlive a render */
  const insetsRef = useRef(insets)
  /* a fit that opens a panel (a frame link opens the Inspector) runs once
     more when that panel arrives, so the panel can't cover it: floating, it
     changes the insets; docked, it narrows the stage itself */
  const refitRef = useRef<(() => void) | null>(null)
  const stageSizeRef = useRef({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    const size = { width: el?.clientWidth ?? 0, height: el?.clientHeight ?? 0 }
    const changed =
      (Object.keys(insets) as (keyof StageInsets)[]).some((k) => insets[k] !== insetsRef.current[k]) ||
      size.width !== stageSizeRef.current.width ||
      size.height !== stageSizeRef.current.height
    insetsRef.current = insets
    stageSizeRef.current = size
    const refit = refitRef.current
    refitRef.current = null
    if (refit && changed) refit()
  })
  /* the camera that fits a world box into the open part of the stage */
  const fitView = useCallback(
    (el: HTMLElement, box: { x: number; y: number; width: number; height: number }, maxZoom: number) =>
      fitBox(box, { width: el.clientWidth, height: el.clientHeight }, insetsRef.current, {
        min: MIN_ZOOM,
        max: Math.min(MAX_ZOOM, maxZoom),
      }),
    [],
  )
  const drawing = useCanvasDrawing(ref)
  const worldRef = useRef<HTMLDivElement>(null)
  const pixelGridRef = useRef<HTMLDivElement>(null)
  const [labelLayer, setLabelLayer] = useState<HTMLDivElement | null>(null)
  const [threadLayer, setThreadLayer] = useState<HTMLDivElement | null>(null)
  const labelLayerRef = useRef<HTMLDivElement | null>(null)
  const attachLabelLayer = useCallback((el: HTMLDivElement | null) => {
    labelLayerRef.current = el
    if (el) {
      const vp = useStore.getState().viewport
      el.style.setProperty('--vx', `${vp.x}px`)
      el.style.setProperty('--vy', `${vp.y}px`)
      el.style.setProperty('--zoom', String(vp.zoom))
      labelZoom.current = vp.zoom
    }
    setLabelLayer(el)
  }, [])
  /* the page whose previews have a density (see the culling effect) */
  const previewPage = useRef<string | null>(null)
  /* the zooms last written to the DOM (see apply): the chrome's, the label
     layer's, and the one the pixel grid was painted at */
  const appliedZoom = useRef<number | null>(null)
  const labelZoom = useRef<number | null>(null)
  const pixelZoom = useRef<number | null>(null)
  const zoomLabelRef = useRef<HTMLSpanElement>(null)
  const setViewport = useStore((s) => s.setViewport)
  const canvas = usePageCanvas()
  const activePageId = useStore((s) => s.activePageId)
  /* the page's frames are on their way from the room: it is fitted once they are here */
  const pageLoading = usePageLoading()
  /* a page with a colour of its own paints the stage */
  const paper = usePaper()
  const select = useStore((s) => s.select)
  const panMode = useStore((s) => s.panMode)
  const showCursors = useStore((s) => s.viewOptions.cursors)
  /* ⌘. — the tool pill and the zoom pill go with the rest of the chrome */
  const uiHidden = useStore((s) => s.uiHidden)
  /* ⇧R — phones have no room for rulers (nor a keyboard to ask for them) */
  const isMobile = useIsMobile()
  const showRulers = useStore((s) => s.rulers) && !uiHidden && !isMobile
  const tool = useStore((s) => s.tool)
  /* view links get Select and Hand, comment links add the Comment tool */
  const role = useStore(roleOf)
  const readOnly = !roleAllows(role, 'edit')
  const t = useT()
  const setTool = useStore((s) => s.setTool)
  const [panning, setPanning] = useState(false)
  /* a pan by mouse or pen shows the closed hand through a cover over the
     stage (see below); a finger has no cursor, and a second finger must
     still land on whatever is under it */
  const [panCover, setPanCover] = useState(false)
  /* the selection rectangle being dragged out, in world coordinates */
  /* Z held down: the tool to go back to on release */
  const zoomHeld = useRef<{ previous: Tool } | null>(null)
  /* a zoom drag under way, ended without zooming if the stage goes away */
  const endZoomGesture = useRef<(() => void) | null>(null)
  useEffect(() => () => endZoomGesture.current?.(), [])
  const [altHeld, setAltHeld] = useState(false)
  const [marquee, setMarquee] = useState<{ x: number; y: number; width: number; height: number } | null>(null)
  /* where the Comment tool was clicked on empty canvas: the composer opens there */
  const [composeAt, setComposeAt] = useState<CanvasComposeAt | null>(null)
  const dismissCompose = useCallback(() => setComposeAt(null), [])
  /* where the background menu opened, so Paste drops the frame there */
  const bgAt = useRef({ x: 0, y: 0 })
  /* the world's layout zoom (see worldTransform) — caught up with the camera
     only once the zoom settles, and never below 1, where scaling down a 1×
     raster stays sharp and nothing needs a relayout; the ref serves the
     per-frame viewport writes */
  const [layoutZoom, setLayoutZoom] = useState(1)
  const layoutZoomRef = useRef(1)
  const pageCameras = useRef(new Map<string, Viewport>())
  const cameraPage = useRef<string | null>(null)
  const deepLinkHandled = useRef(false)
  const [linkSearch, setLinkSearch] = useState(location.search)

  useEffect(() => {
    function onPop() {
      deepLinkHandled.current = false
      setLinkSearch(location.search)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  /* Viewport → DOM without React: no component subscribes to the viewport, so
     pan/zoom never renders anything. A store subscription writes the world
     transform, the pixel grid, the --zoom variable (which counter-scales
     labels/pins/cursors from CSS), and the zoom pill's % directly. */
  useLayoutEffect(() => {
    function writeChromeZoom(zoom: number) {
      if (appliedZoom.current === zoom || !ref.current) return
      appliedZoom.current = zoom
      ref.current.style.setProperty('--zoom', String(zoom))
    }
    /* The pixel grid is scaled while the zoom moves and painted afresh when
       it drifts out of its band or the camera rests (stageGrid.ts); a pan
       writes its translate alone. */
    function writeGrids(vp: { x: number; y: number; zoom: number }, exact: boolean) {
      const pixels = pixelGridRef.current
      if (pixels) {
        const opacity = useStore.getState().viewOptions.pixelGrid ? pixelGridOpacity(vp.zoom) : 0
        /* hidden below the zoom where pixels show: then a pan writes nothing
           here, and the frame stays a compositor-only transform */
        if (pixels.hidden !== (opacity === 0)) pixels.hidden = opacity === 0
        /* the frames' own grids read the same fade */
        const fade = String(opacity)
        const stage = ref.current
        if (stage && stage.style.getPropertyValue('--pixel-grid') !== fade)
          stage.style.setProperty('--pixel-grid', fade)
        if (opacity === 0) pixelZoom.current = null
        else {
          pixels.style.opacity = fade
          if (exact ? pixelZoom.current !== vp.zoom : gridStale(pixelZoom.current, vp.zoom, GRID_ZOOM_DRIFT)) {
            pixelZoom.current = exact ? vp.zoom : gridPaintZoom(pixelZoom.current, vp.zoom, GRID_ZOOM_DRIFT)
            pixels.style.backgroundSize = `${pixelZoom.current}px ${pixelZoom.current}px`
          }
          pixels.style.transform = gridTransform(vp, 1, pixelZoom.current ?? vp.zoom)
        }
      }
    }
    /* the camera has held its zoom still: the chrome and the grids get it exactly */
    function zoomAtRest() {
      const vp = useStore.getState().viewport
      writeChromeZoom(vp.zoom)
      writeGrids(vp, true)
    }
    function apply(vp: { x: number; y: number; zoom: number }, exact = false) {
      const world = worldRef.current
      const stage = ref.current
      if (!world || !stage) return
      world.style.transform = worldTransform(vp, layoutZoomRef.current)
      /* The camera's offset, for chrome drawn in screen px, goes on the label
         layer alone: it is the only reader (FrameLabelLayer), and a custom
         property set on the stage restyles every element under it, so a pan
         that should be one transform restyled the whole canvas per frame. */
      const labels = labelLayerRef.current
      if (labels) {
        labels.style.setProperty('--vx', `${vp.x}px`)
        labels.style.setProperty('--vy', `${vp.y}px`)
        /* the label layer places its badges from the zoom, so it always has
           the exact one; its few elements are all that write restyles */
        if (labelZoom.current !== vp.zoom) {
          labelZoom.current = vp.zoom
          labels.style.setProperty('--zoom', String(vp.zoom))
        }
      }
      /* everything below follows the zoom alone: a pan leaves it untouched.
         The stage's own --zoom sizes the chrome inside the world, and a write
         restyles the whole canvas: it follows a moving camera in steps and
         catches up when the camera rests (chromeZoomStale, layoutZoom.ts) */
      if (exact || chromeZoomStale(appliedZoom.current, vp.zoom)) writeChromeZoom(vp.zoom)
      writeGrids(vp, exact)
      /* replacing a text node repaints the pill even when it reads the same */
      const percent = `${Math.round(vp.zoom * 100)}%`
      if (zoomLabelRef.current && zoomLabelRef.current.textContent !== percent)
        zoomLabelRef.current.textContent = percent
    }
    apply(useStore.getState().viewport, true)
    let settle = 0
    let chromeRest = 0
    /* pictures in place of the live documents while the zoom moves, behind
       a switch (zoomPictures.ts): from the first change of zoom, a pan alone
       never, until the camera has settled */
    const zoomPictures = zoomPicturesEnabled()
    let picturesEnd = 0
    const unsub = useStore.subscribe((s, prev) => {
      const sameCanvas = s.canvas?.id === prev.canvas?.id
      if (!sameCanvas) pageCameras.current.clear()
      if (!sameCanvas || s.activePageId !== prev.activePageId) {
        /* The incoming viewport may already be reset; save the outgoing one. */
        const page = sameCanvas ? prev.activePageId : null
        if (page && page === cameraPage.current && !prev.following) {
          const views = pageCameras.current
          views.delete(page)
          views.set(page, prev.viewport)
          if (views.size > MAX_PAGE_CAMERAS) views.delete(views.keys().next().value!)
        }
        cameraPage.current = null
        refitRef.current = null
      }
      /* a (re)connect needs the camera announced afresh — the server only
         knows what this socket has sent */
      if (s.connected && !prev.connected && ref.current) sendViewport(s.viewport, ref.current)
      if (s.viewOptions.pixelGrid !== prev.viewOptions.pixelGrid) apply(s.viewport)
      if (s.viewport === prev.viewport) return
      if (zoomPictures) {
        window.cancelAnimationFrame(picturesEnd)
        /* before the camera moves, so the documents never raster this step */
        if (s.viewport.zoom !== prev.viewport.zoom) zoomPicturesStart()
      }
      apply(s.viewport)
      if (ref.current) sendViewport(s.viewport, ref.current)
      window.clearTimeout(chromeRest)
      const zoom = s.viewport.zoom
      if (appliedZoom.current !== zoom || (pixelZoom.current ?? zoom) !== zoom)
        chromeRest = window.setTimeout(zoomAtRest, CHROME_ZOOM_REST_MS)
      window.clearTimeout(settle)
      settle = window.setTimeout(() => {
        setLayoutZoom(layoutZoomFor(useStore.getState().viewport.zoom, MAX_ZOOM))
        /* the documents come back a frame after the world takes its settled
           layout zoom, so one whose density changes rasters once, under its
           picture, rather than twice */
        if (zoomPictures && zoomPicturesActive()) picturesEnd = window.requestAnimationFrame(zoomPicturesEnd)
      }, 250)
    })
    return () => {
      unsub()
      window.clearTimeout(settle)
      window.clearTimeout(chromeRest)
      window.cancelAnimationFrame(picturesEnd)
      if (zoomPictures) zoomPicturesEnd()
    }
  }, [])

  /* The render trial's gesture recorder (renderTrialClient.ts): a
     subscription of its own beside the camera's, so apply() and its rest
     timers stay as they are. It notes the time of each camera change and
     times animation frames only while a gesture is on; what is in view is
     counted once, when a gesture starts. */
  useEffect(() => {
    const recorder = startRenderRecorder(() => {
      const el = ref.current
      return sceneInView(
        currentPageCanvas()?.frames ?? [],
        useStore.getState().viewport,
        el ? measuredStage(el) : stageSize,
        useLiveFrames.getState(),
      )
    })
    if (!recorder) return
    const unsub = useStore.subscribe((s, prev) => {
      if (s.viewport !== prev.viewport) recorder.change(s.viewport.zoom !== prev.viewport.zoom)
    })
    return () => {
      unsub()
      recorder.stop()
    }
  }, [])

  /* Viewport culling (liveFrames.ts): which frames keep a live document.
     Selection, peers and streams pin frames at once; a moving camera is
     followed once it rests, so a pan never mounts documents it only passes. */
  useEffect(() => {
    if (!cullingEnabled()) return
    const shown = (canvas?.frames ?? [])
      .filter((f) => !f.hidden)
      .map((f) => ({ ...f, element: isCanvasElement(f.html) }))
    const backdrops = backdropsEnabled() ? backdropIds(shown) : new Set<string>()
    const frames: FrameBox[] = shown.map((f) => ({
      id: f.id,
      x: f.x,
      y: f.y,
      width: f.width,
      height: f.height,
      element: f.element,
      backdrop: backdrops.has(f.id),
    }))
    const elements = new Set(frames.filter((f) => f.element).map((f) => f.id))
    let timer = 0
    let pump = 0
    /* the animation frame the last batch of boots went out in (see admit) */
    let lastBatch: number | null = null
    /* The previews' resolution follows the camera too (setPreviews), but
       only a camera at rest. A page that has just opened is about to be
       fitted or put back where it was, and its zoom until then is the last
       page's: asking for pictures at that density would fetch (and render,
       the first time) a whole page of them at the wrong size. So a new page
       starts with no density, and gets one when its camera first rests. */
    const page = canvas ? `${canvas.id}:${useStore.getState().activePageId ?? ''}` : null
    let rested = previewPage.current === page
    let restPending = !rested
    previewPage.current = page
    if (!rested) useLiveFrames.getState().setPreviews(null)
    /* Documents boot a few per animation frame, nearest the view first. A
       camera that comes to rest over twenty frames would otherwise create
       twenty documents in one task: a visible hitch, and input queued behind
       it. Pins and canvas elements (no preview to wait behind) are admitted
       at once; what is already live and still wanted stays. (Tearing the
       departed ones down a few per frame was measured too: no gain.) */
    function admit(wanted: ReadonlySet<string>, pinned: ReadonlySet<string>, frameTime?: number) {
      window.cancelAnimationFrame(pump)
      const live = useLiveFrames.getState()
      const next = new Set<string>()
      /* the first batch is one document; the next ones are two each as long
         as the frame after a batch comes on time (BOOT_FRAME_BUDGET_MS) */
      const onTime = frameTime !== undefined && lastBatch !== null && frameTime - lastBatch <= BOOT_FRAME_BUDGET_MS
      const batch = onTime ? BOOTS_PER_FRAME : 1
      lastBatch = frameTime ?? null
      let booting = 0
      for (const id of wanted) {
        const settled = live.ids?.has(id) || pinned.has(id) || elements.has(id)
        if (!settled && booting >= batch) continue
        if (!settled) booting++
        next.add(id)
      }
      live.set(next)
      if (next.size < wanted.size) pump = window.requestAnimationFrame((t) => admit(wanted, pinned, t))
    }
    function compute() {
      const el = ref.current
      if (!el) return
      const s = useStore.getState()
      const pinned = new Set<string>(pinnedBySelection(s.selectedIds))
      for (const p of Object.values(s.presences)) if (p.activeFrameId) pinned.add(p.activeFrameId)
      for (const id of Object.keys(s.streams)) pinned.add(id)
      const live = useLiveFrames.getState()
      const stage = measuredStage(el)
      if (rested) live.setPreviews(s.viewport.zoom * window.devicePixelRatio, sharpPreviews(frames, s.viewport, stage))
      const wanted = computeLiveFrames(frames, s.viewport, stage, pinned, live.ids ?? new Set())
      /* Until a new page's camera first rests it is about to be fitted or put
         back where it was, and the view it has is the last page's (on a first
         load, 100% at the origin). Documents booted for that view are torn
         down at the rest: each is a sandboxed iframe whose creation blocks the
         main thread (a large canvas's first load made two, ~350 ms, in the
         task that took the canvas in). So until then only the pinned boot. */
      admit(rested ? wanted : new Set([...wanted].filter((id) => pinned.has(id))), pinned)
    }
    function atRest() {
      rested = true
      restPending = false
      compute()
    }
    compute()
    if (restPending) timer = window.setTimeout(atRest, 120)
    const unsub = useStore.subscribe((s, prev) => {
      const moved = s.viewport !== prev.viewport
      if (!moved && s.selectedIds === prev.selectedIds && s.presences === prev.presences && s.streams === prev.streams)
        return
      if (moved) restPending = true
      window.clearTimeout(timer)
      timer = window.setTimeout(restPending ? atRest : compute, moved ? 120 : 0)
    })
    const resize = new ResizeObserver(([entry]) => {
      if (entry) {
        stageSize.width = entry.contentRect.width
        stageSize.height = entry.contentRect.height
      }
      compute()
    })
    if (ref.current) resize.observe(ref.current)
    return () => {
      unsub()
      window.clearTimeout(timer)
      window.cancelAnimationFrame(pump)
      resize.disconnect()
    }
  }, [canvas])

  /* Shells far from the view leave the render tree (shellCull.ts). The camera
     is followed in the same task as apply() writes it, not once it rests, so
     a shell is back in the tree before a pan, a zoom or a jump reaches it;
     the ones it leaves behind go once far behind, or once it rests. A
     layout effect, so a page's shells are culled before its first paint. */
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !shellCullingEnabled()) return
    const boxes = (canvas?.frames ?? []).filter((f) => !f.hidden).map(shellBox)
    let size = { ...measuredStage(el) }
    let rest = 0
    const settle = () => cullShells(boxes, useStore.getState().viewport, size)
    settle()
    const unsub = useStore.subscribe((s, prev) => {
      if (s.viewport === prev.viewport) return
      cullShells(boxes, s.viewport, size, false)
      window.clearTimeout(rest)
      rest = window.setTimeout(settle, SHELL_SETTLE_MS)
    })
    const resize = new ResizeObserver(([entry]) => {
      if (!entry) return
      size = { width: entry.contentRect.width, height: entry.contentRect.height }
      settle()
    })
    resize.observe(el)
    return () => {
      unsub()
      window.clearTimeout(rest)
      resize.disconnect()
    }
  }, [canvas])

  /* A press on a FrameShell wakes it first. The listener sits on the window's
     capture phase, ahead of React's root: the shell becomes a FrameView
     synchronously, the original press is withheld, and the same press is
     delivered to whatever now lies under the pointer, so the FrameView's own
     handlers (select, drag, context menu) and the Stage's see one ordinary
     press on a frame. The pointer is really down, so capture works. */
  useEffect(() => {
    function onDown(e: PointerEvent) {
      const shell = e.target instanceof Element ? e.target.closest('[data-frame-shell]') : null
      /* or on a frame drawn on the GPU canvas, which has no element at all */
      const id = shell?.getAttribute('data-frame-shell') ?? gpuFrameAt(e)
      if (!id) return
      flushSync(() => useLiveFrames.getState().wake(id))
      const target = document.elementFromPoint(e.clientX, e.clientY)
      if (!target || target === e.target || target.closest('[data-frame-shell]')) return
      e.stopImmediatePropagation()
      target.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          detail: e.detail,
          pointerId: e.pointerId,
          pointerType: e.pointerType,
          isPrimary: e.isPrimary,
          width: e.width,
          height: e.height,
          pressure: e.pressure,
          button: e.button,
          buttons: e.buttons,
          clientX: e.clientX,
          clientY: e.clientY,
          screenX: e.screenX,
          screenY: e.screenY,
          ctrlKey: e.ctrlKey,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          metaKey: e.metaKey,
        }),
      )
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [])

  /* a new layout zoom lands in the same commit as the frames' counter-zoom
     (FrameView), so no paint sees one without the other */
  useLayoutEffect(() => {
    layoutZoomRef.current = layoutZoom
    const world = worldRef.current
    if (!world) return
    /* a new zoom recomputes every length inside the world: anything with a
       transition (a peer's cursor glides between positions) would animate
       from its old-zoom value while the world itself snaps, so it jumped
       off its spot and slid back. Transitions are off for this one change. */
    world.dataset.rezoom = ''
    world.style.zoom = String(layoutZoom)
    world.style.transform = worldTransform(useStore.getState().viewport, layoutZoom)
    void world.offsetWidth
    delete world.dataset.rezoom
  }, [layoutZoom])

  /* following a peer: whenever their camera (or, lacking one, their cursor)
     moves, ease ours toward the same view. Following an agent: whenever the
     frame it works on changes (another frame, or this one growing), ease
     ours onto that frame, onto its page first; an idle agent leaves the
     camera where it is until it works again. Writes go through
     setViewportFollowing so they don't count as "our own move" and end the
     follow — everything else that touches the camera does. */
  useEffect(() => {
    let raf = 0
    let target: { x: number; y: number; zoom: number } | null = null
    /* the agent frame the camera last went to (agentFollowKey) */
    let agentKey = ''
    function step() {
      raf = 0
      const s = useStore.getState()
      if (!target || !s.following) return
      const vp = s.viewport
      const k = 0.35
      const next = {
        x: vp.x + (target.x - vp.x) * k,
        y: vp.y + (target.y - vp.y) * k,
        zoom: vp.zoom + (target.zoom - vp.zoom) * k,
      }
      const done =
        Math.abs(next.x - target.x) < 0.5 &&
        Math.abs(next.y - target.y) < 0.5 &&
        Math.abs(next.zoom - target.zoom) < 0.001
      s.setViewportFollowing(done ? target : next)
      if (!done) raf = requestAnimationFrame(step)
    }
    function retarget() {
      const el = ref.current
      const s = useStore.getState()
      if (!el || !s.following) return
      if (followedAgent(s)) {
        const frame = agentFollowFrame(s)
        agentKey = agentFollowKey(frame)
        if (!frame || !s.canvas) return
        const pageId = framePageId(s.canvas, frame)
        if (pageId !== s.activePageId) s.setActivePage(pageId, { keepFollow: true })
        target = fitView(el, frame, 1)
        if (!raf) raf = requestAnimationFrame(step)
        return
      }
      const leaderViewport = s.peerViewports[s.following]
      const cursor = s.cursors[s.following]
      const stage = { width: el.clientWidth, height: el.clientHeight }
      if (leaderViewport?.pageId && leaderViewport.pageId !== s.activePageId)
        s.setActivePage(leaderViewport.pageId, { keepFollow: true })
      if (leaderViewport) target = cameraToFollow(leaderViewport, stage)
      else if (cursor) target = cameraOnCursor(cursor, stage, s.viewport.zoom)
      else return
      if (!raf) raf = requestAnimationFrame(step)
    }
    const unsub = useStore.subscribe((s, prev) => {
      if (!s.following) {
        target = null
        agentKey = ''
        return
      }
      const started = s.following !== prev.following
      if (followedAgent(s)) {
        if (started || (agentFollowInputsChanged(s, prev) && agentFollowKey(agentFollowFrame(s)) !== agentKey))
          retarget()
        return
      }
      const moved =
        s.peerViewports[s.following] !== prev.peerViewports[s.following] ||
        s.cursors[s.following] !== prev.cursors[s.following]
      if (started || moved) retarget()
    })
    /* the stage growing or shrinking changes what we can see: followers of
       ours need the new size, and if we are following, the leader's view
       has to be refitted to it */
    const el = ref.current
    const ro = new ResizeObserver(() => {
      if (!el) return
      sendViewport(useStore.getState().viewport, el)
      retarget()
    })
    if (el) ro.observe(el)
    return () => {
      unsub()
      ro.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [fitView])

  /** where a fly-to lands: a frame fitted with padding, or a bare world
   *  point centred at the zoom we already have (a peer's cursor) */
  function flyTargetFor(
    req: NonNullable<typeof flyTo>,
    el: HTMLDivElement,
    from: { x: number; y: number; zoom: number },
  ): { x: number; y: number; zoom: number } | undefined {
    if ('point' in req) {
      return {
        x: el.clientWidth / 2 - req.point.x * from.zoom,
        y: el.clientHeight / 2 - req.point.y * from.zoom,
        zoom: from.zoom,
      }
    }
    /* the frame's box, even while its page's HTML is on its way */
    const f = useStore.getState().canvas?.frames.find((x) => x.id === req.frameId)
    if (!f) return undefined
    return fitView(el, f, 1)
  }

  /* a fly-to request (prompt bar): glide the camera to the frame instead of
     snapping, so the new design streams in on-screen with a bit of drama.
     The request object stays in the store; only a NEW request re-runs this. */
  const flyTo = useStore((s) => s.flyTo)
  useEffect(() => {
    if (!flyTo) return
    const el = ref.current
    if (!el) return
    const from = useStore.getState().viewport
    const target = flyTargetFor(flyTo, el, from)
    if (!target) return
    /* the page it flies to is focused on the frame: fitting the whole page when
       it arrives would take the camera off it */
    if ('frameId' in flyTo) cameraPage.current = useStore.getState().activePageId
    const start = performance.now()
    const DURATION = 700
    const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
    let raf = requestAnimationFrame(function step(now: number) {
      const k = ease(Math.min(1, (now - start) / DURATION))
      setViewport({
        x: from.x + (target.x - from.x) * k,
        y: from.y + (target.y - from.y) * k,
        zoom: from.zoom + (target.zoom - from.zoom) * k,
      })
      if (now - start < DURATION) raf = requestAnimationFrame(step)
    })
    return () => cancelAnimationFrame(raf)
  }, [flyTo]) // oxlint-disable-line react-hooks/exhaustive-deps

  /* center one frame in the viewport and select it (shared frame links) */
  const focusFrame = useCallback(
    (f: Frame, selector: string | null) => {
      const el = ref.current
      if (!el) return
      select(f.id)
      cameraPage.current = useStore.getState().activePageId
      const fit = () => setViewport(fitView(el, f, 1))
      fit()
      refitRef.current = fit
      const s = useStore.getState()
      s.pickElement(null)
      if (selector) {
        /* FrameView resolves this in the ready iframe: scripts can add or
           remove elements that differ from the saved HTML. */
        s.setTool('select')
        s.setInspectorOpen(false)
        s.pickElement({ frameId: f.id, selector })
      } else {
        s.setInspectorOpen(true)
      }
    },
    [setViewport, select, fitView],
  )

  const followFrameLink = useCallback(
    (source: Frame, href: string) => {
      const { canvas, activePageId } = useStore.getState()
      if (!canvas || source.canvasId !== canvas.id || framePageId(canvas, source) !== activePageId) return
      const target = resolveFrameLink(canvas, href)
      if (!target) return
      if (target.kind === 'web') {
        /* the desktop shell hands it to the system browser (its webview drops
           popups); a browser opens a tab with no way back to this page */
        if (openExternal(target.url)) return
        /* mail and phone links go to the app the system has for them: a new
           tab would stay behind empty */
        if (/^(mailto|tel):/i.test(target.url)) window.location.href = target.url
        else window.open(target.url, '_blank', 'noopener,noreferrer')
        return
      }
      if (target.kind === 'anchor') return // the frame scrolls itself (FrameView)
      if (target.kind === 'page') {
        /* as a pick in the Pages panel: the Stage fits the page it opens */
        useStore.getState().setActivePage(target.pageId)
        return
      }
      focusFrame(target.frame, isElementId(target.element) ? elementIdSelector(target.element) : null)
    },
    [focusFrame],
  )

  /* centre a canvas comment's pin at 100% on its page and open its thread
     (the link in a comment email) */
  const focusPoint = useCallback(
    (c: CanvasComment) => {
      const el = ref.current
      if (!el) return
      const s = useStore.getState()
      s.setActivePage(c.pageId)
      cameraPage.current = c.pageId
      setViewport({ x: el.clientWidth / 2 - c.x, y: el.clientHeight / 2 - c.y, zoom: 1 })
      s.requestOpenThread(c.id)
    },
    [setViewport],
  )

  /* fit a set of frames (with their name labels above) into the open part
     of the view; an empty set resets to the origin at 100% */
  const fitFrames = useCallback(
    (frames: { x: number; y: number; width: number; height: number }[], entering = false) => {
      const el = ref.current
      if (!el) return
      if (!frames.length) {
        const { left, top } = insetsRef.current
        setViewport({ x: left + 80, y: top + 80, zoom: 1 })
        return
      }
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let columnLeft = -Infinity
      let columnRight = Infinity
      for (const f of frames) {
        const right = f.x + f.width
        minX = Math.min(minX, f.x)
        minY = Math.min(minY, f.y - 30)
        maxX = Math.max(maxX, right)
        maxY = Math.max(maxY, f.y + f.height)
        if (entering) {
          columnLeft = Math.max(columnLeft, f.x)
          columnRight = Math.min(columnRight, right)
        }
      }
      const box = { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      const start =
        entering && columnLeft < columnRight
          ? fitColumnStart(box, { width: el.clientWidth, height: el.clientHeight }, insetsRef.current, {
              min: MIN_ZOOM,
              max: 1,
            })
          : null
      setViewport(start ?? fitView(el, box, 1.25))
    },
    [setViewport, fitView],
  )

  const fit = useCallback(() => {
    const c = currentPageCanvas()
    if (c) fitFrames(c.frames)
  }, [fitFrames])

  /* zoom to the selected frames — with nothing selected there is nothing to
     fit, so the view stays put */
  const fitSelection = useCallback(() => {
    const { selectedIds } = useStore.getState()
    const frames = currentPageCanvas()?.frames.filter((f) => selectedIds.includes(f.id)) ?? []
    if (frames.length) fitFrames(frames)
  }, [fitFrames])

  /* On page entry a link wins over the saved camera, which wins over the
     first-visit view. Lay it out before the new page paints, and not before
     the page's frames have arrived from the room. */
  useLayoutEffect(() => {
    if (!canvas || !activePageId || pageLoading) return
    if (deepLinkHandled.current && cameraPage.current === activePageId) return
    const state = useStore.getState()
    if (state.following) {
      cameraPage.current = activePageId
      return
    }
    const params = deepLinkHandled.current ? null : new URLSearchParams(linkSearch)
    deepLinkHandled.current = true
    /* a thread moved since its link was made is where it is now: the
       linked root's own frame wins over the one the link names */
    const linkedId = params?.get('comment')
    const linked = linkedId ? state.comments.find((c) => c.id === linkedId && !c.parentId) : undefined
    const focusId = linked ? linked.frameId : params?.get('frame')
    const target = focusId ? state.canvas?.frames.find((f) => f.id === focusId) : null
    if (target) {
      const element = params?.get('element')
      focusFrame(target, isElementId(element) ? elementIdSelector(element) : null)
      /* the frame may be on another page, mounting already selected and
         with the page switch's URL: ask its view to open the thread */
      if (linked) useStore.getState().requestOpenThread(linked.id)
      return
    }
    const pinned = params ? linkedCanvasComment(params.get('comment')) : null
    if (pinned) {
      focusPoint(pinned)
      return
    }
    const page = params?.get('page')
    const whole = state.canvas
    if (page && whole && page !== activePageId && canvasPages(whole).some((p) => p.id === page)) {
      /* The page switch re-runs this effect on the requested page. */
      useStore.getState().setActivePage(page)
      return
    }
    if (cameraPage.current === activePageId) return
    cameraPage.current = activePageId
    const saved = pageCameras.current.get(activePageId)
    if (saved) setViewport(saved)
    else fitFrames(canvas.frames, true)
  }, [canvas, activePageId, pageLoading, fitFrames, focusFrame, focusPoint, linkSearch, setViewport])

  /* wheel: pan / pinch-zoom — needs a non-passive listener. Trackpads fire
     wheel events faster than the display refreshes, so deltas accumulate and
     flush once per animation frame: one store update (→ one React render)
     per painted frame instead of one per input event. */
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let raf = 0
    let panX = 0
    let panY = 0
    let zoomDelta = 0
    let pivotX = 0
    let pivotY = 0

    function flush() {
      raf = 0
      const vp = useStore.getState().viewport
      let { x, y, zoom } = vp
      if (zoomDelta !== 0) {
        /* exp(-deltaY/100) is the browser's own pinch↔wheel mapping, so the
           zoom tracks the finger spread 1:1 like Figma; per-event clamping
           (below) keeps discrete mouse-wheel notches from over-jumping */
        const factor = Math.exp(-zoomDelta * 0.01)
        const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * factor))
        const scale = next / zoom
        x = pivotX - (pivotX - x) * scale
        y = pivotY - (pivotY - y) * scale
        zoom = next
        zoomDelta = 0
      }
      x -= panX
      y -= panY
      panX = panY = 0
      useStore.getState().setViewport({ x, y, zoom })
    }

    function onWheel(e: WheelEvent) {
      /* ⌘/Ctrl+wheel (and a trackpad pinch) zooms wherever the pointer is */
      const zooming = e.ctrlKey || e.metaKey
      if (!zooming) {
        /* an overlay with its own scrollbar (an open comment thread, a menu)
           scrolls instead of panning, and keeps the turns past its end */
        const scroll = wheelScrollUnder(e.target, el!, e)
        if (scroll === 'scrolls') return
        if (scroll === 'stops') return e.preventDefault()
      }
      e.preventDefault()
      if (zooming) {
        const rect = el!.getBoundingClientRect()
        pivotX = e.clientX - rect.left
        pivotY = e.clientY - rect.top
        zoomDelta += Math.max(-40, Math.min(40, e.deltaY))
      } else if (e.shiftKey && e.deltaX === 0) {
        panX += e.deltaY
      } else {
        panX += e.deltaX
        panY += e.deltaY
      }
      if (!raf) raf = requestAnimationFrame(flush)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [])

  /* touch: a two-finger pinch zooms around the fingers' midpoint and pans
     with it. iOS never maps a pinch onto ctrl+wheel the way desktop browsers
     do, so it needs its own listener — on touch events rather than pointers,
     because frames swallow pointerdown to start their own drag and a pinch
     must win regardless of what the fingers landed on. */
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let prev: { dist: number; x: number; y: number } | null = null

    function pinchOf(touches: TouchList) {
      const rect = el!.getBoundingClientRect()
      const [a, b] = [touches[0], touches[1]]
      if (!a || !b) return null
      return {
        dist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
        x: (a.clientX + b.clientX) / 2 - rect.left,
        y: (a.clientY + b.clientY) / 2 - rect.top,
      }
    }
    function onStart(e: TouchEvent) {
      if (e.touches.length < 2) return
      e.preventDefault()
      prev = pinchOf(e.touches)
      gesture.pinching = true
    }
    function onMove(e: TouchEvent) {
      if (!prev || e.touches.length < 2) return
      e.preventDefault()
      const cur = pinchOf(e.touches)
      if (!cur) return
      const vp = useStore.getState().viewport
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, vp.zoom * (cur.dist / Math.max(1, prev.dist))))
      const scale = zoom / vp.zoom
      /* the world point under the previous midpoint stays under the new one */
      useStore.getState().setViewport({
        x: cur.x - (prev.x - vp.x) * scale,
        y: cur.y - (prev.y - vp.y) * scale,
        zoom,
      })
      prev = cur
    }
    function onEnd(e: TouchEvent) {
      /* three fingers down and one lifts: the pair that remains may not be
         the pair being tracked, so measure it afresh instead of comparing
         it against the old pair's spread */
      if (e.touches.length >= 2) {
        prev = pinchOf(e.touches)
        return
      }
      prev = null
      gesture.pinching = false
    }
    el.addEventListener('touchstart', onStart, { passive: false })
    el.addEventListener('touchmove', onMove, { passive: false })
    el.addEventListener('touchend', onEnd)
    el.addEventListener('touchcancel', onEnd)
    return () => {
      el.removeEventListener('touchstart', onStart)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', onEnd)
      el.removeEventListener('touchcancel', onEnd)
      gesture.pinching = false
    }
  }, [])

  /* zooms by command: ⌘0 → 100%, ⌘+ / ⌘− step, ⇧1 / ⇧2 fit everything / the
     selection, all pivoting on the view centre. (⇧R, ⇧' / ⇧C / ⌘⌥\ and the
     other canvas chords live in the action registry.) The action registry sends the
     keyboard's here (⌘ chords claimed so the browser's own page zoom stays out
     of it), and the desktop shell's View menu its menu items. */
  useEffect(
    () =>
      onViewCommand((command) => {
        const el = ref.current
        if (!el) return
        const zoom = useStore.getState().viewport.zoom
        if (command === 'zoom-in') zoomCentered(el, zoom * 1.25)
        else if (command === 'zoom-out') zoomCentered(el, zoom / 1.25)
        else if (command === 'zoom-reset') zoomCentered(el, 1)
        else if (command === 'zoom-fit') fit()
        else if (command === 'zoom-selection') fitSelection()
      }),
    [fit, fitSelection],
  )

  function toWorld(clientX: number, clientY: number) {
    const rect = ref.current!.getBoundingClientRect()
    const vp = useStore.getState().viewport
    return {
      x: (clientX - rect.left - vp.x) / vp.zoom,
      y: (clientY - rect.top - vp.y) / vp.zoom,
    }
  }

  /* space bar → pan mode: the stage drags the viewport instead of drawing a
     marquee, and frames let the press fall through to it. Held-space repeats
     must not re-trigger, and typing in a field is never a pan. */
  useEffect(() => {
    function isTyping(e: KeyboardEvent) {
      const t = e.target as HTMLElement
      return t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable
    }
    /* WebKit hides the pointer after every key the page handles, held-space
       repeats included (spaceScroll.ts), so with nothing focused the key is
       cancelled only when it would scroll. Anything focused keeps it cancelled:
       space is that element's own press (a <select> opens). */
    function startPan(e: KeyboardEvent) {
      const focused = document.activeElement && document.activeElement !== document.body
      if (focused || spaceWouldScroll(lastPressed, e.shiftKey)) e.preventDefault()
      if (!useStore.getState().panMode) useStore.getState().setPanMode(true)
    }
    /* a chrome button keeps focus after a click (a layer's eye), and space
       would press it again on keyup. Clicked there, space is still the pan, as
       in Figma: the button lets go of focus before its own handlers run, since
       some (the layer row's eye) keep space from bubbling. Reached by the
       keyboard, space is the keyboard's press and no pan. `:focus-visible`
       cannot tell the two apart: Chromium turns it on at the keydown itself,
       so the last input is tracked instead. Only controls are caught this
       early: Radix menus skip their own space once it is default-prevented. */
    let byPointer = false
    let lastPressed: Element | null = null
    function onPointerDownCapture(e: PointerEvent) {
      byPointer = true
      lastPressed = e.target instanceof Element ? e.target : null
    }
    function onDownCapture(e: KeyboardEvent) {
      if (e.key !== ' ') {
        byPointer = false
        return
      }
      if (isTyping(e) || !byPointer || (e.target instanceof Element && e.target.closest('[role="dialog"]'))) return
      const control = (e.target as HTMLElement).closest<HTMLElement>(PRESSABLE)
      if (!control) return
      control.blur()
      /* this keydown still reaches the control (a Radix trigger would reopen
         its menu), so it is always cancelled; the repeats land on the body */
      e.preventDefault()
      startPan(e)
    }
    function onDown(e: KeyboardEvent) {
      if (e.key !== ' ' || isTyping(e)) return
      if (!byPointer && (e.target as HTMLElement).closest(PRESSABLE)) return
      startPan(e)
    }
    function onUp(e: KeyboardEvent) {
      if (e.key === ' ') useStore.getState().setPanMode(false)
    }
    const reset = () => useStore.getState().setPanMode(false)
    window.addEventListener('pointerdown', onPointerDownCapture, true)
    window.addEventListener('keydown', onDownCapture, true)
    window.addEventListener('keydown', onDown)
    window.addEventListener('keyup', onUp)
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('pointerdown', onPointerDownCapture, true)
      window.removeEventListener('keydown', onDownCapture, true)
      window.removeEventListener('keydown', onDown)
      window.removeEventListener('keyup', onUp)
      window.removeEventListener('blur', reset)
      reset()
    }
  }, [])

  /* Bare shortcut keys pick a tool, Esc returns to Select — bare keys
     only (no modifiers), and never while typing in a field. Esc is the one
     exception for canvas composers: it drops their draft and returns to Select.
     Other fields keep Escape for their own editing behavior. Z is the Zoom
     tool only while it is held: letting go returns to the tool
     before it. The key-up is read by `code` too, since ⌥ held for a zoom-out
     changes the typed character on macOS. */
  useEffect(() => {
    function release() {
      const held = zoomHeld.current
      if (!held) return
      zoomHeld.current = null
      const s = useStore.getState()
      if (s.tool === 'zoom') s.setTool(held.previous)
    }
    function onKeyUp(e: KeyboardEvent) {
      if (e.code === 'KeyZ' || pressedKey(e) === 'z') release()
    }
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return
      /* an open menu's typeahead keeps its letters, and its Esc only closes it */
      if (isMenuTarget(e.target)) return
      if (e.key === 'Escape') {
        if (isTypingTarget(e.target) && !e.target.closest('[data-comment-ui], [data-drawing-input]')) return
        if (useStore.getState().tool !== 'select') useStore.getState().setTool('select')
        return
      }
      if (isTypingTarget(e.target)) return
      const next = toolForKey(pressedKey(e))
      if (!next) return
      e.preventDefault()
      const previous = useStore.getState().tool
      if (next === 'zoom') zoomHeld.current ??= { previous }
      else zoomHeld.current = null
      useStore.getState().setTool(next)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', release)
    }
  }, [])

  /* ⌥ turns the Zoom tool's cursor into zoom-out, the way a click would go */
  useEffect(() => {
    if (tool !== 'zoom') return
    const sync = (e: KeyboardEvent) => setAltHeld(e.altKey)
    const reset = () => setAltHeld(false)
    window.addEventListener('keydown', sync)
    window.addEventListener('keyup', sync)
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('keydown', sync)
      window.removeEventListener('keyup', sync)
      window.removeEventListener('blur', reset)
      reset()
    }
  }, [tool])

  /* a long touch press opens the background menu, later than Radix would */
  const hold = useTouchHold()

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    hold.onPointerDown(e)
    const target = e.target as HTMLElement
    /* a locked frame lets the press through (FrameView.startDrag), and the
       stage treats it as empty canvas: a click clears, a drag marquees. So
       does a frame that failed to render (FrameFailed): no FrameView is
       there to take the press. */
    const isBackground =
      e.target === e.currentTarget ||
      target.classList.contains('world') ||
      !!target.closest('[data-frame-locked], [data-frame-failed]')
    const s = useStore.getState()
    const action = resolvePointerAction({
      tool: s.tool,
      target: isBackground ? 'background' : 'frame',
      button: e.button,
      pointerType: e.pointerType,
      spaceHeld: s.panMode,
    })
    /* a press on a frame only reaches the stage when the frame let it through
       (Hand, space held) — anything but a pan on it is the frame's own business */
    if (action === 'pan') return startPan(e, isBackground)
    if (action === 'marquee') startMarquee(e)
    if (action === 'zoom') startZoom(e)
    if (action === 'comment-canvas') {
      /* a finger that moves is a pan, a finger that lifts in place is a
         comment: the pan follows the movement, the comment checks the
         distance on release and only opens when there was none */
      if (e.pointerType === 'touch') startPan(e, isBackground)
      startCanvasComment(e)
    }
    /* the Comment tool on a frame, by finger: the frame opens the comment
       on a tap (FrameView) and lets the press through, so a finger that
       moves pans here, as it does on the empty canvas */
    if (action === 'comment' && e.pointerType === 'touch') startPan(e, isBackground)
  }

  /* the Comment tool on empty canvas: a click (not a drag) opens the composer
     at that point; the pin lands there when the comment is posted. Any
     composer already open was closed by the press (CanvasComments). */
  function startCanvasComment(e: React.PointerEvent) {
    const origin = { x: e.clientX, y: e.clientY }
    const point = toWorld(e.clientX, e.clientY)
    /* the composer hangs beside the pin on whichever side keeps it on the
       visible stage (the side panel overlays the stage's right edge) */
    const rect = e.currentTarget.getBoundingClientRect()
    const placement = placeComposer(e.clientX, rect.left, rect.right - insets.right)
    function onUp(ev: PointerEvent) {
      window.removeEventListener('pointerup', onUp)
      if (Math.abs(ev.clientX - origin.x) + Math.abs(ev.clientY - origin.y) > 3) return
      select(null)
      setComposeAt({ x: point.x, y: point.y, placement, at: Date.now() })
    }
    window.addEventListener('pointerup', onUp)
  }

  function startPan(e: React.PointerEvent, isBackground: boolean) {
    e.currentTarget.setPointerCapture(e.pointerId)
    setPanning(true)
    setPanCover(e.pointerType !== 'touch')
    const unlockSelection = lockTextSelection()
    let last = { x: e.clientX, y: e.clientY }
    let moved = false

    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== e.pointerId) return
      const dx = ev.clientX - last.x
      const dy = ev.clientY - last.y
      if (Math.abs(dx) + Math.abs(dy) > 2) moved = true
      last = { x: ev.clientX, y: ev.clientY }
      /* a pinch owns the viewport while it lasts; keep tracking the finger
         so the pan resumes from where it is, not from where the pinch began.
         A finger whose hold opened a menu holds the canvas still. */
      if (gesture.pinching || gesture.held === e.pointerId) return
      const vp = useStore.getState().viewport
      useStore.getState().setViewport({ ...vp, x: vp.x + dx, y: vp.y + dy })
    }
    /* a cancelled pointer (touch or pen taken by the system) ends the pan
       too, but is not a click */
    function onCancel(ev: PointerEvent) {
      if (ev.pointerId === e.pointerId) end()
    }
    function end() {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      setPanning(false)
      setPanCover(false)
      unlockSelection()
    }
    function onUp() {
      end()
      if (!moved && isBackground) select(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  /* the Zoom tool: a click zooms in on the point (⌥ out), a drag draws a box
     (shown as the marquee) and zooms onto it on release */
  function startZoom(e: React.PointerEvent) {
    /* a second finger is a pinch, which zooms on its own */
    if (!e.isPrimary || gesture.pinching) return
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const unlockSelection = lockTextSelection()
    const rect = el.getBoundingClientRect()
    const origin = { x: e.clientX - rect.left, y: e.clientY - rect.top }
    let box: { x: number; y: number; width: number; height: number } | null = null

    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== e.pointerId) return
      /* a pinch took over: it owns the camera, and lifting a finger after
         it must not zoom again */
      if (gesture.pinching) return end()
      const x = ev.clientX - rect.left
      const y = ev.clientY - rect.top
      const width = Math.abs(x - origin.x)
      const height = Math.abs(y - origin.y)
      box =
        Math.max(width, height) >= ZOOM_DRAG_MIN
          ? { x: Math.min(x, origin.x), y: Math.min(y, origin.y), width, height }
          : null
      if (!box) return setMarquee(null)
      const vp = useStore.getState().viewport
      setMarquee({
        x: (box.x - vp.x) / vp.zoom,
        y: (box.y - vp.y) / vp.zoom,
        width: width / vp.zoom,
        height: height / vp.zoom,
      })
    }
    function onCancel(ev: PointerEvent) {
      if (ev.pointerId === e.pointerId) end()
    }
    /* Esc drops the box without zooming */
    function onKey(ev: KeyboardEvent) {
      if (ev.key === 'Escape') end()
    }
    function end() {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey)
      endZoomGesture.current = null
      setMarquee(null)
      unlockSelection()
    }
    function onUp(ev: PointerEvent) {
      if (ev.pointerId !== e.pointerId) return
      end()
      if (gesture.pinching) return
      const vp = useStore.getState().viewport
      const limits = { min: MIN_ZOOM, max: MAX_ZOOM }
      const stage = { width: el.clientWidth, height: el.clientHeight }
      useStore
        .getState()
        .setViewport(
          box
            ? zoomToBox(vp, box, stage, insetsRef.current, limits)
            : zoomAtPoint(vp, origin, ev.altKey ? 1 / ZOOM_TOOL_STEP : ZOOM_TOOL_STEP, limits),
        )
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey)
    endZoomGesture.current = end
  }

  function startMarquee(e: React.PointerEvent) {
    e.currentTarget.setPointerCapture(e.pointerId)
    const origin = toWorld(e.clientX, e.clientY)
    /* ⇧-marquee adds to what is already selected */
    const keep = e.shiftKey ? useStore.getState().selectedIds : []
    const unlockSelection = lockTextSelection()
    let moved = false

    function onMove(ev: PointerEvent) {
      const cur = toWorld(ev.clientX, ev.clientY)
      const zoom = useStore.getState().viewport.zoom
      if (Math.abs(cur.x - origin.x) * zoom + Math.abs(cur.y - origin.y) * zoom > 3) moved = true
      if (!moved) return
      const rect = {
        x: Math.min(origin.x, cur.x),
        y: Math.min(origin.y, cur.y),
        width: Math.abs(cur.x - origin.x),
        height: Math.abs(cur.y - origin.y),
      }
      setMarquee(rect)
      const frames = currentPageCanvas()?.frames ?? []
      /* a hidden frame is not on the stage to be lassoed, and a locked one is
         not the marquee's to take */
      const hits = frames
        .filter(
          (f) =>
            !f.hidden &&
            !f.locked &&
            f.x < rect.x + rect.width &&
            f.x + f.width > rect.x &&
            f.y < rect.y + rect.height &&
            f.y + f.height > rect.y,
        )
        .map((f) => f.id)
      useStore.getState().selectMany([...keep, ...hits.filter((id) => !keep.includes(id))])
    }
    function onCancel(ev: PointerEvent) {
      if (ev.pointerId === e.pointerId) end()
    }
    function end() {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      setMarquee(null)
      unlockSelection()
    }
    function onUp() {
      end()
      /* a plain click on empty canvas clears the selection */
      if (!moved && !e.shiftKey) select(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  function onPointerMove(e: React.PointerEvent) {
    drawing.onPointerMove(e)
    const { x, y } = toWorld(e.clientX, e.clientY)
    sendCursor(Math.round(x), Math.round(y))
  }

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={ref}
            /* `stage` is a behaviour hook, not a style: frameClipboard.ts queries
           `.stage` to map screen coordinates into the canvas. No CSS is
           attached to it — everything visual is in the utilities beside it. */
            className={cn(
              'stage absolute inset-0 touch-none',
              /* A pan changes the stage's own cursor and nothing under it:
                 swapping the descendant rule too ([&_*]) restyled every
                 element on the canvas at the press and at the release. The
                 closed hand over the frames comes from the cover below. */
              panning
                ? cn('cursor-grabbing!', (panMode || tool === 'hand') && '[&_*]:cursor-grab!')
                : panMode || tool === 'hand'
                  ? 'cursor-grab! [&_*]:cursor-grab!'
                  : tool === 'zoom'
                    ? ZOOM_CURSOR[altHeld ? 'out' : 'in']
                    : tool === 'comment'
                      ? COMMENT_CURSOR
                      : isDrawingTool(tool)
                        ? tool === 'text'
                          ? 'cursor-text! [&_:not([data-comment-ui]_*)]:cursor-text!'
                          : tool === 'path'
                            ? PEN_CURSOR[drawing.penCursor]
                            : 'cursor-crosshair! [&_:not([data-comment-ui]_*)]:cursor-crosshair!'
                        : 'cursor-default',
            )}
            style={{ ...bounds, ...paperStyle(paper), ...(tool === 'comment' ? commentCursorStyle() : null) }}
            onPointerDownCapture={(e) => {
              leaveOutsideField(e)
              drawing.onPointerDown(e)
            }}
            onDoubleClickCapture={drawing.onDoubleClick}
            onTouchStartCapture={drawing.onTouchStart}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onContextMenu={(e) => {
              /* a finger opens it by holding (useTouchHold), not the browser's long press */
              if (hold.blocks(e)) return
              /* frames stop the event on their own trigger, so anything arriving
                 here is the empty canvas — except a right-click on a frame's
                 chrome overlay, which is not a menu target at all */
              const isBackground = e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('world')
              /* Paste and New frame are both edits */
              if (!isBackground || readOnly) return e.preventDefault()
              /* Paste drops the frame where the click landed. The menu's own
                 box is not that point: Radix positions it after mount, and
                 flips it away from a viewport edge. */
              bgAt.current = { x: e.clientX, y: e.clientY }
            }}
          >
            {/* the pixel grid over the bare paper. Each frame draws its own over
                its document (FrameView's PixelGrid), under its pins, threads and
                grips, so nothing the canvas puts over the frames is gridded;
                it never takes the pointer */}
            <div
              hidden
              data-pixel-grid="paper"
              className="pointer-events-none absolute left-0 top-0 h-[calc(100%+16px)] w-[calc(100%+16px)] origin-top-left will-change-transform"
              style={pixelGridLines(1)}
              ref={pixelGridRef}
            />
            {/* culled frames drawn on the GPU, under the frame stack (doop:gpu) */}
            <StagePictures frames={canvas?.frames ?? NO_FRAMES} stage={ref} />
            {/* `world` is likewise a behaviour hook: pan hit-testing checks
            classList.contains('world') to tell background from frame */}
            <div
              className="world absolute left-0 top-0 origin-top-left will-change-transform data-rezoom:**:transition-none!"
              ref={worldRef}
            >
              <CommentThreadLayer.Provider value={threadLayer}>
                <FrameLabelLayer.Provider value={labelLayer}>
                  <FrameStack frames={canvas?.frames ?? []} layoutZoom={layoutZoom} onFollowLink={followFrameLink} />
                </FrameLabelLayer.Provider>
                <GhostFrames />
                <FlowOverlay />
                <GuideLines stage={ref} />
                <PrototypeOverlay />
                <PrototypeAnchorPreview />
                <SnapGuides />
                <MeasureOverlay />
                <CanvasComments composeAt={composeAt} onComposeDone={dismissCompose} />
                {showCursors && <Cursors />}
                {drawing.preview}
                {marquee && (
                  <div
                    className="pointer-events-none absolute bg-brand/10 [box-shadow:inset_0_0_0_calc(1px/var(--zoom,1))_var(--brand)]"
                    style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }}
                  />
                )}
              </CommentThreadLayer.Provider>
            </div>
            {/* the selected frame's size badge, in screen px (FrameLabelLayer); after
                the world so no frame, however it stacks, covers it */}
            <div className="pointer-events-none absolute inset-0" data-stage-labels="" ref={attachLabelLayer} />
            {/* an open comment thread, in screen px above the badges, so no
                badge covers it; CommentPin keeps it on its pin */}
            <div data-comment-ui className="pointer-events-none absolute inset-0" ref={setThreadLayer} />
            {showRulers && <Rulers stage={ref} />}
            {/* While a pan lasts, the closed hand is this one element's cursor
                (doubled class: it has to win over the Hand tool's descendant
                rule), shown and hidden without touching anything else. */}
            <div hidden={!panCover} data-pan-cover="" className="absolute inset-0 z-50 [&&]:cursor-grabbing!" />
          </div>
        </ContextMenuTrigger>
        <FollowFrame />

        {pageLoading && (
          <div
            role="status"
            data-page-loading
            className="pointer-events-none absolute top-[calc(var(--chrome-top,0px)+16px)] left-1/2 z-[35] -translate-x-1/2 rounded-pill bg-surface px-3 py-1.5 text-label text-ink-soft shadow-pop"
          >
            {t('stage.pageLoading')}
          </div>
        )}
        {/* the tool rail: a vertical island beside the Layers panel on desktop
            (the page sets --rail-left and --chrome-top), a centred 36px strip
            8px off the bottom on phones and tablets: the zoom pill, the
            working-now line and the access banner stack from its 44px top */}
        <div
          className={cn(
            'absolute bottom-[calc(8px+env(safe-area-inset-bottom))] left-1/2 z-[35] -translate-x-1/2',
            'md:top-[calc(var(--chrome-top,0px)+10px)] md:bottom-auto md:left-[var(--rail-left,14px)] md:translate-x-0 md:transition-[left] md:duration-150',
            docked && 'md:top-[var(--chrome-top,0px)] md:bottom-0',
            (uiHidden || hideTools || toolsElsewhere) && 'hidden',
          )}
        >
          {isDrawingTool(tool) && (
            <div
              data-drawing-hint
              className="absolute bottom-full left-1/2 mb-2 flex w-max max-w-[min(340px,90vw)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-pill bg-surface px-3 py-2 text-center text-label text-ink-soft shadow-pop md:top-0 md:bottom-auto md:left-full md:mb-0 md:ml-2.5 md:translate-x-0 md:justify-start md:text-left"
            >
              <span>
                {tool === 'path'
                  ? t('stage.hintPath')
                  : tool === 'text'
                    ? t('stage.hintText', { mod: MOD_KEY })
                    : tool === 'circle'
                      ? t('stage.hintCircle')
                      : t('stage.hintShape')}
              </span>
              {drawing.pathActive && (
                <>
                  <Pressable
                    layout="inline"
                    focus="ring"
                    className="font-semibold text-brand disabled:opacity-40"
                    disabled={!drawing.canFinishPath}
                    onClick={drawing.finish}
                  >
                    {t('stage.finishPath')}
                  </Pressable>
                  <Pressable layout="inline" focus="ring" onClick={drawing.cancel}>
                    {t('common.cancel')}
                  </Pressable>
                </>
              )}
            </div>
          )}
          <Toolbar
            aria-label={t('stage.canvasTools')}
            className={cn(
              'md:w-10 md:flex-col',
              docked && 'md:h-full md:rounded-none md:border-r md:border-line-soft md:shadow-none',
            )}
          >
            {/* one fill slides between tools; the buttons themselves stay
                transparent so the pill is the only thing that moves */}
            <ToolbarHighlight activeKey={tool} />
            {TOOLS.filter((entry) => entry.id !== 'comment' && entry.id !== 'zoom' && toolAllowed(entry.id, role)).map(
              (entry) => (
                <Tooltip
                  key={entry.id}
                  label={t('stage.toolTooltip', { label: t(entry.label), key: entry.key })}
                  side="right"
                >
                  <ToolbarButton
                    aria-label={t(entry.label)}
                    aria-pressed={tool === entry.id}
                    className="relative z-[1] hover:bg-transparent aria-pressed:text-ink"
                    onClick={() => setTool(entry.id)}
                  >
                    {TOOL_ICONS[entry.id]}
                  </ToolbarButton>
                </Tooltip>
              ),
            )}
            <ToolbarDivider className="md:mx-0 md:my-1 md:h-px md:w-[18px]" />
            <ModeSwitch canComment={toolAllowed('comment', role)} />
          </Toolbar>
        </div>

        {(() => {
          /* the zoom keeps its handlers here, wherever it is drawn */
          const zoom = (
            <ZoomControls
              labelRef={zoomLabelRef}
              hidden={uiHidden || hideTools}
              inline={!!zoomSlot}
              onZoomIn={() => ref.current && zoomCentered(ref.current, useStore.getState().viewport.zoom * 1.25)}
              onZoomOut={() => ref.current && zoomCentered(ref.current, useStore.getState().viewport.zoom / 1.25)}
              onZoomTo={(zoom) => ref.current && zoomCentered(ref.current, zoom)}
              onFit={fit}
              onFitSelection={fitSelection}
            />
          )
          return zoomSlot ? createPortal(zoom, zoomSlot) : zoom
        })()}

        {canvas && (
          <ContextMenuContent>
            <ContextMenuItem
              disabled={!hasFrameClip()}
              onSelect={() => pasteFrameAtScreen(canvas.id, bgAt.current.x, bgAt.current.y)}
            >
              {t('stage.paste')}
              <MenuHint>{MOD_KEY}V</MenuHint>
            </ContextMenuItem>
            <ContextMenuItem onSelect={onAddFrame}>{t('stage.newFrame')}</ContextMenuItem>
          </ContextMenuContent>
        )}
      </ContextMenu>
    </>
  )
}

type Mode = 'edit' | 'prototype' | 'comment'

const MODES: { id: Mode; label: PlainMessageKey; icon: React.ReactNode }[] = [
  { id: 'edit', label: 'stage.modeEdit', icon: <EditModeIcon /> },
  { id: 'prototype', label: 'stage.modePrototype', icon: <PrototypeModeIcon /> },
  { id: 'comment', label: 'stage.modeComment', icon: <CommentIcon /> },
]

/** The rail's foot: Edit, Prototype or Comment mode. Comment mode is the
 *  Comment tool (C picks it, Esc drops it back to Select); the other two are
 *  `prototypeMode` with any other tool. Radios, not pressed buttons, so the
 *  tool highlight (which follows `aria-pressed`) never lands on them; the
 *  chosen mode wears a ring instead of the sliding fill. Like any radio
 *  group it is one tab stop, and the arrow keys move and pick. The phone
 *  strip has no room for all three at touch size, so it keeps Comment only
 *  (any tool leaves it; Prototype mode moves to the canvas actions sheet). */
function ModeSwitch({ canComment }: { canComment: boolean }) {
  const t = useT()
  const mode = useStore((s): Mode => (s.tool === 'comment' ? 'comment' : s.prototypeMode ? 'prototype' : 'edit'))
  const pick = (next: Mode) => {
    const s = useStore.getState()
    if (next === 'comment') return s.setTool('comment')
    s.setPrototypeMode(next === 'prototype')
    if (s.tool === 'comment') s.setTool('select')
  }
  const modes = MODES.filter((m) => m.id !== 'comment' || canComment)
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step =
      e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    e.preventDefault()
    /* only the visible radios: the phone strip hides Edit and Prototype */
    const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')].filter((r) => r.offsetParent)
    const at = radios.indexOf(document.activeElement as HTMLElement)
    const next = radios[(at + step + radios.length) % radios.length]
    next?.focus()
    next?.click()
  }
  return (
    <div
      role="radiogroup"
      aria-label={t('stage.canvasMode')}
      className="flex items-center gap-0.5 md:flex-col"
      onKeyDown={onKeyDown}
    >
      {modes.map((m) => (
        <Tooltip key={m.id} label={t(m.label)} side="right">
          <ToolbarButton
            role="radio"
            aria-label={t(m.label)}
            aria-checked={mode === m.id}
            tabIndex={mode === m.id ? 0 : -1}
            className={cn(
              'aria-checked:bg-surface aria-checked:text-ink aria-checked:shadow-ring',
              m.id !== 'comment' && 'max-sm:hidden',
            )}
            onClick={() => pick(m.id)}
          >
            {m.icon}
          </ToolbarButton>
        </Tooltip>
      ))}
    </div>
  )
}

/* the order frames mount in: creation, then id (frames copied together
   share a creation time), neither of which ever changes */
function byCreation(a: Frame, b: Frame) {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** The page's frames, `frames` in paint order (back to front, as the store
 *  keeps them). They mount in creation order and stack by z-index: moving
 *  an iframe in the DOM reloads it, so a restack must not move any. The
 *  layer isolates the stack, so the overlays after it (cursors, guides, the
 *  marquee) stay above every frame. */
function FrameStack({
  frames,
  layoutZoom,
  onFollowLink,
}: {
  frames: Frame[]
  layoutZoom: number
  onFollowLink: (source: Frame, href: string) => void
}) {
  const mounted = useMemo(() => [...frames].sort(byCreation), [frames])
  const rank = useMemo(() => new Map(frames.map((f, i) => [f.id, i + 1])), [frames])
  return (
    <div className="absolute top-0 left-0 isolate">
      {mounted.map((f) =>
        f.hidden ? (
          <HiddenFrameView key={f.id} frame={f} stack={rank.get(f.id)} />
        ) : (
          /* one frame that fails to draw shows in its own box; the rest of
             the page keeps working. A new version of it gets a fresh try. */
          <ErrorBoundary
            key={f.id}
            resetKey={f}
            fallback={(retry) => <FrameFailed frame={f} stack={rank.get(f.id)} retry={retry} />}
          >
            <FrameSlot frame={f} stack={rank.get(f.id)} layoutZoom={layoutZoom} onFollowLink={onFollowLink} />
          </ErrorBoundary>
        ),
      )}
    </div>
  )
}
