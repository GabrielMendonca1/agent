import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
let birth: Promise<string | undefined> | undefined;

// MCP presence requires a wall-clock RFC3339 process birth, not a local process token.
export async function readSelfBirth(platform = process.platform, pid = process.pid, run = exec): Promise<string | undefined> {
  const options = { timeout: 3000, windowsHide: true, env: { ...process.env, LC_ALL: "C" } };
  if (platform === "linux") {
    const [stat, system, clock] = await Promise.all([readFile(`/proc/${pid}/stat`, "utf8"), readFile("/proc/stat", "utf8"), run("getconf", ["CLK_TCK"], options)]);
    const boot = Number(/^btime ([0-9]+)$/mu.exec(system)?.[1]);
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/u)[19]);
    const hz = Number(clock.stdout.trim());
    return new Date((boot + ticks / hz) * 1000).toISOString();
  }
  if (platform === "darwin") {
    return new Date((await run("/bin/ps", ["-p", String(pid), "-o", "lstart="], options)).stdout.trim()).toISOString();
  }
  if (platform === "win32") {
    try {
      const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], options);
      const ticks = stdout.trim();
      return /^\d{18,19}$/u.test(ticks) && BigInt(ticks) >= 621355968000000000n
        ? new Date(Number((BigInt(ticks) - 621355968000000000n) / 10000n)).toISOString() : undefined;
    } catch { return undefined; }
  }
  return undefined;
}

export function selfBirth(): Promise<string | undefined> {
  birth ??= readSelfBirth().catch(() => undefined).then((value) => {
    if (!value) birth = undefined;
    return value;
  });
  return birth;
}

export const birthFields = (birth: string | undefined, pid = process.pid) => birth ? { pid, pid_birth: birth } : {};
