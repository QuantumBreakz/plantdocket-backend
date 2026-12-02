// F02 folders/browse/search and F08 folder permissions against a real PostgreSQL.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { encodeCursor } from "../internal/platform/cursor.ts";
import { createPool, env } from "../internal/platform/db.ts";
import { parseServiceKeys } from "../internal/platform/identity.ts";
import { buildLibrary } from "../services/library/src/app.ts";
import { fixtures } from "./fixtures.ts";

const pool = createPool(env("PD_LIBRARY_DB_URL"));
const keys = parseServiceKeys(env("PD_SERVICE_KEYS"));
const CURSOR_KEY = "test-cursor-key";
const app = buildLibrary(pool, { serviceKeys: keys, cursorKey: CURSOR_KEY }, { logger: false });
const fx = fixtures(pool, keys.web!);
const { as } = fx;

let admin: string, admin2: string, contrib: string, viewer: string, outsider: string;
let A: { id: string; root: string }, B: { id: string; root: string };

const get = (who: string, url: string) => app.inject({ url, headers: as(who) });
const send = (who: string, method: "POST" | "PATCH" | "PUT", url: string, payload: object, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...as(who), ...extra }, payload });
const mkdir = (who: string, ws: string, parentId: string, name: string, key?: string) =>
  send(who, "POST", `/v1/workspaces/${ws}/folders`, { parentId, name }, key ? { "idempotency-key": key } : {});
const children = (who: string, ws: string, folder: string, qs = "") => get(who, `/v1/workspaces/${ws}/folders/${folder}/children${qs}`);
const searchFor = (who: string, ws: string, qs: string) => get(who, `/v1/workspaces/${ws}/search?${qs}`);
const names = (res: { json(): { items: { name: string }[] } }) => res.json().items.map((i) => i.name);
const perms = (who: string, ws: string, folder: string) => get(who, `/v1/workspaces/${ws}/folders/${folder}/permissions`);
const setPerms = (who: string, ws: string, folder: string, body: object) => send(who, "PUT", `/v1/workspaces/${ws}/folders/${folder}/permissions`, body);
const events = async (action: string, entityKey: string, id: string) =>
  (await pool.query("SELECT 1 FROM outbox WHERE action = $1 AND entity->>$2 = $3", [action, entityKey, id])).rowCount ?? 0;

before(async () => {
  [admin, admin2, contrib, viewer, outsider] = (await Promise.all(["admin", "admin2", "contrib", "viewer", "outsider"].map(fx.person))) as [
    string,
    string,
    string,
    string,
    string,
  ];
  A = await fx.workspace("ws-a", admin, { [admin2]: "admin", [contrib]: "contributor", [viewer]: "viewer" });
  B = await fx.workspace("ws-b", outsider);
});
after(async () => {
  await app.close();
  await pool.end();
});

