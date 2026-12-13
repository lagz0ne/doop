# NEXT

Upstream v0.17.0 (unchanged), patches 0001-0064. The image runs tini as PID 1, so the Chromium
helper processes that each browser launch leaves behind are reaped and no longer pile up as
zombies (0064).

## Before deploying

- Database dump: no. No migrations, dependency or environment changes since v0.17.0-patched.4.

## Deploying

- Dockerfile: the runtime stage installs Debian's `tini` and sets
  `ENTRYPOINT ["/usr/bin/tini", "--"]`. The CMD is the same (`node server/index.ts`).
- A deployment that overrides the image's entrypoint loses tini. One that overrides only the
  command keeps it. Docker's `--init` is not necessary with this image.
- Stopping is unchanged: tini sends SIGTERM on to node, the server shuts down as before, and
  the container exits with node's status. Keep the stop grace above 15 s.

## Checking

- In the container, PID 1 is `tini` and `node server/index.ts` is its child
  (`cat /proc/1/comm` gives `tini`).
- After a few screenshots and 2 minutes idle, the container has no `<defunct>` chromium or
  chrome_crashpad processes.

## Rolling back

- To `v0.17.0-patched.4`: no database restore needed. The zombies come back.
