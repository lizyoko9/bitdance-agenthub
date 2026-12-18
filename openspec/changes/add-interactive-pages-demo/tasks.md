## 1. Static walkthrough

- [x] 1.1 Build a separate static entry, reuse production rendering and label the simulation.
- [x] 1.2 Implement the three interactive cases, revisions, approval branches, reset and usable results.

## 2. Verify and distribute

- [x] 2.1 Test event boundaries, guided choices, results, narrow screens and absence of backend traffic.
- [x] 2.2 Verify the full Electron desktop distribution separately.
- [x] 2.3 Document the two entry points and prepare a repeatable Pages build.
- [x] 2.4 Verify the authorized public entry points and report any unavailable distribution.

## Verification

- [Pages deployment](https://github.com/lizyoko9/bitdance-agenthub/actions/runs/50301529056) succeeded. Chrome exercised all three cases at the [public URL](https://lizyoko9.github.io/bitdance-agenthub/), including the report download, narrow layout, reset, review branches and static-only network checks.
- [Apple Silicon build](https://github.com/lizyoko9/bitdance-agenthub/actions/runs/50302099088) verified the mounted image, signature, packaged binaries, embedded server, SQLite and offline conversation. The [preview](https://github.com/lizyoko9/bitdance-agenthub/releases/tag/desktop-5332892) uses application source `5332892`. The separately published `v0.1.0` is unchanged.
- The public site, release page and DMG link returned HTTP 200. The published DMG digest matched the build log and public checksum. The app has an ad hoc signature. Apple notarization, a quarantined first launch and paid model calls were outside this verification.
