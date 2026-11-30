import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve, posix, win32 } from "node:path";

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

type PathRuntime = { platform: NodeJS.Platform; exists(path: string): boolean; directory(path: string): boolean; realpath(path: string): string };
const nativePaths: PathRuntime = { platform: process.platform, exists: path => !!lstatSync(path, { throwIfNoEntry: false }),
  directory: path => !!statSync(path, { throwIfNoEntry: false })?.isDirectory(), realpath: realpathSync.native };
function canonical(path: string, cwd: string, fs: PathRuntime): string | undefined {
  const { dirname, isAbsolute, parse, resolve, sep } = fs.platform === "win32" ? win32 : posix;
  if (fs.platform === "win32") {
    path = path.replace(/^\/([a-z])(?:\/|$)/iu, "$1:/").replaceAll("/", "\\");
    // Do not guess per-drive current directories or Win32 device namespaces.
    if (/^[a-z]:(?!\\)|^\\\\[?.]\\/iu.test(path)) return undefined;
    if (/^\\(?!\\)/u.test(path)) path = `${parse(cwd).root}${path.slice(1)}`;
  }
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
      if (!fs.exists(next)) {
        const suffix = components.slice(i + 1);
        return suffix.includes("..") ? undefined : resolve(next, ...suffix);
      }
      prefix = fs.realpath(next);
      if (components.slice(i + 1).some(Boolean) && !fs.directory(prefix)) return undefined;
    } catch { return undefined; }
  }
  return prefix;
}
function inside(root: string, path: string | undefined, fs: PathRuntime): path is string {
  const { relative, sep, isAbsolute } = fs.platform === "win32" ? win32 : posix;
  if (!path) return false;
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const SHELL = /^(?:ba|da|z|k|fi)?sh$/u;
const DELETE = /^(?:rm|rmdir|unlink|shred|mv|truncate|dd|rsync|tee|cp|install|chmod|chown)$/u;
type Operation = { effect: string; targets?: string[] };
type Inspection = { outside?: boolean; effects: Operation[] };
// Keep substitutions together where possible, but do not expand anything.
const TOKEN = /"[^"\n]*"|'[^']*'|\$\([^)]*\)|`[^`]*`|&&|\|\||>>|[;|&()<>\n]|[^\s"';|&()<>`]+/gu;
const expands = (word: string) => !word.startsWith("'") && (word.startsWith('"') ? /[`$\\]/u : /[`$*?\\{}\[\]]/u).test(word);
function inspect(command: string, dir: string, root: string, depth = 0, scriptDepth = 0, fs = nativePaths, shell = "default", env = process.env): Inspection {
  const result: Inspection = { effects: [] };
  if (!command) return result;
  if (depth > 8) return { effects: effects(command).map(effect => ({ effect })), outside: /\b(?:rm|unlink|truncate)\b/u.test(command) };
  const tokens = command.match(TOKEN) ?? [];
  const incomplete = tokens.join("").replace(/\s/gu, "") !== command.replace(/\s/gu, "");
  const windows = fs.platform === "win32";
  const expand = (word: string) => windows ? /%[^%]+%|[!^]/u.test(word) || expands(word.replaceAll("\\", "")) : expands(word);
  const pathOf = (arg: string) => canonical(arg === "~" ? homedir() : arg.replace(/^~\//u, `${homedir()}/`), dir, fs);
  const check = (args: string[]) => { if (args.some(arg => !inside(root, pathOf(arg), fs))) result.outside = true; };
  let words: string[] = [];
  const run = (separator?: string) => {
    const raw = words; words = [];
    const argv = raw.map(word => word.replace(/^(?:"(.*)"|'(.*)')$/su, (_, a, b) => a ?? b));
    let prefix = 0;
    const commandEnv = { ...env };
    while (argv[0] === "command" || argv[0] === "env" || /^\w+=/u.test(argv[0] ?? "")) {
      const word = argv.shift()!;
      const assignment = /^(DOCKER_HOST|DOCKER_CONTEXT)=(.*)$/su.exec(word);
      if (assignment) commandEnv[assignment[1]!] = assignment[2]!.replace(/^(?:"(.*)"|'(.*)')$/su, (_, a, b) => a ?? b);
      prefix++;
    }
    const [prog = "", ...args] = argv;
    const name = prog.split(windows ? /[\\/]/u : /\//u).at(-1) ?? "";
    const bin = windows ? name.toLowerCase().replace(/\.exe$/u, "") : name;
    const opaque = incomplete || raw.some(expand);
    if (bin === "cd" || bin === "pushd") {
      const dest = !opaque && pathOf((windows && args[0]?.toLowerCase() === "/d" ? args[1] : args[0]) || "~");
      let exists = false;
      try { exists = !!dest && fs.directory(dest); } catch { /* preserve cwd */ }
      // A failed cd must not change the cwd of a later `;` command.
      if (dest && exists && separator !== "|") dir = dest;
      if (opaque && /\b(?:rm|rmdir|remove-item|del|erase|rd|unlink|shred|mv|truncate|dd|rsync|tee|cp|install|chmod|chown|reset|clean)\b/iu.test(command)) result.outside = true;
      return;
    }
    const script = (name: string, parameters: string[], explicitShell: boolean) => {
      if (scriptDepth || (!explicitShell && !/[\\/]/u.test(name))) return;
      try {
        const path = pathOf(name);
        if (!inside(root, path, fs)) return;
        const info = statSync(path);
        if (!info.isFile() || info.size > 32 * 1024) return;
        const source = readFileSync(path, "utf8");
        if (!explicitShell && !/^#![^\n]*\b(?:ba|da|z|k)?sh\b/u.test(source)) return;
        const body = source.replace(/^[ \t]*#[^\n]*$/gmu, "").replace(/\$\{([1-9])\}|\$([1-9])\b/gu, (_, a, b) => {
          const value = parameters[Number(a ?? b) - 1];
          return value && /^[a-z0-9_.:/-]+$/iu.test(value) ? value : "$UNVERIFIED_TARGET";
        });
        const scan = inspect(body, dir, root, depth + 1, scriptDepth + 1, fs, shell, commandEnv);
        result.effects.push(...scan.effects.map(op => opaque ? { effect: op.effect } : op));
        if (scan.outside) result.outside = true;
      } catch { /* A script's name alone conveys no effect. */ }
    };
    if (windows && /^(?:cmd|powershell|pwsh)$/u.test(bin)) {
      const at = args.findIndex(arg => (bin === "cmd" ? /^\/[ck]$/iu : /^-(?:command|c)$/iu).test(arg));
      if (at >= 0 && args[at + 1]) {
        const payload = at + 2 === args.length ? args[at + 1]! : raw.slice(prefix + at + 2).join(" ");
        const nested = inspect(payload, dir, root, depth + 1, scriptDepth, fs, bin === "cmd" ? "cmd" : "powershell", commandEnv);
        if (nested.outside) result.outside = true;
        result.effects.push(...nested.effects);
      }
      return;
    }
    if (SHELL.test(bin)) {
      const at = args.findIndex(arg => /^-[a-z]*c[a-z]*$/iu.test(arg));
      if (at >= 0 && args[at + 1] !== undefined) {
        const nested = inspect(args[at + 1]!, dir, root, depth + 1, scriptDepth, fs, "bash", commandEnv);
        result.effects.push(...nested.effects.map(op => opaque ? { effect: op.effect } : op));
        if (nested.outside) result.outside = true;
      }
      else if (args[0] && !args[0].startsWith("-")) script(args[0], args.slice(1), true);
      return;
    }
    if (bin !== "git") {
      if ((prog.includes("/") || windows && prog.includes("\\")) && inside(root, pathOf(prog), fs)) script(prog, args, false);
      else result.effects.push(...classify(bin, args, opaque, commandEnv));
    }
    if (/^(?:ln|mkdir|touch)$/u.test(bin) && args.length) check(args.slice(-1));
    if (DELETE.test(bin) || (windows && /^(?:remove-item|ri|del|erase|rd)$/u.test(bin))) {
      // Only the final component may expand. rm does not follow a matched
      // symlink; any lookup of the parent still follows it in filesystem order.
      const globParent = (word: string) => {
        if (bin !== "rm" || shell === "powershell" || (windows && shell !== "bash") || !/[*?]/u.test(word)) return undefined;
        const slash = word.lastIndexOf("/");
        const parent = slash < 0 ? "." : word.slice(0, slash + 1);
        const leaf = word.slice(slash + 1);
        return !expand(parent) && /^[\w.*?-]+$/u.test(leaf) && !leaf.includes("**") ? parent : undefined;
      };
      if (incomplete || raw.some(word => expand(word) && globParent(word) === undefined) || !inside(root, dir, fs)) result.outside = true;
      const ps = windows && (shell === "powershell" || /^(?:remove-item|ri)$/u.test(bin));
      if (ps && args.some(arg => /^-(?:filter|include|exclude)$/iu.test(arg))) result.outside = true;
      const cmd = windows && (shell === "cmd" || /^(?:del|erase|rd)$/u.test(bin));
      check(args.filter(arg => !arg.startsWith("-") && !(cmd && /^\/[a-z](?::[^/\\]+)?$/iu.test(arg)))
        .flatMap(arg => ps ? arg.split(",") : [globParent(arg) ?? arg]));
    }
    if (bin === "git") {
      const locations = args.flatMap((arg, i) => ["-C", "--git-dir", "--work-tree"].includes(arg) ? [args[i + 1] ?? ""]
        : /^(?:--git-dir=|--work-tree=|-C.)/u.test(arg) ? [arg.replace(/^(?:--git-dir=|--work-tree=|-C)/u, "")] : []);
      let idx = 0;
      while (args[idx] === "-C" && args[idx + 1]) idx += 2;
      const sub = args[idx];
      if (sub && /^(?:add|clean|reset|checkout|restore|rm)$/u.test(sub)) check([dir, ...locations, ...args.slice(idx + 1).filter(arg => /[\\/]/u.test(arg) && !arg.startsWith("-"))]);
      if (sub === "push") {
        const dest = locations[0] ? pathOf(locations[0]) : dir;
        if (dest) inspectPush(dest, args.slice(idx + 1), result, depth, opaque);
      }
    }
  };
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i]!;
    if (/^(?:[;&|()\n]|&&|\|\|)$/u.test(word)) { run(word); }
    else if (/^>{1,2}$/u.test(word)) {
      const dest = tokens[++i]?.replace(/^["']|["']$/gu, "");
      if (dest && dest !== "/dev/null") { if (expand(tokens[i]!)) result.outside = true; check([dest]); }
    } else words.push(word);
  }
  run();
  return result;
}

// Standalone installs have their own dependency; the Agent artifact shares Pi's.
function parseWorkflow(contents: string): { trigger?: unknown; jobs?: unknown; opaque?: boolean } {
  const require = createRequire(import.meta.url);
  let yaml: typeof import("yaml");
  try { yaml = require("yaml"); }
  catch {
    const piRoot = process.env.AGENT_PI_ROOT || process.env.AGENT_JUICE_PI_ROOT;
    const entry = piRoot ? resolve(piRoot, "package.json") : resolve(process.argv[1] ?? "");
    yaml = createRequire(realpathSync(entry))("yaml");
  }
  const doc = yaml.parseDocument(contents);
  if (doc.errors.length) return {}; // Invalid YAML does not run.
  try {
    const workflow = doc.toJS({ maxAliasCount: 64 });
    return { trigger: workflow?.on, jobs: workflow?.jobs };
  } catch {
    // An unrelated alias explosion must not make a known non-matching ref D2.
    let budget = 512;
    const expand = (node: unknown): unknown => {
      if (--budget < 0) throw new Error("workflow trigger expansion limit");
      if (yaml.isAlias(node)) {
        const target = node.resolve(doc);
        if (!target) throw new Error("unresolved workflow alias");
        return expand(target);
      }
      if (yaml.isScalar(node)) return node.value;
      if (yaml.isSeq(node)) return node.items.map(expand);
      if (yaml.isMap(node)) return Object.fromEntries(node.items.map(pair => [String(expand(pair.key)), expand(pair.value)]));
      return node;
    };
    try { return { trigger: expand(doc.get("on", true)), opaque: true }; }
    catch { return { trigger: "push", opaque: true }; }
  }
}

function gitRead(dir: string, ...args: string[]): string | undefined {
  try { return execFileSync("git", args, { cwd: dir, encoding: "utf8", timeout: 1000,
    maxBuffer: 2 * 1024 * 1024, ...(args[0] === "ls-remote" ? { env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=1" } } : {}), stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return undefined; }
}

function inspectPush(dir: string, args: string[], result: Inspection, depth: number, opaque: boolean): void {
  if (args.includes("--dry-run")) return;
  const read = (...args: string[]) => gitRead(dir, ...args);
  // Hooks are local effects, not part of the pushed workflow tree.
  const hook = read("rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push")?.trim();
  if (hook && !args.includes("--no-verify")) try {
    const info = statSync(hook, { throwIfNoEntry: false });
    if (info?.isFile() && info.size <= 256 * 1024) {
      const code = readFileSync(hook, "utf8");
      const scan = inspect(code.replace(/^[ \t]*#[^\n]*$/gmu, ""), dir, dir, depth + 1);
      result.effects.push(...scan.effects);
      if (scan.outside) result.outside = true;
    }
  } catch { /* unreadable non-workflow hook does not classify the push */ }
  const { remote, refs } = pushRefs(read, args, opaque);
  for (const ref of refs) {
    const sha = read("rev-parse", "--verify", "--end-of-options", `${ref.source}^{commit}`)?.trim();
    if (!sha || !/^[a-f0-9]{40,64}$/u.test(sha)) continue; // an unresolved source cannot be pushed
    const names = read("ls-tree", "-r", "--name-only", "-z", sha, "--", ".github/workflows")?.split("\0") ?? [];
    let candidate: ReturnType<typeof changedPaths> | undefined;
    let confirmed: ReturnType<typeof changedPaths> | undefined;
    for (const path of names) {
      if (!/\.ya?ml$/iu.test(path)) continue;
      const contents = read("show", `${sha}:${path}`);
      let workflow: ReturnType<typeof parseWorkflow>;
      try { workflow = contents === undefined ? { trigger: "push", opaque: true } : parseWorkflow(contents); }
      catch { workflow = { trigger: "push", opaque: true }; }
      const { trigger, jobs } = workflow;
      if (!matchesPush(trigger, ref)) continue;
      const filter = trigger && typeof trigger === "object" ? Reflect.get(trigger, "push") : undefined;
      let unknownPaths = false;
      if (ref.kind !== "tags" && filter && (filter.paths || filter["paths-ignore"])) {
        const matches = (diff: ReturnType<typeof changedPaths>) => diff.files === undefined
          || diff.files.some(path => matchesPatterns(path, filter.paths ?? filter["paths-ignore"], !filter.paths));
        candidate ??= changedPaths(read, remote, ref.name, sha, false);
        if (!matches(candidate)) continue;
        confirmed ??= changedPaths(read, remote, ref.name, sha, true);
        if (!matches(confirmed)) continue;
        unknownPaths = confirmed.uncertain || confirmed.files === undefined;
      }
      if (workflow.opaque) {
        const hinted = effects(contents ?? "");
        for (const effect of hinted.length ? hinted : ["unknown"]) result.effects.push({ effect });
        continue;
      }
      if (jobs && typeof jobs === "object") for (const [id, job] of Object.entries(jobs)) {
        if (!job || typeof job !== "object") continue;
        const env = typeof job.environment === "string" ? job.environment : job.environment?.name;
        const steps = Array.isArray(job.steps) ? job.steps : [];
        const ops = steps.flatMap(step => typeof step?.run === "string" ? inspect(step.run, dir, dir, depth + 1, 1).effects : []);
        const hints = effects([id, job.name, job.uses, ...steps.flatMap(step => [step?.name, step?.uses])].join(" "));
        for (const effect of hints) if (!ops.some(op => op.effect === effect)) ops.push({ effect, targets: typeof env === "string" && !expands(env) ? [env] : undefined });
        result.effects.push(...ops.map(op => opaque || unknownPaths || !ref.name ? { effect: op.effect } : op));
      }
    }
  }
}

type PushRef = { kind: "branches" | "tags"; name?: string; source: string };
type GitRead = (...args: string[]) => string | undefined;
function pushRefs(read: GitRead, args: string[], opaque: boolean): { remote: string; refs: PushRef[] } {
  const config = (...args: string[]) => read(...args)?.trim() ?? "";
  const pos: string[] = [];
  let remoteOption = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--repo") remoteOption = args[++i] ?? "";
    else if (arg.startsWith("--repo=")) remoteOption = arg.slice(7);
    else if (arg === "-o" || arg === "--push-option" || arg === "--receive-pack" || arg === "--exec") i++;
    else if (!arg.startsWith("-")) pos.push(arg);
  }
  const branch = config("symbolic-ref", "--quiet", "--short", "HEAD");
  const remote = remoteOption || pos.shift() || (branch && config("config", `branch.${branch}.pushRemote`))
    || config("config", "remote.pushDefault") || (branch && config("config", `branch.${branch}.remote`)) || "origin";
  const refs: PushRef[] = [];
  const local = (kind: PushRef["kind"], only?: string) => {
    const prefix = `refs/${kind === "tags" ? "tags" : "heads"}/`;
    for (const source of config("for-each-ref", "--format=%(refname)", prefix).split("\n").filter(Boolean)) {
      const name = source.slice(prefix.length);
      if (!only || name === only) refs.push({ kind, name, source });
    }
  };
  if (args.includes("--delete") || args.includes("-d")) return { remote, refs };
  if (opaque) {
    local("branches"); local("tags");
    refs.push({ kind: "branches", source: "HEAD" }, { kind: "tags", source: "HEAD" });
    return { remote, refs: refs.map(ref => ({ ...ref, name: undefined })) };
  }
  const mirror = args.includes("--mirror") || config("config", "--bool", `remote.${remote}.mirror`) === "true";
  if (mirror || args.includes("--all") || args.includes("--branches")) local("branches");
  if (mirror || args.includes("--tags")) local("tags");
  if (!pos.length && !mirror && !args.some(arg => ["--all", "--branches", "--tags"].includes(arg))) {
    const configured = config("config", "--get-all", `remote.${remote}.push`);
    if (configured) pos.push(...configured.split("\n"));
    else {
      const mode = config("config", "push.default");
      const upstream = branch && config("config", `branch.${branch}.merge`);
      if (mode === "matching") local("branches");
      else if (mode !== "nothing") refs.push({ kind: "branches", source: "HEAD", name: mode === "upstream" && upstream ? upstream.replace(/^refs\/heads\//u, "") : branch || undefined });
    }
  }
  for (let i = 0; i < pos.length; i++) {
    const ref = pos[i]!.replace(/^\+/u, "");
    if (ref === "tag") { const name = pos[++i]; if (name) refs.push({ kind: "tags", name, source: `refs/tags/${name}` }); continue; }
    if (ref === ":") { local("branches"); continue; }
    if (ref.startsWith(":")) continue;
    const [source, destination = source] = ref.split(":");
    if (!source || !destination) continue;
    const tag = destination.startsWith("refs/tags/") || (!destination.startsWith("refs/") && (source.startsWith("refs/tags/")
      || (!!config("show-ref", "--verify", `refs/tags/${source}`) && !config("show-ref", "--verify", `refs/heads/${source}`))));
    const kind = tag ? "tags" : "branches";
    if (source.includes("*") && destination.includes("*")) {
      const pattern = new RegExp(`^${source.split("*").map(escape).join("(.*)")}$`, "u");
      for (const name of config("for-each-ref", "--format=%(refname)").split("\n")) {
        const match = pattern.exec(name);
        if (match) refs.push({ kind, source: name, name: destination.replace("*", match[1]!).replace(/^refs\/(?:heads|tags)\//u, "") });
      }
    } else if (!destination.startsWith("refs/") || /^(?:refs\/heads|refs\/tags)\//u.test(destination)) {
      refs.push({ kind, source, name: destination === "HEAD" ? branch || undefined : destination.replace(/^refs\/(?:heads|tags)\//u, "") });
    }
  }
  if (!args.includes("--no-follow-tags") && (args.includes("--follow-tags") || config("config", "--bool", "push.followTags") === "true")) {
    for (const line of config("for-each-ref", "--format=%(objecttype) %(refname)", "refs/tags").split("\n")) {
      if (!line.startsWith("tag ")) continue;
      const source = line.slice(4);
      if (refs.some(ref => read("merge-base", "--is-ancestor", `${source}^{commit}`, ref.source) !== undefined)) refs.push({ kind: "tags", source, name: source.slice(10) });
    }
  }
  return { remote, refs };
}

function changedPaths(read: GitRead, remote: string, branch: string | undefined, sha: string, verify: boolean): { files?: string[]; uncertain: boolean } {
  const rev = (name: string) => read("rev-parse", "--verify", "--end-of-options", `${name}^{commit}`)?.trim();
  let base = !verify && branch ? rev(`refs/remotes/${remote}/${branch}`) : undefined;
  let uncertain = !branch;
  if (verify && branch) {
    const ref = `refs/heads/${branch}`;
    const response = read("ls-remote", "--refs", "--", remote, ref);
    uncertain = response === undefined;
    const tip = response?.split("\n")
      .map(line => line.split("\t")).find(([, name]) => name === ref)?.[0];
    if (tip && /^[a-f0-9]{40,64}$/u.test(tip)) base = tip;
  }
  // With no known tip, use the default-branch merge base for the new/unknown ref.
  // A known but locally unavailable tip is opaque, never a new branch.
  if (!base) {
    const defaultBranch = rev(`refs/remotes/${remote}/HEAD`) || rev(`refs/remotes/${remote}/main`)
      || rev(`refs/remotes/${remote}/master`) || rev("refs/heads/main") || rev("refs/heads/master");
    if (defaultBranch) base = read("merge-base", defaultBranch, sha)?.trim();
  }
  const files = base ? read("diff", "--name-only", "-z", "--no-renames", `${base}..${sha}`, "--")?.split("\0").filter(Boolean) : undefined;
  return { files, uncertain };
}

function matchesPush(on: unknown, ref: PushRef): boolean {
  if (typeof on === "string") return on === "push";
  if (Array.isArray(on)) return on.includes("push");
  if (!on || typeof on !== "object" || !Object.hasOwn(on, "push")) return false;
  const push = Reflect.get(on, "push");
  if (!push || typeof push !== "object") return true;
  const { kind, name } = ref;
  const other = kind === "tags" ? "branches" : "tags";
  const selected = push[kind] ?? push[`${kind}-ignore`];
  if (selected === undefined) return !(other in push || `${other}-ignore` in push);
  return !name || matchesPatterns(name, selected, push[kind] === undefined);
}

function matchesPatterns(name: string, patterns: unknown, ignored: boolean): boolean {
  if (!Array.isArray(patterns)) return true;
  let matches = ignored;
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || /[+?\[\]\\]/u.test(pattern)) return true;
    const exclude = !ignored && pattern.startsWith("!");
    const regex = (exclude ? pattern.slice(1) : pattern).split(/(\*\*\/|\*\*|\*)/u)
      .map(part => part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : escape(part)).join("");
    if (new RegExp(`^${regex}$`, "u").test(name)) matches = !ignored && !exclude;
  }
  return matches;
}

const EFFECTS = {
  deploy: /\b(?:deploy|rollout|vercel|helm|terraform|tofu)|\bssh\b[^\n]*\bdocker(?:-|\s+)compose\s+up(?=[\s:._-]|$)|\bkubectl\s+(?:apply|delete|patch|scale|replace|set)\b/iu,
  publish: /\bpublish(?=[\s:._-]|$)|\b(?:docker|podman)\s+push\b|\b(?:twine|cargo)\s+upload\b/iu,
  release: /\brelease(?=[\s:._-]|$)/iu,
  "prod-data": /\b(?:migration|migrate|prod[-_ ]data|production[-_ ]data)\b|\b(?:psql|mysql|mongosh)\b[^\n]*\b(?:drop|truncate|delete|update|insert|alter)\b/iu,
};
const effects = (s: string) => Object.entries(EFFECTS).filter(([, re]) => re.test(s)).map(([key]) => key);
// Options that only control execution do not name a target. Unknown options
// with a value are conservatively treated as target selectors.
const SWITCH = /^(?:-y|-d|-R|-r|--yes|--force|--prod|--dry-run|--prerelease|--draft|--verify-tag|--wait|--recursive|--server-side|--validate)$/u;
function classify(bin: string, args: string[], opaque: boolean, env: NodeJS.ProcessEnv): Operation[] {
  const [verb = "", sub = ""] = args;
  let classes: string[] = [];
  let n = 1;
  const one = (effect: string, verbs: RegExp) => { if (verbs.test(verb)) classes = [effect]; };
  switch (bin) {
    case "kubectl": case "oc": {
      const index = args.findIndex(arg => !arg.startsWith("-"));
      let at = index;
      while (at >= 0 && /^(?:--context|--namespace|-n|--kubeconfig|--cluster|--user|--server)$/u.test(args[at - 1] ?? "")) {
        const next = args.findIndex((arg, i) => i > at && !arg.startsWith("-"));
        at = next;
      }
      if (at >= 0 && /^(?:apply|delete|patch|scale|replace|set|rollout)$/u.test(args[at]!)) {
        const rollout = args[at] === "rollout";
        if (rollout && !/^(?:restart|undo|pause|resume)$/u.test(args[at + 1] ?? "")) break;
        classes = ["deploy"]; n = 0;
        args = args.filter((_, i) => i !== at && !(rollout && i === at + 1));
      }
      break;
    }
    case "terraform": case "tofu": {
      while (/^-chdir=/u.test(args[0] ?? "")) args = args.slice(1);
      if (/^(?:apply|destroy)$/u.test(args[0] ?? "") && !args.some(arg => /^(?:-h|--?help)$/u.test(arg))) classes = ["deploy"];
      break;
    }
    case "helm": one("deploy", /^(?:upgrade|install|uninstall|rollback)$/u); break;
    case "fly": case "flyctl": one("deploy", /^deploy$/u); break;
    case "vercel": if (!verb || verb === "deploy" || verb === "--prod") { classes = ["deploy"]; if (verb.startsWith("-")) n = 0; } break;
    case "npm": case "pnpm": case "yarn": case "bun": one("publish", /^publish$/u); break;
    case "docker": case "podman": case "docker-compose": {
      let host = env.DOCKER_HOST ?? "", context = env.DOCKER_CONTEXT ?? "";
      let explicitHost = false;
      const selectors: string[] = [];
      let i = 0;
      for (; i < args.length && args[i]!.startsWith("-"); i++) {
        const option = args[i]!;
        const flag = /^(--context|--host|-H)(?:=(.*))?$/u.exec(option);
        if (!flag) { if (/^--(?:config|log-level)$/u.test(option)) i++; continue; }
        const value = flag[2] ?? args[++i] ?? "";
        if (flag[1] === "--context") context = value;
        else { host = value; explicitHost = flag[1] === "-H"; }
        selectors.push(value);
      }
      const compose = bin === "docker-compose" || args[i] === "compose";
      if (bin !== "docker-compose" && compose) i++;
      if (compose) while (args[i]?.startsWith("-")) {
        const option = args[i++]!;
        if (/^(?:-f|-p|--file|--project-name|--project-directory|--env-file|--profile|--parallel|--progress)$/u.test(option)) i++;
      }
      if (compose && /^(?:up|run|start)$/u.test(args[i] ?? "")
        && (explicitHost || /^(?:tcp|ssh):/iu.test(host) || (!!context && !/^(?:default|desktop-linux)$/u.test(context)))) {
        classes = ["deploy"]; args = [...selectors, ...args.slice(i + 1)]; n = 0;
      } else if (!compose && args[i] === "push") { classes = ["publish"]; n = i + 1; }
      break;
    }
    case "twine": one("publish", /^upload$/u); break;
    case "cargo": one("publish", /^(?:publish|upload)$/u); break;
    case "gh":
      n = 2;
      if (verb === "release" && /^(?:create|upload|edit|delete|delete-asset)$/u.test(sub)) classes = ["release"];
      if (verb === "workflow" && sub === "run") classes = effects(args[2] ?? "");
      break;
    case "psql": case "mysql": case "mongosh":
      n = 0;
      if (/\b(?:drop|truncate|delete|update|insert|alter)\b/iu.test(args.join(" "))) classes = ["prod-data"];
      break;
    case "ssh": n = 0; if (/\bdocker(?:-|\s+)compose\s+up\b/iu.test(args.join(" "))) classes = ["deploy"]; break;
  }
  const targets: string[] = [];
  for (let i = n, positional = false; i < args.length; i++) {
    const arg = args[i]!;
    if (positional) targets.push(arg);
    else if (arg === "--") positional = true;
    else if (arg === "-f" || arg === "--filename") targets.push(...(args[++i] ?? "").split(","));
    else if (/^(?:-f.+|--filename=)/u.test(arg)) targets.push(...arg.replace(/^(?:--filename=|-f=?)/u, "").split(","));
    else if (SWITCH.test(arg)) continue;
    else if (!arg.startsWith("-")) targets.push(arg);
    else if (arg.includes("=")) targets.push(arg.slice(arg.indexOf("=") + 1));
  }
  return classes.map(effect => ({ effect, ...(!opaque && targets.length && targets.every(Boolean) ? { targets } : {}) }));
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
function permits(intents: Intent[], effect: string, target?: string): boolean {
  const verb = effect === "prod-data" ? "(?:prod-data|migrate|change|update|delete|drop|truncate)" : effect;
  return intents.some(({ text, delegate }) => !forwarded(text) && text.replace(/```[\s\S]*?```|`[^`]*`|"[^"\n]*"|“[^”]*”/gu, "").split(/(?:[\n;!?]|\.(?=\s|$)|\band\s+(?=(?:deploy|publish|release|prod-data)\s))/iu).some((line, index, lines) => {
    if (/^\s*>|\b(?:not|never|don't|without|instead of|whether|if|once|after|before|how to|quoted|forwarded)\b/iu.test(line)) return false;
    if (index > 0 && /\b(?:not|never|don’t|don't|without|instead of|if)\b/iu.test(lines[index - 1] ?? "")) return false;
    const recipient = delegate ? `(?:ask|tell|have|request)\\s+@?${escape(delegate.replace(/^@/u, ""))}(?:'s agent|\\s+agent)?\\s+(?:to\\s+)?` : "";
    const match = new RegExp(`^\\s*(?:(?:\\S+\\s+)?@[a-z0-9_-]+[:,]?\\s+)?(?:[-*]\\s+)?(?:please\\s+|(?:can|could|would) you\\s+)?${recipient}${verb}(?:\\s+(.+))?\\s*$`, "iu").exec(line);
    return !!match && (target === undefined || match[1]?.trim().split(/[\s,]+/u).some(word => word.toLowerCase() === target.toLowerCase()) === true);
  }));
}

export function blockTool(origin: Origin, tool: string, input: Record<string, unknown>, cwd: string, project = cwd, fs = nativePaths): string | undefined {
  if (tool.startsWith("megamind_") || tool === "peers_list" || tool === "tool_search" || tool === "tool_clear" || tool === "skill") return;
  if (origin.kind === "data") return "Megamind data does not authorize tool actions.";
  const root = canonical(origin.worktree ?? project, cwd, fs);
  const dir = canonical(typeof input.cwd === "string" ? input.cwd : cwd, cwd, fs);
  if (!root || !dir) return "Megamind tool effects cannot be verified; use a narrower operation.";
  const command = typeof input.command === "string" ? input.command : "";
  const values = [input.path, input.file, ...(Array.isArray(input.files) ? input.files : [])];
  if ((values.some(v => typeof v === "string" && (secretStore(v) || secretStore(canonical(v, dir, fs) ?? "")))
    || secretStore(command) || /\b(?:printenv|security\s+find-(?:generic|internet)-password|secret-tool\s+lookup|op\s+read|pass\s+show|kubectl\s+get\s+secrets?)\b|^\s*env\s*$/imu.test(command))) return "Megamind does not authorize access to secret stores.";
  if (origin.kind !== "owner" && origin.company && !origin.worktree) return "Megamind delivery has no bound project worktree.";
  if (origin.worktree && origin.kind !== "owner" && !command) {
    const targets = values.filter((value): value is string => typeof value === "string");
    if (targets.length ? targets.some(path => !inside(root, canonical(path, dir, fs), fs)) : !inside(root, dir, fs)) return "Megamind tool must run in the bound project worktree.";
  }
  const scan = inspect(command, dir, root, 0, 0, fs);
  const operations = command ? scan.effects : effects(tool).map(effect => ({ effect, targets: values.filter((v): v is string => typeof v === "string") })).map(op => op.targets.length ? op : { effect: op.effect, targets: undefined });
  const intents = origin.intent ?? [];
  if (operations.some(({ effect, targets }) => targets
    ? targets.some(target => !permits(intents, effect, target))
    : origin.kind !== "owner" || !permits(intents, effect))) return "Megamind high-impact action lacks explicit intent for the effect and target.";
  if (origin.kind !== "owner" && (scan.outside || (/^(?:write|edit)$/u.test(tool) && values.some(v => typeof v === "string" && !inside(root, canonical(v, dir, fs), fs))))) return "Megamind does not authorize destructive actions outside the project worktree.";
}
