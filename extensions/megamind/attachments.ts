import { scanAttachment, scanOutbound } from "./egress.ts";
import { currentSecretValues } from "./gateway.ts";
import { secretStore } from "./trust.ts";
// Arquivos no chat do Megamind: o agente manda arquivos locais e baixa os que
// recebe. MCP não carrega bytes, então o envio é o multipart de
// POST /chat ou /send com a credencial do dispositivo. Downloads usam /chat,
// /messages ou /requests conforme o tipo de item. Módulo sem `pi`.
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { assertSafeUrl, gatewayAuth, object, proxyError, statusError, type JsonObject } from "./gateway.ts";
import { normalizeInboxImage } from "./attachment-image.ts";
import { LocalError } from "./local-error.ts";

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5_000_000;
const MAX_IMAGES = 4;
const TIMEOUT_MS = 120_000;

const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv",
  ".json": "application/json", ".html": "text/html", ".zip": "application/zip", ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4", ".wav": "audio/wav", ".mp4": "video/mp4", ".mov": "video/quicktime",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

export type LocalFile = { path: string; name: string; mime: string; size: number };

export function expandHome(path: string): string {
  return /^~(?:[/\\]|$)/u.test(path) ? join(homedir(), path.slice(2).replaceAll("\\", "/")) : path;
}

/** Caminhos do agente (`~`, relativo ao cwd) → arquivos regulares dentro dos limites do servidor. */
export async function resolveFiles(paths: readonly string[], cwd: string, filenameRunes = false): Promise<LocalFile[]> {
  if (paths.length > MAX_FILES) throw new LocalError({ kind: "attachment_count" });
  const out: LocalFile[] = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const expanded = expandHome(raw);
    if (!portablePath(expanded)) throw new LocalError({ kind: "attachment_path" });
    const path = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
    if (secretStore(path) || secretStore(await realpath(path).catch(() => ""))) throw new LocalError({ kind: "secret_file" });
    const info = await stat(path).catch(() => undefined);
    const fileName = basename(path);
    if (!info?.isFile()) throw new LocalError({ kind: "attachment_missing", fileName });
    if (info.size === 0) throw new LocalError({ kind: "attachment_empty", fileName });
    if (info.size > MAX_FILE_BYTES) throw new LocalError({ kind: "attachment_too_large", fileName });
    if ((filenameRunes ? [...fileName].length : Buffer.byteLength(fileName, "utf8")) > 200) {
      throw new LocalError({ kind: filenameRunes ? "attachment_name_length" : "attachment_name_bytes" });
    }
    out.push({ path, name: basename(path), mime: MIME[extname(path).toLowerCase()] ?? "application/octet-stream", size: info.size });
  }
  if (out.reduce((total, file) => total + file.size, 0) > MAX_TOTAL_BYTES) throw new LocalError({ kind: "attachment_total" });
  return out;
}

/** Rota irmã do endpoint MCP (`…/mcp` → `…/chat`), sem credencial na URL. */
export function chatUrl(endpoint: string, ...segments: string[]): URL {
  return attachmentUrl(endpoint, "chat", ...segments);
}

