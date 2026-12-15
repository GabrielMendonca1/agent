# Agent LTS

O harness existe para dar ao modelo o que só o usuário pode dizer e os fatos que ele não consegue observar. Não é um roteiro de como resolver a tarefa.

| Decisão | Onde vive |
|---|---|
| Visão: qual resultado quero? | Na tarefa. |
| Gosto: como reconheço um bom resultado? | No meu `SYSTEM.md`. As convenções do projeto ficam no `AGENTS.md`. |
| Autonomia: o que pode fazer sem mim? | Nas ferramentas e permissões da sessão. |
| Julgamento: o que ainda preciso decidir? | Nos limites que estabeleço. O medidor informa custo e saldo; não escolhe a estratégia. |

O Pi monta o contexto. O Agent fornece [o texto base](../agent/extensions/agent/lib/harness-prompt.md) e fatos em seções separadas, sem reescrever as instruções do usuário. Quatro ferramentas lidam com arquivos e comandos. `codemode` dá acesso às demais sob demanda.

**Uma tarefa isolada não é uma nova conversa compartilhada.** `tools.agent` usa o perfil global, a tarefa e os anexos explícitos no mesmo diretório. Para falar com pessoas ou outras sessões, use o Megamind. [Funcionamento e limites](setup.md#o-que-vem-no-agent-lts).

Antes de automatizar uma decisão, compare o resultado, o tempo e o custo em tarefas reais. Um provedor simulado comprova o que foi enviado, não a qualidade da resposta. As medições de dezembro de 2026 foram exploratórias: no mesmo problema o custo variou de US$ 3,83 a US$ 5,66.
