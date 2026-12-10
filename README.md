# Agent

Agent é o agente de terminal pessoal do Gabriel, usado na ARCA, no Omni e em projetos pessoais, com o Megamind como integração. É o [Pi oficial](https://github.com/earendil-works/pi) **1.9.0 clássico** (base `1a6ac0bd5f435e21e35f1f9314ac24765664820d`) com 13 patches pequenos (`overlay/`), mais:

- `agent/`: extensões (`agent/extensions/agent`, `agent/extensions/brain-live`), temas e skills por categoria;
- `skills/`: skills padrão copiadas para o store a cada ativação;
- `scripts/`: updater, launcher e os testes do portão de checks (`.pi/checks.json`).

Esta é a versão LTS: um harness pequeno sobre o Pi. O modelo recebe o prompt de oito linhas do harness, o seu `SYSTEM.md` sem alteração, o `AGENTS.md` do diretório e os nomes das skills. As tools declaradas são `read`, `write`, `edit`, `bash` e `codemode`; o resto, inclusive o Megamind (servidor MCP `mm mcp`, quando o `mm` está instalado), é chamado de dentro do `codemode`. Depois de cada turno uma linha informa contexto, tokens, custo, tempo e o orçamento, se houver. Os comandos rodam com as credenciais do usuário; `AGENT_LTS_SANDBOX=on` liga o sandbox. Vêm também a TUI, as contas por provider e o cache keeper (compactação ociosa só com `AGENT_IDLE_COMPACT=1`). Detalhes em [docs/setup.md](docs/setup.md#o-que-vem-no-agent-lts).

Distribuição por artefatos prontos via HTTPS (GitHub Releases público ou origem própria), com verificação Ed25519 de `SHA256SUMS`. Não exige clone, build, `gh` nem Node pré-instalado (usa Node 24 portátil em `<store>/node`). A chave pública oficial ainda não está provisionada: sem uma chave configurada, a instalação remota é recusada. Veja [como instalar e inspecionar o artefato](docs/setup.md#instalação-por-artefato) e [como provisionar a chave](docs/setup.md#provisionar-a-chave-de-assinatura-mantenedor). Instalação em `~/.local/share/agent`, perfil próprio `~/.agent` e comando `~/.local/bin/agent`; `/login` usa a conta do usuário. Update e rollback verificam o par Pi+Agent antes da troca. Nenhuma credencial ou estado pessoal é distribuído.

- Repositório: [GabrielMendonca1/agent](https://github.com/GabrielMendonca1/agent)
- Instalar e configurar: [docs/setup.md](docs/setup.md)
- Overlay, store, updater e port: [overlay/README.md](overlay/README.md)
- Nomes antigos → novos: [docs/rename-map.md](docs/rename-map.md)
- Contrato com consumidores externos: [docs/consumer-contract.md](docs/consumer-contract.md)

Licença MIT ([LICENSE](LICENSE)); atribuições em [NOTICE](NOTICE).
