/**
 * `/swarm`: formulário (estilo Claude Code) + executor mínimo.
 *
 * O objetivo vira tarefas verificáveis (você confere) divididas entre os agentes. Cada agente tem worktree
 * e sessão próprias; depois de cada turno o swarm integra o trabalho no branch comum `swarm/<id>` e traz o
 * branch de volta para todos. Quem diz que terminou dispara um verificador de fora; o que falta volta para
 * quem está livre. Com um comando de score, todos trabalham no mesmo objetivo e a nota é a do branch comum.
 */
import { exec, execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Editor, Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TUI } from "@earendil-works/pi-tui";

import { childArgs, delegated, resolveModel } from "../subagents";
import { runChild } from "../lib/run-child.mjs";
import { durable, runWorker } from "../lib/run-worker.mjs";
import { paint, paletteFor, type ThemeLike } from "./claude-style";
import { verifyChecklist, type Check } from "./swarm-checks";

export type Draft = Record<"objective" | "command" | "direction" | "target" | "kMax" | "time" | "models" | "tasks", string>;
export type Spec = { objective: string; command: string; direction: string; target?: number; kMax: number; timeLimitMin?: number; models: string[]; tasksFile?: string };
type Id = keyof Draft | "start";
type FieldDef = { id: Id; label: string; options?: [string, string][]; unit?: string; hint?: string; help: string };

const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// label curto · hint (exemplo quando vazio) · help (explicação sob o campo ativo)
const FIELDS: FieldDef[] = [
	{ id: "objective", label: "Objetivo", hint: "ex.: deixar o parser 2x mais rápido sem quebrar os testes", help: "Em uma frase, o que deve melhorar. Os agentes leem isto como a tarefa." },
	{ id: "command", label: "Como medir", hint: "vazio = checklist · ou um comando, ex.: npm run bench", help: "Vazio: o objetivo vira tarefas verificáveis, você confere, e um avaliador confirma cada uma. Ou um comando que imprime a nota no fim." },
	{ id: "direction", label: "Melhor quando", options: [["min", "menor"], ["max", "maior"]], help: "Só para comando. Menor para tempo, erros ou tamanho; maior para acertos ou pontos." },
	{ id: "target", label: "Meta", hint: "opcional · ex.: 0", help: "Opcional, só para comando. O swarm para quando a nota chegar aqui. No checklist, a meta é 0." },
	{ id: "kMax", label: "Agentes", unit: "até", help: "Agentes trabalhando ao mesmo tempo, cada um com sua cópia do projeto e sua parte do trabalho." },
	{ id: "time", label: "Tempo máximo", hint: "opcional · em minutos", help: "Opcional, em minutos. Sem valor, para quando tudo estiver feito ou com /swarm stop." },
	{ id: "models", label: "Modelos", hint: "opcional · modelo da sessão", help: `Alterne modelos por agente. Ex.: opus-5.6:high,gpt-6.3-astra:high. Esforço opcional: ${EFFORTS.join(", ")} (padrão: medium).` },
	{ id: "start", label: "Iniciar swarm", help: "Enter inicia. Tudo é integrado no branch swarm/<id> para você revisar." },
];
const FLAGS: Record<string, keyof Draft> = { score: "command", target: "target", "k-max": "kMax", time: "time", models: "models", tasks: "tasks" };

export function parseArgs(args: string): Draft {
	const d: Draft = { objective: "", command: "", direction: "min", target: "", kMax: "4", time: "", models: "", tasks: "" };
	const tokens = [...String(args ?? "").matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
	const words: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const flag = tokens[i].startsWith("--") ? tokens[i].slice(2) : undefined;
		if (flag === "max" || flag === "min") d.direction = flag;
		else if (flag && FLAGS[flag]) d[FLAGS[flag]] = tokens[++i] ?? "";
		else words.push(tokens[i]);
	}
	d.objective = words.join(" ");
	return d;
}

const num = (s: string) => (s.trim() ? Number(s.trim().replace(",", ".")) : undefined);

export function validate(d: Draft): { errors: Partial<Record<Id, string>>; spec?: Spec } {
	const [target, kMax, time] = [d.target, d.kMax, d.time].map(num);
	const errors: Partial<Record<Id, string>> = {};
	if (!d.objective.trim()) errors.objective = "descreva o objetivo";
	if (target !== undefined && !Number.isFinite(target)) errors.target = "use só um número";
	if (!Number.isInteger(kMax) || kMax! < 1 || kMax! > 64) errors.kMax = "um número de 1 a 64";
	if (time !== undefined && !(time > 0)) errors.time = "maior que zero";
	if (Object.keys(errors).length) return { errors };
	const models = d.models.split(",").map((m) => m.trim()).filter(Boolean);
	return { errors, spec: { objective: d.objective.trim(), command: d.command.trim(), direction: d.direction, target, kMax: kMax!, timeLimitMin: time, models, ...(d.tasks.trim() ? { tasksFile: d.tasks.trim() } : {}) } };
}

