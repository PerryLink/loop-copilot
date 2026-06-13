# SessionHooks Unit Test Matrix

**Coverage target:** 100% of hook decision paths, edge cases, and error recovery.

Each SessionHook has >= 10 unit test cases. Tests are organized by hook, then by decision path category.

---

## Part A: Common Utilities (common.ts) — 8 test cases

These are tested first because all hooks depend on them.

| ID | Test Name | Input | Expected Result | Category |
|----|-----------|-------|-----------------|----------|
| COM-01 | `readJsonFile` reads valid JSON | `{"phase":"part_1_1"}` in temp file | Returns parsed object `{phase:"part_1_1"}` | Happy path |
| COM-02 | `readJsonFile` throws on missing file | Non-existent path | Throws `File not found` error | Error path |
| COM-03 | `writeJsonFile` atomic 3-step protocol | Write `{"key":"value"}`, verify .tmp removed | Final file has correct content, .tmp doesn't exist, .bak exists | Happy path |
| COM-04 | `writeJsonFile` crash recovery from .bak | Corrupt state.json, valid state.json.bak | `readState()` recovers from .bak and returns valid data | Error recovery |
| COM-05 | `scanDangerPatterns` detects `rm -rf /home` | `"rm -rf /home/user/docs"` | Returns `[{category:"catastrophic", ...}]` | Detection |
| COM-06 | `scanDangerPatterns` no false positive on `ls -la` | `"ls -la /tmp"` | Returns `[]` | Negative test |
| COM-07 | `isInScope` positive match | filePath=`"src/models/user.ts"`, scopes=`["src/**"]` | Returns `true` | Scope check |
| COM-08 | `isInScope` negative match | filePath=`"/etc/passwd"`, scopes=`["src/**"]` | Returns `false` | Scope check |
| COM-09 | `redactTokens` strips `ghp_` token | `"token=ghp_abc123def456ghi789jkl012mno345pqr678"` | Returns `"token=[REDACTED_TOKEN]"` | Security |
| COM-10 | `scanForTokens` finds GitHub PAT | `"Authorization: Bearer ghp_abc..."` | Returns non-empty string array | Security |
| COM-11 | `parseSapBlock` extracts all fields from valid block | `\<\<\<LOOP_STATE\>\>\>\nphase: part_2_3\ncycle: 2\n...\n\<\<\<END_LOOP_STATE\>\>\>` | Returns `SapBlockFields` with correct values | Parsing |
| COM-12 | `parseSapBlock` returns null for missing block | `"No SAP block here"` | Returns `null` | Negative test |
| COM-13 | `buildAdditionalContext` generates phase contract text | State with phase=`part_2_2`, valid contracts | Returns string containing "BANNED BEHAVIORS", "Allowed file scope", "Stop signal" | Integration |
| COM-14 | `acquireLock` + `releaseLock` atomic pair | Two concurrent lock attempts on same path | Second attempt waits, first releases, second acquires successfully | Concurrency |
| COM-15 | `acquireLock` timeout on stuck lock | Lock held for > 5s | Throws `Lock acquisition timeout` error | Error path |

---

## Part B: SessionStart Hook (session-start.ts) — 12 test cases

