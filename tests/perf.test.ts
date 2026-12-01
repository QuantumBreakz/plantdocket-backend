// F02-A04: 100 list + 100 search requests against a 10,000-item catalog; p95 under 500 ms.
// Measures server-side handling (Fastify inject) including authorization; record the profile with results.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createPool, env } from "../internal/platform/db.ts";
import { parseServiceKeys } from "../internal/platform/identity.ts";
import { buildLibrary } from "../services/library/src/app.ts";
import { fixtures } from "./fixtures.ts";

const ITEMS = 10_000;
const FOLDERS = 200;
const pool = createPool(env("PD_LIBRARY_DB_URL"));
const keys = parseServiceKeys(env("PD_SERVICE_KEYS"));
const app = buildLibrary(pool, { serviceKeys: keys, cursorKey: "perf" }, { logger: false });
const fx = fixtures(pool, keys.web!);
let viewer: string, ws: { id: string; root: string }, busyFolder: string;

before(async () => {
  const admin = await fx.person("perf-admin");
  viewer = await fx.person("perf-viewer");
  ws = await fx.workspace("perf", admin, { [viewer]: "viewer" });
  // 200 folders under root (one restricted, so policy evaluation is not trivial).
  await pool.query(
    `INSERT INTO nodes (workspace_id, parent_id, kind, name, name_key, ancestors, restricted)
     SELECT $1, $2, 'folder', 'Area ' || g, 'area ' || g, ARRAY[$2::uuid], g = 1 FROM generate_series(1, $3) g`,
    [ws.id, ws.root, FOLDERS],
  );
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM nodes WHERE parent_id = $1 ORDER BY name_key LIMIT 1 OFFSET 5", [ws.root]);
  busyFolder = rows[0]!.id;
  // 9,800 approved documents spread over the folders, 2,000 of them in one busy folder.
  await pool.query(
    `WITH f AS (SELECT id, row_number() OVER (ORDER BY id) AS i FROM nodes WHERE parent_id = $2 AND kind = 'folder'),
          docs AS (
            INSERT INTO nodes (workspace_id, parent_id, kind, name, name_key, ancestors, created_by)
            SELECT $1, CASE WHEN g <= 2000 THEN $4::uuid ELSE (SELECT id FROM f WHERE i = 1 + g % $5) END,
                   'document', 'Drawing ' || g || '.pdf', 'drawing ' || g || '.pdf',
                   ARRAY[$2::uuid, CASE WHEN g <= 2000 THEN $4::uuid ELSE (SELECT id FROM f WHERE i = 1 + g % $5) END], $3
              FROM generate_series(1, $6) g
            RETURNING id)
     INSERT INTO revisions (workspace_id, document_id, number, state, byte_size, sha256, media_type, author_id, approved_at)
     SELECT $1, id, 1, 'effective', 1000, repeat('a', 64), 'application/pdf', $3, now() FROM docs`,
    [ws.id, ws.root, admin, busyFolder, FOLDERS, ITEMS - FOLDERS],
  );
  await pool.query(
    `UPDATE nodes n SET effective_revision_id = r.id FROM revisions r
      WHERE r.document_id = n.id AND n.workspace_id = $1 AND n.kind = 'document'`,
    [ws.id],
  );
  await pool.query("ANALYZE nodes; ANALYZE revisions");
});
after(async () => {
  await app.close();
  await pool.end();
});

async function timed(url: string): Promise<number> {
  const t = performance.now();
  const res = await app.inject({ url, headers: fx.as(viewer) });
  assert.equal(res.statusCode, 200, res.body);
  return performance.now() - t;
}

const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;

test("F02-A04: list and search p95 stay under 500 ms on a 10,000-item catalog", async () => {
  for (let i = 0; i < 10; i++) await timed(`/v1/workspaces/${ws.id}/folders/${busyFolder}/children?limit=50`); // warm-up
  const list: number[] = [];
  const search: number[] = [];
  for (let i = 0; i < 100; i++) list.push(await timed(`/v1/workspaces/${ws.id}/folders/${busyFolder}/children?limit=50`));
  for (let i = 0; i < 100; i++) search.push(await timed(`/v1/workspaces/${ws.id}/search?q=drawing%20${1 + ((i * 37) % 999)}&limit=50`));
  const result = { items: ITEMS, listP95ms: +p95(list).toFixed(1), searchP95ms: +p95(search).toFixed(1) };
  console.log(JSON.stringify({ case_id: "F02-A04", ...result }));
  assert.ok(result.listP95ms < 500, `list p95 ${result.listP95ms} ms`);
  assert.ok(result.searchP95ms < 500, `search p95 ${result.searchP95ms} ms`);
});
