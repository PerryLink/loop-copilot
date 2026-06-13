/**
 * Logger — 结构化日志模块
 * ===========================
 *
 * 为 loop-copilot 提供统一的日志基础设施。
 *
 * 特性:
 *   - 四级日志: debug / info / warn / error
 *   - JSONL 格式输出（每行一条 JSON），兼容 jq 等工具
 *   - 双输出路由: 控制台（按级别着色）+ 文件（runs.log）
 *   - 自动文件轮转（超过 10MB 后缀 .1 .2 .3）
 *   - 进度专用方法（phase 变更、轮次推进、收敛事件）
 *   - 令牌/密钥自动脱敏（ghp_*, sk-*, etc.）
 *
 * @module logger
 */

import { appendFileSync, existsSync, mkdirSync, statSync, renameSync } from "fs";
import { join } from "path";

// ===== 类型 =====

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  module: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface LoggerConfig {
  /** 日志文件目录 */
  logDir: string;
  /** 最低输出级别 */
  minLevel: LogLevel;
  /** 是否输出到控制台 */
  console: boolean;
  /** 是否输出到文件 */
  file: boolean;
  /** 单文件最大字节数（0 = 不限制） */
  maxFileSize: number;
  /** 保留的备份文件数 */
  maxBackupFiles: number;
}

// ===== 默认配置 =====

const DEFAULT_CONFIG: LoggerConfig = {
  logDir: ".copilot/loop-copilot",
  minLevel: "info",
  console: true,
  file: true,
  maxFileSize: 10 * 1024 * 1024, // 10MB
  maxBackupFiles: 3,
};

// ===== 级别权重 =====

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

// ===== 控制台着色 (ANSI) =====

const LEVEL_COLORS: Record<LogLevel, string> = {
  debug: "\x1b[90m",   // gray
  info: "\x1b[36m",    // cyan
  warn: "\x1b[33m",    // yellow
  error: "\x1b[31m",   // red
};
const RESET = "\x1b[0m";

// ===== 敏感模式脱敏 =====

const SENSITIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /ghp_[a-zA-Z0-9]{36,}/g, replacement: "ghp_***REDACTED***" },
  { pattern: /gho_[a-zA-Z0-9]{36,}/g, replacement: "gho_***REDACTED***" },
  { pattern: /ghu_[a-zA-Z0-9]{36,}/g, replacement: "ghu_***REDACTED***" },
  { pattern: /ghs_[a-zA-Z0-9]{36,}/g, replacement: "ghs_***REDACTED***" },
  { pattern: /sk-[a-zA-Z0-9]{32,}/g, replacement: "sk-***REDACTED***" },
  { pattern: /sk-ant-[a-zA-Z0-9_-]{32,}/g, replacement: "sk-ant-***REDACTED***" },
];

/**
 * Logger 单例
 */
export class Logger {
  private static instance: Logger | null = null;

  private readonly config: LoggerConfig;
  private logFilePath: string;

  private constructor(config: LoggerConfig) {
    this.config = config;
    this.logFilePath = join(config.logDir, "runs.log");
    this.ensureLogDir();
  }

  /** 获取单例 */
  static getInstance(config?: Partial<LoggerConfig>): Logger {
    if (!Logger.instance) {
      Logger.instance = new Logger({ ...DEFAULT_CONFIG, ...config });
    }
    return Logger.instance;
  }

  /** 重置单例（测试用） */
  static reset(): void {
    Logger.instance = null;
  }

  // ===== 日志级别 API =====

  debug(message: string, data?: Record<string, unknown>): void {
    this.log("debug", "loop-copilot", message, data);
  }

  info(message: string, data?: Record<string, unknown>): void {
    this.log("info", "loop-copilot", message, data);
  }

  warn(message: string, data?: Record<string, unknown>): void {
    this.log("warn", "loop-copilot", message, data);
  }

  error(message: string, data?: Record<string, unknown>): void {
    this.log("error", "loop-copilot", message, data);
  }

  // ===== 进度专用方法 =====

  /** 记录 phase 变更 */
  phaseChange(from: string, to: string, cycle: number): void {
    this.info(`Phase 变更: ${from} → ${to}`, {
      event: "phase_change",
      from_phase: from,
      to_phase: to,
      cycle,
    });
  }

