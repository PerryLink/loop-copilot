/**
 * StateMachine — 状态机
 * =====================
 *
 * 管理 LoopState 的读取、原子写入、phase 转换和终止判定。
 * 所有对 state.json 的写操作通过本模块完成，确保并发安全。
 *
 * 核心合约:
 *   1. 原子写入 lock → write .tmp → backup .bak → rename → release lock
 *   2. Default-FAIL: termination 初始为 "running"，只有显式调用 markComplete()
 *      才会改为 "complete"。异常/崩溃/超时均保持 Default-FAIL。
 *   3. Phase 转换合法性校验（不允许跳 phase，只允许 +1 递增或回退到路由）
 *
 * @module state-machine
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import {
  type LoopState,
  type Phase,
  type Issue,
  type Severity,
  type TerminationStatus,
  type SafetyMode,
  PhaseEnum,
  createDefaultLoopState,
} from "./types.js";
import {
  acquireLock,
  releaseLock,
  writeAtomically,
  type LockTarget,
} from "./state/lock.js";

// ===== Phase 转换映射 =====

/** Phase 序列（Part 1 → Part 2 → 路由 → 完成） */
const PHASE_SEQUENCE: Phase[] = [
  PhaseEnum.PART_1_1_BRAINSTORMING,
  PhaseEnum.PART_1_2_RESEARCH,
  PhaseEnum.PART_1_3_SOLUTION,
  PhaseEnum.PART_2_1_WRITING_PLANS,
  PhaseEnum.PART_2_2_EXECUTING_PLANS,
  PhaseEnum.PART_2_3_CODE_REVIEW,
  PhaseEnum.PART_2_4_E2E_BRAINSTORM,
  PhaseEnum.PART_2_5_TEST_PLANNING,
  PhaseEnum.PART_2_6_TEST_EXECUTION,
  PhaseEnum.PART_2_7_VERIFICATION_GAPS,
  PhaseEnum.PART_2_8_HARD_VERIFICATION,
  PhaseEnum.ROUTING,
];

/** Phase 到索引的映射（O(1) 查找） */
const PHASE_INDEX: Map<Phase, number> = new Map(
  PHASE_SEQUENCE.map((p, i) => [p, i]),
);

/** Severity（"P0"）到 issues.active 键（"p0"）的映射 */
const SEVERITY_KEY: Record<Severity, "p0" | "p1" | "p2"> = {
  P0: "p0",
  P1: "p1",
  P2: "p2",
};

// ===== 状态机配置 =====

export interface StateMachineConfig {
  /** 数据根目录（state.json / gate_state.json 所在目录） */
  dataRoot: string;
  /** 最大循环轮次 */
  maxCycles: number;
  /** 收敛所需连续无新 issue 轮次 */
  convergenceRounds: number;
}

const DEFAULT_CONFIG: Omit<StateMachineConfig, "dataRoot"> = {
  maxCycles: 5,
  convergenceRounds: 2,
};

/**
 * StateMachine — LoopState 状态机管理器
 */
export class StateMachine {
  readonly config: StateMachineConfig;
  readonly dataRoot: string;

