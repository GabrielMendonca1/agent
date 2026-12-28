# Distribution speed: Windows staging

**Baseline supplied:** across ten releases, the median combined time for `npm ci` and global install was 452 seconds. Three minutes for the full verified distribution is a stretch target, not a measured result.

## Cache boundary

Only Windows distribution preparation (`AGENT_DIST=1` and `--prepare`) adds `--prefer-offline` to those two installs. npm can fetch missing packages. Both commands still use `--ignore-scripts`; the source lockfile, internal version pins, fresh global prefix, tests, overlays and verification gates are unchanged.

- By default both installs share a disposable npm cache in the isolated distribution home, not the Windows account's `LOCALAPPDATA`.
- On GitHub-hosted Windows, an explicit `NPM_CONFIG_CACHE` gives **only locked `npm ci`** a separate download cache. Persist only its `_cacache` under a trusted, platform/architecture, Node and upstream/overlay-specific key. Never restore PR caches, installed trees or release files.
- The global install resolves external dependencies without a full transitive lock, and npm can cache the locally built tarball. It therefore never writes to or reads from the persistent cache. This can duplicate downloads when the caches are separate; measure both installs together.

## Local evidence

On macOS with Node 24.22.3 and npm 11.19.1, a temporary loopback fixture exercised the Windows staging helpers with real npm and POSIX spawning. One locked dependency produced one GET cold and zero warm. The second `ci` removed a stale marker and preserved the lockfile. A wrong integrity hash failed with `EINTEGRITY`. A global tarball installed into a fresh prefix using the isolated cache. The fixture also checked environment filtering and non-distribution guards. `node scripts/test-internal-packages.mjs` passed, including rejection of mixed internal versions. No Windows run, full build or CI speedup was measured.

## Next benchmark

In authorized non-publishing runs, compare cold and warm hosted Windows jobs at the same commit, Node/npm versions and runner image. Record cache restore/save overhead, job duration, both native smokes and total critical path. Compare medians across at least five pairs and check that every gate still runs.

Use `[agent-dist]` JSON lines: `wallMs` is elapsed time per stage, `ok` indicates success. For `npm-ci` and `npm-global`, `gets`, `getMs` and `longestGetMs` summarize completed GETs in npm debug logs, not bytes or retries. Missing logs report `httpStats: unavailable`. Requests overlap each other and extraction; **do not subtract summed GET time from wall time**. Low GET counts but high wall time suggest investigating local unpack, dependency resolution and filesystem costs. Compare `release-overlays`, `digest` and `verify-receipt` as separate filesystem-heavy stages. Fewer repeated downloads are expected; no seconds saved are projected yet.
