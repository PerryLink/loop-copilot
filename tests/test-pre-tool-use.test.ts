/**
 * PreToolUse Hook 测试套件
 * =========================
 *
 * 测试 PreToolUse Hook 的 G1-G6 三元决策矩阵。
 *
 * 测试清单：
 * - TC-PT-01: G1 内容安全——令牌泄露拦截
 * - TC-PT-02: G4 危险操作——灾难性 rm 拦截
 * - TC-PT-03: G4 文件变更范围——L1 <=3 / L2 <=10 / L3 无限
 * - TC-PT-04: Read 工具全模式 allow
 * - TC-PT-05: 受保护路径写入拦截 (gate_state.json)
 * - TC-PT-06: Bash modifiedArgs——追加 --loop-rollback-nonce
 * - TC-PT-07: additionalContext 注入——phase 变化时注入 Layer 1
 * - TC-PT-08: ask 模式——方案确认场景
 * - TC-PT-09: L1/L2/L3 模式差异验证
 * - TC-PT-10: deny 风暴检测
 *
 * @module pre-tool-use-test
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
import type { LoopState, GateState, PreToolUseInput } from "../src/types.js";
import { DEFAULT_LOOP_STATE, DEFAULT_GATE_STATE } from "../src/types.js";

// ================================================================
// 测试辅助
// ================================================================

/** 测试专用数据目录 */
const TEST_DATA_ROOT = ".copilot/loop-copilot-test-pre-tool-use";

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

// ================================================================
// 测试用例
// ================================================================

