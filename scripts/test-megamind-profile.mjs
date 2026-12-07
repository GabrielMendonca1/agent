#!/usr/bin/env node
/**
 * Perfil Megamind da extensão que o Agent leva: sem `ARCA_MEGAMIND_CONFIG`, quem manda é o
 * enrollment que a máquina tem. Numa máquina só Omni (sócio da Omni), uma sessão de terminal
 * apontava para a ARCA e mostrava ARCA — o bug que isto trava. HOME é injetado: nenhuma config
 * real é lida.
 *
 * O segundo ponto cego: o perfil Omni falando os nomes da ARCA com o Mainframe.
 * O grupo do Omni é `#omni` e as capabilities dele são `capabilities.omni`, com o
 * anúncio antigo (`capabilities.arca`) ainda valendo enquanto o servidor não sobe.
 */
import { findTestPiRoot } from './lib/test-pi-root.mjs';
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piRoot = findTestPiRoot();
const { createJiti } = createRequire(join(piRoot, "package.json"))("jiti");
const jiti = createJiti(import.meta.url, { fsCache: false });
const load = (name) => jiti.import(join(repo, "extensions", "megamind", `${name}.ts`));
const { megamindApp, megamindName, megamindOffMessage, megamindProfile, setCwdCompany } = await load("profile");
const { chatGroup, eventsUrl, groupAddress, serverProfile } = await load("contract");
const { resetCore, resolveCore } = await load("core");

const root = mkdtempSync(join(tmpdir(), "agent-megamind-profile-"));
process.env.HOME = process.env.USERPROFILE = root;
delete process.env.MEGAMIND_CONFIG;
const arcaPath = dir => join(dir, ".config", "arca-projects", "config.json");
let checks = 0;
function test(name, fn) { fn(); checks++; console.log(`ok ${name}`); }
async function atest(name, fn) { await fn(); checks++; console.log(`ok ${name}`); }

/** HOME de teste com os enrollments pedidos já no lugar. */
function home(name, companies) {
	const dir = join(root, name);
	for (const company of companies) {
		mkdirSync(join(dir, ".config", company), { recursive: true });
		writeFileSync(join(dir, ".config", company, "config.json"), JSON.stringify({ endpoint: "https://example.invalid/mcp", token_file: join(dir, "token") }));
	}
	mkdirSync(dir, { recursive: true });
	return dir;
}

