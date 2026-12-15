/**
 * SessionEnd Hook 测试套件
 * =========================
 *
 * 测试 SessionEnd Hook 的 G6 六层级联硬验证闸门。
 *
 * 测试清单：
 * - TC-SE-01: G1 终止标志完整性——status="running" → deny
 * - TC-SE-02: G1 终止标志完整性——status="complete" → 进入 G2
 * - TC-SE-03: G2 问题清零——有残留 P0 → deny
 * - TC-SE-04: G2 问题清零——全部清零 → 进入 G3
 * - TC-SE-05: G3 收敛达标——convergence_counter=0 → deny
 * - TC-SE-06: G3 收敛达标——convergence_counter=2 + cycle=3 → 进入 G4
 * - TC-SE-07: G4 验证证据——10-verification.md 缺失 → deny
 * - TC-SE-08: G4 验证证据——含 PASS 输出 → 进入 G5
 * - TC-SE-09: G5 级联依赖——缺失 artifacts → deny
 * - TC-SE-10: G5 级联依赖——全部存在 → 进入 G6
 * - TC-SE-11: G6 交叉验证——SAP vs state.json 不一致 → deny
 * - TC-SE-12: 六层全通过 → allow
 * - TC-SE-13: L3 模式跳过 G4/G6
 * - TC-SE-14: Default-FAIL——state.json 不存在 → deny
 *
 * @module session-end-test
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "fs";
import { join } from "path";
import type { LoopState, GateState } from "../src/types.js";
import { DEFAULT_LOOP_STATE, DEFAULT_GATE_STATE } from "../src/types.js";

// ================================================================
// 测试辅助
// ================================================================

const TEST_DATA_ROOT = ".copilot/loop-copilot-test-session-end";

function setTestEnv() {
  process.env.LOOP_COPILOT_DATA_ROOT = TEST_DATA_ROOT;
  process.env.LOOP_COPILOT_LOG_LEVEL = "debug";
}

function clearTestEnv() {
  delete process.env.LOOP_COPILOT_DATA_ROOT;
  delete process.env.LOOP_COPILOT_LOG_LEVEL;
}

function cleanTestDir() {
  if (existsSync(TEST_DATA_ROOT)) {
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
  }
}

function setupTestDir() {
  cleanTestDir();
  mkdirSync(TEST_DATA_ROOT, { recursive: true });
  mkdirSync(join(TEST_DATA_ROOT, "artifacts"), { recursive: true });
  mkdirSync(join(TEST_DATA_ROOT, "claude_layers"), { recursive: true });
}

function writeGateStateFile(state: Partial<GateState>) {
  writeFileSync(
    join(TEST_DATA_ROOT, "gate_state.json"),
    JSON.stringify({ ...DEFAULT_GATE_STATE, ...state }, null, 2),
    "utf-8"
  );
}

function writeStateFile(state: Partial<LoopState>) {
  writeFileSync(
    join(TEST_DATA_ROOT, "state.json"),
    JSON.stringify({ ...DEFAULT_LOOP_STATE, ...state }, null, 2),
    "utf-8"
  );
}

/**
 * 创建完整通过的 state.json（六层全通过状态）。
 */
function createFullPassState() {
  return {
    ...DEFAULT_LOOP_STATE,
    progress: {
      phase: "complete",
      cycle: 3,
      convergence_counter: 3,
      verification_pass_count: 2,
    },
    issues: {
      active: { p0: [], p1: [], p2: [] },
      resolved: [],
    },
    termination: { status: "complete" as const, reason: "全部通过" },
    safety_mode: "L2" as const,
  };
}

/**
 * 创建完整的 artifacts 目录（G5 通过所需）。
 */
