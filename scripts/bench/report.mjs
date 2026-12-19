import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const sum = (rows, f) => rows.reduce((n, r) => n + (typeof f === 'function' ? f(r) : r[f]), 0);
export function median(values) {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b), m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
function metrics(rows) {
  const passed = rows.filter(r => r.pass).length;
  return { attempted: rows.length, passed, passRate: rows.length ? passed / rows.length : null,
    totalCostUsd: sum(rows, 'costUsd'),
    medianWallSeconds: median(rows.map(r => r.wallSeconds)), medianCostUsd: median(rows.map(r => r.costUsd)),
    totalWallSeconds: sum(rows, 'wallSeconds'), requestsPerTask: rows.length ? sum(rows, 'requests') / rows.length : null,
    parentTokens: Object.fromEntries(['input', 'cacheRead', 'cacheWrite', 'output'].map(k => [k, sum(rows, r => r.tokens[k])])),
    codemodeCalls: sum(rows, 'codemodeCalls') };
}
export function summarize(config, runs, stopReason) {
  const commonTasks = config.tasks.filter(task => config.models.every(model => Array.from({ length: config.trials }, (_, i) => i + 1).every(trial => runs.some(r => r.task === task && r.model === model && r.trial === trial && r.pass))));
  return { createdAt: new Date().toISOString(), config, stopReason,
    budgetNote: 'Soft cap checked after each response. Concurrent and in-flight requests may overshoot. USD amounts are provider usage estimates, not invoices.',
    commonTasks, arms: config.models.map(model => {
      const rows = runs.filter(r => r.model === model);
      const common = rows.filter(r => commonTasks.includes(r.task));
      return { model, ...metrics(rows), commonRuns: common.length,
        costPerPassedTaskUsd: common.length ? sum(common, 'costUsd') / common.length : null,
        secondsPerPassedTask: common.length ? sum(common, 'wallSeconds') / common.length : null,
        byTask: Object.fromEntries(config.tasks.map(task => [task, metrics(rows.filter(r => r.task === task))]).filter(([, m]) => m.attempted)) };
    }), runs };
}
const fmt = (n, digits = 3) => n == null ? 'n/a' : n.toFixed(digits);
export function markdown(report) {
  const { config, runs } = report;
  const p = config.provenance ?? {};
  return `# Agent task benchmark — ${report.createdAt.slice(0, 10)}

Task version: ${config.taskVersion}. Trials: ${config.trials}. Concurrency: ${config.concurrency}. Budget: $${config.maxUsd}.

Installed artifact: ${p.artifactId ?? 'unknown'}. Installed source commit: ${p.installedSourceCommit ?? 'unknown'}. Bench commit: ${p.benchCommit ?? 'unknown'}${p.benchDirty ? ' (dirty)' : ''}. Binary: ${p.agentBin ?? 'n/a'}.

${report.budgetNote}

Stop reason: ${report.stopReason || 'completed'}.

Common-pass tasks (every arm, every trial): ${report.commonTasks.join(', ') || 'none'}. Cost/passed task and seconds/passed task use only this set; requests/task and pass rate use every attempted run. Arm time is summed agent wall time, not elapsed concurrent makespan.

| Model | Passed | Total USD | Median s | Cost/passed task | Seconds/passed task | Requests/task | Codemode |
|---|---:|---:|---:|---:|---:|---:|---:|
${report.arms.map(a => `| ${a.model} | ${a.passed}/${a.attempted} | ${fmt(a.totalCostUsd)} | ${fmt(a.medianWallSeconds, 1)} | ${fmt(a.costPerPassedTaskUsd)} | ${fmt(a.secondsPerPassedTask, 1)} | ${fmt(a.requestsPerTask, 2)} | ${a.codemodeCalls} |`).join('\n')}

## Per task (median over trials)

| Task | Model | Passed | Median s | Median USD | Total USD |
|---|---|---:|---:|---:|---:|
${report.arms.flatMap(a => Object.entries(a.byTask).map(([task, m]) => `| ${task} | ${a.model} | ${m.passed}/${m.attempted} | ${fmt(m.medianWallSeconds, 1)} | ${fmt(m.medianCostUsd)} | ${fmt(m.totalCostUsd)} |`)).join('\n')}

## Runs and traces

Exit: how the agent ended (done, budget, time-limit, length, error, aborted, incomplete); incomplete means the stream ended early, for example after a task timeout.

| Task | Model | Trial | Pass | Exit | USD | Requests | Seconds | Tools | Trace |
|---|---|---:|---|---|---:|---:|---:|---|---|
${runs.map(r => `| ${r.task} | ${r.model} | ${r.trial} | ${r.pass} | ${r.exitReason ?? 'n/a'} | ${fmt(r.costUsd)} | ${r.requests} | ${fmt(r.wallSeconds, 1)} | ${Object.entries(r.tools).map(([k, v]) => `${k}:${v}`).join(', ')} | ${r.jsonlPath} |`).join('\n')}

## Failure traces

${runs.filter(r => !r.pass).map(r => `### ${r.task} / ${r.model} / ${r.trial}\n\n${r.failure} (agent exit: ${r.exitReason ?? 'n/a'})\n\nFinal assistant (bounded, redacted):\n\n\`\`\`text\n${r.finalText.replaceAll('```', "'''")}\n\`\`\`\n\nTool errors:\n\n\`\`\`text\n${r.toolErrors.join('\n').replaceAll('```', "'''")}\n\`\`\`\n`).join('\n') || 'None.\n'}
## Interpretation

JSON includes parent token categories, toolsAdded, codemode calls and static tools. occurrences (nestedEstimate), and tool usage. nestedCalls=null means no reliable observed nested-call telemetry; estimates are not execution counts. Traces, parent sessions and failed fixtures stay local; successful fixtures are deleted. No retries or result replacement. Fewer than 3 trials are descriptive, not evidence of a stable winner.
`;
}
export async function saveReport(out, report) {
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  await writeFile(join(out, 'report.md'), markdown(report), { mode: 0o600 });
}
