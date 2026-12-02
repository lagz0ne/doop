# doop build

A patched build of [doop](https://github.com/kgoedecke/doop), the multiplayer design canvas for
people and AI agents. This repo does not contain doop's code as something to edit. It holds
**upstream, pinned and untouched**, plus **our changes as patches and transforms**, plus the
tool that combines them.

This repo is public and kept neutral: nothing about a particular deployment (hostnames,
accounts, canvases, infrastructure ids, local paths, the apps that use it) goes into tracked
files, patches or commit messages. That lives in git-ignored files: `CLAUDE.local.md` (this
manual's local half, which Claude Code loads too), `.env.local` (settings for the tools, keys
in `.env.example`) and `local/` (notes, deploy log, hooks).

## The rule

**Never change doop's code directly. Patch or transform it.**

- `vendor/doop` is upstream (git submodule → github.com/kgoedecke/doop), checked out at the
  pinned tag. Never edit, commit or build in it. `bin/doop check` fails if it isn't pristine.
- `patches/NNNN-*.patch` are our code changes, one commit each (`git format-patch` output),
  applied in order with `git am`.
- `transforms/NN-*` are scripts that rewrite the tree mechanically, run after the patches
  (see `transforms/README.md`).
- `build/doop` is **generated** (git-ignored, a worktree of vendor): pin + patches + transforms.
  Work happens there, but only what you `export` survives. `bin/doop apply` rebuilds it from scratch.
- A side worktree of vendor (`build/<name>`, for work in parallel) is a scratch tree too: commit
  there in patch form (one conventional commit per patch), then bring the commits into build/doop
  (`bin/doop edit`, `git cherry-pick`), `bin/doop export` and `bin/doop check --test`. Never
  release, deploy or hand anyone a build from a side tree. `bin/doop status` lists every side tree
  holding work that is not in `patches/` yet.
- Every session working on doop follows this. A change that is not a patch in `patches/` (or a
  transform) does not exist: it is not reviewed, not released and lost on the next rebuild.

## Layout

| path | what |
|---|---|
| `vendor/doop` | upstream doop, pinned (submodule; its git dir also has the remote releases are pushed to, `fork` by default) |
| `patches/` | our changes, in order |
| `transforms/` | scripted rewrites, in order |
| `bin/doop` | the tool (below); `bin/shims/bunx` lets doop's own git hooks run |
| `bin/doopctl` | users, sharing, canvas owners and agent keys on a running doop (below) |
| `build/doop` | generated: pin + patches + transforms (keeps its `node_modules`, `dist`, `data` across rebuilds) |
| `build/base` | generated: the pristine pin, for A/B perf runs |
| `perf/` | render-perf harness and results (`perf/README.md`); traces in `perf/out/` (ignored) |
| `docs/history.md` | what we changed and why, and the decisions behind it |
| `releases/` | per-release notes for whoever deploys (`NEXT.md`, then `<tag>.md`; `README.md` says what goes in) |
| `.env.example` | the settings `bin/doop` and `bin/doopctl` read from `.env.local` |

## bin/doop

    bin/doop status            # pin, patches, transforms, build state, last release (and deploy)
    bin/doop apply             # build/doop := pin + patches + transforms
    bin/doop edit              # build/doop := pin + patches, on branch 'work'
    bin/doop commit -m "…"     # git commit in build/doop (doop's lint-staged + commitlint run)
    bin/doop export            # build/doop's commits → patches/ (rewrites the series)
    bin/doop check [--test]    # vendor pristine, everything applies (--test: typecheck + vitest)
    bin/doop check --browser  # --test plus the ~30 browser test files (Playwright's Chromium)
    bin/doop base              # build/base := pristine pin
    bin/doop serve [--base]    # local production doop on :4477 (patched) / :4478 (base), for perf
    bin/doop release [--push]  # tag <upstream>-<suffix>.<n>, move the release branch, push
    bin/doop upgrade <tag>     # move the pin to a new upstream tag, re-apply, refresh patches

`apply`/`edit` refuse to throw away uncommitted or unexported work in build/doop; `--force`
(before the command) overrides. Release naming, the push remote, the committer and the
post-release hook come from `.env.local` (`.env.example` lists them and their defaults).

## bin/doopctl

Manages a running doop through its operator API (`/api/operator`, our `feat(operator)` patch):
accounts, canvas sharing, canvas owners, agent keys and webhooks. `bin/doopctl --help` lists everything.

    bin/doopctl users                              # accounts
    bin/doopctl users create <email> [--name N]    # works while sign-up is closed; prints a password once
    bin/doopctl share "<canvas name>"              # who can open a canvas, and its link setting
    bin/doopctl share add <canvas> <email>...      # members (accounts must exist)
    bin/doopctl share link <canvas> none|view|comment|review|edit [--password-stdin | --no-password]
    bin/doopctl keys create <email> <name>         # MCP agent key; secret printed once
    bin/doopctl webhooks <email>                   # an account's webhooks
    bin/doopctl webhooks create <email> <url> [<canvas>...] [--events E,…|all]  # secret printed once
    bin/doopctl webhooks enable|disable|test|delete <email> <id>

An agent key is also how a script reads a frame's HTML: `GET /api/frames/:id/html` with
`Authorization: Bearer dpk_…` (view role; our `feat(api)` patch). Agents start comment threads
over MCP with `add_comment` (`feat(mcp)`).

- **Talks to the server, never the database.** Canvas members, owners and link access live in
  the server's memory with write-through, so a direct database write is lost or ignored.
- **Token:** `DOOP_ADMIN_TOKEN`, else the file `DOOP_ADMIN_TOKEN_FILE`, else
  `~/.config/doop/admin-token` (mode 600). The server side is off until the instance has the
  same `DOOP_ADMIN_TOKEN` (32+ chars). Whoever holds it controls every account and canvas.
- **Target:** `--url` / `DOOP_URL`, default `http://localhost:4477` (`bin/doop serve`).
  `--connect` / `DOOP_CONNECT` opens the connection to another address with TLS and Host kept,
  for an instance whose proxy admits `/api/operator` from loopback only.
  Or keep the API off the proxy in doop itself: `DOOP_OPERATOR_LISTEN=[host:]port` (patch 0026)
  serves it on a listener of its own and not on `PORT`, and `--url` points there;
  `DOOP_OPERATOR_DIRECT_ONLY=true` (0025) refuses proxied requests, but only behind a proxy that
  adds `X-Forwarded-For` or `Forwarded`.
- **Safety:** passwords never go in argv (`--password-stdin`, or the server generates one).
  Destructive commands ask for "yes", or need `--yes` when there is no terminal. `users delete`
  shows which canvases go with the account first. Every write is logged by the server as
  `[operator] …`.

## Workflows

**Change doop (new patch, or amend one):**
1. `bin/doop edit`
2. Change files in `build/doop`, then `bin/doop commit -am "perf(canvas): …"`. Use one commit
   per patch with a conventional message (doop's commitlint enforces it); the message body
   is the patch's documentation, so say why and give numbers. To amend or split an existing
   patch, `git -C build/doop rebase -i <pin>`.
3. `bin/doop export && bin/doop check --test`
4. Commit `patches/` in this repo.

**Mechanical change:** add `transforms/NN-name`, then `bin/doop apply` to see the result, then commit it.

**Upgrade upstream:** `bin/doop upgrade vX.Y.Z`. If a patch conflicts, resolve it in
`build/doop`, run `git -C build/doop am --continue`, then `bin/doop export`. Check that every
transform still applies, then `bin/doop check --test` and commit (`vendor/doop` + `patches/`).

**Release:**
1. If anything changes that the deployment must act on, write `releases/NEXT.md` for whoever
   deploys it (format in `releases/README.md`). That means migrations (a dump first?),
   dependencies, the Dockerfile, the environment, or behaviour a supervisor or proxy must
   allow for. The release refuses without it when migrations, `package.json`/`bun.lock`, the
   Dockerfile, compose or `.env.example` changed since the last release.
2. Commit this repo first; a release must come from a commit.
3. `bin/doop release --push`. It tags the build `vX.Y.Z-<suffix>.N`, moves the release branch
   and pushes both. A deployment builds doop's own Dockerfile from that tag.
   - The notes go into the tag's message and onto the tag's GitHub release.
   - `NEXT.md` becomes `releases/<tag>.md`, committed and pushed.
4. `DOOP_POST_RELEASE` (if set) is run with the tag and the notes' path, e.g. to ask for the
   deploy with the notes attached.

## Facts

- Builds are reproducible. `git am --committer-date-is-author-date` with a fixed committer
  (`DOOP_COMMITTER_NAME/EMAIL`) means the same pin and patches give the same commit hash.
  `bin/doop status` shows what is released; `patches/` can be ahead of it.
- Patches must not need Dockerfile or dependency changes unless whoever deploys is told.
- Local `build/*/data` is throwaway perf data.
- bun: `bin/doop` puts `~/.bun/bin` and a `bunx` shim on PATH. Use `bin/doop commit` (or put
- node: since v0.17 doop runs on the Node its `.node-version` names (26), and its tests refuse
  another major. `check --test` and `serve` stop with a message when the node on PATH is
  another one; `DOOP_NODE_BIN` (`.env.example`) puts a directory holding the right node first.
  They also run `bun install` again whenever `build/doop/bun.lock` changed since the last one.
  `bin/shims` and bun on PATH) when committing in build/doop, or doop's husky hooks fail.
- `bun install` and `vite build` are slow on a slow disk, so leave `build/doop/node_modules`
  in place.
- Render switches, each a `localStorage` key read at load (set it, then reload), per browser:
  `doop:cull='off'` (0001: every frame a live document again), `doop:cull-shells='off'` (0032:
  far shells stay in the render tree), `doop:zoom-pictures='on'` or `'off'` (0034: pictures stand
  in for live documents while the zoom moves), `doop:gpu='on'`, `'force'` or `'off'` (0035: culled
  frames drawn on one WebGL2 canvas; `on` needs hardware WebGL2), `doop:backdrops='live'` (0055: a
  sparse, static panel holding other frames goes live by distance again, as any frame). With either of the last two
  unset, the render trial decides it per browser (0038): each page load gets a level, slow frames
  are counted in real pans and zooms, and the browser keeps what is smoother there (the GPU layer
  only ever on hardware WebGL2). `doop:render-trial='off'` turns the trial off (an unset switch is
  then off, and nothing is measured or sent), `'force'` lets a software GL in; its state is
  `doop:render-trial-data`. The two switches are also a pick per browser in Settings → Appearance →
  Canvas renderer (0039: Auto removes the key), and the zoom pill can show a renderer label (a view
  option, off by default, from the zoom menu or that card): GPU, DOM or Live, `· pictures`, and
  auto / set / reload, with each level's reason in its tooltip and the pick in its menu. `docs/history.md` has what each measured and what is not verified.
- Frame pictures (`/i/<id>.webp?preview&s=<level>&v=<version>`) are drawn by the server's
  Chromium. Since 0058 a frame's smallest picture is drawn in the background about 4 s after its
  html or size last changed (not mid-stream, one at a time, after 2 s without an interactive
  render); `PREVIEW_PRERENDER=0` on the server draws only on request. A picture is current when
  its version or its design (html, width, height, 0057) matches, so a move or a rename keeps it.
  A frame still waiting for its picture pulses (0059) instead of showing white.
- Render reports: each browser in the trial posts its counts to `/api/telemetry/render` (0037: a
  closed schema, nothing about the canvas or the account). The server forwards them as OTLP/HTTP
  JSON logs when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (with `OTEL_SERVICE_NAME` and
  `OTEL_RESOURCE_ATTRIBUTES`, all optional, in doop's `.env.example`) and drops them otherwise.
  Records: body `render trial`, attributes `doop.render.*` (arm, gesture kind, frames, slow frames,
  each browser's verdicts).
- The UI hides the team/product chrome (Share, Owned/Shared scopes, Community, Automations,
  Integrations, Webhooks, plan line, Help, and on Home the Agents rail section and the "Ask me what
  to design" hero, and on a canvas the getting-started checklist, 0043; since v0.17 also Home's star card and the App Store banner on canvas links, 0060, the banner's server half behind `IOS_APP_BANNER`) behind `FULL_UI` (`src/lib/fullUi.ts`, our `feat(ui)` patch). Workspaces stay.
  Only the entry points are hidden, not the routes. Share comes back for a canvas's own people,
  owner and members (0019, 0031: the link's level and an optional password; visitors give a name,
  and the password, at a door). An MCP agent's account owns what it creates; hand a canvas to its
  person with `doopctl share owner`, or let them share it as a member.
  With FULL_UI off the editor also uses a reviewer layout (patch 0012, `CanvasDock.tsx`): one
  dock along the bottom instead of the top bar, tool rail and side rail. It keeps to reviewing
  (0041): the dock's tools are the Hand and Comment (a key-picked tool or Prototype mode shows as a
  pressed way back while on), nothing of the agents (no AI activity, Connect AI, Tasks, Activity or
  Memory; the side panel is the comments alone), and no left panel. The dock holds navigation and
  review (0044, 0046: back and the canvas's name are a faint label at the top left instead): Hand,
  Comment, the zoom, a page picker (a pick-one menu; adding and
  renaming pages is the full editor's), and the faces of who is here, which open one menu for the
  rest (follow a person or go to an agent's frame, 0045: the faces themselves are pictures; then
  comments panel, import, export, share, design panel, settings, your name); no renderer label.
  The review panel at `/embed` uses the same layout (0013), and so do phones (0020, 0041,
  0044: back, Hand, Comment, the zoom %, Comments, the page picker and ••• in one thumb-sized dock,
  Present inside •••). The docked panel layout shows the full editor. A phone only reviews (0027:
  `store.reviewOnly` caps the role at review on the client, no tool list or Prototype mode, a finger
  pans in Hand and Comment, the page itself does not zoom, a context menu needs a 1600 ms hold,
  `TOUCH_HOLD_MS` in `src/lib/touchHold.ts`).
  `localStorage['doop:full-ui']='on'` plus a reload brings it back in one browser.