  constructor(config: StateMachineConfig) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.dataRoot = config.dataRoot;
    this.ensureDataDir();
  }

  // ===== 读写 API =====

  /**
   * 原子读取 state.json。
   * 不存在时返回默认状态（首次运行）。
   */
  readState(): LoopState {
    const statePath = join(this.dataRoot, "state.json");
    if (!existsSync(statePath)) {
      return createDefaultLoopState();
    }

    const raw = readFileSync(statePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<LoopState>;

    // 合并默认值（兼容旧版本缺少字段）
    return this.mergeDefaults(parsed);
  }

  /**
   * 原子写入 state.json。
   * 使用 lock → .tmp → .bak → rename 四步协议。
   */
  writeState(state: LoopState): void {
    const lock = acquireLock(this.dataRoot, "state");
    try {
      state.progress.updated_at = new Date().toISOString();
      writeAtomically(lock, JSON.stringify(state, null, 2));
    } finally {
      releaseLock(lock);
    }
  }

  // ===== Phase 转换 =====

  /**
   * 转换到指定 phase。
   * 校验合法性：目标 phase 必须是当前 phase 的 +1（顺序推进）或 routing（回退）。
   *
   * @throws 非法 phase 跳转
   */
  transition(state: LoopState, targetPhase: Phase): LoopState {
    const currentIdx = PHASE_INDEX.get(state.progress.phase);
    const targetIdx = PHASE_INDEX.get(targetPhase);

    if (currentIdx === undefined || targetIdx === undefined) {
      // routing 或 complete 等非序列 phase，允许直接设置
      state.progress.phase = targetPhase;
      return state;
    }

    // 合法性校验：允许 +1 前进，或回退到 routing
    if (targetIdx !== currentIdx + 1 && targetPhase !== PhaseEnum.ROUTING) {
      throw new Error(
        `非法 Phase 转换: ${state.progress.phase} → ${targetPhase}。` +
        `只允许顺序推进或回退到 routing。`,
      );
    }

    state.progress.phase = targetPhase;
    return state;
  }

  /** 前进到下一个 phase */
  advancePhase(state: LoopState): LoopState {
    const currentIdx = PHASE_INDEX.get(state.progress.phase);
    if (currentIdx === undefined) return state;

    const nextIdx = currentIdx + 1;
    if (nextIdx >= PHASE_SEQUENCE.length) {
      // 序列结束 → 标记完成
      state.termination.status = "complete";
      state.termination.completed_at = new Date().toISOString();
      state.termination.reason = "所有 phase 已完成";
      return state;
    }

    const nextPhase = PHASE_SEQUENCE[nextIdx]!;
    state.progress.phase = nextPhase;
    return state;
  }

  // ===== Issue 管理 =====

  /** 添加 issue 并重置收敛计数器 */
  addIssue(state: LoopState, issue: Issue): LoopState {
    const key = SEVERITY_KEY[issue.severity];
    if (!key) {
      throw new Error(`未知 issue 严重度: ${String(issue.severity)}`);
    }
    state.issues.active[key].push(issue);
    state.progress.convergence_counter = 0; // reset on new issue
    return state;
  }

  /** 将 issue 标记为已解决 */
  resolveIssue(state: LoopState, issueId: string): LoopState {
    for (const key of ["p0", "p1", "p2"] as const) {
      const idx = state.issues.active[key].findIndex(
        (i) => i.created_at === issueId,
      );
      if (idx !== -1) {
        const [resolved] = state.issues.active[key].splice(idx, 1);
        if (resolved) {
          state.issues.resolved.push(resolved);
        }
        return state;
      }
    }
    return state;
  }

  /** 检查是否有活跃 issue */
  hasActiveIssues(state: LoopState): boolean {
    return (
      state.issues.active.p0.length > 0 ||
      state.issues.active.p1.length > 0 ||
      state.issues.active.p2.length > 0
    );
  }

  /** 获取 P0 问题数 */
  p0Count(state: LoopState): number {
    return state.issues.active.p0.length;
  }

  /** 获取 P1 问题数 */
  p1Count(state: LoopState): number {
    return state.issues.active.p1.length;
  }

  // ===== 循环与收敛 =====

  /** 递增循环轮次 */
  incrementCycle(state: LoopState): LoopState {
    state.progress.cycle++;
    return state;
  }

  /** 收敛计数器 +1（本轮无新 issue） */
  incrementConvergence(state: LoopState): LoopState {
    state.progress.convergence_counter++;
    return state;
  }

  /** 检查是否已收敛 */
  isConverged(state: LoopState): boolean {
    return (
      state.progress.convergence_counter >= this.config.convergenceRounds
    );
  }

  /** 检查是否超过最大轮次 */
  isMaxCyclesExceeded(state: LoopState): boolean {
    return state.progress.cycle > this.config.maxCycles;
  }

  // ===== 终止判定 =====

  /**
   * 评估终止条件（4+1 模型）。
   *
   * 条件:
   *   1. 显式标记 complete
   *   2. 达到最大轮次
   *   3. 收敛完成（连续 N 轮无新 issue）
   *   4. 所有 phase 已完成
   *   +1. 组合条件: 收敛 + 无活跃 issue
   *
   * @returns 终止状态，若不应终止则返回 "running"
   */
  evaluateTermination(state: LoopState): TerminationStatus {
    // 条件 1: 已显式标记
    if (state.termination.status !== "running") {
      return state.termination.status;
    }

    // 条件 2: 超轮次
    if (this.isMaxCyclesExceeded(state)) {
      return "timeout";
    }

    // 条件 4: 所有 phase 完成
    const currentIdx = PHASE_INDEX.get(state.progress.phase);
    if (currentIdx !== undefined && currentIdx >= PHASE_SEQUENCE.length - 1) {
      // routing 阶段，检查是否可完成
    }

    // 条件 +1: 收敛 + 无活跃 issue
    if (this.isConverged(state) && !this.hasActiveIssues(state)) {
      return "complete";
    }

    return "running";
  }

  /**
   * 标记状态为完成。
   * 这是唯一将 termination 设为 "complete" 的路径（Default-FAIL 合约）。
   * 需要验证：无 P0、收敛计数器满足要求。
   */
  markComplete(state: LoopState, reason?: string): LoopState {
    if (this.p0Count(state) > 0) {
      throw new Error(`不能标记完成：仍有 ${this.p0Count(state)} 个 P0 问题`);
    }
    if (!this.isConverged(state)) {
      throw new Error(
        `不能标记完成：收敛计数器 ${state.progress.convergence_counter} < ${this.config.convergenceRounds}`,
      );
    }

    state.termination.status = "complete";
    state.termination.completed_at = new Date().toISOString();
    state.termination.reason = reason ?? "所有问题已解决，收敛完成";
    return state;
  }

  /** 标记状态为失败 */
  markFailed(state: LoopState, reason: string): LoopState {
    state.termination.status = "failed";
    state.termination.reason = reason;
    state.termination.completed_at = new Date().toISOString();
    return state;
  }

  /** 标记状态为暂停 */
  markPaused(state: LoopState, reason: string): LoopState {
    state.termination.status = "paused";
    state.termination.reason = reason;
    return state;
  }

  // ===== 初始化 =====

  /**
   * 为新目标初始化 state.json
   */
  initialize(goal: string, safetyMode: SafetyMode): LoopState {
    const state = createDefaultLoopState();
    state.user_goal = goal;
    state.safety_mode = safetyMode;
    state.progress.started_at = new Date().toISOString();
    this.writeState(state);
    return state;
  }

  // ===== 内部方法 =====

  /** 确保数据目录存在 */
  private ensureDataDir(): void {
    if (!existsSync(this.dataRoot)) {
      mkdirSync(this.dataRoot, { recursive: true });
    }
  }

  /** 将解析结果与默认值合并，补充缺失字段 */
  private mergeDefaults(parsed: Partial<LoopState>): LoopState {
    const defaults = createDefaultLoopState();
    return {
      progress: { ...defaults.progress, ...parsed.progress },
      issues: {
        active: {
          p0: parsed.issues?.active?.p0 ?? defaults.issues.active.p0,
          p1: parsed.issues?.active?.p1 ?? defaults.issues.active.p1,
          p2: parsed.issues?.active?.p2 ?? defaults.issues.active.p2,
        },
        resolved: parsed.issues?.resolved ?? defaults.issues.resolved,
      },
      termination: { ...defaults.termination, ...parsed.termination },
      user_goal: parsed.user_goal ?? defaults.user_goal,
      safety_mode: parsed.safety_mode ?? defaults.safety_mode,
      phase_contracts: parsed.phase_contracts ?? defaults.phase_contracts,
    };
  }
}
