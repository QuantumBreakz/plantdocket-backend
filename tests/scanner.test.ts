// clamd protocol parsing and download filename encoding (no database needed).
// The live clamd check runs only when PD_CLAMD_HOST is set (CI starts ClamAV for it).
import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { clamdScanner, parseScanReply, parseVersion } from "../services/transfer/src/scanner.ts";
import { attachment } from "../services/transfer/src/storage.ts";

test("clamd replies map to distinct verdicts (F04-A02, A05)", () => {
  assert.deepEqual(parseScanReply("stream: OK"), { verdict: "clean" });
  assert.deepEqual(parseScanReply("stream: Eicar-Signature FOUND"), { verdict: "infected", signature: "Eicar-Signature" });
  assert.equal(parseScanReply("stream: Heuristics.Encrypted.Zip FOUND").verdict, "unreadable");
  assert.equal(parseScanReply("stream: Heuristics.Limits.Exceeded.MaxFileSize FOUND").verdict, "limit");
  assert.equal(parseScanReply("INSTREAM size limit exceeded. ERROR").verdict, "limit");
  assert.equal(parseScanReply("stream: Can't allocate memory ERROR").verdict, "error");
});

test("VERSION reply yields engine, signature version and signature time", () => {
  const v = parseVersion("ClamAV 1.4.1/27471/Mon Dec  1 08:05:00 2026");
  assert.equal(v.engine, "ClamAV 1.4.1");
  assert.equal(v.signatures, "27471");
  assert.equal(v.signatureTime?.toISOString(), "2026-12-01T08:05:00.000Z");
  assert.equal(parseVersion("ClamAV 1.4.1").signatureTime, null); // no database loaded: treated as stale
});

test("attachment header is safe for control characters, quotes and non-ASCII names", () => {
  assert.equal(attachment("Panel-7 wiring.pdf"), `attachment; filename="Panel-7 wiring.pdf"; filename*=UTF-8''Panel-7%20wiring.pdf`);
  const tricky = attachment('evil"\r\nX-Header: 1.pdf');
  assert.ok(!tricky.includes("\r") && !tricky.includes("\n"));
  assert.ok(tricky.startsWith('attachment; filename="evil_'));
  assert.ok(attachment("Grundriss Halle (B)'s.pdf").includes("filename*=UTF-8''Grundriss%20Halle%20%28B%29%27s.pdf"));
  assert.ok(attachment("Ünïcode.pdf").includes('filename="_n_code.pdf"'));
});

/** Minimal clamd stand-in that decodes INSTREAM framing exactly as clamd does. */
function fakeClamd(opts: { limit?: number } = {}) {
  const received: number[] = [];
  const server = createServer((socket) => {
    let buf = Buffer.alloc(0);
    let mode: "command" | "stream" = "command";
    let total = 0;
    let done = false;
    const body: Buffer[] = [];
    const finish = (msg: string, hangUp = false) => {
      done = true;
      socket.end(msg, () => hangUp && socket.destroy());
    };
    socket.on("error", () => {}); // the client may reset after clamd hangs up
    socket.on("data", (d) => {
      if (done) return;
      buf = Buffer.concat([buf, d]);
      if (mode === "command") {
        const end = buf.indexOf(0);
        if (end < 0) return;
        const cmd = buf.subarray(0, end).toString();
        buf = buf.subarray(end + 1);
        if (cmd === "zVERSION") return finish("ClamAV 1.4.1/27471/Mon Dec  1 08:05:00 2026\0");
        mode = "stream";
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          received.push(total);
          const content = Buffer.concat(body).toString("latin1");
          return finish(content.includes("EICAR-STANDARD") ? "stream: Eicar-Signature FOUND\0" : "stream: OK\0");
        }
        if (buf.length < 4 + len) return;
        total += len;
        // Like clamd: reply, then close the connection outright.
        if (opts.limit && total > opts.limit) return finish("INSTREAM size limit exceeded. ERROR\0", true);
        body.push(Buffer.from(buf.subarray(4, 4 + len)));
        buf = buf.subarray(4 + len);
      }
    });
  });
  return new Promise<{ port: number; received: number[]; close: () => void }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as AddressInfo).port, received, close: () => server.close() })),
  );
}

test("INSTREAM framing: every byte arrives in length-prefixed chunks with a zero terminator", async () => {
  const clamd = await fakeClamd();
  try {
    const scanner = clamdScanner("127.0.0.1", clamd.port);
    async function* big() {
      for (let i = 0; i < 40; i++) yield Buffer.alloc(1024 * 1024, i); // 40 MiB, split into 1 MiB frames
    }
    assert.deepEqual(await scanner.scan(big()), { verdict: "clean" });
    assert.deepEqual(clamd.received, [40 * 1024 * 1024]);
    assert.equal((await scanner.version()).signatures, "27471");
  } finally {
    clamd.close();
  }
});

test("a stream clamd refuses part-way is never reported clean (F04-A05)", async () => {
  const clamd = await fakeClamd({ limit: 2 * 1024 * 1024 });
  try {
    const scanner = clamdScanner("127.0.0.1", clamd.port);
    async function* big() {
      for (let i = 0; i < 20; i++) yield Buffer.alloc(1024 * 1024, 1);
    }
    // Usually "limit" (clamd's answer); "error" if the reset swallowed it. Either way: not clean, held or retried.
    assert.ok(["limit", "error"].includes((await scanner.scan(big())).verdict));
  } finally {
    clamd.close();
  }
});

const host = process.env.PD_CLAMD_HOST;
const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

test("live clamd: EICAR is infected, ordinary bytes are clean", { skip: host ? false : "set PD_CLAMD_HOST to run against ClamAV" }, async () => {
  const scanner = clamdScanner(host!, Number(process.env.PD_CLAMD_PORT ?? 3310));
  const version = await scanner.version();
  assert.match(version.engine, /ClamAV/);
  async function* chunks(s: string) {
    yield Buffer.from(s);
  }
  assert.equal((await scanner.scan(chunks(EICAR))).verdict, "infected");
  assert.equal((await scanner.scan(chunks("ordinary panel drawing bytes"))).verdict, "clean");
});
