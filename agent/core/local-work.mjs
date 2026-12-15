// Opt-in macOS pilot. mm, not each Agent process, owns the cross-worktree slot.
// Do not interpret general shell programs. Only simple, literal argv can bypass
// the shell below; quoted, compound or expanded commands need an explicit mode.
const literal = /^(?:cargo[ \t]+(?:build|check|test|bench|clippy)|bun[ \t]+(?:test|run[ \t]+test:scripts))(?:[ \t]+[a-zA-Z0-9_@%+,.:/=-]+)*$/;
export const localWorkEnabled = () => process.platform === 'darwin' && process.env.MM_RESOURCE_GOVERNOR === '1' && process.env.MM_RUN_ACTIVE !== '1';

export function localWork(command, mode, timeoutMs, shell = '/bin/sh') {
	if (!localWorkEnabled()) return;
	const trimmed = command.replace(/^[ \t]+|[ \t]+$/g, '');
	const simple = literal.test(trimmed);
	if (!simple && !mode) return;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error('Invalid heavy command timeout');
	const argv = simple ? trimmed.split(/[ \t]+/) : [shell, '-c', command];
	const kind = mode ?? (argv[0] === 'bun' ? 'exclusive' : 'heavy');
	// Queue time never consumes the execution budget. The outer watchdog gives
	// mm time to expire a wait and to reap a timed-out process group.
	const waitMs = 300_000;
	return {
		args: ['run', `--${kind}`, '--wait-ms', String(waitMs), '--timeout-ms', String(Math.ceil(timeoutMs)), '--', ...argv],
		watchdogMs: Math.min(2_147_483_647, Math.ceil(timeoutMs) + waitMs + 10_000),
	};
}

// Pi's native and sandbox backends both take a shell string. Keep the wrapper
// inside the selected backend, with the original grants and environment.
export function localBash(params, shell) {
	const work = localWork(params.command, params.heavy ? 'heavy' : undefined, params.timeout * 1000, shell);
	if (!work) return params;
	const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
	return { ...params, command: `exec mm ${work.args.map(quote).join(' ')}`, timeout: work.watchdogMs / 1000 };
}
