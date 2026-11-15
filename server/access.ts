import type { Canvas, ClientMessage } from '../shared/types.ts'
import { roleAllows, storedLinkAccess, type CanvasRole } from '../shared/canvasRole.ts'
import { hasRole, isWorkspaceMember, linkSharingAllowed } from './workspaces.ts'

/**
 * Canvas access, Figma-style: private by default. The owner always has
 * access; invited members (canvas_members) always have access; so does
 * every member of the workspace a canvas lives in; everyone else gets in
 * only through the share link, at the level its owner set (linkAccess
 * 'view' | 'comment' | 'review' | 'edit' — unset means 'none'). A link with a
 * password (canvas.linkPassword) admits nobody by itself: its visitors come
 * in through the password, as link guests (server/shareLink.ts).
 * Ownerless (pre-auth/legacy) canvases stay open so they can be claimed.
 *
 * Every canvas-scoped surface — REST, the WS join, MCP tools — must gate
 * through canvasRole and the three helpers built on it: canAccessCanvas
 * (read), canCommentCanvas and canEditCanvas. A write gated on read alone
 * hands a view link edit rights.
 */
/**
 * Instance admins. Deliberately NOT consulted by canAccessCanvas: that gate
 * is shared with MCP, so an admin branch there would hand every agent holding
 * an admin's OAuth token read/write on every canvas in the instance. Admins
 * get their own routes (server/admin.ts), and reach a specific canvas by
 * impersonating its owner — which goes through the gate below as that owner,
 * leaving session.impersonatedBy behind as the audit trail.
 */
export function isAdmin(user: { role?: string | null } | undefined): boolean {
  return user?.role === 'admin'
}

/** What this user may do on this canvas, or null for no access at all. The
 *  owner, invited members and workspace members edit; anyone else gets the
 *  share link's level. */
export function canvasRole(userId: string | undefined, canvas: Canvas): CanvasRole | null {
  if (!canvas.ownerId) return 'edit'
  if (!userId) return null
  if (hasDurableCanvasAccess(userId, canvas)) return 'edit'
  return openLinkLevel(canvas)
}

/** The share link's level for anyone holding the link, or null when the link
 *  is off or asks for a password, or its workspace has switched link sharing
 *  off, which closes every link in it whatever was stored. */
function openLinkLevel(canvas: Canvas): CanvasRole | null {
  if (!linkSharingAllowed(canvas.workspaceId)) return null
  if (canvas.linkPassword) return null
  const link = storedLinkAccess(canvas.linkAccess)
  return link ?? null
}

/** What a signed-out visitor may do: look, at most, and only at a canvas
 *  the owner shared by link (any level; the link's comment and edit rights
 *  need an account). An ownerless legacy canvas is left out, since anyone
 *  signed in can claim it. Only the room grants this: REST and MCP still
 *  need a session. */
export function guestCanvasRole(canvas: Canvas): 'view' | null {
  if (!canvas.ownerId) return null
  return openLinkLevel(canvas) ? 'view' : null
}

/** May this user read the canvas (open it, join its room, see its frames)? */
export function canAccessCanvas(userId: string | undefined, canvas: Canvas): boolean {
  return canvasRole(userId, canvas) !== null
}

/** May this user comment, reply, resolve and react? */
export function canCommentCanvas(userId: string | undefined, canvas: Canvas): boolean {
  return roleAllows(canvasRole(userId, canvas), 'comment')
}

/** May this user change the canvas: frames, pages, docs, assets, imports,
 *  agent work, approvals, versions? */
export function canEditCanvas(userId: string | undefined, canvas: Canvas): boolean {
  return roleAllows(canvasRole(userId, canvas), 'edit')
}

/** Durable access only: the owner, invited members and workspace members —
 *  NOT share-link visitors at any level. Gates anything that would outlive the visit itself, like
 *  design-sync keys: a bearer secret minted or read through a share link
 *  would keep writing frames long after the owner turns the link off. */
export function hasDurableCanvasAccess(userId: string | undefined, canvas: Canvas): boolean {
  if (!userId || !canvas.ownerId) return false
  if (canvas.ownerId === userId || !!canvas.memberIds?.includes(userId)) return true
  return !!canvas.workspaceId && isWorkspaceMember(canvas.workspaceId, userId)
}

/** Who may set a canvas's share link (its level and password): anyone who
 *  edits it as a person of the canvas (owner, member, workspace member), as
 *  Google Docs and Figma let editors share by default. Not someone whose
 *  only way in is the link itself, a link guest or an embedded reviewer:
 *  the link would otherwise widen itself. */
export function canSetLink(userId: string | undefined, canvas: Canvas): boolean {
  return hasDurableCanvasAccess(userId, canvas)
}

/** Who may delete a canvas, or move it out of its workspace: its owner,
 *  and the owner/admins of the workspace it lives in — the org keeps
 *  control of the work done in its space. */
export function canManageCanvas(userId: string | undefined, canvas: Canvas): boolean {
  if (!userId) return false
  if (canvas.ownerId === userId) return true
  return !!canvas.workspaceId && hasRole(canvas.workspaceId, userId, 'admin')
}

/** The role an inbound room (WebSocket) message needs: cursors and viewports
 *  for anyone who can read, anything that marks or moves a frame for editors
 *  only. Unknown messages need edit, so a new type is closed until placed. */
export function roomMessageNeeds(msg: ClientMessage): CanvasRole {
  switch (msg.type) {
    case 'join':
    case 'page:load':
    case 'cursor':
    case 'viewport':
      return 'view'
    case 'editing':
    case 'frame:drag':
      return 'edit'
    default:
      return 'edit'
  }
}
