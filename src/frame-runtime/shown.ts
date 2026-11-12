import { postToEditor } from './channel'

/* The canvas keeps a frame's preview picture over this document until the
   document has something to show (FrameView). The first HTML to arrive is
   not that yet: its stylesheets, web fonts and images are still loading,
   and a paint before them is a blank frame, then unstyled content in a
   fallback face. So the first render is announced once those have settled
   (bounded: a slow resource must not hold the picture up for good) and two
   animation frames have passed, which puts a paint behind the message. A
   frame out of view gets no animation frames, so it answers when it comes
   into view and has painted. */
let shownAnnounced = false

export function announceShown(): void {
  if (shownAnnounced) return
  shownAnnounced = true
  let done = false
  const finish = () => {
    if (done) return
    done = true
    requestAnimationFrame(() => requestAnimationFrame(() => postToEditor({ type: 'doop:shown' })))
  }
  setTimeout(finish, 1500)
  let waiting = 1
  const settled = () => {
    if (--waiting > 0) return
    /* a face starts loading at the layout that first needs it */
    requestAnimationFrame(() => void document.fonts.ready.then(finish, finish))
  }
  for (const el of document.querySelectorAll<HTMLLinkElement | HTMLImageElement>('link[rel~="stylesheet"], img')) {
    if (el instanceof HTMLImageElement ? el.complete : !!(el as HTMLLinkElement).sheet) continue
    waiting++
    el.addEventListener('load', settled, { once: true })
    el.addEventListener('error', settled, { once: true })
  }
  settled()
}
