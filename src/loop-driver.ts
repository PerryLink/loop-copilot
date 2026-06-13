/**
 * LoopDriver — 循环驱动器
 * ===========================
 *
 * loop-copilot 核心编排引擎，驱动 Think-Act-Observe 闭环。
 *
 * 每轮流程:
 *   1. readState   — 从 state.json 读取当前状态
 *   2. determinePhase — 确定当前 phase，生成 context
 *   3. invokeSDK   — 调用 Copilot SDK 启动子会话
 *   4. parseResponse — 解析 agent 输出的 <<<LOOP_STATE>>> SAP 块
 *   5. updateState — 更新 state.json（原子写入）
 *   6. checkTermination — 检查终止条件（4+1 模型）
 *
 * 架构约束:
 *   - 不直接操作文件系统（通过 StateMachine + Lock 协议）
 *   - 不直接决策安全策略（通过 SessionHooks 的 Gate 矩阵）
 *   - 单进程运行（不 fork），通过文件锁防止并发冲突
 *
 * @module loop-driver
 */

import { join } from "path";
import { existsSync, readFileSync } from "fs";
import { StateMachine } from "./state-machine.js";
import { Logger } from "./logger.js";
import { SessionHooksRegistry } from "./session-hooks-registry.js";
import type {
  LoopState,
  Phase,
  SafetyMode,
  SAPState,
  PhaseContract,
  Issue,
  ModelDetectionResult,
} from "./types.js";
import { PhaseEnum } from "./types.js";
import { parseSAPBlock, evaluateTermination as evalSAPTermination } from "./state/sap-parser.js";
import { modelDetector } from "./model-detector.js";
import { createAdapter, ModelAdapter } from "./model-adapter.js";

// ===== 驱动配置 =====

export interface LoopDriverConfig {
  /** 项目根目录 */
  projectRoot: string;
  /** 数据根目录 */
  dataRoot: string;
  /** 用户目标 */
  goal: string;
  /** 安全模式 */
  safetyMode: SafetyMode;
  /** 最大循环轮次 */
  maxCycles: number;
  /** 仅 Part 1（设计气泡） */
  part1Only: boolean;
  /** 全量上下文模式 */
  flatMode: boolean;
}

// ===== SAP 块分隔符 =====

const SAP_START = "<<<LOOP_STATE>>>";
const SAP_END = "<<<END_LOOP_STATE>>>";

// ===== Phase 路由映射 =====

/**
 * 根据问题严重度确定回退 phase
 */
function routeBySeverity(severity: string): Phase {
  switch (severity) {
    case "P0":
      return PhaseEnum.PART_1_1_BRAINSTORMING; // 方向性错误 → 重新设计
    case "P1":
      return PhaseEnum.PART_2_2_EXECUTING_PLANS; // 核心缺陷 → 重新实现
    case "P2":
      return PhaseEnum.PART_2_3_CODE_REVIEW; // 质量瑕疵 → 优化
    default:
      return PhaseEnum.ROUTING;
  }
}

/**
 * LoopDriver — 循环驱动引擎
 */
export class LoopDriver {
  readonly config: LoopDriverConfig;
  readonly stateMachine: StateMachine;
  readonly logger: Logger;
  readonly hookRegistry: SessionHooksRegistry;

  // 运行期状态
  private running = false;
  private currentState: LoopState | null = null;
  private sessionOutput: string | null = null;

  // 模型检测与适配
  private modelAdapter: ModelAdapter | null = null;
  private detectedModel: ModelDetectionResult | null = null;

  constructor(config: LoopDriverConfig) {
    this.config = config;
    this.stateMachine = new StateMachine({
      dataRoot: config.dataRoot,
      maxCycles: config.maxCycles,
    });
    this.logger = Logger.getInstance({ logDir: config.dataRoot });
    this.hookRegistry = new SessionHooksRegistry();
  }

  // ===== 主循环 =====

