// Anthropic: renew the last real request at 90% of its TTL, at most three times
// per pause. No project history. Keep the session budget across restarts.
// The other hooks report cache changes and defer optional compaction while warm.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bindSessionCachePolicy, compactionDecision, idleCompactionAt, idleCompactionDecision, idleCompactMinTokens, fingerprint, firstChangedSegment, CALL_KIND, modelSwitchEstimate, openaiCacheKey, prefetchPayload, warmPlan } from "../../core/cache-policy.mjs";
import { isChild } from "../../core/client.mjs";
import { CompactionEpoch, branchOf } from "./lib/compaction-epoch.ts";

const MAX_IDLE_PINGS = 3;
// Persist only numerical totals by refresh number. Never store prompts, paths or pause history.
function pingTotals() {
  return { attempts: 0, hits: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0, returns: 0, reused: 0 };
}
type PingTotals = ReturnType<typeof pingTotals>;
const SPEND_RETENTION_MS = 30 * 24 * 3600 * 1000;

type Payload = Record<string, any>;
const isPayload = (value: unknown): value is Payload => !!value && typeof value === "object" && !Array.isArray(value);

const ttlOf = (p: Payload): number => {
  const all = [
    ...(Array.isArray(p.system) ? p.system : []),
    ...(p.tools ?? []),
    ...((p.messages ?? []) as any[]).flatMap((m) => (Array.isArray(m.content) ? m.content : [])),
  ].map((b: any) => b?.cache_control).filter(Boolean);
  if (!all.length) return 0;
  return all.some((c: any) => c.ttl === "1h") ? 3600 : 300;
};

const MAX_PING_USD = Number(process.env.AGENT_CACHE_KEEPER_MAX_PING_USD ?? 0.5);

/**
 * Lane de message threads da Anthropic (chave de API, Pi ≥ 1.5.2): o payload guardado é o request
 * completo (before_provider_request roda antes de o provider aplicar a thread) e leva o beta
 * `message-threads-*` em `betas`. O request real seguinte sai como `thread: continue` só com as
 * mensagens novas; o ping sairia completo e sem `thread`. Que esse ping aqueça o cache que a
 * continuação lê não dá para provar sem chamada real, e um erro aqui paga escrita do contexto
 * inteiro. Então o keeper não aquece nessa lane e diz por quê (`message-threads`).
 * A lane OAuth (pi-black) não usa threads e não leva esse beta.
 */
export const usesMessageThreads = (p: Payload | undefined): boolean =>
  !!p && ("thread" in p || (Array.isArray(p.betas) && p.betas.some((b: unknown) => typeof b === "string" && b.startsWith("message-threads-"))));
const THREADS_SKIP = "message-threads";

