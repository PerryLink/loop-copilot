/**
 * SAP Parser 单元测试
 *
 * 测试 <<<LOOP_STATE>>> block 解析器的全部功能：
 *   - Claude XML 格式解析
 *   - GPT JSON 格式解析
 *   - 纯 JSON 回退解析
 *   - 格式错误容错
 *   - 终止与路由判定
 */

import { describe, it, expect } from "bun:test";
import {
  parseSAPBlock,
  DEFAULT_SAP_STATE,
  formatSAPBlock,
  evaluateTermination,
  evaluateRoute,
  extractAllSAPBlocks,
  validateSAPState,
} from "../src/state/sap-parser.js";

// ── 多行 XML 格式 ────────────────────────────────────────

describe("parseSAPBlock — Claude XML format", () => {
  it("should parse a complete SAP block", () => {
    const output = [
      "Here is my analysis.",
      "<<<LOOP_STATE>>>",
      "phase: part_2_8",
      "cycle: 3",
      "convergence_counter: 2",
      "new_issues_this_round: false",
      "new_issues_last_round: false",
      "issues_active_p0: 0",
      "issues_active_p1: 0",
      "issues_active_p2: 0",
      "all_test_status: pass",
      "all_issue_status: resolved",
      "pending_confirmation_status: null",
      "termination_status: complete",
      "max_cycles: 5",
      "convergence_rounds: 2",
      "<<<END_LOOP_STATE>>>",
      "Done.",
    ].join("\n");

    const result = parseSAPBlock(output);
    expect(result.phase).toBe("part_2_8");
    expect(result.cycle).toBe(3);
    expect(result.convergence_counter).toBe(2);
    expect(result.new_issues_this_round).toBe(false);
    expect(result.termination_status).toBe("complete");
  });

  it("should parse a block with active issues", () => {
    const output = [
      "<<<LOOP_STATE>>>",
      "phase: part_2_2",
      "cycle: 1",
      "convergence_counter: 0",
      "new_issues_this_round: true",
      "new_issues_last_round: false",
      "issues_active_p0: 2",
      "issues_active_p1: 1",
      "issues_active_p2: 3",
      "all_test_status: fail",
      "all_issue_status: unresolved",
      "pending_confirmation_status: p0_requires_attention",
      "termination_status: running",
      "max_cycles: 5",
      "convergence_rounds: 2",
      "<<<END_LOOP_STATE>>>",
    ].join("\n");

    const result = parseSAPBlock(output);
    expect(result.issues_active_p0).toBe(2);
    expect(result.issues_active_p1).toBe(1);
    expect(result.issues_active_p2).toBe(3);
    expect(result.all_test_status).toBe("fail");
    expect(result.termination_status).toBe("running");
  });

  it("should return default state for empty output", () => {
    const result = parseSAPBlock("");
    expect(result.phase).toBe(DEFAULT_SAP_STATE.phase);
  });

  it("should return default state when no SAP block found", () => {
    const result = parseSAPBlock("Just some plain text without any state block.");
    expect(result.phase).toBe("unknown");
  });

  it("should parse block with boolean true values", () => {
    const output = [
      "<<<LOOP_STATE>>>",
      "new_issues_this_round: true",
      "new_issues_last_round: true",
      "<<<END_LOOP_STATE>>>",
    ].join("\n");

    const result = parseSAPBlock(output);
    expect(result.new_issues_this_round).toBe(true);
    expect(result.new_issues_last_round).toBe(true);
  });

  it("should handle missing optional fields with defaults", () => {
    const output = [
      "<<<LOOP_STATE>>>",
      "phase: part_1_1",
      "cycle: 1",
      "<<<END_LOOP_STATE>>>",
    ].join("\n");

    const result = parseSAPBlock(output);
    expect(result.phase).toBe("part_1_1");
    expect(result.cycle).toBe(1);
    expect(result.convergence_counter).toBe(DEFAULT_SAP_STATE.convergence_counter);
  });
});

// ── GPT JSON 格式 ────────────────────────────────────────

describe("parseSAPBlock — GPT / JSON format", () => {
  it("should parse JSON format with [LOOP_STATE] markers", () => {
    const state = {
      phase: "part_2_8",
      cycle: 4,
      convergence_counter: 2,
      new_issues_this_round: false,
      new_issues_last_round: false,
      issues_active_p0: 0,
      issues_active_p1: 0,
      issues_active_p2: 0,
      all_test_status: "pass",
      all_issue_status: "resolved",
      pending_confirmation_status: null,
      termination_status: "complete",
      max_cycles: 5,
      convergence_rounds: 2,
    };
    const output = `Here is state:\n[LOOP_STATE]\n${JSON.stringify(state)}\n[/LOOP_STATE]`;

    const result = parseSAPBlock(output);
    expect(result.phase).toBe("part_2_8");
    expect(result.cycle).toBe(4);
    expect(result.termination_status).toBe("complete");
  });

  it("should parse raw JSON line as fallback", () => {
    const state = {
      phase: "part_2_6",
      cycle: 2,
      convergence_counter: 0,
      new_issues_this_round: true,
      new_issues_last_round: false,
      issues_active_p0: 1,
      issues_active_p1: 0,
      issues_active_p2: 0,
      all_test_status: "fail",
      all_issue_status: "unresolved",
      pending_confirmation_status: null,
      termination_status: "running",
      max_cycles: 5,
      convergence_rounds: 2,
    };
    const output = `Some text before\n${JSON.stringify(state)}\nSome text after`;

    const result = parseSAPBlock(output);
    expect(result.phase).toBe("part_2_6");
    expect(result.issues_active_p0).toBe(1);
  });
});

// ── 终止判定 ─────────────────────────────────────────────

