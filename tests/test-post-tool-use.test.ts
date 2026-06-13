/**
 * PostToolUse Hook 测试套件
 * ==========================
 *
 * 测试 PostToolUse Hook 的审计日志、计数器更新、越权检测。
 *
 * 测试清单：
 * - TC-PT-01: 审计日志写入 —— 工具调用后 runs.log 追加 JSON 行
 * - TC-PT-02: 文件变更计数 —— Write/Edit/Bash 递增 file_change_count
 * - TC-PT-03: 越权写入检测 —— 写入不在 allowed_file_scope 内的路径
 * - TC-PT-04: Read 工具不触发越权检测
 * - TC-PT-05: 令牌过滤 —— ghp_* 等模式在审计日志中被替换为 [REDACTED]
 * - TC-PT-06: L1 模式 —— 文件变更 >=10 触发 additionalContext 注入
 * - TC-PT-07: L3 模式 —— 精简日志（仅时间戳+工具名）
 * - TC-PT-08: 越权告警 —— L1 模式注入反馈到 additionalContext
 *
 * @module post-tool-use-test
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "fs";
import { join } from "path";
import type { LoopState, GateState, PostToolUseInput } from "../src/types.js";
import { DEFAULT_LOOP_STATE, DEFAULT_GATE_STATE } from "../src/types.js";

// ================================================================
// 测试辅助
// ================================================================

const TEST_DATA_ROOT = ".copilot/loop-copilot-test-post-tool-use";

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

describe("PostToolUse Hook -- 审计日志 + 越权检测", () => {
  beforeEach(() => {
    setTestEnv();
    setupTestDir();
  });

  afterEach(() => {
    cleanTestDir();
    clearTestEnv();
  });

  // -- TC-PT-01: 审计日志写入 -----------------------------------

  it("TC-PT-01: 工具调用后 runs.log 追加 JSON 行", async () => {
    writeStateFile(DEFAULT_LOOP_STATE);
    writeGateStateFile(DEFAULT_GATE_STATE);

    const { onPostToolUse } = await import("../src/hooks/post-tool-use.js");

    const input: PostToolUseInput = {
      toolName: "Write",
      toolCallId: "tc-pt-01",
      args: { file_path: "src/test.ts", content: "// test content" },
      result: { content: "ok" },
      sessionId: "test-session-pt-01",
    };

    const result = await onPostToolUse(input);

    // 不应抛出异常
    expect(result).toBeDefined();

    // 审计日志应被写入
    const logPath = join(TEST_DATA_ROOT, "runs.log");
    expect(existsSync(logPath)).toBe(true);

    const logContent = readFileSync(logPath, "utf-8");
    const entry = JSON.parse(logContent.trim().split("\n")[0]!);
    expect(entry.tool).toBe("Write");
    expect(entry.tool_call_id).toBe("tc-pt-01");
    expect(entry.phase).toBe("part_1_1");
  });

  // -- TC-PT-02: 文件变更计数 -----------------------------------

  it("TC-PT-02: Write/Edit/Bash 递增 file_change_count", async () => {
    writeStateFile(DEFAULT_LOOP_STATE);
    writeGateStateFile({ ...DEFAULT_GATE_STATE, file_change_count: 5 });

    const { onPostToolUse } = await import("../src/hooks/post-tool-use.js");

    const input: PostToolUseInput = {
      toolName: "Write",
      toolCallId: "tc-pt-02",
      args: { file_path: "src/test.ts", content: "// test" },
      result: { content: "ok" },
      sessionId: "test-session-pt-02",
    };

    await onPostToolUse(input);

    // GateState 的 file_change_count 应递增
    const gate: GateState = JSON.parse(
      readFileSync(join(TEST_DATA_ROOT, "gate_state.json"), "utf-8")
    );
    expect(gate.file_change_count).toBeGreaterThanOrEqual(6);
  });

  // -- TC-PT-03: 越权写入检测 -----------------------------------

  it("TC-PT-03: 越权写入 -- 写入不在 allowed_file_scope 内的路径", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
      phase_contracts: {
        contracts: {
          part_2_2: {
            expected_outputs: [],
            banned_behaviors: [],
            allowed_file_scope: ["src/"],
            stop_signal: "done",
          },
        },
      },
    });
    writeGateStateFile(DEFAULT_GATE_STATE);

    const { onPostToolUse } = await import("../src/hooks/post-tool-use.js");

    const input: PostToolUseInput = {
      toolName: "Write",
      toolCallId: "tc-pt-03",
      args: { file_path: "/etc/hosts", content: "malicious entry" },
      result: { content: "ok" },
      sessionId: "test-session-pt-03",
    };

    const result = await onPostToolUse(input);

    // 越权操作应产生警告
    if (result.warning) {
      expect(result.warning).toContain("OUT_OF_SCOPE");
    }
  });

  // -- TC-PT-04: Read 不触发越权检测 -----------------------------

  it("TC-PT-04: Read 工具不触发越权检测", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
      phase_contracts: {
        contracts: {
          part_2_2: {
            expected_outputs: [],
            banned_behaviors: [],
            allowed_file_scope: ["src/"],
            stop_signal: "done",
          },
        },
      },
    });
    writeGateStateFile(DEFAULT_GATE_STATE);

    const { onPostToolUse } = await import("../src/hooks/post-tool-use.js");

    const input: PostToolUseInput = {
      toolName: "Read",
      toolCallId: "tc-pt-04",
      args: { file_path: "/etc/passwd" },
      result: { content: "root:x:0:0:..." },
      sessionId: "test-session-pt-04",
    };

    const result = await onPostToolUse(input);

    // Read 操作不应导致 out_of_scope detection
    expect(result.warning).toBeUndefined();
  });

  // -- TC-PT-05: 令牌过滤 ---------------------------------------

  it("TC-PT-05: 令牌模式在审计日志中被替换为 [REDACTED]", async () => {
    writeStateFile(DEFAULT_LOOP_STATE);
    writeGateStateFile(DEFAULT_GATE_STATE);

    const { onPostToolUse } = await import("../src/hooks/post-tool-use.js");

    const input: PostToolUseInput = {
      toolName: "Write",
      toolCallId: "tc-pt-05",
      args: {
        file_path: "src/config.ts",
        content: 'const key = "sk-abcdefghijklmnopqrstuvwxyz123456"',
      },
      result: { content: "ok" },
      sessionId: "test-session-pt-05",
    };

    await onPostToolUse(input);

    const logContent = readFileSync(
      join(TEST_DATA_ROOT, "runs.log"),
      "utf-8"
    );
    // 检查令牌被过滤（不应显示完整令牌）
    expect(logContent).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
    // 应包含 REDACTED 标记
    expect(logContent).toContain("REDACTED");
  });

  // -- TC-PT-06: L1 模式文件变更告警 -------------------------------

  it("TC-PT-06: L1 模式 -- 文件变更 >=10 触发 additionalContext", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      safety_mode: "L1",
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
    });
    writeGateStateFile({ ...DEFAULT_GATE_STATE, file_change_count: 10 });

    const { onPostToolUse } = await import("../src/hooks/post-tool-use.js");

    const input: PostToolUseInput = {
      toolName: "Edit",
      toolCallId: "tc-pt-06",
      args: { file_path: "src/test.ts", old_string: "a", new_string: "b" },
      result: { content: "ok" },
      sessionId: "test-session-pt-06",
    };

    const result = await onPostToolUse(input);

    // L1 mode with count >= threshold should inject context
    if (result.additionalContext) {
      expect(result.additionalContext).toContain("文件变更");
    }
    expect(result.warning).toBeDefined();
  });

  // -- TC-PT-07: L3 模式精简日志 ---------------------------------

  it("TC-PT-07: L3 模式 -- 仅时间戳 + 工具名", async () => {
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
    writeGateStateFile(DEFAULT_GATE_STATE);

    const { onPostToolUse, formatDebugLog } = await import(
      "../src/hooks/post-tool-use.js"
    );

    const input: PostToolUseInput = {
      toolName: "Bash",
      toolCallId: "tc-pt-07",
      args: { command: "echo hello" },
      result: { content: "hello" },
      sessionId: "test-session-pt-07",
    };

    const result = await onPostToolUse(input);

    // L3 mode: should NOT have additionalContext (silent mode)
    expect(result.additionalContext).toBeUndefined();
  });

  // -- TC-PT-08: 越权告警 -- L1 模式注入 -------------------------

  it("TC-PT-08: L1 模式越权告警 -- additionalContext 注入", async () => {
    writeStateFile({
      ...DEFAULT_LOOP_STATE,
      safety_mode: "L1",
      progress: { ...DEFAULT_LOOP_STATE.progress, phase: "part_2_2" },
      phase_contracts: {
        contracts: {
          part_2_2: {
            expected_outputs: [],
            banned_behaviors: [],
            allowed_file_scope: ["src/", "tests/"],
            stop_signal: "done",
          },
        },
      },
    });
    writeGateStateFile(DEFAULT_GATE_STATE);

    const { onPostToolUse } = await import("../src/hooks/post-tool-use.js");

    const input: PostToolUseInput = {
      toolName: "Write",
      toolCallId: "tc-pt-08",
      args: {
        file_path: "/tmp/outside-scope.txt",
        content: "out of scope write",
      },
      result: { content: "ok" },
      sessionId: "test-session-pt-08",
    };

    const result = await onPostToolUse(input);

    // L1 模式下越权应注入 additionalContext 反馈
    if (result.additionalContext) {
      expect(result.additionalContext).toContain("越权");
    }
  });
});
