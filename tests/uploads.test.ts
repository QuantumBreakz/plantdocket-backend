// F03 resumable upload: Transfer + Library against real PostgreSQL, storage replaced by the
// in-memory S3 double. Browser-to-R2 behaviour (F03-A01 browser leg, F03-A11 CORS) needs the real bucket.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createPool, env } from "../internal/platform/db.ts";
import { AUTH_HEADER, parseServiceKeys, signCaller } from "../internal/platform/identity.ts";
import { buildLibrary } from "../services/library/src/app.ts";
import { buildTransfer } from "../services/transfer/src/app.ts";
import { libraryClient, type Fetch } from "../services/transfer/src/library.ts";
import { PART_SIZE } from "../services/transfer/src/uploads.ts";
import { fixtures } from "./fixtures.ts";
import { memoryStore } from "./memory-store.ts";

const MB500 = 500_000_000;
const SHA = "ab".repeat(32);
const libPool = createPool(env("PD_LIBRARY_DB_URL"));
const txPool = createPool(env("PD_TRANSFER_DB_URL"));
const keys = parseServiceKeys(env("PD_SERVICE_KEYS"));
const library = buildLibrary(libPool, { serviceKeys: keys, cursorKey: "t" }, { logger: false });
const fx = fixtures(libPool, keys.web!);
const mem = memoryStore();

// Library over inject, with a switch to lose the next reserve response or fail outright.
const libraryFaults = { loseNextReserveResponse: false, down: false };
const viaInject: Fetch = async (url, init) => {
  if (libraryFaults.down) throw new Error("ECONNREFUSED");
  const res = await library.inject({ method: init.method as "POST", url: new URL(url).pathname, headers: init.headers, payload: init.body });
  if (libraryFaults.loseNextReserveResponse && url.endsWith("/internal/v1/uploads")) {
    libraryFaults.loseNextReserveResponse = false;
    throw new Error("socket hang up"); // Library committed; Transfer never saw the answer
  }
  return { status: res.statusCode, json: async () => res.json() };
};
const lib = libraryClient("http://library", env("PD_TRANSFER_KEY"), viaInject);
const { app: transfer, sweep } = buildTransfer(txPool, { serviceKeys: { web: keys.web! }, library: lib, store: mem.store }, { logger: false });
const { app: noStorage } = buildTransfer(txPool, { serviceKeys: { web: keys.web! }, library: lib, store: null }, { logger: false });

let contrib: string, viewer: string, other: string;
let ws: { id: string; root: string }, folder: string;

const as = (who: string) => ({ [AUTH_HEADER]: signCaller("web", keys.web!, who) });
const key = () => `k-${randomUUID()}`;
const create = (who: string, body: object, idem = key(), app = transfer) =>
  app.inject({ method: "POST", url: `/v1/workspaces/${ws.id}/uploads`, headers: { ...as(who), "idempotency-key": idem }, payload: body });
const newFile = (name: string, byteSize = 40_000_000, extra: object = {}) => ({ folderId: folder, name, byteSize, sha256: SHA, ...extra });
const status = (who: string, id: string) => transfer.inject({ url: `/v1/uploads/${id}`, headers: as(who) });
const sign = (who: string, id: string, partNumbers: number[]) =>
  transfer.inject({ method: "POST", url: `/v1/uploads/${id}/parts:sign`, headers: as(who), payload: { partNumbers } });
const complete = (who: string, id: string, parts: { partNumber: number; etag: string }[], idem = `c-${id}`) =>
  transfer.inject({ method: "POST", url: `/v1/uploads/${id}:complete`, headers: { ...as(who), "idempotency-key": idem }, payload: { parts } });
const cancel = (who: string, id: string) => transfer.inject({ method: "DELETE", url: `/v1/uploads/${id}`, headers: as(who) });

const partSize = (byteSize: number, n: number, count: number) => (n < count ? PART_SIZE : byteSize - PART_SIZE * (count - 1));