describe("evaluateTermination", () => {
  it("should report canTerminate=true when conditions met", () => {
    const state = {
      ...DEFAULT_SAP_STATE,
      issues_active_p0: 0,
      issues_active_p1: 0,
      issues_active_p2: 0,
      convergence_counter: 2,
      convergence_rounds: 2,
      cycle: 3,
      max_cycles: 5,
    };
    const verdict = evaluateTermination(state);
    expect(verdict.canTerminate).toBe(true);
  });

  it("should report canTerminate=false when issues remain", () => {
    const state = {
      ...DEFAULT_SAP_STATE,
      issues_active_p0: 1,
      convergence_counter: 2,
    };
    const verdict = evaluateTermination(state);
    expect(verdict.canTerminate).toBe(false);
    expect(verdict.unmetConditions.some(c => c.includes("问题未清零"))).toBe(true);
  });

  it("should report canTerminate=false when not converged", () => {
    const state = {
      ...DEFAULT_SAP_STATE,
      convergence_counter: 0,
      convergence_rounds: 2,
    };
    const verdict = evaluateTermination(state);
    expect(verdict.canTerminate).toBe(false);
  });

  it("should detect max_cycles exceeded", () => {
    const state = {
      ...DEFAULT_SAP_STATE,
      cycle: 6,
      max_cycles: 5,
    };
    const verdict = evaluateTermination(state);
    expect(verdict.unmetConditions.some(c => c.includes("轮次超限"))).toBe(true);
  });
});

// ── 路由判定 ─────────────────────────────────────────────

describe("evaluateRoute", () => {
  it("should route to part_1_1 when P0 issues exist", () => {
    const state = { ...DEFAULT_SAP_STATE, issues_active_p0: 2 };
    const route = evaluateRoute(state);
    expect(route.direction).toBe("part_1_1");
    expect(route.incrementCycle).toBe(true);
  });

  it("should route to part_2_2 when P1 issues exist", () => {
    const state = { ...DEFAULT_SAP_STATE, issues_active_p1: 1 };
    const route = evaluateRoute(state);
    expect(route.direction).toBe("part_2_2");
  });

  it("should route to part_2_2 when P2 issues exist", () => {
    const state = { ...DEFAULT_SAP_STATE, issues_active_p2: 1 };
    const route = evaluateRoute(state);
    expect(route.direction).toBe("part_2_2");
  });

  it("should route to complete when converged with no issues", () => {
    const state = {
      ...DEFAULT_SAP_STATE,
      convergence_counter: 2,
      convergence_rounds: 2,
      issues_active_p0: 0,
      issues_active_p1: 0,
      issues_active_p2: 0,
    };
    const route = evaluateRoute(state);
    expect(route.direction).toBe("complete");
  });

  it("should route to part_2_8 when not converged but no issues", () => {
    const state = {
      ...DEFAULT_SAP_STATE,
      convergence_counter: 1,
      convergence_rounds: 2,
      issues_active_p0: 0,
      issues_active_p1: 0,
      issues_active_p2: 0,
    };
    const route = evaluateRoute(state);
    expect(route.direction).toBe("part_2_8");
  });
});

// ── formatSAPBlock ────────────────────────────────────────

describe("formatSAPBlock", () => {
  it("should format in Claude style by default", () => {
    const state = { ...DEFAULT_SAP_STATE, phase: "part_2_8", cycle: 3, termination_status: "complete" };
    const formatted = formatSAPBlock(state);
    expect(formatted).toContain("<<<LOOP_STATE>>>");
    expect(formatted).toContain("<<<END_LOOP_STATE>>>");
    expect(formatted).toContain("phase: part_2_8");
    expect(formatted).toContain("cycle: 3");
    expect(formatted).toContain("termination_status: complete");
  });

  it("should format in GPT style", () => {
    const state = { ...DEFAULT_SAP_STATE, phase: "part_2_6", cycle: 2 };
    const formatted = formatSAPBlock(state, "gpt");
    expect(formatted).toContain("[LOOP_STATE]");
    expect(formatted).toContain("[/LOOP_STATE]");
  });

  it("should format in generic JSON style", () => {
    const state = { ...DEFAULT_SAP_STATE, phase: "complete", cycle: 5 };
    const formatted = formatSAPBlock(state, "generic");
    const parsed = JSON.parse(formatted);
    expect(parsed.phase).toBe("complete");
    expect(parsed.cycle).toBe(5);
  });
});

// ── extractAllSAPBlocks ──────────────────────────────────

describe("extractAllSAPBlocks", () => {
  it("should extract XML SAP blocks", () => {
    const text = [
      "<<<LOOP_STATE>>>",
      "phase: part_1_1",
      "cycle: 1",
      "<<<END_LOOP_STATE>>>",
      "some text",
      "<<<LOOP_STATE>>>",
      "phase: part_1_2",
      "cycle: 2",
      "<<<END_LOOP_STATE>>>",
    ].join("\n");

    const blocks = extractAllSAPBlocks(text);
    expect(blocks.length).toBe(2);
  });

  it("should return empty array when no blocks present", () => {
    expect(extractAllSAPBlocks("plain text")).toEqual([]);
  });
});

// ── validateSAPState ─────────────────────────────────────

describe("validateSAPState", () => {
  it("should pass a valid state", () => {
    const result = validateSAPState({
      ...DEFAULT_SAP_STATE,
      phase: "part_2_8",
      cycle: 3,
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("should fail on 'unknown' phase", () => {
    const result = validateSAPState({
      ...DEFAULT_SAP_STATE,
      phase: "unknown",
    });
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("phase"))).toBe(true);
  });

  it("should fail on negative issue counts", () => {
    const result = validateSAPState({
      ...DEFAULT_SAP_STATE,
      issues_active_p1: -1,
    });
    expect(result.valid).toBe(false);
  });
});
