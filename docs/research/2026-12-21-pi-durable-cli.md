# Pi Durable e o Agent: estado, sinais de migração do CLI, efeito nos patches (2026-12-21)

Fontes: o repositório `earendil-works/pi` (`origin/main` em `dadd95045c`, 2026-12-21, branches remotos, issues e PRs no GitHub) e o README do `pi-durable` 1.10.0.

## Estado do pi-durable hoje

- **Versões.** O `pi-durable` segue o versionamento do monorepo: 1.0.0 em 2026-10-01 e 1.10.0 em 2026-12-11. Foram 19 tags em 10 semanas, cerca de duas por semana. O pacote nasceu em 2026-09-18 (`0801601621`, "move Pico into dedicated package") e o README abre com "**Experimental.** The API changes without notice between releases".
- **Mudanças incompatíveis.** O `CHANGELOG` lista uns 70 itens em "Breaking Changes" entre 1.0.3 e o Unreleased: 1.0.3 (4), 1.0.4 (2), 1.1.0 (2), 1.2.0 (6), 1.4.0 (6), 1.5.0 (34), 1.6.0 (6), 1.6.1 (7), 1.8.0 (2) e Unreleased (1). O ritmo caiu desde a 1.6.1: 1.7 a 1.10 tiveram só 2. Ainda assim há migração de esquema persistido (`pi.tool` v4, `pi.generation` v3, SQLite schema 3), e um banco gravado por versão nova não abre na antiga.
- **Atividade.** Foram 380 commits em `packages/durable` desde a criação, 124 nos últimos 30 dias (no `packages/coding-agent`, 193 no mesmo período). Hoje há PRs abertos de durable como #13425, #12562 (exclusão de conversas, breaking) e #12026 (trabalho suspendível).
- **Quem usa no monorepo** (`package.json` com dependência): `apps/roam` (Pi Roam), `apps/p2` e `packages/env` (pi-env). O README do `apps/p2` diz "p2 is a prototype. It will be gone soon". `packages/coding-agent` não depende do Durable.

## Sinais de que o CLI vai migrar

- **Já houve uma tentativa, e ela foi desfeita.** Em 2026-10-01, Mario Zechner fez dois commits: `5609b0d6c0`, "experimental TUI coding agent on pi-durable", um agente local em `src/experimental/durable` com SQLite, `--continue` com recuperação, subagentes e painel `/tasks`; e `48dd1e2f0f`, que portou o client/server experimental para o Durable. Em 2026-10-12, `7472cda0d6` apagou tudo (161 arquivos, −21,5 mil linhas), inclusive a dependência de `chord`. O experimento saiu nas tags v1.0.0 a v1.1.0. O `upstream-watch.mjs` acusa esse período (`--ref 7472cda0d6^`) pelo `import` no fonte: o `package.json` nunca declarou a dependência.
- **Declaração do mantenedor.** Na issue #9000 (2026-09-02), badlogic escreveu: "AgentSession will never be able to use the new harness storages. We are keeping it around for a while until pi 2.0 is out." Ou seja, o `AgentSession` do CLI atual não vai migrar. Ele deve ser substituído numa "pi 2.0", que ainda não tem data, issue ou milestone público. As issues #9003 e #9042, que pediam o harness como runtime canônico do CLI, foram fechadas como "not planned" (auto-close de contribuidor novo).
- **Changelog.** O `pi-agent-core` tirou o harness experimental ("Use `@earendil-works/pi-durable` for durable sessions"). Desde a v1.10.0, funções chegam aos dois lados no mesmo commit, sem dependência entre eles: `c97567e53d` (dica de tool que só existe em script), `d3a56cf947` (namespaces pendentes no codemode), `ef38d6842d`. Issues como a #13376 pedem para exportar do CLI o que "every headless host re-derives", sinal de que os hosts Durable copiam lógica do CLI em vez de o CLI rodar sobre eles.
- **Branches.** Nenhum branch remoto faz o `coding-agent` depender do Durable (conferido com `upstream-watch.mjs` em `djs-durable`, `rw-durable-sections-main` e `feat/coding-agent-server-backend`). O sinal mais relevante é `djs-durable` (Armin Ronacher, última mudança em 2026-11-28, 24 commits, sem merge). Ele troca o QuickJS do `pi-codemode` pelo djs ("remove the QuickJS VM, prelude, worker, and worker protocol") e faz o CLI rodar scripts "on pi's own thread". Se entrar, quebra o `codemode-background` e o release overlay `pi-codemode` com ou sem migração para o Durable.
- **Design docs.** `packages/durable/docs/spec.md` e os docs do p2 tratam o Durable como runtime dos apps. O p2 copia a renderização "from coding-agent's interactive mode and DurableTui", referência ao experimento removido. Nada documenta um plano de migração do CLI.

**Leitura:** o CLI 1.x não vai migrar. A migração, se vier, é a "pi 2.0": um CLI novo sobre o Durable, provavelmente nos moldes do experimento de outubro, e não uma troca de dependência dentro do `AgentSession`. Não há data, e o próprio Durable ainda é experimental.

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

Adicionado depois (2026-12-21):
- `@earendil-works/djs` também é vigiado, com a mesma detecção, para pegar o merge do branch `djs-durable` mesmo quando ele chega por rebase ou squash.
- O branch `djs-durable` é comparado com o head gravado em `scripts/upstream-watch.json`. Os estados são appeared, moved, gone e merged.
- O workflow semanal `.github/workflows/upstream-watch.yml` falha o job com o código 3; com o código 2, deixa um aviso e passa.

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

