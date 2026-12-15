/**
 * watchdog.ts 模块测试
 *
 * 覆盖 CHECK-1~6 各场景：正常、WARN、ERROR、CRITICAL
 * 通过临时目录 mock gate_state.json 进行单元级验证。
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, utimesSync } from "fs";
import { join } from "path";
import type { GateState } from "../src/types";
import { DEFAULT_GATE_STATE } from "../src/types";

// ═══════════════════════════════════════════
// Test helpers
// ═══════════════════════════════════════════

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(import.meta.dirname || __dirname, ".tmp-watchdog-test-" + Date.now());
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

function writeTestGateState(dataRoot: string, overrides: Partial<GateState>): void {
  const base: GateState = {
    ...DEFAULT_GATE_STATE,
    session_id: "test-session",
    pid: process.ppid,
    session_start_triggered: true,
    ...overrides,
  };
  const gatePath = join(dataRoot, "gate_state.json");
  writeFileSync(gatePath, JSON.stringify(base, null, 2), "utf-8");
}

function readTestGateState(dataRoot: string): GateState {
  const gatePath = join(dataRoot, "gate_state.json");
  return JSON.parse(readFileSync(gatePath, "utf-8"));
}

// ═══════════════════════════════════════════
// Dynamic import of watchdog module
// ═══════════════════════════════════════════

let watchdogModule: typeof import("../src/watchdog");

async function loadModule(): Promise<void> {
  watchdogModule = await import("../src/watchdog");
}

// ═══════════════════════════════════════════
// CHECK-1: Hook 心跳存活
// ═══════════════════════════════════════════

describe("Watchdog CHECK-1: Hook heartbeat", () => {
  test("returns ok when heartbeat is recent (< 60s)", async () => {
    await loadModule();
    writeTestGateState(tmpDir, {
      watchdog: {
        ...DEFAULT_GATE_STATE.watchdog,
        heartbeat: new Date(Date.now() - 10_000).toISOString(),
        alerts_fired: [],
        last_check_at: "",
        last_check_result: "ok",
      },
      last_session_hook_at: new Date(Date.now() - 10_000).toISOString(),
    });
    const result = watchdogModule.checkHeartbeat(tmpDir);
    expect(result.status).toBe("ok");
    expect(result.alerts.length).toBe(0);
  });

  test("returns warn when heartbeat is stale (> 60s)", async () => {
    await loadModule();
    writeTestGateState(tmpDir, {
      watchdog: {
        ...DEFAULT_GATE_STATE.watchdog,
        heartbeat: new Date(Date.now() - 70_000).toISOString(),
        alerts_fired: [],
        last_check_at: "",
        last_check_result: "ok",
      },
      last_session_hook_at: new Date(Date.now() - 70_000).toISOString(),
    });
    const result = watchdogModule.checkHeartbeat(tmpDir);
    expect(result.status).toBe("warn");
    expect(result.alerts.length).toBeGreaterThan(0);
    expect(result.alerts[0]).toContain("心跳");
  });

  test("returns ok when no heartbeat field (first run)", async () => {
    await loadModule();
    // No gate_state.json at all
    const result = watchdogModule.checkHeartbeat(join(tmpDir, "nonexistent"));
    expect(result.status).toBe("ok");
  });
});

// ═══════════════════════════════════════════
// CHECK-2: gate_state.json mtime
// ═══════════════════════════════════════════

describe("Watchdog CHECK-2: gate_state.json mtime", () => {
  test("returns ok when recently updated", async () => {
    await loadModule();
    writeTestGateState(tmpDir, {
      last_session_hook_at: new Date(Date.now() - 5_000).toISOString(),
    });
    const result = watchdogModule.checkGateMtime(tmpDir);
    expect(result.status).toBe("ok");
  });

  test("returns warn when not updated for > 120s", async () => {
    await loadModule();
    writeTestGateState(tmpDir, {
      last_session_hook_at: new Date(Date.now() - 130_000).toISOString(),
    });
    // CHECK-2 实际依据 gate_state.json 的 mtime，而非 JSON 字段。
    const old = new Date(Date.now() - 130_000);
    utimesSync(join(tmpDir, "gate_state.json"), old, old);
    const result = watchdogModule.checkGateMtime(tmpDir);
    expect(result.status).toBe("warn");
    expect(result.alerts[0]).toContain("gate_state.json");
  });
});

// ═══════════════════════════════════════════
// CHECK-3: Copilot 进程存活
// ═══════════════════════════════════════════

describe("Watchdog CHECK-3: Process alive", () => {
  test("returns ok when PID is alive (self)", async () => {
    await loadModule();
    writeTestGateState(tmpDir, { pid: process.ppid });
    const result = watchdogModule.checkProcessAlive(tmpDir);
    expect(result.status).toBe("ok");
  });

  test("returns error when PID is dead", async () => {
    await loadModule();
    const deadPid = 99999999;
    writeTestGateState(tmpDir, { pid: deadPid });
    const result = watchdogModule.checkProcessAlive(tmpDir);
    // A dead PID should trigger an error/warn
    expect(["error", "warn"]).toContain(result.status);
    expect(result.alerts.length).toBeGreaterThan(0);
  });
});

// ═══════════════════════════════════════════
// CHECK-4: deny 风暴
// ═══════════════════════════════════════════

describe("Watchdog CHECK-4: Deny storm", () => {
  test("returns ok when deny count is low", async () => {
    await loadModule();
    writeTestGateState(tmpDir, { consecutive_deny_count: 3 });
    const result = watchdogModule.checkDenyStorm(tmpDir);
    expect(result.status).toBe("ok");
    expect(result.alerts.length).toBe(0);
  });

  test("returns error when deny count exceeds threshold (> 20)", async () => {
    await loadModule();
    writeTestGateState(tmpDir, { consecutive_deny_count: 25 });
    const result = watchdogModule.checkDenyStorm(tmpDir);
    expect(result.status).toBe("error");
    expect(result.alerts[0]).toContain("deny");
  });
});

// ═══════════════════════════════════════════
// CHECK-5: 会话超时
// ═══════════════════════════════════════════

describe("Watchdog CHECK-5: Session timeout", () => {
  test("returns ok when session is recent", async () => {
    await loadModule();
    writeTestGateState(tmpDir, {
      session_start_triggered: true,
      last_session_hook_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const result = watchdogModule.checkSessionTimeout(tmpDir);
    expect(result.status).toBe("ok");
  });

  test("returns error when session > 30 min", async () => {
    await loadModule();
    writeTestGateState(tmpDir, {
      session_start_triggered: true,
      last_session_hook_at: new Date(Date.now() - 31 * 60_000).toISOString(),
    });
    const result = watchdogModule.checkSessionTimeout(tmpDir);
    expect(result.status).toBe("error");
    expect(result.alerts[0]).toContain("超时");
  });

  test("returns ok when session not started yet", async () => {
    await loadModule();
    writeTestGateState(tmpDir, {
      session_start_triggered: false,
    });
    const result = watchdogModule.checkSessionTimeout(tmpDir);
    expect(result.status).toBe("ok");
  });
});

// ═══════════════════════════════════════════
// CHECK-6: 文件变更速率
// ═══════════════════════════════════════════

describe("Watchdog CHECK-6: File change rate", () => {
  test("returns ok when rate is normal", async () => {
    await loadModule();
    writeTestGateState(tmpDir, { file_change_count: 5 });
    const result = watchdogModule.checkFileChangeRate(tmpDir);
    expect(result.status).toBe("ok");
  });

  test("returns critical when rate exceeds 50", async () => {
    await loadModule();
    writeTestGateState(tmpDir, { file_change_count: 60 });
    const result = watchdogModule.checkFileChangeRate(tmpDir);
    expect(result.status).toBe("critical");
    expect(result.alerts[0]).toContain("文件变更");
  });
});

// ═══════════════════════════════════════════
// Integration: checkAll runs all 6 checks
// ═══════════════════════════════════════════

describe("Watchdog checkAll integration", () => {
  test("runs all 6 checks and returns report", async () => {
    await loadModule();
    writeTestGateState(tmpDir, {
      pid: process.ppid,
      session_start_triggered: true,
      last_session_hook_at: new Date().toISOString(),
      watchdog: { ...DEFAULT_GATE_STATE.watchdog, heartbeat: new Date().toISOString() },
      file_change_count: 1,
      consecutive_deny_count: 0,
    });
    const report = watchdogModule.checkAll(tmpDir);
    expect(report).toBeDefined();
    expect(report.checks).toBeDefined();
    expect(report.checks.length).toBe(6);
    // All should be ok with fresh data and alive PID
    const statuses = report.checks.map((c) => c.status);
    expect(statuses.every((s) => s === "ok" || s === "warn")).toBe(true);
  });
});
