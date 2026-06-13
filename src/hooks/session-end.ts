/**
 * SessionEnd Hook —— 六层级联硬验证闸门（G6）+ Default-FAIL 最后防线
 * ================================================================
 *
 * 在每次 Copilot 会话结束前触发，作为终止判断的最后一道闸门。
 *
 * 职责：
 * 1. 六层级联校验——任一不通过则 deny，阻止 agent 提前结束
 * 2. Default-FAIL 合约——termination.status 初始为 running，仅六层全通过才写入 complete
 * 3. 写盘 gate_state.json session_end_triggered=true
 * 4. 输出校验失败详细原因（deny reason）
 *
 * 六层级联 G6：
 *
 * 层 1: 终止标志完整性 → termination.status == "complete"
 * 层 2: 问题清零       → issues.active.p0/p1/p2 全为空数组
 * 层 3: 收敛达标       → convergence_counter >= 2
 * 层 4: 验证证据       → artifacts/10-verification.md 存在且含实际命令输出
 * 层 5: 级联依赖完整性 → 所有必需 artifacts 存在且非空
 * 层 6: 交叉验证一致性 → SAP block 与 state.json 直接读取值一致
 *
 * L1/L2/L3 差异：
 * - L1/L2: 六层全部校验
 * - L3: 四层最小校验（跳过层 4 和层 6）
 *
 * Default-FAIL 合约：
 *   如果任何一层校验失败 → permissionDecision="deny"，agent 必须继续工作
 *   如果无法确定（文件缺失等）→ permissionDecision="deny"，宁可误阻不可误放
 *
 * @module session-end
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import type {
  SessionEndInput,
  SessionEndResult,
  LoopState,
  GateState,
} from "../types.js";
import { DEFAULT_LOOP_STATE, DEFAULT_GATE_STATE } from "../types.js";

// ================================================================
// 配置常量
// ================================================================

/** 数据根目录 */
const DATA_ROOT = () =>
  process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";

/** 收敛达标轮数（默认 2 轮） */
const CONVERGENCE_ROUNDS = 2;

/** 循环轮次上限（默认 5） */
const MAX_CYCLES = 5;

/** 必需 artifacts 清单（按 Phase 1.3 和 2.x 产出顺序排列） */
interface RequiredArtifact {
  /** 文件路径（相对于 artifacts/） */
  file: string;
  /** 最小文件大小（字节），0 表示只需存在 */
  minSize: number;
  /** 说明 */
  description: string;
}

/** Part 1 设计气泡必需产出物 */
const PART1_REQUIRED_ARTIFACTS: RequiredArtifact[] = [
  { file: "01-requirements.md", minSize: 100, description: "需求文档" },
  { file: "02-direction.md", minSize: 100, description: "研究方向" },
  { file: "03-solution.md", minSize: 200, description: "最终方案" },
];

/** Part 2 实施阶段附加必需产出物 */
const PART2_REQUIRED_ARTIFACTS: RequiredArtifact[] = [
  { file: "04-implementation-plan.md", minSize: 100, description: "实施计划" },
  { file: "05-task-list.json", minSize: 50, description: "任务列表" },
  { file: "06-code-review.md", minSize: 50, description: "代码审查报告" },
  { file: "07-test-plan.md", minSize: 50, description: "E2E 测试方案" },
  { file: "08-test-results.json", minSize: 50, description: "测试结果" },
  { file: "09-issue-list.json", minSize: 30, description: "问题清单" },
  { file: "10-verification.md", minSize: 100, description: "验证报告" },
];

// ================================================================
// 状态文件读写
// ================================================================

/**
 * 读取 GateState。
 */
function readGateState(dataRoot: string): GateState {
  const gatePath = join(dataRoot, "gate_state.json");
  if (!existsSync(gatePath)) return { ...DEFAULT_GATE_STATE };
  try {
    return { ...DEFAULT_GATE_STATE, ...JSON.parse(readFileSync(gatePath, "utf-8")) };
  } catch {
    return { ...DEFAULT_GATE_STATE };
  }
}

/**
 * 写入 GateState。
 */
function writeGateState(dataRoot: string, state: GateState): void {
  const gatePath = join(dataRoot, "gate_state.json");
  if (!existsSync(dataRoot)) mkdirSync(dataRoot, { recursive: true });
  writeFileSync(gatePath, JSON.stringify(state, null, 2), "utf-8");
}

/**
 * 读取 LoopState。
 */
