import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

const TTL = 15_000;
let cache = new Map<number, string>();
let checkedAt = -Infinity;
let checking = false;

export function pidAlive(pid: number): boolean | undefined {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined; }
}

/** One process table per sweep, never one subprocess per peer or tool call. */
export function refreshProcessBirth(onReady?: () => void): void {
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  if (checking || Date.now() - checkedAt < TTL) return;
  checking = true;
  const windows = process.platform === "win32";
  execFile(windows ? "powershell.exe" : "/bin/ps", windows
    ? ["-NoProfile", "-NonInteractive", "-Command", 'Get-Process | ForEach-Object { try { "$($_.Id) $($_.StartTime.ToUniversalTime().Ticks)" } catch {} }']
    : ["-ax", "-o", "pid=", "-o", "lstart="], { timeout: 4000, windowsHide: true, env: { ...process.env, LC_ALL: "C" } }, (error, output) => {
    checking = false;
    checkedAt = Date.now();
    cache = new Map();
    if (!error) {
      for (const line of output.split(/\r?\n/u)) {
        const match = /^\s*(\d+)\s+(\S.*)$/u.exec(line);
        if (match && (!windows || /^\d+$/u.test(match[2]!.trim()))) cache.set(Number(match[1]), match[2]!.trim());
      }
    }
    onReady?.();
  });
}

export function processBirth(pid: number, notBefore = 0): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (process.platform !== "linux") return checkedAt >= notBefore && Date.now() - checkedAt <= TTL * 2 ? cache.get(pid) : undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/u)[19];
  } catch { return undefined; }
}
