/**
 * Library data operations for F01. Every audited change writes its outbox event in
 * the same transaction (docs/specs/00-service-contracts.md).
 */
import type pg from "pg";
import { withTx, type Tx } from "../../../internal/platform/db.ts";
import { emitEvent } from "../../../internal/platform/outbox.ts";
import { ApiError, conflict, forbidden, notFound } from "../../../internal/platform/http.ts";
import { DUMMY_HASH, PASSWORD_MAX, PASSWORD_MIN, hashPassword, newSecret, sha256, verifyPassword } from "./passwords.ts";

export type Role = "viewer" | "contributor" | "admin";
export type Actor = { type: "employee" | "operator" | "service"; id: string | null; requestId?: string };

const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MINUTES = 15;
const ACTIVATION_TTL_HOURS = 72;
const RESET_TTL_HOURS = 1;

export function emit(
  tx: Tx,
  actor: Actor,
  action: string,
  entity: Record<string, unknown>,
  workspaceId: string | null = null,
  decision = "allowed",
): Promise<void> {
  return emitEvent(tx, "library", actor, action, entity, workspaceId, decision);
}

function validatePassword(password: string): void {
  if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw new ApiError(400, "password_policy", `Password must be ${PASSWORD_MIN}-${PASSWORD_MAX} characters.`);
  }
}

// ---------- sign-in and account lifecycle ----------

/** Returns the principal ID, or throws a neutral 401 that never reveals whether the account exists. */
export async function login(pool: pg.Pool, email: string, password: string, actor: Actor): Promise<string> {
  // The failure counter must commit, so the transaction returns null and we throw after it.
  const principalId = await withTx(pool, async (tx): Promise<string | null> => {
    const {
      rows: [row],
    } = await tx.query<{
      id: string;
      status: string;
      password_hash: string | null;
      failed_attempts: number;
      locked: boolean;
    }>(
      `SELECT p.id, p.status, a.password_hash, a.failed_attempts, coalesce(a.locked_until > now(), false) AS locked
         FROM principals p JOIN local_accounts a ON a.principal_id = p.id
        WHERE p.email = $1 FOR UPDATE OF a`,
      [email.trim().toLowerCase()],
    );
    if (!row) {
      await verifyPassword(DUMMY_HASH, password);
      return null;
    }
    if (row.locked) return null;
    const ok = (await verifyPassword(row.password_hash ?? DUMMY_HASH, password)) && row.status === "active";
    if (!ok) {
      const failures = row.failed_attempts + 1;
      const lock = failures >= MAX_FAILED_LOGINS;
      await tx.query(
        `UPDATE local_accounts SET failed_attempts = $2,
           locked_until = CASE WHEN $3 THEN now() + make_interval(mins => $4) ELSE locked_until END
         WHERE principal_id = $1`,
        [row.id, lock ? 0 : failures, lock, LOCKOUT_MINUTES],
      );
      await emit(tx, actor, "account.login", { principalId: row.id, locked: lock }, null, "denied");
      return null;
    }
    await tx.query("UPDATE local_accounts SET failed_attempts = 0, locked_until = NULL WHERE principal_id = $1", [
      row.id,
    ]);
    await emit(tx, { ...actor, type: "employee", id: row.id }, "account.login", { principalId: row.id });
    return row.id;
  });
  if (!principalId) throw new ApiError(401, "invalid_credentials", "Invalid credentials or too many attempts.");
  return principalId;
}

/** Redeem a one-time activation or reset secret and set a new password. */
export async function redeemSecret(pool: pg.Pool, token: string, password: string, actor: Actor): Promise<string> {
  validatePassword(password);
  const hash = await hashPassword(password);
  return withTx(pool, async (tx) => {
    const {
      rows: [s],
    } = await tx.query<{ id: string; principal_id: string; purpose: string; status: string }>(
      `SELECT s.id, s.principal_id, s.purpose, p.status
         FROM account_secrets s JOIN principals p ON p.id = s.principal_id
        WHERE s.token_sha256 = $1 AND s.used_at IS NULL AND s.expires_at > now()
        FOR UPDATE OF s`,
      [sha256(token)],
    );
    if (!s || s.status === "disabled") throw new ApiError(400, "invalid_token", "This link is invalid or has expired.");
    await tx.query("UPDATE account_secrets SET used_at = now() WHERE principal_id = $1 AND used_at IS NULL", [
      s.principal_id,
    ]);
    await tx.query(
      "UPDATE local_accounts SET password_hash = $2, failed_attempts = 0, locked_until = NULL WHERE principal_id = $1",
      [s.principal_id, hash],
    );
    await tx.query("UPDATE principals SET status = 'active', updated_at = now() WHERE id = $1", [s.principal_id]);
    await emit(tx, { ...actor, type: "employee", id: s.principal_id }, `account.${s.purpose}_redeemed`, {
      principalId: s.principal_id,
    });
    return s.principal_id;
  });
}

