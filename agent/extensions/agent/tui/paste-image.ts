/**
 * Agent Paste Image (estilo Claude Code)
 *
 * Ao colar texto que contém caminho(s) de imagem, o caminho vira [Image #N]
 * imediatamente no editor. No envio, cada [Image #N] é anexado como imagem
 * de verdade. Caminhos crus também
 * são detectados no input principal (não em resultados de ferramentas).
 */

import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { homedir } from "node:os";
import type { ImageContent } from "@earendil-works/pi-ai";
import { resizeImage, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getImageDimensions } from "@earendil-works/pi-tui";

const MAX_SIDE = 1568;

const MAX_BYTES = 20 * 1024 * 1024; // 20MB por imagem

const MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	bmp: "image/bmp",
};

// caminhos absolutos ou ~/..., com espaços escapados (\ ), entre aspas, ou
// com espaços sem escape (validados com existsSync antes de anexar)
const PATH_RE =
	/(?:"((?:\/|~\/)[^"\n]+?\.(?:png|jpe?g|gif|webp|bmp))"|'((?:\/|~\/)[^'\n]+?\.(?:png|jpe?g|gif|webp|bmp))'|((?:\/|~\/)[^\n]+?\.(?:png|jpe?g|gif|webp|bmp)))/gi;

const PASTE_RE = /\x1b\[200~([\s\S]*?)\x1b\[201~/g;
const PLACEHOLDER_RE = /\[Image #(\d+)\]/g;

const log = () => `${homedir()}/.pi/agent/garime-debug.log`;
function dbg(msg: string): void {
	// Sync append on every click/paste: opt-in only.
	if (process.env.GARIME_DEBUG !== "1") return;
	try {
		appendFileSync(log(), `${new Date().toISOString()} [paste-image] ${msg}\n`);
	} catch {}
}

function resolvePath(raw: string): string {
	let p = raw.replace(/\\ /g, " ");
	if (p.startsWith("~/")) p = homedir() + p.slice(1);
	return p;
}

// Pi reads GIF, PNG and WebP dimensions from at most 30 bytes. Pass only the
// header through its base64 API, not a second copy of the whole screenshot.
function needsResize(bytes: Buffer): boolean {
	if (bytes.length > 4 * 1024 * 1024) return true;
	if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
		// Inspect the signature even if the file was renamed. Pi verifies the full header.
		const format = bytes[0] === 0x89 ? MIME.png : bytes[0] === 0x47 ? MIME.gif : bytes[0] === 0x52 ? MIME.webp : undefined;
		if (!format) return false;
		const size = getImageDimensions(bytes.subarray(0, 30).toString("base64"), format);
		return !!size && (size.widthPx > MAX_SIDE || size.heightPx > MAX_SIDE);
	}
	// Pi's JPEG helper handles only SOF0–2 and decodes the entire base64 string.
	// Scan the original buffer so other frame types and long EXIF blocks still work.
	for (let i = 2; i + 9 < bytes.length;) {
		if (bytes[i] !== 0xff) { i++; continue; }
		const marker = bytes[i + 1];
		if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			return bytes.readUInt16BE(i + 5) > MAX_SIDE || bytes.readUInt16BE(i + 7) > MAX_SIDE;
		}
		i += 2 + bytes.readUInt16BE(i + 2);
	}
	return false;
}

async function loadImage(path: string): Promise<ImageContent | null> {
	try {
		if (!existsSync(path)) return null;
		const stat = statSync(path);
		if (!stat.isFile() || stat.size > MAX_BYTES) return null;
		const ext = path.split(".").pop()?.toLowerCase() ?? "";
		const mimeType = MIME[ext];
		if (!mimeType) return null;
		const bytes = readFileSync(path);
		// Screenshot Retina tem 3000+ px: a Anthropic recusa >2000 px em requests com
		// várias imagens e cobra ~7k tokens por uma dessas. Entra no transcript já reduzida.
		if (needsResize(bytes)) {
			const r = await resizeImage(bytes, mimeType, { maxWidth: MAX_SIDE, maxHeight: MAX_SIDE });
			if (r) {
				dbg(`reduzida ${basename(path)}: ${r.originalWidth}x${r.originalHeight} → ${r.width}x${r.height}`);
				return { type: "image", data: r.data, mimeType: r.mimeType };
			}
		}
		return { type: "image", data: bytes.toString("base64"), mimeType };
	} catch {
		return null;
	}
}

export default function (pi: ExtensionAPI) {
	// placeholder number -> caminho resolvido
	const pending = new Map<string, string>();
	let counter = 0;
	let unsubscribe: (() => void) | undefined;
	function reset() {
		unsubscribe?.();
		unsubscribe = undefined;
		pending.clear();
	}

	pi.on("session_shutdown", reset);
	pi.on("session_start", (_event, ctx) => {
		reset();
		if (ctx.mode !== "tui") return;
		unsubscribe = ctx.ui.onTerminalInput((data) => {
			if (!data.includes("\x1b[200~")) return undefined;
			let changed = false;
			const out = data.replace(PASTE_RE, (paste, inner: string) => {
				const replaced = inner.replace(PATH_RE, (match, g1, g2, g3) => {
					const path = resolvePath(g1 ?? g2 ?? g3 ?? match);
					if (!existsSync(path)) return match;
					counter++;
					pending.set(String(counter), path);
					changed = true;
					dbg(`paste -> [Image #${counter}] ${path}`);
					return `[Image #${counter}]`;
				});
				return changed ? `\x1b[200~${replaced}\x1b[201~` : paste;
			});
			return changed ? { data: out } : undefined;
		});
	});

	async function resolve(textIn: string) {
		const images: ImageContent[] = [];

		// replace() é síncrono: primeiro resolve os caminhos, depois carrega (com resize async)
		const paths = new Set<string>();
		textIn.replace(PLACEHOLDER_RE, (match, n: string) => {
			const path = pending.get(n);
			if (path) paths.add(path);
			return match;
		});
		textIn.replace(PATH_RE, (match, g1, g2, g3) => {
			paths.add(resolvePath(g1 ?? g2 ?? g3 ?? match));
			return match;
		});
		const carregadas = new Map<string, ImageContent | null>();
		for (const path of paths) carregadas.set(path, await loadImage(path));

		// 1) placeholders criados no paste
		let text = textIn.replace(PLACEHOLDER_RE, (match, n: string) => {
			const path = pending.get(n);
			const img = path ? carregadas.get(path) : null;
			if (!path) return match;
			pending.delete(n);
			if (!img) return `[image unavailable: ${basename(path)}]`;
			images.push(img);
			return `[image: ${basename(path)}]`;
		});

		// 2) paths crus digitados/enviados sem passar pelo paste
		text = text.replace(PATH_RE, (match, g1, g2, g3) => {
			const path = resolvePath(g1 ?? g2 ?? g3 ?? match);
			const img = carregadas.get(path);
			if (!img) return match;
			images.push(img);
			return `[image: ${basename(path)}]`;
		});

		return { text, images };
	}

	pi.on("input", async (event) => {
		if (event.source !== "interactive") return { action: "continue" };
		const { text, images } = await resolve(event.text);
		if (!images.length && text === event.text) return { action: "continue" };
		return { action: "transform", text, images: [...(event.images ?? []), ...images] };
	});
}
