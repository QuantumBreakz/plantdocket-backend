// F04 scan + draft registration, F05 versions/restore/trash/purge, F06 download.
// Library + Transfer + worker against real PostgreSQL; storage is the in-memory S3 double and
// the scanner is a controllable fake (tests/scanner.test.ts covers the clamd protocol itself).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createPool, env } from "../internal/platform/db.ts";
import { AUTH_HEADER, parseServiceKeys, signCaller } from "../internal/platform/identity.ts";
import { buildLibrary } from "../services/library/src/app.ts";
import { queuePurges } from "../services/library/src/revisions.ts";
import { buildTransfer } from "../services/transfer/src/app.ts";
import { libraryClient, type Fetch } from "../services/transfer/src/library.ts";
import type { Scanner, ScanVerdict } from "../services/transfer/src/scanner.ts";
import { PART_SIZE } from "../services/transfer/src/uploads.ts";
import { scanWorker } from "../services/transfer/src/worker.ts";
import { fixtures } from "./fixtures.ts";
import { memoryStore } from "./memory-store.ts";

const libPool = createPool(env("PD_LIBRARY_DB_URL"));
const txPool = createPool(env("PD_TRANSFER_DB_URL"));
const keys = parseServiceKeys(env("PD_SERVICE_KEYS"));
const library = buildLibrary(libPool, { serviceKeys: keys, cursorKey: "t" }, { logger: false });
const fx = fixtures(libPool, keys.web!);
const mem = memoryStore();
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

// Library over inject, with a switch to lose the response of the next matching call.
const faults = { loseResponse: null as null | RegExp, down: false };
const viaInject: Fetch = async (url, init) => {
  if (faults.down) throw new Error("ECONNREFUSED");
  const path = new URL(url).pathname;
  const res = await library.inject({ method: init.method as "POST", url: path, headers: init.headers, payload: init.body });
  if (faults.loseResponse?.test(path)) {
    faults.loseResponse = null;
    throw new Error("socket hang up"); // Library committed; the caller never saw the answer
  }
  return { status: res.statusCode, json: async () => res.json() };
};
const lib = libraryClient("http://library", env("PD_TRANSFER_KEY"), viaInject);
const { app: transfer } = buildTransfer(txPool, { serviceKeys: { web: keys.web! }, library: lib, store: mem.store }, { logger: false });

// Controllable scanner: verdict, signature age, transient failures and an optional gate.
const scan = {
  verdict: "clean" as ScanVerdict,
  signatureTime: new Date() as Date | null,
  failures: 0,
  versionCalls: 0,
  gate: null as null | Promise<void>,
};
const scanner: Scanner = {
  async version() {
    scan.versionCalls++;
    if (scan.failures > 0) {
      scan.failures--;
      throw new Error("ECONNREFUSED clamd");
    }
    // A signature reload during the run: every call reports a newer database version.
    return { engine: "FakeAV 1.0", signatures: String(1000 + scan.versionCalls), signatureTime: scan.signatureTime };
  },
  async scan(chunks) {
    for await (const _ of chunks); // full coverage: consume every byte
    if (scan.gate) await scan.gate;
    return { verdict: scan.verdict, signature: scan.verdict === "infected" ? "Eicar-Test-Signature" : undefined };
  },
};
const worker = (owner: string) => scanWorker(txPool, lib, mem.store, scanner, { owner, retryDelaysSeconds: [0, 0, 0] });
const w1 = worker("w1");
const drain = async (w = w1) => {
  for (let i = 0; i < 200 && (await w.runOnce()); i++);
};

let contrib: string, viewer: string, other: string;
let ws: { id: string; root: string }, folder: string;
const as = (who: string) => ({ [AUTH_HEADER]: signCaller("web", keys.web!, who) });
const libGet = (who: string, url: string) => library.inject({ url, headers: as(who) });
const libPost = (who: string, url: string, payload: object = {}, extra: Record<string, string> = {}) =>
  library.inject({ method: "POST", url, headers: { ...as(who), ...extra }, payload });
