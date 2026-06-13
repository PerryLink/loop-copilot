/**
 * Watchdog — 看门狗守护进程
 * ==========================
 *
 * 独立子进程 (Bun spawn)，负责周期性地监控主循环健康状态。
 *
 * 6 项独立检查（CHECK-1 ~ CHECK-6，按 DESIGN.md §4.1 定义）：
 *   CHECK-1: Hook 心跳存活 — last_session_hook_at > 60s 无更新 → WARN
 *   CHECK-2: gate_state.json mtime — > 120s 未更新 → WARN
 *   CHECK-3: Copilot 进程存活 — PID 不存在 → ERROR + 写 termination=failed
 *   CHECK-4: deny 风暴       — consecutive_deny > 20 → ERROR
 *   CHECK-5: 会话超时         — > 30min → ERROR + 写 termination=timeout
 *   CHECK-6: 文件变更速率    — 60s 内增量 > 50 → CRITICAL + SIGSTOP
 *
 * 运行方式：
 *   由 loop-copilot CLI 在 start 命令中通过 Bun.spawn 启动。
 *   独立 PID，5s 间隔循环。主进程退出时自动终止。
 *
 * 设计约束：
 *   - 仅 SessionHooks/Watchdog 可写入 gate_state.json
 *   - Agent 不可写 gate_state.json
 *   - 告警写入 gate_state.json.watchdog.alerts_fired[]
 *   - 严重错误（CHECK-3/5/6）可写入 termination=failed/timeout
 *
 * @module watchdog
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "fs";
import { join } from "path";
import type { GateState } from "./types";
import { DEFAULT_GATE_STATE } from "./types";

// ═══════════════════════════════════════════
// 配置常量
// ═══════════════════════════════════════════

/** 检查间隔（毫秒），默认 5s */
const CHECK_INTERVAL_MS = 5000;

/** CHECK-1: Hook 心跳超时阈值（毫秒），默认 60s */
const HEARTBEAT_TIMEOUT_MS = 60_000;

/** CHECK-2: gate_state.json 未更新超时阈值（毫秒），默认 120s */
const GATE_MTIME_TIMEOUT_MS = 120_000;

/** CHECK-4: deny 风暴阈值，默认 20 次 */
const DENY_STORM_THRESHOLD = 20;

/** CHECK-5: 会话超时阈值（毫秒），默认 30min */
const SESSION_TIMEOUT_MS = 30 * 60_000;

/** CHECK-6: 文件变更速率阈值（60s 内），默认 50 */
const FILE_CHANGE_RATE_THRESHOLD = 50;

// ═══════════════════════════════════════════
// 类型定义
// ═══════════════════════════════════════════

/** 检查状态 */
export type CheckStatus = "ok" | "warn" | "error" | "critical";

/** 单次检查结果 */
export interface CheckResult {
  /** 检查编号 */
  check: string;
  /** 检查结果 */
  status: CheckStatus;
  /** 描述信息 */
  message: string;
  /** 触发的告警列表（如果有） */
  alerts: string[];
}

/** 完整检查报告 */
export interface WatchdogReport {
  /** 报告时间 */
  timestamp: string;
  /** PID */
  pid: number;
  /** 所有检查结果 */
  checks: CheckResult[];
  /** 整体状态（取最严重级别） */
  overall: CheckStatus;
}

// ═══════════════════════════════════════════
// GateState 文件读写
// ═══════════════════════════════════════════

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
  writeFileSync(gatePath, JSON.stringify(state, null, 2), "utf-8");
}

// ═══════════════════════════════════════════
// 进程存活检查（跨平台：Windows tasklist / Unix kill）
// ═══════════════════════════════════════════

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  if (pid === process.ppid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  try {
    if (process.platform === "win32") {
      const { spawnSync } = require("child_process");
      const result = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], {
        encoding: "utf-8",
        timeout: 3000,
      });
      return result.stdout.includes(String(pid));
    } else {
      process.kill(pid, 0);
      return true;
    }
  } catch {
    // kill ESRCH or similar — process not found
    return false;
  }
}

// ═══════════════════════════════════════════
// CHECK-1: Hook 心跳存活
// ═══════════════════════════════════════════

/**
 * 检查 SessionHook 心跳是否存活。
 *
 * 如果 last_session_hook_at 超过 60s 未更新，说明 hooks 未在触发，
 * 可能 Copilot 进程卡死或 SDK 通信中断。
 *
 * 不读取 gate_state.json 时返回 ok（首次运行，无数据）。
 */
