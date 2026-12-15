# Agent

[English](README.md) · [Contas e cotas (EN)](docs/accounts.md)

Agent é o [Pi](https://github.com/earendil-works/pi) com suas instruções, contas e ferramentas. Você define o resultado e os limites. O modelo escolhe como trabalhar.

[Instalar no macOS ou Linux](docs/setup.md#instalação-por-artefato) · [Windows](docs/setup.md#windows-x64-powershell) · [Atualizar ou voltar à versão anterior](docs/setup.md#validação-e-ativação)

Para começar sem espelhar credenciais em outros CLIs e sem aquecer o cache Anthropic com chamadas potencialmente pagas, defina `PI_ACCOUNTS_MIRROR=0` e `AGENT_CACHE_KEEPER=0` no ambiente. Use uma chave de API autorizada para clientes de terceiros.

Abra `agent` no diretório do projeto. Use `/login` para entrar, `/model` para escolher o modelo e `/resume` para retomar uma conversa.

**Por padrão, os comandos usam suas credenciais e têm acesso à máquina.** Uma nova instância (`tools.agent`) começa sem a conversa nem as instruções do projeto, mas trabalha nos mesmos arquivos. Veja [contexto, permissões e delegação](docs/setup.md#o-que-vem-no-agent-lts).

## Desenvolvimento

- [Decisões do harness](docs/lts.md) · [Extensões](agent/extensions/agent) · [Patches sobre o Pi](overlay/README.md)
- [Verificação](docs/setup.md#verificação): `node scripts/agent-checks.mjs gate` testa o checkout. `agent checks gate` usa o executor instalado.
- [Migração do Mark](docs/rename-map.md) · [Contrato com consumidores](docs/consumer-contract.md)

[Licença MIT](LICENSE) · [Créditos](NOTICE)