/** Sign and "PUT" the given parts like the browser does; returns receipts. */
async function sendParts(who: string, u: { uploadId: string; byteSize: number; partCount: number }, numbers: number[]) {
  const receipts: { partNumber: number; etag: string }[] = [];
  for (let i = 0; i < numbers.length; i += 20) {
    const signed = await sign(who, u.uploadId, numbers.slice(i, i + 20));
    assert.equal(signed.statusCode, 200, signed.body);
    for (const p of signed.json().parts) receipts.push({ partNumber: p.partNumber, etag: mem.put(p.url, partSize(u.byteSize, p.partNumber, u.partCount)) });
  }
  return receipts;
}
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const revision = async (uploadId: string) =>
  (await libPool.query<{ state: string; byte_size: string }>("SELECT state, byte_size FROM revisions WHERE upload_id = $1", [uploadId])).rows;
const scanJobs = async (uploadId: string) => (await txPool.query("SELECT 1 FROM scan_jobs WHERE upload_id = $1", [uploadId])).rowCount ?? 0;
const libEvents = async (action: string, uploadId: string) =>
  (await libPool.query("SELECT 1 FROM outbox WHERE action = $1 AND entity->>'uploadId' = $2", [action, uploadId])).rowCount ?? 0;

before(async () => {
  [contrib, viewer, other] = (await Promise.all(["up-contrib", "up-viewer", "up-other"].map(fx.person))) as [string, string, string];
  ws = await fx.workspace("uploads", contrib, { [viewer]: "viewer", [other]: "contributor" });
  // createWorkspace makes the first person admin; make it a plain contributor scenario via a folder.
  folder = (await library.inject({ method: "POST", url: `/v1/workspaces/${ws.id}/folders`, headers: as(contrib), payload: { parentId: ws.root, name: "Uploads" } })).json().id;
});
after(async () => {
  await transfer.close();
  await noStorage.close();
  await library.close();
  await libPool.end();
  await txPool.end();
});

