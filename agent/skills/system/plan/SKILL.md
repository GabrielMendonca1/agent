---
name: plan
description: "Interactive HTML plan. Only when the user asks for a plan."
---

# Interactive plan

Use only when the user asks for a plan or explicitly invokes this skill. Organize your own work without it.

Deliver one offline HTML file using [the page guide](page.md). Put the interview in the page, not in chat. Check the facts first. For each open decision, use `<doc-ask>` beside the claim it changes. Show your recommendation, the main tradeoff and any simpler alternative. Carry settled answers forward without asking again.

Stop after delivering the file. The user can select options, comment and paste **Respond → Copy response** into chat. Unopened defaults are not agreement. Responses refine the plan; they don't authorize implementation.

**Shared goal:** for a Megamind plan, put `<meta name="agent-plan" content="scheduled-send@v2">` after the title and before the runtime script. Replace the example with the agreed task slug and positive revision. Bump the revision when scope, choices or acceptance criteria change. Responses include the reference; check it against the current board before applying them. A mismatch needs reconciliation. The page does not send anything. Don't embed session credentials, private chat or account identifiers.
