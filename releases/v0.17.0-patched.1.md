# v0.17.0-patched.1

Upstream v0.17.0 (was v0.15.0), patches 0001-0060. What changes for people: upstream's skills,
custom agents, Storybook import, workspace link sharing and the doop CLI. Frames are stored lean
and compact, so a token or component change no longer rewrites every frame that uses it. Our
review layout, sharing, operator API and render work carry over unchanged. The patch series is
renumbered: two patches upstream now covers were dropped (a body `:has` restyle fix, and
WebSocket permessage-deflate, which v0.17 has natively). One patch was added to hide the product
chrome v0.17 introduced.

## Before deploying

- **Database dump: yes.** Upstream adds migrations 0060-0066:
  - `skills` and `storybook_sources` tables.
  - `tasks.agent_key`, `components.render_rev`, `workspaces.link_sharing`.
  - `webhooks.canvas_id` and `webhooks.created_by_agent`.
  - `component_revisions`, backfilled from each component's inline history. The inline
    column stays.
- Our own migrations are renumbered 0067-0069 (embed sessions, share link passwords, webhook
  canvases). They keep their original stamps, so a database that already has them skips them:
  migrations are applied by stamp, not by order (patch 0051).

## Deploying

- **Dockerfile:**
  - The runtime is `node:26.13.1-slim` (was `node:22-slim`), and bun is pinned to 1.4.5.
  - The server runs as `node server/index.ts`, with Node stripping the types, not under
    `tsx`. `docker stop` therefore signals the server itself.
- **Dependencies:** `package.json` and `bun.lock` changed (upstream's). The image installs
  them; nothing to add.
- **Stop grace: 20 s or more.** On SIGTERM the server stops taking requests and writes what it
  has waiting: debounced frame saves, row writes and queues. It does this for up to
  `SHUTDOWN_LIMIT_MS` (15 s), then exits. Docker's default grace is 10 s and would cut that
  short. `docker-compose.yml` now sets `stop_grace_period: 20s`; a deployment that is not
  this compose file needs the same.
- **Set `AUTH_IP_HEADERS` behind a proxy.** Sign-in rate limits are now kept per client IP. Behind
  a proxy, with this unset, every visitor shares one limit. Set it to the one single-value header
  your edge overwrites, for example `cf-connecting-ip` behind Cloudflare. That is only safe
  when the app cannot be reached around the proxy. Or list your proxies' exact addresses in
  `AUTH_TRUSTED_PROXIES`.
- **New optional settings:**
  - `IOS_APP_BANNER` (ours, default off). Turns on the App Store banner that v0.17 adds to
    `/c/:id` pages; the browser half also needs `FULL_UI`.
  - `MEMORY_LOG_MS` (300000 in production). Logs one `[memory]` line every 5 minutes.
  - `RENDER_IDLE_CLOSE_MS` (default 2 min). The local Chromium closes when idle, and the next
    render launches it again in about a second.
  - `DOOP_LEAN_FRAME_STORAGE` and `DOOP_COMPACT_FRAME_STORAGE` (both default on). Upstream's
    kill switches for the new frame storage.
  - Also `HOST`, `FEEDBACK_EMAIL` and `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`.
- **Frame storage:**
  - A frame is stored as its source, without the token block or the components' stylesheets.
    Component instances are stored as references.
  - Frames change form on their own next write; nothing is backfilled.
  - A token value or a component's rules change without writing frames. The frames' pictures
    are then redrawn when first asked for, not in the background.

## Checking

- The boot log applies migrations 0060-0066, and 0067-0069 only where they are missing. The
  server listens and `/healthz` answers.
- Within 5 minutes the log has a `[memory]` line.
- Home shows no star card and the canvas still opens in the reviewer layout. Frame pictures
  appear on a page opened from a fresh browser.
- A restart (`docker stop`) logs one `[shutdown]` line before the process exits.

## Rolling back

- Point the deployment at `v0.15.0-patched.3` **and restore the dump**. Frames this build
  writes are stored in compact and lean form, and that older build cannot read them. Edits made
  after the dump are lost. Turning off the two storage switches does not convert frames that are
  already stored, so it does not make a rollback safe.