const download = (who: string, fileId: string, versionId?: string) =>
  transfer.inject({ method: "POST", url: `/v1/files/${fileId}/downloads`, headers: as(who), payload: versionId ? { versionId } : {} });

/** Upload real bytes through Transfer (one or more parts) and complete; returns the candidate. */
async function upload(who: string, target: object, bytes: Buffer | { size: number; fill: number }, declaredSha?: string) {
  const size = Buffer.isBuffer(bytes) ? bytes.length : bytes.size;
  const digest = declaredSha ?? (Buffer.isBuffer(bytes) ? sha(bytes) : await syntheticSha(bytes.size, bytes.fill));
  const created = await transfer.inject({
    method: "POST",
    url: `/v1/workspaces/${ws.id}/uploads`,
    headers: { ...as(who), "idempotency-key": `k-${randomUUID()}` },
    payload: { ...target, name: (target as { name?: string }).name ?? `f-${randomUUID().slice(0, 8)}.bin`, byteSize: size, sha256: digest },
  });
  assert.equal(created.statusCode, 201, created.body);
  const u = created.json();
  const receipts: { partNumber: number; etag: string }[] = [];
  const numbers = Array.from({ length: u.partCount }, (_, i) => i + 1);
  for (let i = 0; i < numbers.length; i += 20) {
    const signed = (await transfer.inject({ method: "POST", url: `/v1/uploads/${u.uploadId}/parts:sign`, headers: as(who), payload: { partNumbers: numbers.slice(i, i + 20) } })).json();
    for (const p of signed.parts) {
      const start = (p.partNumber - 1) * PART_SIZE;
      const end = Math.min(start + PART_SIZE, size);
      receipts.push({ partNumber: p.partNumber, etag: mem.put(p.url, Buffer.isBuffer(bytes) ? bytes.subarray(start, end) : end - start) });
    }
  }
  const done = await transfer.inject({ method: "POST", url: `/v1/uploads/${u.uploadId}:complete`, headers: { ...as(who), "idempotency-key": `c-${u.uploadId}` }, payload: { parts: receipts } });
  assert.equal(done.statusCode, 202, done.body);
  return { uploadId: u.uploadId as string, candidateId: done.json().candidateId as string, documentId: done.json().documentId as string };
}

async function syntheticSha(size: number, fill: number) {
  const h = createHash("sha256");
  const block = Buffer.alloc(1024 * 1024, fill);
  for (let off = 0; off < size; off += block.length) h.update(block.subarray(0, Math.min(block.length, size - off)));
  return h.digest("hex");
}

/** An approved document whose effective bytes exist in storage. */
async function approved(name: string, bytes = randomBytes(2048)) {
  const doc = await fx.approvedDoc(ws.id, folder, name, contrib);
  const key = `clean/${ws.id}/fixture-${doc.revisionId}`;
  await libPool.query("UPDATE revisions SET object_key = $2, sha256 = $3, byte_size = $4 WHERE id = $1", [doc.revisionId, key, sha(bytes), bytes.length]);
  mem.putObject(key, bytes);
  return { ...doc, bytes, key };
}
const replace = (docId: string, effectiveId: string | null) => ({ fileId: docId, expectedEffectiveRevisionId: effectiveId });
const rev = async (id: string) =>
  (await libPool.query<{ state: string; number: number | null; object_key: string | null; hold_reason: string | null }>("SELECT state, number, object_key, hold_reason FROM revisions WHERE id = $1", [id])).rows[0]!;
const job = async (candidateId: string) =>
  (await txPool.query<{ state: string; hold_reason: string | null; clean_key: string | null; attempt: number }>("SELECT state, hold_reason, clean_key, attempt FROM scan_jobs WHERE candidate_id = $1", [candidateId])).rows[0]!;
