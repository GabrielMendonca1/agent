import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";

// Pi 1.5.2 emits queue updates for user text only. Custom follow-ups live in
// the core queue; the SDK's explicit clearQueue operation clears them too.
const key = Symbol.for("agent.megamind.followUpDiscard");
const shared = globalThis as Record<symbol, unknown>;
type Listener = () => void;
const listeners = (shared[key] ??= new WeakMap()) as WeakMap<object, Listener>;
const installed = Symbol.for("agent.megamind.followUpDiscardInstalled");

export function observeDiscard(ctx: ExtensionContext, listener: Listener): () => void {
  const proto = AgentSession.prototype;
  if (typeof proto.clearQueue !== "function") return () => {};
  if (!Object.hasOwn(proto, installed)) {
    const clear = proto.clearQueue;
    proto.clearQueue = function (this: AgentSession) {
      const result = clear.call(this);
      if (this.agent.hasQueuedMessages?.() === false) listeners.get(this.sessionManager)?.();
      return result;
    };
    Object.defineProperty(proto, installed, { value: true });
  }
  listeners.set(ctx.sessionManager, listener);
  return () => {
    if (listeners.get(ctx.sessionManager) === listener) listeners.delete(ctx.sessionManager);
  };
}