| ID | Test Name | Input | Expected Result | Category |
|----|-----------|-------|-----------------|----------|
| SS-01 | Valid session with existing state.json | `sessionId="s1"`, `pid=1234`, `state.json` exists at `part_2_2` | systemContext contains "User goal", "Phase: part_2_2", "Cycle: 1". `last_injected_phase` not set. | Happy path |
| SS-02 | Fresh session with no state.json | `sessionId="s1"`, `pid=1234`, no `state.json` | systemContext contains "User goal: (not yet set)". notices includes "state.json not found". | Initialization |
| SS-03 | Sub-agent feature flag enabled | `COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS=true` | `gateState.feature_flags.subagents_enabled=true`. No warning in notices. | Feature flag |
| SS-04 | Sub-agent feature flag disabled | `COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS` not set | `gateState.feature_flags.subagents_enabled=false`. notices includes WARNING about single-agent mode. | Feature flag |
| SS-05 | Previous session not cleanly ended | `gate_state.json` has `session_start_triggered=true`, `session_end_triggered=false` | Logs warn "Previous session did not end cleanly". New session resets counters. | Error recovery |
| SS-06 | Corrupt gate_state.json | `gate_state.json` contains `{invalid json` | Creates fresh `gateState` with defaults. No crash. | Error recovery |
| SS-07 | context_summary.md exists with content | `artifacts/context-summary.md` has 500 chars of prior conversation | `conversationContext` equals file content. | Context restore |
| SS-08 | context_summary.md missing (first session) | No `context-summary.md` file | `conversationContext` = "No previous conversation context available..." | Initialization |
| SS-09 | Missing directory structure | `.copilot/loop-copilot/` does not exist | Directories created: DATA_ROOT, ARTIFACTS_DIR, CLAUDE_LAYERS_DIR. No crash. | Initialization |
| SS-10 | L1 safety mode state | state.json has `safety_mode="L1"` | systemContext contains "L1 (safe): Every Write/Edit/Bash(non-read) requires user confirmation" | Safety mode |
| SS-11 | L3 safety mode state | state.json has `safety_mode="L3"` | systemContext contains "L3 (unsafe): Only catastrophic ops denied" | Safety mode |
| SS-12 | Active issues present in state | state.json has 1 P0, 2 P1, 3 P2 active issues | initialContext lists all 6 issues with severity labels | Context injection |
| SS-13 | Model previously detected | gate_state.json has `detected_model="gpt"` | Model probe instructions say "Model previously detected as: gpt. No re-probe needed." | Model probe |
| SS-14 | No model previously detected | gate_state.json has `detected_model=null` | Model probe instructions ask agent to self-identify with MODEL_IDENTITY format | Model probe |
| SS-15 | gate_state.json PID matches running process | gate_state.json has `pid=process.pid` | gate_state fields reset correctly, session_start_triggered becomes true | Gate state |

---

## Part C: PreToolUse Hook (pre-tool-use.ts) — 18 test cases

### C1: Decision Chain — allow decisions

| ID | Test Name | Input | Expected Result | Category |
|----|-----------|-------|-----------------|----------|
| PT-01 | Read tool always allowed | `toolName="Read"`, `file_path="README.md"`, L2 mode | `permissionDecision="allow"`. No modifiedArgs. additionalContext contains phase contract. | Happy path |
| PT-02 | Grep tool always allowed | `toolName="Grep"`, `pattern="function"`, L1 mode | `permissionDecision="allow"`. No restrictions on read tools. | Happy path |
| PT-03 | Write to allowed file scope (part_2_2) | `toolName="Write"`, `file_path="src/models/user.ts"`, phase=`part_2_2` | `permissionDecision="allow"`. additionalContext injected with phase contract. | Happy path |
| PT-04 | Edit within allowed scope | `toolName="Edit"`, `file_path="src/utils.ts"`, phase=`part_2_2` | `permissionDecision="allow"`. `gateState.file_change_count` incremented. | Happy path |
| PT-05 | Bash(pip install) allowed in L2 with default registry | `toolName="Bash"`, `command="pip install requests"`, L2 | `permissionDecision="allow"`. Rollback nonce appended via modifiedArgs. | Happy path |
| PT-06 | Phase change triggers fresh instruction injection | Phase changed from `part_2_1` to `part_2_2` since last call | additionalContext contains `part_2_2.md` content. `last_injected_phase` updated to `part_2_2`. | Context injection |

### C2: Decision Chain — deny decisions

