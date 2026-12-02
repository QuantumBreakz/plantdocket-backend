// F01 / F10-A01 checks against a real PostgreSQL (make dev-up migrate-dev). Uses its own random fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { assertEnvironment, createPool, env } from "../internal/platform/db.ts";
import { AUTH_HEADER, parseServiceKeys, signCaller, verifyCaller } from "../internal/platform/identity.ts";
import { buildLibrary } from "../services/library/src/app.ts";
import * as store from "../services/library/src/store.ts";

const pool = createPool(env("PD_LIBRARY_DB_URL"));
const keys = parseServiceKeys(env("PD_SERVICE_KEYS"));
const app = buildLibrary(pool, { serviceKeys: keys, cursorKey: "test-cursor-key" }, { logger: false });
const op: store.Actor = { type: "operator", id: "test" };
const PASSWORD = "correct horse battery staple";
const run = randomUUID().slice(0, 8);

async function person(name: string): Promise<string> {
  const { activationToken } = await store.provisionAccount(pool, { email: `${name}-${run}@t.test`, displayName: name }, op);
  return store.redeemSecret(pool, activationToken, PASSWORD, op);
}
const as = (principalId: string | null) => ({ [AUTH_HEADER]: signCaller("web", keys.web!, principalId) });
const events = async (action: string, principalId: string) =>
  (await pool.query("SELECT 1 FROM outbox WHERE action = $1 AND entity->>'principalId' = $2", [action, principalId]))
    .rowCount ?? 0;

let admin: string, admin2: string, contributor: string, outsider: string, ws: string;

before(async () => {
  [admin, admin2, contributor, outsider] = (await Promise.all(["admin", "admin2", "contrib", "outsider"].map(person))) as [
    string,
    string,
    string,
    string,
  ];
  ws = await store.createWorkspace(pool, `ws-${run}`, `admin-${run}@t.test`, op);
  await store.setMembership(pool, ws, contributor, "contributor", { ...op, type: "employee", id: admin });
});
after(async () => {
  await app.close();
  await pool.end();
});

describe("service identity", () => {
  test("accepts a fresh signature and rejects tampered, expired or unknown callers", () => {
    const h = signCaller("web", keys.web!, admin);
    assert.deepEqual(verifyCaller(h, keys), { service: "web", principalId: admin });
    assert.equal(verifyCaller(h.replace(admin, outsider), keys), null);
    assert.equal(verifyCaller(signCaller("web", keys.web!, admin, Date.now() - 120_000), keys), null);
    assert.equal(verifyCaller(signCaller("evil", keys.web!, admin), keys), null);
  });

  test("wire format matches the shared vector in plantdocket-web tests/unit/caller.test.ts", () => {
    const h = signCaller("web", "test-vector-key-0123456789abcdefghij", "5a10f652-92e5-4132-9234-25d41dd6647a", 1_700_000_000_000);
    assert.equal(h, "v1.web.5a10f652-92e5-4132-9234-25d41dd6647a.1700000030.CzabSrPetwwgySAAYysnAY7xn_5AeJh5NvOisguxuEA");
  });
});

describe("F01 sign-in and accounts", () => {
  test("login works for the right password and is neutral otherwise", async () => {
    const ok = await app.inject({ method: "POST", url: "/internal/v1/auth/login", headers: as(null), payload: { email: `contrib-${run}@t.test`, password: PASSWORD } });
    assert.equal(ok.json().principalId, contributor);
    const unknown = await app.inject({ method: "POST", url: "/internal/v1/auth/login", headers: as(null), payload: { email: `nobody-${run}@t.test`, password: PASSWORD } });
    assert.equal(unknown.statusCode, 401);
    assert.equal(unknown.json().code, "invalid_credentials");
    const noCaller = await app.inject({ method: "POST", url: "/internal/v1/auth/login", payload: { email: `contrib-${run}@t.test`, password: PASSWORD } });
    assert.equal(noCaller.statusCode, 401);
  });

  test("F01-A02: five failures lock the account, even against the right password", async () => {
    const victim = await person("victim");
    const email = `victim-${run}@t.test`;
    for (let i = 0; i < 5; i++) {
      await assert.rejects(store.login(pool, email, "wrong password!!!", op), { code: "invalid_credentials" });
    }
    await assert.rejects(store.login(pool, email, PASSWORD, op), { code: "invalid_credentials" });
    assert.equal(await events("account.login", victim), 5);
  });

  test("F01-A02: activation secrets are single use", async () => {
    const { activationToken } = await store.provisionAccount(pool, { email: `once-${run}@t.test`, displayName: "Once" }, op);
    await store.redeemSecret(pool, activationToken, PASSWORD, op);
    await assert.rejects(store.redeemSecret(pool, activationToken, PASSWORD, op), { code: "invalid_token" });
    await assert.rejects(store.redeemSecret(pool, "guessed-token", PASSWORD, op), { code: "invalid_token" });
  });

  test("F01-A01/A03: /v1/me lists memberships; a disabled account loses access", async () => {
    const me = await app.inject({ url: "/v1/me", headers: as(contributor) });
    assert.equal(me.statusCode, 200);
    assert.deepEqual(me.json().memberships, [{ workspaceId: ws, workspaceName: `ws-${run}`, role: "contributor" }]);
    const lonely = await app.inject({ url: "/v1/me", headers: as(outsider) });
    assert.deepEqual(lonely.json().memberships, []);

    const gone = await person("gone");
    await store.setAccountDisabled(pool, `gone-${run}@t.test`, true, op);
    assert.equal((await app.inject({ url: "/v1/me", headers: as(gone) })).statusCode, 401);
    assert.equal((await app.inject({ url: "/v1/me" })).statusCode, 401);
  });
});

