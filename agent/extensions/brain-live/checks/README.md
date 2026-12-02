# checks

Portão de verificação por projeto: responde, em segundos, **o que esta mudança quebrou** — não "os
testes passam".

## Por que existe

Worktree isola escrita. Ele não protege comportamento: dois agentes podem terminar verdes
isoladamente e quebrar um ao outro no merge. E sem um veredito atribuível, o vermelho herdado vira
paisagem, todo mundo passa a ignorar, e a suíte morre.

Evidência que motivou: a suíte do brain existia mas **ninguém rodava inteira** — o `brain-check` só
valida frontmatter e faz parse das extensions. Na primeira execução com um comando só, o
`vault-runtime` estava vermelho fazia tempo, invisível, porque o comando declarado usava `bun run` num
teste que exige `bun test`.

## Manifesto

`.pi/checks.json` na raiz do projeto — é ele que define a raiz, não um marcador de VCS.

```json
{
  "defaultTimeoutMs": 420000,
  "link": [],
  "checks": [
    { "name": "estrutura", "cmd": "bin/brain-check", "tags": ["fast"] },
    { "name": "vault-runtime", "cmd": "bun run test/vault_runtime.test.ts", "tags": ["fast"],
      "inputs": ["test/vault_runtime.test.ts", "src/**", "!src/**/*.md"] }
  ]
}
```

`name` é obrigatório e único: é o que torna a falha atribuível ("quebrou `vault-runtime`", não
"quebrou alguma coisa"). `link` espelha caminhos do checkout real dentro do worktree da baseline
(`node_modules`, `.venv`) para projetos que precisam deles. `parallel` é opcional: sem ele, um check
por CPU disponível (`os.availableParallelism()`). A fila começa pelos checks mais lentos da última
rodada (`durations.json` no diretório de cache, só uma dica de ordem).

## Inputs e reuso

`inputs` lista globs (relativos à raiz; `**` atravessa diretórios, `!` exclui) de tudo que o check lê.
Antes de rodar qualquer check, o runner tira uma foto do working tree (arquivos rastreados e não
rastreados não ignorados, com o blob id do git de cada um) e calcula a chave do check: sha256 de
nome, `cmd`, timeout efetivo, os globs, ambiente (versão do Node, plataforma, release ativa do Agent
e `AGENT_PI_ROOT`) e os pares (caminho, blob) que casam com os globs. Cada resultado é gravado em
`results/<chave>.json` no diretório de cache; o endereço é o conteúdo, então checkouts e worktrees do
mesmo repositório compartilham resultados.

- `gate`/`run`: um check com resultado **verde** na mesma chave não roda; volta marcado `reused`.
  Vermelho nunca é reusado. `full: true` (tool) ou `--full` (`/checks`) roda tudo.
- `baseline`: a chave no commit base sai de `git ls-tree`, sem checkout. Resultado gravado na mesma
  chave (verde ou vermelho) responde a baseline sem worktree.
- Check sem `inputs` sempre roda. Glob que esquece um arquivo lido faz o check ser reusado quando não
  devia: declare diretórios inteiros, não arquivos soltos, e prefira sobrar.

## Baseline

O veredito compara contra o **commit base**: em branch de trabalho, o `merge-base` com o tronco;
no tronco, o próprio `HEAD`. Se tudo está verde, o gate dispensa a baseline. Caso contrário,
consulta somente os checks que falharam, separando `newFailures` de `stillFailing`.

O cache v2 em `~/.claude/tmp/pi-checks/` guarda resultados por sha e por check, com fingerprint
do comando e timeout efetivo. Seleções parciais são mescladas; comandos alterados rodam de novo.
Somente entradas ausentes ou inválidas rodam num worktree efêmero (nenhum worktree em cache hit).
A cada escrita, arquivos com mais de 14 dias são removidos, em todos os projetos, sem bloquear o
veredito em caso de erro. `PI_CHECKS_CACHE_DIR` sobrescreve o diretório de cache.
Cache e última rodada são gravados em arquivo temporário no mesmo diretório e renomeados, então
um leitor concorrente nunca vê JSON pela metade. `git worktree add`, `remove`/`prune` e a mescla
do cache da baseline rodam sob um lock por repositório, `<git-common-dir>/pi-checks.lock` (criação
exclusiva, com pid e horário). Dono morto no mesmo host, ou lock com mais de 10 min
(`PI_CHECKS_LOCK_STALE_MS`), é tomado. Os checks em si continuam em paralelo entre worktrees.
Como o gate consulta apenas falhas atuais, ele não enumera correções (`fixed`) da baseline.

