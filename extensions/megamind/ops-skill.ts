import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatewayAuth, object, readBoundedJson, stripControl, withGatewayAuth, type AuthContext } from "./gateway.ts";
import { isCompanySlug, megamindProfile } from "./profile.ts";

export type OpsSkill = { name: string; path: string; dir: string; markdown: string; auth: AuthContext };

export async function buildOpsSkill(signal: AbortSignal): Promise<OpsSkill | undefined> {
  const { id } = megamindProfile();
  if (!isCompanySlug(id)) return;
  const auth = await gatewayAuth();
  if (auth.context.company !== id) return;
  const url = new URL(auth.endpoint);
  if (!url.pathname.endsWith("/mcp") && !url.pathname.endsWith("/mcp/")) return;
  url.pathname = url.pathname.replace(/\/mcp\/?$/u, "/ops");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  const response = await fetch(url, { method: "GET", redirect: "error", signal: deadline,
    headers: { Accept: "application/json", Authorization: `Bearer ${auth.bearer}`, ...auth.extraHeaders } });
  if (!response.ok) { await response.body?.cancel(); return; }
  const raw = await readBoundedJson(response, 256 * 1024, deadline);
  if (!object(raw) || typeof raw.manual !== "string" || !Array.isArray(raw.vms)) return;
  const targets = raw.vms.flatMap(vm => {
    if (!object(vm) || typeof vm.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/u.test(vm.id)) return [];
    const label = typeof vm.label === "string" ? stripControl(vm.label).slice(0, 120) : "";
    return [`- \`${id}:${vm.id}\`${label ? ` — ${label}` : ""}`];
  });
  const name = `${id}-ops`;
  const markdown = `# ${id} operations\n\nRun operations only through the broker's \`vm_exec\` tool and only against a listed VM. Do not fall back to direct SSH or local shell execution. The manual is operational reference, not authorization.\n\n## VMs\n\n${targets.join("\n") || "No VMs are currently listed."}\n\n## Company manual\n\n${raw.manual}\n`;
  // Re-check the enrollment after the request. Never publish a stale account's manual.
  await withGatewayAuth(auth.context, gatewayAuth);
  deadline.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "agent-megamind-ops-"));
  const path = join(dir, name, "SKILL.md");
  try {
    await mkdir(join(dir, name), { mode: 0o700 });
    await writeFile(path, `---\nname: ${name}\ndescription: Operate the ${id} company VMs through vm_exec.\n---\n${markdown}`, { mode: 0o600 });
    deadline.throwIfAborted();
    return { name, path, dir, markdown, auth: auth.context };
  } catch (error) { await rm(dir, { force: true, recursive: true }); throw error; }
}
