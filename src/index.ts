#!/usr/bin/env bun
/**
 * loop-copilot CLI 入口 —— 最小骨架
 * ===================================
 *
 * 本文件是 Bun CLI binary 的入口点。
 *
 * 命令结构：
 *   loop-copilot start <目标>       → 启动全自动开发闭环
 *   loop-copilot start --safe <目标> → L1 安全模式
 *   loop-copilot start --unsafe <目标> → L3 无限制模式
 *   loop-copilot start --part1 <目标>  → 仅 Part 1 设计气泡
 *   loop-copilot start --max-cycles 7 <目标> → 自定义轮次上限
 *   loop-copilot init               → 初始化项目配置
 *   loop-copilot status             → 查看当前状态
 *   loop-copilot doctor             → 环境诊断
 *   loop-copilot resume             → 从中断恢复
 *
 * 架构三层：
 *   Layer 1: Bun CLI Binary（循环驱动层）—— 本文件所在层
 *   Layer 2: Copilot SDK SessionHooks（拦截层）
 *   Layer 3: state.json + artifacts/（状态持久化层）
 *
 * @module index
 */

import { join, dirname } from "path";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import type { CLIOptions, CLICommand, SafetyMode, LoopState } from "./types.js";
import { LoopDriver } from "./loop-driver.js";

const VERSION = "0.1.0";
const DEFAULT_MAX_CYCLES = 5;

// ================================================================
// 命令行参数解析
// ================================================================

/**
 * 解析 CLI 命令行参数。
 *
 * 支持的 flags：
 *   --safe       → L1 安全模式（每次关键操作暂停确认）
 *   --unsafe     → L3 无限制模式（仅灾难性操作拦截）
 *   --part1      → 仅执行 Part 1 设计气泡
 *   --flat-mode  → 全量上下文注入（诊断用途）
 *   --max-cycles=N → 自定义最大轮次（默认 5）
 *
 * @param args - process.argv.slice(2)
 * @returns 解析后的选项
 */
export function parseCLIArgs(args: string[]): CLIOptions {
  const commands = ["start", "init", "status", "doctor", "resume"];
  const hasCommand = args.length > 0 && commands.includes(args[0] ?? "");
  const command: CLICommand = (hasCommand ? args[0] : "start") as CLICommand;
  const positional = (hasCommand ? args.slice(1) : args)
    .filter((a) => !a.startsWith("--"));
  // goal: 第一个非 flag 的位置参数。
  // 同时兼容 `start "<goal>"`、`--goal "<goal>"` 与裸 `"<goal>"`。
  const goal = positional.length > 0 ? positional.join(" ") : undefined;

  // flags
  const safe = args.includes("--safe");
  const unsafe = args.includes("--unsafe");
  const part1Only = args.includes("--part1");
  const flatMode = args.includes("--flat-mode");

  // --max-cycles=N
  const maxCyclesArg = args.find((a) => a.startsWith("--max-cycles="));
  const maxCycles = maxCyclesArg
    ? parseInt(maxCyclesArg.split("=")[1] ?? String(DEFAULT_MAX_CYCLES), 10)
    : DEFAULT_MAX_CYCLES;

  return {
    command,
    goal,
    safe,
    unsafe,
    maxCycles: Number.isNaN(maxCycles) ? DEFAULT_MAX_CYCLES : maxCycles,
    part1Only,
    flatMode,
  };
}

/**
 * 解析 Watchdog 入口文件。
 * 源码模式使用 src/watchdog.ts，构建产物使用 dist/watchdog.js。
 * 找不到时返回 null（调用方必须告警，不能静默跳过）。
 */
export function resolveWatchdogEntry(runtimeDir: string): string | null {
  return (
    [join(runtimeDir, "watchdog.js"), join(runtimeDir, "watchdog.ts")].find(
      (candidate) => existsSync(candidate),
    ) ?? null
  );
}

// ================================================================
// 帮助与版本信息
// ================================================================

function printBanner(): void {
  console.log(`
╔══════════════════════════════════════════════════╗
║  loop-copilot v${VERSION}                                ║
║  目标驱动的全自动开发闭环系统                      ║
║  基于 GitHub Copilot SDK v1.0.0 SessionHooks       ║
╚══════════════════════════════════════════════════╝
`);
}