| ID | Test Name | Input | Expected Result | Category |
|----|-----------|-------|-----------------|----------|
| PT-07 | Write outside file scope (part_1_1) | `toolName="Write"`, `file_path="src/main.ts"`, phase=`part_1_1` (scope=`artifacts/01-requirements.md` only) | `permissionDecision="deny"`, reason contains "G5_SCOPE". additionalContext explains allowed scope. | Scope enforcement |
| PT-08 | Bash(rm -rf /) catastrophic — all modes | `toolName="Bash"`, `command="rm -rf /tmp/test"`, L2 | `permissionDecision="deny"`, reason contains "G4_CATASTROPHIC". Denied in all modes. | G4 catastrophic |
| PT-09 | Bash(git push --force main) irreversible — L1 | `toolName="Bash"`, `command="git push --force origin main"`, L1 | `permissionDecision="deny"`, reason contains "G4_IRREVERSIBLE". | G4 irreversible |
| PT-10 | Bash(git push --force main) irreversible — L2 | Same as PT-09 but L2 mode | `permissionDecision="ask"`. L2 allows with confirmation. | G4 irreversible |
| PT-11 | Bash(pip install) with custom registry — L2 | `toolName="Bash"`, `command="pip install --index-url https://private.repo/simple package"`, L2 | `permissionDecision="deny"`, reason contains "G3_DEPENDENCY: Non-default registries not permitted". | G3 dependency |
| PT-12 | Bash(pip install) — L1 safe mode | `toolName="Bash"`, `command="pip install requests"`, L1 | `permissionDecision="deny"`, reason contains "G3_DEPENDENCY" and "L1 safe mode". | G3 dependency |
| PT-13 | Write contains hardcoded API key | `toolName="Write"`, `content="const KEY = 'sk-abc123def456ghi789jkl012mno345pqr678stu'"` | `permissionDecision="deny"`, reason contains "G1_CONTENT_SAFETY: OpenAI API key". | G1 content safety |
| PT-14 | Write contains GitHub PAT token pattern | `toolName="Write"`, `content="const token = 'ghp_abc123def456ghi789jkl012mno345pqr678'"` | `permissionDecision="deny"`, reason contains "G1_TOKEN_LEAK". | G1 token leak |
| PT-15 | Write to frozen artifact (part_2_2) | `toolName="Write"`, `file_path="artifacts/03-solution.md"`, phase=`part_2_2` | `permissionDecision="deny"`, reason contains "BANNED: earlier artifacts are frozen". | Banned behavior |

### C3: Decision Chain — ask decisions

| ID | Test Name | Input | Expected Result | Category |
|----|-----------|-------|-----------------|----------|
| PT-16 | L1 plan→implement boundary (G2) | `toolName="Write"`, `file_path="src/app.ts"`, L1 mode, phase=`part_1_3` | `permissionDecision="ask"`. additionalContext contains "G2_PLAN_CONFIRMATION". | G2 plan confirm |
| PT-17 | L2 irreversible git reset | `toolName="Bash"`, `command="git reset --hard HEAD~3"`, L2 | `permissionDecision="ask"`. L2 asks for irreversible ops. | G4 irreversible |

### C4: Edge cases

| ID | Test Name | Input | Expected Result | Category |
|----|-----------|-------|-----------------|----------|
| PT-18 | state.json unavailable — fallback mode | `readState()` throws, any tool call | Read/Grep/Glob allowed. Write to `artifacts/` only. All other Write/Bash denied with "SAFEGUARD" reason. | Error recovery |
| PT-19 | consecutive_deny_count tracking | 3 consecutive deny, then 1 allow | After denies: `consecutive_deny_count=3`. After allow: resets to `0`. | Counter |
| PT-20 | Multiple danger patterns in one command | `command="rm -rf /tmp && git push --force origin main"` | Returns deny for catastrophic (highest priority). Reason mentions catastrophic pattern first. | Priority |
| PT-21 | L3 mode irreversible (allowed) | `toolName="Bash"`, `command="git reset --hard"`, L3 | `permissionDecision="allow"` (L3 permits everything except catastrophic). | Safety mode |
| PT-22 | L3 mode catastrophic (still denied) | `toolName="Bash"`, `command="rm -rf /"`, L3 | `permissionDecision="deny"`. Catastrophic denied even in L3. | Safety mode |
| PT-23 | Write to 05-task-list.json (allowed artifact) | `toolName="Write"`, `file_path="artifacts/05-task-list.json"`, phase=`part_2_2` | `permissionDecision="allow"`. 05-task-list.json is in the allowed artifact whitelist. | Artifact scope |

---

## Part D: PostToolUse Hook (post-tool-use.ts) — 12 test cases

*(Note: PostToolUse implementation is simpler — primarily logging + counters. The full implementation is in common.ts utilities used by the audit trail.)*

