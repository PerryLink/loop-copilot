/**
 * PostToolUse Hook —— 事后审计 + 计数器更新 + L1/L2/L3 模式感知日志
 * ==================================================================
 *
 * 在每次工具调用完成后触发。职责：仅审计，不拦截。
 *
 * 职责：
 * 1. 审计日志写入 —— 每次工具调用后追加 JSON 行到 runs.log
 * 2. 文件变更计数 —— Write/Edit/Bash 操作递增 gate_state.file_change_count
 * 3. 越权写入检测 —— 比对目标路径与 allowed_file_scope
 * 4. 模式感知行为 —— L1 详细/L2 标准/L3 精简日志详细度
 * 5. L1/L2/L3 文件变更上限告警 —— 10/30/100 次阈值
 *
 * L1/L2/L3 模式感知差异：
 *
 * | 维度        | L1 (safe)                | L2 (auto)              | L3 (unsafe)         |
 * |------------|--------------------------|------------------------|---------------------|
 * | 日志详细度   | 完整参数+结果+路径        | 完整参数+路径，无结果   | 仅时间戳+工具名      |
 * | 越权→反馈   | additionalContext 注入    | 仅 warning             | 静默(仅写 alerts)    |
 * | 变更上限    | 10 次触发告警             | 30 次触发告警          | 100 次触发告警       |
 *
 * Token 节省效果：
 *   无额外 token 开销（仅追加审计日志，不注入上下文）
 *
 * @module post-tool-use
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync, appendFileSync } from "fs";
import { join } from "path";
import type {
  PostToolUseInput,
  PostToolUseResult,
  LoopState,
  GateState,
  SafetyMode,
  AuditEntry,
} from "../types.js";
import { DEFAULT_LOOP_STATE, DEFAULT_GATE_STATE } from "../types.js";

// ================================================================
// 配置常量
// ================================================================

/** 数据根目录 */
const DATA_ROOT = () =>
  process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";

/** Hook 版本号，用于审计条目 */
const HOOK_VERSION = "0.1.0";

/** L1 安全模式：文件变更告警阈值 */
const FILE_CHANGE_WARN_L1 = 10;
/** L2 自动模式：文件变更告警阈值 */
const FILE_CHANGE_WARN_L2 = 30;
/** L3 无限制模式：文件变更告警阈值 */
const FILE_CHANGE_WARN_L3 = 100;

/** 变更计数类的工具名：Write / Edit / Bash（可能产生文件副作用） */
const MUTATING_TOOLS = new Set(["Write", "Edit", "Bash"]);

/** 令牌模式正则——审计日志自动过滤 */
const TOKEN_PATTERNS = [
  /ghp_[A-Za-z0-9_]{36,}/g,
  /github_pat_[A-Za-z0-9_]{50,}/g,
  /gho_[A-Za-z0-9_]{36,}/g,
  /ghu_[A-Za-z0-9_]{36,}/g,
  /ghs_[A-Za-z0-9_]{36,}/g,
  /ghr_[A-Za-z0-9_]{36,}/g,
  /sk-[A-Za-z0-9]{32,}/g,
  /sk-ant-[A-Za-z0-9_-]{50,}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
];

// ================================================================
// 状态文件读写
// ================================================================

/**
 * 读取 GateState（闸门状态）。
 * 仅 SessionHooks / Watchdog 可写，此处只增改计数器。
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
 * 原子写入 GateState。
 * 简单实现：直接写入（生产环境应使用 lock.ts 的 .lock + .tmp → rename 模式）。
 */
function writeGateState(dataRoot: string, state: GateState): void {
  const gatePath = join(dataRoot, "gate_state.json");
  if (!existsSync(dataRoot)) mkdirSync(dataRoot, { recursive: true });
  writeFileSync(gatePath, JSON.stringify(state, null, 2), "utf-8");
}

