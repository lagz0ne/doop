# NEXT

Upstream v0.17.0 (unchanged), patches 0001-0063. The server's Chromium no longer downloads
browser components at each launch, which wrote about 100 MB to the container's disk per launch (0063).

## Before deploying

- Database dump: no. No migrations, dependency, Dockerfile or environment changes since
  v0.17.0-patched.3.

## Checking

- After a few screenshots or frame pictures and 2 minutes idle, the container's disk writes
  no longer step up by about 100 MB per burst of renders.
- `GET /healthz/renderer` still answers, and frame pictures and MCP screenshots still render.

## Rolling back

- To `v0.17.0-patched.3`: no database restore needed (same migrations, same frame storage).