/** Brilho do Claude Code: uma faixa clara atravessa o texto. */
const shimmer = (text: string, tick: number, base: string, glow: string) =>
	[...text].map((ch, i) => paint(ch, { fg: Math.abs(i - ((tick % (text.length + 12)) - 6)) < 3 ? glow : base, bold: true })).join("");

export class SwarmForm {
	focused = false;
	private at = 0;
	private tick = 0;
	private errors: Partial<Record<Id, string>> = {};
	private readonly editor: Editor;
	private readonly inputs = new Map<Id, Input>();
	private readonly timer = setInterval(() => { this.tick++; this.tui.requestRender(); }, 80);

	constructor(private tui: TUI, private theme: Theme, private d: Draft, private done: (spec?: Spec) => void) {
		this.editor = new Editor(tui, { borderColor: (s) => s, selectList: {} as never }, { paddingX: 0 });
		this.editor.setText(d.objective);
		this.editor.onSubmit = (text) => { this.editor.setText(text); this.move(1); };
		for (const f of FIELDS) if (f.id !== "objective" && f.id !== "start" && !f.options) {
			const input = new Input({ prompt: "" });
			input.setValue(d[f.id as keyof Draft]);
			input.onSubmit = () => this.move(1);
			this.inputs.set(f.id, input);
		}
		if (d.objective) this.at = FIELDS.findIndex((f) => validate(d).errors[f.id] || f.id === "start");
	}

	private finish(spec?: Spec) { clearInterval(this.timer); this.done(spec); }
	private sync() {
		this.d.objective = this.editor.getExpandedText();
		for (const [id, input] of this.inputs) this.d[id as keyof Draft] = input.getValue();
		if (Object.keys(this.errors).length) this.errors = validate(this.d).errors;
	}
	private move(delta: number) { this.sync(); this.at = (this.at + delta + FIELDS.length) % FIELDS.length; }

	handleInput(data: string): void {
		const f = FIELDS[this.at];
		if (matchesKey(data, Key.escape)) return this.finish();
		if (matchesKey(data, Key.tab)) return this.move(1);
		if (matchesKey(data, Key.shift("tab"))) return this.move(-1);
		if (f.id === "objective") { this.editor.handleInput(data); return this.sync(); }
		if (matchesKey(data, Key.up)) return this.move(-1);
		if (matchesKey(data, Key.down)) return this.move(1);
		if (f.options && (matchesKey(data, Key.left) || matchesKey(data, Key.right))) {
			const i = f.options.findIndex(([v]) => v === this.d[f.id as keyof Draft]);
			this.d[f.id as keyof Draft] = f.options[(i + 1) % f.options.length][0];
			return;
		}
		if (f.id === "start" && matchesKey(data, Key.enter)) {
			this.sync();
			const { errors, spec } = validate(this.d);
			if (spec) return this.finish(spec);
			this.errors = errors;
			this.at = FIELDS.findIndex((x) => errors[x.id]);
			return;
		}
		if (f.options && matchesKey(data, Key.enter)) return this.move(1);
		this.inputs.get(f.id)?.handleInput(data);
		this.sync();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const p = paletteFor(this.theme as unknown as ThemeLike);
		const c = (fg: string, s: string, bold = false) => paint(s, { fg, bold });
		const inner = Math.max(24, width - 4);
		const row = (s = "") => `${c(p.accent, "│")} ${truncateToWidth(s, inner, "…", true)} ${c(p.accent, "│")}`;
		const title = " ✻ Swarm ";
		const out = [c(p.accent, "╭─") + shimmer(title, this.tick, p.accent, p.text) + c(p.accent, `${"─".repeat(Math.max(0, inner - visibleWidth(title) + 1))}╮`)];
		out.push(row(c(p.muted, "Vários agentes constroem juntos, cada um com sua parte, num branch comum.")), row());
		for (const [i, f] of FIELDS.entries()) {
			const on = i === this.at;
			const err = this.errors[f.id];
			if (f.id === "start") { out.push(row(), row(on ? shimmer(`❯ ${f.label}`, this.tick, p.accent, p.text) : c(p.muted, `  ${f.label}`))); if (on) out.push(row(`  ${c(p.dim, f.help)}`)); continue; }
			const head = `${on ? c(p.accent, "❯") : " "} ${c(on ? p.text : err ? p.error : p.muted, f.label.padEnd(14), on)}${f.unit ? c(p.dim, `${f.unit} `) : ""}`;
			const room = inner - visibleWidth(head);
			const value = String(this.d[f.id as keyof Draft]);
			const lines = f.options
				? [f.options.map(([v, l]) => v === value ? c(on ? p.accent : p.text, on ? `‹${l}›` : ` ${l} `, on) : c(p.dim, ` ${l} `)).join(" ")]
				: on && f.id === "objective" ? this.editor.render(room).slice(1, -1)
				: on ? this.inputs.get(f.id)!.render(room)
				: [value ? c(p.text, value.split("\n")[0]) : c(p.dim, f.hint ?? "")];
			lines.forEach((v, j) => out.push(row(`${j ? " ".repeat(visibleWidth(head)) : head}${v}`)));
			if (err) out.push(row(`${" ".repeat(16)}${c(p.error, `⎿ ${err}`)}`));
			else if (on) for (const l of wrapTextWithAnsi(f.help, inner - 18)) out.push(row(`${" ".repeat(16)}${c(p.dim, l)}`));
		}
		const help = { objective: "enter próximo · shift+enter nova linha", direction: "←→ escolher", start: "enter iniciar" }[FIELDS[this.at].id as string] ?? "enter próximo";
		out.push(row(), c(p.accent, `╰${"─".repeat(inner + 2)}╯`), `  ${c(p.dim, `${help} · ↑↓ tab campo · esc cancelar`)}`);
		return out;
	}
}

