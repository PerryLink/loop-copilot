/**
 * SessionHooksRegistry — SessionHook 注册中心
 * ==============================================
 *
 * 管理所有 SessionHook 的注册、注销和按优先级查询。
 *
 * Hook 类型（对应 Copilot SDK v1.0.0 回调）：
 *   - sessionStart: 会话开始时触发
 *   - preToolUse:   每次工具调用前触发
 *   - postToolUse:  每次工具调用后触发
 *   - sessionEnd:   会话结束前触发
 *
 * 优先级模型：
 *   - 数字越小，优先级越高（越先执行）
 *   - 默认优先级映射：sessionStart=10, preToolUse=20, postToolUse=30, sessionEnd=40
 *   - 同类型支持多个 hook（如多个 pre-tool-use 按优先级链式调用）
 *   - 同优先级按注册顺序（FIFO）
 *
 * 集成方式：
 *   loop-driver.ts 通过 SessionHooksRegistry 管理 hook 生命周期，
 *   替代直接 try-catch import + registerHook 的方式。
 *
 * @module session-hooks-registry
 */

// ═══════════════════════════════════════════
// 类型定义
// ═══════════════════════════════════════════

/** SessionHook 类型标识 */
export type SessionHookType = "sessionStart" | "preToolUse" | "postToolUse" | "sessionEnd";

/** SessionHook 回调函数签名（泛型，覆盖四种回调类型） */
export type SessionHookCallback = (...args: any[]) => Promise<unknown>;

/** 已注册的 Hook 条目 */
export interface SessionHookEntry {
  /** 唯一标识符（注册时生成） */
  id: string;
  /** Hook 类型 */
  type: SessionHookType;
  /** 回调函数 */
  callback: SessionHookCallback;
  /** 优先级（数字越小越高） */
  priority: number;
  /** 注册时间 */
  registeredAt: string;
  /** 是否启用 */
  enabled: boolean;
}

/** 默认优先级映射 */
export const DEFAULT_HOOK_PRIORITIES: Record<SessionHookType, number> = {
  sessionStart: 10,
  preToolUse: 20,
  postToolUse: 30,
  sessionEnd: 40,
};

// ═══════════════════════════════════════════
// 主类
// ═══════════════════════════════════════════

/**
 * SessionHooksRegistry — SessionHook 注册中心
 *
 * 管理 Copilot SDK 的四个 SessionHook 注册、查询和生命周期。
 *
 * 使用示例：
 *   const registry = new SessionHooksRegistry();
 *   registry.register("preToolUse", myPreHook);
 *   const hooks = registry.getHooksByType("preToolUse"); // 按优先级排序
 *   registry.unregister(id);
 */
export class SessionHooksRegistry {
  /** 内部 hook 存储 (Map<id, entry>) */
  private hooks: Map<string, SessionHookEntry> = new Map();

  /** ID 计数器（用于生成唯一标识符） */
  private idCounter = 0;

  // ═══ Registration ═══

  /**
   * 注册一个 SessionHook。
   *
   * @param type - Hook 类型
   * @param callback - Hook 回调函数
   * @param priority - 优先级（数字越小越高，默认使用类型默认值）
   * @returns 注册 ID（用于后续注销）
   */
  register(
    type: SessionHookType,
    callback: SessionHookCallback,
    priority?: number,
  ): string {
    const id = this.generateId();
    const entry: SessionHookEntry = {
      id,
      type,
      callback,
      priority: priority ?? DEFAULT_HOOK_PRIORITIES[type] ?? 50,
      registeredAt: new Date().toISOString(),
      enabled: true,
    };
    this.hooks.set(id, entry);
    return id;
  }

  // ═══ Unregistration ═══

  /**
   * 注销一个 SessionHook。
   *
   * @param id - 注册时返回的 ID
   * @returns 是否成功注销（ID 存在且已删除返回 true）
   */
  unregister(id: string): boolean {
    return this.hooks.delete(id);
  }

  /**
   * 注销指定类型的所有 hook。
   *
   * @param type - Hook 类型
   * @returns 注销的 hook 数量
   */
  unregisterAll(type: SessionHookType): number {
    let count = 0;
    for (const [id, entry] of this.hooks) {
      if (entry.type === type) {
        this.hooks.delete(id);
        count++;
      }
    }
    return count;
  }

  // ═══ Query ═══

  /**
   * 获取所有已注册（且启用）的 hook，按优先级升序排列。
   *
   * @returns 有序 hook 条目数组
   */
  getHooks(): SessionHookEntry[] {
    return Array.from(this.hooks.values())
      .filter((entry) => entry.enabled)
      .sort((a, b) => a.priority - b.priority);
  }

  /**
   * 获取指定类型的所有已注册 hook，按优先级升序排列。
   *
   * @param type - Hook 类型
   * @returns 有序 hook 条目数组
   */
  getHooksByType(type: SessionHookType): SessionHookEntry[] {
    return Array.from(this.hooks.values())
      .filter((entry) => entry.type === type && entry.enabled)
      .sort((a, b) => a.priority - b.priority);
  }

  /**
   * 查找指定 ID 的 hook 条目。
   *
   * @param id - 注册 ID
   * @returns hook 条目，不存在返回 undefined
   */
  findById(id: string): SessionHookEntry | undefined {
    return this.hooks.get(id);
  }

  /**
   * 获取当前已注册的所有 hook 类型（去重）。
   */
  getTypes(): SessionHookType[] {
    const types = new Set<SessionHookType>();
    for (const entry of this.hooks.values()) {
      types.add(entry.type);
    }
    return Array.from(types);
  }

  // ═══ Lifecycle ═══

  /**
   * 清空所有已注册的 hook。
   */
  clear(): void {
    this.hooks.clear();
    this.idCounter = 0;
  }

  /**
   * 获取已注册 hook 总数。
   */
  size(): number {
    return this.hooks.size;
  }

  /**
   * 启用或禁用指定 ID 的 hook。
   *
   * @param id - 注册 ID
   * @param enabled - 是否启用
   */
  setEnabled(id: string, enabled: boolean): void {
    const entry = this.hooks.get(id);
    if (entry) {
      entry.enabled = enabled;
    }
  }

  // ═══ Internal ═══

  private generateId(): string {
    this.idCounter++;
    return `hook_${this.idCounter}_${Date.now().toString(36)}`;
  }
}