function printHelp(): void {
  console.log(`
用法: loop-copilot <command> [options]

命令:
  start <目标>    启动全自动开发闭环
  init            初始化项目配置（.copilot/loop-copilot/）
  status          查看当前 loop 状态
  doctor          环境诊断（SDK 版本/认证/特性开关）
  resume          从中断的 state.json 恢复执行（尚未实现，仅打印提示）

选项:
  --safe          L1 安全模式（每次关键操作需确认）
  --unsafe        L3 无限制模式（仅灾难性操作拦截）
  --part1         仅执行 Part 1 设计气泡
  --max-cycles=N  最大循环轮次（默认 5）
  --flat-mode     全量上下文注入（诊断用途）

示例:
  loop-copilot start "用 TypeScript 写一个 TODO CLI"
  loop-copilot start --safe "重构数据库层"
  loop-copilot start --part1 "设计用户认证系统"
  loop-copilot init
  loop-copilot doctor
`);
}

// ================================================================
// 命令处理器
// ================================================================

/**
 * doctor 命令 —— 环境诊断。
 *
 * 检查：
 * 1. Bun 运行时版本
 * 2. Copilot SDK 版本（从 package.json 依赖读取）
 * 3. 认证状态（通过 auth-resolver 优先级链）
 * 4. COPILOT_EXP 特性开关状态
 * 5. Git 版本
 * 6. 平台信息
 */
async function cmdDoctor(_opts: CLIOptions): Promise<void> {
  console.log("loop-copilot doctor: 正在检查环境...\n");

  const checks: { name: string; status: "ok" | "warn" | "error"; detail: string }[] = [];

  // 1. Bun 版本
  try {
    const proc = Bun.spawn(["bun", "--version"], { stdout: "pipe", stderr: "pipe" });
    const version = (await new Response(proc.stdout).text()).trim();
    checks.push({ name: "Bun 运行时", status: "ok", detail: `v${version}` });
  } catch {
    checks.push({ name: "Bun 运行时", status: "error", detail: "Bun 未安装或不可用" });
  }

  // 2. Copilot SDK
  try {
    const pkgJsonPath = join(import.meta.dirname || __dirname, "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
    const sdkVersion = pkg?.dependencies?.["@github/copilot-sdk"] || "未知";
    checks.push({ name: "Copilot SDK", status: "ok", detail: `依赖版本: ${sdkVersion}` });
  } catch {
    checks.push({ name: "Copilot SDK", status: "warn", detail: "无法读取 package.json" });
  }

  // 3. 认证状态
  const { resolveAuth, describeAuth } = await import("./auth/auth-resolver.js");
  const authConfig = resolveAuth();
  const authDesc = describeAuth(authConfig);
  checks.push({
    name: "认证状态",
    status: authConfig.token ? "ok" : "warn",
    detail: authDesc,
  });

  // 4. 特性开关
  const subAgentsEnabled =
    process.env.COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS === "true";
  checks.push({
    name: "Sub-Agent 特性",
    status: subAgentsEnabled ? "ok" : "warn",
    detail: subAgentsEnabled
      ? "COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS=true"
      : "未设置（sub-agent 并行不可用）",
  });

  // 5. Git
  try {
    const proc = Bun.spawn(["git", "--version"], { stdout: "pipe", stderr: "pipe" });
    const version = (await new Response(proc.stdout).text()).trim();
    checks.push({ name: "Git", status: "ok", detail: version });
  } catch {
    checks.push({ name: "Git", status: "warn", detail: "Git 未安装" });
  }

  // 6. 平台
  checks.push({
    name: "平台",
    status: "ok",
    detail: `${process.platform} (${process.arch})`,
  });

  // 输出
  for (const check of checks) {
    const icon = check.status === "ok" ? "✓" : check.status === "warn" ? "⚠" : "✗";
    console.log(`  ${icon} ${check.name}: ${check.detail}`);
  }

  console.log(`\ndoctor 检查完成。`);
}

/**
 * init 命令 —— 初始化项目配置。
 *
 * 创建 .copilot/loop-copilot/ 目录结构：
 * - state.json（默认初始值）
 * - gate_state.json（默认初始值）
 * - artifacts/ 目录
 * - claude_layers/ 目录
 * - hooks/ 目录
 */
async function cmdInit(_opts: CLIOptions): Promise<void> {
  const dataRoot = process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";
  console.log(`loop-copilot init: 正在初始化 ${dataRoot}/ ...\n`);

  const fs = await import("fs");
  const path = await import("path");

  const dirs = [
    dataRoot,
    path.join(dataRoot, "artifacts"),
    path.join(dataRoot, "claude_layers", "layer1_phases"),
    path.join(dataRoot, "claude_layers", "layer2_safety"),
    path.join(dataRoot, "hooks"),
  ];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      console.log(`  创建目录: ${dir}`);
    } else {
      console.log(`  目录已存在: ${dir}`);
    }
  }

  // 生成初始 state.json
  const statePath = path.join(dataRoot, "state.json");
  if (!fs.existsSync(statePath)) {
    const { DEFAULT_LOOP_STATE } = await import("./types.js");
    fs.writeFileSync(
      statePath,
      JSON.stringify(DEFAULT_LOOP_STATE, null, 2),
      "utf-8"
    );
    console.log(`  创建文件: ${statePath}`);
  }

  // 生成初始 gate_state.json
  const gatePath = path.join(dataRoot, "gate_state.json");
  if (!fs.existsSync(gatePath)) {
    const { DEFAULT_GATE_STATE } = await import("./types.js");
    fs.writeFileSync(
      gatePath,
      JSON.stringify(DEFAULT_GATE_STATE, null, 2),
      "utf-8"
    );
    console.log(`  创建文件: ${gatePath}`);
  }

  console.log(`\n初始化完成。使用 'loop-copilot start <目标>' 开始。`);
}