// ---------------------------------------------------------------------------
// Executor

type Lane = { name: string; wt: string; session: string; tasks: number[]; turns: number; news: string[]; open?: boolean; dropout?: string; attempt?: number; saved?: string };
const sh = promisify(exec);
const execFileP = promisify(execFile);
// Argumentos separados, sem shell: caminhos com espaço, notas dos agentes e o que foi lido do disco são só texto.
const git = async (cwd: string, ...args: string[]) => (await execFileP("git", ["-c", "user.name=swarm", "-c", "user.email=swarm@agent", ...args], { cwd, maxBuffer: 16 << 20 })).stdout.trim();

// Resolva a lista inteira antes de dividir o trabalho, inclusive ao retomar um swarm.
function swarmModels(ctx: ExtensionCommandContext, names: string[]) {
	if (!ctx.model) throw new Error("Selecione um modelo para a sessão.");
	const choice = (m: ReturnType<typeof resolveModel>, effort = m.reasoning ? "medium" : "off") => ({ model: `${m.provider}/${m.id}`, effort });
	const session = choice(ctx.model);
	const available = names.length ? ctx.modelRegistry.getAvailable() : [];
	const agents = names.map(entry => {
		// O próprio ID pode terminar em :0 (Bedrock). Só separe esforços conhecidos.
		const colon = entry.lastIndexOf(":");
		const suffix = entry.slice(colon + 1);
		const effort = colon >= 0 && EFFORTS.includes(suffix) ? suffix : undefined;
		const name = effort ? entry.slice(0, colon) : entry;
		let model;
		try { model = resolveModel(available, name, ctx.model?.provider); }
		catch {
			if (colon >= 0 && !effort) throw new Error(`Esforço inválido em “${entry}”. Use ${EFFORTS.join(", ")}.`);
			throw new Error(`Modelo desconhecido ou ambíguo: “${name}”. Use provedor/modelo disponível em /model.`);
		}
		if (effort !== undefined && !model.reasoning) throw new Error(`O modelo “${name}” não aceita esforço de raciocínio. Remova :${effort}.`);
		return choice(model, effort);
	});
	return { session, agents: agents.length ? agents : [session] };
}