describe("F02 folders, browse and search", () => {
  test("F02-A01: contributor creates and renames a folder; viewer finds its approved document", async () => {
    const created = await mkdir(contrib, A.id, A.root, "Panel Drawings");
    assert.equal(created.statusCode, 201);
    const folder = created.json();
    await fx.approvedDoc(A.id, folder.id, "Panel-7 wiring.pdf", contrib);

    const renamed = await send(contrib, "PATCH", `/v1/workspaces/${A.id}/folders/${folder.id}`, { name: "Panel Drawings 2026", recordVersion: 1 });
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.json().id, folder.id);
    assert.equal(renamed.json().recordVersion, 2);
    assert.equal(await events("folder.renamed", "folderId", folder.id), 1);

    const found = await searchFor(viewer, A.id, "q=panel-7");
    assert.deepEqual(names(found), ["Panel-7 wiring.pdf"]);
    assert.equal(found.json().items[0].effectiveRevision.mediaType, "application/pdf");
    // Stale record version is a conflict, an identical repeat is not.
    assert.equal((await send(contrib, "PATCH", `/v1/workspaces/${A.id}/folders/${folder.id}`, { name: "Other", recordVersion: 1 })).statusCode, 409);
    assert.equal((await send(contrib, "PATCH", `/v1/workspaces/${A.id}/folders/${folder.id}`, { name: "Panel Drawings 2026", recordVersion: 2 })).statusCode, 200);
    // Viewers cannot write.
    assert.equal((await mkdir(viewer, A.id, A.root, "Nope")).statusCode, 403);
  });

  test("F02-A02: names that collide after normalization: one 201, one 409; other parents are fine", async () => {
    const [a, b] = await Promise.all([mkdir(contrib, A.id, A.root, "Floor Plans"), mkdir(admin, A.id, A.root, "  FLOOR plans ")]);
    assert.deepEqual([a.statusCode, b.statusCode].sort(), [201, 409]);
    assert.equal((a.statusCode === 409 ? a : b).json().code, "name_conflict");
    const parent = (await mkdir(contrib, A.id, A.root, "Site 2")).json();
    assert.equal((await mkdir(contrib, A.id, parent.id, "Floor Plans")).statusCode, 201);
    assert.equal((await mkdir(contrib, A.id, A.root, "bad/name")).statusCode, 400);
  });

  test("idempotent folder creation: same key returns the original, a changed payload conflicts", async () => {
    const first = await mkdir(contrib, A.id, A.root, "HR Policies", "idem-key-hr-0001");
    const again = await mkdir(contrib, A.id, A.root, "HR Policies", "idem-key-hr-0001");
    assert.equal(first.statusCode, 201);
    assert.equal(again.json().id, first.json().id);
    assert.equal((await mkdir(contrib, A.id, A.root, "HR Other", "idem-key-hr-0001")).json().code, "idempotency_conflict");
    assert.equal(await events("folder.created", "folderId", first.json().id), 1);
  });

  test("F02-A03: losing access between pages removes denied rows; foreign cursors are refused", async () => {
    const parent = (await mkdir(contrib, A.id, A.root, "Paging")).json();
    for (const n of ["p-a", "p-b", "p-c", "p-d"]) await fx.approvedDoc(A.id, parent.id, `${n}.pdf`, contrib);
    const first = await children(viewer, A.id, parent.id, "?limit=2");
    assert.deepEqual(names(first), ["p-a.pdf", "p-b.pdf"]);
    const cursor = first.json().nextCursor;
    // Admin restricts the folder: the viewer's next page is concealed entirely.
    const p = (await perms(admin, A.id, parent.id)).json();
    assert.equal((await setPerms(admin, A.id, parent.id, { policyRevision: p.policyRevision, restricted: true, grants: [] })).statusCode, 200);
    const next = await children(viewer, A.id, parent.id, `?limit=2&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(next.statusCode, 404);
    assert.ok(!next.body.includes("p-c"));
    // Cursor bound to workspace A is rejected in workspace B, and non-members are concealed.
    const foreign = await children(outsider, B.id, B.root, `?cursor=${encodeURIComponent(cursor)}`);
    assert.equal(foreign.statusCode, 400);
    assert.equal((await children(outsider, A.id, A.root)).statusCode, 404);
  });

  test("F02-A05: a pending new-file claim and a folder contend for one name", async () => {
    const parent = (await mkdir(contrib, A.id, A.root, "Claims")).json();
    await fx.unapprovedDoc(A.id, parent.id, "Layout.dwg", contrib, "reserved", "pending");
    const res = await mkdir(admin, A.id, parent.id, "layout.DWG");
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().code, "name_conflict");
    assert.ok(!JSON.stringify(res.json()).includes(contrib), "no claimant details");
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM nodes WHERE parent_id = $1 AND name_key = 'layout.dwg' AND state <> 'trashed'", [parent.id]);
    assert.equal(rows[0].n, 1);
  });

  test("F02-A06: search returns effective approved metadata only", async () => {
    const parent = (await mkdir(contrib, A.id, A.root, "Search Mix")).json();
    await fx.unapprovedDoc(A.id, parent.id, "mix-pending-first.pdf", contrib, "reserved", "pending");
    const replaced = await fx.approvedDoc(A.id, parent.id, "mix-replacement.pdf", contrib);
    await pool.query(`INSERT INTO revisions (workspace_id, document_id, state, byte_size, sha256, author_id) VALUES ($1, $2, 'reserved', 5, $3, $4)`, [
      A.id,
      replaced.docId,
      "1".repeat(64),
      contrib,
    ]);
    await fx.approvedDoc(A.id, parent.id, "mix-approved.pdf", contrib);
    await fx.unapprovedDoc(A.id, parent.id, "mix-draft.pdf", contrib, "draft");
    await fx.approvedDoc(A.id, parent.id, "mix-trashed.pdf", contrib, { state: "trashed" });

    const res = await searchFor(viewer, A.id, "q=mix-");
    assert.deepEqual(names(res), ["mix-approved.pdf", "mix-replacement.pdf"]);
    const rep = res.json().items.find((i: { name: string }) => i.name === "mix-replacement.pdf");
    assert.equal(rep.effectiveRevision.id, replaced.revisionId);
    // Children listing: viewers see approved only; contributors also see pending work.
    assert.deepEqual(names(await children(viewer, A.id, parent.id)), ["mix-approved.pdf", "mix-replacement.pdf"]);
    assert.deepEqual(names(await children(contrib, A.id, parent.id)), ["mix-approved.pdf", "mix-draft.pdf", "mix-pending-first.pdf", "mix-replacement.pdf"]);
  });

  test("F02-A07: modified or expired cursors return 400; pages after a rename follow current order", async () => {
    const parent = (await mkdir(contrib, A.id, A.root, "Cursor")).json();
    for (const n of ["c-1", "c-2", "c-3"]) await fx.approvedDoc(A.id, parent.id, `${n}.pdf`, contrib);
    const first = await searchFor(viewer, A.id, "q=c-&limit=1");
    const cursor = first.json().nextCursor as string;
    assert.equal((await searchFor(viewer, A.id, `q=c-2&limit=1&cursor=${encodeURIComponent(cursor)}`)).statusCode, 400);
    const expired = encodeCursor(CURSOR_KEY, { ws: A.id, sub: viewer, fp: "x" }, { k: "", id: parent.id }, Date.now() - 3_600_000);
    assert.equal((await searchFor(viewer, A.id, `q=c-&cursor=${encodeURIComponent(expired)}`)).statusCode, 400);
    const tampered = cursor.slice(0, -2) + (cursor.endsWith("A") ? "BB" : "AA");
    assert.equal((await searchFor(viewer, A.id, `q=c-&limit=1&cursor=${encodeURIComponent(tampered)}`)).statusCode, 400);
    // Legit next page after the first page: no snapshot, current order, no repeats.
    const second = await searchFor(viewer, A.id, `q=c-&limit=5&cursor=${encodeURIComponent(cursor)}`);
    assert.deepEqual(names(second), ["c-2.pdf", "c-3.pdf"]);
  });
});

describe("F08 workspace and folder permissions", () => {
  let open: string, locked: string;
  before(async () => {
    open = (await mkdir(admin, A.id, A.root, "Default Folder")).json().id;
    locked = (await mkdir(admin, A.id, A.root, "Restricted HR")).json().id;
    await fx.approvedDoc(A.id, open, "open-doc.pdf", admin);
    await fx.approvedDoc(A.id, locked, "secret-doc.pdf", admin);
    const p = (await perms(admin, A.id, locked)).json();
    const res = await setPerms(admin, A.id, locked, { policyRevision: p.policyRevision, restricted: true, grants: [{ principalId: contrib, role: "contributor" }] });
    assert.equal(res.statusCode, 200);
  });

  test("F08-A01: viewer, contributor and admin match the decision table on default and restricted folders", async () => {
    // Read.
    assert.equal((await children(viewer, A.id, open)).statusCode, 200);
    assert.equal((await children(viewer, A.id, locked)).statusCode, 404);
    assert.equal((await children(contrib, A.id, locked)).statusCode, 200);
    // Write.
    assert.equal((await mkdir(viewer, A.id, open, "v")).statusCode, 403);
    assert.equal((await mkdir(contrib, A.id, open, "c")).statusCode, 201);
    assert.equal((await mkdir(contrib, A.id, locked, "c-in-locked")).statusCode, 201);
    // Policy administration.
    assert.equal((await perms(contrib, A.id, open)).statusCode, 403);
    assert.equal((await perms(viewer, A.id, open)).statusCode, 403);
    assert.equal((await perms(admin, A.id, locked)).statusCode, 200);
    // Denied listings expose no names or counts; search hides the restricted document.
    const hidden = await children(viewer, A.id, locked);
    assert.ok(!hidden.body.includes("secret"));
    assert.deepEqual(names(await searchFor(viewer, A.id, "q=secret-doc")), []);
    assert.deepEqual(names(await searchFor(contrib, A.id, "q=secret-doc")), ["secret-doc.pdf"]);
    // Grants cannot exceed the workspace role or name non-members.
    const p = (await perms(admin, A.id, open)).json();
    assert.equal((await setPerms(admin, A.id, open, { policyRevision: p.policyRevision, restricted: false, grants: [{ principalId: viewer, role: "contributor" }] })).json().code, "grant_exceeds_role");
    assert.equal((await setPerms(admin, A.id, open, { policyRevision: p.policyRevision, restricted: false, grants: [{ principalId: outsider, role: "viewer" }] })).json().code, "invalid_principal");
    assert.equal((await setPerms(admin, A.id, A.root, { policyRevision: 0, restricted: true, grants: [] })).json().code, "root_restricted");
  });

  test("F08-A02: substituting a foreign workspace, folder or service identity is denied without disclosure", async () => {
    assert.equal((await children(admin, A.id, B.root)).statusCode, 404); // B's folder under A's path
    assert.equal((await children(admin, B.id, B.root)).statusCode, 404); // not a member of B
    assert.equal((await mkdir(admin, A.id, B.root, "x")).statusCode, 404);
    assert.equal((await get(admin, `/v1/workspaces/${B.id}/members`)).statusCode, 404);
    const spoofed = await app.inject({ url: `/v1/workspaces/${A.id}/folders/${open}/children`, headers: as(admin, "evil") });
    assert.equal(spoofed.statusCode, 401);
    assert.ok(!spoofed.body.includes("open-doc"));
  });

  test("F08-A04: two admins updating the same policy revision: one succeeds, one gets 409", async () => {
    const folder = (await mkdir(admin, A.id, A.root, "Race")).json().id;
    const rev = (await perms(admin, A.id, folder)).json().policyRevision;
    const [x, y] = await Promise.all([
      setPerms(admin, A.id, folder, { policyRevision: rev, restricted: true, grants: [] }),
      setPerms(admin2, A.id, folder, { policyRevision: rev, restricted: false, grants: [{ principalId: viewer, role: "none" }] }),
    ]);
    assert.deepEqual([x.statusCode, y.statusCode].sort(), [200, 409]);
    assert.equal((x.statusCode === 409 ? x : y).json().code, "stale_policy");
    assert.equal(await events("folder.policy_changed", "folderId", folder), 1);
  });

  test("F08-A05: an explicit grant exposes a descendant of a concealed ancestor without its ancestry", async () => {
    const vault = (await mkdir(admin, A.id, A.root, "Vault")).json().id;
    const shared = (await mkdir(admin, A.id, vault, "Shared Inside")).json().id;
    await fx.approvedDoc(A.id, shared, "vault-shared.pdf", admin);
    const vp = (await perms(admin, A.id, vault)).json();
    await setPerms(admin, A.id, vault, { policyRevision: vp.policyRevision, restricted: true, grants: [] });
    const sp = (await perms(admin, A.id, shared)).json();
    await setPerms(admin, A.id, shared, { policyRevision: sp.policyRevision, restricted: false, grants: [{ principalId: viewer, role: "viewer" }] });

    assert.deepEqual(names(await searchFor(viewer, A.id, "q=vault-shared")), ["vault-shared.pdf"]);
    const folder = await get(viewer, `/v1/workspaces/${A.id}/folders/${shared}`);
    assert.equal(folder.statusCode, 200);
    assert.deepEqual(folder.json().breadcrumbs.map((b: { id: string }) => b.id), [A.root, shared]);
    assert.ok(!folder.body.includes("Vault"));
    assert.equal((await get(viewer, `/v1/workspaces/${A.id}/folders/${vault}`)).statusCode, 404);
    assert.ok(!names(await children(viewer, A.id, A.root)).includes("Vault"));
  });

  test("F08-A07: an admin can repair a restricted folder but cannot read it without a content grant", async () => {
    const sealed = (await mkdir(admin, A.id, A.root, "Sealed")).json().id;
    await fx.approvedDoc(A.id, sealed, "sealed-doc.pdf", admin);
    let p = (await perms(admin, A.id, sealed)).json();
    await setPerms(admin, A.id, sealed, { policyRevision: p.policyRevision, restricted: true, grants: [] });
    assert.equal((await children(admin, A.id, sealed)).statusCode, 404);
    p = (await perms(admin, A.id, sealed)).json(); // repair access works without content rights
    assert.equal(p.restricted, true);
    const repaired = await setPerms(admin, A.id, sealed, { policyRevision: p.policyRevision, restricted: true, grants: [{ principalId: contrib, role: "viewer" }], reason: "restore team access" });
    assert.equal(repaired.statusCode, 200);
    assert.equal((await children(admin, A.id, sealed)).statusCode, 404);
    assert.deepEqual(names(await children(contrib, A.id, sealed)), ["sealed-doc.pdf"]);
    assert.equal(await events("folder.policy_changed", "folderId", sealed), 2);
  });

  test("admins list members and look up people only by exact email", async () => {
    const list = await get(admin, `/v1/workspaces/${A.id}/members`);
    assert.equal(list.statusCode, 200);
    assert.ok(list.json().items.some((m: { principalId: string }) => m.principalId === viewer));
    assert.equal((await get(contrib, `/v1/workspaces/${A.id}/members`)).statusCode, 403);
    const found = await get(admin, `/v1/workspaces/${A.id}/principals?email=${encodeURIComponent(`outsider-${fx.run}@t.test`)}`);
    assert.equal(found.json().principalId, outsider);
    assert.equal((await get(admin, `/v1/workspaces/${A.id}/principals?email=outsider`)).statusCode, 404);
  });
});
