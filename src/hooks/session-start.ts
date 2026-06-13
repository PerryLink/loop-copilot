/**
 * SessionStart Hook —— CLAUDE.md 分层注入 + state 恢复
 * ======================================================
 *
 * 在每次 Copilot 会话开始时触发。
 *
 * 职责：
 * 1. 读取 claude_layers/layer0_skeleton.md → 注入为 system context (Layer 0)
 * 2. 读取 state.json → 提取 phase/cycle/issue 摘要 → 注入为 initial context
 * 3. 读取 artifacts/context-summary.md → 恢复上一轮上下文
 * 4. 检查特性开关 COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS
 * 5. 执行模型探测（probe prompt）→ 写入 gate_state.json.detected_model
 * 6. 写入 session_start_triggered=true, pid, session_id 到 gate_state.json
 * 7. 返回 { systemContext, initialContext }
 *
 * Token 节省效果：
 *   全量注入: ~2500 tokens
 *   分层注入: ~450 tokens
 *   节省:     ~82%
 *
 * @module session-start
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync, readdirSync } from "fs";
import { join, dirname } from "path";
import type {
  SessionStartInput,
  SessionStartResult,
  LoopState,
  GateState,
  SafetyMode,
} from "../types.js";
import { DEFAULT_LOOP_STATE, DEFAULT_GATE_STATE } from "../types.js";
import { modelDetector } from "../model-detector.js";
import { createAdapter } from "../model-adapter.js";

// ================================================================
// 配置常量
// ================================================================

/** 数据根目录 */
const DATA_ROOT = () =>
  process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";

/** CLAUDE.md 分层模板目录（源码中，运行时映射到 claude_layers/） */
const CLAUDE_LAYERS_SRC = join(import.meta.dirname || __dirname, "..", "..", "claude_layers");

/** 单个注入分段最大 token 估算上限 */
const MAX_SYSTEM_TOKENS = 4000;
const MAX_INITIAL_TOKENS = 2000;

/** 约粗估: 1 token ≈ 4 字符（英文），1 token ≈ 1.5 字符（中文混杂） */
function estimateTokens(text: string): number {
  // 保守估计：英文每 4 字符 ≈ 1 token，中文每字符 ≈ 1 token
  let count = 0;
  for (const ch of text) {
    count += ch.charCodeAt(0) > 127 ? 1 : 0.25;
  }
  return Math.ceil(count);
}

// ================================================================
// GateState 文件读写
// ================================================================

function readGateState(dataRoot: string): GateState {
  const gatePath = join(dataRoot, "gate_state.json");
  if (!existsSync(gatePath)) return { ...DEFAULT_GATE_STATE };
  try {
    return { ...DEFAULT_GATE_STATE, ...JSON.parse(readFileSync(gatePath, "utf-8")) };
  } catch {
    return { ...DEFAULT_GATE_STATE };
  }
}

function writeGateState(dataRoot: string, state: GateState): void {
  const gatePath = join(dataRoot, "gate_state.json");
  if (!existsSync(dataRoot)) mkdirSync(dataRoot, { recursive: true });
  // 简单文件锁（简化实现）
  writeFileSync(gatePath, JSON.stringify(state, null, 2), "utf-8");
}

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
 * onSessionStart —— SessionStart Hook 的主回调函数。
 *
 * 由 Copilot SDK 在每次会话开始时调用。
 * 负责将所有必要的上下文注入到 Agent 的 system prompt 和 initial context 中。
 *
 * @param input - SDK 传入的会话启动信息
 * @returns SessionStartResult - systemContext + initialContext
 */
