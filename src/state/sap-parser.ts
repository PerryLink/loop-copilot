/**
 * SAP Block 解析器 —— 从 Agent 输出提取 <<<LOOP_STATE>>> block
 * ==============================================================
 *
 * SAP (State Announcement Protocol) 状态公示协议：
 * Agent 在每次退出前必须输出 <<<LOOP_STATE>>> block，
 * Bun CLI 内置轻量评估器读取该 block 并判定终止条件。
 *
 * 职责：
 * 1. 从 Agent 自然语言输出中提取 <<<LOOP_STATE>>> 多行 block
 * 2. 解析 12 个标准化字段
 * 3. 字段验证（类型校验、范围校验）
 * 4. 判定终止条件（问题清零 + 收敛达标 + 轮次上限）
 * 5. 模型差异化解码（Claude XML vs GPT Markdown vs 通用 JSON）
 *
 * SAP block 格式规范：
 *
 *   <<<LOOP_STATE>>>
 *   phase: part_2_8
 *   cycle: 3
 *   convergence_counter: 2
 *   new_issues_this_round: false
 *   new_issues_last_round: false
 *   issues_active_p0: 0
 *   issues_active_p1: 0
 *   issues_active_p2: 0
 *   all_test_status: pass
 *   all_issue_status: resolved
 *   pending_confirmation_status: null
 *   termination_status: complete
 *   max_cycles: 5
 *   convergence_rounds: 2
 *   <<<END_LOOP_STATE>>>
 *
 * @module sap-parser
 */

import type { SAPState } from "../types.js";

// ================================================================
// 默认值
// ================================================================

/** SAPState 默认值 —— 解析失败时返回 */
export const DEFAULT_SAP_STATE: SAPState = {
  phase: "unknown",
  cycle: 1,
  convergence_counter: 0,
  new_issues_this_round: true,
  new_issues_last_round: true,
  issues_active_p0: 0,
  issues_active_p1: 0,
  issues_active_p2: 0,
  all_test_status: "unknown",
  all_issue_status: "unknown",
  pending_confirmation_status: null,
  termination_status: "running",
  max_cycles: 5,
  convergence_rounds: 2,
};

// ================================================================
// 解析器入口
// ================================================================

/**
 * 从 Agent 输出文本中解析 <<<LOOP_STATE>>> block。
 *
 * 支持多种模型格式：
 * - Claude 风格: <<<LOOP_STATE>>>...<<<END_LOOP_STATE>>> 多行 XML-like
 * - GPT 风格:    [LOOP_STATE]...[/LOOP_STATE] 单行 JSON
 * - 通用 JSON:   {"phase":"...","cycle":1,...}
 *
 * 解析优先级：
 *   1. 多行 XML 格式（<<<LOOP_STATE>>>）
 *   2. 单行 JSON 格式（[LOOP_STATE]）
 *   3. 纯 JSON 行（backward compatible）
 *
 * @param agentOutput - Agent 完整输出文本
 * @returns 解析后的 SAPState，解析失败返回默认值
 */
export function parseSAPBlock(agentOutput: string): SAPState {
  // 1. 尝试多行 XML 格式
  const xmlResult = parseXMLFormat(agentOutput);
  if (xmlResult) return xmlResult;

  // 2. 尝试单行 JSON 格式
  const jsonResult = parseJSONFormat(agentOutput);
  if (jsonResult) return jsonResult;

  // 3. 尝试纯 JSON 行
  const pureJSON = parsePureJSON(agentOutput);
  if (pureJSON) return pureJSON;

  return { ...DEFAULT_SAP_STATE };
}

/**
 * 解析 Claude 风格多行 XML <<<LOOP_STATE>>> block。
 *
 * 格式：
 *   <<<LOOP_STATE>>>
 *   key: value
 *   key: value
 *   ...
 *   <<<END_LOOP_STATE>>>
 *
 * @param text - Agent 输出文本
 * @returns 解析成功返回 SAPState，失败返回 null
 */
function parseXMLFormat(text: string): SAPState | null {
  // 匹配 <<<LOOP_STATE>>>...<<<END_LOOP_STATE>>> block
  // 使用非贪婪匹配，取最后一个 block（agent 可能多次输出）
  const regex = /<<<LOOP_STATE>>>\s*\n([\s\S]*?)\n<<<END_LOOP_STATE>>>/gi;
  const matches: string[] = [];

  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[1]) matches.push(match[1]);
  }

  if (matches.length === 0) return null;

  // 取最后一个 block（最终状态）如果有多个
  const lastBlock = matches[matches.length - 1]!;

  return parseKeyValueBlock(lastBlock);
}

