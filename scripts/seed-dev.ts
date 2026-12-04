/**
 * Synthetic dev/CI fixtures (docs/delivery/05-feature-verification.md, canonical fixtures).
 * Refuses to run outside dev/ci. All accounts share DEV_PASSWORD below; never reuse it anywhere real.
 * Each part runs once: accounts/workspaces when there are no principals, the catalog when Plant North has none.
 */
import { createHash } from "node:crypto";
import { assertEnvironment, createPool, env } from "../internal/platform/db.ts";
import * as approvals from "../services/library/src/approvals.ts";
import * as catalog from "../services/library/src/catalog.ts";
import * as store from "../services/library/src/store.ts";

export const DEV_PASSWORD = "plantdocket-dev-password";

const environment = env("PD_ENVIRONMENT");
if (environment !== "dev" && environment !== "ci") throw new Error(`refusing to seed environment ${environment}`);

const pool = createPool(env("PD_LIBRARY_DB_URL"));
await assertEnvironment(pool, { environment, installationId: env("PD_INSTALLATION_ID") });
const op: store.Actor = { type: "operator", id: "seed-dev" };

async function seedAccounts() {
  const ids: Record<string, string> = {};
  const people: [string, string][] = [
    ["admin", "Ada Admin"],
    ["engineer", "Erin Engineer"],
    ["maintenance", "Max Maintenance"],
    ["reader", "Riley Reader"],
    ["outsider", "Olive Outsider"],
    ["disabled", "Dana Disabled"],
  ];
  for (const [key, name] of people) {
    const email = `${key}@plantdocket.test`;
    const { activationToken } = await store.provisionAccount(pool, { email, displayName: name }, op);
    ids[key] = await store.redeemSecret(pool, activationToken, DEV_PASSWORD, op);
  }
  const north = await store.createWorkspace(pool, "Plant North", "admin@plantdocket.test", op);
  const south = await store.createWorkspace(pool, "Plant South", "admin@plantdocket.test", op);
  const admin = { ...op, type: "employee" as const, id: ids.admin! };
  await store.setMembership(pool, north, ids.engineer!, "contributor", admin);
  await store.setMembership(pool, north, ids.maintenance!, "contributor", admin);
  await store.setMembership(pool, north, ids.reader!, "viewer", admin);
  await store.setMembership(pool, north, ids.disabled!, "viewer", admin);
  await store.setMembership(pool, south, ids.engineer!, "viewer", admin);
  await store.setAccountDisabled(pool, "disabled@plantdocket.test", true, op);
  console.log(JSON.stringify({ workspaces: { north, south }, principals: ids }, null, 2));
}

/** Approved documents are inserted directly until the approval workflow (Phase 4) exists. */
async function approvedDoc(ws: string, folderId: string, name: string, authorId: string, mediaType: string, daysAgo: number) {
  const { rows: f } = await pool.query<{ ancestors: string[] }>("SELECT ancestors FROM nodes WHERE id = $1", [folderId]);
  const { rows: n } = await pool.query<{ id: string }>(
    `INSERT INTO nodes (workspace_id, parent_id, kind, name, name_key, ancestors, created_by, category)
     VALUES ($1, $2, 'document', $3, lower($3), $4, $5, $6) RETURNING id`,
    [ws, folderId, name, [...f[0]!.ancestors, folderId], authorId, mediaType === "application/pdf" ? "drawing" : "office"],
  );
  const { rows: r } = await pool.query<{ id: string }>(
    `INSERT INTO revisions (workspace_id, document_id, number, state, byte_size, sha256, media_type, author_id, approved_at)
     VALUES ($1, $2, 1, 'effective', $3, $4, $5, $6, now() - make_interval(days => $7)) RETURNING id`,
    [ws, n[0]!.id, 50_000 + name.length * 1000, createHash("sha256").update(name).digest("hex"), mediaType, authorId, daysAgo],
  );
  await pool.query("UPDATE nodes SET effective_revision_id = $2 WHERE id = $1", [n[0]!.id, r[0]!.id]);
}

