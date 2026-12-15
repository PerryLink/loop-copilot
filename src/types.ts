/**
 * loop-copilot 共享类型系统
 * ========================
 * 定义项目中所有核心接口、枚举和类型别名。
 * 所有模块（auth、hooks、state、CLI）统一引用本文件的类型。
 *
 * @module types
 * @version 0.1.0
 */

// ================================================================
// 阶段枚举
// ================================================================

/**
 * 所有可能的 Phase 标识符。
 *
 * Part 1 "设计气泡"（同一次会话内完成）：
 *   part_1_1 → part_1_2 → part_1_3
 *
 * Part 2 单 phase 执行（每会话一个子 phase）：
 *   part_2_1 → part_2_2 → ... → part_2_8 → routing
 */
export const PhaseEnum = {
  /* ── Part 1: 设计气泡 ── */
  PART_1_1_BRAINSTORMING: "part_1_1",
  PART_1_2_RESEARCH: "part_1_2",
  PART_1_3_SOLUTION: "part_1_3",

  /* ── Part 2: 实施阶段 ── */
  PART_2_1_WRITING_PLANS: "part_2_1",
  PART_2_2_EXECUTING_PLANS: "part_2_2",
  PART_2_3_CODE_REVIEW: "part_2_3",

  /* ── Part 2: 测试与验证阶段 ── */
  PART_2_4_E2E_BRAINSTORM: "part_2_4",
  PART_2_5_TEST_PLANNING: "part_2_5",
  PART_2_6_TEST_EXECUTION: "part_2_6",
  PART_2_7_VERIFICATION_GAPS: "part_2_7",
  PART_2_8_HARD_VERIFICATION: "part_2_8",

  /* ── 路由与终止 ── */
  ROUTING: "routing",
  COMPLETE: "complete",
  AWAITING_APPROVAL: "awaiting_approval",
} as const;
export type Phase = (typeof PhaseEnum)[keyof typeof PhaseEnum];

// ================================================================
// 安全模式
// ================================================================

/**
 * 安全模式 —— 控制 PreToolUse 决策矩阵和 PostToolUse 日志详细度。
 *
 * L1 (safe):   每次关键操作暂停确认，最严格的保护
 * L2 (auto):   默认模式，仅灾难性操作拦截
 * L3 (unsafe): 仅灾难性操作拦截，最大自动化
 */
export type SafetyMode = "L1" | "L2" | "L3";

// ================================================================
// 问题严重度
// ================================================================

/**
 * P0: 方向性错误 —— 需求理解有误、方案不可行、架构设计错误
 * P1: 核心缺陷   —— 关键功能缺失、主流程阻断、安全漏洞
 * P2: 质量瑕疵   —— 边界 case 遗漏、UI/UX 问题、性能可优化
 */
export type Severity = "P0" | "P1" | "P2";

/** 问题条目 */
export interface Issue {
  severity: Severity;
  /** P1 细分：'design' 级回 Part 1.3，'implementation' 级回 Part 2.2 */
  level?: "design" | "implementation";
  description: string;
  created_at: string;
}

// ================================================================
// 终止状态
// ================================================================

export type TerminationStatus = "running" | "complete" | "failed" | "timeout" | "paused";

export interface Termination {
  status: TerminationStatus;
  reason?: string;
  completed_at?: string;
}

// ================================================================
// Phase 合约约束
// ================================================================

/**
 * 每个 phase 的合约约束定义。
 * 在 PreToolUse 中通过 additionalContext 注入到 agent 上下文。
 */
export interface PhaseContract {
  /** 本 phase 的预期产出物列表 */
  expected_outputs: string[];
  /** 禁止的行为 */
  banned_behaviors: string[];
  /** 允许操作的文件范围（glob 支持） */
  allowed_file_scope: string[];
  /** 完成本 phase 的停止信号 */
  stop_signal: string;
}

// ================================================================
// 文件状态机核心 —— state.json 结构
// ================================================================

/**
 * LoopState —— 文件状态机核心数据结构。
 *
 * 持久化于 .copilot/loop-copilot/state.json
 * 每轮由 Copilot agent 读取，phase 推进后原子写入。
 * 扛 compaction、扛 session 重启。
 */