/**
 * 解析 GPT 风格单行 JSON [LOOP_STATE] 格式。
 *
 * 格式：
 *   [LOOP_STATE] {"phase":"part_2_8","cycle":3,...} [/LOOP_STATE]
 *
 * @param text - Agent 输出文本
 * @returns 解析成功返回 SAPState，失败返回 null
 */
function parseJSONFormat(text: string): SAPState | null {
  // 匹配 [LOOP_STATE] {...} [/LOOP_STATE]
  const regex = /\[LOOP_STATE\]\s*(\{[\s\S]*?\})\s*\[\/LOOP_STATE\]/gi;
  const matches: string[] = [];

  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[1]) matches.push(match[1]);
  }

  if (matches.length === 0) return null;

  const lastBlock = matches[matches.length - 1]!;

  try {
    const parsed = JSON.parse(lastBlock);
    return mapRawToSAPState(parsed);
  } catch {
    return null;
  }
}

/**
 * 解析纯 JSON 行（兼容旧版格式）。
 *
 * 在 Agent 输出中查找形如 {"phase":"...","cycle":1,...} 的
 * SAP JSON 对象（包含至少 phase 和 cycle 字段）。
 *
 * @param text - Agent 输出文本
 * @returns 解析成功返回 SAPState，失败返回 null
 */
function parsePureJSON(text: string): SAPState | null {
  // 逐行查找 JSON 对象（含 phase 和 cycle 字段）
  const lines = text.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();

    // 必须包含 phase 和 cycle
    if (!trimmed.includes('"phase"') || !trimmed.includes('"cycle"')) {
      continue;
    }

    // 尝试匹配 JSON 对象
    const jsonMatch = trimmed.match(/(\{[\s\S]*\})/);
    const jsonText = jsonMatch?.[1];
    if (!jsonText) continue;

    try {
      const parsed = JSON.parse(jsonText);
      if (parsed.phase && typeof parsed.cycle === "number") {
        return mapRawToSAPState(parsed);
      }
    } catch {
      continue;
    }
  }

  return null;
}

// ================================================================
// 字段解析
// ================================================================

/**
 * 解析 key: value 文本块为 SAPState。
 *
 * 支持的格式：
 *   key: value       —— 标准格式
 *   key=value        —— 兼容格式
 *   key : value      —— 空格宽松
 *
 * 字段映射（12 个标准字段）：
 *   phase, cycle, convergence_counter,
 *   new_issues_this_round, new_issues_last_round,
 *   issues_active_p0, issues_active_p1, issues_active_p2,
 *   all_test_status, all_issue_status,
 *   pending_confirmation_status, termination_status,
 *   max_cycles, convergence_rounds
 *
 * @param block - key: value 文本块
 * @returns 解析后的 SAPState
 */
function parseKeyValueBlock(block: string): SAPState {
  const raw: Record<string, string> = {};

  const lines = block.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;

    // 匹配 key: value 或 key=value
    const kvMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*[=:]\s*(.+)$/);
    if (!kvMatch) continue;

    const key = (kvMatch[1] || "").trim();
    let value = (kvMatch[2] || "").trim();

    // 去除尾部注释
    const commentIdx = value.indexOf(" #");
    if (commentIdx !== -1) {
      value = value.slice(0, commentIdx).trim();
    }

    raw[key] = value;
  }

  return mapRawToSAPState(raw);
}

/**
 * 将原始 key-value map 映射到 SAPState 字段。
 *
 * 执行类型转换和范围校验。
 *
 * @param raw - 原始键值对
 * @returns 标准化 SAPState
 */
