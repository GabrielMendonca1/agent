// Long bash output: Pi keeps only the last 2000 lines / 50 KB and saves the rest to a file.
// The first lines often hold what matters (the first compiler error, a usage message), so the
// model gets the start and the end within the same limits. Pure, apart from reading the file.
import { closeSync, openSync, readSync } from "node:fs";

export const HEAD_LINES = 200;
export const HEAD_BYTES = 10 * 1024;
export const MAX_LINES = 2000; // Pi's DEFAULT_MAX_LINES
export const MAX_BYTES = 50 * 1024; // Pi's DEFAULT_MAX_BYTES

// Pi's notice after a tail cut by lines or bytes. A cut inside a single line ("Showing last …
// of line") has no complete lines to show, so it stays as Pi wrote it.
const NOTICE = /\n\n\[Showing lines (\d+)-(\d+) of (\d+)( \([^)\]]*limit\))?\. Full output: ([^\]\n]+)\]/g;

const bytes = (text) => Buffer.byteLength(text, "utf8");

/** First complete lines of a file, within the head limits. */
export function readHead(path, maxLines = HEAD_LINES, maxBytes = HEAD_BYTES) {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(maxBytes);
		const read = readSync(fd, buffer, 0, maxBytes, 0);
		const chunk = buffer.subarray(0, read);
		const end = chunk.lastIndexOf(10); // whole lines only; never split a UTF-8 character
		if (end < 0) return [];
		return chunk.subarray(0, end).toString("utf8").split("\n").slice(0, maxLines);
	} finally {
		closeSync(fd);
	}
}

/**
 * Rewrites Pi's truncated bash text as head + omitted marker + tail. Returns the text unchanged
 * when it was not truncated, the file cannot be read, or the head would overlap the tail.
 */
export function headAndTail(text, head = readHead) {
	if (typeof text !== "string") return text;
	const match = [...text.matchAll(NOTICE)].pop();
	if (!match) return text;
	const [notice, , , totalText, , path] = match;
	const total = Number(totalText);
	let first;
	try { first = head(path); } catch { return text; }
	if (!first.length) return text;
	const headBytes = bytes(first.join("\n")) + 1;
	// Keep the tail's last lines within what the head leaves of Pi's limits.
	const tail = text.slice(0, match.index).split("\n");
	let kept = tail.length, size = 0;
	while (kept > 0) {
		const line = bytes(tail[kept - 1]) + 1;
		if (tail.length - kept + 1 > MAX_LINES - first.length || size + line > MAX_BYTES - headBytes) break;
		size += line;
		kept--;
	}
	const tailStart = total - (tail.length - kept) + 1;
	if (tailStart <= first.length + 1) return text;
	const marker = `[… lines ${first.length + 1}-${tailStart - 1} of ${total} omitted. Full output: ${path}]`;
	const summary = `[Showing lines 1-${first.length} and ${tailStart}-${total} of ${total}. Full output: ${path}]`;
	return [...first, marker, ...tail.slice(kept)].join("\n") + "\n\n" + summary + text.slice(match.index + notice.length);
}