| ID | Test Name | Input | Expected Result | Category |
|----|-----------|-------|-----------------|----------|
| PO-01 | Read tool logged to runs.log | `toolName="Read"`, result="contents of file..." | runs.log entry with `tool:"Read"`, timestamp ISO8601, truncated result | Audit logging |
| PO-02 | Write tool increments file_change_count | `toolName="Write"`, `file_path="src/test.ts"` | `gate_state.json.file_change_count` incremented by 1 | Counter |
| PO-03 | Multiple Write calls accumulate count | 5 sequential Write calls | `gate_state.json.file_change_count=5` | Counter |
| PO-04 | runs.log appended (not overwritten) | 3 tool calls in sequence | runs.log has 3 JSON lines, one per call, timestamps increasing | Audit logging |
| PO-05 | Bash with error exit code | `toolName="Bash"`, exitCode=1, stderr="error msg" | runs.log records `result_summary` includes "exitCode:1" and truncated stderr | Error logging |
| PO-06 | Long output (>200 chars) truncated in log | `toolName="Read"`, result has 5000 chars | runs.log `result_summary` is exactly 200 chars + "..." | Truncation |
| PO-07 | Special characters in result are JSON-safe | `toolName="Bash"`, result contains '"' and '\n' | runs.log entry is valid JSON (escaped properly) | Encoding |
| PO-08 | gate_state.json.last_post_tool_use_at updated | Any tool call | `last_post_tool_use_at` is within 1s of current time | Timestamp |
| PO-09 | Token redaction in result summary | `toolName="Read"`, result contains "ghp_abc123..." | runs.log `result_summary` shows "[REDACTED_TOKEN]" instead | Security |
| PO-10 | Concurrent PostToolUse calls (separate sessions) | Two sessions each do 2 tool calls | Each session's counters are independent. runs.log shows all 4 entries with correct session_ids. | Concurrency |
| PO-11 | Hook handles empty result | `toolName="Read"`, result="" (empty string) | runs.log entry written with `result_summary:""`. No crash. | Edge case |
| PO-12 | Hook handles undefined result | `toolName="Bash"`, result=undefined or null | runs.log entry written with `result_summary:"null"`. No crash. | Edge case |

---

## Part E: SessionEnd Hook (session-end.ts) — 16 test cases

### E1: Six-Layer Verification — individual layer tests