/**
 * 读取 LoopState（文件状态机核心）。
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
 * onPostToolUse —— PostToolUse Hook 的主回调函数。
 *
 * 由 Copilot SDK 在每次工具调用完成后调用。
 * 负责审计日志写入、计数器更新、越权检测。
 * 注意：PostToolUse 仅审计，不拦截——拦截由 PreToolUse 负责。
 *
 * @param input - SDK 传入的工具调用完成信息
 * @returns PostToolUseResult - 可选的 additionalContext / warning
 */
export async function onPostToolUse(
  input: PostToolUseInput
): Promise<PostToolUseResult> {
  const { toolName, toolCallId, args, result, error, sessionId, agentId } = input;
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

  // ── 2. 更新 GateState 计数器 ──
  gate.last_post_tool_use_at = now;
  gate.last_session_hook_at = now;

  // 文件变更计数（仅 Write / Edit / Bash 可能产生文件副作用）
  if (MUTATING_TOOLS.has(toolName)) {
    gate.file_change_count += 1;
  }

  // ── 3. 越权写入检测 ──
  const outOfScope = detectOutOfScope(toolName, args, loopState);
  if (outOfScope) {
    gate.watchdog.alerts_fired.push(
      `[OUT_OF_SCOPE] ${toolName} → ${extractFilePath(args)} at ${now}`
    );
  }

  writeGateState(dataRoot, gate);

  // ── 4. 审计日志写入 ──
  const auditEntry = buildAuditEntry(
    toolName,
    toolCallId,
    args,
    result,
    error,
    now,
    currentCycle,
    currentPhase,
    safetyMode,
    outOfScope
  );
  appendAuditLog(dataRoot, auditEntry);

  // ── 5. 模式感知告警 ──
  const fileChangeWarnThreshold = getFileChangeThreshold(safetyMode);
  let additionalContext: string | undefined;
  let warning: string | undefined;

  if (gate.file_change_count >= fileChangeWarnThreshold) {
    warning = `[PostToolUse] 文件变更次数已达 ${gate.file_change_count}（模式 ${safetyMode} 阈值 ${fileChangeWarnThreshold}）`;

    // L1 模式：通过 additionalContext 向 agent 反馈
    if (safetyMode === "L1") {
      additionalContext = [
        `[PostToolUse GUARD] 文件变更告警:`,
        `  累计变更: ${gate.file_change_count} 次`,
        `  安全模式: ${safetyMode} (阈值: ${fileChangeWarnThreshold})`,
        `  越权操作: ${outOfScope ? "检测到" : "未检测到"}`,
        ``,
        `  请检查是否有过多不必要的文件操作。`,
      ].join("\n");
    }

    // L2 模式：writeGateState 写入 alerts_fired
    if (safetyMode === "L2") {
      gate.watchdog.alerts_fired.push(
        `[FILE_CHANGE_WARN] count=${gate.file_change_count} threshold=${fileChangeWarnThreshold} at ${now}`
      );
      writeGateState(dataRoot, gate);
    }

    // L3 模式：仅写 warning，不注入上下文
    // （warning 已在上面统一设置）
  }

  // 越权告警 → L1/L2 模式下注入反馈
  if (outOfScope) {
    const scopeMsg = `[PostToolUse] ⚠ 越权操作检测: ${toolName} → ${extractFilePath(args)}`;

    if (safetyMode === "L1") {
      additionalContext = (additionalContext || "") + "\n" + [
        `[PostToolUse GUARD] 越权操作警告:`,
        `  工具: ${toolName}`,
        `  目标路径: ${extractFilePath(args)}`,
        `  当前 phase: ${currentPhase}`,
        `  允许范围: ${loopState?.phase_contracts?.contracts[currentPhase]?.allowed_file_scope?.join(", ") || "未定义"}`,
        ``,
        `  写入路径不在 phase 合约允许的文件作用域内。请确认是否需要回退。`,
      ].join("\n");
    }
  }

  return {
    additionalContext,
    warning,
  };
}