  /** 记录轮次推进 */
  cycleAdvance(cycle: number, phase: string): void {
    this.info(`第 ${cycle} 轮开始`, {
      event: "cycle_advance",
      cycle,
      phase,
    });
  }

  /** 记录收敛事件 */
  convergence(counter: number, rounds: number): void {
    this.info(`收敛: ${counter}/${rounds}`, {
      event: "convergence",
      convergence_counter: counter,
      required_rounds: rounds,
    });
  }

  /** 记录新问题 */
  newIssue(severity: string, description: string): void {
    this.warn(`新问题 [${severity}]: ${description.slice(0, 200)}`, {
      event: "new_issue",
      severity,
      description_snippet: description.slice(0, 500),
    });
  }

  /** 记录终止 */
  termination(status: string, reason?: string): void {
    const level = status === "complete" ? "info" : "warn";
    this.log(
      level as LogLevel,
      "loop-copilot",
      `终止: ${status}${reason ? ` (${reason})` : ""}`,
      { event: "termination", status, reason },
    );
  }

  /** 记录工具调用（轻量） */
  toolCall(tool: string, toolCallId: string, permission: string): void {
    this.debug(`工具调用: ${tool} [${permission}]`, {
      event: "tool_call",
      tool,
      tool_call_id: toolCallId,
      permission,
    });
  }

  // ===== 通用日志 =====

  /**
   * 底层日志写入
   */
  private log(
    level: LogLevel,
    module: string,
    message: string,
    data?: Record<string, unknown>,
  ): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.config.minLevel]) return;

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      module,
      message: this.sanitize(message),
      data: data ? this.sanitizeData(data) : undefined,
    };

    if (this.config.console) {
      this.writeConsole(entry);
    }
    if (this.config.file) {
      this.writeFile(entry);
    }
  }

  // ===== 输出 =====

  private writeConsole(entry: LogEntry): void {
    const color = LEVEL_COLORS[entry.level] ?? "";
    const line = `${color}[${entry.timestamp}] [${entry.level.toUpperCase()}] ${entry.message}${RESET}`;
    if (entry.level === "error") {
      console.error(line);
    } else if (entry.level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  private writeFile(entry: LogEntry): void {
    this.checkRotation();
    const line = JSON.stringify(entry) + "\n";
    appendFileSync(this.logFilePath, line, "utf-8");
  }

  // ===== 文件轮转 =====

  private checkRotation(): void {
    if (this.config.maxFileSize <= 0) return;
    if (!existsSync(this.logFilePath)) return;

    const stats = statSync(this.logFilePath);
    if (stats.size < this.config.maxFileSize) return;

    // 轮转: runs.log → runs.log.1, runs.log.1 → runs.log.2, ...
    for (let i = this.config.maxBackupFiles; i >= 1; i--) {
      const oldPath = i === 1
        ? this.logFilePath
        : `${this.logFilePath}.${i - 1}`;
      const newPath = `${this.logFilePath}.${i}`;
      if (existsSync(oldPath)) {
        if (existsSync(newPath) && i === this.config.maxBackupFiles) {
          // 删除最旧的备份
          const { unlinkSync } = require("fs");
          unlinkSync(newPath);
        }
        renameSync(oldPath, newPath);
      }
    }
  }

  // ===== 脱敏 =====

  private sanitize(text: string): string {
    let result = text;
    for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
      result = result.replace(pattern, replacement);
    }
    return result;
  }

  private sanitizeData(data: Record<string, unknown>): Record<string, unknown> {
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (typeof value === "string") {
        sanitized[key] = this.sanitize(value);
      } else if (typeof value === "object" && value !== null) {
        sanitized[key] = this.sanitizeData(value as Record<string, unknown>);
      } else {
        sanitized[key] = value;
      }
    }
    return sanitized;
  }

  // ===== 初始化 =====

  private ensureLogDir(): void {
    if (!existsSync(this.config.logDir)) {
      mkdirSync(this.config.logDir, { recursive: true });
    }
  }

  /** 获取日志文件路径 */
  getLogPath(): string {
    return this.logFilePath;
  }
}