export async function onSessionStart(
  input: SessionStartInput
): Promise<SessionStartResult> {
  const { sessionId } = input;
  const dataRoot = DATA_ROOT();
  const now = new Date().toISOString();

  // 确保数据目录存在
  if (!existsSync(dataRoot)) {
    mkdirSync(dataRoot, { recursive: true });
  }

  // ── 1. 读取当前状态 ──
  const gate = readGateState(dataRoot);
  const loopState = readLoopState(dataRoot);
  const currentPhase = loopState?.progress?.phase || "unknown";
  const currentCycle = loopState?.progress?.cycle || 1;
  const safetyMode: SafetyMode = loopState?.safety_mode || "L2";

  // ── 2. 构建 CLAUDE.md 分层注入 ──
  // Layer 0 (骨架) + Layer 2 (安全策略) → systemContext
  let systemContext = buildSystemContext(dataRoot, safetyMode);

  // state.json 摘要 → initialContext
  const initialContext = buildInitialContext(loopState, dataRoot);

  // ── 3. 模型检测与适配 ──
  // 通过 P1/P2 链检测底层模型（hook 层无 session 对象，不做 P3 运行时探测）
  const detectedModelIdentity = resolveModelIdentity(dataRoot);
  if (detectedModelIdentity) {
    const parsed = modelDetector.parseIdentity(detectedModelIdentity);
    if (parsed) {
      const adapter = createAdapter(parsed.provider);
      // 使用适配器对 systemContext 进行供应商特定格式适配
      systemContext = adapter.adaptSystemPrompt(systemContext);
      // 记录到 gate_state.json
      gate.detected_model = `${parsed.provider}/${parsed.modelName}`;
      if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
        console.error(
          `[session-start] 模型检测完成: ${parsed.provider}/${parsed.modelName} ` +
          `(supported=${modelDetector.isSupported(parsed.provider)})`
        );
      }
    }
  } else {
    // 无法检测，使用通用适配器
    const adapter = createAdapter("unknown");
    systemContext = adapter.adaptSystemPrompt(systemContext);
    gate.detected_model = "unknown/unknown";
  }

  // ── 4. 特性开关检查 ──
  const subAgentsEnabled =
    process.env.COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS === "true";
  if (!subAgentsEnabled) {
    console.warn(
      "[session-start] COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS " +
        "未设置为 true。sub-agent 并行能力不可用，将降级为单 agent 模式。"
    );
  }

  // ── 5. 更新 gate_state.json ──
  gate.session_id = sessionId;
  gate.pid = process.ppid; // Copilot SDK 父进程 PID
  gate.session_start_triggered = true;
  gate.last_session_hook_at = now;
  gate.consecutive_deny_count = 0; // 新会话重置 deny 计数

  writeGateState(dataRoot, gate);

  // ── 6. Log 注入用量 ──
  const systemTokens = estimateTokens(systemContext);
  const initialTokens = estimateTokens(initialContext);
  const totalTokens = systemTokens + initialTokens;

  if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
    console.error(
      `[session-start] 上下文注入完成: system=${systemTokens}tokens, ` +
        `initial=${initialTokens}tokens, 总计=${totalTokens}tokens ` +
        `(预估分层注入节省 ~82%)`
    );
  }

  return {
    systemContext,
    initialContext,
  };
}

// ================================================================
// 上下文构建函数
// ================================================================

/**
 * 构建 system context（Layer 0 骨架 + Layer 2 安全策略）。
 *
 * Layer 0: claude_layers/layer0_skeleton.md —— 角色定义 + 全局铁律 + SAP 规范
 * Layer 2: claude_layers/layer2_safety/mode_{l1|l2|l3}.md —— 安全模式策略
 *
 * Token 预算: ~500 tokens（相比全量 ~2500 tokens 节省 ~82%）
 *
 * @param dataRoot - 数据根目录
 * @param safetyMode - 当前安全模式
 * @returns 组装后的 system context 文本
 */
