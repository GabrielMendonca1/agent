---
name: computer-use
description: "Use the user's computer: browser, WhatsApp and other apps."
---

# Computer use

Hand the outcome to `tools.computer` in codemode. An executor on a computer-use model does the clicking and returns a short answer:

```js
const r = await tools.computer({ task: "In WhatsApp, open the chat with João and give me his last 3 messages" });
// r.status: "done" | "needs_user" | "blocked" | "failed"; r.result; r.model; r.resumeId
```

- Give one outcome per call, with the names, values and limits it needs. Do not give click-by-click steps.
- Set `surface: "desktop"` for Mac apps, WhatsApp or AnyDesk. Set `surface: "web"` for sites. Leave it out when unsure.
- If the user explicitly asked for an action with side effects, say so in `task`: "send 'ok' to João; the user asked for it".
- `needs_user`: show `r.result` to the user. Then call `tools.computer({ resume: r.resumeId, task: "<the user's reply>" })`. The executor continues where it stopped, in the same tab.
- `blocked`: tell the user what to do (login, MFA, permission). Resume the same way after they finish.

If codemode has no `tools.computer`, do the work yourself. Follow [executor.md](executor.md) in this directory and ignore its JSON contract.