async function seedCatalog() {
  const { rows: w } = await pool.query<{ id: string; root_folder_id: string }>("SELECT id, root_folder_id FROM workspaces WHERE name = 'Plant North'");
  const { rows: p } = await pool.query<{ id: string; email: string }>("SELECT id, email FROM principals");
  const who = Object.fromEntries(p.map((x) => [x.email.split("@")[0], x.id]));
  const north = w[0]!;
  const admin: catalog.Employee = { type: "employee", id: who.admin! };
  const mk = async (parentId: string, name: string) => (await catalog.createFolder(pool, north.id, { parentId, name }, admin)).id;

  const panels = await mk(north.root_folder_id, "Panel Drawings");
  const floors = await mk(north.root_folder_id, "Floor Plans");
  const hr = await mk(north.root_folder_id, "HR Policies");
  const archive = await mk(north.root_folder_id, "Archive 2025");
  await approvedDoc(north.id, panels, "Panel-7 wiring diagram.pdf", who.engineer!, "application/pdf", 3);
  await approvedDoc(north.id, panels, "Panel-12 terminal layout.pdf", who.engineer!, "application/pdf", 40);
  await approvedDoc(north.id, floors, "Hall B floor plan.pdf", who.engineer!, "application/pdf", 10);
  await approvedDoc(north.id, hr, "Leave policy 2026.docx", who.admin!, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 5);
  for (let i = 1; i <= 60; i++) {
    await approvedDoc(north.id, archive, `Archived drawing ${String(i).padStart(3, "0")}.pdf`, who.engineer!, "application/pdf", 200 + i);
  }
  // HR is restricted to admins' explicit grant and Maintenance (contributor).
  const policy = await catalog.getPermissions(pool, north.id, hr, admin);
  await catalog.setPermissions(pool, north.id, hr, { policyRevision: policy.policyRevision, restricted: true, grants: [{ principalId: who.admin!, role: "contributor" }, { principalId: who.maintenance!, role: "contributor" }] }, admin);
  console.log("catalog: Plant North has Panel Drawings, Floor Plans, HR Policies (restricted) and Archive 2025 (60 documents)");
}

async function seedApprovals() {
  const { rows: w } = await pool.query<{ id: string; root_folder_id: string }>("SELECT id, root_folder_id FROM workspaces WHERE name = 'Plant North'");
  if (!w[0]) return;
  const { rows: p } = await pool.query<{ id: string; email: string }>("SELECT id, email FROM principals");
  const who = Object.fromEntries(p.map((x) => [x.email.split("@")[0], x.id]));
  const north = w[0];
  const admin: catalog.Employee = { type: "employee", id: who.admin! };
  const tpl = await approvals.createTemplate(
    pool,
    north.id,
    {
      name: "Standard two-step",
      steps: [
        { name: "Engineering", approvers: [who.engineer!, who.admin!] },
        { name: "Maintenance", approvers: [who.maintenance!, who.admin!] },
      ],
    },
    admin,
  );
  await approvals.setAssignment(pool, north.id, "folder", north.root_folder_id, { templateVersionId: tpl.versionId, expectedRevision: 0 }, admin);
  console.log("approvals: Plant North root uses Standard two-step (Engineering -> Maintenance)");
}

const { rows: principals } = await pool.query("SELECT 1 FROM principals LIMIT 1");
if (!principals[0]) await seedAccounts();
const { rows: seeded } = await pool.query(
  "SELECT 1 FROM nodes n JOIN workspaces w ON w.id = n.workspace_id WHERE w.name = 'Plant North' AND n.name = 'Panel Drawings'",
);
if (!seeded[0]) await seedCatalog();
else console.log("catalog already seeded; run `make dev-reset` for a clean state");
const { rows: hasTemplates } = await pool.query("SELECT 1 FROM approval_templates LIMIT 1");
if (!hasTemplates[0]) await seedApprovals();
console.log("accounts: <name>@plantdocket.test, password in scripts/seed-dev.ts");
await pool.end();