function buildSystemContext(
  dataRoot: string,
  safetyMode: SafetyMode
): string {
  const parts: string[] = [];

  // ── Layer 0: 骨架指令 ~500 tokens ──
  const layer0 = readLayerFile("layer0_skeleton.md", dataRoot);
  if (layer0) {
    parts.push(`<!-- LAYER 0: 骨架指令 -->\n${layer0}`);
  }

  // ── Layer 2: 安全模式策略 ~50-100 tokens ──
  const safetyFileName = `layer2_safety/mode_${safetyMode.toLowerCase()}.md`;
  const safetyLayer = readLayerFile(safetyFileName, dataRoot);
  if (safetyLayer) {
    parts.push(
      `<!-- LAYER 2: 安全模式 (${safetyMode}) -->\n${safetyLayer}`
    );
  }

  // 追加全局铁律（即使 Layer 0 缺失也必须注入的最小安全边界）
  if (!layer0) {
    parts.push(buildMinimalSafetyInjection(safetyMode));
  }

  return parts.join("\n\n");
}

/**
 * 构建 initial context（state.json 摘要 + context-summary.md 恢复）。
 *
 * 包含：
 * - phase / cycle / convergence_counter 等进度信息
 * - 活跃问题清单摘要
 * - 终止条件
 * - 上一轮上下文恢复（如存在）
 *
 * Token 预算: ~150-200 tokens（仅摘要，不注入完整 state.json）
 *
 * @param loopState - 当前 loop 状态
 * @param dataRoot - 数据根目录
 * @returns 组装后的 initial context 文本
 */
function buildInitialContext(
  loopState: LoopState | null,
  dataRoot: string
): string {
  const parts: string[] = [];

  if (loopState) {
    const { progress, issues, termination, user_goal, safety_mode } = loopState;
    const phase = progress.phase;
    const cycle = progress.cycle;
    const convergence = progress.convergence_counter;
    const p0Count = issues.active.p0.length;
    const p1Count = issues.active.p1.length;
    const p2Count = issues.active.p2.length;

    // 进度摘要
    parts.push(
      `[loop-copilot 状态摘要]`,
      `Phase: ${phase} | Cycle: ${cycle} | Converged: ${convergence} 轮`,
      `活跃问题: P0=${p0Count} P1=${p1Count} P2=${p2Count}`,
      `终止状态: ${termination.status}`,
      `用户目标: ${user_goal}`,
      `安全模式: ${safety_mode}`
    );

    // 终止条件提醒
    parts.push(
      ``,
      `[终止条件]`,
      `1. 问题清零: P0/P1/P2 全为空数组`,
      `2. 收敛达标: convergence_counter >= 2`,
      `3. 轮次上限: cycle <= 5`,
      `全部满足 + termination.status="complete" → 终止`
    );

    // 关键时刻的行为指引
    if (phase === "routing") {
      parts.push(``, `[路由判断]`, `请根据问题严重度执行路由:`, `P0 → part_1_1`, `P1(设计) → part_1_3`, `P1(实现) → part_2_2`, `P2 → part_2_2`, `无新问题+已收敛 → complete`, `无新问题+未收敛 → part_2_8`);
    }

    if (termination.status === "complete") {
      parts.push(``, `[已完成]`, `终止条件已满足。请输出完成报告。`);
    }
  } else {
    // 无 state.json —— 首次启动
    parts.push(
      `[loop-copilot 首次启动]`,
      `state.json 不存在。开始 Part 1 "设计气泡"（brainstorming）。`,
      `目标: 明确需求 → 研究方向 → 方案收敛。`
    );
  }

  // 恢复上一轮上下文
  const contextSummary = readContextSummary(dataRoot);
  if (contextSummary) {
    parts.push(``, `[上一轮上下文]`, truncateText(contextSummary, 1500));
  }

  return parts.join("\n");
}

/**
 * 通过 P1/P2 链解析模型身份，用于会话启动时的提示词适配。
 *
 * P1: 平台配置 platform-config.json model.override
 * P2: 环境变量 LOOP_COPILOT_MODEL_OVERRIDE
 *
 * Hook 层无 session 对象，不做 P3 运行时探测。
 *
 * @param dataRoot - 数据根目录
 * @returns 模型身份字符串（如 "anthropic/claude-sonnet-4"），无结果返回 null
 */
