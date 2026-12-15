# Changelog

All notable changes to loop-copilot will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- `addIssue()`/`resolveIssue()` now map `Severity` (`P0`/`P1`/`P2`) to the lowercase `issues.active` keys (`p0`/`p1`/`p2`) instead of throwing a `TypeError`
- `readState()`/`initialize()` now deep-clone default state (and `mergeDefaults()` no longer shares default arrays), preventing cross-instance/cross-call state pollution
- Watchdog child process now starts from source (`src/watchdog.ts`) and from build output (`dist/watchdog.js`); a missing entry prints a warning instead of being skipped silently
- G4 catastrophic-command guard now parses `rm` argument sets, blocking `rm -fr /`, `rm -r -f /`, `rm --recursive --force /`, `sudo rm -fr /`, and chained commands
- `src/types.ts` `LoopState.progress` now declares `updated_at`/`started_at`
- `bun run build` now emits `watchdog.js` alongside `index.js`
- `loop-copilot start <goal>` now parses the documented goal argument (previously the command name consumed the positional slot)

## [0.1.0] - 2026-06-13

### Added

- Full closed-loop workflow: design bubble (brainstorm -> research -> plan) + implementation bubble (plan -> task -> code -> review -> test -> verify)
- Bun-compiled CLI: bundled JS (`dist/index.js` + `dist/watchdog.js`), cross-platform
- Copilot SDK SessionHooks integration with 4 hooks:
  - `session-start.ts`: CLAUDE.md layered injection + state recovery (383 lines)
  - `pre-tool-use.ts`: G1-G6 ternary decision matrix (allow/deny/ask) with modifiedArgs and additionalContext (703 lines)
  - `post-tool-use.ts`: Audit logging + file change tracking + scope violation detection (480 lines)
  - `session-end.ts`: Six-tier cascade G6 hard verification gate + Default-FAIL contract (735 lines)
- P0/P1/P2 issue routing: automatic fallback redesign (P0), fix-at-design-or-impl (P1), patch (P2)
- Convergence counter with fast-path early termination (CR >= 2 with no new issues)
- 6-method auth chain: P1-P6 priority auto-detection with BYOK fallback
- State persistence: `state.json` survives compaction and session restarts; Default-FAIL contract
- Three safety modes: L1 (safe), L2 (auto, default), L3 (unsafe)
- Test suite: 44 test cases across all four hooks (session-start: 11, pre-tool-use: 10, post-tool-use: 8, session-end: 15)
- Comprehensive bilingual README (English + Chinese) with architecture diagrams
- Apache 2.0 license
