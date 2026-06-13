/**
 * Shared Hook Utilities —— 跨 Hook 共享工具函数
 * ==============================================
 *
 * 本模块提供所有四个 SessionHook（session-start / pre-tool-use /
 * post-tool-use / session-end）共用的底层工具函数，消除跨文件重复代码。
 *
 * 导出内容：
 *   - 数据根目录解析   → dataRoot()
 *   - GateState 读写    → readGateState() / writeGateState()
 *   - LoopState 读写    → readLoopState()
 *   - 分层文件读取      → readLayerFile() / readContextSummary()
 *   - 令牌估算与截断    → estimateTokens() / truncateText()
 *   - 路径提取与校验    → extractFilePath() / isProtectedPath()
 *   - 审计日志          → sanitizeForLog() / appendAuditLog()
 *   - 令牌匹配          → TOKEN_PATTERNS (regex 数组)
 *
 * @module common
 * @version 0.1.0
 */

import {
  readFileSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  appendFileSync,
} from "fs";
import { join } from "path";
import type {
  GateState,
  LoopState,
  AuditEntry,
} from "../types.js";
import { DEFAULT_GATE_STATE } from "../types.js";

// ================================================================
// 配置常量
// ================================================================

/**
 * 数据根目录 —— 由环境变量 LOOP_COPILOT_DATA_ROOT 控制，默认 .copilot/loop-copilot。
 */
export function dataRoot(): string {
  return process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";
}

/**
 * CLAUDE.md 分层模板源码目录路径。
 * 从 hooks/ 目录向上两级（src/ → 项目根/）定位 claude_layers/。
 */
export function claudeLayersSrc(): string {
  // import.meta 路径在 Bun 编译后可能不同，优先用相对路径推导
  const metaDir =
    (globalThis as Record<string, unknown>).import &&
    typeof (globalThis as Record<string, unknown>).import === "object"
      ? ((globalThis as Record<string, unknown>).import as { meta?: { dirname?: string } }).meta
          ?.dirname
      : undefined;

  if (metaDir) {
    return join(metaDir, "..", "..", "claude_layers");
  }
  return join(__dirname, "..", "..", "claude_layers");
}

// ================================================================
// Token 估算
// ================================================================

/**
 * 粗略估算文本的 token 数量。
 *
 * 保守估计：
 *   - ASCII 字符：每 4 字符 ≈ 1 token
 *   - 非 ASCII 字符（中文等）：每字符 ≈ 1 token
 *
 * @param text - 待估算的文本
 * @returns 估算的 token 数（向上取整）
 */
export function estimateTokens(text: string): number {
  let count = 0;
  for (const ch of text) {
    count += ch.charCodeAt(0) > 127 ? 1 : 0.25;
  }
  return Math.ceil(count);
}

// ================================================================
// 文本截断
// ================================================================

/**
 * 按字符数截断文本（保护上下文窗口）。
 *
 * @param text  - 原始文本
 * @param maxChars - 最大字符数
 * @returns 截断后文本（超限时追加截断标记）
 */
export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + "\n\n...(上下文已截断)";
}

// ================================================================
// GateState 读写
// ================================================================

/**
 * 读取 GateState（闸门状态）。
 *
 * 优先从 gate_state.json 读取，合并默认值以填充缺失字段。
 * 文件不存在或解析失败时返回默认值。
 *
 * @param root - 数据根目录
 * @returns GateState 对象
 */
export function readGateState(root: string): GateState {
  const gatePath = join(root, "gate_state.json");
  if (!existsSync(gatePath)) return { ...DEFAULT_GATE_STATE };
  try {
    return {
      ...DEFAULT_GATE_STATE,
      ...JSON.parse(readFileSync(gatePath, "utf-8")),
    };
  } catch {
    return { ...DEFAULT_GATE_STATE };
  }
}

/**
 * 写回 GateState。
 *
 * 简单实现：直接序列化写入（生产环境应使用 lock.ts 的原子写入协议）。
 *
 * @param root  - 数据根目录
 * @param state - 待写入的 GateState
 */
export function writeGateState(root: string, state: GateState): void {
  const gatePath = join(root, "gate_state.json");
  if (!existsSync(root)) mkdirSync(root, { recursive: true });
  writeFileSync(gatePath, JSON.stringify(state, null, 2), "utf-8");
}

// ================================================================
// LoopState 读取
// ================================================================

/**
 * 读取 LoopState（文件状态机核心）。
 *
 * 注意：Hook 层仅读取 state.json，不写入（写入由 Agent 负责）。
 *
 * @param root - 数据根目录
 * @returns LoopState 对象，文件不存在或解析失败返回 null
 */
export function readLoopState(root: string): LoopState | null {
  const statePath = join(root, "state.json");
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, "utf-8"));
  } catch {
    return null;
  }
}

// ================================================================
// 分层文件读取
// ================================================================

/**
 * 读取 CLAUDE.md 分层指令文件。
 *
 * 查找优先级：
 *   1. <dataRoot>/claude_layers/<relativePath>  （已初始化项目）
 *   2. <srcDir>/../../claude_layers/<relativePath>（源码目录/开发环境）
 *
 * @param relativePath - 相对于 claude_layers/ 的文件路径
 * @param root         - 数据根目录
 * @returns 文件内容，失败返回 null
 */