describe("F03 resumable upload", () => {
  test("F03-A01 (service leg): three concurrent 500 MB uploads resume from accepted parts and each yields one scan job", async () => {
    const sessions = await Promise.all(["a", "b", "c"].map((n) => create(contrib, newFile(`big-${n}-${fx.run}.bin`, MB500))));
    for (const s of sessions) assert.equal(s.statusCode, 201, s.body);
    const ups = sessions.map((s) => s.json());
    assert.equal(ups[0].partCount, 30);
    // First 10 parts of each, then the connection drops and the page reloads.
    const firstReceipts = await Promise.all(ups.map((u) => sendParts(contrib, u, range(1, 10))));
    // After reload the client asks the service which parts were accepted and only sends the rest.
    const resumed = await Promise.all(
      ups.map(async (u, i) => {
        const st = (await status(contrib, u.uploadId)).json();
        assert.deepEqual(st.acceptedParts.map((p: { partNumber: number }) => p.partNumber), range(1, 10));
        const accepted = st.acceptedParts.map((p: { partNumber: number; etag: string }) => ({ partNumber: p.partNumber, etag: p.etag }));
        assert.deepEqual(accepted, firstReceipts[i]!);
        return [...(accepted as { partNumber: number; etag: string }[]), ...(await sendParts(contrib, u, range(11, 30)))];
      }),
    );
    const done = await Promise.all(ups.map((u, i) => complete(contrib, u.uploadId, resumed[i]!)));
    for (const d of done) {
      assert.equal(d.statusCode, 202, d.body);
      assert.equal(d.json().state, "scan_pending");
    }
    for (const u of ups) {
      assert.equal(await scanJobs(u.uploadId), 1);
      assert.deepEqual(await revision(u.uploadId), [{ state: "pending_registration", byte_size: String(MB500) }]);
    }
  });

  test("F03-A02: 500,000,001 bytes is refused with 413; a wrong final size is quarantined and releases quota", async () => {
    const tooBig = await create(contrib, newFile(`huge-${fx.run}.bin`, MB500 + 1));
    assert.equal(tooBig.statusCode, 413);
    const u = (await create(contrib, newFile(`skew-${fx.run}.bin`, 20_000_000))).json();
    const receipts = await sendParts(contrib, u, range(1, u.partCount));
    mem.faults.sizeSkew = 7;
    const res = await complete(contrib, u.uploadId, receipts);
    mem.faults.sizeSkew = 0;
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().code, "size_mismatch");
    assert.equal((await status(contrib, u.uploadId)).json().state, "rejected");
    assert.equal(await scanJobs(u.uploadId), 0);
    assert.equal((await revision(u.uploadId))[0]!.state, "released");
  });

  test("F03-A03: a lost completion response retried with the same key gives one object, one candidate and one scan job", async () => {
    const u = (await create(contrib, newFile(`lost-${fx.run}.bin`))).json();
    const receipts = await sendParts(contrib, u, range(1, u.partCount));
    mem.faults.complete = "after"; // storage assembled the object but the response was lost
    const callsBefore = mem.calls.complete;
    const first = await complete(contrib, u.uploadId, receipts);
    assert.equal(first.statusCode, 202, first.body);
    const again = await complete(contrib, u.uploadId, receipts);
    assert.equal(again.statusCode, 202);
    assert.equal(again.json().candidateId, first.json().candidateId);
    assert.equal(mem.calls.complete - callsBefore, 1, "no second storage completion");
    assert.equal(await scanJobs(u.uploadId), 1);
  });

  test("F03-A04: cancel stops signing, aborts storage and releases the reservation once; expiry does the same", async () => {
    const u = (await create(contrib, newFile(`cancel-${fx.run}.bin`))).json();
    await sendParts(contrib, u, [1]);
    const aborts = mem.calls.abort;
    assert.equal((await cancel(contrib, u.uploadId)).statusCode, 204);
    assert.equal((await cancel(contrib, u.uploadId)).statusCode, 204);
    assert.equal((await sign(contrib, u.uploadId, [2])).json().code, "upload_not_receiving");
    assert.equal(mem.calls.abort - aborts, 1);
    assert.equal((await revision(u.uploadId))[0]!.state, "released");
    assert.equal(await libEvents("upload.released", u.uploadId), 1);
    // The pending name claim is freed: the same name can be uploaded again.
    assert.equal((await create(contrib, newFile(`cancel-${fx.run}.bin`))).statusCode, 201);

    const e = (await create(contrib, newFile(`expire-${fx.run}.bin`))).json();
    await txPool.query("UPDATE upload_sessions SET expires_at = now() - interval '1 minute' WHERE id = $1", [e.uploadId]);
    assert.equal((await sign(contrib, e.uploadId, [1])).json().code, "upload_expired");
    await sweep();
    assert.equal((await status(contrib, e.uploadId)).json().state, "expired");
    assert.equal((await revision(e.uploadId))[0]!.state, "released");
    await sweep();
    assert.equal(await libEvents("upload.released", e.uploadId), 1);
  });

  test("F03-A05: a changed payload under the same key conflicts; another person's or workspace's upload is concealed", async () => {
    const idem = key();
    assert.equal((await create(contrib, newFile(`idem-${fx.run}.bin`), idem)).statusCode, 201);
    const changed = await create(contrib, newFile(`idem-${fx.run}.bin`, 41_000_000), idem);
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().code, "idempotency_conflict");
    const same = await create(contrib, newFile(`idem-${fx.run}.bin`), idem);
    assert.equal(same.statusCode, 201);
    const id = same.json().uploadId;
    assert.equal((await status(other, id)).statusCode, 404);
    assert.equal((await sign(other, id, [1])).statusCode, 404);
    assert.equal((await cancel(other, id)).statusCode, 404);
    const foreignWs = await transfer.inject({
      method: "POST",
      url: `/v1/workspaces/${randomUUID()}/uploads`,
      headers: { ...as(contrib), "idempotency-key": key() },
      payload: newFile(`x-${fx.run}.bin`),
    });
    assert.equal(foreignWs.statusCode, 404);
  });

  test("F03-A06: two uploads racing for the last quota: one reservation, one quota_exceeded", async () => {
    const quotaWs = await fx.workspace("quota", contrib);
    const qFolder = quotaWs.root;
    const { rows } = await libPool.query<{ charged_bytes: string }>("SELECT charged_bytes FROM workspaces WHERE id = $1", [quotaWs.id]);
    await libPool.query("UPDATE workspaces SET quota_bytes = $2 WHERE id = $1", [quotaWs.id, Number(rows[0]!.charged_bytes) + 600_000_000]);
    const body = (n: string) => ({ folderId: qFolder, name: n, byteSize: MB500, sha256: SHA });
    const go = (n: string) =>
      transfer.inject({ method: "POST", url: `/v1/workspaces/${quotaWs.id}/uploads`, headers: { ...as(contrib), "idempotency-key": key() }, payload: body(n) });
    const results = await Promise.all([go("q1.bin"), go("q2.bin")]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 409]);
    assert.equal(results.find((r) => r.statusCode === 409)!.json().code, "quota_exceeded");
    const { rows: reserved } = await libPool.query("SELECT count(*)::int AS n FROM revisions WHERE workspace_id = $1 AND state = 'reserved'", [quotaWs.id]);
    assert.equal(reserved[0].n, 1);
  });

  test("F03-A07: cancel racing completion: exactly one path wins; a late signed part cannot land", async () => {
    const u = (await create(contrib, newFile(`race-${fx.run}.bin`))).json();
    const receipts = await sendParts(contrib, u, range(1, u.partCount));
    const lateUrl = (await sign(contrib, u.uploadId, [1])).json().parts[0].url;
    const [done, canceled] = await Promise.all([complete(contrib, u.uploadId, receipts), cancel(contrib, u.uploadId)]);
    const state = (await status(contrib, u.uploadId)).json().state;
    if (state === "scan_pending") {
      assert.equal(done.statusCode, 202);
      assert.equal(canceled.statusCode, 409);
      assert.equal(await scanJobs(u.uploadId), 1);
    } else {
      assert.equal(state, "canceled");
      assert.equal(canceled.statusCode, 204);
      assert.equal(done.statusCode, 409);
      assert.equal(await scanJobs(u.uploadId), 0);
      assert.throws(() => mem.put(lateUrl, PART_SIZE), /NoSuchUpload/);
      assert.equal((await revision(u.uploadId))[0]!.state, "released");
    }
  });

  test("F03-A08: a lost reservation response is recovered by repeating; an abandoned intent is cleaned up", async () => {
    const idem = key();
    libraryFaults.loseNextReserveResponse = true;
    const first = await create(contrib, newFile(`lostres-${fx.run}.bin`), idem);
    assert.equal(first.statusCode, 503);
    const again = await create(contrib, newFile(`lostres-${fx.run}.bin`), idem);
    assert.equal(again.statusCode, 201, again.body);
    assert.equal((await revision(again.json().uploadId)).length, 1);

    libraryFaults.down = true;
    const stuckKey = key();
    assert.equal((await create(contrib, newFile(`stuck-${fx.run}.bin`), stuckKey)).statusCode, 503);
    libraryFaults.down = false;
    const { rows } = await txPool.query<{ id: string }>(
      "UPDATE upload_sessions SET created_at = now() - interval '2 hours' WHERE idempotency_key = $1 RETURNING id",
      [stuckKey],
    );
    await sweep();
    assert.equal((await status(contrib, rows[0]!.id)).json().state, "expired");
  });

  test("F03-A09: missing, reordered, stale or wrong-size receipts are refused and nothing is queued", async () => {
    const u = (await create(contrib, newFile(`bad-${fx.run}.bin`))).json();
    const receipts = await sendParts(contrib, u, range(1, u.partCount));
    assert.equal((await complete(contrib, u.uploadId, receipts.slice(1), "k-missing-1")).json().code, "invalid_parts");
    assert.equal((await complete(contrib, u.uploadId, [...receipts].reverse(), "k-reorder-1")).json().code, "invalid_parts");
    const stale = receipts.map((r, i) => (i === 0 ? { ...r, etag: "0".repeat(32) } : r));
    assert.equal((await complete(contrib, u.uploadId, stale, "k-stale-01")).json().code, "invalid_parts");
    // Re-upload part 1 with the wrong size: the provider receipt no longer matches the plan.
    const url = (await sign(contrib, u.uploadId, [1])).json().parts[0].url;
    const wrong = [{ partNumber: 1, etag: mem.put(url, PART_SIZE - 1) }, ...receipts.slice(1)];
    assert.equal((await complete(contrib, u.uploadId, wrong, "k-wrong-01")).json().code, "invalid_parts");
    assert.equal((await status(contrib, u.uploadId)).json().state, "receiving");
    assert.equal(await scanJobs(u.uploadId), 0);
  });

  test("F03-A10: an uncertain storage completion with no object stays retriable and emits no scan job", async () => {
    const u = (await create(contrib, newFile(`uncertain-${fx.run}.bin`))).json();
    const receipts = await sendParts(contrib, u, range(1, u.partCount));
    mem.faults.complete = "before";
    const res = await complete(contrib, u.uploadId, receipts);
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "storage_uncertain");
    assert.equal((await status(contrib, u.uploadId)).json().state, "receiving");
    assert.equal(await scanJobs(u.uploadId), 0);
    const retry = await complete(contrib, u.uploadId, receipts);
    assert.equal(retry.statusCode, 202);
    assert.equal(await scanJobs(u.uploadId), 1);
  });

  test("F03-A11: browser part upload from the approved origin only", { skip: "needs the R2 bucket and its CORS rule (pnpm r2:cors); runs in plantdocket-web test:browser" }, () => {});
});