export default function cacheKeeper(pi: ExtensionAPI) {
  // O aquecedor nativo do Pi (`cacheWarming`, padrão "idle" desde a 1.5.1) fica parado sempre,
  // inclusive com AGENT_CACHE_KEEPER=0: desligar o keeper não pode ligar outro aquecedor pago.
  pi.on("cache_warming_decision", async () => ({ action: "stop" as const }));
  if (process.env.AGENT_CACHE_KEEPER === "0") return;
  const child = isChild();
  const configuredSessionUsd = Number(process.env.AGENT_CACHE_KEEPER_MAX_SESSION_USD ?? 5);
  const maxSessionUsd = Number.isFinite(configuredSessionUsd) && configuredSessionUsd >= 0 ? configuredSessionUsd : 5;

  // H — vale também em subagentes: chave do prefixo estável quando falta ou é por sessão de filho.
  pi.on("before_provider_request", ({ payload }) => {
    if (!isPayload(payload)) return;
    const key = openaiCacheKey(payload, { child });
    if (key) return { ...payload, prompt_cache_key: key };
  });
  // E — filho de prefetch (AGENT_CACHE_PREFETCH=1, lançado pelo runner com tarefa "."): o 1º
  // request só escreve tools+system no cache (max_tokens 1, sem thinking) e o processo sai logo
  // depois da resposta, antes de o Pi tratar o `length` como recuperável (compactação/retry).
  // Fora da Anthropic sai antes de qualquer request. Limite: um request, 60 s.
  if (child && process.env.AGENT_CACHE_PREFETCH === "1") {
    const noExit = process.env.AGENT_CACHE_PREFETCH_NO_EXIT === "1"; // só testes
    const exit = (code: number) => { if (!noExit) process.exit(code); };
    let sent = false;
    pi.on("session_start", (_e, ctx) => {
      if ((ctx.model as any)?.api !== "anthropic-messages") exit(3);
      setTimeout(() => exit(4), 60_000).unref?.();
    });
    pi.on("before_provider_request", event => {
      const warm = sent ? undefined : prefetchPayload(event.payload);
      if (!warm) { exit(3); return; }
      sent = true;
      return warm;
    });
    pi.on("message_end", (event: any) => { if (sent && event?.message?.role === "assistant") exit(event.message.stopReason === "error" ? 5 : 0); });
  }
  if (child) return;

  // Payload preso ao modelo que o enviou: o ping só reusa com o MESMO provider/modelo Anthropic.
  type Bound = { provider: string; id: string; api: string };
  let last: { payload: Payload; at: number; model: Bound } | undefined;
  let pendingModel: Bound | undefined;
  let cycle = 0;
  let refreshController: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleSince: number | undefined;
  let warmUntil: number | undefined;
  let stats = { pings: 0, misses: 0, cost: 0, estimatedCost: 0 };
  let byPing = Array.from({ length: MAX_IDLE_PINGS }, pingTotals);
  // Each refresh extends only the interval *after* the preceding TTL would have expired.
  const windows: { from: number; until: number; totals: PingTotals }[] = [];
  let returning: PingTotals | undefined;
  let sessionId: string | undefined;
  let lastSkip: string | undefined;
  let ctxRef: ExtensionContext | undefined;
  let prevFp: ReturnType<typeof fingerprint>;
  let requestBreak: ReturnType<typeof firstChangedSegment> | undefined;
  let lastDrop: ReturnType<typeof firstChangedSegment> | undefined;
  let deferredTurns = 0;
  // I — compactação ociosa: um disparo por pausa.
  // On by default (the user's decision of 18/12): a long pause would otherwise rewrite the whole
  // context into a cold cache. AGENT_IDLE_COMPACT=0 turns it off.
  const idleEnabled = process.env.AGENT_IDLE_COMPACT !== "0";
  const idleMin = idleCompactMinTokens(process.env.AGENT_IDLE_COMPACT_MIN_TOKENS);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleAt: number | undefined;
  let idleCompacting = false;
  // Fim REAL da compactação: o host durável não emite `session_compact`, então o orçamento de
  // adiamento é liberado ao ver a entrada de compactação confirmada no branch ativo.
  const epoch = new CompactionEpoch();
  let checkBeforeRequest = false;
  // The keeper's own idle compaction already called forget(). Don't cancel its completion callback.
  function compacted() {
    checkBeforeRequest = false;
    deferredTurns = 0;
    if (last) forget();
  }
  function noteCompactionDone(ctx: ExtensionContext) {
    if (epoch.observe(branchOf(ctx))) compacted();
  }

  const keeperDir = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".agent"), "cache-keeper");
  const spendDir = join(keeperDir, "spend");
  const spendPath = (id: string) => join(spendDir, createHash("sha256").update(id).digest("hex") + ".json");
  const loadSpend = (id: string | undefined): number => {
    byPing = Array.from({ length: MAX_IDLE_PINGS }, pingTotals);
    if (id === undefined) return 0;
    try {
      const { estimatedCost, byPing: saved } = JSON.parse(readFileSync(spendPath(id), "utf8"));
      byPing.forEach((row, i) => {
        for (const k of Object.keys(row) as (keyof PingTotals)[]) {
          const value = saved?.[i]?.[k];
          if (Number.isFinite(value) && value >= 0) row[k] = value;
        }
      });
      return Number.isFinite(estimatedCost) && estimatedCost >= 0 ? estimatedCost : 0;
    } catch { return 0; }
  };
  const saveSpend = () => {
    if (sessionId === undefined) return;
    const path = spendPath(sessionId);
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      mkdirSync(spendDir, { recursive: true });
      writeFileSync(tmp, JSON.stringify({ estimatedCost: stats.estimatedCost, byPing }) + "\n");
      renameSync(tmp, path);
    } catch {
      try { unlinkSync(tmp); } catch { /* best-effort */ }
    }
  };
  const pruneSpend = () => {
    const cutoff = Date.now() - SPEND_RETENTION_MS;
    try {
      for (const entry of readdirSync(spendDir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[a-f0-9]{64}\.json(?:\.[a-f0-9-]{36}\.tmp)?$/.test(entry.name)) continue;
        const path = join(spendDir, entry.name);
        try { if (statSync(path).mtimeMs < cutoff) unlinkSync(path); } catch { /* best-effort */ }
      }
    } catch { /* diretório ainda não existe ou não pôde ser lido */ }
  };

  const hhmm = (ms: number) => new Date(ms).toTimeString().slice(0, 5);
  const dropLabel = () => lastDrop ? `✂ ${lastDrop.segment === "message" ? `msg#${lastDrop.index}` : lastDrop.segment}` : undefined;
  const status = (text?: string) => {
    if (ctxRef?.hasUI) ctxRef.ui.setStatus("cache-keeper", [text, dropLabel()].filter(Boolean).join(" · ") || undefined);
  };
  const clear = () => {
    if (timer) clearTimeout(timer);
    if (idleTimer) clearTimeout(idleTimer);
    timer = undefined; idleTimer = undefined; idleAt = undefined;
  };

  // I — agenda a compactação ociosa para quando o cache esfriar (coldAt), nunca antes de 54 min parado.
  function planIdleCompaction(ctx: ExtensionContext, coldAt: number) {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined; idleAt = undefined;
    if (!idleEnabled || idleSince === undefined || idleCompacting) return;
    const tokens = ctx.getContextUsage?.()?.tokens ?? 0;
    if (!(tokens >= idleMin)) return;
    const at = idleCompactionAt({ coldAt, idleSince });
    const scheduledCycle = cycle;
    idleAt = at;
    idleTimer = setTimeout(() => {
      idleTimer = undefined; idleAt = undefined;
      if (scheduledCycle !== cycle || idleSince === undefined) return;
      runIdleCompaction(ctx);
    }, Math.max(1000, at - Date.now()));
    idleTimer.unref?.();
  }
  function runIdleCompaction(ctx: ExtensionContext) {
    let editorText = "";
    try { if (ctx.hasUI) editorText = ctx.ui.getEditorText?.() ?? ""; } catch { /* sem editor */ }
    const tokens = ctx.getContextUsage?.()?.tokens ?? 0;
    const decision = idleCompactionDecision({
      enabled: idleEnabled, tokens, minTokens: idleMin,
      idle: ctx.isIdle?.() ?? false, pending: ctx.hasPendingMessages?.() ?? false, editorText,
    });
    if (decision.action !== "compact") return;
    idleCompacting = true;
    forget(); // o resumo muda o prefixo: o payload guardado não serve mais para aquecer
    const runCycle = cycle;

    status("compactando (ocioso)…");
    const done = (text: string, level: "info" | "warning") => {
      if (runCycle !== cycle) return;
      idleCompacting = false;
      status(undefined);
      if (ctx.hasUI) ctx.ui.notify(text, level);
    };
    ctx.compact({
      onComplete: (r: any) => done(`Compactado enquanto ocioso, antes do cache expirar (~${Math.round((r?.tokensBefore ?? tokens) / 1000)}k tokens → resumo). Desligar: AGENT_IDLE_COMPACT=0`, "info"),
      onError: (e: Error) => done(`Compactação ociosa não rodou: ${e.message}`, "warning"),
    });
  }

  // Request real → guarda; refresh do keeper → troca pelo último payload real com max_tokens 1.
  pi.on("before_provider_request", ({ payload: p }, ctx) => {
    if (ctx) syncSession(ctx);
    if (refreshController || !isPayload(p)) return;
    // A new request after a durable compaction belongs to the new prefix; don't
    // discard it at the next refresh just because the host skipped session_compact.
    if (checkBeforeRequest && ctx) {
      checkBeforeRequest = false;
      noteCompactionDone(ctx);
    }
    if (windows.length) {
      const now = Date.now();
      returning = sameModel(last?.model, ctx?.model) ? windows.find(w => w.from <= now && now < w.until)?.totals : undefined;
      windows.length = 0;
    }
    const next = fingerprint(p);
    requestBreak = prevFp ? firstChangedSegment(prevFp, next) : undefined;
    prevFp = next;
    const m = ctx?.model;
    pendingModel = m ? { provider: m.provider, id: m.id, api: m.api } : undefined;
    captureFinal = true; // o runtime Agent entrega o corpo final depois da cadeia inteira
    remember(p, pendingModel);
  });
  // Corpo final (runtime.mjs, depois de tool-lexicon/image-normalize etc.) substitui o parcial.
  let captureFinal = false;
  (globalThis as any)[Symbol.for("agent.cache-keeper.finalPayload")] = (p: Payload) => {
    if (!captureFinal || refreshController) return;
    captureFinal = false;
    remember(p, pendingModel);
  };
  // Esquece o payload e cancela o timer: troca de modelo/provider ou request que não é Anthropic.
  function endCycle() {
    cycle += 1;
    refreshController?.abort();
    refreshController = undefined;
    clear();
  }
  function forget() {
    endCycle();
    last = undefined;
    captureFinal = false;
    windows.length = 0;
    returning = undefined;
    warmUntil = undefined;
    status(undefined);
  }
  const sameModel = (a?: Bound, b?: any) => !!a && !!b && a.provider === b.provider && a.id === b.id;
  function remember(p: Payload, model?: Bound) {
    // Request de outro provider (ou sem modelo conhecido) torna o payload Anthropic guardado velho.
    if (!model || model.api !== "anthropic-messages") { if (p && typeof p === "object") forget(); return; }
    if (!p || !Array.isArray(p.messages) || !("system" in p)) return; // só Messages API da Anthropic
    if (typeof p.model === "string" && p.model !== model.id) return; // corpo de outro modelo (alias/rota)
    if (!ttlOf(p)) return;
    last = { payload: structuredClone(p), at: Date.now(), model };
    warmUntil = last.at + ttlOf(p) * 1000;
  }

  const pingPlan = (ctx: ExtensionContext, payload: Payload) => warmPlan(payload, {
    model: ctx.model, promptTokens: ctx.getContextUsage?.()?.tokens ?? 0, ttlSeconds: ttlOf(payload),
    maxPingUsd: MAX_PING_USD, sessionSpentUsd: stats.estimatedCost, maxSessionUsd,
  });
  function sessionCapReached(ctx: ExtensionContext, payload: Payload) {
    const plan = pingPlan(ctx, payload);
    return plan.action === "skip" && plan.reason === "session-cost-cap";
  }
  const sessionCapLabel = "teto da sessão";

  async function refresh(ctx: ExtensionContext, index = 0): Promise<boolean> {
    // Durable hosts may not emit session_compact. Check the committed branch before replaying.
    noteCompactionDone(ctx);
    const model: any = ctx.model;
    if (!last || !model) return false;
    // Guarda no momento do ping (ctx é mutável): mesmo provider/modelo/API do request guardado.
    if (!sameModel(last.model, model) || model.api !== "anthropic-messages" || (typeof last.payload.model === "string" && last.payload.model !== model.id)) {
      forget();
      lastSkip = "modelo trocado";
      return false;
    }
    const snapshot = last.payload;
    if (usesMessageThreads(snapshot)) {
      lastSkip = THREADS_SKIP;
      return false;
    }
    const ttl = ttlOf(snapshot);
    const plan = pingPlan(ctx, snapshot);
    if (plan.action === "skip") {
      lastSkip = plan.reason === "session-cost-cap" ? sessionCapLabel : plan.reason;
      return false;
    }
    // Reserve before sending: even a failed request may have reached the provider.
    stats.estimatedCost += plan.worstCaseUsd;
    const totals = byPing[index];
    totals.attempts++;
    saveSpend();
    const refreshCycle = cycle;
    let kill: ReturnType<typeof setTimeout> | undefined;
    try {
      const controller = new AbortController();
      refreshController = controller;
      kill = setTimeout(() => controller.abort(), 60_000);
      const response: any = await ctx.modelRegistry.streamSimple(
        model,
        { messages: [{ role: "user", content: [{ type: "text", text: "." }], timestamp: Date.now() }] } as any,
        {
          maxTokens: plan.maxTokens, signal: controller.signal, cacheRetention: ttl >= 3600 ? "long" : "short",
          // O runtime não deve capturar o próprio ping como request real.
          [CALL_KIND]: "cache-warm",
          // Chamadas por modelRegistry não passam por before_provider_request: troca o payload aqui.
          // Corpo idêntico salvo max_tokens: o cch (que exclui model/max_tokens) e o prefixo se mantêm.
          onPayload: () => ({ ...snapshot, max_tokens: plan.maxTokens }),
        } as any,
      ).result();
      if (refreshCycle !== cycle) return false;
      const u = response?.usage ?? {};
      const prompt = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      stats.pings += 1;
      stats.cost += u.cost?.total ?? 0;
      const hit = prompt > 0 && (u.cacheRead ?? 0) >= 0.9 * prompt;
      if (process.env.AGENT_CACHE_KEEPER_TEST === "1") process.stderr.write(`cache-keeper usage: ${JSON.stringify(u)} stop=${response?.stopReason} err=${response?.errorMessage ?? ""}\n`);
      if (!hit) stats.misses += 1;
      else totals.hits++;
      for (const key of ["input", "cacheRead", "cacheWrite", "output"] as const) totals[key] += u[key] ?? 0;
      totals.costUsd += u.cost?.total ?? 0;
      // A miss can cost more than the reservation. Don't spend that difference twice.
      stats.estimatedCost += Math.max(0, (u.cost?.total ?? 0) - plan.worstCaseUsd);
      saveSpend();
      return hit;
    } catch (error) {
      if (refreshCycle !== cycle) return false;
      if (process.env.AGENT_CACHE_KEEPER_TEST === "1") process.stderr.write(`cache-keeper erro: ${error}\n`);

      return false;
    } finally {
      clearTimeout(kill);
      if (refreshCycle === cycle) refreshController = undefined;
    }
  }

  function schedule(ctx: ExtensionContext, remaining = MAX_IDLE_PINGS) {
    clear();
    if (!last || idleSince === undefined) return;
    const ttl = ttlOf(last.payload);
    const base = warmUntil ?? last.at + ttl * 1000;
    const at = base - Math.max(10_000, ttl * 100); // 90% do TTL (margem ≥ 10 s)
    const skip = usesMessageThreads(last.payload) ? THREADS_SKIP : sessionCapReached(ctx, last.payload) ? sessionCapLabel : undefined;
    if (skip || !remaining) {
      planIdleCompaction(ctx, at);
      status(`cache até ${hhmm(base)}` + (skip ? ` · ❄ (${skip})` : "") + (idleAt ? ` · resumo ${hhmm(idleAt)}` : ""));
      return;
    }
    status(`cache ♨ até ${hhmm(base)}`);
    const scheduledCycle = cycle;
    timer = setTimeout(async () => {
      timer = undefined;
      syncSession(ctx);
      if (scheduledCycle !== cycle || idleSince === undefined) return;
      // A sleeping laptop can wake long after the TTL. Don't pay for a cold write.
      const index = MAX_IDLE_PINGS - remaining;
      const ok = Date.now() < base && await refresh(ctx, index);
      if (scheduledCycle !== cycle) return;
      if (!ok) {
        planIdleCompaction(ctx, Date.now());
        status((lastSkip ? `cache ❄ (${lastSkip})` : "cache ❄") + (idleAt ? ` · resumo ${hhmm(idleAt)}` : ""));
        lastSkip = undefined;
        return;
      }
      warmUntil = Date.now() + ttl * 1000;
      windows.push({ from: base, until: warmUntil, totals: byPing[index] });
      schedule(ctx, remaining - 1);
    }, Math.max(1000, at - Date.now()));
    timer.unref?.();
  }

  let unbindPolicy: (() => void) | undefined;
  function syncSession(ctx: ExtensionContext) {
    const nextId = ctx.sessionManager?.getSessionId?.();
    if (nextId !== undefined && nextId !== sessionId) resetSession(ctx);
  }
  function resetSession(ctx: ExtensionContext) {
    unbindPolicy?.();
    lastDrop = undefined;
    forget();
    pendingModel = undefined;
    captureFinal = false;
    idleSince = undefined;
    prevFp = undefined;
    requestBreak = undefined;
    deferredTurns = 0;
    idleCompacting = false;
    checkBeforeRequest = false;
    decidido = new WeakMap();
    sessionId = ctx.sessionManager?.getSessionId?.();
    stats = { pings: 0, misses: 0, cost: 0, estimatedCost: loadSpend(sessionId) };
    lastSkip = undefined;
    ctxRef = ctx;
    epoch.sync(branchOf(ctx));
    unbindPolicy = bindSessionCachePolicy(ctx, { cacheState, deferCompaction, idleCompacting: () => idleCompacting });
  }
  pi.on("session_start", (_e, ctx) => {
    pruneSpend();
    resetSession(ctx);
  });

  // J — quebra de cache com causa: resposta que leu < 50% do prompt depois de um request anterior.
  pi.on("message_end", (event: any) => {
    const m = event?.message;
    if (refreshController || m?.role !== "assistant") return;
    const row = returning;
    returning = undefined;
    if (!m.usage) return;
    const u = m.usage;
    const prompt = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    if (row && prompt > 0) {
      row.returns++;
      if ((u.cacheRead ?? 0) >= 0.9 * prompt) row.reused++;
      saveSpend();
    }
    if (!requestBreak || prompt < 2048 || (u.cacheRead ?? 0) >= 0.5 * prompt) return;
    lastDrop = requestBreak;
    status();
  });

  // Estado do cache do prefixo: true = dentro do TTL do último request guardado; false = TTL
  // vencido (frio); undefined = sem informação (nenhum payload Anthropic visto nesta sessão).
  const cacheWarm = (): boolean | undefined => {
    if (!last || warmUntil === undefined) return undefined;
    return Date.now() < warmUntil;
  };
  // Consulta pura do estado do cache. Não decide, não grava no ledger nem aquece.
  // Ausência do hook = keeper ausente (quem consulta não deve inferir "frio" disso).
  const cacheState = () => ({
    warm: cacheWarm(),
    warmUntil: cacheWarm() === true ? warmUntil : undefined,
    ttlSeconds: last ? ttlOf(last.payload) : undefined,
  });

  // D — compactação por limiar com cache quente espera o cache esfriar (ou o limite duro).
  // Ambos os hooks usam a mesma conexão e o mesmo evento, independente da ordem de carga.
  const decideCompaction = (event: any, ctx: ExtensionContext) => {
    const usage = ctx.getContextUsage?.();
    return compactionDecision({
      reason: event?.reason, warm: warmUntil !== undefined && Date.now() < warmUntil,
      tokens: usage?.tokens ?? 0, contextWindow: usage?.contextWindow ?? 0,
      ttlSeconds: last ? ttlOf(last.payload) : 300, deferredTurns,
    });
  };
  // Uma decisão POR EVENTO de compactação, memorizada no próprio evento: quem pergunta duas
  // vezes (o hook de compaction.ts e o handler daqui, para o mesmo `session_before_compact`)
  // recebe a MESMA resposta e consome o orçamento de adiamento uma única vez. Decidir de novo
  // também mudaria a resposta no meio do evento (deferredTurns acabou de subir).
  let decidido = new WeakMap<object, ReturnType<typeof compactionDecision>>();
  function gateCompaction(event: any, ctx: ExtensionContext) {
    // Antes de decidir: uma compactação concluída desde a última pergunta zera o adiamento
    // (o orçamento é por compactação, não por sessão).
    noteCompactionDone(ctx);
    const chave = event && typeof event === "object" ? (event as object) : undefined;
    const memo = chave && decidido.get(chave);
    if (memo) return memo;
    const decision = decideCompaction(event, ctx);
    if (chave) decidido.set(chave, decision);

    if (decision.action === "defer") {
      deferredTurns += 1;
      status(`compactação adiada: cache quente (${deferredTurns}/${decision.maxTurns})`);
    }
    return decision;
  }
  const deferCompaction = (event: any, ctx: ExtensionContext) => gateCompaction(event, ctx).action === "defer";
  pi.on("session_before_compact", (event: any, ctx: ExtensionContext) => {
    if (deferCompaction(event, ctx)) return { cancel: true };
    checkBeforeRequest = true;
  });
  // Host clássico: o evento chega. `sync` adota a entrada já gravada para a observação não
  // contar a MESMA compactação de novo no próximo gate.
  pi.on("session_compact", (_e: any, ctx: ExtensionContext) => {
    compacted();
    epoch.sync(branchOf(ctx));
  });

  // F — PRÉVIA para a TUI mostrar ANTES da escolha (seletor de modelo):
  // `globalThis[Symbol.for("agent.cache-keeper.estimateSwitch")]?.(toModel, ctx)` → estimativa
  // com o estado atual (modelo ativo, tokens, TTL, cache quente). Pura: não muda nada nem grava.
  (globalThis as any)[Symbol.for("agent.cache-keeper.estimateSwitch")] = (to: any, ctx: ExtensionContext) => {
    const from = ctx.model as any;
    const tokens = ctx.getContextUsage?.()?.tokens ?? 0;
    if (!from || !to || !tokens) return undefined;
    return modelSwitchEstimate({ from, to, tokens, ttlSeconds: last ? ttlOf(last.payload) : 300, warm: warmUntil !== undefined && Date.now() < warmUntil });
  };
  // F — aviso DEPOIS da troca (model_select já aconteceu): registra/avisa o custo que vem no próximo turno.
  pi.on("model_select", (event: any, ctx: ExtensionContext) => {
    if (event?.source === "restore" || !event?.previousModel || !event?.model) return;
    const tokens = ctx.getContextUsage?.()?.tokens ?? 0;
    const est = modelSwitchEstimate({ from: event.previousModel, to: event.model, tokens, ttlSeconds: last ? ttlOf(last.payload) : 300, warm: warmUntil !== undefined && Date.now() < warmUntil });
    if (est.sameModel || !tokens) return;
    (pi as any).events?.emit?.("agent:cache-estimate", { kind: "model-switch", from: `${event.previousModel.provider}/${event.previousModel.id}`, to: `${event.model.provider}/${event.model.id}`, ...est });
    if (ctx.hasUI && est.extraUsd !== undefined && est.extraUsd >= 0.01) {
      ctx.ui.notify(`Troca de modelo reescreve ~${Math.round(tokens / 1000)}k tokens de cache: ~US$${est.rebuildUsd!.toFixed(2)} no próximo turno (continuar custaria ~US$${(est.stayUsd ?? 0).toFixed(2)}).`, "info");
    }
  });
  // Troca de modelo (inclusive restore/alias para outro id): o payload guardado não serve mais.
  pi.on("model_select", (event: any) => { if (last && !sameModel(last.model, event?.model)) forget(); });
  pi.on("agent_start", (_e, ctx) => {
    syncSession(ctx);
    ctxRef = ctx;
    if (refreshController) endCycle();
    else clear();
    idleSince = undefined;
    status(undefined);
  });
  pi.on("agent_settled", async (_e, ctx) => {
    syncSession(ctx);
    ctxRef = ctx;
    if (!last) return;
    idleSince = Date.now();
    if (process.env.AGENT_CACHE_KEEPER_TEST === "1") {
      const delay = Number(process.env.AGENT_CACHE_KEEPER_TEST_DELAY ?? 0) * 1000;
      const testCycle = cycle;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      if (testCycle !== cycle) return;
      const ok = await refresh(ctx);
      process.stderr.write(`cache-keeper test: ${ok ? "hit" : "miss"} (${stats.pings} ping)${lastSkip ? ` skip=${lastSkip}` : ""}\n`);
      lastSkip = undefined;
      return;
    }
    schedule(ctx);
  });
  pi.on("session_shutdown", () => {
    unbindPolicy?.();
    unbindPolicy = undefined;
    lastDrop = undefined;
    prevFp = undefined;
    requestBreak = undefined;
    forget();
    captureFinal = false;
    idleSince = undefined;
  });

  pi.registerCommand("cache", {
    description: "Estado do cache-keeper: prazo, pings e orçamento",
    handler: async (args: string, ctx: ExtensionContext) => {
      syncSession(ctx);
      if (args?.trim() === "details") {
        ctx.ui.notify(byPing.map((p, i) =>
          `#${i + 1}: ${p.attempts} attempts, ${p.hits} hits, $${p.costUsd.toFixed(4)} reported · ${p.reused}/${p.returns} returns ≥90% cached in extended window`
        ).join("\n"), "info");
        return;
      }
      const ttl = last && ttlOf(last.payload);
      ctx.ui.notify([
        ttl ? `TTL ${ttl === 3600 ? "1 h" : "5 min"} · até ${MAX_IDLE_PINGS} pings por pausa` : "Sem payload Anthropic em cache",
        `compactação ociosa: ${idleEnabled ? `≥${Math.round(idleMin / 1000)}k tokens${idleAt ? ` · agendada ${hhmm(idleAt)}` : ""}` : "desligada"}`,
        `pings nesta sessão: ${stats.pings} (${stats.misses} sem acerto, US$${stats.cost.toFixed(4)})` + (warmUntil ? ` · expiração estimada ${hhmm(warmUntil)}` : ""),
        `orçamento de pings: US$${stats.estimatedCost.toFixed(4)} estimados / US$${maxSessionUsd}`
          + (stats.estimatedCost >= maxSessionUsd || (last && sessionCapReached(ctx, last.payload)) ? ` (${sessionCapLabel})` : ""),
        ...(dropLabel() ? [dropLabel()!] : []),
      ].join("\n"), "info");
    },
  });
}
