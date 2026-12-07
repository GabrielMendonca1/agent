import { forwarded } from "./trust.ts";
// O que chega de fora: formatação de cada item de `read` como bloco fechado e a
// fila local que entrega um item por vez, quando a sessão está ociosa. Sem
// dependência de `pi` e sem transporte: o núcleo (v6 ou v5) entra por `InboxDeps`.
import { isOwnRequest, type CoreItem, type InboxBatch } from "./core.ts";
import { redactBearer, stripControl, text } from "./gateway.ts";
import { decodePercent } from "./egress.ts";

export const INBOX_QUEUE_MAX = 20;
export const INBOX_SEEN_MAX = 500;
export const MESSAGE_TYPE = "arca-megamind-msg";
export const OPERATOR_AUTHORITY = "AUTHORITY: operator (Claude Duet)";
export const AGENT_AUTHORITY = "AUTHORITY: agent data";
export const REQUEST_TITLE_PREFIX = "Request title (agent data): ";
export const MESSAGE_END = "[/arca-megamind]";
const WHO_MAX = 40;

export { optional } from "./gateway.ts";

function escapeMarkers(value: string): string {
  return value.replace(/\[\/arca-megamind\]/giu, (marker) => `⟦${marker.slice(1, -1)}⟧`)
    // Any Unicode space (a nonbreaking one renders like ASCII) may sit inside a forged marker.
    .replace(/\[(?=\s*MM(?![\p{L}\p{N}])|\s*\/?\s*(?:arca-)?megamind)/giu, "⟦")
    .replace(/AUTHORITY:/giu, (marker) => `${marker.slice(0, -1)}\\:`);
}

/** Sender metadata: one line, no framing characters, controls or format chars. */
export function safeInline(value: string | undefined, max = WHO_MAX): string {
  return escapeMarkers(stripControl((value ?? "").replace(/[\r\n]/gu, " ")))
    .replace(/[\[\]]/gu, " ").trim().slice(0, max).trim();
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/giu;
const SECRET_QUERY = new Set(["token", "access_token", "key", "api_key", "sig", "signature", "password", "secret", "code"]);

export function redactLinks(value: string): string {
  return value.replace(URL_PATTERN, (url) => {
    const fragment = url.indexOf("#");
    const query = url.indexOf("?");
    if (query < 0 || (fragment >= 0 && fragment < query)) return url;
    const end = fragment < 0 ? url.length : fragment;
    const params = url.slice(query + 1, end).split("&").map((param) => {
      const i = param.indexOf("=");
      if (i < 0) return param;
      return SECRET_QUERY.has(decodePercent(param.slice(0, i)).toLowerCase()) ? `${param.slice(0, i + 1)}REDACTED` : param;
    });
    return `${url.slice(0, query + 1)}${params.join("&")}${url.slice(end)}`;
  });
}

export function safeBody(body: string): string {
  return escapeMarkers(redactLinks(body).split(/\r?\n/u).map((line) => stripControl(line)).join("\n"));
}

export type ItemAuthority = (item: CoreItem, field: "body" | "result") => boolean;
export type ResolveItemAuthority = (items: CoreItem[]) => Promise<ItemAuthority | undefined>;

export type ItemTrust = (item: CoreItem, field: "body" | "result") => "owner" | "member" | "data";

/** Os arquivos de uma mensagem e como baixá-los; vazio quando não há. */
export function attachmentLine(item: CoreItem): string {
  if (!item.attachments?.length) return "";
  const files = item.attachments
    .map((file) => `${safeInline(file.name, 255)}${file.size !== undefined ? ` (${Math.max(1, Math.round(file.size / 1024))} KB)` : ""}`)
    .join(", ");
  const names = JSON.stringify(item.attachments.map((file) => safeInline(file.name, 255)));
  return `attachments: ${files} · megamind_fetch {message_id: "${safeInline(item.id, 64)}", names: ${names}}`;
}

/** Steer notice when a remote partner session is editing the same files (model-only, never displayed). */
export function overlapNotice(o: { who: string; owner?: string; branch?: string; paths: string; sameBranch?: boolean; hint: string }): string {
  const line = `${o.who}${o.owner ? ` (${o.owner})` : ""} is editing the same files${o.branch ? ` on branch ${o.branch}` : ""}: ${o.paths}`;
  return `[arca-megamind] FILE OVERLAP: ${line}${o.sameBranch ? " (same branch as yours)" : ""}.`
    + ` Talk to them before continuing in these files. ${o.hint} A notice, not a block.`;
}

/** S2+ marks actor-addressed asks explicit; v6 read rewrites `to` to the receiving session. */
export function isActorRequest(item: CoreItem): boolean {
  return item.kind === "ask" && item.explicit === true;
}

export function formatInboxItem(item: CoreItem, project?: string, room?: string, trust?: ItemTrust, history = false): string {
  const raw = item.body ?? text(item.task?.body) ?? "";
  const displayed = raw.replace(/^\s*forward-of:[^\n]*\n?/gimu, "");
  const parts = Array.isArray(item.message?.parts) ? item.message.parts : [];
  const projected = parts.map(part => part?.type === "text" && typeof part.text === "string"
    ? (history ? "[data] " : `[${safeInline(part.provenance)}] `) + safeBody(part.text)
    : part?.type === "link" && typeof part.url === "string" ? `[data] ${safeBody(part.url)}` : "").filter(Boolean);
  // Which of the person's sessions wrote it (Wave 2): its label and id, so a
  // report reads as "who · which pane" and a reply can target that session.
  const handle = safeInline(item.from.handle) || "?";
  const label = safeInline(item.from.label, 80).replace(/→/gu, "->");
  const author = `${handle}${label && label !== handle ? ` · ${label}` : ""}${item.from.session_id ? ` (session ${safeInline(item.from.session_id, 64)})` : ""}`;
  const ref = safeInline(item.reply_ref ?? text(item.message?.thread) ?? text(item.task?.thread), 128) || "-";
  const authority = history || forwarded(raw) ? "data" : trust?.(item, "body") ?? "data";
  const address = safeInline(item.to ?? project ?? room, 128) || "inbox";
  const header = `[MM ${safeInline(item.id, 64)} ${author} → ${address} ref=${ref}]`;
  return [header, "[megamind]", item.repo ? `repo: ${safeInline(item.repo, 160)}` : "",
    // A reply without its status reads the same for accepted, done and failed.
    item.kind === "ask" || item.kind === "reply" ? `${item.kind === "ask" ? "task" : `reply${item.ask?.status ? ` (${safeInline(item.ask.status, 32)})` : ""}`}${item.ask?.title ? `: ${safeInline(item.ask.title, 120)}` : ""}` : "",
    ...(projected.length ? projected : item.body_placeholder ? [] : [`[${authority === "owner" ? "you" : authority}] ${safeBody(displayed)}`]),
    item.result ? `[${history ? "data" : trust?.(item, "result") ?? "data"}] ${safeBody(item.result)}` : "",
    "[/megamind]", attachmentLine(item)].filter(Boolean).join("\n");
}

/**
 * Heurística de segredo, compartilhada por tudo que sai desta máquina (nota de
 * presença, mensagem, pedido, resposta e resumo de fim de sessão). Prefixos
 * conhecidos de credencial, campos nomeados, JWT e URL com credencial.
 */
/** Corta em `max` **bytes** (o contrato conta bytes, não chars). */
export function cutBytes(value: string, max: number): string {
  if (Buffer.byteLength(value, "utf8") <= max) return value;
  let cut = value.slice(0, max);
  while (cut.length > 0 && Buffer.byteLength(cut, "utf8") > max) cut = cut.slice(0, -1);
  return cut;
}

/** Texto que sai desta máquina: Bearer redigido, controle fora, teto de tamanho. */
export function outgoing(value: unknown, max: number): string {
  return cutBytes(stripControl(redactBearer(redactLinks(text(value) ?? ""))), max);
}

/** Campo de uma linha só: a quebra vira espaço antes de o controle ser removido. */
export function oneLine(value: unknown): string {
  return (text(value) ?? "").replace(/[\r\n]+/gu, " ");
}

export { looksSecret } from "./egress.ts";

export const SECRET_MSG = "looks like a secret; Megamind never carries tokens, passwords or keys";

export type InboxDeps = {
  /** Lê a caixa desta sessão (v6 `read`, v5 `inbox`). */
  fetch: (session_id: string, cursor: string, limit: number) => Promise<CoreItem[] | InboxBatch>;
  /** Confirma a entrega; na v6 é no-op porque `read` já confirmou. */
  ack: (session_id: string, ids: string[]) => Promise<void>;
  /** `true` só na v5: lá o item volta na próxima leitura até o ack. */
  acknowledges: boolean;
  /** Entrega o texto; o Pi aguarda confirmação explícita pelo histórico. */
  deliver: (text: string, signal: AbortSignal, marker: string) => void | Promise<void> | "await-insertion";
  followUp?: (items: CoreItem[], markers: string[], signal: AbortSignal, reserve: () => void) => Promise<boolean>;
  deliveryTimeoutMs?: number;
  deliveryRetryMs?: number;
  now?: () => number;
  onDiscarded?: (count: number) => void;
  warn: (error: unknown, category?: "malformed" | "parked") => void;
  /** Item entregue: o chamador atualiza o estado do pedido. */
  onDelivered?: (item: CoreItem) => void;
  /** Item gave up automatic delivery; a staged v7 item must be recorded as consumed or it blocks intake. */
  onParked?: (item: CoreItem, reason: string) => void;
  itemAuthority?: ResolveItemAuthority;
  canDeliver?: () => boolean;
  /** Cheap pre-check: may this item steer a running turn? followUp verifies the authority again. */
  steerable?: (item: CoreItem) => boolean;
  /** Empresa do Megamind quando não é a padrão: vai na primeira linha do bloco. */
  megamind?: () => string | undefined;
};

// Contrato com brain-live/ask-user-requests.mjs; sem dependência entre instalações.
export function isAskUserItem(item: CoreItem): boolean {
  if (item.kind === "ask") return /(?:^|\n)\[ask_user\](?:\r?\n|$)/u.test(item.body ?? "");
  if (item.kind !== "reply") return false;
  const ids = (globalThis as Record<symbol, unknown>)[Symbol.for("agent.askUser.requests")];
  return ids instanceof Set && ids.has(item.id);
}

type Entry = { key: string; id: string; item: CoreItem; retryAt?: number; failures?: number; awaitingInsertion?: boolean; insertionDeadline?: number; deliveryAttempts?: number; manualDelivery?: boolean };
class InsertionTimeout extends Error {}

const INSERTION_DEADLINE_MS = 30_000;
const MAX_DELIVERY_ATTEMPTS = 5;
const DELIVERY_TIMEOUT_MS = 45_000;
const DELIVERY_RETRY_MS = [10_000, 20_000, 40_000, 60_000] as const;

function baseKey(item: CoreItem): string {
  return `${item.kind}:${item.id}${item.version === undefined ? "" : `:${item.version}`}`;
}

// Uma atualização de status é outro item, mesmo quando o id do pedido é o mesmo:
// sem versão, `accepted` e depois `done` não podem colidir na deduplicação.
function keyOf(item: CoreItem): string {
  return `${baseKey(item)}${item.version === undefined && item.ask?.status ? `:${item.ask.status}` : ""}`;
}

function insertionMarker(item: CoreItem): string {
  return `${baseKey(item)}:${item.ask?.status ?? ""}`;
}

/** Fila local da caixa: lê, entrega quando ocioso e confirma depois de entregar. */
export class Inbox {
  private queue: Entry[] = [];
  // Fora dos lotes/recibos. Se o Pi cair, estes itens em memória se perdem.
  private parked: Entry[] = [];
  /** Um envio estacionado por timeout ainda pode entrar no histórico. */
  private parkedInFlight = new Set<string>();
  /** Chaves já enfileiradas nesta sessão: nunca entregar duas vezes. */
  private seen = new Set<string>();
  /** Entregues cujo `acknowledge` ainda não confirmou: o ack é reenviado. */
  private pendingAck = new Set<string>();
  private polling?: { done: Promise<void> };
  private delivering?: { entry: Entry; entries?: Entry[]; controller: AbortController };
  /** Recibo opaco do lote local; só é reenviado depois de esvaziar a fila. */
  private cursor?: string;
  private polledAt = 0;

  constructor(private readonly deps: InboxDeps) {}

  get lastPollAt(): number {
    return this.polledAt;
  }

  get full(): boolean {
    return this.queue.length >= INBOX_QUEUE_MAX;
  }

  get queued(): number { return this.queue.length; }

  get parkedCount(): number { return this.parked.filter(entry => entry.manualDelivery).length; }

  get pending(): number {
    return this.queue.length + this.parked.length;
  }

  reset(): void {
    this.queue = [];
    this.parked = [];
    this.parkedInFlight.clear();
    this.seen = new Set();
    this.pendingAck = new Set();
    this.polling = undefined;
    const delivery = this.delivering;
    this.delivering = undefined;
    delivery?.controller.abort();
    this.cursor = undefined;
    this.polledAt = 0;
  }

  push(item: CoreItem): boolean {
    const key = keyOf(item);
    if (this.full || this.seen.has(key) || this.pendingAck.has(key) || this.parkedInFlight.has(insertionMarker(item)) || this.parked.some((entry) => entry.key === key)) return false;
    this.seen.add(key);
    this.queue.push({ key, id: item.id, item });
    return true;
  }

  get pollBlocked(): boolean {
    return this.full || (!this.deps.followUp && this.delivering !== undefined)
      || (this.cursor !== undefined && (this.queue.length > 0 || this.parkedCount > 0));
  }

  /** Lê a caixa; nunca lança (erro vira aviso do chamador). */
  poll(session_id: string, at: number): Promise<void> {
    if (this.polling) return this.polling.done;
    if (this.pollBlocked) return Promise.resolve();
    this.polledAt = at;
    const limit = INBOX_QUEUE_MAX - this.queue.length;
    const poll = { done: Promise.resolve().then(() => this.pollOnce(session_id, limit, poll)) };
    this.polling = poll;
    return poll.done;
  }

  private async pollOnce(session_id: string, limit: number, poll: { done: Promise<void> }): Promise<void> {
    try {
      if (this.polling !== poll) return;
      const items = await this.deps.fetch(session_id, this.cursor ?? "", limit);
      if (this.polling !== poll) return; // reset durante a chamada
      if (!Array.isArray(items)) {
        // Um lote por vez. Não use `seen` por ID: um status novo do mesmo
        // pedido é outro item para o protocolo versionado.
        this.queue = items.items.filter((item) => !isAskUserItem(item) && !isOwnRequest(item, session_id) && !this.parkedInFlight.has(insertionMarker(item))).map((item) => ({
          item, id: item.id, key: keyOf(item),
        }));
        this.cursor = items.cursor;
        if (items.discarded) this.deps.onDiscarded?.(items.discarded);
        if (items.malformed?.length) this.deps.warn(new Error(`Megamind discarded malformed inbox items: ${items.malformed.join(", ")}`), "malformed");
        return;
      }
      const live = new Set<string>();
      for (const item of items) {
        const key = keyOf(item);
        live.add(key);
        // Já entregue mas sem ack confirmado: reenvia o ack, nunca reentrega.
        if (this.pendingAck.has(key)) {
          void this.ack(session_id, key, item.id);
          continue;
        }
        // Escalações humanas e ecos: confirma sem abrir pedido no agente.
        if (isOwnRequest(item, session_id) || (item.version === undefined && isAskUserItem(item))) {
          this.pendingAck.add(key);
          void this.ack(session_id, key, item.id);
          continue;
        }
        this.push(item);
      }
      // Na v6 o item só aparece uma vez (a leitura já confirmou): podar por
      // "sumiu da caixa" apagaria a fila inteira antes de ela ser entregue.
      if (this.deps.acknowledges) this.prune(live);
    } catch (error) {
      if (this.polling === poll) this.deps.warn(error);

    } finally {
      if (this.polling === poll) this.polling = undefined;
    }
  }

  /** Só agenda quando nenhum item pode sair agora. */
  nextRetryAt(idle = true): number | undefined {
    if (!idle || this.delivering || this.polling || !this.queue.length) return undefined;
    const at = Math.min(...this.queue.filter((entry) => !entry.awaitingInsertion).map((entry) => entry.retryAt ?? 0));
    if (!Number.isFinite(at)) return undefined;
    return at > (this.deps.now ?? Date.now)() ? at : undefined;
  }

  nextInsertionDeadline(): number | undefined {
    return this.queue.find(entry => entry.insertionDeadline !== undefined)?.insertionDeadline;
  }

  // Caller must have checked session history and verified Pi is idle.
  releaseExpiredReservations(at: number): void {
    for (const entry of this.queue) {
      if (entry.insertionDeadline !== undefined && entry.insertionDeadline <= at) {
        this.releaseReservation(entry, "not inserted into the session");
      }
    }
  }

  private releaseReservation(entry: Entry, reason: string): void {
    entry.insertionDeadline = undefined;
    entry.awaitingInsertion = false;
    if ((entry.deliveryAttempts ?? 0) < 2 || !this.queue.includes(entry)) return;
    this.queue = this.queue.filter(queued => queued !== entry);
    // The cursor covers all items in a batch, so hold it until manual delivery or late insertion.
    entry.manualDelivery = true;
    this.parked.push(entry);
    this.parkedItem(entry, `${reason} after ${entry.deliveryAttempts} attempts`);
  }

  private parkedItem(entry: Entry, reason: string, warn = true): void {
    try {
      this.deps.onParked?.(entry.item, reason);
    } catch (error) {
      this.deps.warn(error);
    }
    if (warn) this.deps.warn(new Error(`Megamind inbox item ${entry.id} parked: ${reason}`), "parked");
  }

  /** Reconhece inserções tardias, inclusive após timeout ou estacionamento. */
  confirmInserted(session_id: string, markers: ReadonlySet<string>): boolean {
    let confirmed = false;
    for (const entry of this.queue) {
      if (!markers.has(insertionMarker(entry.item))) continue;
      this.finishDelivery(session_id, entry);
      confirmed = true;
    }
    this.parked = this.parked.filter((entry) => {
      if (!markers.has(insertionMarker(entry.item))) return true;
      if (entry.manualDelivery) this.delivered(session_id, entry);
      else this.trackDelivered(entry);
      confirmed = true;
      return false;
    });
    return confirmed;
  }

  private finishDelivery(session_id: string, entry: Entry): void {
    this.queue = this.queue.filter((queued) => queued !== entry);
    if (!this.deps.followUp && this.delivering?.entry === entry) {
      const { controller } = this.delivering;
      this.delivering = undefined;
      controller.abort();
    }
    this.delivered(session_id, entry);
  }

  /** Entrega um item; um follow-up pendente ainda não libera o recibo. */
  drain(session_id: string, idle: boolean): void | Promise<void> {
    if (this.deps.followUp) return this.queueFollowUps(idle);
    if (!idle || this.polling || this.delivering) return;
    const entry = this.queue.find(({ retryAt }) => retryAt === undefined || retryAt <= (this.deps.now ?? Date.now)());
    if (!entry) return;
    const controller = new AbortController();
    const attempt = this.delivering = { entry, controller };
    const finish = () => {
      if (this.delivering !== attempt) return; // reset durante a entrega
      this.finishDelivery(session_id, entry);
    };
    const failed = (error: unknown) => {
      if (this.delivering !== attempt) return;
      this.delivering = undefined;
      // Timeout não cancela o envio do Pi: os próximos ciclos só esperam pelo mesmo marcador.
      entry.awaitingInsertion = error instanceof InsertionTimeout;
      const failures = entry.failures = (entry.failures ?? 0) + 1;
      this.queue = this.queue.filter((queued) => queued !== entry);
      if (failures >= MAX_DELIVERY_ATTEMPTS) {
        this.parked.push(entry);
        if (entry.awaitingInsertion) this.parkedInFlight.add(insertionMarker(entry.item));
        if (this.deps.acknowledges) {
          this.pendingAck.add(entry.key);
          void this.ack(session_id, entry.key, entry.id);
        }
        this.parkedItem(entry, `delivery failed after ${failures} attempts`, false);
        this.deps.warn(new Error(`Megamind inbox item ${entry.id} parked after ${failures} attempts; use megamind_read`), "parked");
        return;
      }
      entry.retryAt = (this.deps.now ?? Date.now)() + (this.deps.deliveryRetryMs ?? DELIVERY_RETRY_MS[failures - 1]!);
      // Recoloque no fim do lote para que as tentativas não passem à frente dos demais.
      this.queue.push(entry);
      this.deps.warn(error);
    };
    const deliver = (authority?: ItemAuthority) => {
      if (this.delivering !== attempt) return;
      if (!entry.awaitingInsertion && this.deps.canDeliver?.() === false) {
        this.delivering = undefined;
        return;
      }
      const delivery = entry.awaitingInsertion ? "await-insertion" : this.deps.deliver(
        formatInboxItem(entry.item, undefined, this.deps.megamind?.(), (item, field) => authority?.(item, field) ? "owner" : "data"),
        controller.signal,
        insertionMarker(entry.item),
      );
      if (delivery) return this.waitForDelivery(delivery === "await-insertion" ? undefined : delivery, controller).then(finish, failed);
      finish();
    };
    try {
      if (!entry.awaitingInsertion && this.deps.itemAuthority) {
        return this.deps.itemAuthority([entry.item]).then(deliver).catch(failed);
      }
      return deliver();
    } catch (error) {
      failed(error);
    }
  }

  private async queueFollowUps(idle: boolean): Promise<void> {
    // While a turn runs only items the owner sent may go in, as steering.
    if ((!idle && !this.deps.steerable) || this.polling || this.delivering || this.queue.some(entry => entry.awaitingInsertion)) return;
    const now = (this.deps.now ?? Date.now)();
    let entries = this.queue.filter((entry) => (entry.retryAt ?? 0) <= now && (idle || this.deps.steerable!(entry.item)));
    if (entries.some(entry => entry.item.version !== undefined)) entries = entries.slice(0, 1);
    if (!entries.length) return;
    const controller = new AbortController();
    const attempt = this.delivering = { entry: entries[0]!, entries, controller };
    const items = entries.map((entry) => entry.item);
    try {
      if (idle && this.deps.canDeliver?.() === false) return;
      await this.deps.followUp!(items, items.map(insertionMarker), controller.signal, () => {
        // Reserve at enqueue, not during downloads or authority verification.
        const deadline = (this.deps.now ?? Date.now)() + INSERTION_DEADLINE_MS;
        for (const entry of entries) {
          entry.deliveryAttempts = (entry.deliveryAttempts ?? 0) + 1;
          entry.awaitingInsertion = true;
          entry.insertionDeadline = deadline;
        }
      });
    } catch (error) {
      if (this.delivering !== attempt) return;
      for (const entry of entries) {
        this.releaseReservation(entry, "follow-up failed");
        const failures = entry.failures = (entry.failures ?? 0) + 1;
        if (failures >= MAX_DELIVERY_ATTEMPTS && this.queue.includes(entry)) {
          this.queue = this.queue.filter(queued => queued !== entry);
          entry.manualDelivery = true;
          this.parked.push(entry);
          this.parkedItem(entry, `delivery failed after ${failures} attempts`);
          continue;
        }
        entry.retryAt = (this.deps.now ?? Date.now)() + (this.deps.deliveryRetryMs ?? DELIVERY_RETRY_MS[Math.min(failures, DELIVERY_RETRY_MS.length) - 1]!);
      }
      this.deps.warn(error);
    } finally {
      if (this.delivering === attempt) this.delivering = undefined;
    }

  }

  private async waitForDelivery(delivery: Promise<void> | undefined, controller: AbortController): Promise<void> {
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(new InsertionTimeout("Megamind inbox insertion timed out")),
      this.deps.deliveryTimeoutMs ?? DELIVERY_TIMEOUT_MS);
    timeout.unref?.();
    let abort: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      await (delivery ? Promise.race([cancelled, delivery]) : cancelled);
    } finally {
      clearTimeout(timeout);
      if (abort) signal.removeEventListener("abort", abort);
    }
  }

  private delivered(session_id: string, entry: Entry): void {
    if (this.cursor === undefined) this.pendingAck.add(entry.key);
    this.trackDelivered(entry);
    if (this.cursor === undefined) void this.ack(session_id, entry.key, entry.id);
  }

  private trackDelivered(entry: Entry): void {
    try {
      this.deps.onDelivered?.(entry.item);
    } catch (error) {
      this.deps.warn(error);
    }
  }

  /** Itens locais não precisam de presença nem de um novo ack. */
  takeParked(session_id?: string): CoreItem[] {
    const readable: CoreItem[] = [];
    this.parked = this.parked.filter((entry) => {
      // Sem confirmação nem falha atribuível, só o reset libera este estado.
      if (this.parkedInFlight.has(insertionMarker(entry.item))) return true;
      if (session_id && entry.manualDelivery) this.delivered(session_id, entry);
      else this.trackDelivered(entry);
      readable.push(entry.item);
      return false;
    });
    return readable;
  }

  /** Esvazia os itens que ainda não foram reservados ao follow-up automático. */
  takeAll(session_id: string): CoreItem[] {
    const reserved = new Set(this.delivering?.entries ?? (this.delivering ? [this.delivering.entry] : []));
    const parked = this.takeParked(session_id);
    if (this.deps.followUp) return parked; // Unconfirmed automatic deliveries stay reserved.
    const entries = this.queue.filter((entry) => !reserved.has(entry) && !entry.awaitingInsertion);
    this.queue = this.queue.filter((entry) => reserved.has(entry) || entry.awaitingInsertion);
    for (const entry of entries) this.delivered(session_id, entry);
    return [...parked, ...entries.map((entry) => entry.item)];
  }

  async ack(session_id: string, key: string, recordId: string): Promise<void> {
    try {
      await this.deps.ack(session_id, [recordId]);
      this.pendingAck.delete(key);
    } catch (error) {
      this.deps.warn(error);
    }
  }

  /** Chave que sumiu da caixa e não espera entrega não precisa de memória. */
  prune(live: Set<string>): void {
    // Enfileirado que sumiu da caixa: outra sessão do mesmo device já entregou e
    // deu ack. Entregar agora seria duplicata — descarta.
    this.queue = this.queue.filter((entry) => live.has(entry.key));
    const queued = new Set(this.queue.map((entry) => entry.key));
    // Outra sessão do mesmo device pode ter dado o ack: chave fora da caixa não fica pendente.
    for (const key of this.pendingAck) {
      if (!live.has(key) && !queued.has(key)) this.pendingAck.delete(key);
    }
    for (const key of this.seen) {
      if (!live.has(key) && !this.pendingAck.has(key) && !queued.has(key)) this.seen.delete(key);
    }
    for (const key of this.seen) {
      if (this.seen.size <= INBOX_SEEN_MAX) break;
      if (!this.pendingAck.has(key) && !queued.has(key)) this.seen.delete(key);
    }
  }
}
