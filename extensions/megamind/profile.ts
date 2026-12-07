// Local enrollment discovery. The app's active account is authoritative; the
// old desktop configs are only used on machines without an active.json marker.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type MegamindCompanyId = string;
export type MegamindProfileId = string;

type LegacyCompany = { id: MegamindCompanyId; label: string; app: string; dir: string; env?: string; setup?: string };
const LEGACY_COMPANIES: readonly LegacyCompany[] = [
  { id: "arca", label: "ARCA", app: "ARCA Desktop", dir: "arca-projects", setup: "INSTALAR.md, seção 6" },
  { id: "omni", label: "Omni", app: "Omni", dir: "omni-megamind", env: "OMNI_MEGAMIND_CONFIG" },
];

export type Enrollment = { endpoint: string; eventsUrl: string; tokenFile: string; account: string };
export type MegamindCompany = Omit<LegacyCompany, "dir" | "env"> & { configPath: string; enrollment?: Enrollment };

export type MegamindProfile = {
  id: MegamindProfileId;
  label?: string;
  configPath?: string;
  enrollment?: Enrollment;
  /** Why a pane that asked for a company has Megamind off, with the next step. */
  offReason?: string;
};

const PERSONAL: MegamindProfile = { id: "personal", label: "Personal" };
const RESERVED_SLUGS = new Set(["www", "api", "app", "id", "personal", "none", "custom"]);
export function isCompanySlug(value: unknown): value is MegamindCompanyId {
  return typeof value === "string" && /^[a-z][a-z0-9-]{1,30}$/u.test(value) && !RESERVED_SLUGS.has(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The app's config root: MEGAMIND_HOME when absolute, else ~/.config/megamind (same rule as mm). */
export function megamindRoot(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const custom = env.MEGAMIND_HOME?.trim();
  return custom && isAbsolute(custom) ? custom : join(home, ".config", "megamind");
}

/** The active account in active.json, when signed in to a company account. */
function activeAccount(root: string): string | undefined {
  try {
    const active: unknown = JSON.parse(readFileSync(join(root, "active.json"), "utf8"));
    return record(active) && typeof active.account === "string" ? active.account : undefined;
  } catch { return undefined; }
}

// appCompanies runs on every RPC (enrolledCompanies, companyOf, megamindProfile),
// so its result is reused while nothing it read changed. Each path is lstat'ed
// right before it is read (active.json, the accounts/<account>/companies chain,
// every company file), and a hit needs every lstat (inode, size, mode, mtime and
// ctime in ns) to match again: a write after its lstat only causes a miss, so a
// sign-out, account switch, or a company file added, removed or rewritten is
// seen at once. What the key cannot see, a token_file path resolving elsewhere
// (a directory or symlink on it retargeted under an unchanged config), is checked
// again on every hit: a token_file that left the active account voids the hit, so
// no credential outside it is ever handed out. A hit also expires after
// COMPANIES_TTL_MS. A miss runs the full fail-closed check below.
// One RPC asks several times in a row: within COMPANIES_BURST_MS of a full
// check only active.json is lstat'ed again. Sign-out and an account switch (the
// account boundary) are still seen at once; a company file or token path changed
// under the same account is seen at most COMPANIES_BURST_MS later.
const COMPANIES_TTL_MS = 1000;
const COMPANIES_BURST_MS = 50;
let companiesCache: { root: string; at: number; checkedAt: number; read: Map<string, string>; value: MegamindCompany[] } | undefined;
const statKey = (info: BigIntStats) => `${info.mode}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
/** lstat a path and record the version that is about to be read. */
function lstatRead(path: string, read: Map<string, string>): BigIntStats {
  const info = lstatSync(path, { bigint: true });
  read.set(path, statKey(info));
  return info;
}
function unchanged(read: Map<string, string>, checked: string): boolean {
  try { for (const [path, key] of read) if (path !== checked && statKey(lstatSync(path, { bigint: true })) !== key) return false; }
  catch { return false; }
  return true;
}
/** Every cached token_file still resolves inside its account (the same check as a fresh read). */
function tokensInside(companies: MegamindCompany[], accounts: string): boolean {
  let real: string | undefined;
  try { real = realpathSync(accounts); } catch { /* outsideActiveAccount decides as on a miss */ }
  return companies.every(({ enrollment }) => enrollment && !outsideActiveAccount(enrollment.tokenFile, accounts, enrollment.account, real));
}
/** Tests only: forget the cached company list. */
export function resetCompaniesCache(): void { companiesCache = undefined; }

/** Undefined means the marker is absent; an unreadable marker fails closed. */
function appCompanies(home: string, env: NodeJS.ProcessEnv = process.env): MegamindCompany[] | undefined {
  const root = megamindRoot(env, home);
  const marker = join(root, "active.json");
  const read = new Map<string, string>();
  let markerInfo: BigIntStats;
  try { markerInfo = lstatRead(marker, read); } catch (error) {
    companiesCache = undefined;
    return record(error) && error.code === "ENOENT" ? undefined : [];
  }
  const cached = companiesCache;
  const now = Date.now();
  if (cached?.root === root && now - cached.at < COMPANIES_TTL_MS && cached.read.get(marker) === read.get(marker)) {
    if (now - cached.checkedAt < COMPANIES_BURST_MS) return cached.value.slice();
    if (unchanged(cached.read, marker) && tokensInside(cached.value, join(root, "accounts"))) { cached.checkedAt = now; return cached.value.slice(); }
  }
  const value = enrolledInActiveAccount(root, marker, markerInfo, read);
  companiesCache = { root, at: now, checkedAt: now, read, value };
  return value.slice();
}

function enrolledInActiveAccount(root: string, marker: string, markerInfo: BigIntStats, read: Map<string, string>): MegamindCompany[] {
  try {
    if (!markerInfo.isFile()) return [];
    const active: unknown = JSON.parse(readFileSync(marker, "utf8"));
    if (!record(active) || active.signed_out === true || active.personal === true ||
        typeof active.account !== "string" || !/^acc_[a-z2-7]{20}$/u.test(active.account)) return [];
    const accounts = join(root, "accounts");
    const accountDir = join(accounts, active.account);
    const dir = join(accountDir, "companies");
    if (![accounts, accountDir, dir].every(path => lstatRead(path, read).isDirectory())) return [];
    const entries = readdirSync(dir, { withFileTypes: true });
    const companies: MegamindCompany[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const slug = entry.name.slice(0, -5);
      if (!isCompanySlug(slug)) continue;
      const configPath = join(dir, entry.name);
      try {
        lstatRead(configPath, read);
        const config: unknown = JSON.parse(readFileSync(configPath, "utf8"));
        if (!record(config) || config.account !== active.account || config.slug !== slug ||
            typeof config.name !== "string" || !config.name.trim() || typeof config.mcp_url !== "string" ||
            typeof config.events_url !== "string" || typeof config.token_file !== "string" || !isAbsolute(config.token_file) ||
            outsideActiveAccount(config.token_file, accounts, active.account)) continue;
        companies.push({ id: slug, label: config.name, app: `app ${config.name}`, configPath,
          enrollment: { endpoint: config.mcp_url, eventsUrl: config.events_url, tokenFile: config.token_file, account: active.account } });
      } catch { /* A bad enrollment must not hide its siblings. */ }
    }
    return companies.sort((a, b) => a.id.localeCompare(b.id));
  } catch { return []; }
}

/** `~/…` no env vira caminho real; relativo resolve contra o cwd. */
function absolute(value: string, home: string): string {
  const expanded = value === "~" || value.startsWith(`~${sep}`) || value.startsWith("~/")
    ? join(home, value.slice(1)) : value;
  return resolve(expanded);
}

function inside(path: string, directory: string): boolean {
  const fromDirectory = relative(directory, path);
  return Boolean(fromDirectory) && !isAbsolute(fromDirectory) && fromDirectory !== ".." && !fromDirectory.startsWith(`..${sep}`);
}

function legacyCompanies(env: NodeJS.ProcessEnv, home: string): MegamindCompany[] {
  return LEGACY_COMPANIES.map(({ dir, env: key, ...company }) => {
    const path = key ? env[key]?.trim() : undefined;
    return { ...company, configPath: path ? absolute(path, home) : join(home, ".config", dir, "config.json") };
  });
}

// Explicit paths and token files may live elsewhere, but never in the app's
// account tree outside the active account (including via a legacy symlink).
function outsideActiveAccount(path: string, accounts: string, account?: string, realAccounts?: string): boolean {
  const foreign = (file: string, root: string) => inside(file, root) && (!account || !inside(file, join(root, account)));
  if (foreign(path, accounts)) return true;
  try { return foreign(realpathSync(path), realAccounts ?? realpathSync(accounts)); } catch { return false; }
}

function legacyPathAllowed(path: string, home: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return !outsideActiveAccount(path, join(megamindRoot(env, home), "accounts"));
}

export function enrolledCompanies(env = process.env, home = homedir()): MegamindCompany[] {
  return appCompanies(home, env) ?? legacyCompanies(env, home).filter(({ configPath }) =>
    legacyPathAllowed(configPath, home, env) && existsSync(configPath));
}

export function companyOf(id: MegamindProfileId): MegamindCompany | undefined {
  return (appCompanies(homedir()) ?? legacyCompanies(process.env, homedir())).find(company => company.id === id);
}

/**
 * The company mm mapped this session's cwd to (POST /v1/sessions), set once at
 * session start. It names the pane's company when the App did not.
 */
let cwdCompany: MegamindCompanyId | undefined;
export function setCwdCompany(slug: unknown): void {
  cwdCompany = isCompanySlug(slug) ? slug : undefined;
}
export function cwdCompanyOf(): MegamindCompanyId | undefined { return cwdCompany; }

export function megamindName(profile = megamindProfile()): string {
  return profile.label ? `${profile.label} Megamind` : "Megamind";
}

export function megamindApp(profile = megamindProfile()): string {
  return companyOf(profile.id)?.app ?? (profile.label ? `app ${profile.label}` : "o app da empresa");
}

export function otherEnrollments(profile: MegamindProfile, env = process.env, home = homedir()): MegamindCompany[] {
  return enrolledCompanies(env, home).filter(company => company.id !== profile.id);
}

function toProfile({ id, label, configPath, enrollment }: MegamindCompany): MegamindProfile {
  return { id, label, configPath, ...(enrollment ? { enrollment } : {}) };
}

export function megamindProfile(env = process.env, home = homedir()): MegamindProfile {
  const raw = env.MEGAMIND_CONFIG?.trim() || env.ARCA_MEGAMIND_CONFIG?.trim() || "";
  if (raw.toLowerCase() === "none") return { id: "none" };
  if (raw.toLowerCase() === "personal") return PERSONAL;
  const path = raw ? absolute(raw, home) : undefined;
  const app = appCompanies(home, env);
  // The App names the pane's company (and account) when it knows them; legacy
  // MEGAMIND_CONFIG still wins when present. Without either, the company mm
  // mapped the cwd to; without a map, Personal (every company by `company`).
  const named = env.MEGAMIND_COMPANY?.trim();
  if (!path && named) {
    // A pane bound to an account only runs while that account is the active one
    // (no legacy credential stands in for it).
    const account = env.MEGAMIND_ACCOUNT?.trim();
    if (account && account !== activeAccount(megamindRoot(env, home))) {
      return { id: "none", offReason: `this pane was opened for another Megamind account (${account}), not the active one. Next: reopen it from the Megamind app.` };
    }
    if (named.toLowerCase() === "none") return { id: "none" };
    if (named.toLowerCase() === "personal") return PERSONAL;
    const selected = (app ?? enrolledCompanies(env, home)).find(company => company.id === named);
    if (selected) return toProfile(selected);
    return { id: "none", offReason: `MEGAMIND_COMPANY ${JSON.stringify(named)} is none of your Megamind companies (${(app ?? enrolledCompanies(env, home)).map(company => company.id).join(", ") || "none enrolled"}). Next: join it in the Megamind app, or reopen this pane from the app.` };
  }
  if (app !== undefined) {
    if (!path) {
      // A subagent child skips mm: it takes the company its parent's cwd mapped to.
      const child = (env.AGENT_CHILD ?? env.AGENT_JUICE_CHILD) === "1";
      const fromCwd = cwdCompany ?? (child ? env.MEGAMIND_PARENT_COMPANY?.trim() : undefined);
      const mapped = fromCwd ? app.find(company => company.id === fromCwd) : undefined;
      return mapped ? toProfile(mapped) : PERSONAL;
    }
    const selected = app.find(company => company.id === raw || company.configPath === path);
    if (selected) return toProfile(selected);
    // A pane launched with an old desktop config (e.g. ~/.config/omni-megamind/config.json)
    // still names its company. Once mm is active, that company's mm enrollment is the
    // only credential: the legacy file and token are never read.
    const legacy = legacyCompanyOf(path, env, home);
    if (legacy) {
      const enrolled = app.find(company => company.id === legacy.id);
      if (enrolled) return toProfile(enrolled);
      return { id: "none", offReason: `this pane was opened for ${legacy.label} (${raw}), but your Megamind account has no ${legacy.id} enrollment. Next: join ${legacy.label} in the Megamind app (or mm login with that account), then reopen this pane.` };
    }
    if (!app.length) return PERSONAL;
    return { id: "none", offReason: `MEGAMIND_CONFIG ${JSON.stringify(raw)} is none of your Megamind companies (${app.map(company => company.id).join(", ")}). Next: open this pane from the Megamind app, or set MEGAMIND_CONFIG to one of those slugs.` };
  }
  if (!path) {
    const selected = legacyCompanies(env, home).find(company => legacyPathAllowed(company.configPath, home, env) && existsSync(company.configPath));
    return selected ? toProfile(selected) : PERSONAL;
  }
  if (!legacyPathAllowed(path, home, env)) return PERSONAL;
  const legacy = legacyCompanyOf(path, env, home);
  return legacy ? { id: legacy.id, label: legacy.label, configPath: path } : { id: "custom", label: basename(dirname(path)), configPath: path };
}

/** The company an old desktop config path names: its env path, its folder, or a path inside it. */
function legacyCompanyOf(path: string, env: NodeJS.ProcessEnv, home: string): { id: MegamindCompanyId; label: string } | undefined {
  const folder = basename(dirname(path));
  return legacyCompanies(env, home).find(company => company.configPath === path) ??
    LEGACY_COMPANIES.find(company => inside(path, join(home, ".config", company.dir)) || folder === company.dir);
}

/** "Megamind is off" plus, when the pane asked for a company, why and what to do. */
export function megamindOffMessage(profile = megamindProfile()): string {
  return profile.offReason ? `Megamind is off for this session: ${profile.offReason}` : "Megamind is off for this session";
}