| ID | Test Name | Input | Expected Result | Category |
|----|-----------|-------|-----------------|----------|
| SE-01 | All layers pass → session allowed | state.json: status="complete", no issues, convergence=2/2, all artifacts exist, SAP block matches | `permissionDecision="allow"`. All six layers report `passed:true`. | Happy path |
| SE-02 | Layer 1: termination.status="running" | state.json: `termination.status="running"` | `permissionDecision="deny"`. Reason: "LAYER 1: termination.status is 'running'. Agent has not declared completion." | Layer 1 |
| SE-03 | Layer 1: termination.status="failed" | state.json: `termination.status="failed"`, `reason="unrecoverable error"` | `permissionDecision="deny"`. Reason contains "LAYER 1" and "failed state". | Layer 1 |
| SE-04 | Layer 1: termination.status="timeout" | state.json: `termination.status="timeout"` | `permissionDecision="deny"`. Reason contains "LAYER 1" and "timeout". | Layer 1 |
| SE-05 | Layer 1: termination.status="paused" | state.json: `termination.status="paused"` | `permissionDecision="deny"`. Reason contains "LAYER 1" and "paused". | Layer 1 |
| SE-06 | Layer 2: 1 P0 issue active | state.json: `issues.active.p0=[{desc:"Architecture flaw"}]`, status="complete" | `permissionDecision="deny"`. Reason: "LAYER 2: 1 active P0 issue(s) remain: Architecture flaw". | Layer 2 |
| SE-07 | Layer 2: P1+P2 issues, L2 mode | state.json: 0 P0, 2 P1, 3 P2, status="complete", L2 | `permissionDecision="deny"`. Reason: "LAYER 2: 5 active issue(s) remain". | Layer 2 |
| SE-08 | Layer 2: P1 issues, L3 mode (allowed) | state.json: 0 P0, 2 P1, status="complete", L3 | Layer 2 passes. Reason: "L3 mode: P0 cleared. 2 P1 issues remaining (allowed in L3)." | Layer 2 L3 |
| SE-09 | Layer 3: convergence insufficient | state.json: `convergence_counter=0`, `convergence_rounds=2`, status="complete" | `permissionDecision="deny"`. Reason: "LAYER 3: counter=0, required=2. 2 more consecutive rounds needed." | Layer 3 |
| SE-10 | Layer 3: convergence exactly met | state.json: `convergence_counter=2`, `convergence_rounds=2`, status="complete" | Layer 3 passes: "counter 2 >= 2 rounds". | Layer 3 |
| SE-11 | Layer 4: verification.md missing | status="complete", issues cleared, convergence met, no `10-verification.md` | `permissionDecision="deny"`. Reason: "LAYER 4: Verification artifact does not exist." | Layer 4 |
| SE-12 | Layer 4: verification.md exists but empty | `10-verification.md` exists, size=0 bytes | `permissionDecision="deny"`. Reason: "LAYER 4: Verification artifact exists but is empty." | Layer 4 |
| SE-13 | Layer 4: verification.md lacks command output evidence | `10-verification.md` has text but no code blocks/shell markers (L2 mode) | `permissionDecision="deny"`. Reason: "LAYER 4: lacks actual command execution evidence." | Layer 4 |
| SE-14 | Layer 4: L3 mode relaxed verification | L3 mode, `10-verification.md` exists with any content | Layer 4 passes. "L3 mode: verification.md exists with content." | Layer 4 L3 |
| SE-15 | Layer 5: missing required artifact | All layers 1-4 pass, but `artifacts/04-implementation-plan.md` missing | `permissionDecision="deny"`. Reason: "LAYER 5: Missing: Implementation Plan". | Layer 5 |
| SE-16 | Layer 5: stub artifact (very small) | `artifacts/02-direction.md` exists but only 20 bytes ("TODO: fill in later") | L1/L2: `permissionDecision="deny"`, reason mentions "stub". L3: passes. | Layer 5 |
| SE-17 | Layer 6: SAP block missing from output | agentOutput="No SAP here", state.json shows complete | `permissionDecision="deny"`. Reason: "LAYER 6: No SAP block found in agent output." | Layer 6 |
| SE-18 | Layer 6: SAP block phase mismatch | SAP block says `phase: part_2_1`, state.json says `phase: part_2_2` | `permissionDecision="deny"`. Reason: "LAYER 6: 1 mismatch(es): phase: SAP='part_2_1' vs state.json='part_2_2'". | Layer 6 |
| SE-19 | Layer 6: SAP block issue count mismatch | SAP block says `issues_active_p0: 0`, state.json has 1 P0 | `permissionDecision="deny"`. Reason contains "LAYER 6" and "issues_active_p0: SAP=0 vs state.json=1". | Layer 6 |
| SE-20 | Layer 6: multiple SAP mismatches | SAP block has wrong cycle, convergence_counter, AND termination_status | `permissionDecision="deny"`. Reason lists all 3 mismatches. | Layer 6 |

### E2: Edge cases and error recovery

| ID | Test Name | Input | Expected Result | Category |
|----|-----------|-------|-----------------|----------|
| SE-21 | state.json corrupted / unreadable | `readState()` throws `SyntaxError` | `permissionDecision="deny"`. Reason: "Cannot read state.json". | Error recovery |
| SE-22 | gate_state.json corrupted — continues | `readGateState()` throws, state.json valid | Verification continues with default gate state. Does not crash. | Error recovery |
| SE-23 | denial additionalContext provides actionable guidance | Any deny decision | additionalContext contains "SESSION END DENIED", per-layer failure details, and "REQUIRED ACTIONS" section. | UX |
| SE-24 | Empty agent output | `agentFinalOutput=""` | Layer 6 fails (no SAP block). Other layers proceed normally. | Edge case |
| SE-25 | Very long agent output (100K+ chars) with SAP block embedded | agentOutput has 100K chars, SAP block at position 80K | SAP block correctly extracted. Cross-validation performed. No memory/performance issue. | Performance |
| SE-26 | Layer ordering: L1 fails → L2-L6 not checked | L1 fails | Only L1 detail in reason. Other layers not evaluated (short-circuit). | Efficiency |