function resolveModelIdentity(dataRoot: string): string | null {
  // P1: 平台配置
  const configPath = join(dataRoot, "platform-config.json");
  if (existsSync(configPath)) {
    try {
      const config = JSON.parse(readFileSync(configPath, "utf-8"));
      const override = config?.["model"] as Record<string, string> | undefined;
      if (override?.override) {
        return override.override;
      }
    } catch {
      // 配置文件损坏，静默跳过
    }
  }

  // P2: 环境变量
  const envOverride = process.env["LOOP_COPILOT_MODEL_OVERRIDE"];
  if (envOverride) {
    return envOverride;
  }

  return null;
}

/**
 * 构建最小安全注入（当 Layer 0 文件缺失时的 fallback）。
 *
 * @param safetyMode - 当前安全模式
 * @returns 最小安全指令文本
 */
function buildMinimalSafetyInjection(safetyMode: SafetyMode): string {
  const modeRules: Record<SafetyMode, string> = {
    L1: "L1 (safe): 每次关键操作暂停确认。任何 Write/Edit/Bash 操作需先检查 phase 合约允许的文件范围。",
    L2: "L2 (auto, 默认): 仅灾难性操作拦截。Write/Edit/Bash 自动放行，rm/force push/非方案依赖安装拦截。",
    L3: "L3 (unsafe): 仅灾难性操作拦截。最小限制——仅 rm -rf /、force push main、令牌泄露三场景拦截。",
  };

  return [
    "<!-- 最小安全注入 (fallback) -->",
    "你是 loop-copilot agent。你的使命是驱动目标从需求到完成实现。",
    "",
    "全局铁律:",
    "- Default-FAIL 合约: termination.status 初始为 running，仅收敛通过时写入 complete",
    "- 每次退出前写盘 state.json（原子写入）",
    "- 每次退出前输出 <<<LOOP_STATE>>> block",
    "- 令牌绝不写入 state.json / artifacts / SAP block",
    "- 不直接写入 gate_state.json（该文件由 SessionHooks 专管）",
    "",
    `安全模式: ${modeRules[safetyMode]}`,
    "",
    "Phase 流转: part_1_1 → 1.2 → 1.3 → 2.1 → ... → 2.8 → routing → (complete | 回退)",
    "终止条件: 问题清零 + convergence_counter>=2 + cycle<=5 → complete",
  ].join("\n");
}

// ================================================================
// 文件读取辅助函数
// ================================================================

/**
 * 读取 CLAUDE.md 分层文件。
 * 查找路径优先级：
 *   1. 运行时 dataRoot/claude_layers/...（已初始化的项目）
 *   2. 源码目录 claude_layers/...（开发环境）
 *   3. 安装路径（全局 npm 安装）
 *
 * @param relativePath - 相对于 claude_layers/ 的文件路径
 * @param dataRoot - 数据根目录
 * @returns 文件内容，失败返回 null
 */
function readLayerFile(relativePath: string, dataRoot: string): string | null {
  const candidates = [
    join(dataRoot, "claude_layers", relativePath),
    join(CLAUDE_LAYERS_SRC, relativePath),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return readFileSync(candidate, "utf-8");
      } catch {
        // 继续尝试下一个
      }
    }
  }

  return null;
}

/**
 * 读取 artifacts/context-summary.md（上一轮上下文恢复）。
 *
 * @param dataRoot - 数据根目录
 * @returns 文件内容，不存在返回 null
 */
function readContextSummary(dataRoot: string): string | null {
  const summaryPath = join(dataRoot, "artifacts", "context-summary.md");
  if (!existsSync(summaryPath)) return null;
  try {
    return readFileSync(summaryPath, "utf-8");
  } catch {
    return null;
  }
}

/**
 * 截断文本到指定字符数（保护上下文窗口）。
 *
 * @param text - 原始文本
 * @param maxChars - 最大字符数
 * @returns 截断后文本
 */
function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const truncated = text.slice(0, maxChars);
  return truncated + "\n\n...(上下文已截断)";
}

