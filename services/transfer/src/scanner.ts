/**
 * Malware scanning (F04). Production uses clamd over TCP with the INSTREAM command
 * (4-byte big-endian chunk lengths, zero-length terminator, z-framing). clamd must have
 * StreamMaxLength above the 500 MB upload limit; exceeding it is reported as a scan limit,
 * which holds the file (F04-A05).
 */
import { Socket, connect } from "node:net";

export type ScanVerdict = "clean" | "infected" | "unreadable" | "limit" | "error";
export type ScanResult = { verdict: ScanVerdict; signature?: string; detail?: string };
export type ScannerVersion = { engine: string; signatures: string; signatureTime: Date | null };

/** Two implementations: clamd (below) and the fake scanner in tests/. */
export interface Scanner {
  version(): Promise<ScannerVersion>;
  /** Consumes every chunk; a clean verdict is only valid for a complete stream. */
  scan(chunks: AsyncIterable<Uint8Array>): Promise<ScanResult>;
}

const CHUNK = 1024 * 1024;
const TIMEOUT_MS = 10 * 60_000;

function open(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port }, () => resolve(socket));
    socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error("clamd timeout")));
    socket.once("error", reject);
  });
}

/** Collects clamd's answer. A reset after the answer arrived (clamd closing on refusal) still returns it. */
function reply(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    const text = () => Buffer.concat(parts).toString("utf8").replace(/\0+$/, "").trim();
    let failure: Error | undefined;
    socket.on("data", (d) => parts.push(d));
    // Writes after clamd hung up raise EPIPE/ECONNRESET (possibly more than once) before its
    // answer is read; 'close' always follows, so decide there.
    socket.on("error", (err) => (failure ??= err));
    socket.once("close", () => (parts.length || !failure ? resolve(text()) : reject(failure)));
  });
}

/** Resolves on drain or when the peer goes away, so a closed socket can never stall the writer. */
function write(socket: Socket, data: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return resolve();
    if (socket.write(data)) return resolve();
    const done = () => {
      socket.off("drain", done);
      socket.off("close", done);
      socket.off("error", fail);
      resolve();
    };
    const fail = (err: Error) => {
      socket.off("drain", done);
      socket.off("close", done);
      reject(err);
    };
    socket.once("drain", done);
    socket.once("close", done);
    socket.once("error", fail);
  });
}

/** "ClamAV 1.4.1/27471/Mon Dec  1 08:05:00 2026" -> engine, signature version and time. */
export function parseVersion(raw: string): ScannerVersion {
  const [engine = raw, signatures = "unknown", time] = raw.split("/");
  const parsed = time ? new Date(`${time.trim()} UTC`) : null;
  return { engine: engine.trim(), signatures: signatures.trim(), signatureTime: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null };
}

/** "stream: OK" | "stream: Eicar-Signature FOUND" | "INSTREAM size limit exceeded. ERROR" */
export function parseScanReply(raw: string): ScanResult {
  if (/:\s*OK$/.test(raw)) return { verdict: "clean" };
  const found = /:\s*(.+)\s+FOUND$/.exec(raw);
  // Heuristic detections for archives clamd could not fully inspect: held, but not reported as malware.
  if (found && /^Heuristics\.Limits/.test(found[1]!)) return { verdict: "limit", signature: found[1] };
  if (found && /^Heuristics\.(Encrypted|Broken)/.test(found[1]!)) return { verdict: "unreadable", signature: found[1] };
  if (found) return { verdict: "infected", signature: found[1] };
  if (/size limit exceeded/i.test(raw)) return { verdict: "limit", detail: raw };
  return { verdict: "error", detail: raw };
}

export function clamdScanner(host: string, port: number): Scanner {
  return {
    async version() {
      const socket = await open(host, port);
      const answer = reply(socket);
      socket.end("zVERSION\0");
      return parseVersion(await answer);
    },
    async scan(chunks) {
      const socket = await open(host, port);
      const answer = reply(socket);
      // clamd answers early and closes when it refuses the stream (size limit): stop sending then.
      let early = false;
      socket.once("data", () => (early = true));
      socket.once("close", () => (early = true));
      try {
        await write(socket, Buffer.from("zINSTREAM\0"));
        stream: for await (const chunk of chunks) {
          for (let off = 0; off < chunk.length; off += CHUNK) {
            if (early) break stream;
            const piece = chunk.subarray(off, off + CHUNK);
            const len = Buffer.alloc(4);
            len.writeUInt32BE(piece.length);
            await write(socket, len);
            await write(socket, piece);
            // Let socket I/O run so an early clamd answer is read before a reset can discard it.
            await new Promise((r) => setImmediate(r));
          }
        }
        if (!early) socket.end(Buffer.alloc(4)); // zero-length terminator
      } catch (err) {
        // clamd may close early (size limit); its reply usually explains why. If the reset
        // swallowed the reply, report an error: retried, and never mistaken for clean.
        socket.end();
        const text = await answer.catch(() => "");
        return text ? parseScanReply(text) : { verdict: "error", detail: `connection lost while streaming: ${(err as Error).message}` };
      }
      return parseScanReply(await answer);
    },
  };
}