// ================================================================
// 越权检测
// ================================================================

/**
 * 检测工具调用是否超出当前 phase 允许的文件作用域。
 *
 * 算法：
 *   1. 提取 file_path = args.file_path
 *   2. 读取 state.json → phase_contracts.contracts[phase].allowed_file_scope
 *   3. 路径前缀匹配 → 不在允许范围内 → OUT_OF_SCOPE_WRITE
 *
 * @param toolName - 工具名称
 * @param args - 工具参数
 * @param loopState - 当前状态
 * @returns 是否越权
 */
function detectOutOfScope(
  toolName: string,
  args: Record<string, unknown>,
  loopState: LoopState | null
): boolean {
  // 仅 Write / Edit 操作需要检查文件作用域
  if (toolName !== "Write" && toolName !== "Edit") return false;
  if (!loopState?.phase_contracts?.contracts) return false;

  const filePath = extractFilePath(args);
  if (!filePath) return false;

  const phase = loopState.progress.phase;
  const contract = loopState.phase_contracts.contracts[phase];
  if (!contract?.allowed_file_scope || contract.allowed_file_scope.length === 0) {
    return false; // 未定义作用域 → 不拦截
  }

  // 检查路径是否在任何允许的作用域内
  const normalizedPath = filePath.replace(/\\/g, "/");
  const inScope = contract.allowed_file_scope.some((scope) => {
    // 简单前缀匹配 + glob 风格通配
    const normalizedScope = scope.replace(/\\/g, "/");
    if (normalizedScope.endsWith("/**")) {
      const base = normalizedScope.slice(0, -3);
      return normalizedPath.startsWith(base);
    }
    return normalizedPath.startsWith(normalizedScope) || normalizedPath === normalizedScope;
  });

  return !inScope;
}

/**
 * 从工具参数中提取文件路径。
 *
 * @param args - 工具参数
 * @returns 文件路径字符串，提取不到返回 null
 */
function extractFilePath(args: Record<string, unknown>): string | null {
  // Write: args.file_path
  if (typeof args.file_path === "string") return args.file_path;
  // Edit: args.file_path
  if (typeof args.filePath === "string") return args.filePath;
  // Bash: 可能含 cd / 路径，但不易解析，跳过
  return null;
}

// ================================================================
// 审计日志构建
// ================================================================

/**
 * 构建单条审计日志条目。
 *
 * 包含字段：
 * - cycle / phase / tool / tool_call_id
 * - args_summary / result_summary（截断保护）
 * - timestamp / safety_mode / file_paths_affected
 * - out_of_scope / hook_version
 *
 * 自动过滤令牌模式（ghp_* 等）。
 *
 * @returns AuditEntry
 */
function buildAuditEntry(
  toolName: string,
  toolCallId: string,
  args: Record<string, unknown>,
  result: { content?: unknown; error?: string; [key: string]: unknown } | undefined,
  error: string | undefined,
  timestamp: string,
  cycle: number,
  phase: string,
  safetyMode: string,
  outOfScope: boolean
): AuditEntry {
  // 提取受影响的文件路径
  const filePaths: string[] = [];
  const fp = extractFilePath(args);
  if (fp) filePaths.push(fp);

  // 构建参数摘要（滤除令牌模式，截断至 200 字符）
  let argsStr = sanitizeTokens(JSON.stringify(args));
  if (argsStr.length > 200) {
    argsStr = argsStr.slice(0, 200) + "...(截断)";
  }

  // 构建结果摘要（截断至 200 字符）
  let resultStr = "";
  if (error) {
    resultStr = `ERROR: ${error}`;
  } else if (result) {
    resultStr = sanitizeTokens(JSON.stringify(result));
  }
  if (resultStr.length > 200) {
    resultStr = resultStr.slice(0, 200) + "...(截断)";
  }

  return {
    cycle,
    phase,
    tool: toolName,
    tool_call_id: toolCallId,
    args_summary: argsStr,
    result_summary: resultStr,
    timestamp,
    safety_mode: safetyMode,
    file_paths_affected: filePaths,
    out_of_scope: outOfScope,
    hook_version: HOOK_VERSION,
  };
}

