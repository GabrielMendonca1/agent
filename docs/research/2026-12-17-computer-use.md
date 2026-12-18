# Computer use: o que os labs e os usuários avançados usam (dez/2026)

Pergunta: o que a OpenAI, a Anthropic, o Google e a Microsoft usam e recomendam para um agente operar o navegador e o computador do usuário? E o que o Agent deve copiar?

**Fontes:**
- plugins oficiais instalados nesta máquina: ChatGPT/Codex `chrome`, `computer-use`, `record-and-replay` e `computer-history`, e Claude Code 2.1.350 com o Claude in Chrome;
- documentação pública de cada lab (lida em 17/12/2026);
- downloads no npm e no PyPI e estrelas no GitHub;
- 12 dias de sessões do Agent;
- o benchmark do mesmo dia.

**Não cobre:** X/Twitter e Hacker News (a API não respondeu). Ferramentas internas dos labs só aparecem pelo que eles distribuem.

## 1. O que cada lab distribui

| Lab | Navegador do usuário | Apps nativos | Como o modelo age | Consentimento |
|---|---|---|---|---|
| **OpenAI** (ChatGPT/Codex) | **Extensão do Chrome + host nativo** (`com.openai.codexextension`), abas num grupo do agente, aba do usuário só com `claimTab` explícito, em segundo plano por padrão | `@oai/sky`: árvore de acessibilidade em **diff** + screenshot, `element_index` antes de coordenadas, espera automática de 1–5 s após cada ação, permissão por app | **Código num REPL JS persistente** (`node_repl`): só 3 ferramentas (`js`, `js_reset`, `turn_ended`). Cada aba expõe várias camadas: locators do Playwright, AX, CUA por coordenada, DOM com IDs, exportação de conteúdo (GSuite, YouTube), clipboard, logs | Taxonomia escrita: o que exige passar para o usuário, o que sempre confirma, o que aceita aprovação prévia e o que é livre. "Prefira conectores, APIs ou CLIs antes da interface" |
| **Anthropic** (Claude Code) | **Extensão Claude in Chrome + host nativo** (`claude --chrome-native-host`) + relay; abas num grupo próprio, janela visível; `browser_batch` agrupa ações | "Computer use" separado no macOS | Ferramentas MCP (`claude-in-chrome`) carregadas sob demanda (`--chrome`, `@browser`); a doc avisa que deixar ligado por padrão gasta contexto | Permissão **por site** ("permitir tudo neste site na sessão"); pausa em login e CAPTCHA; projeto não pode ligar o Chrome sozinho |
| **Anthropic** (API) | — | VM/container com Xvfb, só screenshots e coordenadas | `computer_toolset` com 17 ações, em lote, parando na primeira falha | VM isolada, lista de domínios, classificador de prompt injection. A doc aponta latência alta e scroll e planilhas pouco confiáveis |
| **OpenAI** (API) | Playwright num sandbox | PyAutoGUI | **Recomenda execução de código** (`exec_js` com Playwright) em vez do `computer` por screenshot | Ganchos `beforeAction`/`confirm`; limites de passos, tempo e custo |
| **Google** | **Chrome DevTools MCP** (equipe do Chrome, via Puppeteer/CDP); recomendado como base de subagente de navegador (referência: Gemini CLI) | Modelo Gemini Computer Use: só screenshots, coordenadas 0–999 | MCP com cerca de 38 ferramentas ou `--slim` com 3 | O Gemini devolve `safety_decision` → confirmação. O MCP não tem modelo de consentimento |
| **Microsoft** | **Playwright MCP**, com modo `--extension` (extensão do Playwright, usa abas e logins do usuário sem CDP) | — | Snapshot de acessibilidade com refs, coordenadas só com `--caps=vision` | "Not a security boundary". **Para agentes de código, a Microsoft recomenda a CLI do Playwright com skills em vez do MCP**, por gastar menos tokens |
| **Vercel** | **agent-browser**: CLI em Rust + daemon, CDP, `snapshot -i` com refs, skills na versão certa | — | Um comando curto de shell por ação | Allowlist de domínios, políticas de ação, `confirm`/`deny` |

## 2. Adoção (semana até 17/12/2026)