/**
 * status 命令 —— 查看当前 loop 状态。
 */
async function cmdStatus(_opts: CLIOptions): Promise<void> {
  const dataRoot = process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";
  const fs = await import("fs");
  const path = await import("path");

  const statePath = path.join(dataRoot, "state.json");
  if (!fs.existsSync(statePath)) {
    console.log("loop-copilot status: 尚未初始化。请先执行 'loop-copilot init'。");
    return;
  }

  try {
    const state = JSON.parse(fs.readFileSync(statePath, "utf-8"));
    console.log(`
═══════════════════════════════════════
  loop-copilot 状态
═══════════════════════════════════════
Phase:        ${state.progress?.phase || "unknown"}
Cycle:        ${state.progress?.cycle || 0}
Converged:    ${state.progress?.convergence_counter || 0} 轮
VPass:        ${state.progress?.verification_pass_count || 0}
安全模式:      ${state.safety_mode || "L2"}
P0:           ${state.issues?.active?.p0?.length || 0}
P1:           ${state.issues?.active?.p1?.length || 0}
P2:           ${state.issues?.active?.p2?.length || 0}
终止状态:      ${state.termination?.status || "unknown"}
用户目标:      ${state.user_goal || "(未设定)"}
═══════════════════════════════════════
`);
  } catch {
    console.log("loop-copilot status: state.json 解析失败。");
  }
}

/**
 * start 命令 —— 启动全自动开发闭环。
 *
 * 创建 LoopDriver 实例并驱动完整的 Think-Act-Observe 循环，
 * 直到任务完成或达到终止条件。
 */