export async function runSwarm(pi: ExtensionAPI, ctx: ExtensionCommandContext, spec: Spec, id: string, signal: AbortSignal, models = swarmModels(ctx, spec.models)) {
	const dir = join(ctx.cwd, ".pi", "swarm", id);
	const root = process.env.AGENT_PI_ROOT;
	if (!root) throw new Error("Inicie com o Agent para os agentes usarem o mesmo runtime.");
	const checklist = !spec.command;
	const branch = `swarm/${id}`;
	const shared = join(tmpdir(), `swarm-${id}`);
	const stateFile = join(dir, "state.json");
	const old = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : undefined;
	const deadline = spec.timeLimitMin ? Date.now() + spec.timeLimitMin * 60_000 : Infinity;
	const lanes: Lane[] = [];
	const briefed = new Set<Lane>();
	const log = (entry: object) => appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
	let criteria: string[] = [], deps: number[][] = [], missing: number[] = [], score: number | null = null, merges = 0, quiet = 0, spent = 0, evaluated = "", finished = false;
	let checks: Check[] = [];
	const targetMet = () => score !== null && spec.target !== undefined && (spec.direction === "min" ? score <= spec.target : score >= spec.target);
	const stopped = () => signal.aborted || Date.now() >= deadline;
	const done = () => finished || stopped();
	// O branch comum é de todos: um merge ou uma avaliação de cada vez.
	let queue: Promise<unknown> = Promise.resolve();
	const serial = <T>(fn: () => Promise<T>) => { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next; };
	// Tudo que o swarm sabe fica no disco a cada passo; /swarm resume continua daqui.
	const save = () => { writeFileSync(`${stateFile}.tmp`, JSON.stringify({ criteria, deps, missing, score, merges, spent, evaluated, checks, lanes })); renameSync(`${stateFile}.tmp`, stateFile); };
	const status = () => { save(); show(); };
	const show = () => ctx.ui.setStatus("swarm", `✻ swarm ${id} · ${lanes.filter((l) => !l.dropout && (l.tasks.length || !checklist)).length} agentes · ${merges} integrações · US$ ${spent.toFixed(2)} · ${checklist ? `faltam ${missing.length} de ${criteria.length}` : `nota ${score ?? "—"}`}`);

	const agent = async (cwd: string, message: string, { model, effort: reasoning } = models.session, session?: { dir: string; turn: number }) => {
		const env: Record<string, string> = { AGENT_CHILD: "1", AGENT_NO_DELEGATE: "1" };
		pi.events.emit("agent:child-env", env);
		if (deadline < Infinity) env.AGENT_TIME_LIMIT_MIN = String(Math.max(1, (deadline - Date.now()) / 60_000));
		const start = performance.now();
		const args = childArgs(root, model, reasoning, pi.getActiveTools(), session ? ["--session-dir", session.dir, ...(session.turn > 1 ? ["--continue"] : [])] : undefined);
		const r = durable()
			? await runWorker({ dir: session?.dir ?? join(dir, `check-${Date.now()}`), env, signal, start, job: { turn: session?.turn ?? 1, model, reasoning, tools: delegated(pi.getActiveTools()), cwd, message, parent: process.pid } })
			: await runChild({ args, cwd, env, message, images: [], signal, start });
		spent += r.metrics.costUsd;
		return r;
	};

	const failedRun = (error: unknown) => ({ exit: "error", error: String(error), text: "", metrics: { costUsd: 0 } });
	const readyTasks = () => missing.filter((t) => (!checks.length || checks[t - 1].status === "ISSUES") && deps[t - 1].every((d) => !missing.includes(d)));
	// Avalia o branch comum (só se mudou): critérios que faltam, ou a nota do comando.
	const evaluate = () => serial(async () => {
		const head = await git(shared, "rev-parse", "HEAD");
		if (head === evaluated || stopped()) return;
		if (!checklist) {
			const out = await sh(spec.command, { cwd: shared, timeout: 20 * 60_000, maxBuffer: 64 << 20 }).then((r) => r.stdout + r.stderr, () => "");
			const last = out.match(/-?\d+(?:\.\d+)?(?:e-?\d+)?/gi)?.pop();
			score = last === undefined ? null : Number(last);
			finished ||= targetMet();
		} else {
			checks = await verifyChecklist(head, spec.objective, criteria, (message) => agent(shared, message).catch(failedRun));
			missing = checks.filter((c) => c.status !== "PASS").map((c) => c.task);
			// Waiting for a blocked prerequisite or an absent verdict cannot make progress.
			finished ||= !readyTasks().length;
		}
		evaluated = head;
		log({ evaluated: head, missing, checks, score, spent, ...(checklist ? models.session : {}) });
		status();
	});

	// Conflitos ainda abertos na cópia de um agente: os que o Git marca e os dados como resolvidos com as marcas dentro.
	const unresolved = async (wt: string) => {
		const open = (await git(wt, "diff", "--name-only", "--diff-filter=U", "-z")).split("\0");
		const settled = (await git(wt, "ls-files", "--resolve-undo", "-z")).split("\0").map((l) => l.slice(l.indexOf("\t") + 1));
		const marked = settled.filter((f) => { try { return /^<{7}(?: |\r?$)[^]*^>{7}(?: |\r?$)/m.test(readFileSync(join(wt, f), "utf8")); } catch { return false; } });
		return [...new Set([...open, ...marked])].filter(Boolean);
	};

	const team = (lane: Lane) => lanes.filter((l) => l !== lane).map((l) => `${l.name}: ${checklist ? `tasks ${l.tasks.join(", ") || "none"}` : "same objective"}`).join("\n");
	const intro = (lane: Lane) => [
		`You are ${lane.name}, one of ${lanes.length} agents of a swarm building this together. This directory is your own git worktree. The shared result is the branch ${branch}: after every turn the swarm commits your work and merges it there, and before your next turn it merges ${branch} back here, so you always build on everyone's work. Read AGENTS.md or CLAUDE.md here first if they exist.`,
		`Objective: ${spec.objective}`,
		checklist
			? `The work is split into tasks, each confirmed by an outside verifier:\n${criteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}\n\nYour tasks: ${lane.tasks.join(", ")}. The rest belongs to the others:\n${team(lane)}`
			: `Score: \`${spec.command}\` prints a number at the end; ${spec.direction === "min" ? "lower" : "higher"} is better${spec.target !== undefined ? `; target ${spec.target}` : ""}.`,
		"Work until your tasks are done and tested. End your turn when you finish a task or need something another agent is doing, so the swarm can integrate. Do not commit; the swarm does. Keep the build and the tests passing.",
		`End each turn with two lines:\nNOTE: <what you did, under 25 words>\nDONE: <numbers of your tasks now complete, or none>`,
	].join("\n\n");
	const update = (lane: Lane) => [
		lane.news.splice(0).join("\n") || "No news from the others.",
		checklist ? `Still missing on ${branch} at the last check: ${missing.join(", ") || "none"}. Your task now: ${lane.tasks.join(", ")}.` : `Score of ${branch}: ${score ?? "unknown"}.`,
		"Continue.",
	].join("\n\n");

	// Tarefa para um agente: a sua, se ainda falta; senão a pronta (dependências feitas) sem dono que mais
	// destrava as outras. Sem nenhuma, espera: dois agentes na mesma tarefa só duplicam e conflitam.
	const pick = (lane: Lane): number[] => {
		if (!checklist) return [];
		const ready = readyTasks();
		const own = lane.tasks.filter((t) => ready.includes(t));
		if (own.length) return own;
		const owned = new Set(lanes.filter((l) => l !== lane).flatMap((l) => l.tasks));
		const blocking = (t: number) => deps.filter((d) => d.includes(t)).length;
		const free = ready.filter((t) => !owned.has(t)).sort((a, b) => blocking(b) - blocking(a));
		return free.slice(0, 1);
	};

	// Um agente: trabalha, a gente commita, integra no branch comum e traz o branch comum de volta.
	const run = async (lane: Lane) => {
		while (!done()) {
			if (!lane.open) lane.tasks = pick(lane);
			if (checklist && !lane.tasks.length) {
				if (!readyTasks().length) break;
				await new Promise((r) => setTimeout(r, 1_000)); // tudo que falta depende de algo em andamento; pick() é só memória
				continue;
			}
			// Um turno aberto foi interrompido: o worker continua o mesmo, sem mandar a mensagem de novo.
			const restarting = lane.open;
			if (!restarting) { lane.turns++; lane.open = true; }
			const message = [
				...(Number.isFinite(deadline) && !briefed.has(lane)
					? [`Swarm deadline: ${new Date(deadline).toISOString()}. Finish your turn before then so your work can be merged.`] : []),
				lane.turns === 1 ? intro(lane) : update(lane),
				...checks.filter((c) => c.status === "ISSUES" && lane.tasks.includes(c.task))
					.map((c) => `Verifier on ${evaluated.slice(0, 10)}, task ${c.task}: ${c.evidence}`),
			].join("\n\n");
			if (!restarting) briefed.add(lane);
			save();
			const choice = models.agents[lanes.indexOf(lane) % models.agents.length];
			const r = await agent(lane.wt, message, choice, { dir: lane.session, turn: lane.turns }).catch(failedRun);
			lane.open = false;
			if (r.error || r.exit !== "done") {
				// Never publish a failed turn. Release its tasks and leave the worktree for inspection.
				lane.dropout = r.exit === "done" ? "error" : r.exit;
				log({ lane: lane.name, turn: lane.turns, tasks: lane.tasks, dropout: lane.dropout, wt: lane.wt, error: r.error, costUsd: r.metrics.costUsd });
				lane.tasks = [];
				status();
				return;
			}
			const note = (/NOTE:\s*(.+)/.exec(r.text)?.[1] ?? r.text.slice(-160)).trim();
			const claimed = (/DONE:\s*(.+)/.exec(r.text)?.[1] ?? "").match(/\d+/g)?.map(Number) ?? [];
			const conflicts = await unresolved(lane.wt);
			// Um hook do projeto pode recusar o commit. É assunto deste agente: os outros seguem.
			let refused = false;
			if (!conflicts.length && await git(lane.wt, "status", "--porcelain")) await git(lane.wt, "add", "-A")
				.then(() => git(lane.wt, "commit", "-qm", `${lane.name}: ${note}`.slice(0, 200)))
				.catch(() => { refused = true; });
			const held = conflicts.length ? "unresolved" : refused && "refused";
			const head = await git(lane.wt, "rev-parse", "HEAD");
			const merged = held || await serial(async () => {
				if ((await git(shared, "merge-base", "--is-ancestor", head, "HEAD").then(() => true, () => false))) return "nothing new";
				return git(shared, "merge", "--no-edit", head).then(() => { merges++; return "merged"; }, async () => { await git(shared, "merge", "--abort").catch(() => {}); return "conflict"; });
			});
			// Fim por falta de progresso: o time inteiro, duas voltas sem integrar nada.
			quiet = merged === "merged" ? 0 : quiet + 1;
			if (quiet >= 2 * lanes.length) finished = true;
			log({ lane: lane.name, turn: lane.turns, ...choice, tasks: lane.tasks, commit: head, merged, note, claimed, costUsd: r.metrics.costUsd, error: r.error });
			if (merged === "merged") for (const other of lanes) if (other !== lane) other.news.push(`${lane.name}: ${note}`);
			// Traz o branch comum; se conflitar, o próprio agente resolve no próximo turno. O que não foi commitado fica como está.
			const back = held ? "" : await git(lane.wt, "merge", "--no-edit", branch).then(() => "", async () => { await git(lane.wt, "merge", "--abort").catch(() => {}); return "conflict"; });
			if (merged === "conflict" || back) lane.news.unshift(`Your work conflicts with ${branch}. Start by running \`git merge ${branch}\` here and resolving the conflicts, keeping both sides' intent. Run \`git add\` on each file you resolve.`);
			if (conflicts.length) lane.news.unshift(`Not integrated: your merge still has conflicts in ${conflicts.join(", ")}. It is as you left it. Resolve each file keeping both sides' intent, leave no <<<<<<< or >>>>>>> lines, and run \`git add\` on it. The swarm commits.`);
			if (refused) lane.news.unshift(`Not integrated: Git refused the commit of your work. Your changes are as you left them. Run \`git commit\` here to see why, fix the cause and commit. Never bypass the project's hooks.`);
			// Quem diz que terminou dispara a verificação; o que falta é redistribuído pelo pick.
			if (claimed.length || (merged === "merged" && !checklist)) await evaluate();
			status();
		}
	};

	const started = Date.now();
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "spec.json"), `${JSON.stringify(spec, null, 2)}\n`);
	if (old) {
		({ criteria, deps, missing, score, merges, spent, evaluated, checks = [] } = old);
		// Older runs have no evidence. Retry unresolved checks on explicit resume, even at the same SHA.
		if (checklist && (!checks.length || checks.some((c) => c.status === "GAP" || c.status === "BLOCKED"))) evaluated = "";
	} else if (checklist) {
		ctx.ui.setStatus("swarm", `✻ swarm ${id} · dividindo o trabalho`);
		// `--tasks <arquivo>` reaproveita uma lista (por exemplo, de outro swarm) e pula a divisão.
		const { text } = spec.tasksFile ? { text: readFileSync(resolve(ctx.cwd, spec.tasksFile), "utf8") } : await agent(ctx.cwd, `Do not modify any file. Read this repository and split the objective below into 5 to 15 tasks that together complete it, each one verifiable by reading the code and running commands here. Order them so a task comes after the ones it needs, and end a task that needs others with (depends on N, M). Write them in the objective's language, one per line, numbered, with no other text.\n\nObjective: ${spec.objective}`);
		if (!spec.tasksFile) log({ planning: true, ...models.session });
		ctx.ui.setStatus("swarm", `✻ swarm ${id} · confira as tarefas`);
		const edited = spec.tasksFile ? text : await ctx.ui.editor("Tarefas do swarm: edite, apague ou acrescente, uma por linha. Confirme para começar.", text.trim());
		criteria = (edited ?? "").split("\n").map((l) => l.replace(/^\s*\d+[.)]\s*/, "").trim()).filter(Boolean);
		if (!criteria.length) return ctx.ui.notify("Swarm cancelado: sem tarefas.", "info");
		writeFileSync(join(dir, "tasks.md"), criteria.map((c, i) => `${i + 1}. ${c}`).join("\n") + "\n");
		missing = criteria.map((_, i) => i + 1);
		deps = criteria.map((c) => /\(depends on:?\s*([\d,\s]+)\)/i.exec(c)?.[1].match(/\d+/g)?.map(Number) ?? []);
	}
	// O node_modules copiado nunca entra num commit, ignorado ou não pelo .gitignore.
	const exclude = join(await git(ctx.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "exclude");
	if (!existsSync(exclude) || !readFileSync(exclude, "utf8").split("\n").includes("/node_modules")) { mkdirSync(join(exclude, ".."), { recursive: true }); appendFileSync(exclude, "\n/node_modules\n"); }
	await git(ctx.cwd, "worktree", "prune");
	if (!existsSync(shared)) await git(ctx.cwd, "worktree", "add", "-q", ...(old ? [shared, branch] : ["-b", branch, shared, "HEAD"]));
	// Uma pasta que já estava lá só serve se for a cópia deste repositório nesse caminho.
	const common = await git(ctx.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
	const ours = async (path: string, ref = "HEAD") => {
		const at = await git(path, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--symbolic-full-name", "HEAD").catch(() => "");
		if (at !== [realpathSync(path), common, ref].join("\n")) throw new Error(`${path} não é a cópia deste swarm. Nada foi alterado nela.`);
	};
	await ours(shared, `refs/heads/${branch}`);
	const count = checklist ? Math.min(spec.kMax, criteria.length) : spec.kMax;
	for (let i = 0; i < count; i++) {
		const name = `A${i + 1}`;
		// A replacement must never inherit and commit a dropped worker's partial edits.
		const previous: Lane | undefined = old?.lanes[i];
		if (previous?.attempt !== undefined && (!Number.isSafeInteger(previous.attempt) || previous.attempt < 0)) throw new Error(`Invalid attempt for ${name}.`);
		const attempt = (previous?.attempt ?? 0) + (previous?.dropout ? 1 : 0);
		const slot = attempt ? `${name}-${attempt}` : name;
		const wt = join(tmpdir(), `swarm-${id}-${slot}`);
		const before = previous?.dropout ? undefined : previous;
		if (before?.saved !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(before.saved)) throw new Error(`Estado inválido em ${stateFile}: commit de ${name}.`);
		if (!existsSync(wt)) await git(ctx.cwd, "worktree", "add", "-q", "--detach", wt, before?.saved ?? branch);
		await ours(wt);
		// Cópia própria das dependências (clone copy-on-write: instantânea no APFS/btrfs). Um link deixava um
		// `npm ci` de um agente apagar o node_modules do projeto.
		for (const w of [wt, shared]) if (existsSync(join(ctx.cwd, "node_modules")) && !existsSync(join(w, "node_modules"))) await execFileP("cp", [...(process.platform === "darwin" ? ["-cR"] : ["-R", "--reflink=auto"]), "node_modules", `${w}/`], { cwd: ctx.cwd });
		// Nome e caminhos são desta execução, nunca os que estão no estado salvo.
		const lane: Lane = { tasks: [], turns: 0, news: [], ...before, name, wt, attempt, session: join(dir, slot) };
		lanes.push(lane);
	}
	if (old?.evaluated && checklist) await evaluate();
	// Restore every owner before assigning free tasks. On resume, a later lane may still own one.
	for (const lane of lanes) if (!lane.open) lane.tasks = pick(lane);
	status();
	await Promise.all(lanes.map(run));
	if (!signal.aborted) await evaluate();
	// O que ficou fora do branch comum não se perde: commits ganham um branch, mudanças sem commit ficam na cópia do agente.
	const outside: string[] = [];
	for (const lane of lanes) {
		if (lane.dropout) continue;
		const head = await git(lane.wt, "rev-parse", "HEAD");
		const merged = await git(shared, "merge-base", "--is-ancestor", head, "HEAD").then(() => true, () => false);
		const pending = !!(await git(lane.wt, "status", "--porcelain"));
		const own = `${branch}-${lane.name}-${head.slice(0, 10)}`;
		lane.saved = merged ? undefined : head;
		// O branch pode já existir de uma parada anterior; o nome leva o commit.
		const kept = merged || await git(ctx.cwd, "branch", own, head).catch(() => {}).then(() => git(ctx.cwd, "rev-parse", "--verify", `refs/heads/${own}`)).then((at) => at === head, () => false);
		if (kept && !pending) await git(ctx.cwd, "worktree", "remove", lane.wt).catch(() => {});
		if (!merged || pending) outside.push(`- ${lane.name}: ${[!merged && (kept ? `em conflito com o branch comum, no branch ${own}` : `commit ${head}, na cópia ${lane.wt}`), pending && `mudanças sem commit na cópia ${lane.wt}`].filter(Boolean).join("; ")}`);
	}
	const head = await git(shared, "rev-parse", "HEAD");
	save();
	// Sem --force: o Git recusa apagar uma cópia com mudanças, também a comum.
	await git(ctx.cwd, "worktree", "remove", shared).catch(() => { if (existsSync(shared)) outside.push(`- cópia comum: mudanças sem commit em ${shared}`); });
	ctx.ui.setStatus("swarm", undefined);
	const current = evaluated === head;
	const complete = current && !outside.length && (checklist ? !missing.length : targetMet());
	const outcome = complete ? "Complete" : !checklist && current && score !== null && spec.target === undefined ? "Scored" : "Incomplete";
	const report = [
		`Swarm ${id} · **${outcome}** · ${lanes.length} agent${lanes.length === 1 ? "" : "s"} · ${merges} merge${merges === 1 ? "" : "s"} · $${spent.toFixed(2)} · ${Math.round((Date.now() - started) / 60_000)} min`,
		`${branch} @ ${head.slice(0, 10)} · \`git merge ${branch}\``,
	];
	if (!current) report.push("**GAP** · Final commit not checked.");
	else if (checklist) {
		for (const c of checks) report.push(`**${c.status}** · ${c.task}. ${criteria[c.task - 1]} — ${c.evidence}`);
	} else {
		const target = spec.target === undefined ? "" : ` · target ${spec.direction === "min" ? "≤" : "≥"} ${spec.target}`;
		report.push(score === null ? "**GAP** · No score returned." : `Score: ${score}${target}`);
	}
	for (const lane of lanes) if (lane.dropout) report.push(`Dropped: ${lane.name} (${lane.dropout}) · worktree kept at ${lane.wt}`);
	if (outside.length) report.push("Work outside the shared branch:", ...outside);
	report.push(`Log: .pi/swarm/${id}/log.jsonl`);
	if (!complete) report.push(`Resume: \`/swarm resume ${id}\``);
	pi.sendMessage({ customType: "swarm", display: true, content: [{ type: "text", text: report.join("\n") }] });
}

export default function swarm(pi: ExtensionAPI) {
	let running: AbortController | undefined;
	pi.on("session_shutdown", () => running?.abort());
	pi.registerCommand("swarm", {
		description: "Run a swarm: several agents on one objective, scored by a command or a checklist (/swarm stop, /swarm resume [id])",
		handler: async (args, ctx) => {
			if (args.trim() === "stop") return running ? (running.abort(), ctx.ui.notify("Parando o swarm.", "info")) : ctx.ui.notify("Nenhum swarm rodando.", "info");
			if (running) return ctx.ui.notify("Já há um swarm rodando. /swarm stop para parar.", "warning");
			const [verb, wanted] = args.trim().split(/\s+/);
			const base = join(ctx.cwd, ".pi", "swarm");
			const last = verb === "resume" ? wanted ?? (existsSync(base) ? readdirSync(base).filter((d) => existsSync(join(base, d, "state.json"))).sort().pop() : undefined) : undefined;
			if (verb === "resume" && !(last && existsSync(join(base, last, "state.json")))) return ctx.ui.notify("Nenhum swarm para continuar aqui.", "warning");
			const draft = parseArgs(args);
			const spec = last ? JSON.parse(readFileSync(join(base, last, "spec.json"), "utf8")) as Spec : ctx.mode === "tui" ? await ctx.ui.custom<Spec | undefined>((tui, theme, _kb, done) => new SwarmForm(tui, theme, draft, done)) : validate(draft).spec;
			if (!spec) return ctx.mode === "tui" ? undefined : ctx.ui.notify(`Uso: /swarm <objetivo> [--score "<cmd>"] [--k-max 4] [--time <min>] [--target <n>] [--max] [--models modelo[:esforço],...]`, "warning");
			let models;
			try { models = swarmModels(ctx, spec.models); }
			catch (e) { return ctx.ui.notify((e as Error).message, "error"); }
			const id = last ?? new Date().toISOString().replace(/\D/g, "").slice(0, 14);
			const controller = (running = new AbortController());
			pi.events.emit("agent:background-work", true);
			runSwarm(pi, ctx, spec, id, controller.signal, models)
				.catch((e) => ctx.ui.notify(`Swarm ${id} falhou: ${e.message}`, "error"))
				.finally(() => { running = undefined; pi.events.emit("agent:background-work", false); ctx.ui.setStatus("swarm", undefined); });
		},
	});
}