/** Operator: create a pending named account and return its one-time activation secret. */
export async function provisionAccount(
  pool: pg.Pool,
  input: { email: string; displayName: string },
  actor: Actor,
): Promise<{ principalId: string; activationToken: string }> {
  const { token, sha256: digest } = newSecret();
  return withTx(pool, async (tx) => {
    const email = input.email.trim().toLowerCase();
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO principals (display_name, email, status) VALUES ($1, $2, 'pending')
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [input.displayName, email],
    );
    if (!rows[0]) throw conflict("account_exists", "An account with this email already exists.");
    const principalId = rows[0].id;
    await tx.query("INSERT INTO local_accounts (principal_id) VALUES ($1)", [principalId]);
    await tx.query(
      `INSERT INTO account_secrets (principal_id, purpose, token_sha256, expires_at)
       VALUES ($1, 'activation', $2, now() + make_interval(hours => $3))`,
      [principalId, digest, ACTIVATION_TTL_HOURS],
    );
    await emit(tx, actor, "account.provisioned", { principalId });
    return { principalId, activationToken: token };
  });
}

/** Operator: issue a password reset secret (invalidates earlier unused secrets). */
export async function issueReset(pool: pg.Pool, email: string, actor: Actor): Promise<string> {
  const { token, sha256: digest } = newSecret();
  return withTx(pool, async (tx) => {
    const {
      rows: [p],
    } = await tx.query<{ id: string }>("SELECT id FROM principals WHERE email = $1 AND status <> 'disabled'", [
      email.trim().toLowerCase(),
    ]);
    if (!p) throw notFound();
    await tx.query("UPDATE account_secrets SET used_at = now() WHERE principal_id = $1 AND used_at IS NULL", [p.id]);
    await tx.query(
      `INSERT INTO account_secrets (principal_id, purpose, token_sha256, expires_at)
       VALUES ($1, 'reset', $2, now() + make_interval(hours => $3))`,
      [p.id, digest, RESET_TTL_HOURS],
    );
    await emit(tx, actor, "account.reset_issued", { principalId: p.id });
    return token;
  });
}

/** Operator: disable an account. Every later API call for it is rejected (F01-A03). */
export async function setAccountDisabled(pool: pg.Pool, email: string, disabled: boolean, actor: Actor): Promise<void> {
  await withTx(pool, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `UPDATE principals SET status = $2, updated_at = now() WHERE email = $1 AND status <> $2 RETURNING id`,
      [email.trim().toLowerCase(), disabled ? "disabled" : "active"],
    );
    if (rows[0]) await emit(tx, actor, disabled ? "account.disabled" : "account.enabled", { principalId: rows[0].id });
  });
}

/** Operator: change display name and/or login email. The principal ID never changes (F01-A06). */
export async function updateAccount(
  pool: pg.Pool,
  email: string,
  change: { displayName?: string; email?: string },
  actor: Actor,
): Promise<string> {
  return withTx(pool, async (tx) => {
    const {
      rows: [p],
    } = await tx.query<{ id: string }>("SELECT id FROM principals WHERE email = $1 FOR UPDATE", [email.trim().toLowerCase()]);
    if (!p) throw notFound();
    const newEmail = change.email?.trim().toLowerCase();
    if (newEmail) {
      const { rows } = await tx.query("SELECT 1 FROM principals WHERE email = $1 AND id <> $2", [newEmail, p.id]);
      if (rows[0]) throw conflict("account_exists", "Another account already uses this email.");
    }
    await tx.query(
      `UPDATE principals SET display_name = coalesce($2, display_name), email = coalesce($3, email), updated_at = now()
        WHERE id = $1`,
      [p.id, change.displayName ?? null, newEmail ?? null],
    );
    await emit(tx, actor, "account.updated", { principalId: p.id, emailChanged: !!newEmail, nameChanged: !!change.displayName });
    return p.id;
  });
}

// ---------- workspaces and memberships ----------

export async function activePrincipal(
  pool: pg.Pool,
  principalId: string,
): Promise<{ id: string; displayName: string; email: string } | null> {
  const {
    rows: [p],
  } = await pool.query<{ id: string; display_name: string; email: string }>(
    "SELECT id, display_name, email FROM principals WHERE id = $1 AND status = 'active'",
    [principalId],
  );
  return p ? { id: p.id, displayName: p.display_name, email: p.email } : null;
}