export function readLayerFile(
  relativePath: string,
  root: string
): string | null {
  const candidates = [
    join(root, "claude_layers", relativePath),
    join(claudeLayersSrc(), relativePath),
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
 * @param root - 数据根目录
 * @returns 文件内容，不存在返回 null
 */
export function readContextSummary(root: string): string | null {
  const summaryPath = join(root, "artifacts", "context-summary.md");
  if (!existsSync(summaryPath)) return null;
  try {
    return readFileSync(summaryPath, "utf-8");
  } catch {
    return null;
  }
}

// ================================================================
// 路径提取与校验
// ================================================================

/** 受保护路径列表——Agent 不得写入 */
const PROTECTED_PATHS = ["gate_state.json", ".state_lock", ".gate_lock"];

/**
 * 从工具参数中提取文件路径。
 *
 * 兼容 camelCase (filePath) 和 snake_case (file_path) 两种命名。
 *
 * @param args - 工具调用参数
 * @returns 文件路径字符串，未找到返回 null
 */
export function extractFilePath(args: Record<string, unknown>): string | null {
  if (typeof args.file_path === "string") return args.file_path;
  if (typeof args.filePath === "string") return args.filePath;
  return null;
}

/**
 * 检查路径是否为受保护的 gate/state 文件。
 *
 * 匹配规则：
 *   - 路径包含 .../loop-copilot/<protected_>
 *   - 文件基名（basename）等于 <protected_>
 *
 * @param filePath - 文件路径
 * @returns 是否为受保护路径
 */
export function isProtectedPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const basename = normalized.split("/").pop() || "";

  return PROTECTED_PATHS.some(
    (protected_) =>
      normalized.includes(`/loop-copilot/${protected_}`) ||
      basename === protected_
  );
}

// ================================================================
// 审计日志
// ================================================================

/**
 * 审计日志追加路径（相对于 dataRoot）。
 */
const AUDIT_LOG_RELATIVE = "runs.log";

/** 令牌模式——审计日志自动替换为 [REDACTED] */
export const TOKEN_PATTERNS: RegExp[] = [
  /ghp_[A-Za-z0-9_]{36,}/,
  /github_pat_[A-Za-z0-9_]{50,}/,
  /gho_[A-Za-z0-9_]{36,}/,
  /ghu_[A-Za-z0-9_]{36,}/,
  /ghs_[A-Za-z0-9_]{36,}/,
  /ghr_[A-Za-z0-9_]{36,}/,
  /sk-[A-Za-z0-9]{32,}/,
  /sk-ant-[A-Za-z0-9_-]{50,}/,
  /AIza[0-9A-Za-z_-]{35}/,
];

/**
 * 审查文本中的敏感令牌——替换为 [REDACTED]。
 *
 * 用于审计日志写入前过滤，确保令牌不写入 runs.log。
 *
 * @param text - 原始文本
 * @returns 审查后的文本
 */
export function sanitizeForLog(text: string): string {
  let sanitized = text;
  for (const pattern of TOKEN_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED]");
  }
  return sanitized;
}

/**
 * 截断字符串到指定长度（用于日志参数摘要）。
 *
 * @param value - 原始值
 * @param maxLen - 最大长度
 * @returns 截断后字符串
 */
export function truncateForLog(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  return value.slice(0, maxLen) + "...(truncated)";
}

/**
 * 追加审计日志条目到 runs.log（JSON 行格式）。
 *
 * 自动执行令牌审查（sanitizeForLog）。
 *
 * @param root  - 数据根目录
 * @param entry - 审计条目
 */
export function appendAuditLog(root: string, entry: AuditEntry): void {
  const logPath = join(root, AUDIT_LOG_RELATIVE);

  // 审查后写入
  const cleanEntry = {
    ...entry,
    args_summary: sanitizeForLog(entry.args_summary),
    result_summary: sanitizeForLog(entry.result_summary),
  };

  try {
    if (!existsSync(root)) mkdirSync(root, { recursive: true });
    appendFileSync(logPath, JSON.stringify(cleanEntry) + "\n", "utf-8");
  } catch (err) {
    // 审计日志写入失败为软错误——不应阻断工具链
    if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
      console.error(
        `[common] 审计日志写入失败: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
}

/**
 * 从工具参数构造摘要文本（用于审计日志）。
 *
 * 截断保护——防止超大参数撑爆日志行。
 *
 * @param args - 工具参数
 * @returns 参数摘要文本
 */
export function summarizeArgs(args: Record<string, unknown>): string {
  if (args.command) {
    return truncateForLog(String(args.command), 200);
  }
  if (args.file_path || args.filePath) {
    return String(args.file_path || args.filePath);
  }
  if (args.pattern) {
    return `grep: ${truncateForLog(String(args.pattern), 100)}`;
  }
  if (args.glob) {
    return `glob: ${truncateForLog(String(args.glob), 100)}`;
  }
  return truncateForLog(JSON.stringify(args), 200);
}

/**
 * 从工具结果构造摘要文本（用于审计日志）。
 *
 * @param result - 工具执行结果
 * @returns 结果摘要文本
 */
export function summarizeResult(
  result?: { content?: unknown; error?: string; [key: string]: unknown }
): string {
  if (!result) return "无结果";
  if (result.error) return `错误: ${truncateForLog(result.error, 100)}`;
  if (typeof result.content === "string") {
    return truncateForLog(result.content, 200);
  }
  return "非文本结果";
}
