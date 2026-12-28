# Setup do Agent

## O que vem no Agent LTS

O [prompt base](../agent/extensions/agent/lib/harness-prompt.md) precede o `SYSTEM.md` selecionado pelo Pi. A sessão principal recebe também as instruções do diretório, os nomes e caminhos das skills visíveis e avisos das integrações ativas. Por padrão, as cinco ferramentas diretas são `read`, `write`, `edit`, `bash` e `codemode`. O prompt base descreve esse conjunto padrão. Com `--tools` ou `--no-tools`, valem as ferramentas que o Pi realmente habilitou.

| Extensão | O que faz |
|---|---|
| `agent/prompt.ts` | Troca o prompt padrão do Pi pelo do harness, anuncia as skills disponíveis e liga o `codemode`. |
| `agent/meter.ts` | Depois de cada turno, uma linha com tamanho do contexto, tokens, custo, tempo e o que resta do orçamento ou do tempo. Orçamento opcional: `--budget <usd>`, `AGENT_BUDGET_USD` ou `/budget <usd>`. Limite de tempo opcional por execução (do prompt até o agente parar): `--time-limit <min>` ou `AGENT_TIME_LIMIT_MIN`. Os dois são conferidos a cada chamada de ferramenta: a primeira recusa deixa o modelo dizer onde parou, a segunda encerra; com TUI, o Agent pergunta se deve estender. |
| `agent/boundary.ts` | Aberta por padrão: os comandos rodam com as credenciais do usuário e acesso total à máquina. `AGENT_LTS_SANDBOX=on` restringe escrita e credenciais. No macOS, `bash` roda no sandbox do sistema; nos outros sistemas, fica indisponível nesse modo. `/grant credentials` libera credenciais e `/revoke` desfaz as concessões. Timeout padrão do `bash`: 120 s. Saída acima de 2000 linhas ou 50 KB chega ao modelo como as primeiras 200 linhas (até 10 KB), uma linha marcando o trecho omitido e o fim, dentro dos mesmos limites; a saída completa continua no arquivo indicado, e scripts do `codemode` recebem `output` como antes. Os comandos recebem `TQDM_DISABLE=1` e `PIP_PROGRESS_BAR=off`, salvo valor do usuário. |
| `agent/child.ts` | `tools.agent` no `codemode`: inicia outra instância do Agent para uma tarefa, sem contexto do projeto ou histórico. `tools.computer`: executor de computer use (ver abaixo). |
| `agent/mm.ts` | Conecta a sessão à API local do `mm` quando disponível. O modelo acessa o servidor MCP `megamind` pelo `codemode`. |
| `agent/accounts.ts` | `/accounts`: contas por provider no perfil local. [Seleção, espelhamento e cotas (EN)](accounts.md). |
| `agent/tui/` | TUI: editor e rodapé nativos, seletor `/skill`, `/swarm` (até K agentes, cada um com worktree e sessão próprias, trabalham num objetivo; sem comando de score, o objetivo vira tarefas que você confere e um verificador confirma; com comando, a nota é a do branch comum; o trabalho é integrado no branch `swarm/<id>` a cada turno, o registro fica em `.pi/swarm/<id>/log.jsonl`; conflito sem resolver ou commit recusado por um hook não entra: a mensagem final diz em que branch ou cópia o trabalho ficou; `/swarm stop` para, `/swarm resume` continua), cards de tools, temas claro/escuro. Com a saída das tools recolhida, cada tool é uma linha (`● Read(src/a.ts)`; erro mantém a linha `⎿ Erro:`) e as tools seguidas formam uma lista sem espaço entre elas. Texto entre elas, ou pensamento visível, mantém o espaçamento de sempre; com o pensamento escondido (Ctrl+T), ele vira uma linha `✻ …` dentro da lista. Ctrl+O mostra os cards completos. O resumo final conta as ações: "alterou 2 arquivos, rodou 3 comandos e fez 2 outras ações". |
| `agent/whimsical.ts` | Frases enquanto o modelo pensa; `"-whimsical"` em `extensions[]` desliga. |
| `brain-live/cache-keeper.ts` | Mantém o cache Anthropic quente com a sessão ociosa e mostra `/cache` (ver [Custo](#custo-o-que-roda-sem-prompt)). |

Não há o orquestrador antigo de subagentes, plano, todo, jobs, `ask_user`, loop guard, limpeza de resultados, checkpoints, `/handoff`, `web_*`, `skim` nem a extensão Megamind antiga.

### Iniciar outra instância do Agent

No `codemode`, `tools.agent` executa uma tarefa em outro processo do Agent:

```js
return await tools.agent({
  prompt: "Compare os ícones da imagem quanto à legibilidade a 16 px. Não edite arquivos.",
  model: "opus-5.5",
  reasoning: "medium",
  images: ["icones.png"]
})
```

Só `prompt` é obrigatório. `model` aceita `provider/model`, ID ou apelidos como `opus-5.5`, `sonnet` e `gpt`. O padrão é o modelo do pai. `reasoning` corresponde a `--thinking` no Pi e **não** herda o nível do pai: começa em `low` (`off` se o modelo não tiver raciocínio). A escolha é explícita, sem roteador.

Cada chamada começa do zero, sem sessão salva. O filho recebe o harness seguido do `SYSTEM.md` do perfil, se existir, a tarefa e os anexos explícitos. Não recebe a conversa do pai, `AGENTS.md`, `CLAUDE.md`, `.pi/SYSTEM.md` do projeto, `APPEND_SYSTEM.md`, instruções de checks, skills, templates, MCP ou extensões pessoais e do projeto. As ferramentas são as do núcleo (`read`, `write`, `edit`, `bash` e `codemode`), limitadas às ativas no pai. O filho não registra `tools.agent`.

`files` (até dez textos) e `images` (até dez imagens) usam a ferramenta `read` do pai em paralelo, antes de iniciar o filho. Os textos entram na mensagem da tarefa como dados JSON, nunca no system prompt. Se `read` truncar um arquivo (2.000 linhas ou 50 KiB), a chamada falha antes de enviar a tarefa. Para arquivos maiores, peça ao filho que leia só o trecho relevante.

**O diretório é compartilhado.** Não carregar contexto não isola arquivos. O filho pode ler e editar o projeto com as permissões recebidas. Para dividir tarefas independentes, sem edições concorrentes nos mesmos arquivos:

```js
// @options: {"background":true}
return await Promise.all(["segurança", "desempenho"].map(async foco => {
  const { text } = await tools.agent({ prompt: `Revise ${foco}, sem editar.`, files: ["src/auth.ts"] })
  return { foco, text }
}))
```

Com a primeira linha, o `codemode` devolve um ID e o pai pode continuar trabalhando. Quando o script termina, só a saída escolhida pelo script chega como mensagem de acompanhamento. Ela não interrompe uma chamada em curso. Encerrar a sessão cancela o trabalho pendente sem desfazer ações concluídas. Para esperar o resultado no próprio script (recomendado em `-p`), omita a primeira linha.

O retorno é `{ model, text, truncated, exit, metrics }`. `exit` diz como o filho terminou: `done` (respondeu), `budget` ou `time-limit` (o meter parou o filho; o texto vem prefixado com `[Agent stopped: …]`), `length`, `error`, `aborted` ou `incomplete`. O bench registra o mesmo campo por tentativa (`exitReason`). Retorne apenas `text` se o pai não precisar das métricas. Cada execução registra `agent-run` no histórico do pai, sem copiar a tarefa nem os anexos nesse registro. `totalMs` inclui os anexos e o encerramento; `startupMs` vai da criação do processo até o início da tarefa; `firstTokenMs` vai do começo da chamada ao primeiro delta de saída. `toolsMs` mede o tempo com ferramentas em execução sem duplicar intervalos paralelos. `tokensPerSecond` usa os tokens de saída e a duração das respostas do modelo. `cacheHitPct` é a porcentagem dos tokens de entrada lidos de cache; `costUsd` é o custo informado pelo Pi. O meter do pai contabiliza os tokens e o custo. Cada filho recebe o saldo e o tempo restantes ao iniciar; chamadas paralelas não reservam saldo entre si.

### Usar o computador: `tools.computer`

O agente passa um objetivo e recebe uma resposta curta. Um executor faz os cliques no Chrome do usuário (`browser.mjs`), em apps do Mac (`cua-driver`) ou em telas só de pixels:

```js
const r = await tools.computer({ task: "No WhatsApp, abra a conversa com João e traga as 3 últimas mensagens", surface: "desktop" })
// { status: "done" | "needs_user" | "blocked" | "failed", result, model, resumeId?, costUsd, totalMs }
```

- **Manual.** O executor segue `skills/system/computer-use/executor.md`. O agente principal lê apenas o `SKILL.md` curto, e as capturas de página ou janela ficam no contexto do executor.
- **Modelo.** Diferente do `tools.agent`, o `tools.computer` escolhe o modelo sozinho: a melhor família para a superfície, na versão mais nova entre as contas logadas que aceitam imagem.
  - `web`: Astra → Opus → Luna (`max`).
  - `desktop`: Fable → Astra → Opus.
  - `auto` (padrão): Astra → Fable → Opus.
  - Sem nenhuma dessas famílias, usa o modelo do pai.
  - Com duas contas, o executor pode rodar na outra conta. O `model` do retorno mostra qual foi usado.
  - Para fixar um modelo, use `model` na chamada ou `AGENT_COMPUTER_MODEL`.
  - A ordem vem do Odysseys2 (web) e do OSWorld 2.0 (desktop), dez/2026; revise quando os rankings mudarem.
- **Retomada.** `needs_user` e `blocked` devolvem `resumeId`. `tools.computer({ resume, task: "<resposta do usuário>" })` continua a mesma conversa, com a mesma aba e o mesmo modelo. As conversas do executor ficam em `~/.agent/computer/<id>` e são apagadas depois de 7 dias.
- **Limites.** As regras de confirmação estão no manual do executor. Elas não são uma barreira de permissão: o executor tem `bash` com as permissões do usuário, como o pai.

## Instalação por artefato

Antes da primeira sessão, use uma chave de API autorizada para clientes de terceiros. Para evitar gravar credenciais em outros CLIs e aquecer o cache Anthropic com chamadas potencialmente pagas, defina `PI_ACCOUNTS_MIRROR=0` e `AGENT_CACHE_KEEPER=0` no ambiente. Veja [contas e cotas (EN)](accounts.md) e [custos](#custo-o-que-roda-sem-prompt).

Os instaladores já trazem a chave pública para verificar as [releases assinadas](#assinatura-e-cadeia-de-confiança). Para instalar offline, `AGENT_RELEASE_DIR` ou `--install-artifact <arquivo>` conferem SHA-256 contra `SHA256SUMS`, **sem** verificar a assinatura Ed25519.

Pré-requisitos: Bash em macOS/Linux, ou PowerShell em Windows x64. Node não é exigido na máquina: o instalador provê o Node 24 portátil em `<store>/node` (seção Node portátil). O canal HTTPS não usa `gh`; repositório privado exige `AGENT_RELEASE_TOKEN`. Em Windows x64 nativo, também instale **Git for Windows** (Git Bash é usado pelo shell do Pi). Em macOS/Linux, não precisa de Git; nenhuma plataforma precisa de npm, clone ou build na máquina do consumidor. Não use WSL para instalar o pacote win32-x64.

macOS ou Linux:

```sh
curl -fsSL https://github.com/GabrielMendonca1/agent/releases/latest/download/install.sh | bash
```

Versão fixa: `curl -fsSL https://github.com/GabrielMendonca1/agent/releases/download/<tag>/install.sh | AGENT_VERSION=<tag> bash`.

Inspecionar antes de executar (recomendado):

```sh
curl -fsSL -o install.sh https://github.com/GabrielMendonca1/agent/releases/latest/download/install.sh
less install.sh
bash install.sh
```

Depois da instalação:

```sh
export PATH="$HOME/.local/bin:$PATH"
agent
# Na conversa: /login — ou rode agent auth login <provider> no shell
```

**Origem do script inicial.** `install.sh` e `install.ps1` não são verificados por assinatura antes de rodar: quem executa o one-liner confia na origem HTTPS do arquivo (o repositório `GabrielMendonca1/agent` ou o mirror que você escolheu). A chave pública fica dentro desse script, então um script adulterado poderia trocar a chave. A assinatura Ed25519 protege o que o script baixa depois, não o próprio script. Para outra origem, baixe, inspecione e confira por canal independente antes de executar.

### Windows x64 (PowerShell)

Uma linha, sem token em repositório público:

```powershell
irm https://github.com/GabrielMendonca1/agent/releases/latest/download/install.ps1 | iex
```

Versão fixa: `$env:AGENT_VERSION = 'vX.Y.Z'; irm https://github.com/GabrielMendonca1/agent/releases/download/vX.Y.Z/install.ps1 | iex`. `irm | iex` não passa argumentos (`--adopt-launcher`, `--store`), e o script termina com `exit`, o que pode encerrar a sessão interativa. Para argumentos ou inspeção, use a forma com arquivo:

```powershell
Invoke-WebRequest -Uri https://github.com/GabrielMendonca1/agent/releases/latest/download/install.ps1 -OutFile ./install.ps1
# inspecione ./install.ps1 antes de executar
pwsh -NoProfile -File ./install.ps1 --adopt-launcher
& "$env:USERPROFILE/.local/bin/agent.cmd" --version
& "$env:USERPROFILE/.local/bin/agent.cmd" overlay-status
& "$env:USERPROFILE/.local/bin/agent.cmd" migrate-from-mark --include-credentials --dry-run --json
```

O script também pode ser executado com `powershell -NoProfile -File`; respeite a política de execução local (não a altere automaticamente). O app deve aguardar o código de saída antes de lançar o Agent. `install.ps1` baixa `agent-distribution.mjs`, `SHA256SUMS` e `SHA256SUMS.sig` por HTTPS, verifica a assinatura Ed25519 e o SHA-256 do bootstrap antes de executá-lo, e chama `install`. A CLI aceita `install --tag <tag>` e opções do updater, como `--adopt-launcher` e `--store <path>`. Código 0 significa ativação concluída; falha retorna código não zero (erros do bootstrap: 1) com diagnóstico em stderr; stdout é log de progresso, não JSON. Não faça parsing de mensagens de progresso.

No store padrão, `--adopt-launcher` é automático, inclusive com `irm | iex`. Ao adotar um launcher (no store padrão ou em outro store explícito), o instalador verifica `~/.local/bin/agent.cmd --version` sem depender de `AGENT_STORE`. Ele recusa releases cujo bootstrap ou updater não protege os launchers existentes. Se já existir um `agent.cmd` ou `agent.ps1` de outro store, ele não é sobrescrito: inspecione e mova o arquivo manualmente se quiser trocar de store, então use o comando de repetição impresso pelo instalador. O PATH não é alterado permanentemente.

Os launchers são `%USERPROFILE%\.local\bin\agent.cmd` e `agent.ps1`; perfil padrão `%USERPROFILE%\.agent`, store `%USERPROFILE%\.local\share\agent`. Não há alteração de PATH, shell rc nem login automático. O comando de migração retorna JSON com `--json`; `--dry-run` não escreve. Remova `--dry-run` para migrar, incluindo as credenciais ausentes no destino. Uma migração efetiva preserva wrappers Mark reconhecidos como `pi.cmd.before-agent-migration` / `pi.ps1.before-agent-migration` (sufixo numérico se necessário), encaminha para `agent.cmd` e usa junctions absolutos para diretórios de skills. Wrappers desconhecidos são preservados.

`AGENT_RELEASE_DIR=<diretório>` permite instalar offline um dist local, sem rede: exige bootstrap, SHA256SUMS e exatamente um tarball da plataforma. Nesse modo não se infere identidade de release, e a confiança é só o diretório escolhido: a verificação é SHA-256 contra `SHA256SUMS`, sem Ed25519. O formato schema 1/runtimeContract 3 permanece compatível com v0.1.0; `install.sh` também aceita o bootstrap antigo dessa release.

Use `AGENT_VERSION=<tag>` para fixar uma release (sem ela, `latest`). `AGENT_RELEASE_REPO=owner/repo` escolhe outro repositório GitHub; `AGENT_RELEASE_BASE_URL` escolhe uma origem própria; `AGENT_RELEASE_TOKEN` (ou `GITHUB_TOKEN`) autentica o acesso. A confiança vem da assinatura Ed25519 de `SHA256SUMS`, não do canal: um mirror só instala o que estiver assinado pela chave embutida. Nenhum download usa HTTP fora de loopback, e nenhuma auth do Mark é copiada. Busca web e Megamind podem exigir configuração própria; não são autenticação do chat.

Padrões: store `~/.local/share/agent`, comando `~/.local/bin/agent`, perfil `~/.agent`. O instalador e o updater direto (`agent overlay-update`) aceitam `--store <dir>` e `--profile <dir>`, que prevalecem sobre `AGENT_STORE` e `AGENT_PROFILE`. Para `agent update`, use as variáveis de ambiente. Instalações e atualizações ignoram `PI_CODING_AGENT_DIR`, que continua valendo ao executar o Agent.

Um store alternativo não registra recursos sem um perfil explícito, mesmo com `--adopt-launcher`. Para atualizar ou remover registros que esse store já fez, indique o mesmo perfil. Use uma release com suporte a essas opções para instalar em um store alternativo ou selecionar um perfil explícito.

Para copiar o perfil Mark existente sem apagar a origem, use `agent migrate-from-mark` (detalhes abaixo). O bootstrap não altera shell rc. Adicione `~/.local/bin` ao PATH. Um store alternativo só adota `~/.local/bin/agent` com `--adopt-launcher` explícito.

```sh
agent update                 # canal configurado, sem build; erro de acesso preserva a instalação
agent overlay-rollback       # revalida o par anterior antes de trocar
agent overlay-status
node scripts/agent-update.mjs --install-artifact latest
node scripts/agent-update.mjs --install-artifact <tag>
node scripts/agent-update.mjs --install-artifact /caminho/agent-<id>-<os>-<arch>.tar.gz
# O arquivo SHA256SUMS deve estar no mesmo diretório do archive local.
```

### Canal HTTPS, variáveis e origem

Sem `gh`, o instalador, `agent update` e `--install-artifact latest|<tag>` leem a release por HTTPS:

- Padrão (público, sem token): `https://github.com/<repo>/releases/latest/download/latest.json`; com `AGENT_VERSION=<tag>`, `https://github.com/<repo>/releases/download/<tag>/<arquivo>`. `<repo>` é `AGENT_RELEASE_REPO` (padrão `GabrielMendonca1/agent`).
- Repositório privado: defina `AGENT_RELEASE_TOKEN` (ou `GITHUB_TOKEN`). Com token, a descoberta usa a API de releases do GitHub e os assets são baixados pela API. O token vai só em `Authorization: Bearer` e é descartado em redirect para outra origem.
- Origem própria: `AGENT_RELEASE_BASE_URL=https://host/caminho` (CDN, R2, servidor interno). Espera `<base>/latest.json` e `<base>/<tag>/<arquivo>`. Só HTTPS; `http://127.0.0.1` e `localhost` servem apenas a testes. Ao atualizar sem `AGENT_RELEASE_BASE_URL`, o Agent reutiliza a base gravada na instalação ativa sem enviar tokens. Para autenticar no mirror, defina explicitamente `AGENT_RELEASE_BASE_URL` e `AGENT_RELEASE_TOKEN`. `GITHUB_TOKEN` nunca é enviado a um mirror.
- `AGENT_RELEASE_PUBLIC_KEY` substitui a chave pública embutida. Uso restrito a testes e canais privados explícitos: quem controla essa variável escolhe em quem confiar.
- O token não é gravado em `active.json` nem em `release-identities.json`, e não deve aparecer em logs ou no stdout.

### Node portátil

- Versão fixa: Node v24.22.3 (`scripts/lib/portable-node.mjs`; hashes oficiais também fixados em `install.sh` e `install.ps1`). Layout: `<store>/node/v24.22.3/bin/node` (Windows: `v24.22.3/node.exe`) e `<store>/node/current` (link; junction no Windows).
- Instalação remota: usa o Node portátil, salvo `AGENT_USE_SYSTEM_NODE=1` com `node` >=22.19 no PATH. Se `<store>/node/v24.22.3/bin/node` não existir, baixa o arquivo oficial (`node-v24.22.3-<alvo>`) de `AGENT_NODE_BASE_URL` (padrão `https://nodejs.org/dist`; base HTTPS, ou loopback em teste), com limite de 128 MiB no instalador Bash, e confere o SHA-256 fixo no script antes de extrair. Alvos: darwin-arm64 e darwin-x64 (`.tar.gz`), linux-x64 e linux-arm64 (`.tar.xz`), win32-x64 (`.zip`). `AGENT_NODE_SHA256` substitui o hash apenas com base em loopback. Se já existir, reaproveita: `agent update` não baixa Node de novo.
- Offline (`AGENT_RELEASE_DIR`): usa o `node` do sistema se for >=22.19. Sem ele, falha, salvo se o Node portátil já existir ou `AGENT_PORTABLE_NODE=1` (que permite baixar). `AGENT_PORTABLE_NODE=1` força o portátil em qualquer modo.
- Os wrappers `agent` e `agent.cmd` usam `<store>/node/current` quando existe e caem para `node` do PATH.
- `overlay-gc` nunca remove `<store>/node`. `agent overlay-status` imprime `Portable Node: present`, `no active binary` ou `not installed`.

### Assinatura e cadeia de confiança

- `SHA256SUMS` lista o SHA-256 de cada tarball, de `install.sh`, `install.ps1`, `agent-distribution.mjs` e de `latest.json`.
- `SHA256SUMS.sig` é a assinatura Ed25519 dos bytes exatos de `SHA256SUMS`, em base64 de 64 bytes, numa linha.
- Download remoto, em ordem fixa:
  1. baixa `latest.json` (da origem ou da tag);
  2. baixa `SHA256SUMS` e `SHA256SUMS.sig` e verifica a assinatura. Sem chave configurada, nenhuma conexão de download é aberta. Assinatura ausente, inválida ou de outra chave aborta;
  3. confere o SHA-256 de `latest.json` e do tarball contra `SHA256SUMS`;
  4. só então extrai e ativa.
- `install.sh` e `install.ps1` fazem a mesma cadeia antes de executar o bootstrap: assinatura de `SHA256SUMS` com a chave embutida; SHA-256 de `latest.json` e de `agent-distribution.mjs` contra `SHA256SUMS`; só então gravam o módulo e o executam. O `agent-distribution.mjs` verifica o tarball de novo antes de extrair.
- A assinatura prova origem e bytes, não frescor. Um mirror pode servir uma release antiga assinada. Para fixar uma versão, use a tag.
- O workflow de publicação exige que `RELEASE_PUBLIC_KEY_PEM` em `scripts/lib/agent-distribution.mjs`, `scripts/install.sh` e `scripts/install.ps1` corresponda à chave de assinatura.

### Dependências externas (skills)

Duas ferramentas externas ficam fora do artefato. O manifesto único está em `scripts/lib/agent-deps.mjs`:

| Ferramenta | Mínimo | Quem usa | macOS (`agent deps --install`) | Linux / Windows (só instrução) |
|---|---|---|---|---|
| `agent-browser` | 0.43.0 | skill computer-use (web) | `brew install agent-browser` e `agent-browser install` (baixa o Chrome) | `npm install -g agent-browser && agent-browser install` |
| `cua-driver` | 0.36.0 | skill computer-use (janelas macOS) | instalador oficial `https://cua.ai/driver/install.sh` com `--no-connect --no-test` | o mesmo script / `install.ps1` |

```sh
agent deps             # status (somente leitura): versão, caminho, permissões do cua-driver
agent deps --install   # instala as ausentes pela fonte oficial; mostra os passos manuais
```

No fim de `install.sh` e de `agent update`, o Agent confere o que falta. Em terminal interativo, ele lista as ausentes e pede uma única confirmação para instalar todas. Sem TTY, com `CI` definido ou quando o app Megamind executa o install, nada é instalado: só aparece uma linha com `agent deps --install`. `AGENT_INSTALL_DEPS=1` instala sem perguntar; `AGENT_INSTALL_DEPS=0` pula a verificação. Uma dependência que falha só gera log: a instalação do Agent continua e mantém o código de saída. Sem Homebrew, o `agent-browser` é pulado com a instrução de instalá-lo em https://brew.sh. A instalação automática existe só no macOS; Linux e Windows recebem os comandos para rodar manualmente. Versões abaixo do mínimo aparecem como `desatualizado` e não são atualizadas sozinhas.

`--no-connect` impede o instalador do cua-driver de registrar MCP no Claude Code, Codex e Cursor, porque a skill usa o CLI. Os passos que exigem você nunca são automatizados, apenas indicados no fim:

- `cua-driver permissions grant`: conceda Acessibilidade e Gravação de Tela ao CuaDriver. `agent deps` lê `cua-driver permissions status` e avisa quando falta permissão.

### Identidade instalada

Instalações remotas registram em `<store>/active.json` o objeto opcional `release: { tag, assetId, repo, baseUrl? }`. `baseUrl` só é gravado para mirrors e indica a origem usada no próximo update se `AGENT_RELEASE_BASE_URL` não estiver definida. A tag é resolvida antes do download e usada explicitamente nele, mesmo para `latest`. `assetId` é o `releaseId` do manifesto: o `<id>` em `agent-<id>-<os>-<arch>.tar.gz`, não o ID numérico do GitHub nem o ID interno do runtime. O rollback restaura os valores do par anterior. Checkout, archive local e `AGENT_RELEASE_DIR` não declaram uma release remota. Com `AGENT_RELEASE_BASE_URL`, `release.repo` continua sendo `AGENT_RELEASE_REPO` (padrão `GabrielMendonca1/agent`), não a origem do mirror.

`agent overlay-status` mostra `Release: <tag> (assetId <id>, repo <owner/repo>)`, ou `Release: unknown (local install or unrecorded release)` quando não há identidade. A saída é textual; o app Megamind usa o JSON de `active.json`, comparando tag e nome do asset remoto sem depender de datas. Veja [o contrato de consumo](consumer-contract.md#identidade-da-release-instalada-megamind).

### Migração Mark → Agent

Depois de instalar/ativar o Agent:

```sh
agent migrate-from-mark --dry-run --json  # prévia sem escrever
agent migrate-from-mark --json            # migração sem prompts, incluindo credenciais
```

Origem fixa: `~/.pi/agent`; destino: `~/.agent` por padrão, ou `--destination <dir>`. O destino da migração independe de `PI_CODING_AGENT_DIR` herdado. Os links de skills usam o store padrão `~/.local/share/agent`. Execute com o HOME do sócio que está migrando. Não use o perfil real em testes.

Sessões JSONL, jobs, keybindings, índices e overviews são copiados sem sobrescrita, preservando mtime e com arquivos privados (0600). A migração copia `auth.json`, `accounts.json`, `accounts-mirror.json`, `accounts.rotations`, `secrets` e `models.json` pelas mesmas regras, sem exibir valores no relatório. A flag `--include-credentials` continua aceita para compatibilidade. O Agent pode reutilizar credenciais válidas copiadas; a migração não inicia nem valida login. `mcp.json` nunca é copiado; reconfigure os servidores MCP no Agent. O cache `models-store.json` é pulado porque pode incluir headers de autenticação; o catálogo pode ser atualizado no Agent. Arquivos de recursos pessoais em `skills/`, `agents/`, `prompts/` e `themes/` seguem as mesmas regras. Links simbólicos do perfil são pulados; as skills padrão dos stores não são copiadas. A migração preserva os arquivos brutos de sessões em `sessions/` e de durable sessions em `mark-archive/durable-sessions/`, mantendo a estrutura de diretórios. Conflitos recebem um sufixo `.mark-N`, sem sobrescrita. Para durable sessions, o sufixo é aplicado ao diretório inteiro: o banco e seus arquivos auxiliares ficam juntos, com os nomes originais. A cópia falha se o tamanho ou mtime da origem mudar durante o arquivamento. Arquivos e sessões idênticos não são duplicados. Além do arquivamento, durable sessions são importadas por `scripts/import-durable-sessions.mjs`. Uma falha de cópia retorna `error` e código 1. O dry-run do importador usa snapshots descartáveis em `os.tmpdir()`, sem escrever em `~/.pi` ou `~/.agent`. Os destinos das cópias e da importação são validados sem seguir links simbólicos.

Só `defaultProvider`, `defaultModel`, `theme` e `defaultThinkingLevel` ausentes entram em settings. `extensions`/`skills` e outras configurações do Mark não entram: o recibo de recursos do Agent continua sendo a autoridade. Revise os itens pulados e as entradas Mark específicas nas pendências. Arquivos existentes (incluindo auth/accounts) nunca são mesclados: mantenha o relatório para revisar diferenças manualmente, sem expor seu conteúdo.

Em macOS, `~/.local/bin/pi` é convertido se for um wrapper Mark reconhecido ou um symlink que resolve para um arquivo dentro de `~/.local/share/pi-overlay`. A migração guarda o original em `pi.before-agent-migration` (com sufixo numérico se necessário) e substitui `pi` atomicamente por um launcher que executa `~/.local/bin/agent`. Em macOS e Windows, o launcher preserva `PI_CODING_AGENT_DIR` (incluindo overlays do Megamind), a menos que esteja vazio ou aponte para o perfil Mark `~/.pi/agent`; nesses casos usa o destino da migração. Wrappers desconhecidos e symlinks não relacionados são preservados. Links de `~/.agents/skills` para o store Mark são reapontados quando a skill existe no Agent; os obsoletos são removidos sem backup. Nenhum outro link é alterado. O caminho estável `<store>/skills` acompanha o artefato ativo e resolve para a mesma árvore padrão usada pelo Pi; não cria cópias de skills. Diretórios legados (vazios ou contendo apenas diretórios de skills padrão conhecidas) são convertidos em symlink com backup `<store>/skills.before-agent-migration[-N]`. Conteúdo desconhecido também é preservado nesse backup e gera aviso de pendência para revisão, sem bloquear a ativação. Se a gravação da configuração falhar, o diretório original é restaurado.

A migração termina a cópia do perfil e reaponta os links de skills antes de substituir os launchers. Em seguida testa `--version` no caminho final, sem herdar overrides `AGENT_*`, `PI_*` ou `NODE_*` e sem o Node do store Agent no `PATH`. O diretório do Node que executa a migração só é removido se estiver dentro de um store Agent ou pi-overlay. Se o teste falhar, só o launcher recém-instalado é revertido; perfil, skills e outros launchers que passaram no teste não são revertidos. No Windows, um bloqueio da política do PowerShell não impede o uso de `pi.cmd` se ele passar no teste. O modo `--dry-run` não executa os testes nem faz substituições.

O JSON inclui `dryRun`, `includeCredentials`, `destination`, `copied` (planejado no dry-run), `alreadyExisted`, `skipped`, `manual` e `launchers`. Falhas também incluem `error` e retornam código 1. Cada launcher tem `path`, `status` e `backup` (caminho planejado no dry-run, backup disponível ou `null`), além de `probe` (`passed`, `failed` ou `null` se não testado) e `reason` quando houver um impedimento específico. Os estados são `planned`, `converted`, `already-forwarding`, `skipped`, `not-converted` (a operação foi interrompida antes da substituição), `blocked` (falhou nesta entrada, sem substituição), `rolled-back` (original restaurado e testado; `probe` descreve o resultado do teste do original) e `rollback-failed` (restauração falhou; use o backup informado). Estado `superagent` nunca é migrado; pare/reconfigure o daemon manualmente. Worktrees não são movidas: branches sujas, à frente do upstream ou sem prova de integração são listadas para revisão. A origem Mark e seu store permanecem intactos. No Windows, a migração trata `pi.cmd` e `pi.ps1`, não o wrapper bash `pi`.

`agent update --extensions` e outras opções nativas de atualização de pacotes continuam delegadas ao Pi. `agent update --all` instala o artefato e depois atualiza as extensões pelo Pi. Print/JSON/RPC, SDK e códigos de saída pertencem ao Pi; o launcher não reescreve stdout.

## Validação e ativação

- O bootstrap verifica SHA256SUMS, interpreta todos os headers ustar e recusa travessia, entradas duplicadas, tipos especiais, links absolutos/externos/encadeados e arquivos sob symlinks **antes de extrair**. Só então verifica o inventário integral antes de executar o updater do bundle.
- O manifesto de distribuição (`artifact.json`, schema 1, `runtimeContract:3`) fixa commit, plataforma/arquitetura, Node mínimo, perfil, hash do manifesto overlay e inventário de arquivos/modos/links. O digest cobre release e bundle; o releaseId inclui o digest portátil para distinguir atualizações só do Agent, mesmo com Pi idêntico. Nenhum recibo host-bound de `--prepare` é aceito como prova portátil.
- Antes de ativar, o updater revalida pacote/entrypoint, seleção, hashes dos patches, fingerprint, tree digest, markers e `pi --version`. O inventário portátil substitui a prova de conteúdo do recibo local, não a verificação da release. `--force` não dispensa isso.
- Sob lock do store, copia em stage e renomeia a release, prepara o par físico Pi+Agent e o plano de recursos, troca current/previous e escreve recursos/config/active. Falhas verificadas restauram o par anterior, os registros e o recibo. Diretórios candidatos não ativos podem permanecer para diagnóstico; auth e sessões nunca fazem parte da transação. Falha de recuperação é reportada, não declarada sucesso.
- Ao trocar de release (inclusive no rollback), o updater tira de `extensions`/`skills` só as entradas adicionadas pelo recibo anterior e reaplica as da release de destino. Se o recibo antigo não comprovar o delta, o updater avisa e preserva a base do CAS e retira apenas caminhos ativos sob `runtime/releases/<id-anterior>/agent/` ou que não existem mais em disco. Caminhos existentes fora dessa subárvore são preservados, mesmo dentro da release anterior. Uma exclusão `-caminho` não é removida nem reapontada enquanto a entrada ativa que ela desliga permanece no settings. As outras exclusões que apontam para a raiz da release anterior acompanham a nova. Entradas ativas com caminho absoluto inexistente sob o diretório temporário do sistema são removidas. Quando um valor editado não pode ser mesclado, ele é preservado com aviso, sem impedir a ativação.
- Uma desativação explícita é preservada nas atualizações por artefato. O runtime registra as extensões do Agent e as skills padrão pelo mesmo recibo/CAS em `runtime/resources-backup`. Cópias pessoais são preservadas, colisões recebem exclusões reversíveis; `-nome` e `-agent-setup` são respeitados. Temas pessoais e settings de modelo/thinking não são substituídos. O caminho novo não roda os syncs legados sem recibo. A instalação por artefato não reserva tecla: Shift+Tab e Ctrl+T seguem nativos do Pi. No `settings.json` do perfil entra `warnings.anthropicExtraUsage: false` só quando a chave falta, pelo mesmo recibo; valor seu nunca é sobrescrito, e o rollback só remove o `false` que ainda estiver lá.

- A extensão Megamind antiga não carrega mais. Instalações anteriores à LTS têm `<store>/extensions/megamind` em `extensions[]` (às vezes também `-<store>/extensions/megamind`), registrada fora do recibo, e uma cópia nesse caminho. A cada ativação de uma release sem essa extensão, o updater tira do settings as entradas desse caminho exato, positivas e negadas, e apaga a cópia; as demais entradas, inclusive um `arca-megamind` pessoal ou `-megamind` por nome, ficam. Com o settings ilegível, nada muda. O Megamind chega pelo `mm mcp` (ver acima).

## Contrato do runtime novo e rollback histórico

Novos artefatos internos têm manifesto **v3**, config **v2** e preload `agent/core/runtime.mjs`. O launcher exporta `AGENT_RUNTIME_ENABLED=1` e `AGENT_PI_ROOT` físico/absoluto. Preferências pertencem ao perfil `PI_CODING_AGENT_DIR`.

Não há `juiceHome`, ledger, runId nem `AGENT_JUICE_HOME/STATE` no contrato novo. `--agent-enable` liga o runtime sobre a release ativa sem build; `--juice-home <absoluto>` ainda é aceito com aviso, mas é ignorado e não acessado para artefatos novos. `--agent-disable` fecha o opt-in e desfaz os recursos por recibo. `AGENT_DISABLED=1` é um escape por processo. Preloads herdados do Agent são removidos de NODE_OPTIONS (inclusive forma separada e com aspas); opções alheias são preservadas.

Artefatos históricos **v1/v2** continuam imutáveis e usam config **v1**, com `juiceHome` e seu preload/entrada/broker declarados. O índice de pares guarda a config anterior para rollback. Voltar a eles pode religar contabilidade histórica; o updater avisa antes de ativar e recusa o rollback se o contrato antigo não puder ser recuperado. Não reescreve manifests, digests ou dados históricos.

## Provisionar a chave de assinatura (mantenedor)

A chave pública já está provisionada. Este procedimento serve para um canal novo, não para instalar ou atualizar o Agent. Trocar a chave no código não atualiza a confiança das instalações anteriores.

1. Gerar o par uma única vez, fora do repositório (o `.gitignore` não cobre `*.pem`). Em macOS/Linux:

```sh
install -d -m 700 "$HOME/agent-release-keys"
node scripts/agent-dist.mjs --keygen \
  --out-pub "$HOME/agent-release-keys/release-public.pem" \
  --out-priv "$HOME/agent-release-keys/release-private.pem"
```

`--keygen` não sobrescreve arquivos existentes e grava a privada com modo 0600. Sem `--out-pub`/`--out-priv`, o par vai para um diretório temporário novo impresso no stdout; prefira caminhos explícitos.

2. Guardar a privada no cofre de segredos do mantenedor, com backup. Não colar em chat, issue, log, commit ou worktree. Remover a cópia de trabalho depois de configurar o segredo de CI.

3. Publicar a pública por PR: substituir `RELEASE_PUBLIC_KEY_PEM` em `scripts/lib/agent-distribution.mjs` pelo conteúdo de `release-public.pem` (SPKI PEM). Replicar o mesmo valor em `install.sh` e `install.ps1`. Antes de publicar, o workflow verifica se as três cópias contêm a chave pública correspondente ao segredo de assinatura. Nos bootstraps a constante é JS entre aspas simples; PEM multilinha precisa de crase ou escapes `\n`.

4. Configurar o segredo de CI `AGENT_RELEASE_SIGNING_KEY` com o conteúdo de `release-private.pem` (PEM literal ou base64 dele; `agent-dist.mjs` aceita os dois):

```sh
gh secret set AGENT_RELEASE_SIGNING_KEY < "$HOME/agent-release-keys/release-private.pem"
```

O job `publish` do workflow (só com `workflow_dispatch` e `publish=true`) lê esse segredo em `AGENT_SIGNING_PRIVATE_KEY`, falha se estiver vazio, faz o merge com `--tag` e publica somente nesse opt-in. Não há assinatura de fallback.

5. Verificar a cadeia antes de qualquer publicação. Gerar um dist assinado com tag de teste fora do repositório e conferir a assinatura com a pública:

```sh
OUT="$(mktemp -d)/dist"
node scripts/agent-dist.mjs --merge <dir-mac> <dir-win> --out "$OUT" --tag vX.Y.Z \
  --sign-key "$HOME/agent-release-keys/release-private.pem"
OUT="$OUT" node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { verifyManifestSignature } from "./scripts/lib/agent-distribution.mjs";
  verifyManifestSignature(process.env.OUT + "/SHA256SUMS", process.env.OUT + "/SHA256SUMS.sig", readFileSync(process.env.HOME + "/agent-release-keys/release-public.pem", "utf8"));
  console.log("assinatura ok");
'
```

Para testar o caminho HTTPS completo sem publicar, sirva o dist em um servidor loopback de teste e use `AGENT_RELEASE_BASE_URL=http://127.0.0.1:<porta>`, com `AGENT_RELEASE_PUBLIC_KEY="$(cat "$HOME/agent-release-keys/release-public.pem")"` (conteúdo PEM, não caminho) para um canal de teste. Não use `gh release create` nem o workflow de publicação para esse teste.

Rotação e perda da privada não estão definidas no código. Perda impede novas releases com a chave embutida. Comprometimento exige decisão do mantenedor e nova versão do instalador com outra chave; não publique com chave comprometida.

## Produzir e verificar sem instalar no host

```sh
# Mantenedor: pipeline padrão --prepare em HOME/store temporários.
node scripts/agent-dist.mjs --out dist
# Alternativa readonly: empacotar candidato já preparado/instalado e revalidá-lo.
node scripts/agent-dist.mjs --release /caminho/fisico/releases/<id> --out dist

# Gate offline, HOME/store isolados internamente; não usa provider real nem gh real.
node scripts/test-install-artifact.mjs
node scripts/test-agent-runtime.mjs
node scripts/test-prepare-promote.mjs

# Instalação manual exclusivamente temporária do pacote real:
H=$(mktemp -d)
HOME="$H" USERPROFILE="$H" AGENT_PROFILE="$H/.agent" \
  AGENT_STORE="$H/store" AGENT_RELEASE_DIR="$PWD/dist" AGENT_WARM_START=0 \
  bash dist/install.sh --adopt-launcher
HOME="$H" PI_CODING_AGENT_DIR="$H/.agent" AGENT_STORE="$H/store" \
  "$H/.local/bin/agent" --version
```

A saída é um ustar gzip determinístico para os mesmos bytes de entrada, mais `install.sh`, `install.ps1`, bootstrap independente `agent-distribution.mjs` e SHA256SUMS. Sem chave de assinatura não há `SHA256SUMS.sig` nem `latest.json`, e o pacote serve só para instalação offline. O build normal ainda depende das fontes/dependências upstream fixadas; timestamps de builds distintos podem diferir. O pack remove `sourceRepo` da metadata e faz scan de arquivos de estado/chaves e paths pessoais em metadata. Isso não substitui revisão humana de segredos nem prova suporte a outro SO. Cada pacote declara apenas o par SO/arquitetura do build; rode startup real com provider falso e o gate completo nesse par antes de publicar. Esta implementação não publica, cria release, faz push ou migra o host.

### Distribuição multi-host e CI

Cada host gera seu próprio dist e SHA256SUMS. Una diretórios em uma saída nova; o merge verifica os hashes de entrada, recusa nomes com bytes conflitantes e calcula um único SHA256SUMS com ambos os instaladores:

```sh
node scripts/agent-dist.mjs --merge dist-mac dist-win --out dist-merged
```

Para assinar (exige tag e chave juntas): acrescente `--tag <tag> --sign-key <chave-privada.pem>` ao `--merge`, ou defina `AGENT_SIGNING_PRIVATE_KEY` (PEM ou base64). A saída ganha `latest.json` e `SHA256SUMS.sig`. `AGENT_RELEASE_REPO` define o repositório gravado em `latest.json`.

Em Windows o staging usa nomes curtos (`ad-*`, `h`, `s`); `AGENT_DIST_TMP` permite escolher uma raiz curta gravável (no CI: `C:\adtmp`). Variáveis essenciais do Windows são preservadas ao filtrar credenciais do ambiente de build. Recomenda-se uma raiz curta também para checkout e instalação.

O workflow `.github/workflows/agent-dist.yml` aceita `workflow_dispatch` ou push na branch `ci/agent-dist`. Constrói em 4 plataformas (darwin-arm64, linux-x64, linux-arm64, win32-x64) com Node 24 e salva artifacts `agent-<plataforma>`. Os smokes Linux e Windows instalam o dist local (`AGENT_RELEASE_DIR`) em HOME/store temporários, com perfil Mark falso, e verificam que nenhuma credencial é criada. O job `publish` faz o merge dos 4 hosts com `--tag` (macOS Intel/darwin-x64 não é mais publicado), assina com `AGENT_RELEASE_SIGNING_KEY` (falha se ausente) e cria ou atualiza a release com `dist/*`, incluindo `latest.json` e `SHA256SUMS.sig`. [Execução da v1.0.4](https://github.com/GabrielMendonca1/agent/actions/runs/49157271906).

Onde cada job roda é decidido por variáveis de repositório (Settings → Secrets and variables → Actions → Variables, ou `gh variable set`). O valor é o JSON de `runs-on`; variável vazia ou ausente usa o runner hospedado do GitHub.

| Variável | Jobs | Hospedado (padrão) |
|---|---|---|
| `AGENT_RUNNER_MAC` | build darwin-arm64 | `macos-latest` |
| `AGENT_RUNNER_WINDOWS` | build win32-x64, smoke-windows | `windows-2022` |
| `AGENT_RUNNER_LINUX_X64` | build linux-x64, smoke-linux, publish | `ubuntu-24.04` |
| `AGENT_RUNNER_LINUX_ARM64` | build linux-arm64 | `ubuntu-24.04-arm` |

Exemplo: `gh variable set AGENT_RUNNER_MAC --body '["self-hosted","macOS","ARM64","agent-mac"]'`. Para voltar ao hospedado, apague a variável (`gh variable delete AGENT_RUNNER_MAC`) ou dispare uma vez com `-f runners=hosted`, que ignora todas. Não há troca automática quando um runner próprio está desligado: o job fica na fila até ele voltar ou até um novo disparo com `runners=hosted`.

Runner próprio: um diretório e um serviço por repositório (neste Mac, `~/actions-runners/agent`, serviço `actions.runner.GabrielMendonca1-agent.<nome>`, etiqueta `agent-mac`). Requisitos: git e bash no PATH; no Windows, também PowerShell 7 (`pwsh`) e permissão de escrita em `C:\`. O Node vem do `setup-node`. O build usa HOME e store temporários e o job usa um gitconfig global próprio (`GIT_CONFIG_GLOBAL` em `RUNNER_TEMP`), então nada do dono da máquina é lido ou alterado. O repositório é público: o workflow não tem gatilho `pull_request`, e assim deve continuar enquanto houver runner próprio, porque um PR de fork rodaria código de terceiros nessa máquina.

Disparo sem publicação (padrão): `gh workflow run agent-dist.yml --ref <branch>`. O workflow precisa existir no ref e estar disponível no GitHub. Para publicação explicitamente aprovada: `gh workflow run agent-dist.yml --ref <branch> -f tag=vX.Y.Z -f publish=true`. Apenas esse opt-in habilita o job final que faz merge e `gh release create` ou `upload` (sem sobrescrever assets existentes). Não publique antes de validar os artifacts e os checks; a execução desse workflow não foi feita localmente.

### Portão contra a release candidata

Os checks de UI/inferência precisam do Pi recém-compilado. Não atualize o perfil real apenas para testar. Depois da instalação temporária acima, rode todos os checks de `.pi/checks.json` contra o candidato:

```sh
export AGENT_STORE="$H/store" AGENT_PI_ROOT="$H/store/current/lib/node_modules/@earendil-works/pi-coding-agent"
node scripts/agent-checks.mjs run
```

Todos precisam passar antes de publicar. Endpoints de inferência dos checks são fixtures locais; isso não substitui uma validação de login real feita pelo usuário.

## Desenvolvimento por checkout (legado)

Para ver uma mudança do checkout sem instalar: `node scripts/agent-preview.mjs [args do agent]`. Roda o Pi e as contas instalados com o preload e as extensões do checkout; só o `settings.json` vai para um perfil temporário, apagado na saída. Sessões abertas e o `agent` normal não mudam.

Requer Git, npm e Node >=22.19. `node scripts/agent-update.mjs --prepare` constrói/testa sem ativar; `--promote <ID>` exige o recibo local host-bound intacto. `node scripts/agent-update.mjs` constrói e ativa; `--agent-enable` liga o runtime novo. O caminho legado sem runtime ainda pode copiar recursos e defaults ausentes e editar `.zshrc`/`.bashrc`; não o use como teste de distribuição no HOME real.

### Skills

- O modelo vê nomes e caminhos. Para `computer-use`, `plan` e `megamind`, vê também a descrição curta do `SKILL.md`. Só usa `plan` quando o usuário pede um plano ou invoca a skill, não para organizar o próprio trabalho. As de `agent/skills/system/` e a `megamind` são anunciadas; `creative-ui`, `impeccable`, `humanizer`, `repeat` e `teach` ficam sob demanda. Skills pessoais em `~/.agents/skills` ou `<perfil>/skills` também são anunciadas, salvo exclusão nas settings (por exemplo `!nome`) ou `disable-model-invocation: true`.
- `/skill` ou `/skill:` abre o catálogo agrupado por categoria. A [extensão de prompt](../agent/extensions/agent/prompt.ts) filtra só o anúncio, sem alterar o catálogo do Pi. Um Agent filho inicia sem skills.
- `/skill:plan …` reúne as decisões em uma página HTML interativa que funciona offline. Para devolver as respostas, use **Respond → Copy response** e cole no chat. Para planos compartilhados, a resposta pode identificar a revisão (`scheduled-send@v2`). `/skill:megamind` inclui a coordenação de metas e o registro de decisões; a página não envia nada sozinha.
- `/skill:nome` funciona em qualquer lugar da mensagem, e mais de uma skill pode ser citada ("corrija tudo e depois rode /skill:impeccable"). O Agent carrega cada skill conhecida que aparece no texto; um nome desconhecido fica como texto.
- `/skill:creative-ui jury …` avalia um site sem alterá-lo. `/skill:impeccable` reúne as opções de design em uma skill, sem instalar a CLI externa. [Fontes e adaptações](../agent/skills/CREDITS.md).

## Estado da instalação e limpeza

```sh
agent overlay-status            # o que está rodando e se o checkout está à frente
agent overlay-gc --dry-run      # o que a limpeza apagaria (nada é apagado)
agent overlay-gc                # apaga, guardando 1 item sem uso de cada tipo
```

O runtime não chama modelos fora dos seus pedidos, exceto o cache keeper (ver Custo). `/cache` mostra as métricas de cache da sessão; tokens e custo ficam no rodapé da TUI, na linha do meter e em `/session`.

Instalações por artefato atualizam com `agent update`, não com commits do checkout. `agent overlay-update` continua sendo o caminho de desenvolvimento que reconstrói a release.

### Deploy com sessões abertas

`agent update`, `agent overlay-update` e `node scripts/agent-update.mjs` podem rodar com sessões abertas. Uma sessão aberta continua no build com que começou até ser reiniciada: a release Pi e o artefato Agent (`<store>/runtime/releases/<id>`) ficam fixos no processo.

- O launcher passa caminhos físicos: `AGENT_PI_ROOT` (release Pi), `NODE_OPTIONS --import=<artefato>/agent/core/runtime.mjs` e `AGENT_ARTIFACT_ROOT` (artefato).
- O deploy reescreve `extensions`/`skills` do `settings.json` e o link `<store>/skills`. O Pi relê esse arquivo em `/new`, `/resume`, fork e `/reload`. O preload (`agent/core/artifact-pin.mjs`) reescreve, nessa leitura, toda entrada que aponta para outro artefato ou para `<store>/skills` para o artefato do processo. Uma entrada que só existe no build novo é ignorada. Os links que o app Megamind põe em `~/.agents/skills` apontam para `<store>/skills` e passam a resolver para o artefato novo; o preload esconde a colisão de skill entre o mesmo caminho em dois artefatos (`runtime/releases/<id>/…`), sem esconder colisões reais. Se a sessão antiga gravar `extensions`/`skills` (por exemplo `pi install`), grava os caminhos do artefato dela; o próximo `agent update` reaplica o registro.
- A limpeza não apaga o que um processo vivo usa. `agent overlay-gc` e o GC do update consultam `ps eww` (argumentos e ambiente) e `lsof`. Release Pi, artefato Agent e overlay bundle citados ou abertos por um processo vivo ficam ("in use by running process N") e saem num GC depois que o processo termina. Sem inspeção de processos (Windows), artefatos e symlinks de release ficam.

## Atualizar o Pi

O Agent traz o próprio Pi dentro do store, em releases imutáveis. Um Pi global instalado por npm não afeta o Agent.

| Comando | Faz |
|---|---|
| `agent update` | Instala o último artefato do Agent. Não chama o auto-update do Pi. |
| `agent update --extensions`, `--models` ou outros argumentos | Delega ao Pi. |
| `agent update --all` | Instala o artefato e depois atualiza as extensões pelo Pi. |

Pi novo só chega com artefato novo. Quem faz o quê:

- Mantenedor: reaplica os patches de `overlay/manifest.json` sobre o Pi upstream novo, passa o portão e publica o artefato.
- Consumidor: roda `agent update`.

A lista e a ordem de aplicação ficam no [manifesto](../overlay/manifest.json). Linhas: inserções/remoções de `git apply --stat`, testes incluídos. Fragilidade: risco de conflito num port, pelo quanto o patch mexe em arquivo central do upstream.

| Patch | Função | Linhas | Fragilidade |
|---|---|---|---|
| `pi-black` | Lane Anthropic OAuth com identidade Claude Code (2.1.322), sem message threads. | +525/−15 | Média: arquivo novo, mas edita `anthropic-messages.ts`. |
| `garime-frame` | Moldura, tema, progresso e widgets no fim da conversa. | +726/−94 | Alta: 18 arquivos, componentes e `interactive-mode.ts`. |
| `pi-account-env` | Conta por projeto via `PI_ACCOUNT_<PROVIDER>`. | +887/−9 | Média: arquivo novo, mas edita `auth-storage.ts` e `model-runtime.ts`. |
| `stream-markdown` | Agrupa deltas por quadro e `PI_TUI_HZ`. | +288/−6 | Alta: `interactive-mode.ts` e `tui.ts`. |
| `codemode-typed-results` | Resultados estruturados de read/grep/find em scripts. | +103/−7 | Baixa: acréscimos nas tools. |
| `codemode-background` | Codemode em segundo plano após 5 min, saída parcial e cancelamento. | +213/−12 | Média: separa o tempo de espera do executor do Pi. |
| `tool-load-append` | Tool carregada no meio da sessão não reescreve o system prompt. | +209/−25 | Média: `agent-session.ts`. |
| `cc-hidden-tool-names` | No OAuth Anthropic, `Bash`/`Read` de tool escondida voltam em minúsculas. | +22/−2 | Baixa: poucas linhas, mas no mesmo arquivo de `pi-black`. |
| `auth-guidance-short` | Avisos de falta de login/modelo/chave e diálogo de login do Bedrock sem "See:" e sem os caminhos de `providers.md`/`models.md`. | +47/−12 | Baixa: uma função em `auth-guidance.ts` e três linhas em `interactive-mode.ts`. |
| `mcp-structured-content` | Chamada direta de tool MCP mostra ao modelo o `structuredContent` que o texto do servidor não traz. | +103/−6 | Baixa: uma função em `extensions/mcp/tools.ts`. |
| `chat-model-visibility` | `/model` e a busca exata do chat escondem o provider `openrouter`; Google e Gemini aparecem. | +37/−17 | Média: `model-selector.ts` e `interactive-mode.ts`. |

O Pi 1.10.0 já oferece `gpt-6.3-astra` em `openai` e `openai-codex` sem backport.

## Avisos da TUI e como desligar

Ao terminar, o Agent mostra duração, estado, horário e um `∴ resumo:` da última resposta. A extensão seleciona frases da própria resposta, priorizando uma conclusão explícita e ressalvas próximas. Não faz outra chamada ao modelo, não grava o resumo na sessão e não o envia no próximo turno. Ao retomar, reconstrói o cartão a partir das mensagens salvas.

| Aviso | Desligar |
|---|---|
| "Anthropic subscription auth is active. Third-party harness usage draws from extra usage..." | `warnings.anthropicExtraUsage: false` no settings, ou `/settings`. Instalação por artefato já grava `false` se a chave faltar. |
| "Update Available ... Run agent update" | Já desligado: o launcher do Agent exporta `PI_SKIP_VERSION_CHECK=1` quando a variável não está definida. `PI_SKIP_VERSION_CHECK=` (vazio) religa. |
| "Package Updates Available" | Só `PI_OFFLINE=1` ou `--offline`. |
| Changelog após troca de versão do Pi | Não desliga. `collapseChangelog: true` reduz a uma linha. Só aparece em sessão nova. |
| Cabeçalho e detalhes de startup | `quietStartup: "header"` é o padrão para novos perfis: mantém o cabeçalho sem listar recursos. `true` esconde ambos, `false` mostra ambos. A atualização preserva preferências existentes. |
| Frases enquanto o modelo pensa ("Schlepping...") | Extensão `whimsical`: `"-whimsical"` em `extensions[]`. Ver abaixo. |
| "No models available. Run agent auth login <provider> in your shell, or use /login in the interactive session." | Some ao fazer `/login` ou configurar uma chave. Os caminhos de `docs/providers.md` e `docs/models.md` que vinham abaixo foram removidos pelo patch `auth-guidance-short`. |
| "You can also use an AWS profile, IAM keys, or role-based credentials." (`/login` do Amazon Bedrock) | Só aparece nesse diálogo. O "See:" e o caminho de `docs/providers.md` que vinham abaixo foram removidos pelo patch `auth-guidance-short`. |

```json
{
  "warnings": { "anthropicExtraUsage": false },
  "collapseChangelog": true,
  "quietStartup": "header"
}
```

- O aviso de versão é enganoso no Agent: `agent update` só traz Pi novo quando houver artefato novo.
- `PI_OFFLINE=1` também desliga o refresh do catálogo de modelos no startup e a checagem de pacotes; não é necessário para o aviso de versão.
- `-whimsical` só vale quando o plano de recursos roda. Acrescente `"-whimsical"` em `extensions[]`: a próxima troca de release respeita a exclusão. Para aplicar imediatamente na release atual, rode `agent overlay-update --agent-disable` **antes de editar**, depois acrescente a exclusão e rode `agent overlay-update --agent-enable`.
- O banner "pi has joined Earendil" não é automático; só aparece por comando.
- Custo em USD no rodapé é preço de lista calculado localmente, não fatura. Com assinatura, representa consumo de cota.

## Custo: o que roda sem prompt

Chamadas pagas que não saem de uma mensagem sua. Todas usam a sua conta ou chave do provider.

| Recurso | Gatilho | Padrão | Desligar |
|---|---|---|---|
| Cache-keeper | Sessão ociosa, modelo Anthropic com `cache_control`. Reenvia o último payload com saída limitada, a 90% do TTL: a cada 54 min (TTL 1h) ou 4 min 30 s (TTL 5 min). | Ligado. | `AGENT_CACHE_KEEPER=0` |
| Compactação ociosa | Contexto ≥ 300k tokens e o aquecimento acabou, nunca antes de 54 min parado; agente ocioso, sem fila e editor vazio. Resume no modelo selecionado. | Ligada. | `AGENT_IDLE_COMPACT=0` |
| Compactação por limiar | A do Pi, ao chegar no limite do contexto (janela − 16k). Com cache quente o cache keeper pode adiá-la por alguns turnos, nunca além do limite duro. Na sessão interativa ela vem antes, em 400k tokens: cada turno relê o contexto inteiro. Execuções de uma vez só (`agent -p`, `--mode json`/`rpc` e os filhos de `tools.agent`/`tools.computer`) são temporárias e ficam no ponto do Pi. | Ligada. | `AGENT_COMPACT_AT=<tokens>` muda o ponto em qualquer processo (`250k`, `1M`); `0` volta ao ponto do Pi. |

O aquecedor nativo do Pi (`cacheWarming`) fica parado, inclusive com `AGENT_CACHE_KEEPER=0`; a lane OAuth Anthropic não usa message threads (cada request leva system, tools e a conversa inteira).

Prompt cache: o launcher define `PI_CACHE_RETENTION=long` (TTL 1h) quando a variável não está definida; um valor do usuário, inclusive `none`, prevalece. Escrita de cache custa 2× a entrada com TTL 1h e 1,25× com 5 min; leitura, 0,1×.

Cache-keeper em detalhe:

- Só Anthropic Messages API, com o mesmo provider/modelo do último request real.
- Até três pings por pausa, a 90% de cada TTL. Não tenta renovar se o prazo já expirou (por exemplo, após o computador dormir). Não lê nem grava o histórico de pausas por projeto. Os arquivos antigos ficam intactos.
- Teto por ping: `AGENT_CACHE_KEEPER_MAX_PING_USD` (padrão US$ 0,50). Teto por sessão: `AGENT_CACHE_KEEPER_MAX_SESSION_USD` (padrão US$ 5; `0` desliga os pings). A cada tentativa, o keeper soma a estimativa de leitura de cache e saída máxima; não agenda outro ping se o saldo não cobrir a próxima estimativa. O teto vale por sessão, inclusive ao retomá-la. O orçamento aparece em `/cache`; o rodapé indica quando o teto impede o aquecimento. É um teto de custo estimado, não de cobrança: um ping que erra o cache paga escrita antes de parar.
- Thinking com budget fixo B: o ping usa `max_tokens` B+1 e só sai se o pior caso couber no teto e em 25% da perda evitada; senão é pulado. Sem thinking, ou thinking adaptive, `max_tokens` 1.
- Para no primeiro ping sem acerto, em qualquer entrada sua e no fim da sessão.
- Message threads (chave de API Anthropic em `api.anthropic.com`, ou `compat.supportsMessageThreads`): não aquece. A barra mostra `cache ❄ (message-threads)`. A lane OAuth não usa threads e continua aquecendo.

`AGENT_IDLE_COMPACT_MIN_TOKENS` ajusta o mínimo da compactação ociosa (piso 100k).

## Dependências pessoais / degradação

O código de `agent/` não depende de caminhos fixos no diretório pessoal nem de infraestrutura pessoal.

| Extensão | Sem infraestrutura pessoal |
|---|---|
| prompt, meter, boundary | Locais; nada a configurar. |
| child | Usa a instalação do Agent que iniciou o pai. Não depende de `mm`. |
| mm | Sem o binário `mm` no PATH, não registra nada. |
| accounts | O espelhamento, ligado por padrão, pode gravar credenciais nos locais usados pelo Codex e Claude Code. `PI_ACCOUNTS_MIRROR=0` desliga essa integração. |
| tui, whimsical | Código local, não depende de serviço Garime. Recursos interativos guardados por modo/UI. |
| cache-keeper | Só age com provider Anthropic; estado em `<perfil>/cache-keeper`. |

## Verificação

[`.pi/checks.json`](../.pi/checks.json) declara os checks. No checkout, use o executor do próprio repositório:

```sh
node scripts/agent-checks.mjs list   # nomes e comandos
node scripts/agent-checks.mjs gate   # compara falhas com a base; --base <commit> escolhe a referência
node scripts/agent-checks.mjs run    # exige que todos passem
```

`gate` só trata uma falha como herdada se a base declarar o mesmo nome, comando, recurso e timeout e o check também falhar lá. Isso não prova que a causa é a mesma. Para uma release, use `run`.

### Trabalho local pesado (piloto no macOS)

Requer uma versão de `mm` no PATH com `mm run` e `mm top`. Confira `mm top --json` antes de iniciar o Agent com `MM_RESOURCE_GOVERNOR=1 agent`. Sem essa variável, nada muda. O CLI também funciona por conta própria: `mm run --heavy -- cargo test --locked` ou `mm run --exclusive -- bun run test:scripts`.

Há **uma vaga por usuário local** para os comandos participantes em todos os worktrees. A pressão de memória é apenas um aviso: nunca suspende processos nem impede novas admissões. Mesmo sob pressão crítica, uma vaga livre permite iniciar o comando. Uma vaga ocupada permite até cinco minutos de espera; o timeout da execução começa depois. Ao chamar o executor de checks inteiro de outro processo, dê tempo para todas as esperas e execuções. Uma expiração de fila não é um teste herdado nem motivo para tentar de novo automaticamente.

- O `bash` do Agent e `agent checks` reconhecem chamadas diretas simples de `cargo build/check/test/bench/clippy`, `bun test` e `bun run test:scripts`. Não interpretam programas de shell. Para uma compilação com aspas, redirecionamento ou várias etapas, o modelo pode marcar `heavy: true` no `bash`. Use um comando por vez, em primeiro plano.
- No `.pi/checks.json`, marque scripts com `"resource": "heavy"` ou `"resource": "exclusive"` (por exemplo, a suíte completa de API). As duas opções compartilham a mesma vaga neste piloto. Não envolva o executor inteiro com `mm run`: os checks leves não precisam da vaga. Um comando filho com `MM_RUN_ACTIVE` já participa da execução do pai.
- `mm top` mostra a fila. O piloto não muda o shell global, não controla comandos externos sem adesão e não substitui limites de memória do SO.

`agent-startup` usa o Pi instalado, com HOME, agent-dir, cwd e store temporários e sem credenciais herdadas. Carrega os registros instalados e abre `pi --mode json -p`, conferindo que as tools são exatamente `read`, `write`, `edit`, `bash` e `codemode`. O provider aponta para loopback fechado com chave fictícia; não há inferência real. `agent-installed` faz o mesmo pelo artefato instalado com um provider falso e confere o system prompt de cada requisição, além de rollback e arquivos pessoais intactos.

## Contexto do projeto e regras

O Pi carrega `AGENTS.md` na sessão principal. Neste repositório ele é gerado a partir de `.agent/header.md` e `.agent/rules.md`. O `SYSTEM.md` do perfil fica em `~/.agent`; `.pi/SYSTEM.md` do projeto tem prioridade na sessão principal, mas [não no filho](#iniciar-outra-instância-do-agent).
