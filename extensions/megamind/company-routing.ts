import { IntakeJournal, deliveryKey, intakeRoot } from "./intake.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveCore, type CoreItem, type CorePerson, type MegamindCore } from "./core.ts";
import { TOOL } from "./contract.ts";
import { checkedToolCall, currentAuthContext, withGatewayAuth, withGatewayCompany } from "./gateway.ts";
import { isCompanySlug, megamindProfile, otherEnrollments, type MegamindCompanyId } from "./profile.ts";
export class CompanyRoutingError extends Error {}

export const NO_REPLIES = " Replies cannot come back to this terminal.";

const CONSENT = /^(?:(?:i|eu)\s+)?(?:yes|confirm|confirmed|allow|approve|approved|sim|confirmo|aprovo|autorizo|permito)(?![\p{L}\p{N}_-])/iu;
// A negation, limit or exclusion can turn a yes into a refusal of this company
// ("yes, arca only; exclude omni"): any of them voids the consent.
const RESERVATION = /(?<![\p{L}])(?:no|not|never|nope|don't|doesn't|won't|cancel\p{L}*|stop|wait|only|just|except\p{L}*|exclu\p{L}*|without|but|instead|skip\p{L}*|unless|off|block\p{L}*|deny|denied|refus\p{L}*|reject\p{L}*|forbid\p{L}*|prevent\p{L}*|disallow\p{L}*|bloque\p{L}*|nego|nega|negar|negue|negado|recus\p{L}*|rejeit\p{L}*|proib\p{L}*|impe[çd]\p{L}*|não|nao|nunca|nem|pare|espere?|apenas|só|somente|exceto|sem|menos|mas|porém|porem|salvo|senão|senao)(?![\p{L}])/iu;

/**
 * Text the human produced grants consent. It must open with an explicit consent
 * word (verbs of the request itself, like send or pode, are not consent), be one
 * clause (no `;`, line break or second sentence), ask no question and carry no
 * negation, limit or exclusion. With a company, the text must name that slug as
 * the destination: right after to/para/→ or a consent verb (articles and
 * "empresa"/"company" may sit between), and as a whole slug (digits, `_` and `-`
 * belong to it, so `omni-west` never names `omni`). A plain yes that fails these
 * rules only costs the user a retype; a misread refusal would open a company.
 */
export function grantsConsent(value: string, company?: string): boolean {
  const said = value.trim().replace(/^[\p{P}\p{S}\p{Z}]+/u, "");
  const slug = company?.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  // The slug itself is not a reservation ("no-code" is a company, not a no).
  const prose = slug ? said.replace(new RegExp(`(?<![\\p{L}\\p{N}_-])${slug}(?![\\p{L}\\p{N}_-])`, "giu"), "§") : said;
  if (!CONSENT.test(said) || /[?¿？;；\r\n]|[.!。！]\s*\p{L}/u.test(said) || RESERVATION.test(prose)) return false;
  if (company === undefined) return true;
  return new RegExp(`(?:(?<![\\p{L}\\p{N}_])(?:to|into|para|pra|pro|approve|allow|confirm|aprovo|autorizo|permito|confirmo|na|em|in|with|com)[\\s:]+|(?:→|->|=>)\\s*)(?:(?:a|o|the|empresa|company)\\s+)*${slug}(?![\\p{L}\\p{N}_-])`, "iu").test(said);
}
export type CompanyRoute = { company: MegamindCompanyId; crossFrom?: MegamindCompanyId };

export type CompanySender = {
  core: MegamindCore;
  id: string;
  presence?: "visible" | "hidden";
  sent: Set<string>;
  polling?: Promise<CoreItem[]>;
};

function matches(company: MegamindCompanyId, people: CorePerson[], address: string): boolean {
  if (address.startsWith("@")) return people.some(person => person.handle.toLowerCase() === address.slice(1));
  if (address.startsWith("#")) return address === `#${company}`;
  return !/^(?:actor:|device:)/u.test(address) && people.some(person => person.sessions.some(session => {
    const id = session.session_id.toLowerCase();
    return id === address || (address.length >= 6 && id.startsWith(address)) || session.label?.toLowerCase() === address;
  }));
}

export async function auditCrossCompany(route: CompanyRoute, target: string, size: number): Promise<void> {
  if (!route.crossFrom) return;
  try {
    const dir = join(homedir(), ".agent", "megamind");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = await open(join(dir, "cross-company.log"), constants.O_WRONLY | constants.O_NONBLOCK | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      if (!(await file.stat()).isFile()) throw new Error();
      await file.chmod(0o600);
      await file.writeFile(`${JSON.stringify({ at: new Date().toISOString(), from: route.crossFrom, to: route.company, target, size })}\n`);
    } finally { await file.close(); }
  } catch { throw new CompanyRoutingError("cross_company_audit_unavailable"); }
}

export class CompanyRouting {
  private readonly senders = new Map<MegamindCompanyId, { core: MegamindCore; pending: Promise<CompanySender> }>();
  private readonly confirmedRoutes = new Map<string, { from: unknown; to: unknown }>();
  private lifetime = new AbortController();
  private personal?: { session_id: string; cwd: string; fields?: () => { last_input_at?: string; open_command_id?: string } };

  async refreshPersonal(session_id: string, cwd: string, fields?: () => { last_input_at?: string; open_command_id?: string }): Promise<void> {
    this.personal = { session_id, cwd, ...(fields ? { fields } : {}) };
    const signal = this.lifetime.signal;
    await Promise.allSettled(this.configured().map(async company => {
      const core = await this.engine(company, signal);
      // Legacy personal routing does not have a fenced inbox. Do not elect a
      // session there that cannot consume its deliveries.
      if (!core.features?.has("inbox_eligible_only")) return;
      const cached = this.senders.get(company)?.core === core;
      const sender = await this.sender(company, core, signal, session_id);
      if (cached && sender.presence === "visible") await this.helloPersonal(core, signal);
    }));
  }

  private async helloPersonal(core: MegamindCore, signal?: AbortSignal): Promise<void> {
    if (!this.personal) return;
    const { fields, session_id, cwd } = this.personal;
    const extra = fields?.() ?? {};
    await core.hello({ session_id, cwd, harness: "pi", project_id: "unscoped", label: "Personal Pi",
      ...(extra.last_input_at && core.features?.has("inbox_presence") ? { last_input_at: extra.last_input_at } : {}),
      ...(extra.open_command_id && core.features?.has("device_commands") ? { open_command_id: extra.open_command_id } : {}) }, signal);
  }

  configured(): MegamindCompanyId[] {
    return otherEnrollments({ id: "personal" }).map(company => company.id);
  }

  async engine(company: MegamindCompanyId, signal?: AbortSignal): Promise<MegamindCore> {
    return withGatewayCompany(company, () => resolveCore(signal, true, undefined, false, this.lifetime.signal));
  }

  /**
   * The one capability rule for megamind_read, _who and _send in every pane:
   * the person's enrollment picks the company and the hub decides target
   * ownership. Pane type adds a single thing — a pane working for another
   * company (`primary`) needs the cross-company confirmation for any tool.
   */
  async select(explicit: unknown, target: string, confirmed: boolean | ((company: MegamindCompanyId) => boolean),
    primaryCore: () => Promise<MegamindCore>, signal?: AbortSignal, replyTo?: string): Promise<CompanyRoute | undefined> {
    const profile = megamindProfile();
    const primary = isCompanySlug(profile.id) ? profile.id : undefined;
    const personal = profile.id === "personal";
    if (!personal && !primary) {
      if (explicit !== undefined) throw new CompanyRoutingError("not_found: this pane has no other company enrollment. Next: omit company.");
      return undefined;
    }
    const available = personal ? this.configured() : otherEnrollments(profile).map(company => company.id);
    let company: MegamindCompanyId | undefined;
    if (explicit !== undefined) {
      if (!isCompanySlug(explicit)) throw new CompanyRoutingError("invalid_request: company must be an enrolled slug");
      if (explicit === primary) return undefined;
      if (!available.includes(explicit)) throw new CompanyRoutingError(`not_found: this person is not enrolled in ${explicit}. Next: use one of ${available.join(", ") || "no enrolled company"}, or enroll first.`);
      company = explicit;
    } else if (target && (personal || available.length)
      && !/^(?:actor:|device:)/iu.test(target)) {
      const address = target.toLowerCase();
      const check = async (id: MegamindCompanyId, load: () => Promise<MegamindCore>) => {
        const engine = await load();
        return matches(id, await engine.who(undefined, signal), address);
      };
      // A pinned pane keeps its own target (including legacy group aliases).
      const primaryGroup = primary && address === `#${primary}`;
      const legacyOmniGroup = primary === "omni" && address === "#arca" && (await primaryCore()).group === "arca";
      if (!personal && primary && (primaryGroup || legacyOmniGroup || await check(primary, primaryCore))) return undefined;
      const found = (await Promise.all(available.map(async id =>
        await withGatewayCompany(id, () => check(id, () => this.engine(id, signal))) ? id : undefined)))
        .filter(id => id !== undefined);
      if (found.length > 1) throw new CompanyRoutingError(`ambiguous_company: ${found.join(", ")}. Next: pass company.`);
      company = found[0];
      if (!company && !personal) return undefined;
    } else if (personal && !target && replyTo && available.length > 1) {
      // A reply belongs to the company that delivered the item: the one whose
      // intake carried the ref, or else the only hub that knows the thread.
      company = await this.companyOfRef(replyTo, available, signal);
      if (!company) throw new CompanyRoutingError(`not_found: ${replyTo} is in none of ${available.join(", ")}. Next: check the ref with megamind_read, or pass company.`);
    } else if (personal && !target) {
      if (available.length > 1) throw new CompanyRoutingError(`ambiguous_company: ${available.join(", ")}. Next: pass company.`);
      company = available[0];
    }
    if (!company) {
      if (!personal) return undefined;
      throw new CompanyRoutingError(`not_found: ${target || "this call"} is in none of ${available.join(", ") || "your enrolled companies"}. Next: check the address with megamind_who.`);
    }
    if (primary) {
      const key = `${primary}:${company}`;
      const from = await currentAuthContext();
      const to = await withGatewayCompany(company, currentAuthContext);
      if (!from || !to) throw new CompanyRoutingError(`not_found: no credential for ${from ? company : primary}. Next: sign in to that company again.`);
      if (typeof confirmed === "function" ? confirmed(company) : confirmed) this.confirmedRoutes.set(key, { from, to });
      const proof = this.confirmedRoutes.get(key);
      if (proof?.from !== from || proof?.to !== to) {
        this.confirmedRoutes.delete(key);
        throw new CompanyRoutingError(`cross_company_requires_confirmation: this pane works for ${primary} and ${target || "this call"} is in ${company}. Next: ask the user to approve ${primary} to ${company} in this session, then retry with confirm_cross_company: true.`);
      }
    }
    return { company, ...(primary ? { crossFrom: primary } : {}) };
  }

  /** The enrolled company that delivered (or, failing that, knows) a reply ref. */
  private async companyOfRef(ref: string, available: MegamindCompanyId[], signal?: AbortSignal): Promise<MegamindCompanyId | undefined> {
    for (const company of available) {
      const sender = await this.senders.get(company)?.pending.catch(() => undefined);
      if (sender?.sent.has(ref)) return company;
    }
    const pane = this.personal?.session_id;
    if (!pane) return undefined;
    const found = (await Promise.all(available.map(async company => {
      try {
        const core = await this.engine(company, signal);
        if (!core.features?.has("collab_v7") || !core.authContext) return undefined;
        const sender = await withGatewayCompany(company, () => this.sender(company, core, signal, pane));
        if (!sender.presence) return undefined;
        await withGatewayCompany(company, () => withGatewayAuth(core.authContext!, () =>
          checkedToolCall(TOOL.read, { v7: { session_id: sender.id, view: "thread", id: ref } }, signal ?? AbortSignal.timeout(10_000))));
        return company;
      } catch { return undefined; }
    }))).filter(id => id !== undefined);
    if (found.length > 1) throw new CompanyRoutingError(`ambiguous_company: ${ref} resolves in ${found.join(", ")}. Next: pass company.`);
    return found[0];
  }

  async sender(company: MegamindCompanyId, core: MegamindCore, signal?: AbortSignal, pane?: string): Promise<CompanySender> {
    const lifetime = this.lifetime.signal;
    const setupSignal = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    setupSignal.throwIfAborted();
    let entry = this.senders.get(company);
    if (entry?.core !== core) {
      const v7 = core.features?.has("inbox_eligible_only") === true;
      const personal = this.personal;
      const visible = v7 && personal !== undefined && personal.session_id === pane;
      const hidden = v7 && !visible && core.features?.has("hidden_sessions") === true;
      const hex = pane && core.authContext && createHash("sha256").update(JSON.stringify([pane, company, core.authContext.endpoint, core.authContext.credentialHash])).digest("hex");
      const id = visible ? personal.session_id : hidden && hex ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}` : randomUUID();
      const pending = (async (): Promise<CompanySender> => {
        if (visible) await this.helloPersonal(core, setupSignal);
        else if (hidden) await core.hello({ session_id: id, harness: "pi", project_id: "unscoped", label: "Hidden Pi", hidden: true }, setupSignal);
        else if (!core.features?.has("held_delivery")) throw new CompanyRoutingError(`This company does not support sending without presence.${NO_REPLIES}`);
        return { core, id, presence: visible ? "visible" : hidden ? "hidden" : undefined, sent: new Set() };
      })();
      entry = { core, pending };
      this.senders.set(company, entry);
      const created = entry;
      void pending.catch(() => { if (this.senders.get(company) === created) this.senders.delete(company); });
    }
    return entry.pending;
  }

  track(sender: CompanySender, id?: string): void {
    if (!sender.presence || !id) return;
    sender.sent.add(id);
    if (sender.sent.size > 500) sender.sent.delete(sender.sent.values().next().value!);
  }

  async replies(company: MegamindCompanyId, inserted: ReadonlySet<string> = new Set()): Promise<CoreItem[]> {
    const entry = this.senders.get(company);
    if (!entry) return [];
    const sender = await entry.pending;
    if (!sender.presence) return [];
    // One consumer owns each batch; a manual read never duplicates a background read.
    if (sender.polling) return [];
    const signal = this.lifetime.signal;
    const pending = withGatewayCompany(company, async () => {
      const { core, id } = sender;
      if (await currentAuthContext() !== core.authContext || this.senders.get(company) !== entry) return [];
      const auth = core.authContext;
      if (!auth) return [];
      return withGatewayAuth(auth, async () => {
        const journal = new IntakeJournal(intakeRoot(), auth, id);
        const pending = await journal.recover(inserted, signal);
        if (pending.length) return pending;
        const batch = await core.readInbox?.(id, "", 20, signal);
        if (Array.isArray(batch) || !batch?.cursor || !batch.items.length) return [];
        await journal.stage(id, batch.cursor, batch.items);
        return (await journal.recover(inserted, signal)).filter(item => !inserted.has(deliveryKey(item)));
      });
    });
    sender.polling = pending;
    try {
      const items = await pending;
      for (const item of items) this.track(sender, item.reply_ref);
      return items;
    } finally { sender.polling = undefined; }
  }

  usedCompanies(): MegamindCompanyId[] { return [...this.senders.keys()]; }

  async close(reload = false): Promise<void> {
    this.lifetime.abort();
    this.personal = undefined;
    this.confirmedRoutes.clear();
    const entries = [...this.senders];
    this.senders.clear();
    await Promise.allSettled(entries.map(async ([company, entry]) => {
      const sender = await entry.pending;
      if (!sender.presence || (reload && sender.presence === "visible") || !sender.core.authContext) return;
      await withGatewayCompany(company, () => withGatewayAuth(sender.core.authContext!, () =>
        checkedToolCall(TOOL.bye, { session_id: sender.id, summary: "Session ended" }, AbortSignal.timeout(3000))));
    }));
    this.lifetime = new AbortController();
  }
}
