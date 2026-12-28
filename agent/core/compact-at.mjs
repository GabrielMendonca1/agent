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
