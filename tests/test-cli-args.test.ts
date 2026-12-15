/**
 * CLI 参数解析回归测试
 *
 * 覆盖 README 中记录的 `loop-copilot start <goal>` 以及 `--goal <goal>` 两种写法。
 */
import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCLIArgs, resolveWatchdogEntry } from "../src/index";

describe("parseCLIArgs", () => {
  it("parses documented `start <goal>` form", () => {
    const opts = parseCLIArgs(["start", "Write a Python CLI weather tool"]);
    expect(opts.command).toBe("start");
    expect(opts.goal).toBe("Write a Python CLI weather tool");
  });

  it("parses `start --safe <goal>` form", () => {
    const opts = parseCLIArgs(["start", "--safe", "重构数据库层"]);
    expect(opts.command).toBe("start");
    expect(opts.safe).toBe(true);
    expect(opts.goal).toBe("重构数据库层");
  });

  it("parses `--goal <goal>` form used by older README examples", () => {
    const opts = parseCLIArgs(["--goal", "Write a Python CLI weather tool"]);
    expect(opts.command).toBe("start");
    expect(opts.goal).toBe("Write a Python CLI weather tool");
  });

  it("parses bare goal and flags", () => {
    const opts = parseCLIArgs([
      "--part1",
      "--max-cycles=7",
      "design an auth system",
    ]);
    expect(opts.command).toBe("start");
    expect(opts.part1Only).toBe(true);
    expect(opts.maxCycles).toBe(7);
    expect(opts.goal).toBe("design an auth system");
  });

  it("does not treat the command name as the goal", () => {
    const opts = parseCLIArgs(["init"]);
    expect(opts.command).toBe("init");
    expect(opts.goal).toBeUndefined();
  });

  it("parses status/doctor/resume without goal", () => {
    for (const command of ["status", "doctor", "resume"]) {
      const opts = parseCLIArgs([command]);
      expect(opts.command).toBe(command);
      expect(opts.goal).toBeUndefined();
    }
  });
});

describe("resolveWatchdogEntry", () => {
  it("finds watchdog.ts in source mode and watchdog.js in build output", () => {
    const dir = mkdtempSync(join(tmpdir(), "loop-copilot-watchdog-"));
    try {
      expect(resolveWatchdogEntry(dir)).toBeNull();

      writeFileSync(join(dir, "watchdog.ts"), "// source entry");
      expect(resolveWatchdogEntry(dir)).toBe(join(dir, "watchdog.ts"));

      writeFileSync(join(dir, "watchdog.js"), "// built entry");
      expect(resolveWatchdogEntry(dir)).toBe(join(dir, "watchdog.js"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