| Ferramenta | Downloads/semana | Estrelas no GitHub |
|---|---:|---:|
| Playwright (npm / PyPI) | 202 mi / 36,7 mi | 103 mil |
| Puppeteer | 16,2 mi | — |
| **@playwright/mcp** | **13,4 mi** | 41 mil |
| chrome-devtools-mcp | 3,5 mi | 64 mil |
| **agent-browser** | **3,2 mi** | 56 mil |
| Stagehand (Browserbase) | 2,5 mi | 26 mil |
| browser-use (PyPI) | 2,2 mi | 124 mil |
| cua (trycua) | — | 36 mil |
| UI-TARS-desktop / OmniParser / Agent-S | — | 40 mil / 26 mil / 13 mil |

O Playwright é a base de quase tudo. Entre as camadas para agentes, o Playwright MCP lidera em downloads, e o agent-browser e o DevTools MCP vêm em seguida. As ferramentas guiadas só por visão (UI-TARS, OmniParser) têm muitas estrelas e pouco uso em produção.

## 3. Onde os labs convergem

1. **Código como ação, poucas ferramentas.** A OpenAI expõe 3 ferramentas e um REPL; a API dela recomenda execução de código; a Microsoft recomenda CLI com skills; a Anthropic agrupa ações em `browser_batch`. O `codemode` do Agent já segue esse caminho.
2. **Estrutura primeiro, pixels por último.** Árvore de acessibilidade ou DOM com refs e diffs; screenshot quando a estrutura não basta; coordenadas para canvas e desktop remoto.
3. **O navegador do usuário entra por extensão, não por CDP.** A extensão e o host nativo evitam o "Permitir" a cada conexão, controlam o grupo de abas e dão permissão por site. O CDP fica para navegador próprio, testes e CI.
4. **As abas do agente ficam separadas das do usuário.** Grupo próprio; aba do usuário só quando ele pede (`claimTab`); segundo plano por padrão.
5. **Espera automática depois de cada ação** (1–5 s no sky, 500 ms de settle no Playwright MCP, `expect` no `run_steps` do cua-driver), em vez de `sleep` fixo.
6. **Política de confirmação escrita.** Ler é livre. Transmitir dados, enviar, comprar, apagar ou mudar permissões exige confirmação no momento da ação, salvo aprovação explícita no pedido.
7. **API ou CLI antes da interface.** A interface é o último recurso.
8. **Aprender com demonstração.** A OpenAI grava a sessão do usuário e transforma em skill (record & replay).

## 4. O Agent hoje

| Ponto | Situação |
|---|---|
| Código como ação | ✅ `codemode` |
| Navegador: refs compactos | ✅ agent-browser `snapshot -i`: a leitura do GitHub custou 8,5 mil caracteres, contra 21–26 mil nos MCPs |
| Navegador: conexão | ⚠️ CDP: o Chrome pede "Permitir" a cada conexão nova. Os labs usam extensão |
| Navegador: isolamento | ✅ aba fixa (sem grupo de abas). Os MCPs testados listam todas as abas do usuário em cada resposta |
| Apps nativos | ✅ cua-driver `run_steps`: árvore de acessibilidade + diff + espera + `foreground_fallback`, o mesmo desenho do `@oai/sky` |
| Política de confirmação | ⚠️ uma frase genérica na skill. Os labs têm uma taxonomia |
| API ou CLI antes da interface | ⚠️ implícito; não está escrito na skill |
| Gravar e repetir | ❌ |

## 5. Recomendações, em ordem

1. **Conectar ao Chrome por extensão.** É o que acaba com os pedidos de "Permitir". Primeiro, testar a extensão do Playwright (o endpoint `extension://chrome/Default`, de manutenção da Microsoft) com os scripts Playwright do Agent. Só se não funcionar: um daemon CDP persistente com uma única aprovação.
2. **Manter o agent-browser com `scripts/browser.mjs`** para navegação interativa (leitura mais barata e aba isolada), **e o Playwright em script** para extração e fluxos longos (mais rápido: 2,9 s para conectar, contra 5–11 s).
3. **Não usar os MCPs de navegador como padrão.** Pesam no contexto (22–37 mil caracteres de schema) e expõem a lista de abas. A Microsoft diz o mesmo do próprio MCP.
4. **Escrever na skill uma taxonomia curta de confirmação** e a regra "API ou CLI antes da interface".
5. **Depois:** grupo de abas do agente, gravar e repetir fluxos (skill a partir de uma demonstração).

Antes de cada mudança, valem as regras de `docs/design.md`: medir em tarefas reais, com e sem a mudança, e manter as garantias de permissão e isolamento.