export interface LoopState {
  progress: {
    /** 当前 phase */
    phase: Phase;
    /** 当前循环轮次（初始 1，路由回退时 +1） */
    cycle: number;
    /** 收敛计数器（新 issue 出现时重置，无新 issue 时递增） */
    convergence_counter: number;
    /** 验证通过计数（part_2_8 通过次数） */
    verification_pass_count: number;
    /** 最近一次写入 state.json 的时间（由 StateMachine.writeState 维护） */
    updated_at?: string;
    /** 首次初始化时间（由 StateMachine.initialize 维护） */
    started_at?: string;
    /** 上一次执行的 phase（由 LoopDriver 维护，用于上下文注入） */
    last_phase?: Phase;
  };
  issues: {
    active: {
      p0: Issue[];
      p1: Issue[];
      p2: Issue[];
    };
    resolved: Issue[];
  };
  termination: Termination;
  /** 用户设定的自然语言目标 */
  user_goal: string;
  /** 当前安全模式 */
  safety_mode: SafetyMode;
  /** Phase 合约约束集 */
  phase_contracts?: {
    contracts: Record<string, PhaseContract>;
  };
}

/** LoopState 默认值 */
export const DEFAULT_LOOP_STATE: LoopState = {
  progress: {
    phase: PhaseEnum.PART_1_1_BRAINSTORMING,
    cycle: 1,
    convergence_counter: 0,
    verification_pass_count: 0,
  },
  issues: {
    active: { p0: [], p1: [], p2: [] },
    resolved: [],
  },
  termination: { status: "running" },
  user_goal: "",
  safety_mode: "L2",
};

/**
 * 创建 DEFAULT_LOOP_STATE 的深拷贝。
 *
 * 默认状态是模板，绝不能把嵌套对象/数组引用直接交给调用方，
 * 否则多个 StateMachine 实例或多次 readState() 会共享并互相污染状态。
 */
export function createDefaultLoopState(): LoopState {
  return structuredClone(DEFAULT_LOOP_STATE);
}

// ================================================================
// GateState —— 闸门状态（仅 SessionHooks/Watchdog 可写）
// ================================================================

/**
 * GateState —— SDK 闸门状态。
 *
 * 持久化于 .copilot/loop-copilot/gate_state.json
 * 仅 SessionHooks 和 Watchdog 可写入，Agent 不可写。
 * 包含会话生命周期元数据、计数器、告警和终止状态。
 */
export interface GateState {
  /** 当前会话 ID */
  session_id: string;
  /** SDK 进程 PID */
  pid: number;
  /** SessionStart Hook 是否已触发 */
  session_start_triggered: boolean;
  /** SessionEnd Hook 是否已触发 */
  session_end_triggered: boolean;
  termination: Termination;
  /** 文件变更计数（每周期重置） */
  file_change_count: number;
  /** 最后一次 PreToolUse 触发时间 */
  last_pre_tool_use_at: string;
  /** 最后一次 PostToolUse 触发时间 */
  last_post_tool_use_at: string;
  /** 最后一次任何 SessionHook 触发时间 */
  last_session_hook_at: string;
  /** 连续 deny 计数 */
  consecutive_deny_count: number;
  /** 最后一次注入的 phase（用于判断是否需要重新注入 Layer 1 指令） */
  last_injected_phase?: string;
  /** 探测到的模型类型 */
  detected_model?: string;
  /** 崩溃原因（如果有） */
  crash_reason?: string;
  /** Watchdog 守护进程数据 */
  watchdog: WatchdogState;
}

/** Watchdog 守护进程状态 */
export interface WatchdogState {
  /** Watchdog 自身心跳时间戳 */
  heartbeat: string;
  /** 最后一次检查时间 */
  last_check_at: string;
  /** 最后一次检查结果 */
  last_check_result: string;
  /** 触发的告警列表 */
  alerts_fired: string[];
}

/** GateState 默认值 */
export const DEFAULT_GATE_STATE: GateState = {
  session_id: "",
  pid: 0,
  session_start_triggered: false,
  session_end_triggered: false,
  termination: { status: "running" },
  file_change_count: 0,
  last_pre_tool_use_at: "",
  last_post_tool_use_at: "",
  last_session_hook_at: "",
  consecutive_deny_count: 0,
  watchdog: {
    heartbeat: "",
    last_check_at: "",
    last_check_result: "ok",
    alerts_fired: [],
  },
};

