import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function findTestPiRoot({ required = true } = {}) {
  if (process.env.AGENT_PI_ROOT) return realpathSync(process.env.AGENT_PI_ROOT);
  const store = process.env.AGENT_STORE || join(homedir(), '.local', 'share', 'agent');
  const releases = join(store, 'releases');
  const prefixes = [join(store, 'current'), ...(existsSync(releases)
    ? readdirSync(releases).sort().reverse().map(name => join(releases, name)) : [])];
  for (const prefix of prefixes) {
    for (const modules of [join(prefix, 'lib', 'node_modules'), join(prefix, 'node_modules')]) {
      const root = join(modules, '@earendil-works', 'pi-coding-agent');
      if (existsSync(join(root, 'dist', 'index.js'))) return realpathSync(root);
    }
  }
  if (!required) return null;
  throw new Error(`Pi not found in ${store}; set AGENT_PI_ROOT to the installed package.`);
}
