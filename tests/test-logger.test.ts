/**
 * Logger 单元测试
 *
 * 测试结构化日志模块：
 *   - 四级日志输出
 *   - 日志级别过滤
 *   - 敏感信息脱敏
 *   - 单例模式
 *   - 进度专用方法
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { mkdirSync, rmSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { Logger } from "../src/logger.js";

const TEST_LOG_DIR = join(process.cwd(), ".test-logger-tmp");

describe("Logger", () => {
  beforeEach(() => {
    Logger.reset();
    if (existsSync(TEST_LOG_DIR)) rmSync(TEST_LOG_DIR, { recursive: true });
    mkdirSync(TEST_LOG_DIR, { recursive: true });
  });

  describe("singleton pattern", () => {
    it("getInstance should return same instance", () => {
      const a = Logger.getInstance({ logDir: TEST_LOG_DIR });
      const b = Logger.getInstance();
      expect(a).toBe(b);
    });

    it("reset should clear singleton", () => {
      const a = Logger.getInstance({ logDir: TEST_LOG_DIR });
      Logger.reset();
      const b = Logger.getInstance({ logDir: TEST_LOG_DIR });
      expect(a).not.toBe(b);
    });
  });

  describe("log levels", () => {
    it("should not throw for any log level", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "debug",
        console: false,
        file: true,
      });

      expect(() => logger.debug("debug msg")).not.toThrow();
      expect(() => logger.info("info msg")).not.toThrow();
      expect(() => logger.warn("warn msg")).not.toThrow();
      expect(() => logger.error("error msg")).not.toThrow();
    });

    it("should write log entries to runs.log", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "info",
        console: false,
        file: true,
      });

      logger.info("test message", { key: "value" });
      const logPath = join(TEST_LOG_DIR, "runs.log");
      expect(existsSync(logPath)).toBe(true);

      const content = readFileSync(logPath, "utf-8");
      expect(content).toContain("test message");
      expect(content).toContain('"level":"info"');
    });

    it("should respect minLevel filter", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "error",
        console: false,
        file: true,
      });

      logger.info("should be filtered");
      logger.warn("should be filtered too");
      logger.error("should appear");

      const logPath = join(TEST_LOG_DIR, "runs.log");
      const content = readFileSync(logPath, "utf-8");
      expect(content).not.toContain("should be filtered");
      expect(content).toContain("should appear");
    });
  });

  describe("token sanitization", () => {
    it("should redact Anthropic API keys", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "info",
        console: false,
        file: true,
      });

      logger.info("Using key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456");
      const logPath = join(TEST_LOG_DIR, "runs.log");
      const content = readFileSync(logPath, "utf-8");
      expect(content).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456");
      expect(content).toContain("REDACTED");
    });

    it("should redact GitHub tokens", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "info",
        console: false,
        file: true,
      });

      logger.info("Token: ghp_1234567890abcdefghij1234567890abcdefghij");
      const logPath = join(TEST_LOG_DIR, "runs.log");
      const content = readFileSync(logPath, "utf-8");
      expect(content).not.toContain("ghp_1234567890abcdefghij1234567890abcdefghij");
      expect(content).toContain("REDACTED");
    });

    it("should sanitize data fields recursively", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "info",
        console: false,
        file: true,
      });

      logger.info("API call", {
        auth: { key: "sk-ant-secret12345678901234567890123456" },
      });

      const logPath = join(TEST_LOG_DIR, "runs.log");
      const content = readFileSync(logPath, "utf-8");
      expect(content).not.toContain("sk-ant-secret");
      expect(content).toContain("REDACTED");
    });
  });

  describe("progress methods", () => {
    it("phaseChange should log phase transition", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "info",
        console: false,
        file: true,
      });

      logger.phaseChange("part_1_1", "part_1_2", 1);
      const content = readFileSync(join(TEST_LOG_DIR, "runs.log"), "utf-8");
      expect(content).toContain("phase_change");
      expect(content).toContain("part_1_1");
      expect(content).toContain("part_1_2");
    });

    it("cycleAdvance should log cycle number", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "info",
        console: false,
        file: true,
      });

      logger.cycleAdvance(3, "part_2_2");
      const content = readFileSync(join(TEST_LOG_DIR, "runs.log"), "utf-8");
      expect(content).toContain("cycle_advance");
      expect(content).toContain('"cycle":3');
    });

    it("convergence should log counter and rounds", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "info",
        console: false,
        file: true,
      });

      logger.convergence(2, 3);
      const content = readFileSync(join(TEST_LOG_DIR, "runs.log"), "utf-8");
      expect(content).toContain("convergence");
    });

    it("termination should log status and reason", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "info",
        console: false,
        file: true,
      });

      logger.termination("complete", "All done");
      const content = readFileSync(join(TEST_LOG_DIR, "runs.log"), "utf-8");
      expect(content).toContain("termination");
      expect(content).toContain("complete");
      expect(content).toContain("All done");
    });

    it("newIssue should log severity", () => {
      const logger = Logger.getInstance({
        logDir: TEST_LOG_DIR,
        minLevel: "info",
        console: false,
        file: true,
      });

      logger.newIssue("P0", "Critical security vulnerability");
      const content = readFileSync(join(TEST_LOG_DIR, "runs.log"), "utf-8");
      expect(content).toContain("new_issue");
      expect(content).toContain("P0");
      expect(content).toContain("security");
    });
  });

  describe("getLogPath", () => {
    it("should return the runs.log path", () => {
      const logger = Logger.getInstance({ logDir: TEST_LOG_DIR });
      expect(logger.getLogPath()).toContain("runs.log");
    });
  });
});
