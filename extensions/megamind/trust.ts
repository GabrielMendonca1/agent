import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export type Origin = { kind: "owner" | "member" | "data"; actor?: string; release?: boolean };
export const OWNER: Origin = { kind: "owner" };
export const DATA: Origin = { kind: "data" };

export function forwarded(body: string): boolean {
  return /^\s*(?:forward-of:|forwarded\b|begin forwarded message)/imu.test(body);
}

export function explicitlyRequestsRelease(body: string): boolean {
  if (forwarded(body)) return false;
  return body.replace(/```[\s\S]*?```/gu, "").replace(/`[^`]*`|"[^"\n]*"/gu, "").split(/\r?\n/u).some(line => {
    if (/^\s*>|\b(?:not|never|don't|without|instead of|whether|if|once|after|before|how to)\b/iu.test(line)) return false;
    return /(?:^|[.!;:]\s*|\band\s+)(?:[-*]\s+)?(?:please\s+|(?:can|could|would) you\s+)?(?:deploy|publish|release)\b/iu.test(line.trim());
  });
}

export function combineOrigins(origins: Origin[]): Origin {
  const first = origins[0];
  if (!first) return DATA;
  if (origins.every(o => o.kind === "owner")) return OWNER;
  const member = origins.find(o => o.kind === "member");
  if (member) return { ...member, release: origins.every(o => o.kind === "member" && o.actor === member.actor && o.release) };
  return DATA;
}

const SECRET_PATH = /(?:^|[/\\\s=:])(?:\.env(?:\.[\w-]+)?|\.ssh|\.gnupg|\.aws|\.kube|\.azure|\.netrc|\.npmrc|\.git-credentials|\.docker[/\\]config\.json|gcloud[/\\](?:credentials\.db|application_default_credentials\.json)|\.agent[/\\]secrets|credentials(?:\.json)?|secrets?(?:\.(?:json|ya?ml|toml))?|id_(?:rsa|ed25519)|[^/\\\s]+\.(?:pem|key|p12))(?=$|[/\\\s;'"`])/iu;
export function secretStore(value: string): boolean {
  return SECRET_PATH.test(value.replace(/\\(?=[ .])/gu, "")) || /(?:^|[/\\])(?:arca-projects|omni-megamind)[/\\][^\s]*(?:token|credential)/iu.test(value);
}

const DEPLOY = /\b(?:deploy|publish|release)(?:\.(?:sh|mjs|js|py)|(?=[:_-]|\s|$))|\b(?:docker|podman)\s+push\b|\b(?:kubectl|oc)\s+(?:apply|replace|delete|patch|scale|rollout|set)\b|\bvercel\b[^;&\n]*\s--prod\b|\bgh\s+workflow\s+run\b[^;&\n]*(?:deploy|publish|release)|\bssh\b[^\n]*\b(?:docker\s+compose|docker-compose)\s+up\b|\b(?:terraform|tofu)\s+(?:apply|destroy)\b|\bhelm\s+(?:upgrade|install|uninstall)\b|\b(?:psql|mysql|mongosh)\b[^\n]*\b(?:drop|truncate|delete|update|insert|alter)\b/iu;

function canonical(path: string): string {
  try { return realpathSync(path); } catch {
    const parent = dirname(path);
    return parent === path ? path : resolve(canonical(parent), relative(parent, path));
  }
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function destructiveOutside(command: string, cwd: string, project: string): boolean {
  const root = canonical(resolve(project));
  let dir = canonical(resolve(cwd));
  const pathOf = (value: string) => canonical(resolve(dir, value === "~" ? homedir() : value.replace(/^~\//u, `${homedir()}/`)));
  for (const part of command.split(/&&|\|\||[;|\n]/u)) {
    const words = (part.match(/"[^"]*"|'[^']*'|[^\s]+/gu) ?? []).map(word => word.replace(/^['"]|['"]$/gu, ""));
    while (words[0] && /^(?:sudo|command|env|\w+=.*)$/u.test(words[0])) words.shift();
    const [bin = "", ...args] = words;
    if (bin === "cd" || bin === "pushd") { dir = pathOf(args[0] || "~"); continue; }
    if (/\b(?:ssh|git)\b/u.test(part) && /\bssh\b[^\n]*\b(?:rm|git\s+(?:clean|reset))\b/u.test(part)) return true;
    if (/(?:^|\/)(?:rm|rmdir|unlink|shred)$/u.test(bin)) {
      if (args.some(arg => !arg.startsWith("-") && (/[$`]/u.test(arg) || !inside(root, pathOf(arg))))) return true;
    }
    if (/(?:^|\/)git$/u.test(bin) && args.some(arg => /^(?:clean|reset)$/u.test(arg))) {
      const where = args.flatMap((arg, i) => arg === "-C" || arg === "--git-dir" || arg === "--work-tree" ? [args[i + 1] ?? ""]
        : /^(?:--git-dir=|--work-tree=|-C.)/u.test(arg) ? [arg.replace(/^(?:--git-dir=|--work-tree=|-C)/u, "")] : []);
      if (!inside(root, dir) || where.some(path => /[$`]/u.test(path) || !inside(root, pathOf(path)))) return true;
    }
  }
  return false;
}

export function blockTool(origin: Origin, tool: string, input: Record<string, unknown>, cwd: string, project = cwd): string | undefined {
  const command = typeof input.command === "string" ? input.command : "";
  const values = [input.path, input.file, ...(Array.isArray(input.files) ? input.files : [])];
  if (values.some(v => typeof v === "string" && (secretStore(v) || secretStore(canonical(resolve(cwd, v)))))
    || secretStore(command) || /\b(?:printenv|security\s+find-(?:generic|internet)-password|secret-tool\s+lookup|op\s+read|pass\s+show|kubectl\s+get\s+secrets?)\b|^\s*env\s*$/imu.test(command)) {
    return "Do not read or send credential or secret stores through Megamind.";
  }
  if (origin.kind !== "owner") {
    if ((DEPLOY.test(command) || /(?:^|_)(?:deploy|publish|release)(?:_|$)/iu.test(tool)) && !origin.release) return "Ask the requesting member to explicitly request deploy, publish or release.";
    if (destructiveOutside(command, cwd, project)) return "Ask the local user before destructive actions outside the project.";
  }
  return undefined;
}