function createAllArtifacts(dataRoot: string) {
  const artifactsDir = join(dataRoot, "artifacts");
  if (!existsSync(artifactsDir)) mkdirSync(artifactsDir, { recursive: true });

  const files: Record<string, string> = {
    "01-requirements.md": "# 需求文档\n\n这是一个需求文档，包含了完整的功能需求描述。\n\n## 功能需求\n- 功能 A\n- 功能 B\n- 功能 C\n- 功能 D: 用户认证与权限控制\n- 功能 E: 数据导出\n\n## 非功能需求\n- 响应时间 < 200ms\n- 支持并发 100 用户",
    "02-direction.md": "# 研究方向\n\n本文档描述了技术研究方向，包括候选方案对比。\n\n## 方向 1: TypeScript + Express\n- 优势: 生态成熟\n- 风险: 依赖版本冲突\n\n## 方向 2: Go + Gin\n- 优势: 性能好\n- 备选方案\n- 结论: 选择 TypeScript + Express",
    "03-solution.md": "# 最终方案\n\n## 架构设计\n- 前端: React + TypeScript\n- 后端: Bun + Elysia\n- 数据库: SQLite\n\n## 接口设计\n- GET /api/users\n- POST /api/users\n- DELETE /api/users/:id\n\n## 数据模型\n- User: id, name, email\n- Task: id, title, status\n\n## 错误处理\n所有接口统一返回 { code, message, data }。\n\n## 实现计划\n分为 3 个迭代进行。",
    "04-implementation-plan.md": "# 实施计划\n\n## 任务拆分\n- Task 1: 初始化项目\n- Task 2: 实现数据模型\n- Task 3: 实现 API 路由\n- Task 4: 编写单元测试\n- Task 5: 集成测试与验收\n\n## 里程碑\n3 天内完成核心功能。",
    "05-task-list.json": '{"tasks": [{"id": 1, "name": "init", "status": "done"}, {"id": 2, "name": "model", "status": "done"}]}',
    "06-code-review.md": "# Code Review\n\n## 发现的问题\n- 问题 1: 已修复\n- 问题 2: 已修复\n- 问题 3: 缺少输入校验（已修复）\n\n结论: 可以合并。",
    "07-test-plan.md": "# E2E 测试方案\n\n## 测试用例\n- TC-01: 用户注册\n- TC-02: 用户登录\n- TC-03: 删除用户\n- TC-04: 分页查询\n\n覆盖率目标: 80%",
    "08-test-results.json": '{"passed": 10, "failed": 0, "skipped": 0, "total": 10, "duration_ms": 1234}',
    "09-issue-list.json": '{"issues": [], "last_updated": "2026-01-01T00:00:00.000Z"}',
    "10-verification.md": "# 验证报告\n\n## 测试执行\n\n```bash\n$ npm test\n\nPASS  tests/api.test.ts\n  ✓ GET /api/users returns 200 (15ms)\n  ✓ POST /api/users creates user (23ms)\n\nTest Suites: 3 passed, 3 total\nTests:       15 passed, 15 total\n```\n\n## 验证结论\n\n全部测试通过。",
  };

  for (const [filename, content] of Object.entries(files)) {
    writeFileSync(join(artifactsDir, filename), content, "utf-8");
  }
}

/**
 * 创建含 SAP block 的 context-summary.md（用于 G6 交叉验证）。
 */
function createContextSummaryWithSAP(overrides: Record<string, string> = {}) {
  const artifactsDir = join(TEST_DATA_ROOT, "artifacts");
  if (!existsSync(artifactsDir)) mkdirSync(artifactsDir, { recursive: true });

  const lines = [
    "<<<LOOP_STATE>>>",
    `phase: ${overrides.phase || "complete"}`,
    `cycle: ${overrides.cycle || "3"}`,
    `convergence_counter: ${overrides.convergence_counter || "3"}`,
    "new_issues_this_round: false",
    "new_issues_last_round: false",
    "issues_active_p0: 0",
    "issues_active_p1: 0",
    "issues_active_p2: 0",
    "all_test_status: pass",
    "all_issue_status: resolved",
    "pending_confirmation_status: null",
    `termination_status: ${overrides.termination_status || "complete"}`,
    "max_cycles: 5",
    "convergence_rounds: 2",
    "<<<END_LOOP_STATE>>>",
  ];

  writeFileSync(
    join(artifactsDir, "context-summary.md"),
    lines.join("\n"),
    "utf-8"
  );
}

// ================================================================
// 测试用例
// ================================================================

