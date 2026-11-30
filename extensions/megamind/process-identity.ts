import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
let birth: Promise<string | undefined> | undefined;

// MCP presence requires a wall-clock RFC3339 process birth, not a local peers token.
async function readSelfBirth(): Promise<string | undefined> {
  const pid = process.pid;
  const options = { timeout: 3000, windowsHide: true, env: { ...process.env, LC_ALL: "C" } };
  if (process.platform === "linux") {
    const [stat, system, clock] = await Promise.all([readFile(`/proc/${pid}/stat`, "utf8"), readFile("/proc/stat", "utf8"), exec("getconf", ["CLK_TCK"], options)]);
    const boot = Number(/^btime ([0-9]+)$/mu.exec(system)?.[1]);
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/u)[19]);
    const hz = Number(clock.stdout.trim());
    return new Date((boot + ticks / hz) * 1000).toISOString();
  }
  if (process.platform === "darwin") {
    return new Date((await exec("/bin/ps", ["-p", String(pid), "-o", "lstart="], options)).stdout.trim()).toISOString();
  }
  if (process.platform === "win32") {
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`], options);
    const ticks = stdout.trim();
    return /^\d+$/u.test(ticks) ? new Date(Number((BigInt(ticks) - 621355968000000000n) / 10000n)).toISOString() : undefined;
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
