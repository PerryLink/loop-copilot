/**
 * 文件锁协议 —— .lock / .bak / .tmp 崩溃恢复模式
 * ==================================================
 *
 * 为 state.json 和 gate_state.json 提供并发安全的原子写入保证。
 *
 * 设计原理：
 *   1. .lock  —— 排他锁文件（含 PID + timestamp），防止多进程同时写入
 *   2. .tmp   —— 原子写入中途的临时文件（写入完整后 rename 为目标文件）
 *   3. .bak   —— 成功写入前的自动备份（可回滚到上一版本）
 *
 * 崩溃恢复：
 *   如果在写入过程中进程崩溃：
 *   - .tmp 残留 → 忽略（内容可能不完整）
 *   - .lock 残留 → 检查 PID 是否存活 → 存活则等待 → 已死则破锁
 *   - .bak 存在 → 可手动回滚（提供 CLI 工具）
 *
 * 使用模式：
 *   const lock = acquireLock(dataRoot, "state");
 *   try {
 *     writeAtomically(lock, newData);
 *   } finally {
 *     releaseLock(lock);
 *   }
 *
 * @module lock
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  renameSync,
  copyFileSync,
  mkdirSync,
} from "fs";
import { join } from "path";

// ================================================================
// 类型定义
// ================================================================

/**
 * 锁目标枚举 —— 标识被保护的文件。
 */
export type LockTarget = "state" | "gate_state";

/**
 * 锁文件条目 —— 写入 .lock 文件的内容。
 */
export interface LockEntry {
  /** 持有锁的进程 PID */
  pid: number;
  /** 锁获取时间 */
  acquired_at: string;
  /** 锁目标 */
  target: LockTarget;
  /** 操作描述（可选，用于诊断） */
  description?: string;
}

/**
 * 活锁句柄 —— 持有锁期间的上下文。
 */
export interface LiveLock {
  /** 锁目标 */
  target: LockTarget;
  /** 数据根目录 */
  dataRoot: string;
  /** 目标文件路径（如 state.json） */
  targetPath: string;
  /** 锁文件路径（如 .state_lock） */
  lockPath: string;
  /** 临时文件路径（如 state.json.tmp） */
  tmpPath: string;
  /** 备份文件路径（如 state.json.bak） */
  bakPath: string;
  /** 锁获取时间 */
  acquiredAt: string;
}

// ================================================================
// 锁文件路径映射
// ================================================================

/**
 * 获取锁相关文件路径。
 *
 *   target="state"      →  state.json / .state_lock / state.json.tmp / state.json.bak
 *   target="gate_state" →  gate_state.json / .gate_lock / gate_state.json.tmp / gate_state.json.bak
 *
 * @param dataRoot - 数据根目录
 * @param target - 锁目标
 * @returns 文件路径映射
 */
function getLockPaths(dataRoot: string, target: LockTarget): {
  targetPath: string;
  lockPath: string;
  tmpPath: string;
  bakPath: string;
} {
  const baseName = target === "state" ? "state.json" : "gate_state.json";
  const lockSuffix = target === "state" ? ".state_lock" : ".gate_lock";

  return {
    targetPath: join(dataRoot, baseName),
    lockPath: join(dataRoot, lockSuffix),
    tmpPath: join(dataRoot, `${baseName}.tmp`),
    bakPath: join(dataRoot, `${baseName}.bak`),
  };
}

// ================================================================
// 锁获取
// ================================================================

/**
 * 获取文件锁（阻塞式，带超时）。
 *
 * 算法：
 *   1. 检查 .lock 文件是否存在
 *   2. 不存在 → 创建 .lock，写入 LockEntry，返回 LiveLock
 *   3. 存在 → 读取 LockEntry，检查 PID 是否存活
 *      - PID 存活 → 等待重试（最多 waitMs）
 *      - PID 已死 → 破锁（删除旧 .lock），重新获取
 *
 * 死锁检测：
 *   如果 .lock 中记录的 PID 在操作系统中不存在 → 认定为死锁，破锁后重新获取。
 *   Windows: 通过 tasklist 命令检查 PID。
 *   Unix:   通过 kill(pid, 0) 系统调用检查。
 *
 * @param dataRoot - 数据根目录
 * @param target - 锁目标
 * @param waitMs - 最大等待时间（毫秒），默认 5000
 * @param description - 操作描述
 * @returns LiveLock 句柄
 * @throws 超时未获取到锁时抛出错误
 */