const effectiveOf = async (docId: string) => (await libPool.query<{ e: string | null }>("SELECT effective_revision_id AS e FROM nodes WHERE id = $1", [docId])).rows[0]!.e;
const libEvents = async (action: string, key: string, value: string) =>
  (await libPool.query("SELECT 1 FROM outbox WHERE action = $1 AND entity->>$2 = $3", [action, key, value])).rowCount ?? 0;

before(async () => {
  [contrib, viewer, other] = (await Promise.all(["sv-contrib", "sv-viewer", "sv-other"].map(fx.person))) as [string, string, string];
  ws = await fx.workspace("scan", contrib, { [viewer]: "viewer", [other]: "contributor" });
  folder = (await libPost(contrib, `/v1/workspaces/${ws.id}/folders`, { parentId: ws.root, name: "Drawings" })).json().id;
  await drain(); // clear any jobs left by earlier runs in this database
});
after(async () => {
  await transfer.close();
  await library.close();
  await libPool.end();
  await txPool.end();
});

describe("F04 quarantine, scan and draft registration", () => {
  test("F04-A01: a clean 500,000,000-byte replacement becomes one draft; the effective revision is unchanged", async () => {
    const doc = await approved(`big-panel-${fx.run}.pdf`);
    const rss = process.memoryUsage().rss;
    const t0 = Date.now();
    const up = await upload(contrib, replace(doc.docId, doc.revisionId), { size: 500_000_000, fill: 0 });
    const versionsBefore = scan.versionCalls;
    await drain();
    const r = await rev(up.candidateId);
    assert.equal(r.state, "draft");
    assert.equal(r.number, 2);
    assert.equal(r.object_key, `clean/${ws.id}/${up.candidateId}`);
    assert.equal(await effectiveOf(doc.docId), doc.revisionId);
    assert.ok(scan.versionCalls > versionsBefore, "signature version read during the run");
    const verdict = (await txPool.query("SELECT verdict FROM scan_jobs WHERE candidate_id = $1", [up.candidateId])).rows[0].verdict;
    assert.equal(verdict.bytes, 500_000_000);
    console.log(JSON.stringify({ case_id: "F04-A01", bytes: 500_000_000, scanMs: Date.now() - t0, rssDeltaMB: Math.round((process.memoryUsage().rss - rss) / 1e6) }));
  });

  test("F04-A02: infected, mismatched digest, unreadable and stale-signature inputs get distinct holds", async () => {
    const cases: [string, () => void, Buffer, string | undefined][] = [
      ["malware_detected", () => (scan.verdict = "infected"), randomBytes(1000), undefined],
      ["digest_mismatch", () => {}, randomBytes(1000), "0".repeat(64)],
      ["unreadable_content", () => (scan.verdict = "unreadable"), randomBytes(1000), undefined],
      ["stale_signatures", () => (scan.signatureTime = new Date(Date.now() - 48 * 3_600_000)), randomBytes(1000), undefined],
    ];
    for (const [reason, setup, bytes, declared] of cases) {
      const up = await upload(contrib, { folderId: folder }, bytes, declared);
      setup();
      await drain();
      scan.verdict = "clean";
      scan.signatureTime = new Date();
      const j = await job(up.candidateId);
      assert.equal(j.state, "held", reason);
      assert.equal(j.hold_reason, reason);
      assert.equal(j.clean_key, null, "no clean locator for a held candidate");
      const r = await rev(up.candidateId);
      assert.equal(r.state, "held");
      assert.equal(r.hold_reason, reason);
      assert.equal(r.object_key, null);
    }
  });

  test("F04-A03: a worker that stops after the clean copy is replaced without a second draft or event", async () => {
    const up = await upload(contrib, { folderId: folder }, randomBytes(4096));
    faults.down = true; // registration cannot reach Library: the worker "dies" holding a verified clean copy
    await w1.runOnce();
    faults.down = false;
    assert.equal((await job(up.candidateId)).state, "clean_copy_verified");
    const copies = mem.calls.copy;
    await txPool.query("UPDATE scan_jobs SET lease_until = now() - interval '1 second' WHERE candidate_id = $1", [up.candidateId]);
    await drain(worker("w2"));
    assert.equal((await job(up.candidateId)).state, "draft_recorded");
    assert.equal(mem.calls.copy, copies, "the recovered job reuses the same verified clean copy");
    assert.equal(await libEvents("draft.registered", "candidateId", up.candidateId), 1);
  });

  test("F04-A04: scanner outage keeps the effective revision, raises the queue-age alert, then recovers", async () => {
    const doc = await approved(`outage-${fx.run}.pdf`);
    const up = await upload(contrib, replace(doc.docId, doc.revisionId), randomBytes(2048));
    scan.failures = 1;
    await w1.runOnce();
    assert.equal((await job(up.candidateId)).state, "retry_wait");
    assert.equal(await effectiveOf(doc.docId), doc.revisionId);
    await txPool.query("UPDATE scan_jobs SET created_at = now() - interval '10 minutes' WHERE candidate_id = $1", [up.candidateId]);
    assert.ok((await w1.oldestQueuedSeconds()) > 300, "oldest-job alert threshold exceeded");
    await drain();
    assert.equal((await rev(up.candidateId)).state, "draft");
    assert.equal(await effectiveOf(doc.docId), doc.revisionId);

    // Exhausting the retry budget holds the candidate instead of retrying forever.
    await drain(); // finish anything else queued first, so the failures below hit this job
    const stuck = await upload(contrib, { folderId: folder }, randomBytes(512));
    scan.failures = 10;
    for (let i = 0; i < 10 && (await job(stuck.candidateId)).state !== "held"; i++) await w1.runOnce();
    scan.failures = 0;
    assert.equal((await job(stuck.candidateId)).hold_reason, "scanner_unavailable");
  });

  test("F04-A05: a truncated read or an archive over the scan limit is held, never registered", async () => {
    const truncated = await upload(contrib, { folderId: folder }, randomBytes(8192));
    mem.faults.truncateRead = { key: `staging/${ws.id}/${truncated.uploadId}`, bytes: 4096 };
    await drain();
    assert.equal((await job(truncated.candidateId)).hold_reason, "digest_mismatch");
    const limited = await upload(contrib, { folderId: folder }, randomBytes(1024));
    scan.verdict = "limit";
    await drain();
    scan.verdict = "clean";
    assert.equal((await job(limited.candidateId)).hold_reason, "scan_limit");
    assert.equal((await rev(limited.candidateId)).state, "held");
  });

  test("F04-A06: Library commits the draft but the response is lost: no second draft, charge or event", async () => {
    const up = await upload(contrib, { folderId: folder }, randomBytes(3000));
    const before = (await libPool.query<{ c: string }>("SELECT charged_bytes AS c FROM workspaces WHERE id = $1", [ws.id])).rows[0]!.c;
    faults.loseResponse = /\/draft$/;
    await w1.runOnce(); // Library registered; the worker saw a transport error
    assert.equal((await job(up.candidateId)).state, "clean_copy_verified");
    assert.equal((await rev(up.candidateId)).state, "draft");
    await txPool.query("UPDATE scan_jobs SET lease_until = now() - interval '1 second' WHERE candidate_id = $1", [up.candidateId]);
    await drain();
    assert.equal((await job(up.candidateId)).state, "draft_recorded");
    assert.equal(await libEvents("draft.registered", "candidateId", up.candidateId), 1);
    const afterCharge = (await libPool.query<{ c: string }>("SELECT charged_bytes AS c FROM workspaces WHERE id = $1", [ws.id])).rows[0]!.c;
    assert.equal(Number(afterCharge) - Number(before), 3000);
    assert.ok(mem.objects.has(`clean/${ws.id}/${up.candidateId}`), "the referenced clean object is kept");
  });

  test("F04-A07: a worker that lost its lease cannot overwrite the newer worker's outcome", async () => {
    const up = await upload(contrib, { folderId: folder }, randomBytes(2500));
    let release!: () => void;
    scan.gate = new Promise((r) => (release = r));
    const slow = worker("slow").runOnce(); // leases, scans, then waits at the gate
    await new Promise((r) => setTimeout(r, 100));
    await txPool.query("UPDATE scan_jobs SET lease_until = now() - interval '1 second' WHERE candidate_id = $1", [up.candidateId]);
    scan.gate = null;
    await drain(worker("fast")); // takes over with a newer lease generation and finishes
    assert.equal((await job(up.candidateId)).state, "draft_recorded");
    release();
    await slow;
    assert.equal((await job(up.candidateId)).state, "draft_recorded", "stale worker did not regress the job");
    assert.equal(await libEvents("draft.registered", "candidateId", up.candidateId), 1);
  });

  test("F04-A08 / F08-A03: an uploader who lost access before registration gets a hold, not a draft", async () => {
    const doc = await approved(`revoked-${fx.run}.pdf`);
    const up = await upload(other, replace(doc.docId, doc.revisionId), randomBytes(1500));
    await libPool.query("UPDATE memberships SET role = 'viewer' WHERE workspace_id = $1 AND principal_id = $2", [ws.id, other]);
    await drain();
    await libPool.query("UPDATE memberships SET role = 'contributor' WHERE workspace_id = $1 AND principal_id = $2", [ws.id, other]);
    assert.equal((await rev(up.candidateId)).hold_reason, "uploader_access_revoked");
    assert.equal((await job(up.candidateId)).state, "held");
    assert.equal(await effectiveOf(doc.docId), doc.revisionId);
  });
});

