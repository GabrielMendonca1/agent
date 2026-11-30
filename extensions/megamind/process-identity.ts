import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
let birth: Promise<string | undefined> | undefined;

// Match Peers' birth tokens, but keep this extension independently installable.
async function readSelfBirth(): Promise<string | undefined> {
  const pid = process.pid;
  const options = { timeout: 3000, windowsHide: true, env: { ...process.env, LC_ALL: "C" } };
  if (process.platform === "linux") {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/u)[19];
  }
  if (process.platform === "darwin") {
    return (await exec("/bin/ps", ["-p", String(pid), "-o", "lstart="], options)).stdout.trim() || undefined;
  }
  if (process.platform === "win32") {
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`], options);
    const ticks = stdout.trim();
    return /^\d+$/u.test(ticks) ? ticks : undefined;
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
