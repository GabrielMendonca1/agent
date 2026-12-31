// Compaction point for interactive sessions. Pi compacts when the context passes
// `contextWindow - reserveTokens`, about 984K on a 1M model; a long session rereads all of it every
// turn, so it compacts at 400K (user's choice, 18/12). One-shot runs (`agent -p`, `--mode json`,
// `--mode rpc` children) are temporary and keep Pi's point.
// AGENT_COMPACT_AT sets the point for any process ("400k", "1M", "250000"); 0 keeps Pi's.
export const COMPACT_AT_DEFAULT = 400_000;
const installed = Symbol.for('agent.compact-at.v1');

export function parseTokens(raw) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(String(raw ?? ''));
  if (!m) return undefined;
  const unit = m[2].toLowerCase() === 'k' ? 1e3 : m[2].toLowerCase() === 'm' ? 1e6 : 1;
  return Math.round(Number(m[1]) * unit);
}

/** Token count at which this process compacts, or undefined for Pi's own point. */
export function compactAt(env = process.env, argv = process.argv) {
  if (env.AGENT_COMPACT_AT !== undefined && String(env.AGENT_COMPACT_AT).trim() !== '') {
    const tokens = parseTokens(env.AGENT_COMPACT_AT);
    return tokens && tokens > 0 ? tokens : undefined;
  }
  if (env.AGENT_CHILD) return undefined;
  const args = argv.slice(2);
  const oneShot = args.some((a) => a === '-p' || a === '--print' || a === '--mode' || a.startsWith('--mode='));
  return oneShot ? undefined : COMPACT_AT_DEFAULT;
}

/** Compaction settings for `model` with the point moved down to `tokens` (never up). */
export function withCompactAt(settings, model, tokens) {
  const window = model?.contextWindow;
  if (!(tokens > 0) || !(window > tokens) || !settings) return settings;
  return { ...settings, reserveTokens: Math.max(settings.reserveTokens ?? 0, window - tokens) };
}

export function installCompactAt(SettingsManager, tokens) {
  const proto = SettingsManager?.prototype;
  if (!(tokens > 0) || typeof proto?.getCompactionSettings !== 'function') return false;
  if (proto[installed]) return true;
  const original = proto.getCompactionSettings;
  proto.getCompactionSettings = function (model) {
    return withCompactAt(original.call(this, model), model, tokens);
  };
  Object.defineProperty(proto, installed, { value: true });
  return true;
}

// Keep summaries on the provider already trusted with this conversation.
export function summaryModelId(provider) {
  if (provider === 'openai-codex') return 'gpt-6-luna';
  if (provider === 'anthropic') return 'claude-haiku-5-5';
}

function compactionRoute(runtime, active, scoped, effort) {
  const id = summaryModelId(active?.provider);
  if (!id || active.api === 'pi-virtual' || effort === 'native') return;
  const model = runtime?.getPhysicalModel?.(active.provider, id);
  if (!model || model.provider !== active.provider || !(model.contextWindow >= active.contextWindow)) return;
  if (scoped?.length && !scoped.some(s => s.model.provider === model.provider && s.model.id === id)) return;
  return { model, thinkingLevel: effort === 'low' || effort === 'medium' ? effort : 'off' };
}

const routed = Symbol.for('agent.compaction-model.v1');

// This is Pi's common entry *after* cancellation/deferral, including ctx.compact()
// from the idle keeper. Don't change session selection or branch summarization.
export function installCompactionModel(AgentSession, effort = process.env.AGENT_COMPACT_EFFORT) {
  const proto = AgentSession?.prototype;
  const original = proto?._runDefaultCompaction;
  if (typeof original !== 'function' || proto[routed]) return;
  proto._runDefaultCompaction = function (preparation, model, ...args) {
    const route = compactionRoute(this.modelRuntime, model, this.scopedModels, effort);
    if (!route) return original.call(this, preparation, model, ...args);
    // Pi reads this.thinkingLevel during auth resolution. Scope it to this one
    // request; switching the real session would also affect concurrent prompts.
    const request = Object.create(this, { thinkingLevel: { value: route.thinkingLevel } });
    return original.call(request, preparation, route.model, ...args);
  };
  Object.defineProperty(proto, routed, { value: true });
}

// Durable workers have no AgentSession. Compaction uses completeSimple, while
// normal turns stream. Guard on Pi's system message as well, not user content.
export function routeWorkerCompaction(runtime, summaryPrompt, effort = process.env.AGENT_COMPACT_EFFORT) {
  const complete = runtime.completeSimple.bind(runtime);
  runtime.completeSimple = (model, context, options) => {
    const first = context.messages[0];
    const route = first?.role === 'system' && first.content === summaryPrompt && options?.cacheRetention === 'none'
      ? compactionRoute(runtime, model, undefined, effort) : undefined;
    if (!route) return complete(model, context, options);
    const reasoning = route.thinkingLevel === 'off' ? undefined : route.thinkingLevel;
    return complete(route.model, context, { ...options, reasoning });
  };
}