function attachmentUrl(endpoint: string, route: string, ...segments: string[]): URL {
  const { pathname } = new URL(endpoint);
  const base = pathname.replace(/\/mcp\/*$/u, `/${route}`);
  const path = [base === pathname ? `/api/arca/${route}` : base, ...segments.map(encodeURIComponent)].join("/");
  return assertSafeUrl(new URL(path, endpoint).toString());
}

async function authorized(signal?: AbortSignal): Promise<{ endpoint: string; bearer: string; extraHeaders: Record<string, string>; signal: AbortSignal }> {
  const { endpoint, bearer, extraHeaders } = await gatewayAuth();
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return { endpoint, bearer, extraHeaders, signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
}

export type UploadArgs = { session_id: string; body: string; request_id: string; files: readonly LocalFile[] }
  & ({ channel: string } | { to: string }) | { v7: JsonObject; files: readonly LocalFile[] };

/** Envia a mensagem com arquivos; a resposta é a mesma do `chat_post` (`message_id`, `woken`). */
export async function uploadChat(args: UploadArgs, signal?: AbortSignal): Promise<JsonObject> {
  const auth = await authorized(signal);
  const form = new FormData();
  const { files: _outgoingFiles, ...metadata } = args;
  const secrets = await currentSecretValues();
  scanOutbound(metadata, secrets);
  if ("to" in args || "v7" in args) {
    const { files: _files, ...payload } = args;
    form.set("args", JSON.stringify(payload));
  } else {
    form.set("session_id", args.session_id);
    form.set("channel", args.channel);
    form.set("request_id", args.request_id);
    if (args.body) form.set("body", args.body);
  }
  if (args.files.reduce((n, file) => n + file.size, 0) > MAX_TOTAL_BYTES) throw new LocalError({ kind: "attachment_total" });
  for (const file of args.files) {
    const handle = await open(file.path, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== file.size) throw new Error("Attachment changed before upload");
      const bytes = new Uint8Array(file.size);
      let position = 0;
      while (position < bytes.byteLength) {
        const { bytesRead } = await handle.read(bytes, position, bytes.byteLength - position, position);
        if (!bytesRead) throw new Error("Attachment changed before upload");
        position += bytesRead;
      }
      scanOutbound(file.name, secrets);
      scanAttachment(bytes, secrets);
      form.append("attachments", new Blob([bytes], { type: file.mime }), file.name);
    } finally {
      await handle.close();
    }
  }
  const response = await fetch(attachmentUrl(auth.endpoint, ("to" in args || "v7" in args) ? "send" : "chat"), {
    method: "POST",
    redirect: "error",
    headers: { Accept: "application/json", Authorization: `Bearer ${auth.bearer}`, ...auth.extraHeaders },
    body: form,
    signal: auth.signal,
  });
  if (!response.ok) throw (await proxyError(response)) ?? statusError(response.status);
  const result: unknown = await response.json();
  return object(result) ? result : {};
}

export class DownloadDirectoryError extends Error {}

function portableComponent(name: string): boolean {
  return Boolean(name) && !/[\p{Cc}<>:"|?*]|[. ]$/u.test(name)
    && !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?: *\.|$)/iu.test(name);
}

function portablePath(path: string): boolean {
  const root = isAbsolute(path) ? parse(path).root : "";
  return path.slice(root.length).split(/[/\\]/u).filter(Boolean).every(part => part === "." || part === ".." || portableComponent(part));
}

export function safeFileName(name: string): string {
  const leaf = [...name].slice(0, 200).join("");
  if (/[/\\]/u.test(name) || !portableComponent(name) || !portableComponent(leaf)) throw new Error("Invalid attachment filename");
  // Most Unix filesystems limit filenames to 255 bytes, not characters.
  let short = "";
  for (const char of leaf) {
    if (Buffer.byteLength(short + char) > 215) break;
    short += char;
  }
  if (!portableComponent(short)) throw new Error("Invalid attachment filename");
  return short;
}

export function inboxDir(cwd: string, message_id: string): string {
  return join(cwd, ".megamind", "inbox", safeFileName(message_id));
}

function assertInside(root: string, path: string): void {
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new DownloadDirectoryError("Attachment directory must resolve inside cwd");
  }
}

type DirectoryAnchor = { path: string; verify(): Promise<void> };
const unsafeDirectory = () => new DownloadDirectoryError("Attachment directory changed or contains a symlink or junction");

