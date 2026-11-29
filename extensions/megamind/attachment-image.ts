import childProcess from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { InboxImage } from "./attachments.ts";

const MAX_BYTES = 5_000_000;
const TIMEOUT_MS = 5000;

// Pi's resizeImage can pass through original bytes. Re-encode with its bundled
// Photon in a disposable process; 256 MB caps V8 heap only, so check the pixel budget before decoding.
const decoder = `
(async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { loadPhoton } = await import(process.argv[1]);
  const photon = await loadPhoton();
  if (!photon) return;
  const image = photon.PhotonImage.new_from_byteslice(Buffer.concat(chunks));
  try {
    const width = image.get_width(), height = image.get_height();
    if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 16000000) return;
    const png = image.get_bytes();
    if (png.length && png.length <= ${MAX_BYTES}) process.stdout.write(png);
  } finally { image.free(); }
})().catch(() => { process.exitCode = 1; });
`;

/** Caller must validate the encoded size and header dimensions before decoding. */
export async function normalizeInboxImage(bytes: Buffer, signal: AbortSignal): Promise<InboxImage | undefined> {
  if (signal.aborted || bytes.length > MAX_BYTES) return;
  let child;
  try {
    const root = process.env.AGENT_PI_ROOT || process.env.AGENT_JUICE_PI_ROOT;
    const dist = root ? join(root, "dist") : dirname(createRequire(import.meta.url).resolve("@earendil-works/pi-coding-agent"));
    const loader = pathToFileURL(join(dist, "utils", "photon.js")).href;
    child = childProcess.spawn(process.execPath, ["--max-old-space-size=256", "-e", decoder, loader], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
    });
  } catch { return; }
  const processHandle = child;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (image?: InboxImage) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
      resolve(image);
    };
    const kill = () => {
      if (settled) return;
      try { processHandle.kill("SIGKILL"); } catch { /* Could already be gone. */ }
      finish();
    };
    const timer = setTimeout(kill, TIMEOUT_MS);
    signal.addEventListener("abort", kill, { once: true });
    processHandle.on("error", kill);
    processHandle.stdin.on("error", kill);
    processHandle.stdout.on("error", kill);
    processHandle.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BYTES) kill();
      else chunks.push(chunk);
    });
    processHandle.once("close", (code, killedBy) => {
      if (settled) return;
      if (code !== 0 || killedBy || !size || signal.aborted) return finish();
      finish({ type: "image", mimeType: "image/png", data: Buffer.concat(chunks, size).toString("base64") });
    });
    if (signal.aborted) kill();
    else processHandle.stdin.end(bytes);
  });
}