/**
 * 滤除文本中的令牌模式。
 *
 * @param text - 待清理文本
 * @returns 清理后文本（令牌部分替换为 [REDACTED]）
 */
function sanitizeTokens(text: string): string {
  let cleaned = text;
  for (const pattern of TOKEN_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[REDACTED_TOKEN]");
  }
  return cleaned;
}

/**
 * 追加审计日志行到 runs.log。
 * 每行一条 JSON（JSONL 格式），用于后续查询和聚合。
 *
 * @param dataRoot - 数据根目录
 * @param entry - 审计条目
 */
function appendAuditLog(dataRoot: string, entry: AuditEntry): void {
  const logPath = join(dataRoot, "runs.log");
  try {
    appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf-8");
  } catch {
    // 静默失败——审计日志写入不应阻断主流程
  }
}

// ================================================================
// 模式感知辅助
// ================================================================

/**
 * 根据安全模式返回文件变更告警阈值。
 *
 * L1 (safe):   10 次 → 告警
 * L2 (auto):   30 次 → 告警
 * L3 (unsafe): 100 次 → 告警
 *
 * @param safetyMode - 当前安全模式
 * @returns 告警阈值
 */
function getFileChangeThreshold(safetyMode: SafetyMode): number {
  switch (safetyMode) {
    case "L1":
      return FILE_CHANGE_WARN_L1;
    case "L2":
      return FILE_CHANGE_WARN_L2;
    case "L3":
      return FILE_CHANGE_WARN_L3;
    default:
      return FILE_CHANGE_WARN_L2;
  }
}

// ================================================================
// 模式感知日志（L1 详细 / L2 标准 / L3 精简）
// ================================================================

/**
 * 生成模式感知的 debug 日志消息。
 * 仅在 LOOP_COPILOT_LOG_LEVEL=debug 时调用。
 *
 * L1 详细: 完整参数 + 结果 + 路径
 * L2 标准: 完整参数 + 路径，无结果
 * L3 精简: 仅时间戳 + 工具名
 *
 * @param input - PostToolUse 输入
 * @param safetyMode - 安全模式
 * @param outOfScope - 是否越权
 * @returns 格式化的日志字符串
 */
export function formatDebugLog(
  input: PostToolUseInput,
  safetyMode: SafetyMode,
  outOfScope: boolean
): string {
  const { toolName, args, result, error } = input;
  const now = new Date().toISOString();
  const fp = extractFilePath(args);

  const base = `[post-tool-use ${safetyMode}] ${now} | ${toolName}`;

  switch (safetyMode) {
    case "L1": {
      // 完整参数 + 结果 + 路径
      const parts = [base];
      if (fp) parts.push(`path=${fp}`);
      parts.push(`args=${sanitizeTokens(JSON.stringify(args)).slice(0, 300)}`);
      if (error) parts.push(`error=${error}`);
      else if (result) parts.push(`result=${sanitizeTokens(JSON.stringify(result)).slice(0, 200)}`);
      if (outOfScope) parts.push(`OUT_OF_SCOPE`);
      return parts.join(" | ");
    }
    case "L2": {
      // 完整参数 + 路径，无结果
      const parts = [base];
      if (fp) parts.push(`path=${fp}`);
      parts.push(`args=${sanitizeTokens(JSON.stringify(args)).slice(0, 300)}`);
      if (outOfScope) parts.push(`OUT_OF_SCOPE`);
      return parts.join(" | ");
    }
    case "L3":
    default: {
      // 仅时间戳 + 工具名
      if (outOfScope) return `${base} | OUT_OF_SCOPE`;
      return base;
    }
  }
}
