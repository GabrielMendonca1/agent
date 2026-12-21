# CLI do Pi sobre o Pi Durable: aviso e efeito nos patches (2026-12-21)

## Situação hoje

- `packages/coding-agent` (v1.10.0 e `origin/main` em `dadd95045c`) depende de `pi-agent-core`, não de `@earendil-works/pi-durable`. O Durable vive no mesmo monorepo (`packages/durable`) e serve o Pi Roam. No CLI ele só aparece em `examples/tsconfig.json`.
- O `CHANGELOG` do `pi-agent-core` diz que o harness experimental saiu dali ("Use `@earendil-works/pi-durable` for durable sessions"). Desde a v1.10.0 o upstream já mexe nos dois lados no mesmo commit (`c97567e53d`, dica de tool só de script, em agent, coding-agent e durable; `cce88ce417` em durable e mcp). As funções andam em paralelo. Ainda não há dependência.

## O aviso

`scripts/lib/upstream-watch.mjs` procura o pacote vigiado (`UPSTREAM_WATCH`, hoje só `pi-durable`) de quatro formas:

1. em dependência de runtime do CLI;
2. em dependência transitiva por workspace interno (`pi-coding-agent -> pi-agent-core -> pi-durable` conta);
3. em `devDependencies` do CLI, porque o build do bundle embute essas dependências;
4. em `import` no fonte do CLI (`packages/coding-agent/src`). Menção em prosa ou em `examples/` não conta.

O aviso aparece em três lugares e não bloqueia nada:

- `agent-update.mjs` (`--check`, `--prepare` e update): roda depois de verificar a identidade do pacote e antes de aplicar os patches. O aviso sai em stderr e o build continua. Com o Durable, ele seria só mais um workspace interno fixado por `pinInternalPackages`.
- `port.mjs start`: roda antes de aplicar a série, porque é ali que alguém decide entre rebasear e refazer.
- `node scripts/upstream-watch.mjs [--ref …] [--src clone] [--json]`: lê refs do clone em cache (`~/.cache/arca-pi/pi`) sem checkout. Por padrão confere a última tag `v*` e `origin/main`. Sai com código 0 quando não acha nada, 3 quando acha e 2 quando não consegue conferir. Serve para cron ou para uma checagem antes de portar.

No portão, `upstream-watch` roda `scripts/test-upstream-watch.mjs`, que usa só fixtures.

## Os 11 patches se o CLI passar a rodar sobre o Pi Durable

Fonte: README do `pi-durable` 1.10.0. O codemode do Durable retoma o script depois de restart: ele refaz a execução com um diário dos resultados. Ele também estaciona quando só espera calls estacionadas, mantém o `timeout_ms` e separa o resultado em três canais: `output` para o modelo, `structuredOutput` para scripts e `details` para a UI. As tools de base são `read`, `write`, `edit` e `bash`.

| Patch | Situação | Por quê |
|---|---|---|
| `tool-load-append` | **obsoleto** | O Durable grava seções e mudanças de tools como entradas de sistema posicionais e só manda o que mudou. Tool nova vai para depois das outras, e o prompt inicial fica como estava. É o que o patch faz. |
| `codemode-background` | **refazer**; parte fica obsoleta | A retomada depois de crash, o deadline e a espera por pessoa já vêm no Durable. Ele não tem `background`/`wait_ms`, ou seja, devolver o turno ao modelo e deixar o script rodando, nem `outputSoFar` ou eventos `codemode:job`. Para manter isso, teria de virar extensão do Durable com task `background: true` e um reporter de follow-up, como no exemplo 22-subagent-background. O release overlay `pi-codemode` (marker `outputSoFar`) cai junto se o CLI usar o codemode do Durable. |
| `codemode-typed-results` | **refazer** como extensão | O Durable tem o mecanismo (`structuredOutputSchema`), mas o `read` dele devolve string ao script, não o registro `{path,text,offset,limit,totalLines,truncated}`. Também não há `grep`/`find`. O contrato atual pode voltar com `wrapTool(read)` com schema e tools próprias de grep/find, sem patch no core. Se o contrato do Durable for aceito no lugar, scripts que usam `.text` quebram. |
| `mcp-structured-content` | **refazer** | O Durable manda o `structuredContent` inteiro para scripts (`structuredOutput`), mas o modelo continua recebendo só o conteúdo. O que o patch faz em chamada direta ainda falta. Dá para refazer como hook `afterTool` numa extensão, em vez de patch. |
| `stream-markdown` | **em parte obsoleto** | O Durable grava parciais no máximo a cada `partialIntervalMs` (100 ms) e quem observa recebe por commit, então o volume de deltas que o agrupamento resolvia diminui. `PI_TUI_HZ` e o teto adaptativo (pi-tui) continuam valendo. A cola em `interactive-mode.ts` precisa ser refeita se o modo interativo passar a observar `pi.live`. |
| `garime-frame` | **rebasear**, com risco de refazer a cola | Componentes e pi-tui (inset, gaps, `código` por tipo) não dependem do harness. Os ganchos em `interactive-mode.ts` e `extensions/types.ts` (`afterTranscript`) dependem de como o upstream refizer o modo interativo. |
| `pi-account-env` | **rebasear**, possivelmente refazer | Mexe em `auth-storage`, `model-runtime`, `resource-loader` e `main`. O Durable recebe `models` do host, então a credencial continua sendo escolhida pelo CLI. O lugar da escolha, porém, muda se `model-runtime` for reescrito. |
| `pi-black` | intacto | Fica em `packages/ai`, e o Durable usa pi-ai. |
| `cc-hidden-tool-names` | intacto | Também em `packages/ai`. O `scriptOnlyHint` do Durable explica o erro de uma tool que só existe em script. O patch resolve outra coisa: devolve `Bash` ao nome `bash`. Os dois se somam. |
| `auth-guidance-short` | intacto (rebase) | São textos do CLI. |
| `chat-model-visibility` | intacto (rebase) | É o seletor `/model`. |

Resumo: 1 obsoleto (`tool-load-append`), 3 para refazer (`codemode-background`, `codemode-typed-results`, `mcp-structured-content`), 1 em parte obsoleto (`stream-markdown`), 2 para rebasear com risco (`garime-frame`, `pi-account-env`) e 4 intactos.

## O risco maior fica fora dos patches

- **Extensões.** As do Agent (`brain-live/*`, `agent/*`, megamind) usam a `ExtensionAPI` do CLI. As do Durable são outro modelo (`defineExtension` com tools, sections, hooks e tasks). Se o CLI não mantiver uma camada de compatibilidade, o efeito é bem maior que o dos patches. A extensão `jobs` teria o equivalente natural em tasks `background`.
- **Sessões.** O CLI grava JSONL próprio. O Durable grava em SQLite/JSONL de outro formato. `/resume`, `--session`, `session-list-index.json` e `import-durable-sessions.mjs` (sessões do Mark) precisariam de migração.