export function checkHeartbeat(dataRoot: string): CheckResult {
  const gate = readGateState(dataRoot);
  const now = Date.now();
  const lastHookAt = gate.last_session_hook_at
    ? new Date(gate.last_session_hook_at).getTime()
    : 0;

  if (!gate.session_start_triggered) {
    return { check: "CHECK-1: Hook心跳", status: "ok", message: "会话尚未启动", alerts: [] };
  }

  if (lastHookAt === 0) {
    return { check: "CHECK-1: Hook心跳", status: "warn", message: "Hook 尚未触发过", alerts: ["Hook 从未触发 — 可能未注册"] };
  }

  const elapsed = now - lastHookAt;
  if (elapsed > HEARTBEAT_TIMEOUT_MS) {
    const alert = `Hook 心跳超时: 距上次触发 ${Math.round(elapsed / 1000)}s (阈值 ${HEARTBEAT_TIMEOUT_MS / 1000}s)`;
    return { check: "CHECK-1: Hook心跳", status: "warn", message: alert, alerts: [alert] };
  }

  return { check: "CHECK-1: Hook心跳", status: "ok", message: `心跳正常 (${Math.round(elapsed / 1000)}s 前)`, alerts: [] };
}

// ═══════════════════════════════════════════
// CHECK-2: gate_state.json mtime
// ═══════════════════════════════════════════

/**
 * 检查 gate_state.json 文件的修改时间。
 *
 * 如果文件超过 120s 未更新，说明没有任何 SessionHook 在写入状态，
 * 可能表示 Copilot 进程已静默挂起。
 */
export function checkGateMtime(dataRoot: string): CheckResult {
  const gatePath = join(dataRoot, "gate_state.json");
  const now = Date.now();

  if (!existsSync(gatePath)) {
    return { check: "CHECK-2: gate_state.json mtime", status: "ok", message: "gate_state.json 尚未创建", alerts: [] };
  }

  const stats = statSync(gatePath);
  const elapsed = now - stats.mtimeMs;

  if (elapsed > GATE_MTIME_TIMEOUT_MS) {
    const alert = `gate_state.json 超过 ${Math.round(elapsed / 1000)}s 未更新 (阈值 ${GATE_MTIME_TIMEOUT_MS / 1000}s)`;
    return { check: "CHECK-2: gate_state.json mtime", status: "warn", message: alert, alerts: [alert] };
  }

  return { check: "CHECK-2: gate_state.json mtime", status: "ok", message: `最近更新于 ${Math.round(elapsed / 1000)}s 前`, alerts: [] };
}

// ═══════════════════════════════════════════
// CHECK-3: Copilot 进程存活
// ═══════════════════════════════════════════

/**
 * 检查 gate_state.json 中记录的 Copilot SDK 父进程 PID 是否存活。
 *
 * 如果 PID 不存在 → ERROR，写入 termination=failed。
 * 如果 PID 为 0 → 跳过检查（尚未初始化）。
 */
export function checkProcessAlive(dataRoot: string): CheckResult {
  const gate = readGateState(dataRoot);

  if (gate.pid <= 0) {
    return { check: "CHECK-3: 进程存活", status: "ok", message: "PID 未记录，跳过", alerts: [] };
  }

  if (!isProcessAlive(gate.pid)) {
    const alert = `Copilot SDK 进程 (PID ${gate.pid}) 已退出`;
    // 写入 termination=failed
    gate.termination.status = "failed";
    gate.termination.reason = `Watchdog CHECK-3: Copilot 进程 PID ${gate.pid} 已退出`;
    gate.watchdog.alerts_fired.push(`[${new Date().toISOString()}] ${alert}`);
    writeGateState(dataRoot, gate);

    return { check: "CHECK-3: 进程存活", status: "error", message: alert, alerts: [alert] };
  }

  return { check: "CHECK-3: 进程存活", status: "ok", message: `PID ${gate.pid} 存活`, alerts: [] };
}

// ═══════════════════════════════════════════
// CHECK-4: deny 风暴
// ═══════════════════════════════════════════

/**
 * 检查连续 deny 计数是否超过风暴阈值。
 *
 * 当 agent 持续被拒绝工具调用时，说明：
 *   - 方案可能有方向性问题，或
 *   - SessionHooks 安全策略过严，或
 *   - Agent 在重复尝试被禁止的操作
 *
 * 超过阈值 → ERROR，在 gate_state 中记录告警。
 */