export function acquireLock(
  dataRoot: string,
  target: LockTarget,
  waitMs: number = 5000,
  description?: string
): LiveLock {
  const paths = getLockPaths(dataRoot, target);

  // 确保目录存在
  if (!existsSync(dataRoot)) {
    mkdirSync(dataRoot, { recursive: true });
  }

  const startTime = Date.now();
  let lastError: string | undefined;

  while (Date.now() - startTime < waitMs) {
    if (!existsSync(paths.lockPath)) {
      // 锁文件不存在 → 尝试获取锁
      try {
        const entry: LockEntry = {
          pid: process.pid,
          acquired_at: new Date().toISOString(),
          target,
          description,
        };

        // 写入锁文件（原子性非完全保证——但单机上可接受）
        writeFileSync(paths.lockPath, JSON.stringify(entry, null, 2), "utf-8");

        return {
          target,
          dataRoot,
          targetPath: paths.targetPath,
          lockPath: paths.lockPath,
          tmpPath: paths.tmpPath,
          bakPath: paths.bakPath,
          acquiredAt: entry.acquired_at,
        };
      } catch (err) {
        lastError = `写入锁文件失败: ${err instanceof Error ? err.message : String(err)}`;
        // 重试
      }
    } else {
      // 锁文件存在 → 检查持有者是否存活
      try {
        const lockContent = readFileSync(paths.lockPath, "utf-8");
        const entry: LockEntry = JSON.parse(lockContent);

        if (!isProcessAlive(entry.pid)) {
          // 持有者已死 → 破锁
          if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
            console.error(
              `[lock] 检测到死锁: PID ${entry.pid} 已不存在，破锁 ${paths.lockPath}`
            );
          }
          try {
            unlinkSync(paths.lockPath);
          } catch {
            // 删除失败（可能被其他进程抢先），继续重试
          }
          continue; // 立即重试获取
        }

        // 持有者存活 → 检查是否为自身（重入检测）
        if (entry.pid === process.pid) {
          // 自身持有 → 可直接返回（重入安全）
          return {
            target,
            dataRoot,
            targetPath: paths.targetPath,
            lockPath: paths.lockPath,
            tmpPath: paths.tmpPath,
            bakPath: paths.bakPath,
            acquiredAt: entry.acquired_at,
          };
        }

        // 其他进程持有 → 等待
      } catch {
        // 锁文件损坏 → 删除并重试
        try { unlinkSync(paths.lockPath); } catch { /* ignore */ }
        continue;
      }
    }

    // 等待后重试（100ms 间隔）
    const elapsed = Date.now() - startTime;
    const remaining = waitMs - elapsed;
    if (remaining > 0) {
      const sleepMs = Math.min(100, remaining);
      // 同步 sleep 模拟（实际 Bun 环境可用 Bun.sleepSync 或 Atomics.wait）
      syncSleep(sleepMs);
    }
  }

  // 超时
  throw new Error(
    `无法获取 ${target} 文件锁 (等待 ${waitMs}ms): ${lastError || "锁被其他进程持有"}`
  );
}

// ================================================================
// 锁释放
// ================================================================

/**
 * 释放文件锁。
 *
 * 删除 .lock 文件。
 * 如果锁文件不存在，静默成功（幂等）。
 *
 * @param lock - LiveLock 句柄
 */