describe("F05 version history, restore and trash", () => {
  test("F05-A01: two replacements scanned against one effective revision become two drafts", async () => {
    const doc = await approved(`two-drafts-${fx.run}.pdf`);
    const a = await upload(contrib, replace(doc.docId, doc.revisionId), randomBytes(100));
    const b = await upload(other, replace(doc.docId, doc.revisionId), randomBytes(200));
    await drain();
    const numbers = [(await rev(a.candidateId)).number, (await rev(b.candidateId)).number].sort();
    assert.deepEqual(numbers, [2, 3]);
    assert.equal(await effectiveOf(doc.docId), doc.revisionId);
    const history = (await libGet(contrib, `/v1/files/${doc.docId}/versions`)).json();
    assert.deepEqual(history.items.map((v: { number: number }) => v.number), [3, 2, 1]);
    // Viewers only see approved history.
    const seen = (await libGet(viewer, `/v1/files/${doc.docId}/versions`)).json();
    assert.deepEqual(seen.items.map((v: { state: string }) => v.state), ["effective"]);
  });

  test("F05-A02 / F05-A07: restoring earlier bytes makes a new draft with provenance; retries and stale intent", async () => {
    const doc = await approved(`restore-${fx.run}.pdf`);
    const url = `/v1/files/${doc.docId}/versions/${doc.revisionId}:restore`;
    const first = await libPost(contrib, url, { expectedEffectiveRevisionId: doc.revisionId }, { "idempotency-key": "restore-key-0001" });
    assert.equal(first.statusCode, 201, first.body);
    const again = await libPost(contrib, url, { expectedEffectiveRevisionId: doc.revisionId }, { "idempotency-key": "restore-key-0001" });
    assert.equal(again.json().id, first.json().id);
    assert.equal(first.json().state, "draft");
    assert.equal(first.json().restoredFrom.id, doc.revisionId);
    assert.equal(await effectiveOf(doc.docId), doc.revisionId, "no approval is inherited");
    const stale = await libPost(contrib, url, { expectedEffectiveRevisionId: randomUUID() });
    assert.equal(stale.json().code, "stale_effective_revision");
    // A07: a second distinct restore shares the same bytes without a second storage charge.
    const charged = async () => Number((await libPool.query("SELECT charged_bytes FROM workspaces WHERE id = $1", [ws.id])).rows[0].charged_bytes);
    const c0 = await charged();
    const second = await libPost(contrib, url, { expectedEffectiveRevisionId: doc.revisionId }, { "idempotency-key": "restore-key-0002" });
    assert.notEqual(second.json().id, first.json().id);
    const keys = (await libPool.query("SELECT DISTINCT object_key FROM revisions WHERE document_id = $1", [doc.docId])).rows;
    assert.deepEqual(keys, [{ object_key: doc.key }]);
    assert.equal(await charged(), c0);
    assert.equal((await libPost(viewer, url, { expectedEffectiveRevisionId: doc.revisionId })).statusCode, 403);
  });

  test("F05-A03: trash withdraws access and bumps the share generation; restore brings back the effective revision", async () => {
    const doc = await approved(`trash-${fx.run}.pdf`);
    const gen = async () => (await libPool.query("SELECT share_generation FROM nodes WHERE id = $1", [doc.docId])).rows[0].share_generation;
    const g0 = await gen();
    assert.equal((await libPost(viewer, `/v1/files/${doc.docId}:trash`)).statusCode, 403);
    assert.equal((await libPost(contrib, `/v1/files/${doc.docId}:trash`)).json().state, "trashed");
    assert.equal(await gen(), g0 + 1);
    assert.equal((await libGet(viewer, `/v1/files/${doc.docId}`)).statusCode, 404);
    assert.equal((await download(viewer, doc.docId)).statusCode, 404);
    assert.equal((await libGet(viewer, `/v1/workspaces/${ws.id}/search?q=trash-${fx.run}`)).json().items.length, 0);
    const trash = (await libGet(contrib, `/v1/workspaces/${ws.id}/trash`)).json();
    assert.ok(trash.items.some((t: { id: string }) => t.id === doc.docId));

    const restored = await libPost(contrib, `/v1/files/${doc.docId}:restore-from-trash`);
    assert.equal(restored.json().state, "active");
    assert.equal(await effectiveOf(doc.docId), doc.revisionId);
    assert.equal(await gen(), g0 + 1, "old grants stay closed after restore");
    assert.equal((await download(viewer, doc.docId)).statusCode, 200);
  });

  test("F05-A04: past retention only objects no live revision references are queued for purge", async () => {
    const lone = await approved(`purge-lone-${fx.run}.pdf`);
    const shared = await approved(`purge-shared-${fx.run}.pdf`);
    const keeper = await approved(`purge-keeper-${fx.run}.pdf`);
    // keeper's revision references the same bytes as `shared` (e.g. a restore across documents).
    await libPool.query("UPDATE revisions SET object_key = $2 WHERE id = $1", [keeper.revisionId, shared.key]);
    for (const d of [lone, shared]) await libPost(contrib, `/v1/files/${d.docId}:trash`);
    await libPool.query("UPDATE nodes SET trashed_at = now() - interval '40 days' WHERE id = ANY($1)", [[lone.docId, shared.docId]]);
    await queuePurges(libPool, { type: "service", id: "test" });
    const intents = (await libPool.query("SELECT object_key FROM purge_intents WHERE document_id = ANY($1)", [[lone.docId, shared.docId]])).rows;
    assert.deepEqual(intents, [{ object_key: lone.key }]);
    assert.equal((await rev(lone.revisionId)).state, "effective", "revision and decision evidence remain");
    // Transfer deletes the exact object and confirms.
    await w1.runPurges();
    assert.ok(!mem.objects.has(lone.key));
    assert.ok(mem.objects.has(shared.key));
    assert.equal((await libPool.query("SELECT state FROM purge_intents WHERE object_key = $1", [lone.key])).rows[0].state, "done");
  });

  test("F05-A05: restoring after the name was reused conflicts; another folder works", async () => {
    const doc = await approved(`name-${fx.run}.pdf`);
    await libPost(contrib, `/v1/files/${doc.docId}:trash`);
    await fx.approvedDoc(ws.id, folder, `name-${fx.run}.pdf`, contrib);
    const blocked = await libPost(contrib, `/v1/files/${doc.docId}:restore-from-trash`);
    assert.equal(blocked.json().code, "name_conflict");
    const elsewhere = (await libPost(contrib, `/v1/workspaces/${ws.id}/folders`, { parentId: ws.root, name: `Restored ${fx.run}` })).json().id;
    const moved = await libPost(contrib, `/v1/files/${doc.docId}:restore-from-trash`, { folderId: elsewhere });
    assert.equal(moved.json().folderId, elsewhere);
  });

  test("F05-A06: a purge and a restore racing for one document: exactly one wins", async () => {
    const doc = await approved(`race-${fx.run}.pdf`);
    await libPost(contrib, `/v1/files/${doc.docId}:trash`);
    // Just inside retention for the restore check, past it for the purge query: force the race window.
    await libPool.query("UPDATE nodes SET trashed_at = now() - interval '30 days' - interval '1 second' WHERE id = $1", [doc.docId]);
    await libPool.query("UPDATE workspaces SET trash_retention_days = 30 WHERE id = $1", [ws.id]);
    const [purge, restore] = await Promise.all([queuePurges(libPool, { type: "service", id: "test" }), libPost(contrib, `/v1/files/${doc.docId}:restore-from-trash`)]);
    const state = (await libPool.query("SELECT state FROM nodes WHERE id = $1", [doc.docId])).rows[0].state;
    const intents = (await libPool.query("SELECT 1 FROM purge_intents WHERE document_id = $1", [doc.docId])).rowCount;
    if (state === "purged") {
      assert.notEqual(restore.statusCode, 200);
      assert.equal(intents, 1);
    } else {
      assert.equal(state, "active");
      assert.equal(restore.statusCode, 200);
      assert.equal(intents, 0, "cleanup never takes an object a committed restore references");
    }
    void purge;
  });

  test("F05-A08: trashing a document while its replacement is scanning: the late result cannot revive it", async () => {
    const doc = await approved(`late-${fx.run}.pdf`);
    const up = await upload(contrib, replace(doc.docId, doc.revisionId), randomBytes(700));
    await libPost(contrib, `/v1/files/${doc.docId}:trash`);
    await drain();
    assert.equal((await rev(up.candidateId)).hold_reason, "document_trashed");
    assert.equal((await libPool.query("SELECT state FROM nodes WHERE id = $1", [doc.docId])).rows[0].state, "trashed");
    assert.equal(await effectiveOf(doc.docId), doc.revisionId);
  });
});