export async function listMemberships(pool: pg.Pool, principalId: string) {
  const { rows } = await pool.query<{ workspace_id: string; name: string; role: Role }>(
    `SELECT m.workspace_id, w.name, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.principal_id = $1 ORDER BY w.name, w.id`,
    [principalId],
  );
  return rows.map((r) => ({ workspaceId: r.workspace_id, workspaceName: r.name, role: r.role }));
}

export async function createWorkspace(pool: pg.Pool, name: string, adminEmail: string, actor: Actor): Promise<string> {
  return withTx(pool, async (tx) => {
    const {
      rows: [p],
    } = await tx.query<{ id: string }>("SELECT id FROM principals WHERE email = $1", [adminEmail.trim().toLowerCase()]);
    if (!p) throw notFound();
    const {
      rows: [w],
    } = await tx.query<{ id: string }>("INSERT INTO workspaces (name) VALUES ($1) RETURNING id", [name]);
    await tx.query(
      `WITH root AS (INSERT INTO nodes (workspace_id, kind, name, name_key) VALUES ($1, 'folder', $2, lower($2)) RETURNING id)
       UPDATE workspaces SET root_folder_id = (SELECT id FROM root) WHERE id = $1`,
      [w!.id, name],
    );
    await tx.query("INSERT INTO memberships (workspace_id, principal_id, role) VALUES ($1, $2, 'admin')", [w!.id, p.id]);
    await emit(tx, actor, "workspace.created", { name, adminPrincipalId: p.id }, w!.id);
    return w!.id;
  });
}

/**
 * Lock the workspace row (serializes membership changes per workspace), then
 * confirm the caller is a current admin. Non-members get a concealing 404.
 */
async function lockAsAdmin(tx: Tx, workspaceId: string, callerId: string): Promise<void> {
  const { rows } = await tx.query("SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE", [workspaceId]);
  if (!rows[0]) throw notFound();
  const {
    rows: [m],
  } = await tx.query<{ role: Role }>("SELECT role FROM memberships WHERE workspace_id = $1 AND principal_id = $2", [
    workspaceId,
    callerId,
  ]);
  if (!m) throw notFound();
  if (m.role !== "admin") throw forbidden();
}

async function assertNotLastAdmin(tx: Tx, workspaceId: string): Promise<void> {
  const {
    rows: [c],
  } = await tx.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM memberships WHERE workspace_id = $1 AND role = 'admin'",
    [workspaceId],
  );
  if (c!.n <= 1) throw conflict("last_admin", "A workspace needs at least one administrator.");
}

export async function setMembership(
  pool: pg.Pool,
  workspaceId: string,
  principalId: string,
  role: Role,
  actor: Actor & { id: string },
): Promise<{ workspaceId: string; principalId: string; role: Role }> {
  return withTx(pool, async (tx) => {
    await lockAsAdmin(tx, workspaceId, actor.id);
    const { rows: target } = await tx.query("SELECT 1 FROM principals WHERE id = $1", [principalId]);
    if (!target[0]) throw notFound();
    const {
      rows: [current],
    } = await tx.query<{ role: Role }>(
      "SELECT role FROM memberships WHERE workspace_id = $1 AND principal_id = $2",
      [workspaceId, principalId],
    );
    const result = { workspaceId, principalId, role };
    if (current?.role === role) return result; // identical repeat: no second event (F01-A08)
    if (current?.role === "admin") await assertNotLastAdmin(tx, workspaceId);
    await tx.query(
      `INSERT INTO memberships (workspace_id, principal_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role, updated_at = now()`,
      [workspaceId, principalId, role],
    );
    await emit(tx, actor, "membership.set", { principalId, role, previousRole: current?.role ?? null }, workspaceId);
    return result;
  });
}

export async function removeMembership(
  pool: pg.Pool,
  workspaceId: string,
  principalId: string,
  actor: Actor & { id: string },
): Promise<void> {
  await withTx(pool, async (tx) => {
    await lockAsAdmin(tx, workspaceId, actor.id);
    const {
      rows: [current],
    } = await tx.query<{ role: Role }>(
      "SELECT role FROM memberships WHERE workspace_id = $1 AND principal_id = $2",
      [workspaceId, principalId],
    );
    if (!current) return; // already absent: idempotent, no event
    if (current.role === "admin") await assertNotLastAdmin(tx, workspaceId);
    await tx.query("DELETE FROM memberships WHERE workspace_id = $1 AND principal_id = $2", [workspaceId, principalId]);
    await emit(tx, actor, "membership.removed", { principalId, previousRole: current.role }, workspaceId);
  });
}