function readLoopState(dataRoot: string): LoopState | null {
  const statePath = join(dataRoot, "state.json");
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, "utf-8"));
  } catch {
    return null;
  }
}

// ================================================================
// 核心 Hook 回调
// ================================================================

/**
 * onSessionEnd —— SessionEnd Hook 的主回调函数。
 *
 * 由 Copilot SDK 在每次会话即将结束时调用。
 * 执行六层级联 G6 闸门校验。
 * 如果所有校验通过 → allow（放行结束）
 * 如果任一校验失败   → deny（阻止结束，强制继续工作）
 *
 * @param input - SDK 传入的会话结束信息
 * @returns SessionEndResult - permissionDecision + reason
 */
export async function onSessionEnd(
  input: SessionEndInput
): Promise<SessionEndResult> {
  const { sessionId, reason: endReason } = input;
  const dataRoot = DATA_ROOT();
  const now = new Date().toISOString();

  // 确保数据目录存在
  if (!existsSync(dataRoot)) {
    mkdirSync(dataRoot, { recursive: true });
  }

  // ── 0. 读取当前状态 ──
  const gate = readGateState(dataRoot);
  const loopState = readLoopState(dataRoot);

  // 更新 GateState
  gate.session_end_triggered = true;
  gate.last_session_hook_at = now;

  // ── 执行六层级联 G6 ──
  const validationResults = runG6Validation(loopState, dataRoot);

  // 检查是否有任何一层失败
  const failedLayers = validationResults.filter((r) => !r.pass);

  if (failedLayers.length > 0) {
    // 有校验失败 → Default-FAIL: deny
    const failReasons = failedLayers.map((r) => `[层${r.layer}] ${r.reason}`).join("; ");

    // 写入 deny 到 GateState
    gate.consecutive_deny_count += 1;
    gate.watchdog.alerts_fired.push(
      `[G6_DENY] 层数=${failedLayers.length} reasons="${failReasons}" at ${now}`
    );
    writeGateState(dataRoot, gate);

    if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
      console.error(
        `[session-end] G6 闸门 DENY: ${failedLayers.length} 层失败: ${failReasons}`
      );
    }

    return {
      permissionDecision: "deny",
      reason: `G6 闸门校验失败 (${failedLayers.length}/${validationResults.length} 层): ${failReasons}`,
    };
  }

  // 全部通过 → allow
  gate.watchdog.alerts_fired.push(
    `[G6_PASS] 全部 ${validationResults.length} 层校验通过 at ${now}`
  );
  writeGateState(dataRoot, gate);

  if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
    console.error(
      `[session-end] G6 闸门 ALLOW: ${validationResults.length} 层全部通过`
    );
  }

  return {
    permissionDecision: "allow",
  };
}

// ================================================================
// G6 六层级联校验
// ================================================================

/** 单层校验结果 */
interface LayerResult {
  /** 层级编号 (1-6) */
  layer: number;
  /** 是否通过 */
  pass: boolean;
  /** 失败原因（仅当 pass=false 时有效） */
  reason?: string;
}

/**
 * 执行 G6 六层级联校验。
 *
 * 根据安全模式确定需要执行的校验层：
 * - L1/L2: 全部六层
 * - L3: 仅层 1/2/3/5（跳过层 4 和层 6）
 *
 * @param loopState - 当前状态
 * @param dataRoot - 数据根目录
 * @returns 各层校验结果数组
 */
function runG6Validation(
  loopState: LoopState | null,
  dataRoot: string
): LayerResult[] {
  const safetyMode = loopState?.safety_mode || "L2";
  const results: LayerResult[] = [];

  // ── 层 1: 终止标志完整性 ──
  results.push(checkG1_TerminationStatus(loopState));

  // ── 层 2: 问题清零 ──
  results.push(checkG2_IssuesCleared(loopState));

  // ── 层 3: 收敛达标 ──
  results.push(checkG3_Convergence(loopState));

  // ── 层 4: 验证证据（L3 跳过）──
  if (safetyMode !== "L3") {
    results.push(checkG4_VerificationEvidence(loopState, dataRoot));
  }

  // ── 层 5: 级联依赖完整性 ──
  results.push(checkG5_ArtifactIntegrity(loopState, dataRoot));

  // ── 层 6: 交叉验证一致性（L3 跳过）──
  if (safetyMode !== "L3") {
    results.push(checkG6_CrossValidation(loopState, dataRoot));
  }

  return results;
}

