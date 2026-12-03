# v0.17.0-patched.2

Upstream v0.17.0, patches 0001-0061. One fix to the reviewer dock on a desktop: the page picker
names the page shown again, and the faces menu is no longer squeezed (0061).

## Before deploying

- Database dump: no. No migrations, dependency, Dockerfile or environment changes since
  v0.17.0-patched.1.

## Checking

- On a desktop-width window (900px or wider), a canvas in the reviewer layout shows the page's
  name in the dock's page picker, and the faces trigger shows the faces and a chevron.

## Rolling back

- To `v0.17.0-patched.1`: no database restore needed (same migrations, same frame storage).
- Further back, to `v0.15.0-patched.3`, still needs the dump taken before v0.17.0-patched.1.
