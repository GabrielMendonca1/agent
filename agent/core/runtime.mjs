// Compatibility preload path. No accounting or provider result interception.
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { artifactPin, installSettingsPin, installSkillTwinFilter } from './artifact-pin.mjs';
import { runtimeEnabled } from './client.mjs';
import { CALL_KIND } from './cache-policy.mjs';
import { compactAt, installCompactAt } from './compact-at.mjs';

const installed = Symbol.for('agent.runtime.v2');
export function installAgentRuntime(ModelRuntime) {
  if (!runtimeEnabled()) return false;
  const proto = ModelRuntime.prototype;
  if (proto[installed]) return true;
  if (typeof proto.prepareRequest !== 'function') throw new Error('Agent: unsupported ModelRuntime');
  const original = proto.prepareRequest;
  proto.prepareRequest = async function (model, options) {
    const prepared = await original.call(this, model, options);
    return { ...prepared, provider: new Proxy(prepared.provider, {
      get(target, key) {
        if (key === 'stream' || key === 'streamSimple') return (m, c, o = {}) => {
          if (o[CALL_KIND] !== 'cache-warm' && typeof o.onPayload === 'function') {
            const onPayload = o.onPayload;
            o = { ...o, onPayload: async (payload, model) => {
              const result = await onPayload(payload, model);
              try { globalThis[Symbol.for('agent.cache-keeper.finalPayload')]?.(result === undefined ? payload : result); } catch { /* observer only */ }
              return result;
            } };
          }
          // Return the original stream, errors, cancellation and usage unchanged.
          return target[key](m, c, o);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) };
  };
  Object.defineProperty(proto, installed, { value: true });
  return true;
}

if (runtimeEnabled()) {
  const root = process.env.AGENT_PI_ROOT || process.env.AGENT_JUICE_PI_ROOT;
  if (!root || !isAbsolute(root)) throw new Error('Agent: AGENT_PI_ROOT must identify the target installation');
  // Older Pi builds draw a second recap when loaded with the new TUI extension.
  if (existsSync(join(root, 'dist/modes/interactive/run-feedback.js'))) process.env.PI_TUI_FEEDBACK = '0';
  const { ModelRuntime } = await import(pathToFileURL(join(root, 'dist/core/model-runtime.js')).href);
  if (typeof ModelRuntime !== 'function') throw new Error('Agent: ModelRuntime export missing');
  installAgentRuntime(ModelRuntime);
  const compactTokens = compactAt();
  if (compactTokens) {
    const { SettingsManager } = await import(pathToFileURL(join(root, 'dist/core/settings-manager.js')).href);
    installCompactAt(SettingsManager, compactTokens);
  }
  // Later settings reads (/new, /resume, /reload, children) stay on this artifact after a deploy.
  const pin = artifactPin(import.meta.url);
  if (pin) {
    process.env.AGENT_ARTIFACT_ROOT = pin.artifactRoot;
    const settingsModule = join(root, 'dist/core/settings-manager.js');
    if (existsSync(settingsModule)) installSettingsPin((await import(pathToFileURL(settingsModule).href)).SettingsManager, pin);
    const loaderModule = join(root, 'dist/core/resource-loader.js');
    if (existsSync(loaderModule)) installSkillTwinFilter((await import(pathToFileURL(loaderModule).href)).DefaultResourceLoader, pin);
  }
}
