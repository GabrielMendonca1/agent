import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { TranscriptRow } from "./core.ts";
import { redactBearer, stripControl } from "./gateway.ts";
import { cutBytes, looksSecret, redactLinks } from "./messaging.ts";

// Include JSON keys and shell-style environment assignments, including short
// values. Drop the entire sensitive block rather than guessing where it ends.
const PRIVATE_FIELD = /\b[\w.-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|authorization|secret|token|senha|password|passwd|pwd)["']?\s*[:=]\s*\S/iu;
const PRIVATE_KEY = /-----BEGIN [^\r\n]*PRIVATE KEY(?: BLOCK)?-----/iu;
const MAX_BYTES = 64 * 1024;

function safeText(raw: string): string {
  const plain = raw.split(/\r?\n/u).map(stripControl).join("\n");
  if (looksSecret(plain) || PRIVATE_FIELD.test(plain) || PRIVATE_KEY.test(plain)) return "[redacted]";
  return redactBearer(redactLinks(plain));
}

function truncated(value: string, max: number): string {
  return cutBytes(value, max).replace(/[\uD800-\uDBFF]$/u, "");
}

export function buildTranscript(branch: SessionEntry[], limit = 200, since?: string): TranscriptRow[] {
  const cutoff = since === undefined ? -Infinity : Date.parse(since);
  const rows: TranscriptRow[] = [];
  // Budget serialized bytes, including quoting, delimiters and the result envelope.
  let remaining = MAX_BYTES - 256;
  function push(role: TranscriptRow["role"], at: string, raw: string, max = MAX_BYTES): boolean {
    if (!raw) return true;
    const safe = safeText(raw);
    const row = { role, at, text: truncated(safe, Math.min(max, remaining)) };
    const size = () => Buffer.byteLength(JSON.stringify(row)) + 1;
    if (size() > remaining) {
      let low = 0, high = row.text.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        row.text = truncated(safe.slice(0, mid), max);
        if (size() <= remaining) low = mid;
        else high = mid - 1;
      }
      row.text = truncated(safe.slice(0, low), max);
    }
    if (!row.text || rows.length >= limit) return false;
    rows.push(row);
    remaining -= size();
    return true;
  }
  // Walk the active branch backwards so both limits preserve the newest rows.
  scan: for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type !== "message") continue;
    const time = Date.parse(entry.timestamp);
    if (!Number.isFinite(time) || time < cutoff) continue;
    const at = new Date(time).toISOString();
    const message = entry.message;
    switch (message.role) {
      case "user": {
        const content = typeof message.content === "string" ? message.content : message.content
          .flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
        if (!push("user", at, content)) break scan;
        break;
      }
      case "assistant": {
        const content = [...message.content].reverse();
        for (const part of content) {
          if (part.type === "text" && !push("assistant", at, part.text)) break scan;
          if (part.type === "toolCall") {
            const name = truncated(safeText(part.name), 200);
            const args = truncated(safeText(JSON.stringify(part.arguments)), 200);
            if (!push("toolCall", at, `${name} ${args}`)) break scan;
          }
        }
        break;
      }
      case "toolResult": {
        const content = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
        if (!push("toolResult", at, content, 500)) break scan;
        break;
      }
      // No thinking, custom messages (including inbox instructions), images or metadata.
    }
  }
  return rows.reverse();
}
