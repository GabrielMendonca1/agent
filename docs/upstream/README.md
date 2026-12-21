# Contribuições para o upstream (earendil-works/pi)

Rascunhos de contribuição de patches do overlay. Nada foi aberto no GitHub. Os motivos estão abaixo.

## O processo deles (CONTRIBUTING.md, `origin/main` em `dadd95045c`)

- Issue e PR de quem ainda não foi aprovado fecham automaticamente. O mantenedor revisa os fechados todo dia e reabre o que vale.
- **PR só depois de `lgtm` de um mantenedor numa issue.** `lgtmi` libera apenas issues.
- Para abrir PR, você precisa estar em `.github/APPROVED_CONTRIBUTORS`, e `GabrielMendonca1` não está.
- A issue tem que usar um dos templates: "Bug Report" (`bug.yml`) ou "Contribution Proposal" (`contribution.yml`). Precisa caber numa tela e ser **escrita na voz da pessoa**: "do not use an LLM to generate text, if you must, follow up with a clearly AI labeled comment".
- Bloqueio permanente para quem manda issues geradas por agente ou em volume. Issues abertas de sexta a domingo podem ficar sem triagem.
- No PR: `npm run check` e `./test.sh` passando, sem editar `CHANGELOG.md`.

**Por isso nada foi aberto.** A issue tem de ser escrita pelo Gabriel, na voz dele, e aberta da conta dele. Um texto meu violaria a regra e arriscaria bloquear a conta. O PR depende do `lgtm`. Abaixo estão os fatos, a reprodução e o diff pronto. O texto da issue fica com ele.

## 1. `cc-hidden-tool-names`: bug, template "Bug Report"

**Fatos para a issue:**
- Na lane OAuth da Anthropic (`claudeCodeToolNames`), o pi-ai manda as tools com nome do Claude Code (`bash` vira `Bash`, `read` vira `Read`) e na volta converte com `fromClaudeCodeName(name, currentTools)`. Isso só procura entre as tools **enviadas no request**.
- Com o codemode, `bash`/`read` podem ser tools só de script: não vão no request, mas a seção do codemode as nomeia. O modelo chama `Bash` direto. Como `bash` não está em `currentTools`, o nome volta como `Bash`.
- O `c97567e53d` (16/12) criou o `directCallError` do codemode para responder "call it from a codemode script, as `await tools.bash(args)`". Só que `directCallError` compara `loadout.callable.some((tool) => tool.name === name)` sem ignorar caixa. Com `Bash`, não acha nada e o modelo recebe o "Tool Bash not found" cru, justamente o que o commit queria evitar, só nessa lane.
- **Reprodução:** login Anthropic por OAuth, codemode ligado com `bash` só para scripts, e pedir algo que leve o modelo a chamar `Bash` direto.
- **Correção** (`docs/upstream/cc-hidden-tool-names.diff`, 45 linhas): em `fromClaudeCodeName`, um nome canônico do Claude Code que não está entre as tools do request volta em minúsculas. Os nomes que não são do Claude Code não mudam. O teste vai junto.
- **Verificação:** aplica limpo em `origin/main` (`dadd95045c`), e o teste novo passa lá.
- A alternativa do lado deles seria comparar sem caixa em `directCallError`. A correção no pi-ai é mais geral, porque também serve a `missingToolError` e a quem não usa codemode.

## 2. `mcp-structured-content`: proposta, template "Contribution Proposal"

**Fatos para a issue:**
- Em chamada direta de tool MCP, o modelo recebe só os blocos `content`. O script do codemode recebe o `CallToolResult` inteiro, `structuredContent` incluído.
- Muitos servidores mandam um resumo em texto no `content` e os dados de verdade (ids, handles, pid, janela) só em `structuredContent`. Exemplo real: `cua-driver` `browser_prepare` responde "Browser ready" no texto e `{pid, window:{id,title}}` no structured. Numa chamada direta o modelo nunca vê o id.
- A spec do MCP diz que o servidor SHOULD repetir o JSON num bloco de texto. Muitos não repetem, e quem paga é o modelo.
- **Proposta** (`docs/upstream/mcp-structured-content.diff`, 207 linhas): em `convertMcpResult`, quando há blocos e `structuredContent`, e nenhum bloco de texto já é esse JSON (compara com `isDeepStrictEqual`, sem depender de formatação ou ordem), acrescentar `structuredContent: <JSON compacto>`. Resultado sem blocos continua como está. O codemode não muda.
- **Verificação:** aplica limpo em `origin/main`, e `mcp-extension.test.ts` e `agent-session-mcp.test.ts` passam (102 testes, contando os do item 1).
- Risco a citar: o texto fica maior para quem já repete o JSON de outra forma. O teste cobre o caso "já está no texto", inclusive com outra formatação.

## 3. `codemode-typed-results`: não proponho agora

- Para scripts, é mudança incompatível: `read` passa a devolver registro em vez de string, e quem usa a string quebra.
- O Durable, para onde o upstream leva o codemode, escolheu o contrário: `read` devolve string ao script e o tipo vem de `structuredOutputSchema` por tool. Propor o nosso contrato no CLI agora vai contra essa direção e contra o "core is minimal".
- O caminho melhor é virar extensão nossa (`wrapTool`/tools próprias). Ver `docs/research/2026-12-21-pi-durable-cli.md`.

## Ordem sugerida

1. O Gabriel abre a issue do item 1 (bug pequeno, reprodução clara) num dia útil, na voz dele, e diz que quer implementar.
2. Se vier `lgtm`, abrir o PR com o diff do item 1, rodando antes `npm run check` e `./test.sh` no clone deles.
3. Depois, a proposta do item 2, já como contribuidor aprovado.
4. Quando um patch entrar upstream, removê-lo do overlay no próximo port.
