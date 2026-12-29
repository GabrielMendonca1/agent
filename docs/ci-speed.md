# Distribution speed: Windows staging

Three minutes for the full verified cross-platform distribution is a stretch target, not a pass criterion. Across ten earlier releases, the median combined `npm ci` and global install time was 452 seconds.

## Hosted Windows results

| Run | Download cache | Windows build | `npm ci` | `ci` GETs | Global install | Both installs |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 52397469410 | Cold | 741 s | 312 s | 380 | 156 s | 468 s |
| 52399579377 | Warm | 710 s | 304 s | 14 | 161 s | 465 s |

Restoring registry downloads cut observed GETs sharply, but the two installs together differed by only 3 seconds. One pair cannot establish a repeatable speedup or explain the 31-second build difference. These are build times, not end-to-end distribution times. We dropped persistent caching rather than keep the restore, filtering and save steps.

## Current boundary

On Windows, distribution preparation (`AGENT_DIST=1` and `--prepare`) uses one disposable npm cache under the isolated build home for both installs, overriding inherited cache paths and avoiding the account's `LOCALAPPDATA`. `--prefer-offline` allows reuse within the build and fetches missing packages. Nothing is restored or saved across jobs. The source still gets a fresh `npm ci` against its lockfile. The global install still uses a fresh prefix and pinned internal versions; its external dependencies are not fully locked. Both installs keep `--ignore-scripts`.

## Paired disk benchmark (proposed)

Use only authorized, non-publishing hosted dispatches, with the same trusted commit, upstream pin, runner image and Node/npm versions. Compare explicit C: and D: staging, not the default as a proxy for C:. `AGENT_DIST_TMP` controls the distribution store and isolated home; `TEMP` and `TMP` control the upstream checkout. Set all three to the selected short root for each trial. The default can place the two trees on different drives.

- Alternate C-first and D-first across at least five matched pairs, each with a fresh cache. Record unavailable drives or failed gates as failures; never silently fall back. Confirm both `sourceDrive` (checkout parent) and `storeDrive` (global prefix parent tree) match the selected drive in `[agent-dist]` JSON. These are resolved drive letters, not physical disk IDs. `unknown` or a mismatch invalidates the comparison.
- Record `wallMs` and `ok` by stage, both installs together, Windows build duration, both native smokes and the full critical path through all builds and required verification. Compare paired differences and report medians and spread. Keep the default unless a repeatable gain survives full verification.
- For `npm-ci` and `npm-global`, `gets`, `getMs` and `longestGetMs` summarize completed GETs in npm debug logs, not bytes or retries. Missing logs report `httpStats: unavailable`. Downloads overlap extraction and each other; do not subtract summed GET time from elapsed time. Compare `release-overlays`, `digest` and `verify-receipt` to help distinguish broader filesystem effects from npm-specific costs.

## Packaging experiments (not implemented)

If both drives are slow, first separate dependency resolution, extraction and file-copy costs using aggregate timings only. Evaluate a locked production dependency set for the packed CLI in a fresh native prefix, rather than copying workspace `node_modules`. Separately, measure whether assembling the payload directly in a fresh isolated tree could avoid a redundant recursive copy. No savings are projected.

Require equivalent package contents, platform-specific optional dependencies, entrypoints, executable modes, links and overlay results against the current path. Preserve upstream lockfile and integrity checks, checks/build/tests, internal version verification, containment, digests, prepared receipts, archive validation, native smokes and signing/publication gates. Build independently on every target; never reuse unsigned trees across hosts or move untrusted PR code to privileged runners.