try {
	const omniOnly = home("omni-only", ["omni-megamind"]);
	const both = home("both", ["arca-projects", "omni-megamind"]);
	const empty = home("empty", []);

	test("máquina só Omni: sem variável a sessão é da Omni", () => {
		assert.deepEqual(megamindProfile({}, omniOnly), {
			id: "omni",
			label: "Omni",
			configPath: join(omniOnly, ".config", "omni-megamind", "config.json"),
		});
	});

	test("as duas presentes: a ARCA continua na frente", () => {
		assert.deepEqual(megamindProfile({}, both), { id: "arca", label: "ARCA", configPath: arcaPath(both) });
	});

	test("sem enrollment nenhum: sessão pessoal sem config", () => {
		assert.deepEqual(megamindProfile({}, empty), { id: "personal", label: "Personal" });
	});

	test("OMNI_MEGAMIND_CONFIG move a config da Omni, como no app", () => {
		const moved = join(root, "elsewhere", "config.json");
		mkdirSync(dirname(moved), { recursive: true });
		writeFileSync(moved, "{}");
		assert.deepEqual(megamindProfile({ OMNI_MEGAMIND_CONFIG: moved }, empty), { id: "omni", label: "Omni", configPath: moved });
		// Caminho declarado que não existe não vale enrollment.
		assert.equal(megamindProfile({ OMNI_MEGAMIND_CONFIG: join(root, "nada", "config.json") }, omniOnly).id, "personal");
	});

	test("ARCA_MEGAMIND_CONFIG explícito e o sentinela não mudam", () => {
		const omni = join(omniOnly, ".config", "omni-megamind", "config.json");
		assert.deepEqual(megamindProfile({ ARCA_MEGAMIND_CONFIG: omni }, empty), { id: "omni", label: "Omni", configPath: omni });
		assert.deepEqual(megamindProfile({ ARCA_MEGAMIND_CONFIG: arcaPath(empty) }, empty), { id: "arca", label: "ARCA", configPath: arcaPath(empty) });
		assert.equal(megamindProfile({ ARCA_MEGAMIND_CONFIG: "~/.config/omni-megamind/config.json" }, empty).id, "omni");
		const outro = join(root, "etc", "acme-megamind", "config.json");
		assert.deepEqual(megamindProfile({ ARCA_MEGAMIND_CONFIG: outro }, empty), { id: "custom", label: "acme-megamind", configPath: outro });
		for (const value of ["none", "NONE", "  none  "]) {
			assert.deepEqual(megamindProfile({ ARCA_MEGAMIND_CONFIG: value }, both), { id: "none" });
		}
	});

	test("o grupo do chat tem o nome do perfil", () => {
		assert.equal(chatGroup("omni"), "omni");
		assert.equal(chatGroup("arca"), "arca");
		assert.equal(chatGroup("custom"), "arca");
		// Servidor que não anuncia o canal novo: o Omni continua no canal antigo.
		assert.equal(chatGroup("omni", false), "arca");
	});

	test("perfil Omni lê capabilities.omni, com capabilities.arca de reserva", () => {
		assert.deepEqual(serverProfile({ omni: { core: 6 }, tools: {} }, "omni"), { server: { core: 6 }, group: "omni", alias: "omni" });
		assert.deepEqual(serverProfile({ arca: { core: 6 } }, "omni"), { server: { core: 6 }, group: "arca", alias: "omni" });
		assert.deepEqual(serverProfile({}, "omni"), { group: "arca", alias: "omni" });
	});

	test("perfil ARCA só olha capabilities.arca", () => {
		assert.deepEqual(serverProfile({ arca: { core: 6 } }, "arca"), { server: { core: 6 }, group: "arca", alias: "arca" });
		assert.deepEqual(serverProfile({ omni: { core: 6 } }, "arca"), { group: "arca", alias: "arca" });
	});

	test("o grupo do perfil vira o canal que este servidor entende", () => {
		assert.equal(groupAddress("#omni", "arca", "omni"), "#arca");
		assert.equal(groupAddress("#Omni", "omni", "omni"), "#omni");
		assert.equal(groupAddress("#arca", "arca", "arca"), "#arca");
		// Perfil ARCA não reescreve nada: o endereço segue para o servidor como veio.
		assert.equal(groupAddress("#omni", "arca", "arca"), "#omni");
		assert.equal(groupAddress("@biel", "omni", "omni"), "@biel");
		assert.equal(groupAddress("4e1a2f90-0000-4000-8000-000000000000", "omni", "omni"), "4e1a2f90-0000-4000-8000-000000000000");
	});

	test("a rota SSE vem do endpoint do enrollment, não de um caminho fixo", () => {
		assert.equal(eventsUrl("https://mainframe.example.com/api/omni/mcp"), "https://mainframe.example.com/api/omni/events");
		assert.equal(eventsUrl("https://hub.example.invalid/api/arca/mcp"), "https://hub.example.invalid/api/arca/events");
		assert.equal(eventsUrl("https://hub.example.invalid/api/omni/mcp/"), "https://hub.example.invalid/api/omni/events");
		assert.equal(eventsUrl("https://hub.example.invalid/gateway"), "https://hub.example.invalid/api/arca/events");
	});

	test("perfil Omni: nenhum texto da ARCA", () => {
		const omni = megamindProfile({}, omniOnly);
		assert.equal(megamindName(omni), "Omni Megamind");
		assert.equal(megamindApp(omni), "Omni");
		const previous = process.env.ARCA_MEGAMIND_CONFIG;
		process.env.ARCA_MEGAMIND_CONFIG = omni.configPath;
		try {
			for (const text of [megamindName(), megamindApp()]) assert.doesNotMatch(text, /ARCA/u);
		} finally {
			if (previous === undefined) delete process.env.ARCA_MEGAMIND_CONFIG;
			else process.env.ARCA_MEGAMIND_CONFIG = previous;
		}
	});

	test("perfil ARCA intacto: os textos dele continuam os mesmos", () => {
		const arca = megamindProfile({}, both);
		assert.equal(megamindName(arca), "ARCA Megamind");
		assert.equal(megamindApp(arca), "ARCA Desktop");
		const previous = process.env.ARCA_MEGAMIND_CONFIG;
		process.env.ARCA_MEGAMIND_CONFIG = arca.configPath;
		try {
			assert.equal(megamindName(), "ARCA Megamind");
		} finally {
			if (previous === undefined) delete process.env.ARCA_MEGAMIND_CONFIG;
			else process.env.ARCA_MEGAMIND_CONFIG = previous;
		}
	});

	test("as capabilities e o grupo de uma empresa nova usam o slug", () => {
		assert.deepEqual(serverProfile({ lumen: { core: 6 } }, "lumen"), { server: { core: 6 }, group: "lumen", alias: "lumen" });
		assert.deepEqual(serverProfile({ arca: { core: 6 } }, "lumen"), { server: { core: 6 }, group: "arca", alias: "lumen" });
		assert.equal(groupAddress("#lumen", "arca", "lumen"), "#arca");
	});

	await atest("probe que falhou não fica em cache: a próxima chamada sonda de novo", async () => {
		let requests = 0;
		const server = createServer((request, response) => {
			requests++;
			request.resume();
			if (requests === 1) {
				response.writeHead(503).end();
				return;
			}
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { capabilities: { omni: { core: 6 } } } }));
		});
		await new Promise((done) => server.listen(0, "127.0.0.1", done));
		const port = server.address().port;
		const dir = join(root, "probe", ".config", "omni-megamind");
		mkdirSync(dir, { recursive: true });
		const tokenFile = join(dir, "token");
		writeFileSync(tokenFile, "device-token");
		chmodSync(tokenFile, 0o600);
		const config = join(dir, "config.json");
		writeFileSync(config, JSON.stringify({ endpoint: `http://127.0.0.1:${port}/api/omni/mcp`, token_file: tokenFile }));
		const env = { ARCA_MEGAMIND_CONFIG: process.env.ARCA_MEGAMIND_CONFIG, ARCA_ALLOW_INSECURE_LOCALHOST: process.env.ARCA_ALLOW_INSECURE_LOCALHOST };
		process.env.ARCA_MEGAMIND_CONFIG = config;
		process.env.ARCA_ALLOW_INSECURE_LOCALHOST = "1";
		try {
			resetCore();
			const failed = await resolveCore();
			assert.equal(failed.core, 5);
			assert.equal(failed.group, "arca");
			const retried = await resolveCore();
			assert.equal(retried.core, 6);
			assert.equal(retried.group, "omni");
			assert.equal(requests, 2);
			assert.equal(await resolveCore(), retried);
			assert.equal(requests, 2);
		} finally {
			resetCore();
			for (const [name, value] of Object.entries(env)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			await new Promise((done) => server.close(done));
		}
	});

	{
		// mm active (active.json + accounts/<acc>/companies/*.json) next to the old desktop configs
		// the daily App still passes as MEGAMIND_CONFIG.
		const mm = home("mm-active", ["arca-projects", "omni-megamind"]);
		const account = "acc_kxi54melezu2dv5zeikk";
		const companiesDir = join(mm, ".config", "megamind", "accounts", account, "companies");
		mkdirSync(companiesDir, { recursive: true });
		writeFileSync(join(mm, ".config", "megamind", "active.json"), JSON.stringify({ account }));
		const enroll = (slug, name) => writeFileSync(join(companiesDir, `${slug}.json`), JSON.stringify({ slug, name, account,
			mcp_url: `https://${slug}.example/api/${slug}/mcp`, events_url: `https://${slug}.example/api/${slug}/events`, token_file: join(companiesDir, `${slug}.token`) }));
		enroll("omni", "Omni");
		enroll("lumen", "Lumen");
		const omniLegacy = join(mm, ".config", "omni-megamind", "config.json");
		const arcaLegacy = join(mm, ".config", "arca-projects", "config.json");
		test("App pane with the legacy Omni config + mm active: the mm omni enrollment, never the legacy token", () => {
			for (const env of [{ MEGAMIND_CONFIG: omniLegacy }, { ARCA_MEGAMIND_CONFIG: omniLegacy }, { MEGAMIND_CONFIG: "~/.config/omni-megamind/config.json" }]) {
				const profile = megamindProfile(env, mm);
				assert.equal(profile.id, "omni");
				assert.equal(profile.label, "Omni");
				assert.equal(profile.configPath, join(companiesDir, "omni.json"));
				assert.equal(profile.enrollment.tokenFile, join(companiesDir, "omni.token"));
			}
		});
		test("App pane for a company mm does not enroll: off with the reason and the next step", () => {
			const profile = megamindProfile({ MEGAMIND_CONFIG: arcaLegacy }, mm);
			assert.equal(profile.id, "none");
			assert.equal(profile.configPath, undefined);
			assert.match(megamindOffMessage(profile), /^Megamind is off for this session: this pane was opened for ARCA \(.*arca-projects.*\), but your Megamind account has no arca enrollment\. Next: join ARCA in the Megamind app/);
		});
		test("with mm active, slug, Personal, none and an unknown path keep their meaning", () => {
			assert.equal(megamindProfile({ MEGAMIND_CONFIG: "lumen" }, mm).id, "lumen");
			// Without a name or a cwd map: Personal (every company by `company`), never the first alphabetical one.
			assert.deepEqual(megamindProfile({}, mm), { id: "personal", label: "Personal" });
			assert.deepEqual(megamindProfile({ MEGAMIND_CONFIG: "personal" }, mm), { id: "personal", label: "Personal" });
			assert.deepEqual(megamindProfile({ MEGAMIND_CONFIG: "none" }, mm), { id: "none" });
			assert.equal(megamindOffMessage(megamindProfile({ MEGAMIND_CONFIG: "none" }, mm)), "Megamind is off for this session");
			const unknown = megamindProfile({ MEGAMIND_CONFIG: join(mm, "elsewhere", "config.json") }, mm);
			assert.equal(unknown.id, "none");
			assert.match(megamindOffMessage(unknown), /is none of your Megamind companies \(lumen, omni\)\. Next: /);
		});

		test("App pane without MEGAMIND_CONFIG: MEGAMIND_COMPANY/ACCOUNT, then mm's cwd map, then Personal", () => {
			assert.equal(megamindProfile({ MEGAMIND_COMPANY: "omni" }, mm).id, "omni");
			assert.equal(megamindProfile({ MEGAMIND_COMPANY: "omni", MEGAMIND_ACCOUNT: account }, mm).enrollment.account, account);
			const foreign = megamindProfile({ MEGAMIND_COMPANY: "omni", MEGAMIND_ACCOUNT: "acc_aaaaaaaaaaaaaaaaaaaa" }, mm);
			assert.equal(foreign.id, "none");
			assert.match(megamindOffMessage(foreign), /another Megamind account \(acc_a+\).*Next: reopen it from the Megamind app/);
			const missing = megamindProfile({ MEGAMIND_COMPANY: "arca" }, mm);
			assert.equal(missing.id, "none");
			assert.match(megamindOffMessage(missing), /MEGAMIND_COMPANY "arca" is none of your Megamind companies \(lumen, omni\)/);
			// A folder pinned to Personal (or off) names it the same way.
			assert.deepEqual(megamindProfile({ MEGAMIND_COMPANY: "personal" }, mm), { id: "personal", label: "Personal" });
			assert.deepEqual(megamindProfile({ MEGAMIND_COMPANY: "none" }, mm), { id: "none" });
			// An account-bound pane never falls back to a legacy credential when no account is active.
			const legacyOnly = home("legacy-only", ["arca-projects"]);
			assert.equal(megamindProfile({ MEGAMIND_COMPANY: "arca" }, legacyOnly).id, "arca");
			assert.equal(megamindProfile({ MEGAMIND_COMPANY: "arca", MEGAMIND_ACCOUNT: account }, legacyOnly).id, "none");
			// The legacy variable still wins while an old App sets it.
			assert.equal(megamindProfile({ MEGAMIND_COMPANY: "omni", MEGAMIND_CONFIG: "lumen" }, mm).id, "lumen");
			setCwdCompany("omni");
			try {
				assert.equal(megamindProfile({}, mm).id, "omni");
				assert.equal(megamindProfile({ MEGAMIND_COMPANY: "lumen" }, mm).id, "lumen");
				setCwdCompany("arca"); // mapped by mm but not enrolled here
				assert.deepEqual(megamindProfile({}, mm), { id: "personal", label: "Personal" });
			} finally { setCwdCompany(undefined); }
		});
		test("MEGAMIND_HOME replaces ~/.config/megamind for the enrollment", () => {
			const custom = join(root, "custom-megamind-home");
			const dir = join(custom, "accounts", account, "companies");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(custom, "active.json"), JSON.stringify({ account }));
			writeFileSync(join(dir, "zeta.json"), JSON.stringify({ slug: "zeta", name: "Zeta", account,
				mcp_url: "https://zeta.example/api/zeta/mcp", events_url: "https://zeta.example/api/zeta/events", token_file: join(dir, "zeta.token") }));
			assert.equal(megamindProfile({ MEGAMIND_HOME: custom, MEGAMIND_COMPANY: "zeta" }, mm).enrollment.tokenFile, join(dir, "zeta.token"));
			assert.equal(megamindProfile({ MEGAMIND_HOME: custom, MEGAMIND_COMPANY: "omni" }, mm).id, "none");
			assert.equal(megamindProfile({ MEGAMIND_COMPANY: "omni" }, mm).id, "omni");
		});

		// P4: the company list is cached (it runs on every RPC) but stays a security boundary.
		const { enrolledCompanies, resetCompaniesCache } = await load("profile");
		const listed = (env = {}) => enrolledCompanies(env, mm).map(company => company.id);
		// Past the burst window (50 ms), in which only active.json is checked again.
		const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
		const settled = (env = {}) => { wait(); return listed(env); };
		const fresh = (env = {}) => { resetCompaniesCache(); return enrolledCompanies(env, mm); };
		const activePath = join(mm, ".config", "megamind", "active.json");
		test("P4 the cached company list equals a fresh read", () => {
			const cached = enrolledCompanies({}, mm);
			assert.deepEqual(enrolledCompanies({}, mm), cached);
			assert.deepEqual(fresh(), cached);
			assert.deepEqual(cached.map(company => company.id), ["lumen", "omni"]);
		});
		test("P4 the cache notices a company file added, rewritten or removed within the burst window", () => {
			settled();
			enroll("nova", "Nova");
			assert.deepEqual(settled(), ["lumen", "nova", "omni"]);
			enroll("nova", "Nova Renamed");
			assert.equal((wait(), enrolledCompanies({}, mm)).find(company => company.id === "nova").label, "Nova Renamed");
			// Rewritten to a token outside the active account: fail closed at once.
			writeFileSync(join(companiesDir, "nova.json"), JSON.stringify({ slug: "nova", name: "Nova", account,
				mcp_url: "https://nova.example/api/nova/mcp", events_url: "https://nova.example/api/nova/events",
				token_file: join(mm, ".config", "megamind", "accounts", "acc_bbbbbbbbbbbbbbbbbbbb", "nova.token") }));
			assert.deepEqual(settled(), ["lumen", "omni"]);
			rmSync(join(companiesDir, "nova.json"));
			assert.deepEqual(settled(), ["lumen", "omni"]);
			enroll("nova", "Nova");
			assert.deepEqual(settled(), ["lumen", "nova", "omni"]);
			rmSync(join(companiesDir, "nova.json"));
			assert.deepEqual(settled(), ["lumen", "omni"]);
		});
		test("P4 a cached enrollment whose token path now resolves into another account is dropped within the burst window", () => {
			const accounts = join(mm, ".config", "megamind", "accounts");
			const mine = join(accounts, account, "real-keys"), foreign = join(accounts, "acc_dddddddddddddddddddd", "real-keys");
			for (const dir of [mine, foreign]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "nova.token"), "t"); }
			// The link sits in a folder the cache key does not lstat (only the config chain is keyed).
			mkdirSync(join(accounts, account, "vault"), { recursive: true });
			const link = join(accounts, account, "vault", "keys");
			symlinkSync(mine, link);
			writeFileSync(join(companiesDir, "nova.json"), JSON.stringify({ slug: "nova", name: "Nova", account,
				mcp_url: "https://nova.example/api/nova/mcp", events_url: "https://nova.example/api/nova/events", token_file: join(link, "nova.token") }));
			try {
				assert.deepEqual(settled(), ["lumen", "nova", "omni"]);
				assert.deepEqual(settled(), ["lumen", "nova", "omni"], "a cache hit");
				// Only the directory link moves: the config, the companies dir and active.json are unchanged.
				unlinkSync(link);
				symlinkSync(foreign, link);
				assert.deepEqual(settled(), ["lumen", "omni"], "the hit is revalidated before any credential is handed out");
			} finally {
				rmSync(join(companiesDir, "nova.json"), { force: true });
				rmSync(join(accounts, account, "vault"), { recursive: true, force: true });
				rmSync(mine, { recursive: true, force: true });
				rmSync(join(accounts, "acc_dddddddddddddddddddd"), { recursive: true, force: true });
			}
			assert.deepEqual(settled(), ["lumen", "omni"]);
		});
		test("P4 the cache notices sign-out, Personal, an account switch and a missing or odd active.json at once", () => {
			const other = "acc_cccccccccccccccccccc";
			const otherDir = join(mm, ".config", "megamind", "accounts", other, "companies");
			mkdirSync(otherDir, { recursive: true });
			writeFileSync(join(otherDir, "vega.json"), JSON.stringify({ slug: "vega", name: "Vega", account: other,
				mcp_url: "https://vega.example/api/vega/mcp", events_url: "https://vega.example/api/vega/events", token_file: join(otherDir, "vega.token") }));
			try {
				assert.deepEqual(listed(), ["lumen", "omni"]);
				writeFileSync(activePath, JSON.stringify({ account, signed_out: true }));
				assert.deepEqual(listed(), []);
				writeFileSync(activePath, JSON.stringify({ account, personal: true }));
				assert.deepEqual(listed(), []);
				writeFileSync(activePath, JSON.stringify({ account: other }));
				assert.deepEqual(listed(), ["vega"], "the other account's companies, never the previous one's");
				assert.equal(megamindProfile({ MEGAMIND_COMPANY: "omni" }, mm).id, "none");
				writeFileSync(activePath, JSON.stringify({ account }));
				assert.deepEqual(listed(), ["lumen", "omni"]);
				writeFileSync(activePath, "{not json");
				assert.deepEqual(listed(), [], "an unreadable marker fails closed");
				rmSync(activePath);
				assert.deepEqual(listed(), ["arca", "omni"], "no marker: the legacy desktop configs");
				mkdirSync(activePath);
				assert.deepEqual(listed(), [], "a marker that is not a file fails closed");
				rmSync(activePath, { recursive: true });
			} finally {
				writeFileSync(activePath, JSON.stringify({ account }));
				rmSync(join(mm, ".config", "megamind", "accounts", other), { recursive: true, force: true });
			}
			assert.deepEqual(listed(), ["lumen", "omni"]);
			assert.deepEqual(listed({ MEGAMIND_HOME: join(root, "custom-megamind-home") }), ["zeta"], "another root is another entry");
		});
		test("P4 enrolledCompanies x1000 reuses the list (timing printed)", () => {
			const run = () => { const began = performance.now(); for (let i = 0; i < 1000; i++) enrolledCompanies({}, mm); return performance.now() - began; };
			run();
			const cached = run();
			const uncached = (() => { const began = performance.now(); for (let i = 0; i < 1000; i++) { resetCompaniesCache(); enrolledCompanies({}, mm); } return performance.now() - began; })();
			console.log(`  enrolledCompanies x1000: cached ${cached.toFixed(1)} ms, uncached ${uncached.toFixed(1)} ms`);
			assert.ok(cached < uncached, `cached ${cached} ms vs uncached ${uncached} ms`);
		});
	}

	console.log(`${checks} checks passed`);
} finally {
	rmSync(root, { recursive: true, force: true });
}
