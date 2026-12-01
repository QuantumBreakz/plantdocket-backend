import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Caller identity between private services (docs/specs/00-service-contracts.md).
 *
 * Header `x-pd-auth: v1.<service>.<principalId|->.<expUnixSeconds>.<sig>` where
 * sig = base64url(HMAC-SHA256(key[service], "v1.<service>.<principal>.<exp>")).
 * The calling service (e.g. the employee web server) signs every request with its
 * own key. `-` means a service-only call with no employee (e.g. login verification).
 *
 * ponytail: shared HMAC keys per caller; move to mTLS or asymmetric service tokens
 * when a site requires key custody separation between services.
 */
export const AUTH_HEADER = "x-pd-auth";
const MAX_TTL_SECONDS = 60;

export type Caller = { service: string; principalId: string | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function mac(key: string, payload: string): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

export function signCaller(service: string, key: string, principalId: string | null, nowMs = Date.now()): string {
  const exp = Math.floor(nowMs / 1000) + 30;
  const payload = `v1.${service}.${principalId ?? "-"}.${exp}`;
  return `${payload}.${mac(key, payload)}`;
}

export function verifyCaller(header: string | undefined, keys: Record<string, string>, nowMs = Date.now()): Caller | null {
  if (!header) return null;
  const parts = header.split(".");
  if (parts.length !== 5) return null;
  const [v, service, principal, expRaw, sig] = parts as [string, string, string, string, string];
  const key = keys[service];
  if (v !== "v1" || !key) return null;
  const expected = Buffer.from(mac(key, `v1.${service}.${principal}.${expRaw}`));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const exp = Number(expRaw);
  const now = Math.floor(nowMs / 1000);
  if (!Number.isInteger(exp) || exp < now || exp > now + MAX_TTL_SECONDS) return null;
  if (principal !== "-" && !UUID_RE.test(principal)) return null;
  return { service, principalId: principal === "-" ? null : principal };
}

/** Parse `PD_SERVICE_KEYS=web:secret1,transfer:secret2`. */
export function parseServiceKeys(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const i = pair.indexOf(":");
    if (i <= 0) continue;
    const secret = pair.slice(i + 1).trim();
    if (secret.length < 32) throw new Error(`service key for ${pair.slice(0, i)} must be at least 32 characters`);
    out[pair.slice(0, i).trim()] = secret;
  }
  return out;
}
