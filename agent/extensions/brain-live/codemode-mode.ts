import { createCodemodeExtension, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { codemodeModeFor } from '../../core/codemode-policy.mjs';

export default function (pi: ExtensionAPI) {
  let model: ExtensionContext['model'];
  let mode = codemodeModeFor(model);
  // Relies on Pi 1.4.0 reading options.mode lazily on each loadout.
  // Keep interactive tools declared without removing their script-callable exposure.
  // subagent: its schema exceeds the codemode inline budget, so hiding it left the model without it.
  // jobs: start returns after at most 10 seconds and completion wakes the model, so it stays a direct call too.
  const alwaysDeclared = new Set([
    'ask_user', 'plan', 'subagent', 'jobs',
    'megamind_who', 'megamind_send', 'megamind_reply', 'megamind_ask', 'megamind_read',
  ]);
  // Agent tools registered at load with exposure deferred; a fixed set keeps late (MCP) tools out of the text.
  const agentDeferred = new Set([
    'peers_list', 'peers_send', 'peers_ask', 'peers_reply', 'peers_context', 'peers_status',
    'swarm', 'todo', 'project_overview',
  ]);
  const codemodePi = new Proxy(pi, {
    get(target, property, receiver) {
      if (property !== 'registerTool') return Reflect.get(target, property, receiver);
      return ((tool) => {
        if (tool.name !== 'codemode' || !tool.prepareLoadout) return target.registerTool(tool);
        const prepareLoadout = tool.prepareLoadout;
        target.registerTool({
          ...tool,
          prepareLoadout(loadout) {
            const changes = prepareLoadout(loadout);
            if (!changes) return changes;
            // Hide a direct declaration only when the codemode catalog actually lists the tool;
            // the catalog drops sections over the inline budget without saying so.
            const catalog = changes.descriptions?.codemode ?? '';
            const listed = (name: string) => catalog.includes(`(\`${name}\`)`) || catalog.includes(`### \`${name}\`\n`);
            // Name what the budget dropped and the Agent's deferred tools. Both depend only on the
            // registered tools and their exposure, like the catalog, so the text stays the same across turns.
            const onlyMode = codemodeModeFor(model) === 'only';
            const omitted = loadout.callable
              .filter(t => t.name !== 'codemode' && !loadout.getNamespace(t.name))
              .filter(t => !['deferred', ...(onlyMode ? [] : ['direct'])].includes(loadout.getExposure(t.name)))
              .map(t => t.name).filter(name => !listed(name)).sort();
            const deferred = loadout.registered
              .filter(t => agentDeferred.has(t.name) && loadout.getExposure(t.name) === 'deferred')
              .map(t => t.name).sort();
            const footer = [
              omitted.length ? `Also callable, not listed above: ${omitted.map(n => `\`${n}\``).join(', ')}. \`await describeTool(name)\` shows the schema.` : '',
              deferred.length ? `Deferred, not listed: ${deferred.map(n => `\`${n}\``).join(', ')}. Find others with \`await searchTools(query)\`; call them as \`tools.<name>(args)\`.` : '',
            ].filter(Boolean).join('\n');
            return {
              ...changes,
              descriptions: footer && changes.descriptions?.codemode
                ? { ...changes.descriptions, codemode: `${catalog}\n\n${footer}` }
                : changes.descriptions,
              hiddenDeclarations: changes.hiddenDeclarations?.filter(name => !alwaysDeclared.has(name) && listed(name)),
            };
          },
        });
      }) satisfies ExtensionAPI['registerTool'];
    },
  });
  createCodemodeExtension({ get mode() { return codemodeModeFor(model); } })(codemodePi);

  const select = (next: ExtensionContext['model']) => {
    model = next;
    const nextMode = codemodeModeFor(model);
    if (mode === nextMode) return;
    mode = nextMode;
    pi.setActiveTools(pi.getActiveTools());
  };
  pi.on('session_start', (_event, ctx) => { select(ctx.model); });
  pi.on('model_select', (event) => { select(event.model); });
}