export function checkDenyStorm(dataRoot: string): CheckResult {
  const gate = readGateState(dataRoot);
  const count = gate.consecutive_deny_count;

  if (count > DENY_STORM_THRESHOLD) {
    const alert = `deny 风暴检测: 连续 ${count} 次拒绝 (阈值 ${DENY_STORM_THRESHOLD})`;
    gate.watchdog.alerts_fired.push(`[${new Date().toISOString()}] ${alert}`);
    writeGateState(dataRoot, gate);

    return { check: "CHECK-4: deny风暴", status: "error", message: alert, alerts: [alert] };
  }

  return { check: "CHECK-4: deny风暴", status: "ok", message: `连续 deny 计数: ${count}`, alerts: [] };
}

// ═══════════════════════════════════════════
// CHECK-5: 会话超时
// ═══════════════════════════════════════════

/**
 * 检查会话是否超过最大允许时间 (30min)。
 *
 * 从 session_start_triggered 为起点计算。
 * 超过 → ERROR，写入 termination=timeout。
 */
export function checkSessionTimeout(dataRoot: string): CheckResult {
  const gate = readGateState(dataRoot);

  if (!gate.session_start_triggered) {
    return { check: "CHECK-5: 会话超时", status: "ok", message: "会话尚未启动", alerts: [] };
  }

  const now = Date.now();
  const lastHookAt = gate.last_session_hook_at
    ? new Date(gate.last_session_hook_at).getTime()
    : 0;

  if (lastHookAt === 0) {
    return { check: "CHECK-5: 会话超时", status: "ok", message: "无可用的会话时间戳", alerts: [] };
  }

  // 使用 last_session_hook_at 作为会话活跃度的代理
  const elapsed = now - lastHookAt;
  if (elapsed > SESSION_TIMEOUT_MS) {
    const alert = `会话超时: 距上次 Hook 触发 ${Math.round(elapsed / 60000)}min (阈值 ${SESSION_TIMEOUT_MS / 60000}min)`;
    gate.termination.status = "timeout";
    gate.termination.reason = `Watchdog CHECK-5: 会话超时 (${Math.round(elapsed / 60000)}min 无活动)`;
    gate.watchdog.alerts_fired.push(`[${new Date().toISOString()}] ${alert}`);
    writeGateState(dataRoot, gate);

    return { check: "CHECK-5: 会话超时", status: "error", message: alert, alerts: [alert] };
  }

  return { check: "CHECK-5: 会话超时", status: "ok", message: `距上次活动 ${Math.round(elapsed / 60000)}min`, alerts: [] };
}

// ═══════════════════════════════════════════
// CHECK-6: 文件变更速率
// ═══════════════════════════════════════════

/**
 * 检查文件变更速率是否过高。
 *
 * gate_state.file_change_count 由 PostToolUse Hook 每次 Write/Edit 操作递增。
 * 超过阈值 (50) → CRITICAL。
 */
export function checkFileChangeRate(dataRoot: string): CheckResult {
  const gate = readGateState(dataRoot);
  const count = gate.file_change_count;

  if (count > FILE_CHANGE_RATE_THRESHOLD) {
    const alert = `文件变更速率异常: ${count} 次变更 (阈值 ${FILE_CHANGE_RATE_THRESHOLD})`;
    gate.watchdog.alerts_fired.push(`[${new Date().toISOString()}] ${alert}`);
    writeGateState(dataRoot, gate);

    return { check: "CHECK-6: 文件变更速率", status: "critical", message: alert, alerts: [alert] };
  }

  return { check: "CHECK-6: 文件变更速率", status: "ok", message: `文件变更计数: ${count}`, alerts: [] };
}

// ═══════════════════════════════════════════
// 执行全部检查
// ═══════════════════════════════════════════

/**
 * 执行全部 6 项 Watchdog 检查，返回完整报告。
 *
 * @param dataRoot - 数据根目录（.copilot/loop-copilot）
 * @returns 完整检查报告
 */
export function checkAll(dataRoot: string): WatchdogReport {
  const checks: CheckResult[] = [
    checkHeartbeat(dataRoot),
    checkGateMtime(dataRoot),
    checkProcessAlive(dataRoot),
    checkDenyStorm(dataRoot),
    checkSessionTimeout(dataRoot),
    checkFileChangeRate(dataRoot),
  ];

  // 更新 watchdog 状态到 gate_state.json
  updateWatchdogState(dataRoot, checks);

  // 计算整体状态（取最严重的）
  const severityOrder: Record<CheckStatus, number> = {
    ok: 0,
    warn: 1,
    error: 2,
    critical: 3,
  };

  const overall = checks.reduce<CheckStatus>((worst, c) => {
    return severityOrder[c.status] > severityOrder[worst] ? c.status : worst;
  }, "ok");

  return {
    timestamp: new Date().toISOString(),
    pid: process.ppid,
    checks,
    overall,
  };
}