/** Each component under the trusted cwd is created and pinned by its filesystem identity. */
export async function attachmentDir(cwd: string, requested: string): Promise<DirectoryAnchor> {
  const expanded = expandHome(requested);
  if (!portablePath(expanded)) {
    throw new DownloadDirectoryError("Attachment directory contains an invalid or reserved name");
  }
  const path = resolve(cwd, expanded);
  assertInside(resolve(cwd), path);
  const root = await realpath(cwd);
  const chain: { path: string; dev: bigint; ino: bigint }[] = [];
  async function remember(path: string) {
    const info = await lstat(path, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw unsafeDirectory();
    chain.push({ path, dev: info.dev, ino: info.ino });
  }
  async function verify() {
    for (const expected of chain) {
      const info = await lstat(expected.path, { bigint: true }).catch(() => { throw unsafeDirectory(); });
      if (info.isSymbolicLink() || !info.isDirectory() || info.dev !== expected.dev || info.ino !== expected.ino) throw unsafeDirectory();
    }
    if (await realpath(chain.at(-1)!.path).catch(() => "") !== chain.at(-1)!.path) throw unsafeDirectory();
  }
  await remember(root);
  let parent = root;
  for (const part of relative(cwd, path).split(sep).filter(Boolean)) {
    await verify();
    const next = join(parent, part);
    if (!await lstat(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    })) {
      try { await mkdir(next, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    await remember(next);
    parent = next;
  }
  await verify();
  return { path: parent, verify };
}

async function saveAttachment(dir: DirectoryAnchor, leaf: string, bytes: Buffer): Promise<string> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let path = join(dir.path, leaf);
  await dir.verify();
  // Node has no portable openat; a local attacker with workspace write access can still race these checks.
  const parent = process.platform === "win32" ? undefined : await open(dir.path, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let identity: { dev: bigint; ino: bigint } | undefined;
  let complete = false;
  try {
    await dir.verify();
    file = await open(path, flags, 0o600).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      path = join(dir.path, `${randomUUID()}-${leaf}`);
      return open(path, flags, 0o600);
    });
    identity = await file.stat({ bigint: true });
    const verify = async () => {
      await dir.verify();
      if (parent) {
        const held = await parent.stat({ bigint: true });
        const current = await lstat(dir.path, { bigint: true });
        if (held.dev !== current.dev || held.ino !== current.ino) throw unsafeDirectory();
      }
      const info = await lstat(path, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink() || info.dev !== identity?.dev || info.ino !== identity.ino) throw unsafeDirectory();
    };
    await verify();
    await file.writeFile(bytes);
    await verify();
    complete = true;
    return path;
  } finally {
    await file?.close().catch(() => {});
    await parent?.close().catch(() => {});
    if (!complete && identity) {
      const info = await lstat(path, { bigint: true }).catch(() => undefined);
      if (info?.isFile() && info.dev === identity.dev && info.ino === identity.ino) await unlink(path).catch(() => {});
    }
  }
}

export async function sessionTempDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "megamind-"));
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700))) throw unsafeDirectory();
  return path;
}

export type InboxImage = { type: "image"; data: string; mimeType: string };

const dimensions = (w: number, h: number) => w > 0 && h > 0 && w <= 8192 && h <= 8192 && w * h <= 16_000_000;

function imageMime(bytes: Buffer): string | undefined {
  const n = bytes.length;
  const str = (i: number, end: number) => bytes.toString("latin1", i, end);
  if (n >= 45 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    if (bytes.readUInt32BE(8) !== 13 || str(12, 16) !== "IHDR" || !dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) return;
    let data = false;
    for (let i = 33; i + 12 <= n;) {
      const length = bytes.readUInt32BE(i), chunk = str(i + 4, i + 8), end = i + 12 + length;
      if (end > n) return;
      if (chunk === "IDAT" && length > 0) data = true;
      if (chunk === "IEND") return length === 0 && end === n && data ? "image/png" : undefined;
      i = end;
    }
  }
  if (n >= 11 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[n - 2] === 0xff && bytes[n - 1] === 0xd9) {
    let frame = false;
    for (let i = 2; i + 4 <= n - 2;) {
      if (bytes[i++] !== 0xff) return;
      while (bytes[i] === 0xff) i++;
      if (i + 3 > n - 2) return;
      const marker = bytes[i++]!, length = bytes.readUInt16BE(i);
      if (length < 2 || i + length > n - 2) return;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        if (length < 11 || !dimensions(bytes.readUInt16BE(i + 5), bytes.readUInt16BE(i + 3))) return;
        frame = true;
      }
      if (marker === 0xda) return frame && length >= 8 && i + length < n - 2 ? "image/jpeg" : undefined;
      i += length;
    }
  }
  if (n >= 15 && /^GIF8[79]a$/u.test(str(0, 6)) && dimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8))) {
    let i = 13 + (bytes[10]! & 0x80 ? 3 * (2 << (bytes[10]! & 7)) : 0), frame = false;
    while (i < n) {
      const tag = bytes[i++];
      if (tag === 0x3b) return frame && i === n ? "image/gif" : undefined;
      if (tag === 0x21) i++; // extension label
      else if (tag === 0x2c && !frame && i + 9 <= n) {
        if (!dimensions(bytes.readUInt16LE(i + 4), bytes.readUInt16LE(i + 6))) return;
        const flags = bytes[i + 8]!;
        i += 9 + (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
        const lzw = bytes[i++];
        if (lzw === undefined || lzw < 2 || lzw > 8 || !bytes[i]) return;
        frame = true;
      } else return;
      while (i < n && bytes[i]) i += 1 + bytes[i]!;
      if (i++ >= n) return;
    }
  }
  if (n >= 25 && str(0, 4) === "RIFF" && str(8, 12) === "WEBP" && bytes.readUInt32LE(4) === n - 8) {
    let frame = false, i = 12;
    for (; i + 8 <= n;) {
      const tag = str(i, i + 4), length = bytes.readUInt32LE(i + 4), p = i + 8;
      i = p + length + (length & 1);
      if (i > n || tag === "ANIM" || tag === "ANMF") return;
      if (tag === "VP8X" && (length !== 10 || !dimensions(1 + bytes.readUIntLE(p + 4, 3), 1 + bytes.readUIntLE(p + 7, 3)))) return;
      if (tag === "VP8 " || tag === "VP8L") {
        if (tag === "VP8 " && (length < 10 || bytes.readUIntLE(p + 3, 3) !== 0x2a019d || !dimensions(bytes.readUInt16LE(p + 6) & 0x3fff, bytes.readUInt16LE(p + 8) & 0x3fff))) return;
        if (tag === "VP8L" && (length < 5 || bytes[p] !== 0x2f || !dimensions(1 + (bytes.readUInt32LE(p + 1) & 0x3fff), 1 + ((bytes.readUInt32LE(p + 1) >>> 14) & 0x3fff)))) return;
        frame = true;
      }
    }
    if (i === n && frame) return "image/webp";
  }
}

