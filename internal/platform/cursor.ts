import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Opaque, signed seek cursors (F02). The payload binds scope (workspace, caller,
 * filter fingerprint) and the last sort key; it carries no hidden IDs or totals
 * beyond the last returned row. Tampered, foreign or expired cursors decode to null.
 */
const TTL_SECONDS = 15 * 60;

export type CursorScope = { ws: string; sub: string; fp: string };
export type Cursor = CursorScope & { k: string; id: string; exp: number };

export function encodeCursor(key: string, scope: CursorScope, last: { k: string; id: string }, nowMs = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ ...scope, ...last, exp: Math.floor(nowMs / 1000) + TTL_SECONDS })).toString("base64url");
  return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
}

export function decodeCursor(key: string, cursor: string, scope: CursorScope, nowMs = Date.now()): Cursor | null {
  const [body, sig] = cursor.split(".");
  if (!body || !sig || cursor.length > 2048) return null;
  const expected = Buffer.from(createHmac("sha256", key).update(body).digest("base64url"));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  let c: Cursor;
  try {
    c = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (c.ws !== scope.ws || c.sub !== scope.sub || c.fp !== scope.fp) return null;
  if (typeof c.exp !== "number" || c.exp < Math.floor(nowMs / 1000)) return null;
  if (typeof c.k !== "string" || typeof c.id !== "string") return null;
  return c;
}