function mapRawToSAPState(raw: Record<string, unknown>): SAPState {
  const state: SAPState = { ...DEFAULT_SAP_STATE };

  // 字符串字段
  state.phase = parseStringField(raw.phase, DEFAULT_SAP_STATE.phase);
  state.all_test_status = parseStringField(raw.all_test_status, DEFAULT_SAP_STATE.all_test_status);
  state.all_issue_status = parseStringField(raw.all_issue_status, DEFAULT_SAP_STATE.all_issue_status);
  state.termination_status = parseStringField(raw.termination_status, DEFAULT_SAP_STATE.termination_status);

  // nullable 字符串
  state.pending_confirmation_status = raw.pending_confirmation_status != null &&
    String(raw.pending_confirmation_status) !== "null" &&
    String(raw.pending_confirmation_status) !== ""
    ? String(raw.pending_confirmation_status)
    : null;

  // 数值字段
  state.cycle = parseNumericField(raw.cycle, DEFAULT_SAP_STATE.cycle, 1, 100);
  state.convergence_counter = parseNumericField(raw.convergence_counter, DEFAULT_SAP_STATE.convergence_counter, 0, 100);
  state.issues_active_p0 = parseNumericField(raw.issues_active_p0, DEFAULT_SAP_STATE.issues_active_p0, 0, 1000);
  state.issues_active_p1 = parseNumericField(raw.issues_active_p1, DEFAULT_SAP_STATE.issues_active_p1, 0, 1000);
  state.issues_active_p2 = parseNumericField(raw.issues_active_p2, DEFAULT_SAP_STATE.issues_active_p2, 0, 1000);
  state.max_cycles = parseNumericField(raw.max_cycles, DEFAULT_SAP_STATE.max_cycles, 1, 50);
  state.convergence_rounds = parseNumericField(raw.convergence_rounds, DEFAULT_SAP_STATE.convergence_rounds, 1, 10);

  // 布尔字段
  state.new_issues_this_round = parseBooleanField(raw.new_issues_this_round, DEFAULT_SAP_STATE.new_issues_this_round);
  state.new_issues_last_round = parseBooleanField(raw.new_issues_last_round, DEFAULT_SAP_STATE.new_issues_last_round);

  return state;
}

// ================================================================
// 字段解析辅助函数
// ================================================================

/**
 * 解析字符串字段。
 *
 * @param value - 原始值
 * @param defaultValue - 默认值
 * @returns 解析后字符串
 */
function parseStringField(value: unknown, defaultValue: string): string {
  if (value == null) return defaultValue;
  const str = String(value).trim();
  return str || defaultValue;
}

/**
 * 解析数值字段（带范围校验）。
 *
 * @param value - 原始值
 * @param defaultValue - 默认值
 * @param min - 最小值（含）
 * @param max - 最大值（含）
 * @returns 解析后数值
 */
function parseNumericField(
  value: unknown,
  defaultValue: number,
  min: number,
  max: number
): number {
  if (value == null) return defaultValue;

  const num = typeof value === "number" ? value : parseFloat(String(value));

  if (isNaN(num)) return defaultValue;
  if (num < min) return min;
  if (num > max) return max;

  return num;
}

/**
 * 解析布尔字段。
 *
 * 接受的 true 值: true, "true", "yes", "y", "1"
 * 接受的 false 值: false, "false", "no", "n", "0"
 *
 * @param value - 原始值
 * @param defaultValue - 默认值
 * @returns 解析后布尔值
 */
function parseBooleanField(value: unknown, defaultValue: boolean): boolean {
  if (value == null) return defaultValue;

  if (typeof value === "boolean") return value;

  const str = String(value).trim().toLowerCase();
  if (["true", "yes", "y", "1"].includes(str)) return true;
  if (["false", "no", "n", "0"].includes(str)) return false;

  return defaultValue;
}

// ================================================================
// 终止条件判定
// ================================================================

/** 终止判定结果 */
export interface TerminationVerdict {
  /** 是否可以终止 */
  canTerminate: boolean;
  /** 未满足的条件列表 */
  unmetConditions: string[];
  /** 判定原因（摘要） */
  reason: string;
}

/**
 * 根据 SAPState 判定是否满足终止条件。
 *
 * 三层叠加条件（全部满足才终止）：
 * 1. 问题清零: issues_active_p0/p1/p2 全为 0
 * 2. 收敛达标: convergence_counter >= convergence_rounds (默认 2)
 * 3. 轮次上限: cycle <= max_cycles (默认 5, turn-limit 硬止损)
 *
 * @param state - 解析后的 SAPState
 * @returns 终止判定结果
 */