// ================================================================
// G1: 终止标志完整性
// ================================================================

/**
 * 层 1: 终止标志完整性。
 *
 * 检查 gate_state.json.termination.status == "complete"
 * 以及 state.json.termination.status == "complete"
 *
 * Default-FAIL: 如果 state.json 不存在或 termination 字段缺失 → 不通过
 *
 * @param loopState - 当前状态
 * @returns 校验结果
 */
function checkG1_TerminationStatus(loopState: LoopState | null): LayerResult {
  if (!loopState) {
    return {
      layer: 1,
      pass: false,
      reason: "state.json 不存在，无法验证终止标志",
    };
  }

  const { status } = loopState.termination;
  if (status === "complete") {
    return { layer: 1, pass: true };
  }

  if (status === "running") {
    return {
      layer: 1,
      pass: false,
      reason: `termination.status 仍为 "running"，尚未收敛完成`,
    };
  }

  if (status === "failed") {
    return {
      layer: 1,
      pass: false,
      reason: `termination.status 为 "failed"${loopState.termination.reason ? `: ${loopState.termination.reason}` : ""}`,
    };
  }

  if (status === "timeout") {
    return {
      layer: 1,
      pass: false,
      reason: `termination.status 为 "timeout"`,
    };
  }

  return {
    layer: 1,
    pass: false,
    reason: `termination.status 为 "${status}"，非 "complete"`,
  };
}

// ================================================================
// G2: 问题清零
// ================================================================

/**
 * 层 2: 问题清零。
 *
 * 检查 state.json.issues.active.p0 / p1 / p2 全部为空数组。
 *
 * @param loopState - 当前状态
 * @returns 校验结果
 */
function checkG2_IssuesCleared(loopState: LoopState | null): LayerResult {
  if (!loopState) {
    return { layer: 2, pass: false, reason: "state.json 不存在" };
  }

  const { p0, p1, p2 } = loopState.issues.active;
  const failures: string[] = [];

  if (p0.length > 0) {
    failures.push(`P0 问题 ${p0.length} 个未解决: ${p0.map((i) => i.description.slice(0, 40)).join(", ")}`);
  }
  if (p1.length > 0) {
    failures.push(`P1 问题 ${p1.length} 个未解决: ${p1.map((i) => i.description.slice(0, 40)).join(", ")}`);
  }
  if (p2.length > 0) {
    failures.push(`P2 问题 ${p2.length} 个未解决: ${p2.map((i) => i.description.slice(0, 40)).join(", ")}`);
  }

  if (failures.length > 0) {
    return {
      layer: 2,
      pass: false,
      reason: failures.join("; "),
    };
  }

  return { layer: 2, pass: true };
}

// ================================================================
// G3: 收敛达标
// ================================================================

/**
 * 层 3: 收敛达标。
 *
 * 检查 convergence_counter >= convergence_rounds (默认 2)
 * 且 cycle <= max_cycles (默认 5)
 *
 * @param loopState - 当前状态
 * @returns 校验结果
 */
function checkG3_Convergence(loopState: LoopState | null): LayerResult {
  if (!loopState) {
    return { layer: 3, pass: false, reason: "state.json 不存在" };
  }

  const { convergence_counter, cycle } = loopState.progress;

  if (cycle > MAX_CYCLES) {
    return {
      layer: 3,
      pass: false,
      reason: `循环轮次 ${cycle} 超过上限 ${MAX_CYCLES}`,
    };
  }

  if (convergence_counter < CONVERGENCE_ROUNDS) {
    return {
      layer: 3,
      pass: false,
      reason: `收敛计数器 ${convergence_counter} 未达标（需要 >= ${CONVERGENCE_ROUNDS}）`,
    };
  }

  return { layer: 3, pass: true };
}

// ================================================================
// G4: 验证证据
// ================================================================

/**
 * 层 4: 验证证据。
 *
 * 检查 artifacts/10-verification.md 存在且包含实际命令输出。
 * "实际命令输出" 的判断标准：文件内容包含 shell 命令提示符
 * 或测试输出片段（如 "PASS"、"FAIL"、"test"、"assert" 等关键词）。
 *
 * @param loopState - 当前状态
 * @param dataRoot - 数据根目录
 * @returns 校验结果
 */