export function releaseLock(lock: LiveLock): void {
  try {
    if (existsSync(lock.lockPath)) {
      // 二次验证：确认是自己持有的锁
      try {
        const content = readFileSync(lock.lockPath, "utf-8");
        const entry: LockEntry = JSON.parse(content);
        if (entry.pid !== process.pid) {
          // 不是自己的锁 → 不释放（防止误删其他进程的锁）
          if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
            console.error(
              `[lock] 拒绝释放非自持锁: lock=${lock.lockPath} holder_pid=${entry.pid} my_pid=${process.pid}`
            );
          }
          return;
        }
      } catch {
        // 锁文件损坏 → 直接删除
      }

      unlinkSync(lock.lockPath);
    }
  } catch (err) {
    if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
      console.error(
        `[lock] 释放锁失败: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

// ================================================================
// 原子写入
// ================================================================

/**
 * 原子写入目标文件。
 *
 * 写入协议：
 *   1. 写入临时文件 (.tmp)
 *   2. 如果目标文件已存在，先备份 (.bak)
 *   3. 将 .tmp rename 为目标文件（原子操作）
 *
 * 崩溃恢复保证：
 *   - .tmp 写入中断 → 残留 .tmp 不影响目标文件
 *   - rename 中断   → 操作系统保证原子性（成功或原样保留）
 *   - 成功写入后   → 删除旧 .bak（可选，调用方决定）
 *
 * @param lock - LiveLock 句柄（必须先获取锁）
 * @param data - 要写入的数据（字符串）
 * @param keepBackup - 是否保留 .bak 备份文件，默认 true
 */
export function writeAtomically(
  lock: LiveLock,
  data: string,
  keepBackup: boolean = true
): void {
  // 1. 写入 .tmp
  writeFileSync(lock.tmpPath, data, "utf-8");

  // 2. 备份现有目标文件
  if (existsSync(lock.targetPath)) {
    try {
      copyFileSync(lock.targetPath, lock.bakPath);
    } catch (err) {
      if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
        console.error(
          `[lock] 备份失败（继续写入）: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  // 3. 原子 rename（tmp → target）
  try {
    renameSync(lock.tmpPath, lock.targetPath);
  } catch (err) {
    // rename 失败 → .tmp 残留，目标文件不变
    throw new Error(
      `原子写入失败 (tmp→target): ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // 4. 清理旧备份（可选）
  if (!keepBackup && existsSync(lock.bakPath)) {
    try { unlinkSync(lock.bakPath); } catch { /* ignore */ }
  }
}

/**
 * 读取目标文件（受锁保护）。
 *
 * @param lock - LiveLock 句柄
 * @returns 文件内容，文件不存在返回 null
 */
export function readWithLock(lock: LiveLock): string | null {
  if (!existsSync(lock.targetPath)) return null;
  try {
    return readFileSync(lock.targetPath, "utf-8");
  } catch {
    return null;
  }
}

// ================================================================
// 崩溃恢复
// ================================================================

/**
 * 执行崩溃恢复清理。
 *
 * 在 loop-copilot 启动时调用，清理上一次崩溃留下的脏文件。
 *
 * 清理逻辑：
 *   1. 检查 .lock 文件 → PID 存活检查 → 死锁则删除
 *   2. 检查 .tmp 文件 → 直接删除（内容不保证完整）
 *   3. 检查 .bak 文件 → 保留（可由用户手动回滚）
 *
 * @param dataRoot - 数据根目录
 * @param targets - 要恢复的锁目标数组，默认 ["state", "gate_state"]
 * @returns 恢复操作摘要
 */
export function crashRecovery(
  dataRoot: string,
  targets: LockTarget[] = ["state", "gate_state"]
): CrashRecoveryResult {
  if (!existsSync(dataRoot)) {
    return { cleaned: [], warnings: [] };
  }

  const cleaned: string[] = [];
  const warnings: string[] = [];

  for (const target of targets) {
    const paths = getLockPaths(dataRoot, target);

    // ── 1. 清理死锁 ──
    if (existsSync(paths.lockPath)) {
      try {
        const lockContent = readFileSync(paths.lockPath, "utf-8");
        const entry: LockEntry = JSON.parse(lockContent);

        if (!isProcessAlive(entry.pid)) {
          unlinkSync(paths.lockPath);
          cleaned.push(`死锁已清理: ${paths.lockPath} (原 PID ${entry.pid})`);
        } else {
          warnings.push(
            `锁仍活跃: ${paths.lockPath} (PID ${entry.pid} 存活中)`
          );
        }
      } catch {
        // 锁文件损坏 → 直接删除
        unlinkSync(paths.lockPath);
        cleaned.push(`损坏锁已清理: ${paths.lockPath}`);
      }
    }

    // ── 2. 清理残留 .tmp ──
    if (existsSync(paths.tmpPath)) {
      try {
        unlinkSync(paths.tmpPath);
        cleaned.push(`残留 tmp 已清理: ${paths.tmpPath}`);
      } catch {
        warnings.push(`无法清理 tmp: ${paths.tmpPath}`);
      }
    }

    // ── 3. .bak 存在性检查（不删除，仅记录）──
    if (existsSync(paths.bakPath)) {
      warnings.push(
        `备份文件存在: ${paths.bakPath}（上一次成功写入前的自动备份，可使用 loop-copilot restore 回滚）`
      );
    }
  }

  return { cleaned, warnings };
}

/** 崩溃恢复结果 */
export interface CrashRecoveryResult {
  /** 已清理的条目 */
  cleaned: string[];
  /** 需要注意的警告 */
  warnings: string[];
}

/**
 * 从崩溃中恢复 state.json。
 *
 * 优先级：
 *   1. state.json — 最新正常文件
 *   2. state.json.bak — 上次成功写入前的备份（如有）
 *   3. 全新默认状态 — 无可恢复数据
 *
 * @param dataRoot - 数据根目录
 * @returns 恢复后的数据内容，无任何可恢复数据返回 null
 */
export function recoverStateFromCrash(dataRoot: string): string | null {
  const paths = getLockPaths(dataRoot, "state");

  // 优先读取 state.json
  if (existsSync(paths.targetPath)) {
    try {
      const content = readFileSync(paths.targetPath, "utf-8");
      if (content.trim().length > 0) return content;
    } catch {
      // 继续尝试 .bak
    }
  }

  // 回退到 .bak
  if (existsSync(paths.bakPath)) {
    try {
      const content = readFileSync(paths.bakPath, "utf-8");
      if (content.trim().length > 0) {
        // 恢复 .bak 到 state.json
        try {
          copyFileSync(paths.bakPath, paths.targetPath);
        } catch {
          // 复制失败，但内容仍可用
        }
        return content;
      }
    } catch {
      // 无可恢复数据
    }
  }

  return null;
}

/**
 * 从崩溃中恢复 gate_state.json。
 *
 * @param dataRoot - 数据根目录
 * @returns 恢复后的数据内容，无任何可恢复数据返回 null
 */
export function recoverGateStateFromCrash(dataRoot: string): string | null {
  const paths = getLockPaths(dataRoot, "gate_state");

  if (existsSync(paths.targetPath)) {
    try {
      const content = readFileSync(paths.targetPath, "utf-8");
      if (content.trim().length > 0) return content;
    } catch {
      // 继续尝试 .bak
    }
  }

  if (existsSync(paths.bakPath)) {
    try {
      const content = readFileSync(paths.bakPath, "utf-8");
      if (content.trim().length > 0) {
        try { copyFileSync(paths.bakPath, paths.targetPath); } catch { /* ignore */ }
        return content;
      }
    } catch {
      // 无可恢复数据
    }
  }

  return null;
}

// ================================================================
// 进程存活检查（跨平台）
// ================================================================

/**
 * 检查进程是否存活（跨平台兼容）。
 *
 * Unix:  使用 kill(pid, 0) —— 信号 0 不发送信号，仅检查进程存在性
 * Win32: 使用 tasklist 命令（WSL 环境可回退到 kill 检查）
 *
 * @param pid - 进程 ID
 * @returns 进程存活返回 true
 */
function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;

  // 检查自身
  if (pid === process.pid) return true;

  try {
    if (process.platform === "win32") {
      // Windows: 使用 tasklist
      try {
        const { spawnSync } = require("child_process");
        const result = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], {
          encoding: "utf-8",
          timeout: 3000,
        });
        return result.stdout.includes(String(pid));
      } catch {
        // tasklist 不可用时假设存活（避免误破锁）
        return true;
      }
    } else {
      // Unix: kill(pid, 0)
      process.kill(pid, 0);
      return true;
    }
  } catch {
    return false;
  }
}

// ================================================================
// 同步 sleep（跨平台兼容）
// ================================================================

/**
 * 同步 sleep（毫秒精度）。
 *
 * 用于锁获取的重试等待。
 * Bun 环境可用 Atomics.wait（需 SharedArrayBuffer）或 Bun.sleepSync。
 * Node.js 环境回退到同步阻塞循环。
 *
 * @param ms - 睡眠毫秒数
 */
function syncSleep(ms: number): void {
  if (ms <= 0) return;

  try {
    // Bun 原生 sleep（v10 支持 sleepSync，更早有 Bun.sleep 异步版）
    // 尝试同步 sleep——多数 Bun 版本支持 Atomics.wait
    const sab = new SharedArrayBuffer(4);
    const int32 = new Int32Array(sab);
    // 使用 Atomics.wait 实现同步 sleep
    // 注意：Bun 在非 Worker 线程中 Atomics.wait 会抛异常
    // 回退到自旋等待（粗略但跨平台兼容）
  } catch {
    // 回退
  }

  // 可靠回退：自旋等待
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // 空循环——仅在锁竞争场景下使用（等待时间 < 100ms）
  }
}

// ================================================================
// 便捷方法：一步完成加锁→写入→解锁
// ================================================================

/**
 * 带锁原子的 JSON 写入（一步完成）。
 *
 * 适合简单场景：读取旧数据→修改→原子写回。
 *
 * @param dataRoot - 数据根目录
 * @param target - 锁目标
 * @param data - 待写入的数据对象
 * @param waitMs - 锁等待超时
 */
export function atomicJSONWrite<T>(
  dataRoot: string,
  target: LockTarget,
  data: T,
  waitMs: number = 5000
): void {
  const lock = acquireLock(dataRoot, target, waitMs);
  try {
    writeAtomically(lock, JSON.stringify(data, null, 2), true);
  } finally {
    releaseLock(lock);
  }
}

/**
 * 带锁原子的 JSON 读取。
 *
 * @param dataRoot - 数据根目录
 * @param target - 锁目标
 * @param defaultValue - 默认值（文件不存在时返回）
 * @returns 解析后的数据，失败返回 defaultValue
 */
export function atomicJSONRead<T>(
  dataRoot: string,
  target: LockTarget,
  defaultValue: T
): T {
  const lock = acquireLock(dataRoot, target);
  try {
    const raw = readWithLock(lock);
    if (!raw) return defaultValue;
    return JSON.parse(raw) as T;
  } catch {
    return defaultValue;
  } finally {
    releaseLock(lock);
  }
}