  /**
   * 启动全自动开发闭环。
   *
   * @returns 最终 LoopState
   */
  async run(): Promise<LoopState> {
    this.running = true;

    // Step 1: 初始化或恢复状态
    this.currentState = this.initializeOrResume();
    this.logger.info(
      `loop-copilot 启动: goal="${this.config.goal}", ` +
      `phase=${this.currentState.progress.phase}, ` +
      `safety=${this.config.safetyMode}`
    );

    // Step 1.5: 检测模型并创建适配器
    this.detectModel();

    // Step 2: 主循环
    while (this.running && this.currentState.termination.status === "running") {
      const cycle = this.currentState.progress.cycle;
      const phase = this.currentState.progress.phase;

      this.logger.cycleAdvance(cycle, phase);

      // 2a. 执行当前 phase
      const output = await this.executePhase(phase);

      // 2b. 解析 SAP 块
      const sapState = this.extractSAP(output);

      // 2c. 更新状态
      this.updateStateFromSAP(sapState);

      // 2d. 路由决策
      this.performRouting();

      // 2e. 递增轮次
      this.stateMachine.incrementCycle(this.currentState);

      // 2f. 检查终止
      const termStatus = this.stateMachine.evaluateTermination(this.currentState);
      if (termStatus !== "running") {
        this.currentState.termination.status = termStatus;
        if (termStatus === "complete") {
          this.stateMachine.markComplete(
            this.currentState,
            "收敛完成，所有 issue 已解决",
          );
        } else if (termStatus === "timeout") {
          this.stateMachine.markFailed(
            this.currentState,
            `超过最大轮次限制 (${this.config.maxCycles})`,
          );
        }
        break;
      }

      // Part 1 only 模式：完成 Part 1 后退出
      if (this.config.part1Only && phase === PhaseEnum.PART_1_3_SOLUTION) {
        this.currentState.termination.status = "complete";
        this.currentState.termination.reason = "Part 1 设计气泡完成 (--part1)";
        break;
      }
    }

    // Step 3: 写入最终状态
    this.stateMachine.writeState(this.currentState);
    this.logger.termination(
      this.currentState.termination.status,
      this.currentState.termination.reason ?? undefined,
    );

    this.running = false;
    return this.currentState;
  }

  /** 停止循环（优雅中断） */
  stop(): void {
    this.running = false;
    this.logger.info("接收到停止信号");
  }

  // ===== Phase 执行 =====

  /**
   * 执行单个 phase：构建 context → 调用 Copilot SDK → 返回 agent 输出
   */
  private async executePhase(phase: Phase): Promise<string> {
    this.logger.phaseChange(
      this.currentState!.progress.last_phase ?? "none",
      phase,
      this.currentState!.progress.cycle,
    );

    // 更新 last_phase
    this.currentState!.progress.last_phase = phase;

    // 构建上下文
    const context = this.buildPhaseContext(phase);

    // 调用 Copilot SDK
    const output = await this.invokeCopilotSDK(context);

    return output;
  }

  /**
   * 构建 phase 上下文（注入到 agent 会话）
   */
  private buildPhaseContext(phase: Phase): string {
    const state = this.currentState!;
    const parts: string[] = [];

    // Layer 0: 状态摘要
    parts.push(`## 当前状态\n`);
    parts.push(`- Phase: ${phase}`);
    parts.push(`- Cycle: ${state.progress.cycle}/${this.config.maxCycles}`);
    parts.push(`- Convergence: ${state.progress.convergence_counter}/${this.stateMachine.config.convergenceRounds}`);
    parts.push(`- 安全模式: ${state.safety_mode}`);
    parts.push(`- 活跃 P0: ${state.issues.active.p0.length}, P1: ${state.issues.active.p1.length}, P2: ${state.issues.active.p2.length}`);

    // Layer 1: 用户目标
    parts.push(`\n## 目标\n${state.user_goal}`);

    // Layer 2: Phase 合约约束
    const contract = state.phase_contracts?.contracts[phase];
    if (contract) {
      parts.push(`\n## Phase 合约: ${phase}`);
      parts.push(`- 预期产出: ${contract.expected_outputs.join(", ")}`);
      parts.push(`- 禁止行为: ${contract.banned_behaviors.join(", ")}`);
      parts.push(`- 文件范围: ${contract.allowed_file_scope.join(", ")}`);
      parts.push(`- 停止信号: ${contract.stop_signal}`);
    }

    // Layer 3: 活跃问题
    if (state.issues.active.p0.length > 0) {
      parts.push(`\n## 活跃 P0 问题（方向性错误）`);
      for (const issue of state.issues.active.p0) {
        parts.push(`- ${issue.description}`);
      }
    }
    if (state.issues.active.p1.length > 0) {
      parts.push(`\n## 活跃 P1 问题（核心缺陷）`);
      for (const issue of state.issues.active.p1) {
        parts.push(`- ${issue.description}`);
      }
    }

    // Layer 4: SAP 协议要求
    parts.push(`\n## 输出要求`);
    parts.push(`在响应结束时，请以以下格式输出状态块：`);
    parts.push(`${SAP_START}`);
    parts.push(`{"phase":"${phase}","cycle":${state.progress.cycle},"convergence_counter":${state.progress.convergence_counter},`);
    parts.push(`"new_issues_this_round":false,"issues_active_p0":${state.issues.active.p0.length},`);
    parts.push(`"issues_active_p1":${state.issues.active.p1.length},"issues_active_p2":${state.issues.active.p2.length},`);
    parts.push(`"termination_status":"running","max_cycles":${this.config.maxCycles},"convergence_rounds":${this.stateMachine.config.convergenceRounds}}`);
    parts.push(`${SAP_END}`);

    return parts.join("\n");
  }