// ================================================================
// SessionHook 接口 —— Copilot SDK v1.0.0 回调签名
// ================================================================

/** 权限决策三元组：allow | deny | ask */
export type PermissionDecision = "allow" | "deny" | "ask";

// ── PreToolUse Hook ─────────────────────────────────────────────

/** PreToolUse Hook 输入 —— SDK 传入 */
export interface PreToolUseInput {
  /** 工具名称："Read" | "Write" | "Edit" | "Bash" | "Glob" | "Grep" */
  toolName: string;
  /** SDK 分配的唯一调用 ID */
  toolCallId: string;
  /** 工具调用原始参数 */
  args: Record<string, unknown>;
  /** 会话标识 */
  sessionId: string;
  /** agent 标识（main / sub-agent name） */
  agentId?: string;
}

/** PreToolUse Hook 输出 —— Hook 返回给 SDK */
export interface PreToolUseResult {
  /** 权限决策 */
  permissionDecision: PermissionDecision;
  /** deny 原因（仅 deny 时有效） */
  reason?: string;
  /** 修改后参数（可选，允许 Hook 在放行前调整参数） */
  modifiedArgs?: Record<string, unknown>;
  /** 附加上下文注入（可选，<=4096 tokens） */
  additionalContext?: string;
}

/** PreToolUse Hook 回调函数签名 */
export type PreToolUseHook = (input: PreToolUseInput) => Promise<PreToolUseResult>;

// ── PostToolUse Hook ────────────────────────────────────────────

/** PostToolUse Hook 输入 —— SDK 传入 */
export interface PostToolUseInput {
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
  /** 工具执行结果 */
  result?: { content?: unknown; error?: string; [key: string]: unknown };
  /** 执行错误信息 */
  error?: string;
  sessionId: string;
  agentId?: string;
}

/** PostToolUse Hook 输出 —— Hook 返回给 SDK */
export interface PostToolUseResult {
  /** 可选：附加上下文注入 */
  additionalContext?: string;
  /** 可选：告警消息 */
  warning?: string;
}

/** PostToolUse Hook 回调函数签名 */
export type PostToolUseHook = (input: PostToolUseInput) => Promise<PostToolUseResult>;

// ── SessionStart Hook ───────────────────────────────────────────

/** SessionStart Hook 输入 —— SDK 传入 */
export interface SessionStartInput {
  /** 会话标识符 */
  sessionId: string;
}

/** SessionStart Hook 输出 —— 返回给 SDK 的上下文注入 */
export interface SessionStartResult {
  /** system-level context（CLAUDE.md 骨架 + 安全策略） */
  systemContext?: string;
  /** initial context（state.json 摘要） */
  initialContext?: string;
}

/** SessionStart Hook 回调函数签名 */
export type SessionStartHook = (input: SessionStartInput) => Promise<SessionStartResult>;

// ── SessionEnd Hook ─────────────────────────────────────────────

/** SessionEnd Hook 输入 —— SDK 传入 */
export interface SessionEndInput {
  sessionId: string;
  /** 结束原因 */
  reason?: string;
}

/** SessionEnd Hook 输出 —— 最后一道闸门 */
export interface SessionEndResult {
  /** 权限决策（仅 allow / deny，无 ask） */
  permissionDecision: "allow" | "deny";
  /** deny 原因 */
  reason?: string;
}

/** SessionEnd Hook 回调函数签名 */
export type SessionEndHook = (input: SessionEndInput) => Promise<SessionEndResult>;

// ================================================================
// 认证类型 —— 6 方法 + BYOK 优先级链
// ================================================================

/**
 * 认证方法 —— 按优先级从高到低排列。
 *
 * P1: gitHubToken     —— 代码中显式传入的令牌
 * P2: capi_hmac       —— CAPI_HMAC_KEY 环境变量
 * P3: copilot_api_token —— GITHUB_COPILOT_API_TOKEN 环境变量
 * P4: github_token    —— GITHUB_TOKEN / GH_TOKEN 环境变量
 * P5: oauth           —— 系统凭据管理器 / copilot CLI login
 * P6: gh_auth         —— gh auth token 命令输出
 * BYOK: bringYourOwnKey —— 自备 API key
 */
export type AuthMethod =
  | "gitHubToken"
  | "capi_hmac"
  | "copilot_api_token"
  | "github_token"
  | "oauth"
  | "gh_auth"
  | "byok";