describe("F01 identity changes and outages", () => {
  test("F01-A06: renaming or re-emailing keeps the principal; a new account on the old email inherits nothing", async () => {
    const id = await person("mover");
    await store.setMembership(pool, ws, id, "viewer", { ...op, type: "employee", id: admin });
    const oldEmail = `mover-${run}@t.test`;
    const newEmail = `moved-${run}@t.test`;
    assert.equal(await store.updateAccount(pool, oldEmail, { email: newEmail, displayName: "Moved" }, op), id);
    assert.equal(await store.login(pool, newEmail, PASSWORD, op), id);
    await assert.rejects(store.login(pool, oldEmail, PASSWORD, op), { code: "invalid_credentials" });
    const me = (await app.inject({ url: "/v1/me", headers: as(id) })).json();
    assert.equal(me.principal.displayName, "Moved");
    assert.equal(me.memberships.length, 1);
    // History still points at the same principal ID.
    assert.ok((await events("membership.set", id)) >= 1);

    const { activationToken } = await store.provisionAccount(pool, { email: oldEmail, displayName: "Newcomer" }, op);
    const newcomer = await store.redeemSecret(pool, activationToken, PASSWORD, op);
    assert.notEqual(newcomer, id);
    assert.deepEqual((await app.inject({ url: "/v1/me", headers: as(newcomer) })).json().memberships, []);
    await assert.rejects(store.updateAccount(pool, oldEmail, { email: newEmail }, op), { code: "account_exists" });
  });

  test("F01-A07: when the account authority is unreachable, requests fail closed with 503", async () => {
    const dead = createPool("postgres://nobody:nothing@127.0.0.1:1/none");
    const down = buildLibrary(dead, { serviceKeys: keys, cursorKey: "test-cursor-key" }, { logger: false });
    const res = await down.inject({ url: "/v1/me", headers: as(admin) });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "unavailable");
    const put = await down.inject({ method: "PUT", url: `/v1/workspaces/${ws}/members/${outsider}`, headers: as(admin), payload: { role: "admin" } });
    assert.equal(put.statusCode, 503);
    await down.close();
    await dead.end();
  });
});

describe("F01 memberships", () => {
  const put = (caller: string, target: string, role: string) =>
    app.inject({ method: "PUT", url: `/v1/workspaces/${ws}/members/${target}`, headers: as(caller), payload: { role } });

  test("F01-A04: contributor cannot assign roles; outsider sees 404; last admin is protected", async () => {
    assert.equal((await put(contributor, outsider, "viewer")).statusCode, 403);
    assert.equal((await put(outsider, outsider, "admin")).statusCode, 404);
    const selfDowngrade = await put(admin, admin, "viewer");
    assert.equal(selfDowngrade.statusCode, 409);
    assert.equal(selfDowngrade.json().code, "last_admin");
  });

  test("F01-A08: repeating an identical change creates no second event", async () => {
    assert.equal((await put(admin, outsider, "viewer")).statusCode, 200);
    assert.equal((await put(admin, outsider, "viewer")).statusCode, 200);
    assert.equal(await events("membership.set", outsider), 1);
  });

  test("F01-A05: two admins racing to remove each other leaves one admin", async () => {
    assert.equal((await put(admin, admin2, "admin")).statusCode, 200);
    const del = (caller: string, target: string) =>
      app.inject({ method: "DELETE", url: `/v1/workspaces/${ws}/members/${target}`, headers: as(caller) });
    const results = await Promise.all([del(admin, admin2), del(admin2, admin)]);
    const codes = results.map((r) => r.statusCode).sort();
    // Exactly one removal wins; the loser is either no longer a member (404) or would remove the last admin (409).
    assert.equal(codes[0], 204);
    assert.ok([404, 409].includes(codes[1]!), `unexpected ${codes}`);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM memberships WHERE workspace_id = $1 AND role = 'admin'", [ws]);
    assert.equal(rows[0].n, 1);
  });
});

describe("F10-A01 environment marker", () => {
  test("refuses a database marked for a different environment", async () => {
    await assert.rejects(assertEnvironment(pool, { environment: "production", installationId: "x" }), /mismatch/);
  });
});
