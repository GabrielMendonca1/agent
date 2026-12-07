const SECRET_PATTERNS: readonly RegExp[] = [
  // GitHub (PAT clássico, OAuth, app, refresh) e fine-grained.
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/u,
  // OpenAI/Anthropic e afins.
  /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}/u,
  // AWS access key id, Slack, Google API key.
  /\b(?:AKIA|ASIA)[0-9A-Z]{12,}/u,
  /\bxox[abpr]-[A-Za-z0-9-]{8,}/u,
  /\bAIza[0-9A-Za-z_-]{20,}/u,
  // Chave privada PEM e JWT.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/u,
  // `Bearer` já sai redigido por `redactBearer`: aqui pega `Basic`, `token …` e afins.
  /\bAuthorization\s*[:=]\s*(?!Bearer\s*\[?redacted\]?(?![\w-]))\S{3,}/iu,
  // Campo nomeado com valor.
  /\b(?:api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|secret|token|senha|password|passwd|pwd)\s*[:=]\s*["']?\S{6,}/iu,
  // `key` sozinho é palavra comum: só conta com valor longo.
  /\bkey\s*[:=]\s*["']?[A-Za-z0-9_\-./+=]{16,}/iu,
  // URL com credencial embutida ou segredo na query.
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu,
  /\bhttps?:\/\/\S*[?&](?:key|token|sig|signature|access_token|api[_-]?key|password)=[^\s&"']{6,}/iu,
];

// Match the peer scanner while both extensions can be installed independently.
const REDACTED_ASSIGNMENT = /\b(?:token|access_token|key|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|sig|signature|password|secret|code|senha|passwd|pwd)\s*[:=]\s*(["']?)(?:REDACTED|\[redacted\]|%5Bredacted%5D)\1(?=[&#\s"'<>`]|$)/giu;

/** `true` quando o texto não pode sair da máquina. */
export function looksSecret(...values: string[]): boolean {
  return values.some((value) => typeof value === "string" && SECRET_PATTERNS.some((pattern) => pattern.test(value.replaceAll(REDACTED_ASSIGNMENT, "masked=-"))));
}

// Credentials this process read itself (mm's api.json bearer): one value per
// source, so a rotated token replaces the old one and the set never grows.
const observed = new Map<string, string>();
export function observeSecret(source: string, value: string): void { if (value) observed.set(source, value); }
export function observedSecretValues(): string[] { return [...observed.values()]; }

/**
 * Percent-decoding that never gives up on the whole string: each run of valid
 * %XX escapes is decoded (invalid UTF-8 becomes U+FFFD) and a stray `%` stays
 * literal, so `100%` next to an encoded secret still exposes the secret.
 */
export function decodePercent(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/giu, run => new TextDecoder("utf-8", { ignoreBOM: true })
    .decode(Uint8Array.from(run.slice(1).split("%"), hex => Number.parseInt(hex, 16))));
}

const SENSITIVE = /^(?:auth(?:orization)?|cookie|set-cookie|credential(?:s)?|token|access[_-]?token|refresh[_-]?token|(?:api|access|private)[_-]?key|client[_-]?secret|password|secret|sig(?:nature)?|x-amz-credential|x-amz-signature)$/iu;
const MASKED = /^(?:REDACTED|\[redacted\])$/iu;
export class SecretDetected extends Error {
  constructor() { super("secret_detected: Megamind cannot carry secrets or uninspectable content."); }
}

export function scanOutbound(value: unknown, configured: readonly string[] = []): void {
  function check(part: unknown, depth: number): void {
    if (depth > 40) throw new SecretDetected();
    if (typeof part === "string") {
      const bad = (s: string) => looksSecret(s) || /\bBearer\s+(?!\[?redacted\]?\b)[^\s"']{4,}/iu.test(s)
        || configured.some(secret => secret.length >= 4 && s.includes(secret));
      if (bad(part)) throw new SecretDetected();
      for (const [, value = ""] of part.matchAll(/\b(?:set-cookie|cookie):[^\S\r\n]*([^\r\n]*)/giu)) {
        const header = value.trim();
        if (header && !MASKED.test(header)) throw new SecretDetected();
      }
      for (const match of part.matchAll(/https?:\/\/[^\s<>"'`]+/giu)) {
        try {
          const url = new URL(match[0]);
          if (url.username || url.password || [...url.searchParams].some(([key, item]) => SENSITIVE.test(key) && item !== "" && !MASKED.test(item))) throw new SecretDetected();
        } catch (error) { if (error instanceof SecretDetected) throw error; }
      }
      if (/%[a-f0-9]{2}/iu.test(part)) {
        const decoded = decodePercent(part);
        if (decoded !== part) check(decoded, depth + 1);
      }
    } else if (Array.isArray(part)) {
      for (const item of part) check(item, depth + 1);
    } else if (part && typeof part === "object") {
      for (const [key, item] of Object.entries(part)) {
        if (SENSITIVE.test(key) && item !== "" && item != null && !(typeof item === "string" && MASKED.test(item))) throw new SecretDetected();
        check(key, depth + 1); check(item, depth + 1);
      }
    }
  }
  check(value, 0);
}

/**
 * Whether `value` carries one of `secrets`, decoded exactly as deep as
 * scanOutbound decodes (nested percent-encoding included). Only the given
 * values: for bodies that must not trip the general patterns.
 */
export function carriesSecret(value: unknown, secrets: readonly string[]): boolean {
  const known = secrets.filter(secret => secret.length >= 4);
  function walk(part: unknown, depth: number): boolean {
    if (depth > 40) return true;
    if (typeof part === "string") {
      if (known.some(secret => part.includes(secret))) return true;
      const decoded = /%[a-f0-9]{2}/iu.test(part) ? decodePercent(part) : part;
      return decoded !== part && walk(decoded, depth + 1);
    }
    if (Array.isArray(part)) return part.some(item => walk(item, depth + 1));
    if (part && typeof part === "object") return Object.entries(part).some(([key, item]) => walk(key, depth + 1) || walk(item, depth + 1));
    return false;
  }
  return known.length > 0 && walk(value, 0);
}

export function scanAttachment(bytes: Uint8Array, configured: readonly string[]): void {
  let decoded: string;
  try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new SecretDetected(); }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(decoded) || /BEGIN PGP MESSAGE|age-encryption\.org\/v1|^Salted__/mu.test(decoded)) throw new SecretDetected();
  scanOutbound(decoded, configured);
}