  /**
   * 调用 Copilot SDK 启动子会话
   *
   * SDK 集成模式:
   *   - 创建 CopilotClient 实例
   *   - 注册四个 SessionHook（start/pre/post/end）
   *   - 通过 CLI sub-agent 模式启动 agent
   *   - 等待 agent 完成，返回输出文本
   */
  private async invokeCopilotSDK(context: string): Promise<string> {
    this.logger.info("调起 Copilot SDK 会话...");

    try {
      // 动态导入 Copilot SDK（延迟加载，避免 CLI 入口强制依赖）
      const sdk = await import("@github/copilot-sdk");

      const clientConfig = {
        transport: "stdio" as const,
        safetyMode: this.config.safetyMode,
        dataRoot: this.config.dataRoot,
        projectRoot: this.config.projectRoot,
        subAgentsEnabled: process.env.COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS === "true",
        // 传递检测到的模型信息，SDK 可根据模型优化行为
        ...(this.detectedModel && {
          detectedModel: {
            provider: this.detectedModel.provider,
            modelName: this.detectedModel.modelName,
            isSupported: this.detectedModel.isSupported,
          },
        }),
      };

      // 创建 Copilot 客户端
      const client = sdk.createClient(clientConfig);

      // 注册 SessionHooks
      await this.registerHooks(client);

      // 构建 task prompt
      const taskPrompt = this.buildTaskPrompt(context);

      // 启动 agent 会话（sub-agent 模式）
      const result = await client.runAgent({
        task: taskPrompt,
        mode: "subagent",
        flags: {
          maxTurns: 30,
          verbose: this.config.flatMode,
        },
      });

      // 提取输出文本
      const output = typeof result.output === "string"
        ? result.output
        : JSON.stringify(result.output);

      this.logger.info("Copilot SDK 会话完成", {
        turns: result.turns,
        exitReason: result.exitReason,
      });

      return output;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Copilot SDK 调用失败: ${message}`, {
        error: message,
        suggestion: "检查认证和 Copilot SDK 版本",
      });

      // 降级：返回错误 SAP 块，触发重试
      return `${SAP_START}\n{"error":"sdk_invoke_failed","message":"${message.replace(/"/g, '\\"')}"}\n${SAP_END}`;
    }
  }

  /**
   * 注册四个 SessionHook 到 Copilot 客户端。
   *
   * 通过 SessionHooksRegistry 管理 hook 生命周期，
   * 支持注册、查询、优先级排序和注销。
   */
  private async registerHooks(client: unknown): Promise<void> {
    const sdkClient = client as {
      registerHook: (name: string, hook: unknown) => void;
    };

    // 动态导入 hooks 并通过 SessionHooksRegistry 注册
    try {
      const { onSessionStart } = await import("./hooks/session-start.js");
      this.hookRegistry.register("sessionStart", onSessionStart as any);
      sdkClient.registerHook("sessionStart", onSessionStart);
    } catch {
      this.logger.warn("SessionStart hook 未找到，使用默认行为");
    }

    try {
      const { onPreToolUse } = await import("./hooks/pre-tool-use.js");
      this.hookRegistry.register("preToolUse", onPreToolUse as any);
      sdkClient.registerHook("preToolUse", onPreToolUse);
    } catch {
      this.logger.warn("PreToolUse hook 未找到，使用默认行为");
    }

    try {
      const { onPostToolUse } = await import("./hooks/post-tool-use.js");
      this.hookRegistry.register("postToolUse", onPostToolUse as any);
      sdkClient.registerHook("postToolUse", onPostToolUse);
    } catch {
      this.logger.warn("PostToolUse hook 未找到，使用默认行为");
    }

    try {
      const { onSessionEnd } = await import("./hooks/session-end.js");
      this.hookRegistry.register("sessionEnd", onSessionEnd as any);
      sdkClient.registerHook("sessionEnd", onSessionEnd);
    } catch {
      this.logger.warn("SessionEnd hook 未找到，使用默认行为");
    }

    this.logger.info(
      `SessionHooks 注册完成: ${this.hookRegistry.size()} 个 hook ` +
      `(类型: ${this.hookRegistry.getTypes().join(", ")})`,
    );
  }

  /**
   * 构建 task prompt（注入到 agent 的初始 prompt 中）
   */
  private buildTaskPrompt(context: string): string {
    const state = this.currentState!;

    const lines: string[] = [];
    lines.push(`# loop-copilot 开发闭环 — Phase ${state.progress.phase}`);
    lines.push("");
    lines.push(`## 目标`);
    lines.push(`${state.user_goal}`);
    lines.push("");
    lines.push(context);

    // 注入 flat-mode 全量上下文
    if (this.config.flatMode) {
      lines.push(`\n## Flat-Mode: 完整状态导出`);
      lines.push("```json");
      lines.push(JSON.stringify(state, null, 2));
      lines.push("```");
    }

    // 模型适配：使用检测到的模型适配器对 prompt 进行格式适配
    if (this.modelAdapter) {
      const adapted = this.modelAdapter.adaptSystemPrompt(lines.join("\n"));
      this.logger.debug(
        `prompt 已适配模型: ${this.detectedModel?.provider}/${this.detectedModel?.modelName}`,
        { provider: this.detectedModel?.provider },
      );
      return adapted;
    }

    return lines.join("\n");
  }

  // ===== SAP 解析 =====

  /**
   * 从 agent 输出中提取 SAP 块
   */
  private extractSAP(output: string): SAPState | null {
    // 使用 sap-parser 模块（支持 Claude/GPT/generic 三种格式）
    const sap = parseSAPBlock(output);
    if (sap) {
      this.logger.debug("SAP 块解析成功", {
        phase: sap.phase,
        cycle: String(sap.cycle),
      });
      return sap;
    }

    // 回退：直接搜索分隔符
    const startIdx = output.indexOf(SAP_START);
    if (startIdx === -1) {
      this.logger.warn("未找到 SAP 块，agent 输出可能不完整");
      return null;
    }

    const endIdx = output.indexOf(SAP_END, startIdx);
    if (endIdx === -1) {
      this.logger.warn("SAP 块未闭合");
      return null;
    }

    const block = output.slice(startIdx + SAP_START.length, endIdx).trim();
    try {
      return JSON.parse(block) as SAPState;
    } catch {
      this.logger.error("SAP 块 JSON 解析失败", { block_snippet: block.slice(0, 200) });
      return null;
    }
  }

  // ===== 状态更新 =====

  /**
   * 根据 SAP 块更新 LoopState
   */
  private updateStateFromSAP(sap: SAPState | null): void {
    const state = this.currentState!;

    if (!sap || (sap as Record<string, unknown>).error) {
      // SAP 解析失败 → 标记为异常轮次
      this.logger.warn("SAP 解析失败，保持当前状态");
      return;
    }

    // 更新收敛计数器
    if (sap.new_issues_this_round || sap.new_issues_last_round) {
      state.progress.convergence_counter = 0;
    } else {
      state.progress.convergence_counter++;
    }

    // 同步 issue 计数（轻量校验）
    this.logger.convergence(
      state.progress.convergence_counter,
      this.stateMachine.config.convergenceRounds,
    );

    // 更新终止状态
    const sapTerm = evalSAPTermination(sap);
    if (sapTerm !== "running" && sapTerm !== state.termination.status) {
      this.logger.info(`Agent 报告终止: ${sapTerm}`);
    }
  }

  // ===== 路由决策 =====

  /**
   * 执行路由决策：根据当前状态确定下一 phase
   */
  private performRouting(): void {
    const state = this.currentState!;

    // 检查是否所有 issue 已解决
    if (!this.stateMachine.hasActiveIssues(state) &&
        this.stateMachine.isConverged(state)) {
      // 前进到下一 phase
      this.stateMachine.advancePhase(state);
      return;
    }

    // 有未解决的 P0 → 回退到设计阶段
    if (state.issues.active.p0.length > 0) {
      const target = routeBySeverity("P0");
      this.logger.warn(`P0 未解决，回退到 ${target}`);
      state.progress.phase = target;
      return;
    }

    // P1 → 回退到实现阶段
    if (state.issues.active.p1.length > 0) {
      const target = routeBySeverity("P1");
      this.logger.warn(`P1 未解决，回退到 ${target}`);
      state.progress.phase = target;
      return;
    }

    // 无 issue 且未收敛 → 继续当前 phase
    if (!state.issues.active.p0.length && !state.issues.active.p1.length) {
      // 前进
      this.stateMachine.advancePhase(state);
    }
  }

  // ===== 模型检测与适配 =====

  /**
   * 检测底层模型提供商/型号，创建适配器。
   *
   * 检测优先级链（P1 → P2，驱动层无 session 对象不做 P3 运行时探测）：
   *   P1: 平台配置（platform-config.json model.override）
   *   P2: 环境变量 LOOP_COPILOT_MODEL_OVERRIDE
   *
   * 结果缓存到 this.detectedModel 和 this.modelAdapter。
   */
  private detectModel(): void {
    try {
      // 尝试读取平台配置文件
      let platformConfig: Record<string, unknown> | undefined;
      const platformConfigPath = join(this.config.dataRoot, "platform-config.json");
      if (existsSync(platformConfigPath)) {
        try {
          const raw = readFileSync(platformConfigPath, "utf-8");
          platformConfig = JSON.parse(raw);
        } catch {
          // 配置文件不存在或损坏，静默跳过
        }
      }

      // 同步执行 P1/P2 检测（驱动层无 session 对象，跳过 P3 运行时探测）
      // modelDetector.detect() 需要 session 参数用于 P3 探测，
      // 但驱动层中我们使用 P1/P2 链即可获取有意义的模型信息
      const identityStr = this.resolveModelIdentity(platformConfig);
      if (identityStr) {
        const parsed = modelDetector.parseIdentity(identityStr);
        if (parsed) {
          this.modelAdapter = createAdapter(parsed.provider);
          this.detectedModel = {
            provider: parsed.provider,
            modelName: parsed.modelName,
            detectionMethod: platformConfig?.["model"] ? "platform_config" : "env_var",
            confidence: platformConfig?.["model"] ? 1.0 : 0.95,
            isSupported: modelDetector.isSupported(parsed.provider),
            recommendations: modelDetector.getPromptStyleRecommendations(parsed.provider),
            detectedAt: new Date().toISOString(),
            elapsedMs: 0,
          };

          this.logger.info(
            `模型检测完成: ${parsed.provider}/${parsed.modelName} ` +
            `(method=${this.detectedModel.detectionMethod}, ` +
            `confidence=${this.detectedModel.confidence})`,
          );
          return;
        }
      }

      // 无法检测到模型，使用通用适配器
      this.modelAdapter = createAdapter("unknown");
      this.detectedModel = modelDetector.getCachedResult();
      this.logger.warn("无法检测底层模型，使用 unknown 通用适配器");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`模型检测失败: ${message}`);
      // 降级到通用适配器
      this.modelAdapter = createAdapter("unknown");
    }
  }

  /**
   * 通过 P1/P2 链解析模型身份字符串。
   *
   * @param platformConfig - 平台配置对象
   * @returns 模型身份字符串（如 "anthropic/claude-sonnet-4"），无结果返回 null
   */
  private resolveModelIdentity(
    platformConfig?: Record<string, unknown>,
  ): string | null {
    // P1: 平台配置显式覆盖
    const override = platformConfig?.["model"] as Record<string, string> | undefined;
    if (override?.override) {
      return override.override;
    }

    // P2: 环境变量
    const envOverride = process.env["LOOP_COPILOT_MODEL_OVERRIDE"];
    if (envOverride) {
      return envOverride;
    }

    return null;
  }

  // ===== 初始化 =====

  /**
   * 初始化或恢复状态
   */
  private initializeOrResume(): LoopState {
    const statePath = join(this.config.dataRoot, "state.json");

    if (existsSync(statePath)) {
      const existing = this.stateMachine.readState();

      // 检查是否为可恢复状态
      if (existing.termination.status === "paused") {
        this.logger.info("从中断恢复 (paused state)");
        existing.termination.status = "running";
      } else if (
        existing.termination.status !== "running" &&
        existing.termination.status !== "complete"
      ) {
        this.logger.warn(
          `状态为 ${existing.termination.status}，重新初始化`
        );
        return this.stateMachine.initialize(
          this.config.goal,
          this.config.safetyMode,
        );
      }

      return existing;
    }

    // 全新启动
    return this.stateMachine.initialize(
      this.config.goal,
      this.config.safetyMode,
    );
  }

  // ===== 状态查询 =====

  /** 获取当前状态快照 */
  getState(): LoopState | null {
    return this.currentState;
  }

  /** 是否正在运行 */
  isRunning(): boolean {
    return this.running;
  }
}
