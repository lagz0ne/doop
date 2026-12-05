Upstream v0.17.0, patches 0001-0062. One fix to frame pictures: after an edit, the canvas shows
the frame's picture of that edit, not the one from before it (0062).

## Before deploying

- Database dump: no. No migrations, dependency, Dockerfile or environment changes since
  v0.17.0-patched.2.

## Checking

- Zoom out on a canvas until frames show as pictures, have an agent edit one of them twice a few
  seconds apart, and the picture shows the last edit without a reload.

## Rolling back

- To `v0.17.0-patched.2`: no database restore needed (same migrations, same frame storage).