/** 认证配置 */
export interface AuthConfig {
  /** 最终选定的认证方法 */
  method: AuthMethod;
  /** 令牌（可选，某些方法运行时解析） */
  token?: string;
  /** API endpoint override（BYOK 专用） */
  apiEndpoint?: string;
}

// ================================================================
// SAP 状态公示协议
// ================================================================

/**
 * SAPState —— 从 Agent 输出中解析的 <<<LOOP_STATE>>> block。
 *
 * 由 Bun CLI 内置轻量评估器读取并判定终止条件。
 * 包含 12 个标准化字段。
 */
export interface SAPState {
  phase: string;
  cycle: number;
  convergence_counter: number;
  new_issues_this_round: boolean;
  new_issues_last_round: boolean;
  issues_active_p0: number;
  issues_active_p1: number;
  issues_active_p2: number;
  all_test_status: string;
  all_issue_status: string;
  pending_confirmation_status: string | null;
  termination_status: string;
  max_cycles: number;
  convergence_rounds: number;
}

// ================================================================
// 审计日志
// ================================================================

/**
 * AuditEntry —— 追加式审计日志条目。
 *
 * 每次工具调用完成后由 PostToolUse Hook 以 JSON 行形式
 * 追加到 runs.log。自动过滤令牌模式（ghp_* 等）。
 */
export interface AuditEntry {
  /** 当前循环轮次 */
  cycle: number;
  /** 当前 phase */
  phase: string;
  /** 工具名称 */
  tool: string;
  /** 工具调用唯一 ID */
  tool_call_id: string;
  /** 工具参数摘要（截断保护） */
  args_summary: string;
  /** 工具结果摘要（截断保护） */
  result_summary: string;
  /** ISO8601 时间戳 */
  timestamp: string;
  /** 安全模式 */
  safety_mode: string;
  /** 受影响的文件路径列表 */
  file_paths_affected: string[];
  /** 是否为越权操作 */
  out_of_scope: boolean;
  /** Hook 版本号 */
  hook_version: string;
}

// ================================================================
// 客户端与传输配置
// ================================================================

/** 传输层类型 */
export type TransportType = "stdio" | "tcp";

/** 客户端配置 */
export interface ClientConfig {
  /** 传输层类型 */
  transport: TransportType;
  /** TCP 配置（仅 transport=tcp 时有效） */
  tcp?: {
    host: string;
    port: number;
    tls: boolean;
  };
  /** 安全模式 */
  safetyMode: SafetyMode;
  /** 数据根目录 */
  dataRoot: string;
  /** 项目根目录 */
  projectRoot: string;
  /** 是否启用 sub-agent（需特性开关） */
  subAgentsEnabled: boolean;
}

// ================================================================
// 模型检测与适配类型
// ================================================================

/** 模型基本信息 */
export interface ModelInfo {
  provider: string;
  modelName: string;
  /** 可选：模型版本 */
  version?: string;
  /** 可选：上下文窗口大小 */
  contextWindow?: number;
}

/** 模型检测结果（由 ModelDetector.detect() 返回） */
export interface ModelDetectionResult {
  provider: string;
  modelName: string;
  /** 检测方法：platform_config | env_var | runtime_probe | none */
  detectionMethod: "platform_config" | "env_var" | "runtime_probe" | "none";
  /** 置信度 0.0 - 1.0 */
  confidence: number;
  isSupported: boolean;
  recommendations: string[];
  detectedAt: string;
  elapsedMs: number;
}

/** Copilot 会话抽象（用于 ModelDetector 运行时探测） */
export interface CopilotSession {
  sendMessage: (message: CopilotMessage) => Promise<unknown>;
}

/** Copilot 消息 */
export interface CopilotMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

/** 提示词适配结果 */
export interface PromptAdaptation {
  original: string;
  adapted: string;
  provider: string;
  adaptations: string[];
}

// ================================================================
// CLI 命令类型
// ================================================================

export type CLICommand = "start" | "init" | "status" | "doctor" | "resume";

/** CLI 命令行选项 */
export interface CLIOptions {
  command: CLICommand;
  goal?: string;
  safe: boolean;
  unsafe: boolean;
  maxCycles: number;
  part1Only: boolean;
  flatMode: boolean;
}
