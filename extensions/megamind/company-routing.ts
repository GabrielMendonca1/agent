import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveCore, type CoreItem, type CorePerson, type MegamindCore } from "./core.ts";
import { TOOL } from "./contract.ts";
import { checkedToolCall, currentAuthContext, withGatewayAuth, withGatewayCompany } from "./gateway.ts";
import { companyOf, megamindProfile, otherEnrollments, type MegamindCompanyId } from "./profile.ts";
export class CompanyRoutingError extends Error {}

export const NO_REPLIES = " Replies cannot come back to this terminal.";
export type CompanyRoute = { company: MegamindCompanyId; crossFrom?: MegamindCompanyId };

export type CompanySender = {
  core: MegamindCore;
  id: string;
  hidden: boolean;
  cursor: string;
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
  private readonly confirmedRoutes = new Set<string>();
  private lifetime = new AbortController();

  configured(): MegamindCompanyId[] {
    return otherEnrollments({ id: "personal" }).map(company => company.id);
  }

  async engine(company: MegamindCompanyId, signal?: AbortSignal): Promise<MegamindCore> {
    return withGatewayCompany(company, () => resolveCore(signal, true, undefined, false, this.lifetime.signal));
  }

  async select(explicit: unknown, target: string, sending: boolean, confirmed: boolean,
    primaryCore: () => Promise<MegamindCore>, signal?: AbortSignal): Promise<CompanyRoute | undefined> {
    const profile = megamindProfile();
    const primary = companyOf(profile.id)?.id;
    const personal = profile.id === "personal";
    if (!personal && !primary) return undefined;
    const available = personal ? this.configured() : otherEnrollments(profile).map(company => company.id);
    let company: MegamindCompanyId | undefined;
    if (explicit !== undefined) {
      if (explicit !== "arca" && explicit !== "omni") throw new CompanyRoutingError("invalid_request: company must be arca or omni");
      if (explicit === primary) return undefined;
      if (!available.includes(explicit)) throw new CompanyRoutingError("not_found");
      company = explicit;
    } else if (target && (personal || (sending && available.length))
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
      if (found.length > 1) throw new CompanyRoutingError(`ambiguous_company: ${found.join(", ")}`);
      company = found[0];
      if (!company && !personal) return undefined;
    } else if (personal && !target) {
      if (available.length > 1) throw new CompanyRoutingError(`ambiguous_company: ${available.join(", ")}`);
      company = available[0];
    }
    if (!company) {
      if (!personal) return undefined;
      throw new CompanyRoutingError("not_found");
    }
    if (sending && primary) {
      const key = `${primary}:${company}`;
      if (confirmed) this.confirmedRoutes.add(key);
      if (!this.confirmedRoutes.has(key)) throw new CompanyRoutingError("cross_company_requires_confirmation");
    }
    return { company, ...(sending && primary ? { crossFrom: primary } : {}) };
  }

  async sender(company: MegamindCompanyId, core: MegamindCore, signal?: AbortSignal): Promise<CompanySender> {
    let entry = this.senders.get(company);
    if (entry?.core !== core) {
      const id = randomUUID();
      const hidden = core.features?.has("hidden_sessions") === true;
      const pending = (async (): Promise<CompanySender> => {
        if (hidden) await checkedToolCall(TOOL.hello, { session_id: id, harness: "pi", project_id: "unscoped", label: "Pi", hidden: true }, signal);
        else if (!core.features?.has("held_delivery")) throw new CompanyRoutingError(`This company does not support sending without presence.${NO_REPLIES}`);
        return { core, id, hidden, cursor: "", sent: new Set() };
      })();
      entry = { core, pending };
      this.senders.set(company, entry);
      const created = entry;
      void pending.catch(() => { if (this.senders.get(company) === created) this.senders.delete(company); });
    }
    return entry.pending;
  }

  track(sender: CompanySender, id?: string): void {
    if (!sender.hidden || !id) return;
    sender.sent.add(id);
    if (sender.sent.size > 500) sender.sent.delete(sender.sent.values().next().value!);
  }

  async replies(company: MegamindCompanyId): Promise<CoreItem[]> {
    const entry = this.senders.get(company);
    if (!entry) return [];
    const sender = await entry.pending;
    if (!sender.hidden) return [];
    // One consumer owns each batch; a manual read never duplicates a background read.
    if (sender.polling) return [];
    const signal = this.lifetime.signal;
    const pending = withGatewayCompany(company, async () => {
      const { core, id } = sender;
      if (await currentAuthContext() !== core.authContext || this.senders.get(company) !== entry) return [];
      const batch = await core.readInbox?.(id, sender.cursor, 20, signal) ?? await core.read(id, { limit: 20 }, signal);
      signal.throwIfAborted();
      const items = Array.isArray(batch) ? batch : batch.items;
      if (core.acknowledges && items.length) await core.ack(id, items.map(item => item.id), signal);
      if (!Array.isArray(batch) && batch.cursor !== undefined) sender.cursor = batch.cursor;
      return items.filter(item => (item.kind === "reply" && sender.sent.has(item.id))
        || (item.kind === "message" && !!item.reply_to && sender.sent.has(item.reply_to)));
    });
    sender.polling = pending;
    try { return await pending; } finally { sender.polling = undefined; }
  }

  usedCompanies(): MegamindCompanyId[] { return [...this.senders.keys()]; }

  async close(): Promise<void> {
    this.lifetime.abort();
    this.confirmedRoutes.clear();
    const entries = [...this.senders];
    this.senders.clear();
    await Promise.allSettled(entries.map(async ([company, entry]) => {
      const sender = await entry.pending;
      if (!sender.hidden || !sender.core.authContext) return;
      await withGatewayCompany(company, () => withGatewayAuth(sender.core.authContext!, () =>
        checkedToolCall(TOOL.bye, { session_id: sender.id, summary: "Session ended" }, AbortSignal.timeout(3000))));
    }));
    this.lifetime = new AbortController();
  }
}
