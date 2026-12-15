/**
 * StateMachine 单元测试
 *
 * 测试 LoopState 状态机核心操作：
 *   - 读写 state.json（原子协议）
 *   - Phase 转换合法性校验
 *   - Issue 增删查
 *   - 收敛计数器与终止判定（4+1 模型）
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { StateMachine } from "../src/state-machine.js";
import type { LoopState, Issue } from "../src/types.js";

const TEST_DATA_ROOT = join(process.cwd(), ".test-state-machine-tmp");

function makeConfig(overrides?: Partial<{ maxCycles: number; convergenceRounds: number }>) {
  return {
    dataRoot: TEST_DATA_ROOT,
    maxCycles: overrides?.maxCycles ?? 5,
    convergenceRounds: overrides?.convergenceRounds ?? 2,
  };
}

function makeIssue(severity: "P0" | "P1" | "P2", id?: string): Issue {
  return {
    severity,
    description: `Test ${severity} issue`,
    phase: "part_2_2",
    created_at: new Date().toISOString() + (id ?? ""),
    new_this_round: true,
  };
}

describe("StateMachine", () => {
  beforeEach(() => {
    if (existsSync(TEST_DATA_ROOT)) rmSync(TEST_DATA_ROOT, { recursive: true });
    mkdirSync(TEST_DATA_ROOT, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(TEST_DATA_ROOT)) rmSync(TEST_DATA_ROOT, { recursive: true });
  });

  // ── 读写 ─────────────────────────────────────────────────

  describe("readState / writeState", () => {
    it("should return default state when state.json does not exist", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      expect(state.progress.phase).toBeDefined();
      expect(state.termination.status).toBe("running");
    });

    it("should write and read back state", () => {
      const sm = new StateMachine(makeConfig());
      const original = sm.readState();
      original.user_goal = "Test goal";
      sm.writeState(original);

      const reloaded = sm.readState();
      expect(reloaded.user_goal).toBe("Test goal");
    });

    it("should persist updated_at on every write", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      const firstUpdate = state.progress.updated_at;

      sm.writeState(state);
      const reloaded = sm.readState();
      expect(reloaded.progress.updated_at).not.toBe(firstUpdate);
    });

    it("should return isolated default state (no shared DEFAULT_LOOP_STATE pollution)", () => {
      const sm = new StateMachine(makeConfig());
      const first = sm.readState();
      first.progress.cycle = 99;
      first.issues.active.p0.push(makeIssue("P0"));
      first.termination.status = "complete";

      const second = sm.readState();
      expect(second.progress.cycle).toBe(1);
      expect(second.issues.active.p0).toEqual([]);
      expect(second.termination.status).toBe("running");
    });
  });

  // ── Phase 转换 ─────────────────────────────────────────

  describe("transition", () => {
    it("should advance to next phase (+1)", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      state.progress.phase = "part_1_1";

      sm.transition(state, "part_1_2");
      expect(state.progress.phase).toBe("part_1_2");
    });

    it("should reject skipping phases", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      state.progress.phase = "part_1_1";

      expect(() => sm.transition(state, "part_1_3")).toThrow();
    });

    it("should allow routing as fallback from any phase", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      state.progress.phase = "part_2_4";

      sm.transition(state, "routing");
      expect(state.progress.phase).toBe("routing");
    });
  });

  describe("advancePhase", () => {
    it("should advance to the next sequential phase", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      state.progress.phase = "part_1_1";

      sm.advancePhase(state);
      expect(state.progress.phase).toBe("part_1_2");
    });

    it("should mark complete when reaching end of sequence", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      state.progress.phase = "routing";

      sm.advancePhase(state);
      expect(state.termination.status).toBe("complete");
    });
  });

  // ── Issue 管理 ──────────────────────────────────────────

  describe("Issue management", () => {
    it("should add issue and reset convergence", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      state.progress.convergence_counter = 5;

      sm.addIssue(state, makeIssue("P0"));
      expect(state.issues.active.p0.length).toBe(1);
      expect(state.progress.convergence_counter).toBe(0);
    });

    it("should resolve issue by moving to resolved list", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      const issue = makeIssue("P1", "test-1");
      sm.addIssue(state, issue);

      sm.resolveIssue(state, issue.created_at);
      expect(state.issues.active.p1.length).toBe(0);
      expect(state.issues.resolved.length).toBe(1);
    });

    it("hasActiveIssues should detect active issues", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      expect(sm.hasActiveIssues(state)).toBe(false);

      sm.addIssue(state, makeIssue("P2"));
      expect(sm.hasActiveIssues(state)).toBe(true);
    });
  });

  // ── 收敛与终止 ──────────────────────────────────────────

  describe("convergence and termination", () => {
    it("should detect convergence when counter meets threshold", () => {
      const sm = new StateMachine(makeConfig({ convergenceRounds: 2 }));
      const state = sm.readState();
      state.progress.convergence_counter = 2;
      expect(sm.isConverged(state)).toBe(true);
    });

    it("should not be converged below threshold", () => {
      const sm = new StateMachine(makeConfig({ convergenceRounds: 3 }));
      const state = sm.readState();
      state.progress.convergence_counter = 2;
      expect(sm.isConverged(state)).toBe(false);
    });

    it("should detect max cycles exceeded", () => {
      const sm = new StateMachine(makeConfig({ maxCycles: 3 }));
      const state = sm.readState();
      state.progress.cycle = 4;
      expect(sm.isMaxCyclesExceeded(state)).toBe(true);
    });

    it("should evaluate termination as complete when converged + no issues", () => {
      const sm = new StateMachine(makeConfig({ convergenceRounds: 1 }));
      const state = sm.readState();
      state.progress.convergence_counter = 1;
      const result = sm.evaluateTermination(state);
      expect(result).toBe("complete");
    });

    it("should evaluate termination as timeout when max cycles exceeded", () => {
      const sm = new StateMachine(makeConfig({ maxCycles: 2 }));
      const state = sm.readState();
      state.progress.cycle = 3;
      const result = sm.evaluateTermination(state);
      expect(result).toBe("timeout");
    });

    it("should reject markComplete with active P0 issues", () => {
      const sm = new StateMachine(makeConfig({ convergenceRounds: 1 }));
      const state = sm.readState();
      state.progress.convergence_counter = 1;
      sm.addIssue(state, makeIssue("P0"));
      expect(() => sm.markComplete(state)).toThrow();
    });

    it("should reject markComplete without convergence", () => {
      const sm = new StateMachine(makeConfig({ convergenceRounds: 3 }));
      const state = sm.readState();
      state.progress.convergence_counter = 1;
      expect(() => sm.markComplete(state)).toThrow();
    });

    it("markComplete should succeed with no P0 and convergence met", () => {
      const sm = new StateMachine(makeConfig({ convergenceRounds: 1 }));
      const state = sm.readState();
      state.progress.convergence_counter = 1;
      sm.markComplete(state, "Done");
      expect(state.termination.status).toBe("complete");
      expect(state.termination.reason).toBe("Done");
    });

    it("markFailed should set status and reason", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      sm.markFailed(state, "Unrecoverable error");
      expect(state.termination.status).toBe("failed");
      expect(state.termination.reason).toBe("Unrecoverable error");
    });

    it("markPaused should set paused status", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.readState();
      sm.markPaused(state, "User requested pause");
      expect(state.termination.status).toBe("paused");
    });
  });

  // ── 初始化 ──────────────────────────────────────────────

  describe("initialize", () => {
    it("should create state.json with goal and safety mode", () => {
      const sm = new StateMachine(makeConfig());
      const state = sm.initialize("Build a CLI tool", "L1");
      expect(state.user_goal).toBe("Build a CLI tool");
      expect(state.safety_mode).toBe("L1");
      expect(state.progress.started_at).toBeDefined();
    });
  });
});