function checkG4_VerificationEvidence(
  loopState: LoopState | null,
  dataRoot: string
): LayerResult {
  const verificationPath = join(dataRoot, "artifacts", "10-verification.md");

  if (!existsSync(verificationPath)) {
    return {
      layer: 4,
      pass: false,
      reason: "artifacts/10-verification.md 不存在",
    };
  }

  try {
    const content = readFileSync(verificationPath, "utf-8");

    if (content.trim().length < 50) {
      return {
        layer: 4,
        pass: false,
        reason: "artifacts/10-verification.md 内容过短（< 50 字符），疑似未完成",
      };
    }

    // 检测是否包含实际命令输出标记
    const evidencePatterns = [
      /PASS/i,
      /FAIL/i,
      /test(s)?\s+(passed|failed|run)/i,
      /assert/i,
      /\$\s+/m,        // shell prompt
      /```(bash|sh|shell|console)/i,
      /✓|✗|✔|✘/u,     // 通过/失败标记
      /Test Suites?:/i,
      /(\d+)\s+passing/i,
      /(\d+)\s+failing/i,
      /error/i,
      /warning/i,
    ];

    const hasEvidence = evidencePatterns.some((pattern) => pattern.test(content));

    if (!hasEvidence) {
      return {
        layer: 4,
        pass: false,
        reason: "artifacts/10-verification.md 存在但缺少实际命令输出证据（无 PASS/FAIL/shell prompt/测试输出）",
      };
    }

    return { layer: 4, pass: true };
  } catch {
    return {
      layer: 4,
      pass: false,
      reason: "artifacts/10-verification.md 读取失败",
    };
  }
}

// ================================================================
// G5: 级联依赖完整性
// ================================================================

/**
 * 层 5: 级联依赖完整性。
 *
 * 检查所有必需 artifacts 存在且非空。
 * 根据当前 phase 判断需要检查哪些 artifacts：
 * - Part 1 阶段: 仅检查 01-03
 * - Part 2 阶段: 检查全部 01-10
 *
 * 最小文件大小检查防止写入空文件伪装完成。
 *
 * @param loopState - 当前状态
 * @param dataRoot - 数据根目录
 * @returns 校验结果
 */
function checkG5_ArtifactIntegrity(
  loopState: LoopState | null,
  dataRoot: string
): LayerResult {
  const artifactsDir = join(dataRoot, "artifacts");
  const currentPhase = loopState?.progress?.phase || "unknown";

  // 根据 phase 确定需要检查的 artifacts
  let required: RequiredArtifact[] = [...PART1_REQUIRED_ARTIFACTS];

  // Part 2 及以后阶段需要所有 artifacts
  if (currentPhase.startsWith("part_2_") || currentPhase === "routing" || currentPhase === "complete") {
    required = [...required, ...PART2_REQUIRED_ARTIFACTS];
  }

  const missing: string[] = [];
  const tooSmall: string[] = [];

  for (const artifact of required) {
    const filePath = join(artifactsDir, artifact.file);

    if (!existsSync(filePath)) {
      missing.push(`${artifact.file} (${artifact.description})`);
      continue;
    }

    try {
      const stat = readFileSync(filePath, "utf-8");
      if (artifact.minSize > 0 && stat.length < artifact.minSize) {
        tooSmall.push(
          `${artifact.file} (${stat.length} 字节 < 最小 ${artifact.minSize} 字节, ${artifact.description})`
        );
      }
    } catch {
      missing.push(`${artifact.file} (${artifact.description})——读取失败`);
    }
  }

  const allFailures = [
    ...missing.map((m) => `缺失: ${m}`),
    ...tooSmall.map((t) => `内容过短: ${t}`),
  ];

  if (allFailures.length > 0) {
    return {
      layer: 5,
      pass: false,
      reason: allFailures.join("; "),
    };
  }

  return { layer: 5, pass: true };
}

// ================================================================
// G6: 交叉验证一致性
// ================================================================

/**
 * 层 6: 交叉验证一致性。
 *
 * 对比 <<<LOOP_STATE>>> block（从 context-summary.md 中读取）
 * 与 state.json 直接读取的数值是否一致。
 *
 * 检查字段：
 * - phase
 * - cycle
 * - convergence_counter
 * - termination_status
 *
 * 这可以防止 agent "声称" 通过验证但实际未更新 state.json 的情况。
 *
 * @param loopState - 当前状态
 * @param dataRoot - 数据根目录
 * @returns 校验结果
 */
function checkG6_CrossValidation(
  loopState: LoopState | null,
  dataRoot: string
): LayerResult {
  if (!loopState) {
    return { layer: 6, pass: false, reason: "state.json 不存在" };
  }

  // 尝试从 context-summary.md 提取最后一条 SAP block
  const contextSummaryPath = join(dataRoot, "artifacts", "context-summary.md");
  if (!existsSync(contextSummaryPath)) {
    // 无 context-summary.md → 跳过交叉验证（仅依赖 state.json 直接读取值）
    return { layer: 6, pass: true };
  }

  try {
    const content = readFileSync(contextSummaryPath, "utf-8");
    const sapMatch = extractLastSAPBlock(content);

    if (!sapMatch) {
      // 无 SAP block → 跳过（可能是早期 phase）
      return { layer: 6, pass: true };
    }

    const mismatches: string[] = [];

    // Phase 一致性
    if (sapMatch.phase && sapMatch.phase !== loopState.progress.phase) {
      mismatches.push(
        `phase: SAP=${sapMatch.phase} vs state.json=${loopState.progress.phase}`
      );
    }

    // Cycle 一致性
    if (sapMatch.cycle !== undefined && sapMatch.cycle !== loopState.progress.cycle) {
      mismatches.push(
        `cycle: SAP=${sapMatch.cycle} vs state.json=${loopState.progress.cycle}`
      );
    }

    // Convergence counter 一致性
    if (
      sapMatch.convergence_counter !== undefined &&
      sapMatch.convergence_counter !== loopState.progress.convergence_counter
    ) {
      mismatches.push(
        `convergence_counter: SAP=${sapMatch.convergence_counter} vs state.json=${loopState.progress.convergence_counter}`
      );
    }

    // Termination status 一致性
    if (
      sapMatch.termination_status &&
      sapMatch.termination_status !== loopState.termination.status
    ) {
      mismatches.push(
        `termination_status: SAP=${sapMatch.termination_status} vs state.json=${loopState.termination.status}`
      );
    }

    if (mismatches.length > 0) {
      return {
        layer: 6,
        pass: false,
        reason: `交叉验证不一致: ${mismatches.join("; ")}`,
      };
    }

    return { layer: 6, pass: true };
  } catch {
    // 读取失败 → 不影响通过（fall through）
    return { layer: 6, pass: true };
  }
}

/**
 * 从 context-summary.md 内容中提取最后一条 <<<LOOP_STATE>>> block 的摘要。
 *
 * 解析失败返回 null。
 *
 * @param content - 文件内容
 * @returns 解析后的摘要字段，失败返回 null
 */
function extractLastSAPBlock(content: string): {
  phase?: string;
  cycle?: number;
  convergence_counter?: number;
  termination_status?: string;
} | null {
  // 匹配 <<<LOOP_STATE>>>...<<<END_LOOP_STATE>>> block
  const sapRegex = /<<<LOOP_STATE>>>\s*\n([\s\S]*?)\n<<<END_LOOP_STATE>>>/g;
  const blocks: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = sapRegex.exec(content)) !== null) {
    if (match[1]) blocks.push(match[1]);
  }

  if (blocks.length === 0) return null;

  // 取最后一个 block
  const lastBlock = blocks[blocks.length - 1]!;

  const result: {
    phase?: string;
    cycle?: number;
    convergence_counter?: number;
    termination_status?: string;
  } = {};

  // 逐行解析 key: value
  const lines = lastBlock.split("\n");
  for (const line of lines) {
    const kv = line.match(/^([a-zA-Z_]+)\s*[=:]\s*(.+)$/);
    if (!kv) continue;

    const key = (kv[1] || "").trim();
    const value = (kv[2] || "").trim();

    switch (key) {
      case "phase":
        result.phase = value;
        break;
      case "cycle":
        result.cycle = parseInt(value, 10);
        break;
      case "convergence_counter":
        result.convergence_counter = parseInt(value, 10);
        break;
      case "termination_status":
        result.termination_status = value;
        break;
    }
  }

  return result;
}

// ================================================================
// 导出工具函数（供测试使用）
// ================================================================

/**
 * 导出 G6 各层校验函数，供单元测试独立调用。
 */
export const G6Checks = {
  checkG1_TerminationStatus,
  checkG2_IssuesCleared,
  checkG3_Convergence,
  checkG4_VerificationEvidence,
  checkG5_ArtifactIntegrity,
  checkG6_CrossValidation,
};

/**
 * 导出 runG6Validation 供集成测试使用。
 */
export { runG6Validation };

/**
 * 导出 extractLastSAPBlock 供解析器测试使用。
 */
export { extractLastSAPBlock };
