// Arquivos no chat do Megamind: o agente manda arquivos locais e baixa os que
// recebe. MCP não carrega bytes, então o envio é o multipart de
// POST /chat ou /send com a credencial do dispositivo. Downloads usam /chat,
// /messages ou /requests conforme o tipo de item. Módulo sem `pi`.
import { mkdir, mkdtemp, open, realpath, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertSafeUrl, metadata, object, token, type JsonObject } from "./gateway.ts";
import { LocalError } from "./local-error.ts";
import { megamindName } from "./profile.ts";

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
export async function resolveFiles(paths: readonly string[], cwd: string): Promise<LocalFile[]> {
  if (paths.length > MAX_FILES) throw new LocalError({ kind: "attachment_count" });
  const out: LocalFile[] = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const expanded = expandHome(trimmed);
    const path = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
    const info = await stat(path).catch(() => undefined);
    const fileName = basename(path);
    if (!info?.isFile()) throw new LocalError({ kind: "attachment_missing", fileName });
    if (info.size === 0) throw new LocalError({ kind: "attachment_empty", fileName });
    if (info.size > MAX_FILE_BYTES) throw new LocalError({ kind: "attachment_too_large", fileName });
    if ([...basename(path)].length > 200) throw new LocalError({ kind: "attachment_name_length" });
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

async function authorized(signal?: AbortSignal): Promise<{ endpoint: string; bearer: string; signal: AbortSignal }> {
  const config = await metadata();
  const bearer = await token(config.tokenFile);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return { endpoint: config.endpoint, bearer, signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
}

export type UploadArgs = { session_id: string; body: string; request_id: string; files: readonly LocalFile[] }
  & ({ channel: string } | { to: string; hold_when_offline?: boolean });

/** Envia a mensagem com arquivos; a resposta é a mesma do `chat_post` (`message_id`, `woken`). */
export async function uploadChat(args: UploadArgs, signal?: AbortSignal): Promise<JsonObject> {
  const auth = await authorized(signal);
  const form = new FormData();
  if ("to" in args) {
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
      form.append("attachments", new Blob([bytes], { type: file.mime }), file.name);
    } finally {
      await handle.close();
    }
  }
  const response = await fetch(attachmentUrl(auth.endpoint, "to" in args ? "send" : "chat"), {
    method: "POST",
    redirect: "error",
    headers: { Accept: "application/json", Authorization: `Bearer ${auth.bearer}` },
    body: form,
    signal: auth.signal,
  });
  if (!response.ok) throw new Error(`File upload refused (HTTP ${response.status})`);
  const result: unknown = await response.json();
  return object(result) ? result : {};
}

/** Nome salvo em disco: um único componente, sem `..` nem separador. */
export function safeFileName(name: string): string {
  const leaf = name.split(/[/\\]/u).pop()?.replace(/[\p{Cc}<>:"|?*]/gu, "_").trim() ?? "";
  return !leaf || leaf === "." || leaf === ".." ? "arquivo" : [...leaf].slice(0, 200).join("");
}

/** Pasta padrão da baixa: `<cwd>/.megamind/inbox/<id>`, ou o tmp sem cwd. */
export function inboxDir(cwd: string | undefined, message_id: string): string {
  return join(cwd || tmpdir(), ".megamind", "inbox", safeFileName(message_id));
}

export class DownloadDirectoryError extends Error {}

function assertInside(root: string, path: string): void {
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new DownloadDirectoryError("Attachment directory must resolve inside cwd");
  }
}

/** Check each existing component before creating anything, including symlinks. */
export async function attachmentDir(cwd: string, requested: string): Promise<string> {
  const path = resolve(cwd, expandHome(requested));
  assertInside(resolve(cwd), path);
  const root = await realpath(cwd);
  let parent = root;
  for (const part of relative(cwd, path).split(sep).filter(Boolean)) {
    const next = join(parent, part);
    try { await mkdir(next, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    parent = await realpath(next);
    assertInside(root, parent);
  }
  return parent;
}

export function sessionTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "megamind-inbox-"));
}

export type InboxImage = { type: "image"; data: string; mimeType: string };

function imageMime(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (/^GIF8[79]a$/u.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

export async function downloadFiles(message_id: string, names: string[], dir: string, signal?: AbortSignal, imageLimit = MAX_IMAGES, routes = ["chat", "messages", "requests"]) {
  const auth = await authorized(signal);
  const saved: string[] = [];
  const images: InboxImage[] = [];
  let total = 0;
  let failed = 0;
  for (const name of names.slice(0, MAX_FILES)) {
    try {
      let response: Response | undefined;
      for (const route of routes) {
        response = await fetch(attachmentUrl(auth.endpoint, route, message_id, "attachments", name), {
          redirect: "error", headers: { Authorization: `Bearer ${auth.bearer}` }, signal: auth.signal,
        });
        if (response.ok) break;
        await response.body?.cancel();
        if (![400, 404, 405].includes(response.status)) break;
      }
      if (!response?.ok || !response.body) throw new Error("Attachment download refused");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        if (Number(response.headers.get("content-length")) > Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - total)) throw new Error("Attachment too large");
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          total += value.byteLength;
          if (size > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) throw new Error("Attachment too large");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const bytes = Buffer.concat(chunks, size);
      const leaf = safeFileName(name);
      let path = join(dir, leaf);
      for (let n = 1; ; n++) {
        try { await writeFile(path, bytes, { flag: "wx", mode: 0o600 }); break; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          path = join(dir, `${n}-${leaf}`);
        }
      }
      saved.push(path);
      const mimeType = size <= MAX_IMAGE_BYTES && images.length < imageLimit ? imageMime(bytes) : undefined;
      if (mimeType) images.push({ type: "image", mimeType, data: bytes.toString("base64") });
    } catch (error) {
      if (signal?.aborted || ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      failed++;
    }
  }
  return { saved, images, failed };
}

/** `@handle` → handle e o grupo → seu canal: só o chat recebe arquivo. */
export function chatChannelOf(to: string, group: string, alias = group): string | undefined {
  const value = to.trim().toLowerCase().replace(/^#/u, "");
  if (value === group || value === alias) return group;
  if (/^@[a-z][a-z0-9-]{1,31}$/u.test(value)) return value.slice(1);
  return undefined;
}