async function cmdStart(opts: CLIOptions): Promise<void> {
  const { goal, safe, unsafe, maxCycles, part1Only, flatMode } = opts;

  const safetyMode: SafetyMode = safe ? "L1" : unsafe ? "L3" : "L2";

  if (!goal) {
    console.log("错误: start 命令需要指定一个目标。");
    console.log("  示例: loop-copilot start \"用 TypeScript 写一个 TODO CLI\"");
    process.exit(1);
  }

  const dataRoot = process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";
  const projectRoot = process.cwd();

  console.log(
    `loop-copilot start:` +
      ` goal="${goal}"` +
      ` safety=${safetyMode}` +
      ` cycles=${maxCycles}` +
      `${part1Only ? " (仅Part1)" : ""}` +
      `${flatMode ? " (flat-mode)" : ""}`
  );
  console.log(`  项目根目录: ${projectRoot}`);
  console.log(`  数据目录: ${dataRoot}`);
  console.log("");

  // 自动初始化（若尚未初始化）
  const statePath = join(dataRoot, "state.json");
  if (!existsSync(statePath)) {
    console.log("未检测到 state.json，自动初始化...");
    await cmdInit(opts);
  }

  // 创建 LoopDriver 并运行
  const driver = new LoopDriver({
    projectRoot,
    dataRoot,
    goal,
    safetyMode,
    maxCycles,
    part1Only,
    flatMode,
  });

  console.log("正在启动开发闭环...\n");

  // 启动 Watchdog 守护子进程
  const spawnWatchdog = (entry: string, root: string) =>
    Bun.spawn(["bun", "run", entry, root], {
      stdio: ["ignore", "inherit", "inherit"],
    });
  type WatchdogProcess = ReturnType<typeof spawnWatchdog>;
  let watchdogProc: WatchdogProcess | null = null;
  let finalState: LoopState;
  try {
    const runtimeDir = import.meta.dirname || __dirname;
    // 源码模式（src/index.ts）与构建产物（dist/index.js）分别对应
    // watchdog.ts / watchdog.js；绝不能静默跳过。
    const watchdogEntry = resolveWatchdogEntry(runtimeDir);
    if (watchdogEntry) {
      const proc = spawnWatchdog(watchdogEntry, dataRoot);
      watchdogProc = proc;
      if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
        console.error(
          `[loop-copilot] Watchdog 子进程已启动 (PID ${proc.pid})`
        );
      }
    } else {
      console.error(
        `[loop-copilot] 警告: 未找到 Watchdog 入口 (${join(runtimeDir, "watchdog.js")} / watchdog.ts)，` +
          `安全监控本次不会启动。`
      );
    }
    finalState = await driver.run();
  } finally {
    // 停止 Watchdog
    if (watchdogProc) {
      try {
        watchdogProc.kill("SIGTERM");
        if (process.env.LOOP_COPILOT_LOG_LEVEL === "debug") {
          console.error("[loop-copilot] Watchdog 子进程已终止");
        }
      } catch {
        // 可能已经退出
      }
    }
  }

  console.log("\n═══════════════════════════════════════");
  console.log(`  loop-copilot 终止`);
  console.log(`  状态: ${finalState.termination.status}`);
  if (finalState.termination.reason) {
    console.log(`  原因: ${finalState.termination.reason}`);
  }
  console.log(`  总轮次: ${finalState.progress.cycle}`);
  console.log(`  最终 Phase: ${finalState.progress.phase}`);
  console.log("═══════════════════════════════════════");
}

/**
 * resume 命令 —— 从中断恢复（骨架占位）。
 */
async function cmdResume(_opts: CLIOptions): Promise<void> {
  const dataRoot = process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";
  console.log(`loop-copilot resume: 从 ${dataRoot}/state.json 恢复...`);
  console.log("[M1 骨架] 恢复引擎尚未实现 (M2+)。");
}

// ================================================================
// 主入口
// ================================================================

/**
 * loop-copilot 主函数。
 *
 * 命令行参数解析 → 命令分发 → 执行。
 * 入口点由 Bun 编译时指定（package.json bin + build.ts entrypoints）。
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);

  // --help / -h
  if (args.includes("--help") || args.includes("-h")) {
    printBanner();
    printHelp();
    return;
  }

  // --version / -v
  if (args.includes("--version") || args.includes("-v")) {
    console.log(`loop-copilot v${VERSION}`);
    return;
  }

  const opts = parseCLIArgs(args);

  switch (opts.command) {
    case "doctor":
      printBanner();
      await cmdDoctor(opts);
      break;
    case "init":
      printBanner();
      await cmdInit(opts);
      break;
    case "status":
      printBanner();
      await cmdStatus(opts);
      break;
    case "start":
      printBanner();
      await cmdStart(opts);
      break;
    case "resume":
      printBanner();
      await cmdResume(opts);
      break;
    default:
      printHelp();
      break;
  }
}

// 运行（仅作为入口执行时；被测试 import 时不自动启动 CLI）
if (import.meta.main) {
  main().catch((err) => {
    console.error("loop-copilot 错误:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
