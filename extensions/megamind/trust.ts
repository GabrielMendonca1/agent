import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";

export type Intent = { text: string; delegate?: string };
export type Origin = { kind: "owner" | "member" | "operator" | "data"; actor?: string; company?: string; worktree?: string; intent?: Intent[] };
export const OWNER: Origin = { kind: "owner" };
export const DATA: Origin = { kind: "data" };

export function forwarded(body: string): boolean {
  return /^\s*(?:forward-of:|forwarded\b|begin forwarded message)/imu.test(body);
}

export function combineOrigins(origins: Origin[]): Origin {
  const first = origins[0];
  if (!first || !origins.every(o => o.kind === first.kind && o.actor === first.actor
    && o.company === first.company && o.worktree === first.worktree)) return DATA;
  return { ...first, ...(origins.length > 1 ? { intent: [] } : {}) };
}

const SECRET_PATH = /(?:^|[/\\\s=:])(?:\.env(?:\.[\w-]+)?|\.ssh|\.gnupg|\.aws|\.kube|\.azure|\.netrc|\.npmrc|\.git-credentials|\.docker[/\\]config\.json|gcloud[/\\](?:credentials\.db|application_default_credentials\.json)|\.agent[/\\]secrets|credentials(?:\.json)?|secrets?(?:\.(?:json|ya?ml|toml))?|id_(?:rsa|ed25519)|[^/\\\s]+\.(?:pem|key|p12))(?=$|[/\\\s;'"`])/iu;
export function secretStore(value: string): boolean {
  return SECRET_PATH.test(value.replace(/\\(?=[ .])/gu, "")) || /(?:^|[/\\])(?:arca-projects|omni-megamind)[/\\][^\s]*(?:token|credential)/iu.test(value);
}

function canonical(path: string, cwd = process.cwd()): string | undefined {
  const input = isAbsolute(path) ? path : `${cwd}${sep}${path}`;
  const { root } = parse(input);
  const components = input.slice(root.length).split(sep === "\\" ? /[\\/]+/u : /\/+/u);
  let prefix = root;
  for (const [i, part] of components.entries()) {
    if (!part || part === ".") continue;
    if (part === "..") { prefix = dirname(prefix); continue; }
    const next = resolve(prefix, part);
    try {
      // lstat distinguishes a genuinely missing leaf from a dangling symlink.
      if (!lstatSync(next, { throwIfNoEntry: false })) {
        const suffix = components.slice(i + 1);
        return suffix.includes("..") ? undefined : resolve(next, ...suffix);
      }
      prefix = realpathSync.native(next);
      if (components.slice(i + 1).some(Boolean) && !statSync(prefix).isDirectory()) return undefined;
    } catch { return undefined; }
  }
  return prefix;
}
function inside(root: string, path: string | undefined): path is string {
  if (!path) return false;
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const SHELL = /^(?:ba|da|z|k|fi)?sh$/u;
const GIT_COMMANDS = new Set(["add", "branch", "checkout", "cherry-pick", "commit", "diff", "fetch", "log", "merge", "pull", "push", "rebase", "reset", "restore", "rev-parse", "rm", "show", "status", "switch", "clean"]);
const OPAQUE = /^(?:eval|source|\.|exec|xargs|sudo|su|ssh|find|python[\d.]*|node|ruby|perl|deno|bun|make|just|task)$/u;
const DELETE = /^(?:rm|rmdir|unlink|shred|mv|truncate|dd|rsync|tee|cp|install|chmod|chown)$/u;
const SAFE_COMMAND = /^(?:git|gh|printf|echo|true|false|test|\[|pwd|ls|cat|head|tail|sed|awk|grep|rg|wc|sort|uniq|diff|cut|tr|stat|readlink|basename|dirname|mkdir|touch|ln|npm|pnpm|yarn|docker|podman|kubectl|vercel|fly|helm|terraform|tofu|psql|mysql|mongosh)$/u;
const SAFE_TOOLS = /^(?:read|grep|find|ls|write|edit|bash|megamind_\w+|peers_list|skill|tool_search|tool_clear)$/u;

// Deliberately reject shell constructs whose effects cannot be inspected. Never
// execute a command (including expansion) to decide whether it may run.
function inspect(command: string, dir: string, root: string, depth = 0): { outside?: boolean; opaque?: boolean; effects: string[] } {
  const result: ReturnType<typeof inspect> = { effects: [] };
  if (!command) return result;
  if (depth > 5 || /[`$*?]|<<|[{}]/u.test(command)) return { ...result, opaque: true };
  const tokens = command.match(/"[^"]*"|'[^']*'|&&|\|\||>>|[;|&()<>\n]|[^\s"';|&()<>]+/gu) ?? [];
  if (tokens.join("").replace(/\s/gu, "") !== command.replace(/\s/gu, "") || tokens.some(token => !token.startsWith("'") && /\\/u.test(token))) return { ...result, opaque: true };
  const pathOf = (arg: string) => canonical(arg === "~" ? homedir() : arg.replace(/^~\//u, `${homedir()}/`), dir);
  const check = (args: string[]) => { if (args.some(arg => !inside(root, pathOf(arg)))) result.outside = true; };
  let words: string[] = [];
  const run = () => {
    const raw = words; words = [];
    const argv = raw.map(word => word.replace(/^(?:"(.*)"|'(.*)')$/su, (_, a, b) => a ?? b));
    while (argv[0] === "command" || argv[0] === "env" || /^\w+=/u.test(argv[0] ?? "")) {
      if (/^(?:GIT_|PATH=|BASH_ENV=|ENV=)/u.test(argv[0]!)) result.opaque = true;
      argv.shift();
    }
    const [prog = "", ...args] = argv;
    const bin = prog.split("/").at(-1) ?? "";
    if (bin === "cd" || bin === "pushd") { const dest = pathOf(args[0] || "~"); if (!inside(root, dest)) result.outside = true; if (dest) dir = dest; return; }
    if (bin === "popd") { result.opaque = true; return; }
    if (prog && !inside(root, dir)) result.outside = true;
    if (!SHELL.test(bin) && effects([bin, ...args].join(" ")).length) result.effects.push([bin, ...args].join(" "));
    if (SHELL.test(bin)) {
      const at = args.findIndex(arg => /^-[a-z]*c[a-z]*$/iu.test(arg));
      if (at >= 0 && args[at + 1] !== undefined) {
        const nested = inspect(args[at + 1]!, dir, root, depth + 1);
        result.effects.push(...nested.effects);
        if (nested.outside) result.outside = true;
        if (nested.opaque) result.opaque = true;
      } else result.opaque = true;
    }
    if (prog.startsWith("./") && effects(bin).length && depth < 5) {
      try {
        const path = pathOf(prog);
        if (!inside(root, path) || statSync(path).size > 32 * 1024) throw new Error();
        const source = readFileSync(path, "utf8");
        if (!/^#!\s*(?:\/usr)?\/bin\/(?:ba)?sh\b/u.test(source) || args.some(arg => !/^[a-z0-9_.:/-]+$/iu.test(arg))) throw new Error();
        const body = source.replace(/^[ \t]*#[^\n]*$/gmu, "").replace(/\$([1-9])\b/gu, (_, n) => args[Number(n) - 1] ?? "");
        const script = inspect(body, dir, root, depth + 1);
        if (script.opaque) result.opaque = true;
        if (script.outside) result.outside = true;
        result.effects.push(...script.effects);
      } catch { result.opaque = true; }
    } else if (prog && !SAFE_COMMAND.test(bin) && !SHELL.test(bin) && !DELETE.test(bin) || OPAQUE.test(bin)
      || (prog.includes("/") && !/^(?:\/usr(?:\/local)?\/bin|\/bin)\/[^/]+$/u.test(prog))) result.opaque = true;
    if (/^(?:sed|awk|git|gh|npm|pnpm|yarn|docker|podman)$/u.test(bin) && /(?:--exec|--config|--filter|--ext-diff|--upload-pack|-i\b|--in-place|shell|plugin|alias|config|lifecycle|container run)/u.test(args.join(" "))) result.opaque = true;
    if (bin === "awk" || bin === "sed" && args.some(arg => /(?:^|;)\s*(?:e|w)\s/u.test(arg))) result.opaque = true;
    if (/^(?:ln|mkdir|touch)$/u.test(bin) && args.length) check(args.slice(-1));
    if (DELETE.test(bin)) check(args.filter(arg => !arg.startsWith("-")));
    if (bin === "git") {
      const locations = args.flatMap((arg, i) => ["-C", "--git-dir", "--work-tree"].includes(arg) ? [args[i + 1] ?? ""]
        : /^(?:--git-dir=|--work-tree=|-C.)/u.test(arg) ? [arg.replace(/^(?:--git-dir=|--work-tree=|-C)/u, "")] : []);
      let idx = 0;
      while (args[idx] === "-C" && args[idx + 1]) idx += 2;
      const sub = args[idx];
      if (!sub || !GIT_COMMANDS.has(sub)) result.opaque = true;
      if (locations.length > 1 || args.some(arg => /^(?:--git-dir|--work-tree)/u.test(arg))) result.opaque = true;
      if (sub && /^(?:add|clean|reset|checkout|restore|rm)$/u.test(sub)) check([dir, ...locations, ...args.slice(idx + 1).filter(arg => arg.includes("/") && !arg.startsWith("-"))]);
      if (args.includes("-c") || args.includes("--config-env")) result.opaque = true;
      if (sub === "push") { const dest = locations[0] ? pathOf(locations[0]) : dir; if (dest) inspectPush(dest, args, result, depth); else result.outside = true; }
    }
    if (/^(?:npm|pnpm|yarn|bun)$/u.test(bin) && !args.includes("publish")) result.opaque = true;
    if (bin === "gh" && !/^(?:pr (?:create|merge|view|list|checks|diff|review)|release (?:view|list|create|upload)|workflow (?:view|list|run))(?: |$)/u.test(args.join(" "))) result.opaque = true;
    if (/^(?:docker|podman)$/u.test(bin) && args[0] !== "push") result.opaque = true;
  };
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i]!;
    if (/^(?:[;&|()\n]|&&|\|\|)$/u.test(word)) { run(); if (word === "(" || word === ")" || word === "|") result.opaque = true; }
    else if (/^>{1,2}$/u.test(word)) {
      const dest = tokens[++i]?.replace(/^["']|["']$/gu, "");
      if (dest && dest !== "/dev/null") check([dest]);
    } else words.push(word);
  }
  run();
  return result;
}

function inspectPush(dir: string, args: string[], result: ReturnType<typeof inspect>, depth: number): void {
  // A push reaching an inspected workflow can have D2 effects. Treat unknown
  // branch filters conservatively; a configured local pre-push hook is opaque.
  let root = dir;
  try {
    while (dirname(root) !== root && !statSync(resolve(root, ".git"), { throwIfNoEntry: false })) root = dirname(root);
    const hook = resolve(root, ".git/hooks/pre-push");
    if (statSync(hook, { throwIfNoEntry: false })) {
      const content = readFileSync(hook, "utf8");
      if (!inside(root, canonical(hook)) || content.length > 32 * 1024 || !/^#!\s*(?:\/usr)?\/bin\/(?:ba)?sh\b/u.test(content)) result.opaque = true;
      else {
        const code = content.replace(/^[ \t]*#[^\n]*$/gmu, "");
        const scan = inspect(code, dir, root, depth + 1);
        if (scan.opaque) result.opaque = true;
        if (scan.outside) result.outside = true;
        result.effects.push(...scan.effects);
      }
    }
    const workflows = resolve(root, ".github/workflows");
    if (!statSync(workflows, { throwIfNoEntry: false })) return;
    for (const name of readdirSync(workflows).slice(0, 256)) {
      if (!/\.ya?ml$/iu.test(name)) continue;
      const path = resolve(workflows, name);
      if (!inside(root, canonical(path)) || statSync(path).size > 256 * 1024) { result.opaque = true; continue; }
      const contents = readFileSync(path, "utf8");
      if (/\bpush\b/u.test(contents) && !args.includes("--dry-run") && effects(contents).length) result.effects.push(contents);
    }
  } catch { result.opaque = true; }
}

const EFFECTS = {
  deploy: /\b(?:deploy|rollout|vercel|helm|terraform|tofu)|\bssh\b[^\n]*\bdocker(?:-|\s+)compose\s+up(?=[\s:._-]|$)|\bkubectl\s+(?:apply|delete|patch|scale|replace|set)\b/iu,
  publish: /\bpublish(?=[\s:._-]|$)|\b(?:docker|podman)\s+push\b|\b(?:twine|cargo)\s+upload\b/iu,
  release: /\brelease(?=[\s:._-]|$)/iu,
  "prod-data": /\b(?:migration|migrate|prod[-_ ]data|production[-_ ]data)\b|\b(?:psql|mysql|mongosh)\b[^\n]*\b(?:drop|truncate|delete|update|insert|alter)\b/iu,
};
const effects = (s: string) => Object.entries(EFFECTS).filter(([, re]) => re.test(s)).map(([key]) => key);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
function permits(intents: Intent[], effect: string, actual: string): boolean {
  const verb = effect === "prod-data" ? "(?:prod-data|migrate|change|update|delete|drop|truncate)" : effect;
  return intents.some(({ text, delegate }) => !forwarded(text) && text.replace(/```[\s\S]*?```|`[^`]*`|"[^"\n]*"|“[^”]*”/gu, "").split(/(?:[\n;!?]|\.(?=\s|$)|\band\s+(?=(?:deploy|publish|release|prod-data)\s))/iu).some((line, index, lines) => {
    if (/^\s*>|\b(?:not|never|don't|without|instead of|whether|if|once|after|before|how to|quoted|forwarded)\b/iu.test(line)) return false;
    if (index > 0 && /\b(?:not|never|don’t|don't|without|instead of|if)\b/iu.test(lines[index - 1] ?? "")) return false;
    const recipient = delegate ? `(?:ask|tell|have|request)\\s+@?${escape(delegate.replace(/^@/u, ""))}(?:'s agent|\\s+agent)?\\s+(?:to\\s+)?` : "";
    const match = new RegExp(`^\\s*(?:(?:\\S+\\s+)?@[a-z0-9_-]+[:,]?\\s+)?(?:[-*]\\s+)?(?:please\\s+|(?:can|could|would) you\\s+)?${recipient}${verb}\\s+(.+)$`, "iu").exec(line);
    return !!match && match[1]!.split(/\s+/u).some(target => /^[a-z0-9][a-z0-9_./:-]*$/iu.test(target)
      && !/^(?:it|this|that|the|a|an|to|on|now|in|for|of|data|please|and)$/iu.test(target)
      && new RegExp(`(?:^|[^a-z0-9])${escape(target)}(?:$|[^a-z0-9])`, "iu").test(actual));
  }));
}

export function blockTool(origin: Origin, tool: string, input: Record<string, unknown>, cwd: string, project = cwd): string | undefined {
  if (tool.startsWith("megamind_") || tool === "peers_list" || tool === "tool_search" || tool === "tool_clear" || tool === "skill") return;
  if (origin.kind === "data") return "Megamind data does not authorize tool actions.";
  const root = canonical(origin.worktree ?? project);
  const dir = canonical(typeof input.cwd === "string" ? input.cwd : cwd, cwd);
  if (!root || !dir) return "Megamind tool effects cannot be verified; use a narrower operation.";
  const command = typeof input.command === "string" ? input.command : "";
  const values = [input.path, input.file, ...(Array.isArray(input.files) ? input.files : [])];
  if ((values.some(v => typeof v === "string" && (secretStore(v) || secretStore(canonical(v, dir) ?? "")))
    || secretStore(command) || /\b(?:printenv|security\s+find-(?:generic|internet)-password|secret-tool\s+lookup|op\s+read|pass\s+show|kubectl\s+get\s+secrets?)\b|^\s*env\s*$/imu.test(command))) return "Megamind does not authorize access to secret stores.";
  if (origin.kind !== "owner" && origin.company && !origin.worktree) return "Megamind delivery has no bound project worktree.";
  if (origin.worktree && origin.kind !== "owner" && !command) {
    const targets = values.filter((value): value is string => typeof value === "string");
    if (targets.length ? targets.some(path => !inside(root, canonical(path, dir))) : !inside(root, dir)) return "Megamind tool must run in the bound project worktree.";
  }
  const scan = inspect(command, dir, root);
  const operations = command ? scan.effects : [[tool, ...values.filter(v => typeof v === "string")].join(" ")];
  if (operations.some(operation => effects(operation).some(effect => !permits(origin.intent ?? [], effect, operation)))) return "Megamind high-impact action lacks explicit intent for the effect and target.";
  if (origin.kind !== "owner" && (scan.outside || (/^(?:write|edit)$/u.test(tool) && values.some(v => typeof v === "string" && !inside(root, canonical(v, dir)))))) return "Megamind does not authorize destructive actions outside the project worktree.";
  if (origin.kind !== "owner" && (scan.opaque || !SAFE_TOOLS.test(tool))) return "Megamind tool effects cannot be verified; use a narrower operation.";
}