## Superfícies

| onde | como |
|---|---|
| agente | tool `checks {action:"gate"\|"run"\|"baseline"\|"list"\|"last", tags?, only?, full?, cwd?}` |
| operador | `/checks [gate\|run\|list\|last] [tags] [--full]` |
| shell, hook e portão de merge | `bin/pi-checks gate [--tags fast] [--cwd DIR] [--json]` |

`bin/pi-checks` sai `0` quando nada novo quebrou, `1` quando há regressão e `2` em erro de
uso/config — é esse contrato que o `hooks.onStepEnd` do omni e o portão de merge consomem.

Sempre passe `cwd` do worktree ao verificar trabalho de um agente: o veredito é sobre aquele
checkout, não sobre o seu.

## Última rodada (`last`)

Cada `gate`/`run` da tool ou do `/checks` grava `ultima-rodada.json` no diretório de cache do
projeto: HEAD, impressão digital do working tree, seleção (`tags`/`only`), veredito e resultados.
A impressão digital é o sha256 de `git status --porcelain=v1 -z --untracked-files=all`, de
`git diff HEAD --binary` e do conteúdo dos arquivos não rastreados. `last` recalcula tudo e responde
`fresh` com o resultado, ou `stale` com a parte que divergiu (`head`, `status`, `diff`,
`untracked`), sem os resultados. `last` só lê: roda `git` com `GIT_OPTIONAL_LOCKS=0` e não grava nada.

## Nos subagentes

O papel recebe a tool quando lista `checks` em `tools:`. Num papel sem `edit`/`write`
(`AGENT_CHECKS_READONLY=1`), só existem `list` e `last`: `gate`, `run` e `baseline` executariam
comandos de `.pi/checks.json` fora do sandbox do bash e são recusados. Num papel escritor, sem
`tags` nem `only`, `gate`/`run`/`baseline` usam `tags: "fast"` (se o manifesto tiver checks `fast`);
o gate completo fica com o `integrate`.

## Portão de merge (`bin/pi-merge`)

Verde no worktree isolado **não prova nada**: dois agentes podem terminar verdes sozinhos e quebrar
um ao outro ao juntar, porque cada um mexeu numa metade de um invariante que ninguém sozinho violou.

```
pi-merge <branch|worktree> [--repo DIR] [--trunk main] [--tags fast] [--integrate]
```

Monta a junção num worktree efêmero do tronco, roda os checks **nesse resultado** e compara com a
baseline do tronco. Só integra depois de verde, e por padrão só opina — `--integrate` é explícito.

- conflito textual: reportado com os arquivos nomeados, `merge --abort`, tronco intocado;
- regressão de comportamento: bloqueia dizendo o que quebrou, deixando claro que cada lado podia
  estar verde sozinho;
- integração: `merge --ff-only` no worktree do tronco quando ele está checkado e limpo; se o tronco
  não estiver em lugar nenhum, move a ref por compare-and-swap, que falha se alguém avançou o tronco
  durante a verificação;
- tronco sujo: recusa (exit 2) em vez de integrar por trás de trabalho não commitado;
- um lock por repo (`.git/pi-merge.lock`, com detecção de dono morto) serializa integrações
  concorrentes — a corrida entre dois agentes é justamente o que o portão existe para evitar.

## O caminho fácil é o caminho verificado

Ferramenta que depende de lembrança não é usada. Por isso o portão está plugado no `brain-commit`:

- **commit direto na `main` é recusado** — trabalho novo entra por branch e integra por
  `bin/pi-merge <branch> --integrate`, que verifica a junção. Emergência: `--force-main`;
- antes de criar o commit (não depois), roda `pi-checks gate --tags fast`; regressão nova aborta com
  as mudanças intactas no worktree. Vermelho legítimo passa com `--no-checks`, que é uma decisão
  explícita e visível no histórico do terminal.

O gate roda antes do commit de propósito: melhor não criar o commit ruim do que revertê-lo depois.