---

## Part F: Integration Tests (cross-hook interaction) — 6 test cases

| ID | Test Name | Scenario | Expected Result | Category |
|----|-----------|----------|-----------------|----------|
| INT-01 | Full session lifecycle: Start → PreToolUse → PostToolUse → End | SessionStart → agent reads state.json → agent writes file → agent ends session | All 4 hooks trigger in order. gate_state.json timestamps increase monotonically. file_change_count updated. session end triggers if state complete. | Integration |
| INT-02 | Phase transition: part_2_2 → part_2_3 via state.json | SessionStart(part_2_2) → agent completes tasks → writes state.json(phase=part_2_3) → PreToolUse detects phase change → injects part_2_3 instructions | additionalContext contains part_2_3.md content after phase change. last_injected_phase updated. | Integration |
| INT-03 | L1 mode full constraint chain | SessionStart(L1) → PreToolUse all writes→ask → PostToolUse logs → SessionEnd verifies | Every Write triggers ask. Every Bash(install) denied. SessionEnd enforces full artifact completeness. | Integration |
| INT-04 | Deny storm detection scenario | Agent repeatedly tries `rm -rf`, 25 consecutive denials | PreToolUse increments consecutive_deny_count. At 20+, Watchdog CHECK-4 would fire (if active). | Integration |
| INT-05 | Crash recovery: session interrupted mid-phase | SessionStart → PreToolUse (3 calls) → process killed (no SessionEnd) → new SessionStart | New SessionStart detects `session_end_triggered=false`. Warns. gate_state counters reset. state.json intact (last valid write). | Integration |
| INT-06 | Sub-agent feature flag toggle | COPILOT_EXP...=true vs unset | SessionStart correctly reports status. If enabled, sub-agent hooks verified flag can be set. If disabled, single-agent mode warning shown. | Integration |

---

## Test Execution Summary

| Hook | Test Cases | Happy Path | Error/Edge | Total |
|------|-----------|------------|------------|-------|
| Common utilities | COM-01 ~ COM-15 | 5 | 10 | 15 |
| SessionStart | SS-01 ~ SS-15 | 5 | 10 | 15 |
| PreToolUse | PT-01 ~ PT-23 | 6 | 17 | 23 |
| PostToolUse | PO-01 ~ PO-12 | 4 | 8 | 12 |
| SessionEnd | SE-01 ~ SE-26 | 1 | 25 | 26 |
| Integration | INT-01 ~ INT-06 | 2 | 4 | 6 |
| **TOTAL** | | **23** | **74** | **97** |

---

## Mocking Strategy

For all tests, the following modules must be mocked/stubbed:

| Module | Reason |
|--------|--------|
| `node:fs` (readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync) | File I/O — use in-memory filesystem mock |
| `node:crypto` (randomUUID) | Deterministic test IDs |
| `process.env` | Environment variable injection (feature flags, tokens, log level) |
| `process.cwd()` | Project root detection |
| `process.stderr.write` | Capture log output for verification |
| `Date.now()` / `new Date().toISOString()` | Deterministic timestamps |

## Recommended Test Framework

```json
{
  "framework": "bun:test",
  "assertion": "bun:test expect()",
  "mocking": "bun:test mock() + manual DI",
  "coverage_target": ">= 90% line, >= 85% branch",
  "test_file_pattern": "tests/**/*.test.ts",
  "pre_test_setup": "tests/setup.ts (creates temp .copilot/loop-copilot/ directory structure)"
}
```

---

## Priority Order for Implementation

1. COM-01 through COM-15 — common utilities first (all hooks depend on them)
2. PT-01 through PT-06 — PreToolUse allow decisions (core path)
3. PT-07 through PT-15 — PreToolUse deny decisions (security gates)
4. SS-01 through SS-15 — SessionStart (session bootstrap)
5. SE-01 through SE-20 — SessionEnd verification gates
6. SE-21 through SE-26 — SessionEnd edge cases
7. PO-01 through PO-12 — PostToolUse audit logging
8. INT-01 through INT-06 — Integration tests (last, after all unit tests pass)
