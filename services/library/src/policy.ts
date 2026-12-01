/**
 * F08 policy evaluation. Library is the only authority; callers never cache a decision.
 *
 * Workspace role sets the ceiling. The root folder starts from the workspace role
 * (admins get contributor content rights; administering grants is separate). Each
 * folder inherits its parent's effective role; a restricted folder starts from
 * 'none'; a local grant ('none' | 'viewer' | 'contributor') replaces whatever was
 * inherited for that principal. The result is capped by the ceiling.
 *
 * ponytail: evaluates every folder of the workspace per request (O(folders));
 * fine for thousands of folders, cache per policy revision if it ever shows up in p95.
 */
import type pg from "pg";
import { forbidden, notFound } from "../../../internal/platform/http.ts";
import type { Role } from "./store.ts";

export type ContentRole = "none" | "viewer" | "contributor";
const RANK: Record<ContentRole, number> = { none: 0, viewer: 1, contributor: 2 };
const min = (a: ContentRole, b: ContentRole): ContentRole => (RANK[a] <= RANK[b] ? a : b);

export type FolderRow = { id: string; parent_id: string | null; ancestors: string[]; restricted: boolean; name: string };

export type Access = {
  workspaceId: string;
  principalId: string;
  workspaceRole: Role;
  rootFolderId: string;
  folders: Map<string, FolderRow>;
  roles: Map<string, ContentRole>;
};

export function ceilingOf(role: Role): ContentRole {
  return role === "admin" ? "contributor" : role;
}

export function evaluate(
  workspaceRole: Role,
  folders: FolderRow[],
  grants: Map<string, ContentRole>,
): Map<string, ContentRole> {
  const ceiling = ceilingOf(workspaceRole);
  const roles = new Map<string, ContentRole>();
  for (const f of [...folders].sort((a, b) => a.ancestors.length - b.ancestors.length)) {
    let role: ContentRole = f.parent_id === null ? ceiling : (roles.get(f.parent_id) ?? "none");
    if (f.restricted && f.parent_id !== null) role = "none";
    const local = grants.get(f.id);
    if (local) role = local;
    roles.set(f.id, min(role, ceiling));
  }
  return roles;
}

/** Load the caller's effective access for a workspace. Non-members get a concealing 404. */
export async function loadAccess(db: pg.Pool | pg.ClientBase, workspaceId: string, principalId: string): Promise<Access> {
  const {
    rows: [m],
  } = await db.query<{ role: Role; root_folder_id: string }>(
    `SELECT m.role, w.root_folder_id FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.workspace_id = $1 AND m.principal_id = $2`,
    [workspaceId, principalId],
  );
  if (!m) throw notFound();
  const [{ rows: folders }, { rows: grantRows }] = await Promise.all([
    db.query<FolderRow>(
      `SELECT id, parent_id, ancestors, restricted, name FROM nodes
        WHERE workspace_id = $1 AND kind = 'folder' AND state <> 'trashed'`,
      [workspaceId],
    ),
    db.query<{ folder_id: string; role: ContentRole }>(
      `SELECT g.folder_id, g.role FROM folder_grants g JOIN nodes n ON n.id = g.folder_id
        WHERE n.workspace_id = $1 AND g.principal_id = $2`,
      [workspaceId, principalId],
    ),
  ]);
  return {
    workspaceId,
    principalId,
    workspaceRole: m.role,
    rootFolderId: m.root_folder_id,
    folders: new Map(folders.map((f) => [f.id, f])),
    roles: evaluate(m.role, folders, new Map(grantRows.map((g) => [g.folder_id, g.role]))),
  };
}

export function roleIn(access: Access, folderId: string): ContentRole {
  return access.roles.get(folderId) ?? "none";
}

/** Require a role on a folder: invisible -> 404, visible but insufficient -> 403. */
export function requireRole(access: Access, folderId: string, needed: Exclude<ContentRole, "none">): void {
  const role = roleIn(access, folderId);
  if (role === "none") throw notFound();
  if (RANK[role] < RANK[needed]) throw forbidden();
}

export function requireAdmin(access: Access): void {
  if (access.workspaceRole !== "admin") throw forbidden();
}

/** Folder IDs the caller can read, for filtering listings and search before pagination. */
export function readableFolders(access: Access): string[] {
  return [...access.roles].filter(([, r]) => r !== "none").map(([id]) => id);
}

/** Breadcrumb trail with concealed ancestors omitted (F08-A05). */
export function visibleTrail(access: Access, folderId: string): { id: string; name: string }[] {
  const f = access.folders.get(folderId);
  if (!f) return [];
  return [...f.ancestors, f.id]
    .filter((id) => roleIn(access, id) !== "none")
    .map((id) => ({ id, name: access.folders.get(id)!.name }));
}