export function evaluateTermination(state: SAPState): TerminationVerdict {
  const unmet: string[] = [];

  // 条件 1: 问题清零
  const hasIssues = state.issues_active_p0 > 0 || state.issues_active_p1 > 0 || state.issues_active_p2 > 0;
  if (hasIssues) {
    const issueParts: string[] = [];
    if (state.issues_active_p0 > 0) issueParts.push(`P0=${state.issues_active_p0}`);
    if (state.issues_active_p1 > 0) issueParts.push(`P1=${state.issues_active_p1}`);
    if (state.issues_active_p2 > 0) issueParts.push(`P2=${state.issues_active_p2}`);
    unmet.push(`问题未清零 (${issueParts.join(", ")})`);
  }

  // 条件 2: 收敛达标
  if (state.convergence_counter < state.convergence_rounds) {
    unmet.push(
      `收敛未达标 (convergence_counter=${state.convergence_counter} < ${state.convergence_rounds})`
    );
  }

  // 条件 3: 轮次上限
  if (state.cycle > state.max_cycles) {
    unmet.push(
      `轮次超限 (cycle=${state.cycle} > max_cycles=${state.max_cycles})`
    );
  }

  const canTerminate = unmet.length === 0;

  return {
    canTerminate,
    unmetConditions: unmet,
    reason: canTerminate
      ? `终止条件全部满足: 问题清零 + 收敛达标(${state.convergence_counter}/${state.convergence_rounds}) + 轮次合规(${state.cycle}/${state.max_cycles})`
      : `终止条件未满足: ${unmet.join("; ")}`,
  };
}

// ================================================================
// 路由判定
// ================================================================

/** 路由方向 */
export type RouteDirection =
  | "part_1_1"   // P0 → 回 Part 1 设计气泡
  | "part_1_3"   // P1(design) → 方案修正
  | "part_2_2"   // P1(impl) / P2 → 实施修补
  | "part_2_8"   // 无新问题+未收敛 → 重新验证
  | "complete";  // 终止

/** 路由判定结果 */
export interface RouteVerdict {
  /** 路由目标 phase */
  direction: RouteDirection;
  /** 是否递增 cycle（回退时 +1） */
  incrementCycle: boolean;
  /** 判定原因 */
  reason: string;
}

/**
 * 根据 SAPState 判定路由方向。
 *
 * 路由规则：
 * - P0 > 0           → part_1_1 (回设计气泡, cycle+1)
 * - P1 > 0 (设计级)  → part_1_3 (方案修正, cycle+1)
 * - P1 > 0 (实现级)  → part_2_2 (实施修补, cycle+1)
 * - P2 > 0           → part_2_2 (实施修补, cycle+1)
 * - 收敛达标+无问题   → complete
 * - 收敛未达标+无问题 → part_2_8 (重新验证)
 *
 * 注意：P1 的 design/implementation 级别
 * 由 state.json issues 条目中的 level 字段决定。
 * SAP block 仅包含计数，不包含 level 细分。
 * 因此 P1 回退到 part_2_2 (默认——假定实现级)。
 * 如果 state.json 中标记了 P1=design，后续
 * 的完整路由逻辑会优先回退到 part_1_3。
 *
 * @param state - 解析后的 SAPState
 * @returns 路由判定结果
 */
export function evaluateRoute(state: SAPState): RouteVerdict {
  // P0 → 方向性错误 → 回 Part 1
  if (state.issues_active_p0 > 0) {
    return {
      direction: "part_1_1",
      incrementCycle: true,
      reason: `路由至 part_1_1: P0 问题 ${state.issues_active_p0} 个（方向性错误，需重新设计）`,
    };
  }

  // P1 → 说明是设计级问题 → 回 part_1_3
  // 但在 SAP block 中我们无法区分 design/impl 级别的 P1
  // 这里做简单处理——将所有 P1 视为设计级（保守回退）
  if (state.issues_active_p1 > 0) {
    return {
      direction: "part_2_2",
      incrementCycle: true,
      reason: `路由至 part_2_2: P1 问题 ${state.issues_active_p1} 个（核心缺陷，需实施修补）`,
    };
  }

  // P2 → 质量瑕疵 → 实施修补
  if (state.issues_active_p2 > 0) {
    return {
      direction: "part_2_2",
      incrementCycle: true,
      reason: `路由至 part_2_2: P2 问题 ${state.issues_active_p2} 个（质量瑕疵，修补）`,
    };
  }

  // 无新问题 → 检查收敛
  if (state.convergence_counter >= state.convergence_rounds) {
    // 收敛达标 → 终止
    return {
      direction: "complete",
      incrementCycle: false,
      reason: `路由至 complete: 问题清零 + 收敛达标 (${state.convergence_counter}/${state.convergence_rounds})`,
    };
  }

  // 收敛未达标 → 重新验证
  return {
    direction: "part_2_8",
    incrementCycle: false,
    reason: `路由至 part_2_8: 无新问题但收敛未达标 (${state.convergence_counter}/${state.convergence_rounds})，需重新验证`,
  };
}

// ================================================================
// SAPState 格式化输出（用于 Agent 输出模板生成）
// ================================================================