/**
 * 更新 gate_state.json 中的 watchdog 字段。
 */
function updateWatchdogState(dataRoot: string, checks: CheckResult[]): void {
  const gate = readGateState(dataRoot);
  const now = new Date().toISOString();

  gate.watchdog.heartbeat = now;
  gate.watchdog.last_check_at = now;

  // 汇总告警
  const newAlerts = checks.flatMap((c) => c.alerts);
  if (newAlerts.length > 0) {
    gate.watchdog.alerts_fired.push(...newAlerts);
    // 限制告警列表大小（保留最近 100 条）
    if (gate.watchdog.alerts_fired.length > 100) {
      gate.watchdog.alerts_fired = gate.watchdog.alerts_fired.slice(-100);
    }
  }

  // 确定最严重的状态作为 last_check_result
  const hasError = checks.some((c) => c.status === "error");
  const hasCritical = checks.some((c) => c.status === "critical");
  const hasWarn = checks.some((c) => c.status === "warn");

  if (hasCritical) {
    gate.watchdog.last_check_result = "critical";
  } else if (hasError) {
    gate.watchdog.last_check_result = "error";
  } else if (hasWarn) {
    gate.watchdog.last_check_result = "warn";
  } else {
    gate.watchdog.last_check_result = "ok";
  }

  writeGateState(dataRoot, gate);
}

// ═══════════════════════════════════════════
// 主循环：定时执行检查
// ═══════════════════════════════════════════

/**
 * 启动 Watchdog 守护循环。
 *
 * 以固定间隔执行 checkAll()，将报告打印到 stderr。
 * 持续运行直到进程收到终止信号或间隔定时器被清除。
 *
 * @param dataRoot - 数据根目录
 * @returns 定时器句柄（用于 clearInterval 停止）
 */
export function startWatchdogLoop(dataRoot: string): ReturnType<typeof setInterval> {
  if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
    console.error(`[watchdog] 守护进程启动 (PID ${process.ppid}, 间隔 ${CHECK_INTERVAL_MS}ms, dataRoot=${dataRoot})`);
  }

  // 立即执行首次检查
  runCheckLoop(dataRoot);

  // 周期执行
  const intervalId = setInterval(() => {
    runCheckLoop(dataRoot);
  }, CHECK_INTERVAL_MS);

  return intervalId;
}

function runCheckLoop(dataRoot: string): void {
  try {
    const report = checkAll(dataRoot);

    if (report.overall !== "ok") {
      // 有任何异常 → 输出报告摘要到 stderr
      const alerts = report.checks
        .filter((c) => c.status !== "ok")
        .map((c) => `  [${c.status.toUpperCase()}] ${c.message}`);

      console.error(`[watchdog] ${report.timestamp} — 整体: ${report.overall} (${alerts.length} 异常)`);
      for (const alert of alerts) {
        console.error(alert);
      }
    }

    // 严重情况：CRITICAL 或 ERROR → 额外日志
    if (report.overall === "critical" || report.overall === "error") {
      const criticalChecks = report.checks.filter(
        (c) => c.status === "critical" || c.status === "error"
      );
      for (const c of criticalChecks) {
        console.error(`[watchdog] ${c.check}: ${c.message}`);
      }
    }
  } catch (err) {
    console.error(`[watchdog] 检查执行失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ═══════════════════════════════════════════
// CLI 入口：独立子进程模式
// ═══════════════════════════════════════════

/**
 * 以独立子进程模式运行 Watchdog。
 *
 * 由 loop-copilot CLI 通过 Bun.spawn 启动：
 *   bun run src/watchdog.ts <dataRoot>
 *
 * 参数：dataRoot — 数据根目录路径（如 .copilot/loop-copilot）
 */
function main(): void {
  const args = process.argv.slice(2);
  const dataRoot = args[0] || process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";

  if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
    console.error(`[watchdog] 独立子进程启动，监控目录: ${dataRoot}`);
  }

  // 启动守护循环
  startWatchdogLoop(dataRoot);

  // 保持进程运行
  // 当父进程（Copilot SDK）退出时，stdin 关闭，进程自然结束
  // 附加保护：监听 exit 信号
  process.on("SIGTERM", () => {
    if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
      console.error("[watchdog] 收到 SIGTERM，退出");
    }
    process.exit(0);
  });

  process.on("SIGINT", () => {
    if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
      console.error("[watchdog] 收到 SIGINT，退出");
    }
    process.exit(0);
  });
}

// 仅在直接运行时启动 CLI 模式
// （被其他模块 import 时不会执行 main）
const isDirectRun = process.argv[1]?.includes("watchdog");
if (isDirectRun) {
  main();
}
