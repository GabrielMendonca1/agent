# Bench de tarefas

O portão verifica as tarefas **sem chamar um modelo**:

```sh
node scripts/bench/run.mjs --dry --tasks all
```

Cada projeto temporário precisa falhar intacto e passar com a solução de referência. Os verificadores ficam fora do projeto. Isso testa o instrumento, não a qualidade do Agent. As quatro tarefas históricas de `orchestration` continuam apenas no `--dry`: exigiam `subagent` e registros de jobs que `tools.agent` não produz.

## Comparar duas versões

**Sem `--dry`, o comando usa o provedor configurado e pode gerar custo.** Use perfis de teste separados (`PI_CODING_AGENT_DIR`), com as mesmas permissões, modelo, raciocínio e instruções pessoais. Use uma pasta vazia de resultados por execução. Não rode nas sessões de trabalho.

```sh
AGENT_BIN=/caminho/do/binario node scripts/bench/run.mjs \
  --tasks solo --models provedor/modelo --trials 3 --concurrency 1 \
  --max-usd 5 --out /caminho/dos/resultados/A
```

- `AGENT_BIN` pode ser o Agent, o Pi oficial ou um launcher isolado; sem ele, vale `agent` do PATH. Para um binário explícito, anote o commit e o perfil usados: o relatório não atribui a ele a identidade da instalação local.
- Repita com o outro binário em `B`. Alterne a ordem. Para comparar modos do Pi, configure `codemode.mode` nos perfis e verifique as ferramentas recebidas. A antiga variável `AGENT_CODEMODE_MODE` não muda o Pi atual; `--modes` agora falha antes de chamar o provedor.
- `solo` (padrão): `invoice`, `topic-search`, `rename`, `config-docs`, `records`, `long-command`. Aceita também ids separados por vírgulas. O bench desliga a delegação do Agent, o cache keeper, o cliente local do Megamind e o MCP. Não é um sandbox.
- `--max-usd` é um limite aproximado, verificado **depois** das respostas. Requisições em voo podem ultrapassá-lo. Os valores são estimativas de uso do provedor, não faturas.
- Compare acertos em todas as tentativas. Para custo e tempo, compare as mesmas tarefas aprovadas em todas as versões. `report.json` e `report.md` mostram as tentativas, medianas e erros. Os relatórios, sessões, traces e projetos que falharam podem conter conteúdo privado. Não os publique.
