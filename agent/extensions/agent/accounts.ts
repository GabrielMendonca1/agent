import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAccountsCore } from "./lib/accounts-core.ts";

// Lockstep com o pi patchado (overlay arca-pi pi-account-env): o pi so honra PI_ACCOUNT_* quando a
// extensao que registra /accounts declara o protocolo de trava novo (diretorio proper-lockfile,
// ordem accounts.json -> auth.json, merge por entrada). Extensao antiga reverteria rotacoes.
export const ACCOUNTS_LOCK_PROTOCOL = 2;
(globalThis as Record<symbol, unknown>)[Symbol.for("arca.accounts.lockProtocol")] = ACCOUNTS_LOCK_PROTOCOL;

export default function (pi: ExtensionAPI) {
  const core = createAccountsCore();
  pi.on("agent_end", async (event, ctx) => {
    const provider = ctx.model?.provider;
    if (provider === "anthropic") {
      // agent_end também roda quando nem chegamos a autenticar. Não publique o slot nesse caso.
      const last = event.messages.findLast((m) => m.role === "assistant");
      if (last?.role !== "assistant" || last.provider !== provider) return;
      if (last.stopReason === "error" || last.stopReason === "aborted") {
        if (last.errorMessage?.includes("invalid_grant")) {
          ctx.ui.notify("A Anthropic recusou a renovação. Reautentique a conta no Agent com /login anthropic. O espelho não foi alterado.", "warning");
        }
        return;
      }
    }
    await core.agentEnd(provider, (message, level) => ctx.ui.notify(message, level));
  });
  pi.registerCommand("accounts", {
    description: "Bucket de contas por provider: /accounts [list|save|use|sync|mirror|rename|remove]",
    getArgumentCompletions: core.completions,
    handler: async (args, ctx) => {
      await core.execute(args, (message, level) => ctx.ui.notify(message, level));
    },
  });
}