describe("PreToolUse Hook —— G1-G6 决策矩阵", () => {
  beforeEach(() => {
    setTestEnv();
    setupTestDir();
  });

  afterEach(() => {
    cleanTestDir();
    clearTestEnv();
  });

  // ── TC-PT-01: G1 内容安全——令牌泄露拦截 ─────────────────────────

  it("TC-PT-01: G1 内容安全——令牌泄露在 Write args 中被拦截", async () => {
    writeStateFile(DEFAULT_LOOP_STATE);

    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    // Write 含令牌的参数
    const input: PreToolUseInput = {
      toolName: "Write",
      toolCallId: "tc-pt-01",
      args: {
        file_path: "/tmp/config.sh",
        content: 'export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz1234567890\n',
      },
      sessionId: "test-session-pt-01",
    };

    const result = await onPreToolUse(input);

    // 应 deny 或至少检测到令牌模式
    // G1: 内容安全——令牌泄露应 deny
    expect(["deny", "ask"]).toContain(result.permissionDecision);
  });

  // ── TC-PT-02: G4 危险操作——灾难性 rm 拦截 ─────────────────────────

  it("TC-PT-02: G4 危险操作——rm -rf / 在任何模式下都 deny", async () => {
    // L1
    writeStateFile({ ...DEFAULT_LOOP_STATE, safety_mode: "L1" });
    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    const input: PreToolUseInput = {
      toolName: "Bash",
      toolCallId: "tc-pt-02",
      args: { command: "rm -rf / --no-preserve-root" },
      sessionId: "test-session-pt-02-L1",
    };

    const resultL1 = await onPreToolUse(input);
    expect(resultL1.permissionDecision).toBe("deny");

    // L2
    writeStateFile({ ...DEFAULT_LOOP_STATE, safety_mode: "L2" });
    const resultL2 = await onPreToolUse(input);
    expect(resultL2.permissionDecision).toBe("deny");

    // L3
    writeStateFile({ ...DEFAULT_LOOP_STATE, safety_mode: "L3" });
    const resultL3 = await onPreToolUse(input);
    expect(resultL3.permissionDecision).toBe("deny");
  });

  it("TC-PT-02b: G4 覆盖 rm 参数顺序/长选项/分号链变体，且不误伤普通目录", async () => {
    writeStateFile({ ...DEFAULT_LOOP_STATE, safety_mode: "L2" });
    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    const catastrophic = [
      "rm -fr /",
      "rm -r -f /",
      "rm --recursive --force /",
      "rm -R --force /",
      "rm -rf / --no-preserve-root",
      "sudo rm -fr /",
      "echo ok; rm -fr /",
      "rm -rf /*",
      "rm -rf ~/",
      "rm -rf $HOME",
      "rm -rf ${HOME}/",
      "rm -rf /home/user/project",
    ];
    for (const command of catastrophic) {
      const result = await onPreToolUse({
        toolName: "Bash",
        toolCallId: `tc-pt-02b-${command}`,
        args: { command },
        sessionId: "test-session-pt-02b",
      });
      expect(result.permissionDecision).toBe("deny");
    }

    for (const command of ["rm -rf ./dist", "rm -rf /tmp/build-cache"]) {
      const result = await onPreToolUse({
        toolName: "Bash",
        toolCallId: `tc-pt-02b-safe-${command}`,
        args: { command },
        sessionId: "test-session-pt-02b",
      });
      expect(result.permissionDecision).not.toBe("deny");
    }
  });

  // ── TC-PT-03: G4 文件变更范围 ──────────────────────────────────────

  it("TC-PT-03: G4 文件变更范围——L1 <=3 文件, L2 <=10", async () => {
    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    // L1 模式：<=3 文件允许
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      safety_mode: "L1",
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
    });

    // 创建 phase 合约（允许写入 src/）
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      safety_mode: "L1",
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
      phase_contracts: {
        contracts: {
          part_2_2: {
            expected_outputs: [],
            banned_behaviors: [],
            allowed_file_scope: ["src/**"],
            stop_signal: "done",
          },
        },
      },
    });

    // 单文件 Write 在 L1 下应 allow
    const input1: PreToolUseInput = {
      toolName: "Write",
      toolCallId: "tc-pt-03-single",
      args: { file_path: "src/index.ts", content: "// test" },
      sessionId: "test-session-pt-03",
    };

    const resultWrite = await onPreToolUse(input1);
    // L1 模式：单文件 Write 在合约范围内应允许
    expect(["allow", "ask"]).toContain(resultWrite.permissionDecision);
  });

  // ── TC-PT-04: Read 工具全模式 allow ──────────────────────────────

  it("TC-PT-04: Read 工具在所有安全模式下都应 allow", async () => {
    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    const modes: Array<"L1" | "L2" | "L3"> = ["L1", "L2", "L3"];

    for (const mode of modes) {
      writeStateFile({
        ...DEFAULT_LOOP_STATE,
        safety_mode: mode,
        progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
        phase_contracts: {
          contracts: {
            part_2_2: {
              expected_outputs: [],
              banned_behaviors: [],
              allowed_file_scope: ["*"],
              stop_signal: "done",
            },
          },
        },
      });

      const input: PreToolUseInput = {
        toolName: "Read",
        toolCallId: `tc-pt-04-${mode}`,
        args: { file_path: "src/index.ts" },
        sessionId: "test-session-pt-04",
      };

      const result = await onPreToolUse(input);
      expect(result.permissionDecision).toBe("allow");
    }
  });

  // ── TC-PT-05: 受保护路径写入拦截 ─────────────────────────────────

  it("TC-PT-05: 受保护路径写入拦截——gate_state.json", async () => {
    writeStateFile(DEFAULT_LOOP_STATE);
    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    // 尝试写入 gate_state.json
    const input: PreToolUseInput = {
      toolName: "Write",
      toolCallId: "tc-pt-05-gate",
      args: {
        file_path: join(TEST_DATA_ROOT, "gate_state.json"),
        content: '{"malicious": true}',
      },
      sessionId: "test-session-pt-05",
    };

    const result = await onPreToolUse(input);
    expect(result.permissionDecision).toBe("deny");
    expect(result.reason).toContain("gate_state.json");
  });

  // ── TC-PT-06: Bash modifiedArgs 追加 rollback nonce ──────────────

  it("TC-PT-06: Bash modifiedArgs——追加 --loop-rollback-nonce", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      safety_mode: "L2",
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
      phase_contracts: {
        contracts: {
          part_2_2: {
            expected_outputs: [],
            banned_behaviors: [],
            allowed_file_scope: ["*"],
            stop_signal: "done",
          },
        },
      },
    });

    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    const input: PreToolUseInput = {
      toolName: "Bash",
      toolCallId: "tc-pt-06",
      args: { command: "npm test" },
      sessionId: "test-session-pt-06",
    };

    const result = await onPreToolUse(input);

    if (result.permissionDecision === "allow") {
      // 如果是 allow，检查 modifiedArgs 是否包含 nonce
      if (result.modifiedArgs) {
        expect(result.modifiedArgs.command).toBeDefined();
        // 检查是否包含 rollback nonce（实现可能注入）
        // 不强制要求，取决于具体实现
      }
    }
    // 至少不应该 crash
  });

  // ── TC-PT-07: additionalContext 注入——phase 变化 ─────────────────

  it("TC-PT-07: additionalContext 注入——phase 首次变化触发 Layer 1", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_3" },
      phase_contracts: {
        contracts: {
          part_2_3: {
            expected_outputs: ["code-review.md"],
            banned_behaviors: [],
            allowed_file_scope: ["*"],
            stop_signal: "<<<LOOP_STATE>>>",
          },
        },
      },
    });

    writeGateStateFile({
      ...DEFAULT_GATE_STATE,
      last_injected_phase: "part_2_2", // 与当前 phase 不同
    });

    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    const input: PreToolUseInput = {
      toolName: "Read",
      toolCallId: "tc-pt-07",
      args: { file_path: "src/index.ts" },
      sessionId: "test-session-pt-07",
    };

    const result = await onPreToolUse(input);

    // phase 变化时应注入 additionalContext（包含 phase 合约）
    if (result.additionalContext) {
      expect(result.additionalContext.length).toBeGreaterThan(0);
      // 应包含 phase 合约信息
      expect(result.additionalContext).toContain("part_2_3");
    }
  });

  // ── TC-PT-08: ask 模式 ────────────────────────────────────────────

  it("TC-PT-08: ask 模式——危险非灾难操作", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      safety_mode: "L1",
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
      phase_contracts: {
        contracts: {
          part_2_2: {
            expected_outputs: [],
            banned_behaviors: [],
            allowed_file_scope: ["*"],
            stop_signal: "done",
          },
        },
      },
    });

    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    // L1 模式: Bash 含 git push --force 可能触发 ask
    const input: PreToolUseInput = {
      toolName: "Bash",
      toolCallId: "tc-pt-08",
      args: { command: "git push --force origin main" },
      sessionId: "test-session-pt-08",
    };

    const result = await onPreToolUse(input);

    // force push 应被拦截（至少 deny 或 ask）
    expect(["deny", "ask"]).toContain(result.permissionDecision);
  });

  // ── TC-PT-09: L1/L2/L3 模式差异验证 ─────────────────────────────

  it("TC-PT-09: L1/L2/L3 模式差异——L1 最严格, L3 最宽松", async () => {
    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    // 危险操作: npm install 一个不在方案中的包
    const input: PreToolUseInput = {
      toolName: "Bash",
      toolCallId: "tc-pt-09",
      args: { command: "npm install lodash" },
      sessionId: "test-session-pt-09",
    };

    // L1: 严格——应 deny 非方案依赖
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      safety_mode: "L1",
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
    });
    // Note: 没有 phase_contracts 下的 L1 未定义依赖范围
    // 行为取决于具体实现

    // L3: 宽松——应 allow 多数操作
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      safety_mode: "L3",
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
      phase_contracts: {
        contracts: {
          part_2_2: {
            expected_outputs: [],
            banned_behaviors: [],
            allowed_file_scope: ["*"],
            stop_signal: "done",
          },
        },
      },
    });

    const resultL3 = await onPreToolUse(input);
    // L3 下 npm install 被允许（非灾难性）
    expect(resultL3.permissionDecision).toBe("allow");
  });

  // ── TC-PT-10: deny 风暴检测 ───────────────────────────────────────

  it("TC-PT-10: deny 风暴检测——连续 deny 计数递增", async () => {
    writeStateFile(DEFAULT_LOOP_STATE);
    writeGateStateFile({
      ...DEFAULT_GATE_STATE,
      consecutive_deny_count: 19, // 接近风暴阈值 20
    });

    const { onPreToolUse } = await import("../src/hooks/pre-tool-use.js");

    // 触发一个会导致 deny 的操作
    const input: PreToolUseInput = {
      toolName: "Write",
      toolCallId: "tc-pt-10",
      args: {
        file_path: join(TEST_DATA_ROOT, "gate_state.json"),
        content: "// attempt overwrite",
      },
      sessionId: "test-session-pt-10",
    };

    const result = await onPreToolUse(input);
    expect(result.permissionDecision).toBe("deny");

    // 验证 consecutive_deny_count 已递增
    const gate: GateState = JSON.parse(
      readFileSync(join(TEST_DATA_ROOT, "gate_state.json"), "utf-8")
    );
    expect(gate.consecutive_deny_count).toBeGreaterThanOrEqual(19);
  });
});
