import { lstatSync, realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";

export type PathRuntime = { platform: NodeJS.Platform; exists(path: string): boolean; directory(path: string): boolean; realpath(path: string): string };
export const nativePaths: PathRuntime = { platform: process.platform, exists: path => !!lstatSync(path, { throwIfNoEntry: false }),
  directory: path => !!statSync(path, { throwIfNoEntry: false })?.isDirectory(), realpath: realpathSync.native };
export function canonical(path: string, cwd: string, fs = nativePaths): string | undefined {
  const { dirname, isAbsolute, parse, resolve, sep } = fs.platform === "win32" ? win32 : posix;
  if (fs.platform === "win32") {
    path = path.replace(/^\/([a-z])(?:\/|$)/iu, "$1:/").replaceAll("/", "\\");
    // Do not guess per-drive current directories or Win32 device namespaces.
    if (/^[a-z]:(?!\\)|^\\\\[?.]\\/iu.test(path)) return undefined;
    if (/^\\(?!\\)/u.test(path)) path = `${parse(cwd).root}${path.slice(1)}`;
  }
  const input = isAbsolute(path) ? path : `${cwd}${sep}${path}`;
  const { root } = parse(input);
  const components = input.slice(root.length).split(sep === "\\" ? /[\\/]+/u : /\/+/u);
  let prefix = root;
  for (const [i, part] of components.entries()) {
    if (!part || part === ".") continue;
    if (part === "..") { prefix = dirname(prefix); continue; }
    const next = resolve(prefix, part);
    try {
      // lstat distinguishes a genuinely missing leaf from a dangling symlink.
      if (!fs.exists(next)) {
        const suffix = components.slice(i + 1);
        return suffix.includes("..") ? undefined : resolve(next, ...suffix);
      }
      prefix = normalizePath(fs.realpath(next), fs.platform);
      if (components.slice(i + 1).some(Boolean) && !fs.directory(prefix)) return undefined;
    } catch { return undefined; }
  }
  return prefix;
}
function normalizePath(path: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? win32.normalize(path.replace(/^\\\\\?\\UNC\\/iu, "\\\\").replace(/^\\\\\?\\(?=[a-z]:)/iu, "")) : posix.normalize(path);
}

export function pathIdentity(path: string, platform = process.platform): string {
  const normalized = normalizePath(path, platform);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function inside(root: string, path: string | undefined, fs: PathRuntime): path is string {
  const { relative, sep, isAbsolute } = fs.platform === "win32" ? win32 : posix;
  if (!path) return false;
  const rel = relative(pathIdentity(root, fs.platform), pathIdentity(path, fs.platform));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
