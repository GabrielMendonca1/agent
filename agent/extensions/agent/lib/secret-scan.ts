/**
 * Heurística de segredo compartilhada por tudo que sai desta sessão: Megamind
 * pelo hub (outra máquina) e pelo mm local (mesma máquina). Prefixos conhecidos de credencial,
 * campos nomeados, JWT e URL com credencial.
 */
const NAMES = "(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|secret|token|senha|password|passwd|pwd)";
// A quoted value, up to its closing quote: "x", 'x' or, inside another string, \"x\".
const QUOTED = String.raw`(?:\\+"(?:(?!\\*")[^\r\n])+|"(?:\\.|[^"\\\r\n])+|'(?:\\.|[^'\\\r\n])+)`;

export const SECRET_PATTERNS: readonly RegExp[] = [
  // GitHub (PAT clássico, OAuth, app, refresh) e fine-grained.
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/u,
  // OpenAI/Anthropic e afins.
  /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}/u,
  // AWS access key id, Slack, Google API key.
  /\b(?:AKIA|ASIA)[0-9A-Z]{12,}/u,
  /\bxox[abpr]-[A-Za-z0-9-]{8,}/u,
  /\bAIza[0-9A-Za-z_-]{20,}/u,
  // Stripe, GitLab, npm, webhooks.
  /\b(?:[rs]k_(?:live|test)_[A-Za-z0-9]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|whsec_[A-Za-z0-9+/=]{16,})/u,
  // JWT. Private keys span lines: redactKeys.
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/u,
  // Authorization header, also as JSON: the scheme and its value.
  /\bAuthorization\\*["']?\s*[:=]\s*\\*["']?(?!Bearer\s*\[?redacted\]?(?![\w-]))(?:Digest\s[^\r\n]+|(?:(?:Bearer|Basic|Token|Negotiate)\s+)?\S{3,})/iu,
  // Cookie header, also as JSON: the whole line is a credential.
  /\b(?:set-cookie|cookie)\\*["']?\s*:[^\S\r\n]*\\*["']?[^\s;="']+=[^\r\n]+/iu,
  // `Bearer` on its own needs a value that looks like a token: "the bearer of bad news" is prose. "+" is a space in a form.
  /\bBearer(?:\s+|\++)(?=[\w.~+/=-]*\d|[\w.~+/=-]{20})[\w.~+/=-]{6,}/iu,
  // A named field and its value. The name may follow a prefix ("STRIPE_API_KEY") and be quoted, as in JSON.
  new RegExp(`(?<![A-Za-z0-9])${NAMES}\\s*[:=]\\s*(?:${QUOTED}|["']?\\S{6,})`, "iu"),
  new RegExp(`(?<![A-Za-z0-9])${NAMES}\\\\*["']\\s*[:=]\\s*${QUOTED}`, "iu"),
  // The same in camelCase: "dbPassword", "stripeSecretKey".
  new RegExp(`(?<=[a-z0-9])(?:Password|Passwd|Secret|Token|(?:Api|Access|Private|Secret)Key)(?:\\\\*["']\\s*[:=]\\s*${QUOTED}|\\s*[:=]\\s*(?:${QUOTED}|\\S{6,}))`, "u"),
  // An environment variable that holds a key. Some keys are not secrets.
  new RegExp(`(?<![A-Za-z0-9_])(?!(?:[A-Z0-9]+_)*(?:PUBLIC|PRIMARY|FOREIGN|SORT|CACHE|PARTITION)_KEY)(?:[A-Z0-9]+_)+(?:KEY|PASS)\\\\*["']?\\s*[:=]\\s*(?:${QUOTED}|["']?\\S{6,})`, "u"),
  // A password may be short: it counts when quoted or with a digit.
  /(?:password|passwd|pwd|senha)\\*["']?\s*(?::=|={1,3}|:)\s*(?:\\*(["'])[^\s"'\\]{4,}\\*\1|(?=[^\s"',;&]*\d)[^\s"',;&]{4,})/iu,
  // `key` sozinho é palavra comum: só conta com valor longo.
  /(?<![A-Za-z0-9_])key\\*["']?\s*[:=]\s*\\*["']?[A-Za-z0-9_\-./+=]{16,}/iu,
  // URL com credencial embutida ou segredo na query.
  /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/@:]*:[^\s/]+@/iu,
  /\bhttps?:\/\/\S{0,4000}[?&](?:key|token|sig|signature|access_token|api[_-]?key|password)=[^\s&"']{6,}/iu,
];

const KEY_LABEL = "[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?";
// Without its END, everything after BEGIN counts as the key.
const KEY = new RegExp(`-{4,5} ?BEGIN ${KEY_LABEL} ?-{4,5}[^]*?(?:-{4,5} ?END ${KEY_LABEL} ?-{4,5}|$)`, "gu");
const KEY_END = new RegExp(`-{4,5} ?END ${KEY_LABEL} ?-{4,5}`, "u");
const PUBLIC_EDGE = /-----(BEGIN|END) (?:[A-Z0-9 ]*PUBLIC KEY|CERTIFICATE)/u;
const LINE_BREAK = /(\r?\n|\\r\\n|\\n)/u; // also written as \n, as in JSON

/** The base64 a line holds, without quotes, a quote mark or indentation; undefined for other text. */
const base64 = (line: string | undefined) => /^[\s>|"'`]*([A-Za-z0-9+/=]+)[\s"'`,\\]*$/u.exec(line ?? "")?.[1];
const fullLine = (line: string | undefined) => {
  const body = base64(line);
  return body && body.length >= 60 && /[a-z]/u.test(body) && /[A-Z]/u.test(body) && /\d/u.test(body) ? body.length : 0;
};

/** Private keys, whole or missing either end. Works by line: a pattern over the text would be quadratic. */
function redactKeys(value: string): string {
  const text = value.replace(KEY, "[redacted]");
  const parts = text.split(LINE_BREAK); // lines at even positions, their breaks between them
  const drop = new Set<number>();
  // Neighbours that are pieces of the same key: long base64, then at most one short piece that is not a word.
  const spread = (from: number, step: number) => {
    for (let i = from + step; i >= 0 && i < parts.length; i += step) {
      const body = base64(parts[i]);
      if (!body) { // the first or last piece may share its line with other text, as in JSON
        const line = parts[i], cut = step < 0 ? Math.max(0, line.length - 200) : Math.min(200, line.length);
        parts[i] = step < 0 ? line.slice(0, cut) + line.slice(cut).replace(/(?<![A-Za-z0-9+/=])[A-Za-z0-9+/=]{16,}[\s"'`,\\]*$/u, "[redacted]")
          : line.slice(0, cut).replace(/^[\s>|"'`]*[A-Za-z0-9+/=]{16,}/u, "[redacted]") + line.slice(cut);
        return;
      }
      if (body.length < 16 && /^[A-Z]?[a-z]*$/u.test(body)) return;
      drop.add(i);
      if (body.length < 16 && i !== from - 2) return;
    }
  };
  let open = false; // inside a certificate or public key
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const end = KEY_END.exec(line);
    if (end) {
      // What precedes END on its line: the last piece, or a body whose lines became spaces.
      const words = line.slice(0, end.index).split(/(\s+)/u);
      let keep = words.length;
      for (let w = words.length - 1; w >= 0; w -= 2) {
        if (words[w] && !(/^[\w+/="'>|]+$/u.test(words[w]) && (words[w].length >= 16 || w >= words.length - 3 && /[^a-z:]/u.test(words[w])))) break;
        keep = w;
      }
      parts[i] = words.slice(0, keep).join("") + "[redacted]" + line.slice(end.index + end[0].length);
      if (!words.slice(0, keep).join("").trim()) spread(i, -2);
      continue;
    }
    const edge = PUBLIC_EDGE.exec(line);
    if (edge) { open = edge[1] === "BEGIN"; continue; }
    // No BEGIN and no END: two full lines of one length are the middle of a key.
    const size = open ? 0 : fullLine(line);
    if (size && !drop.has(i) && fullLine(parts[i + 2]) === size) {
      drop.add(i);
      spread(i, -2);
      spread(i, 2);
    }
  }
  if (!drop.size) return parts.join("");
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    if (!drop.has(i)) out += parts[i];
    else if (!drop.has(i - 2)) out += "[redacted]";
    if (drop.has(i) && drop.has(i + 2)) i++; // the break between two dropped lines
  }
  return out;
}

const all = (p: RegExp) => new RegExp(p.source, p.flags.replace("g", "") + "g");

/** The text with %XX decoded once, and where each of its characters starts in the source. */
function decoded(plain: string, at: number[]): { plain: string; at: number[] } {
  let out = "";
  const from: number[] = [];
  for (let i = 0; i < plain.length; i++) {
    const hex = plain[i] === "%" && /^[0-9A-Fa-f]{2}$/u.test(plain.slice(i + 1, i + 3));
    // One character per byte: a credential is ASCII, and other text only has to keep its place.
    out += hex ? String.fromCharCode(Number.parseInt(plain.slice(i + 1, i + 3), 16)) : plain[i];
    from.push(at[i]);
    if (hex) i += 2;
  }
  from.push(at[plain.length]);
  return { plain: out, at: from };
}

/** Credentials written for an address ("Authorization%3A%20Bearer%20…"): found once decoded, removed where they stand. */
function redactEncoded(value: string): string {
  if (!/%[0-9A-Fa-f]{2}/u.test(value)) return value;
  // A key's lines are one run here: its line breaks are encoded too.
  const text = value.replace(/[^\s"'<>]+/gu, (run) => {
    if (!/%0[AaDd]/u.test(run)) return run;
    const { plain } = decoded(run, Array.from({ length: run.length + 1 }, (_, i) => i));
    return [plain, plain.replaceAll("+", " ")].some((form) => redactKeys(form) !== form) ? "[redacted]" : run;
  });
  const cuts: [number, number][] = [];
  let level = { plain: text, at: Array.from({ length: text.length + 1 }, (_, i) => i) };
  for (let depth = 0; depth < 2 && /%[0-9A-Fa-f]{2}/u.test(level.plain); depth++) {
    level = decoded(level.plain, level.at);
    // "+" is a space in a form and itself in base64: look at both.
    for (const form of [level.plain, level.plain.replaceAll("+", " ")])
      for (const pattern of SECRET_PATTERNS)
        for (const match of form.matchAll(all(pattern))) cuts.push([level.at[match.index], level.at[match.index + match[0].length]]);
  }
  let out = "", from = 0;
  for (const [start, end] of cuts.sort((a, b) => a[0] - b[0])) {
    if (start >= from) out += text.slice(from, start) + "[redacted]";
    from = Math.max(from, end);
  }
  return out + text.slice(from);
}

/** `true` quando o texto não pode sair desta sessão. */
export function looksSecret(...values: string[]): boolean {
  return values.some((value) => typeof value === "string"
    && (redactKeys(value) !== value || redactEncoded(value) !== value || SECRET_PATTERNS.some((pattern) => pattern.test(value))));
}

/** Redige `Bearer <token>` em qualquer texto. */
export function redactBearer(value: string): string {
  return value.replace(/Bearer\s+\S+/giu, "Bearer [redacted]");
}

/** The text with every credential replaced: what may leave this session. Redact before cutting: half a credential is not recognized. */
export function redactSecrets(value: string): string {
  return redactEncoded(SECRET_PATTERNS.reduce((text, p) => text.replace(all(p), "[redacted]"), redactKeys(value)));
}