describe("F06 employee download", () => {
  test("F06-A01: a viewer downloads the effective revision; bytes and checksum match and issuance is recorded", async () => {
    const doc = await approved(`dl-${fx.run}.pdf`, randomBytes(5000));
    const res = await download(viewer, doc.docId);
    assert.equal(res.statusCode, 200, res.body);
    const d = res.json();
    assert.equal(d.versionId, doc.revisionId);
    assert.equal(d.sha256, sha(doc.bytes));
    assert.match(d.url, /ttl=60/);
    const got = await mem.fetchSigned(d.url);
    assert.equal(sha(got!), sha(doc.bytes));
    const n = (await txPool.query("SELECT 1 FROM download_authorizations WHERE version_id = $1 AND principal_id = $2", [doc.revisionId, viewer])).rowCount;
    assert.equal(n, 1);
  });

  test("F06-A02: a retry pinned to the first version never switches to a newly effective revision", async () => {
    const doc = await approved(`pin-${fx.run}.pdf`);
    const first = (await download(viewer, doc.docId)).json();
    const newer = randomBytes(1234);
    const { rows } = await libPool.query<{ id: string }>(
      `INSERT INTO revisions (workspace_id, document_id, number, state, byte_size, sha256, object_key, author_id, approved_at)
       VALUES ($1, $2, 2, 'effective', $3, $4, $5, $6, now()) RETURNING id`,
      [ws.id, doc.docId, newer.length, sha(newer), `clean/${ws.id}/newer-${doc.docId}`, contrib],
    );
    mem.putObject(`clean/${ws.id}/newer-${doc.docId}`, newer);
    await libPool.query("UPDATE revisions SET state = 'superseded' WHERE id = $1", [doc.revisionId]);
    await libPool.query("UPDATE nodes SET effective_revision_id = $2 WHERE id = $1", [doc.docId, rows[0]!.id]);
    const retry = (await download(viewer, doc.docId, first.versionId)).json();
    assert.equal(retry.versionId, doc.revisionId);
    assert.equal(sha((await mem.fetchSigned(retry.url))!), sha(doc.bytes));
    assert.equal((await download(viewer, doc.docId)).json().versionId, rows[0]!.id, "a fresh request resolves the new effective revision");
  });

  test("F06-A03 / A06: after losing folder access no new URL is issued; the issued one keeps its bounded lifetime", async () => {
    const restricted = (await libPost(contrib, `/v1/workspaces/${ws.id}/folders`, { parentId: ws.root, name: `Closing ${fx.run}` })).json().id;
    const doc = await fx.approvedDoc(ws.id, restricted, `closing-${fx.run}.pdf`, contrib);
    const key = `clean/${ws.id}/closing-${doc.revisionId}`;
    await libPool.query("UPDATE revisions SET object_key = $2, byte_size = 10 WHERE id = $1", [doc.revisionId, key]);
    mem.putObject(key, Buffer.alloc(10, 1));
    const issued = await download(viewer, doc.docId);
    assert.equal(issued.statusCode, 200);
    await libPool.query("UPDATE nodes SET restricted = true WHERE id = $1", [restricted]);
    assert.equal((await download(viewer, doc.docId)).statusCode, 404);
    assert.match(issued.json().url, /ttl=60/, "first URL is still bounded to 60 s");
    const count = (await txPool.query("SELECT 1 FROM download_authorizations WHERE version_id = $1", [doc.revisionId])).rowCount;
    assert.equal(count, 1, "issuance recorded once; no delivery claimed");
  });

  test("F06-A04: drafts, held and staged candidates and trashed documents are not downloadable by readers", async () => {
    const doc = await approved(`drafts-${fx.run}.pdf`);
    const up = await upload(contrib, replace(doc.docId, doc.revisionId), randomBytes(900));
    // Still scanning: nobody can download the candidate.
    assert.equal((await download(contrib, doc.docId, up.candidateId)).statusCode, 404);
    await drain();
    assert.equal((await download(viewer, doc.docId, up.candidateId)).statusCode, 404, "an ordinary reader cannot sign a draft");
    assert.equal((await download(contrib, doc.docId, up.candidateId)).statusCode, 200, "contributors inspect drafts");
    const body = (await download(viewer, doc.docId, up.candidateId)).body;
    assert.ok(!body.includes("clean/"), "no locator disclosed");
  });

  test("F06-A05: a missing exact object is reported and never replaced by another version", async () => {
    const doc = await approved(`missing-${fx.run}.pdf`);
    mem.objects.delete(doc.key);
    const res = await download(viewer, doc.docId);
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "object_unavailable");
    assert.ok(!("url" in res.json()));
  });

  test("F06-A07: when signing fails no usable URL is returned; a later retry authorizes afresh", async () => {
    const doc = await approved(`signfail-${fx.run}.pdf`);
    mem.faults.signFails = true;
    const failed = await download(viewer, doc.docId);
    assert.equal(failed.statusCode, 503);
    assert.ok(!failed.body.includes("memory://"));
    const before = (await txPool.query("SELECT 1 FROM download_authorizations WHERE version_id = $1", [doc.revisionId])).rowCount;
    assert.equal(before, 0, "nothing recorded for a capability that was never issued");
    assert.equal((await download(viewer, doc.docId)).statusCode, 200);
  });
});