(Ver também "Ganhos, perdas e custo" abaixo.)

- **Extensões.** As do Agent (`brain-live/*`, `agent/*`, megamind) usam a `ExtensionAPI` do CLI. As do Durable são outro modelo (`defineExtension` com tools, sections, hooks e tasks). Se o CLI não mantiver uma camada de compatibilidade, o efeito é bem maior que o dos patches. A extensão `jobs` teria o equivalente natural em tasks `background`.
- **Sessões.** O CLI grava JSONL próprio. O Durable grava em SQLite/JSONL de outro formato. `/resume`, `--session`, `session-list-index.json` e `import-durable-sessions.mjs` (sessões do Mark) precisariam de migração.

## Ganhos e perdas para o Agent

**Ganharia:**
- Sessões que sobrevivem a crash ou kill: o turno, a chamada de modelo e o script de codemode continuam de onde pararam. Hoje jobs e subagentes são locais ao processo.
- Tools que estacionam à espera de sinal ou de pessoa (gates de aprovação), retomadas sem processo vivo. É o encaixe natural para pedidos e aprovações do Megamind.
- Tasks `background` e subagentes persistentes que sobrevivem a restart, no lugar das extensões `jobs` e `subagent`.
- Resultado estruturado nativo (`structuredOutput` validado por schema), atualização posicional do system prompt (o que o `tool-load-append` faz) e compaction com override por modelo.
- Observadores somente leitura de uma sessão em outro processo (`readOnly`): o app Megamind poderia acompanhar sessões sem RPC próprio.
- Ficar no runtime onde o upstream mais investe hoje (Roam, env, p2).

**Perderia, ou teria de refazer:**
- A `ExtensionAPI` do CLI. As extensões instaladas do Agent somam cerca de 18,9 mil linhas em 38 arquivos e diretórios. Os ganchos mais usados são `session_start` (23), `session_shutdown` (9), `before_provider_request` (6), `tool_call`, `agent_start` e `agent_settled` (5 cada). O Durable tem outro modelo (`defineExtension`), sem esses eventos um para um.
- O TUI interativo. Não existe TUI de produto sobre o Durable no `main` desde 2026-10-12; o do p2 está marcado para sumir.
- O formato JSONL de sessão e tudo que o lê: `/resume`, `/tree`, `session-list-index.json`, `import-durable-sessions.mjs`.
- Estabilidade. A API experimental teve cerca de 70 breaking changes em 10 semanas, e o esquema persistido migra entre versões.

## Custo de migração, patch a patch

| Patch | Linhas | Se o upstream migrar (pi 2.0) | Se o Agent migrar sozinho agora |
|---|---:|---|---|
| `pi-black` | 655 | nenhum | nenhum |
| `cc-hidden-tool-names` | 45 | nenhum | nenhum |
| `auth-guidance-short` | 105 | P (rebase de textos) | P, refazer no host novo |
| `chat-model-visibility` | 127 | P (seletor novo) | M, não há seletor: escrever um |
| `tool-load-append` | 333 | **apagar** | apagar |
| `mcp-structured-content` | 207 | P (hook `afterTool`) | P |
| `codemode-typed-results` | 277 | M (extensão `wrapTool` + grep/find), ou 0 aceitando o contrato do Durable | M |
| `codemode-background` | 382 | M–G (task `background` + reporter), ou 0 aceitando o modelo do Durable; o release overlay `pi-codemode` cai | M–G |
| `stream-markdown` | 434 | P (fica `PI_TUI_HZ`, sai o agrupamento) | P–M |
| `garime-frame` | 1384 | G (ganchos no TUI novo; a parte pi-tui fica) | G, sem TUI para enganchar: depende de escrever o TUI |
| `pi-account-env` | 1057 | M–G (escolha de credencial no host novo) | M–G |
| fora dos patches: extensões (~18,9 mil linhas) | | G–GG | GG |
| fora dos patches: TUI e sessões | | do upstream | GG (o experimento de outubro tinha ordem de 10–20 mil linhas) |

P = horas, M = dias, G = semana ou mais, GG = semanas.

## Recomendação

**Esperar o upstream para o CLI, mas sem ficar parado.**

1. Não migrar o CLI do Agent para o Durable agora. O mantenedor disse que o CLI 1.x não migra. O Durable ainda é experimental, quebra API a cada poucas releases, e a única tentativa de CLI sobre ele foi apagada em 11 dias. Migrar sozinho custaria semanas (TUI, extensões, sessões) e nos poria a perseguir uma API instável sem ninguém dividindo o custo.
2. Manter o aviso (`upstream-watch`) e reavaliar quando acontecer qualquer um destes: o aviso disparar; anúncio, milestone ou branch da "pi 2.0"; o README do Durable perder o "Experimental"; três releases seguidas sem "Breaking Changes" no Durable.
3. Baixar o custo futuro desde já:
   - Propor upstream os patches genéricos (`mcp-structured-content`, `cc-hidden-tool-names`, talvez o contrato de `codemode-typed-results`) para encolher o overlay.
   - Escrever recursos novos como extensão, não como patch no core.
   - Não aprofundar dependência de internals do `AgentSession`.
4. Acompanhar o branch `djs-durable`. Ele afeta o `codemode-background` e o release overlay `pi-codemode` antes de qualquer migração. Vale incluí-lo numa vigilância do mesmo tipo, a decidir.
5. Usar o Durable direto só onde ele já paga hoje, num runner pequeno do Megamind para trabalho longo (aprovações, bots). A versão fica fixada exatamente, num pacote isolado do CLI. Isso também dá ao time experiência com a API antes da pi 2.0.