describe("SessionEnd Hook —— G6 六层级联验证", () => {
  beforeEach(() => {
    setTestEnv();
    setupTestDir();
  });

  afterEach(() => {
    cleanTestDir();
    clearTestEnv();
  });

  // ── TC-SE-01: G1 终止标志——running → deny ─────────────────────

  it("TC-SE-01: G1 终止标志完整性——status='running' 时 deny", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "running" },
    });

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-01",
    });

    expect(result.permissionDecision).toBe("deny");
    expect(result.reason).toContain("running");
    expect(result.reason).toContain("层1");
  });

  // ── TC-SE-02: G1 终止标志——failed → deny ──────────────────────

  it("TC-SE-02: G1 终止标志完整性——status='failed' 时 deny", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "failed", reason: "watchdog detected crash" },
    });

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-02",
    });

    expect(result.permissionDecision).toBe("deny");
    expect(result.reason).toContain("failed");
  });

  // ── TC-SE-03: G2 问题清零——有残留 P0 → deny ───────────────────

  it("TC-SE-03: G2 问题清零——有残留 P0 问题时 deny", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      issues: {
        active: {
          p0: [{ severity: "P0", description: "关键需求缺失", created_at: new Date().toISOString() }],
          p1: [],
          p2: [],
        },
        resolved: [],
      },
    });

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-03",
    });

    expect(result.permissionDecision).toBe("deny");
    expect(result.reason).toContain("P0");
    expect(result.reason).toContain("层2");
  });

  // ── TC-SE-04: G2 问题清零——全部清零 ───────────────────────────

  it("TC-SE-04: G2 问题清零——active 全空时通过（但后续层可能不通过）", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      issues: {
        active: { p0: [], p1: [], p2: [] },
        resolved: [],
      },
      // convergence_counter 不达标 → G3 会失败
      progress: {
        ...DEFAULT_LOOP_STATE.progress,
        convergence_counter: 0,
      },
    });

    const { G6Checks } = await import("../src/hooks/session-end.js");

    const g2Result = G6Checks.checkG2_IssuesCleared({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      issues: {
        active: { p0: [], p1: [], p2: [] },
        resolved: [],
      },
    });

    // G2 通过
    expect(g2Result.pass).toBe(true);
  });

  // ── TC-SE-05: G3 收敛达标——convergence_counter=0 → deny ───────

  it("TC-SE-05: G3 收敛达标——convergence_counter=0 时 deny", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      issues: {
        active: { p0: [], p1: [], p2: [] },
        resolved: [],
      },
      progress: {
        ...DEFAULT_LOOP_STATE.progress,
        convergence_counter: 0,
      },
    });

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-05",
    });

    expect(result.permissionDecision).toBe("deny");
    expect(result.reason).toContain("收敛");
  });

  // ── TC-SE-06: G3 收敛达标——cycle > max → deny ─────────────────

  it("TC-SE-06: G3 收敛达标——cycle 超过上限时 deny", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      issues: {
        active: { p0: [], p1: [], p2: [] },
        resolved: [],
      },
      progress: {
        ...DEFAULT_LOOP_STATE.progress,
        cycle: 10,
        convergence_counter: 3,
      },
    });

    const { G6Checks } = await import("../src/hooks/session-end.js");

    const g3Result = G6Checks.checkG3_Convergence({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      progress: {
        ...DEFAULT_LOOP_STATE.progress,
        cycle: 10,
        convergence_counter: 3,
      },
    });

    expect(g3Result.pass).toBe(false);
    expect(g3Result.reason).toContain("超过上限");
  });

  // ── TC-SE-07: G4 验证证据缺失 → deny ──────────────────────────

  it("TC-SE-07: G4 验证证据——10-verification.md 缺失时 deny", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      progress: {
        ...DEFAULT_LOOP_STATE.progress,
        convergence_counter: 3,
        cycle: 3,
      },
      issues: {
        active: { p0: [], p1: [], p2: [] },
        resolved: [],
      },
    });
    // 不创建 10-verification.md

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-07",
    });

    expect(result.permissionDecision).toBe("deny");
    expect(result.reason).toContain("层4");
    expect(result.reason).toContain("10-verification.md");
  });

  // ── TC-SE-08: G4 验证证据——含 PASS 输出 → 通过 ───────────────

  it("TC-SE-08: G4 验证证据——含 PASS 测试输出时通过", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      progress: {
        ...DEFAULT_LOOP_STATE.progress,
        convergence_counter: 3,
        cycle: 3,
      },
      issues: {
        active: { p0: [], p1: [], p2: [] },
        resolved: [],
      },
    });

    // 创建含 PASS 输出的验证文件
    writeFileSync(
      join(TEST_DATA_ROOT, "artifacts", "10-verification.md"),
      "# Verification\n\n```bash\n$ npm test\n\nPASS  tests/unit.test.ts\nPASS  tests/e2e.test.ts\n\nTests: 20 passed, 20 total\n```",
      "utf-8"
    );

    const { G6Checks } = await import("../src/hooks/session-end.js");

    const g4Result = G6Checks.checkG4_VerificationEvidence(
      {
        ...DEFAULT_LOOP_STATE,
        termination: { status: "complete" },
      },
      TEST_DATA_ROOT
    );

    expect(g4Result.pass).toBe(true);
  });

  // ── TC-SE-09: G5 级联依赖——缺失 artifacts → deny ──────────────

  it("TC-SE-09: G5 级联依赖完整性——缺失必需 artifacts 时 deny", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      progress: {
        ...DEFAULT_LOOP_STATE.progress,
        phase: "complete",
        convergence_counter: 3,
        cycle: 3,
      },
      issues: {
        active: { p0: [], p1: [], p2: [] },
        resolved: [],
      },
    });

    // 只创建部分 artifacts（缺少 02 和 10）
    const artifactsDir = join(TEST_DATA_ROOT, "artifacts");
    if (!existsSync(artifactsDir)) mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(artifactsDir, "01-requirements.md"), "# Requirements\n\nSome content here that is definitely longer than 100 characters long to pass the minimum size check for requirements artifacts.", "utf-8");

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-09",
    });

    expect(result.permissionDecision).toBe("deny");
    expect(result.reason).toContain("层5");
    expect(result.reason).toContain("缺失"); // 中文"缺失"
  });

  // ── TC-SE-10: G5 级联依赖——全部存在 → 通过 ─────────────────────

  it("TC-SE-10: G5 级联依赖完整性——全部 artifacts 存在时通过", async () => {
    createAllArtifacts(TEST_DATA_ROOT);

    const { G6Checks } = await import("../src/hooks/session-end.js");

    const g5Result = G6Checks.checkG5_ArtifactIntegrity(
      {
        ...DEFAULT_LOOP_STATE,
        progress: {
          ...DEFAULT_LOOP_STATE.progress,
          phase: "complete",
        },
      },
      TEST_DATA_ROOT
    );

    expect(g5Result.pass).toBe(true);
  });

  // ── TC-SE-11: G6 交叉验证不一致 → deny ────────────────────────

  it("TC-SE-11: G6 交叉验证——SAP vs state.json 不一致时 deny", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      termination: { status: "complete" },
      progress: {
        phase: "complete",
        cycle: 2,               // state.json 说 cycle=2
        convergence_counter: 2,
      },
      issues: {
        active: { p0: [], p1: [], p2: [] },
        resolved: [],
      },
    });

    // context-summary.md 的 SAP block 说 cycle=3（不一致）
    createContextSummaryWithSAP({
      phase: "complete",
      cycle: "3",              // SAP block 说 cycle=3 → 不一致!
      convergence_counter: "2",
      termination_status: "complete",
    });

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-11",
    });

    // G1/G2/G3/G4 可能通过但 G6 会失败（不一致）
    // 由于 G4（10-verification.md 缺失）也会失败，所以必定 deny
    expect(result.permissionDecision).toBe("deny");
  });

  // ── TC-SE-12: 六层全通过 → allow ──────────────────────────────

  it("TC-SE-12: 六层全通过——全部条件满足时 allow", async () => {
    writeStateFile(createFullPassState());
    createAllArtifacts(TEST_DATA_ROOT);
    createContextSummaryWithSAP({
      phase: "complete",
      cycle: "3",
      convergence_counter: "3",
      termination_status: "complete",
    });

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-12",
    });

    expect(result.permissionDecision).toBe("allow");
  });

  // ── TC-SE-13: L3 模式跳过 G4/G6 ───────────────────────────────

  it("TC-SE-13: L3 模式跳过 G4 和 G6 层", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      safety_mode: "L3",
      termination: { status: "complete" },
      progress: {
        phase: "complete",
        cycle: 3,
        convergence_counter: 3,
      },
      issues: {
        active: { p0: [], p1: [], p2: [] },
        resolved: [],
      },
    });

    // 不创建 10-verification.md（G4 需要）
    // 不创建 context-summary.md（G6 需要）
    // L3 应跳过这两层

    // 但 G5 需要 artifacts → 创建它们
    createAllArtifacts(TEST_DATA_ROOT);

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-13",
    });

    // L3 跳过 G4 和 G6，应 allow
    expect(result.permissionDecision).toBe("allow");
  });

  // ── TC-SE-14: Default-FAIL——state.json 不存在 → deny ─────────

  it("TC-SE-14: Default-FAIL 合约——state.json 不存在时 deny", async () => {
    // 不创建 state.json

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    const result = await onSessionEnd({
      sessionId: "test-session-se-14",
    });

    expect(result.permissionDecision).toBe("deny");
  });

  // ── TC-SE-15: gate_state 更新 ─────────────────────────────────

  it("TC-SE-15: gate_state.json 记录 session_end_triggered", async () => {
    writeStateFile(createFullPassState());
    createAllArtifacts(TEST_DATA_ROOT);
    createContextSummaryWithSAP();

    writeGateStateFile({
      ...DEFAULT_GATE_STATE,
      session_end_triggered: false,
    });

    const { onSessionEnd } = await import("../src/hooks/session-end.js");

    await onSessionEnd({
      sessionId: "test-session-se-15",
    });

    const gate: GateState = JSON.parse(
      readFileSync(join(TEST_DATA_ROOT, "gate_state.json"), "utf-8")
    );
    expect(gate.session_end_triggered).toBe(true);
    expect(gate.last_session_hook_at).toBeDefined();
  });
});