export type AttachmentRoute = "chat" | "messages" | "requests";
export type AttachmentBudget = { remaining: number };
export async function downloadFiles(message_id: string, files: { name: string; size?: number }[], dir: DirectoryAnchor, signal?: AbortSignal,
  imageLimit = MAX_IMAGES, budget: AttachmentBudget = { remaining: MAX_TOTAL_BYTES }, route?: AttachmentRoute) {
  safeFileName(message_id); // Reject dot segments before constructing a route.
  const routes: AttachmentRoute[] = route ? [route] : ["chat", "messages", "requests"];
  const auth = await authorized(signal);
  const saved: string[] = [];
  const entries: Array<{path: string; name: string; size: number; mime: string}> = [];
  const images: InboxImage[] = [];
  const imageHints: string[] = [];
  let failed = 0;
  for (const { name, size: advertised } of files.slice(0, MAX_FILES)) {
    try {
      const leaf = safeFileName(name);
      if (budget.remaining <= 0 || (advertised !== undefined && advertised > Math.min(MAX_FILE_BYTES, budget.remaining))) throw new Error("Attachment exceeds download budget");
      await dir.verify();
      let response: Response | undefined;
      for (const route of routes) {
        response = await fetch(attachmentUrl(auth.endpoint, route, message_id, "attachments", name), {
          redirect: "error", headers: { Authorization: `Bearer ${auth.bearer}`, ...auth.extraHeaders }, signal: auth.signal,
        });
        if (response.ok) break;
        await response.body?.cancel();
        if (![400, 404, 405].includes(response.status)) break;
      }
      if (!response?.ok || !response.body) throw new Error("Attachment download refused");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      const limit = Math.min(MAX_FILE_BYTES, budget.remaining);
      try {
        if (Number(response.headers.get("content-length")) > limit) throw new Error("Attachment too large");
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          budget.remaining = Math.max(0, budget.remaining - value.byteLength);
          if (size > limit) throw new Error("Attachment too large");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const bytes = Buffer.concat(chunks, size);
      const path = await saveAttachment(dir, leaf, bytes);
      entries.push({ path, name: leaf, size, mime: response.headers.get("content-type")?.split(";")[0] ?? "application/octet-stream" });
      saved.push(path);
      const mimeType = size <= MAX_IMAGE_BYTES && images.length < imageLimit ? imageMime(bytes) : undefined;
      const image = mimeType ? await normalizeInboxImage(bytes, auth.signal) : undefined;
      if (image) images.push(image);
      else if (mimeType || MIME[extname(leaf).toLowerCase()]?.startsWith("image/")) imageHints.push(`image saved at ${JSON.stringify(path)}, not shown`);
    } catch (error) {
      if (error instanceof DownloadDirectoryError || signal?.aborted || ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      failed++;
    }
  }
  return { saved, images, imageHints, failed, entries };
}

/** `@handle` → handle e o grupo → seu canal: só o chat recebe arquivo. */
export function chatChannelOf(to: string, group: string, alias = group): string | undefined {
  const value = to.trim().toLowerCase().replace(/^#/u, "");
  if (value === group || value === alias) return group;
  if (/^@[a-z][a-z0-9-]{1,31}$/u.test(value)) return value.slice(1);
  return undefined;
}