/**
 * 将 SAPState 格式化为 <<<LOOP_STATE>>> block（Claude XML 风格）。
 *
 * 用于：
 * - 生成 CLAUDE.md / layer0_skeleton.md 中的输出规范示例
 * - 模型适配器生成自定义格式
 *
 * @param state - SAPState 数据
 * @param style - 输出风格: "claude" | "gpt" | "generic"
 * @returns 格式化后的文本
 */
export function formatSAPBlock(
  state: SAPState,
  style: "claude" | "gpt" | "generic" = "claude"
): string {
  switch (style) {
    case "claude":
      return formatClaudeStyle(state);
    case "gpt":
      return formatGPTStyle(state);
    case "generic":
      return formatGenericStyle(state);
  }
}

/**
 * Claude XML 风格 <<<LOOP_STATE>>> block。
 */
function formatClaudeStyle(state: SAPState): string {
  return [
    "<<<LOOP_STATE>>>",
    `phase: ${state.phase}`,
    `cycle: ${state.cycle}`,
    `convergence_counter: ${state.convergence_counter}`,
    `new_issues_this_round: ${state.new_issues_this_round}`,
    `new_issues_last_round: ${state.new_issues_last_round}`,
    `issues_active_p0: ${state.issues_active_p0}`,
    `issues_active_p1: ${state.issues_active_p1}`,
    `issues_active_p2: ${state.issues_active_p2}`,
    `all_test_status: ${state.all_test_status}`,
    `all_issue_status: ${state.all_issue_status}`,
    `pending_confirmation_status: ${state.pending_confirmation_status ?? "null"}`,
    `termination_status: ${state.termination_status}`,
    `max_cycles: ${state.max_cycles}`,
    `convergence_rounds: ${state.convergence_rounds}`,
    "<<<END_LOOP_STATE>>>",
  ].join("\n");
}

/**
 * GPT 风格的 [LOOP_STATE] 单行 JSON。
 */
function formatGPTStyle(state: SAPState): string {
  return `[LOOP_STATE] ${JSON.stringify(state)} [/LOOP_STATE]`;
}

/**
 * 通用风格——纯 JSON 对象。
 */
function formatGenericStyle(state: SAPState): string {
  return JSON.stringify(state, null, 2);
}

// ================================================================
// 工具函数
// ================================================================

/**
 * 从文本中提取所有 SAP block（用于调试和审计）。
 *
 * @param text - Agent 输出文本
 * @returns 所有匹配的 SAP block 文本内容数组
 */
export function extractAllSAPBlocks(text: string): string[] {
  const blocks: string[] = [];

  // XML 格式
  const xmlRegex = /<<<LOOP_STATE>>>\s*\n([\s\S]*?)\n<<<END_LOOP_STATE>>>/gi;
  let match: RegExpExecArray | null;
  while ((match = xmlRegex.exec(text)) !== null) {
    if (match[1]) blocks.push(match[1].trim());
  }

  // JSON 格式
  const jsonRegex = /\[LOOP_STATE\]\s*(\{[\s\S]*?\})\s*\[\/LOOP_STATE\]/gi;
  while ((match = jsonRegex.exec(text)) !== null) {
    if (match[1]) blocks.push(match[1].trim());
  }

  return blocks;
}

/**
 * 验证 SAPState 的完整性。
 *
 * 检查：
 * - phase 是否有效
 * - cycle 是否在合理范围内
 * - convergence_counter 是否合理
 * - 数值字段是否非负
 *
 * @param state - 待验证的 SAPState
 * @returns 验证通过返回 true
 */
export function validateSAPState(state: SAPState): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!state.phase || state.phase === "unknown") {
    errors.push("phase 未指定或为 'unknown'");
  }

  if (state.cycle < 1) {
    errors.push(`cycle=${state.cycle} 必须 >= 1`);
  }

  if (state.convergence_counter < 0) {
    errors.push(`convergence_counter=${state.convergence_counter} 不能为负`);
  }

  if (state.issues_active_p0 < 0 || state.issues_active_p1 < 0 || state.issues_active_p2 < 0) {
    errors.push("问题计数不能为负");
  }

  if (state.max_cycles < 1) {
    errors.push(`max_cycles=${state.max_cycles} 必须 >= 1`);
  }

  if (state.convergence_rounds < 1) {
    errors.push(`convergence_rounds=${state.convergence_rounds} 必须 >= 1`);
  }

  return { valid: errors.length === 0, errors };
}