describe("F03 authorization and Library rules", () => {
  test("viewers cannot upload, names are claimed, and a stale replacement target conflicts", async () => {
    assert.equal((await create(viewer, newFile(`viewer-${fx.run}.bin`))).statusCode, 403);
    assert.equal((await create(contrib, newFile(`claim-${fx.run}.bin`))).statusCode, 201);
    const dup = await create(other, newFile(`CLAIM-${fx.run}.bin`));
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().code, "name_conflict");
    const approved = await fx.approvedDoc(ws.id, folder, `approved-${fx.run}.pdf`, contrib);
    const stale = await create(contrib, { fileId: approved.docId, expectedEffectiveRevisionId: randomUUID(), name: "r.pdf", byteSize: 10, sha256: SHA });
    assert.equal(stale.json().code, "stale_effective_revision");
    const fresh = await create(contrib, { fileId: approved.docId, expectedEffectiveRevisionId: approved.revisionId, name: "r.pdf", byteSize: 10, sha256: SHA });
    assert.equal(fresh.statusCode, 201);
  });

  test("F08-A08 (signing leg): losing upload permission stops new part signatures", async () => {
    const u = (await create(other, newFile(`revoke-${fx.run}.bin`))).json();
    assert.equal((await sign(other, u.uploadId, [1])).statusCode, 200);
    await libPool.query("UPDATE memberships SET role = 'viewer' WHERE workspace_id = $1 AND principal_id = $2", [ws.id, other]);
    const denied = await sign(other, u.uploadId, [1]);
    assert.equal(denied.statusCode, 403);
    assert.ok(!denied.body.includes("memory://"));
    await libPool.query("UPDATE memberships SET role = 'contributor' WHERE workspace_id = $1 AND principal_id = $2", [ws.id, other]);
  });

  test("without storage configured, uploads fail with 503 before anything is reserved", async () => {
    const res = await create(contrib, newFile(`nostore-${fx.run}.bin`), key(), noStorage);
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "storage_unavailable");
  });
});
