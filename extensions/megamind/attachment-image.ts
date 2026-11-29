import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { InboxImage } from "./attachments.ts";

const MAX_BYTES = 5_000_000;
const TIMEOUT_MS = 3000;

// Pi's resizeImage can pass through the original bytes. Use its bundled Photon loader,
// but always decode and re-encode, in a worker that can be terminated on timeout.
const workerSource = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const { loadPhoton } = await import(workerData.loader);
  const photon = await loadPhoton();
  if (!photon) return parentPort.postMessage(null);
  const image = photon.PhotonImage.new_from_byteslice(workerData.bytes);
  try {
    const width = image.get_width(), height = image.get_height();
    if (width < 1 || height < 1 || width > 8192 || height > 8192) return parentPort.postMessage(null);
    const png = image.get_bytes();
    if (!png.length || png.length > ${MAX_BYTES}) return parentPort.postMessage(null);
    parentPort.postMessage(png);
  } finally { image.free(); }
})().catch(() => parentPort.postMessage(null));
`;

export async function normalizeInboxImage(bytes: Buffer, signal: AbortSignal): Promise<InboxImage | undefined> {
  if (signal.aborted || bytes.length > MAX_BYTES) return;
  let worker: Worker;
  try {
    const root = process.env.AGENT_PI_ROOT || process.env.AGENT_JUICE_PI_ROOT;
    const dist = root ? join(root, "dist") : dirname(createRequire(import.meta.url).resolve("@earendil-works/pi-coding-agent"));
    const loader = pathToFileURL(join(dist, "utils", "photon.js")).href;
    worker = new Worker(workerSource, { eval: true, execArgv: [], workerData: { loader, bytes } });
  } catch { return; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    const result = await new Promise<unknown>((resolve) => {
      abort = () => resolve(undefined);
      timer = setTimeout(abort, TIMEOUT_MS);
      worker.once("message", resolve);
      worker.once("error", abort);
      worker.once("exit", abort);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    if (!(result instanceof Uint8Array) || !result.length || result.length > MAX_BYTES || signal.aborted) return;
    return { type: "image", mimeType: "image/png", data: Buffer.from(result).toString("base64") };
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
    await worker.terminate().catch(() => {});
  }
}
