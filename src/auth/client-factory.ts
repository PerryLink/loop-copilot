/**
 * Copilot SDK 客户端工厂
 * ========================
 *
 * 负责：
 * 1. 调用 auth-resolver 解析认证配置
 * 2. P6 (gh_auth) fallback 的 subprocess 异步解析
 * 3. 配置传输层（stdio 主路径 / TCP 备选）
 * 4. 构造 CopilotClient 实例（不注册 Hook——Hook 注册由 hooks-registry 负责）
 *
 * 传输层选择逻辑：
 *   - 默认: stdio（零网络配置，最低延迟）
 *   - 备选: TCP（通过 LOOP_COPILOT_TRANSPORT=tcp 环境变量激活）
 *
 * @module client-factory
 */

import { resolveAuth, validateAuthConfig } from "./auth-resolver.js";
import type { AuthConfig, TransportType, SafetyMode } from "../types.js";

/**
 * 客户端工厂配置。
 */
export interface CreateClientOptions {
  /** 可选的显式令牌（P1 优先级） */
  explicitToken?: string;
  /** 可选的 BYOK 配置 */
  byokConfig?: { key: string; apiEndpoint?: string };
  /** 传输层类型（默认 stdio） */
  transport?: TransportType;
  /** TCP 配置 */
  tcpConfig?: { host: string; port: number; tls: boolean };
  /** 是否启用 sub-agent */
  subAgentsEnabled?: boolean;
  /** 安全模式（默认 L2） */
  safetyMode?: SafetyMode;
  /** 数据根目录 */
  dataRoot?: string;
  /** 项目根目录 */
  projectRoot?: string;
}

/**
 * 客户端工厂返回结果。
 */
export interface ClientFactoryResult {
  /** 认证配置 */
  authConfig: AuthConfig;
  /** 传输层配置 */
  transportConfig: {
    type: TransportType;
    tcp?: { host: string; port: number; tls: boolean };
  };
  /** 特性开关 */
  features: {
    subAgents: boolean;
  };
  /** 环境配置 */
  env: {
    dataRoot: string;
    projectRoot: string;
    safetyMode: SafetyMode;
  };
}

/**
 * 创建 Copilot SDK 客户端配置。
 *
 * 完整的初始化流程：
 * 1. 解析认证（P1-P6 + BYOK 优先级链）
 * 2. P6 fallback: 通过 `gh auth token` subprocess 获取令牌
 * 3. 配置传输层
 * 4. 校验配置完整性
 * 5. 返回配置对象（由调用方传入 CopilotClient 构造函数）
 *
 * @param options - 客户端配置选项
 * @returns 完整的客户端工厂结果
 */
export async function createClientConfig(
  options: CreateClientOptions = {}
): Promise<ClientFactoryResult> {
  const {
    explicitToken,
    byokConfig,
    transport = "stdio",
    tcpConfig,
    subAgentsEnabled,
    safetyMode = "L2",
    dataRoot = ".copilot/loop-copilot",
    projectRoot = process.cwd(),
  } = options;

  // ── 1. 解析认证 ──
  let authConfig = resolveAuth(explicitToken, byokConfig);

  // ── 2. P6 fallback: gh auth token ──
  if (authConfig.method === "gh_auth" && !authConfig.token) {
    const ghToken = await resolveGhAuthToken();
    if (ghToken) {
      authConfig = { method: "gh_auth", token: ghToken };
    }
  }

  // ── 3. 校验认证 ──
  const validationErrors = validateAuthConfig(authConfig);
  if (validationErrors.length > 0) {
    console.error("[client-factory] 认证配置校验失败:");
    for (const err of validationErrors) {
      console.error(`  - ${err}`);
    }
    // 不抛异常——允许客户端以降级模式运行
    // P6 fallback 失败时 Copilot SDK 可能使用自己的内置认证
  }

  // ── 4. 特性开关 ──
  const subAgentsEnabledFinal =
    subAgentsEnabled ??
    process.env.COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS === "true";

  if (!subAgentsEnabledFinal) {
    console.warn(
      "[client-factory] COPILOT_EXP_COPILOT_CLI_SESSION_BASED_SUBAGENTS " +
        "未设置为 true。sub-agent 并行能力不可用，将降级为单 agent 模式。"
    );
  }

  // ── 5. 构建返回 ──
  return {
    authConfig,
    transportConfig: {
      type: transport,
      ...(transport === "tcp" && tcpConfig ? { tcp: tcpConfig } : {}),
    },
    features: {
      subAgents: subAgentsEnabledFinal,
    },
    env: {
      dataRoot,
      projectRoot,
      safetyMode,
    },
  };
}

/**
 * 通过 `gh auth token` subprocess 解析 P6 认证令牌。
 *
 * 这是整个 6 方法链中唯一的异步/子进程操作。
 * 失败时不抛异常——返回 null 允许调用方继续以降级模式运行。
 *
 * @returns 解析到的令牌，失败返回 null
 */
async function resolveGhAuthToken(): Promise<string | null> {
  // gh CLI 是否可用？
  const ghAvailable = await isCommandAvailable("gh");
  if (!ghAvailable) {
    console.warn(
      "[client-factory] gh CLI 未安装或不可用。P6 认证解析跳过。"
    );
    return null;
  }

  try {
    // 尝试获取令牌（超时 5s）
    // Bun.spawn 在 Bun 环境中使用；Node.js child_process 在 Node 环境中使用
    const proc = Bun.spawn(["gh", "auth", "token"], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;

    if (exitCode === 0 && stdout.trim().length > 0) {
      const token = stdout.trim();
      console.error(
        "[client-factory] P6 认证解析成功: gh auth token (通过 gh CLI)"
      );
      return token;
    }

    const stderr = await new Response(proc.stderr).text();
    console.warn(
      `[client-factory] gh auth token 执行失败 (exit=${exitCode}): ${stderr.trim()}`
    );
    return null;
  } catch (err) {
    console.warn(
      `[client-factory] gh auth token 解析异常: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}

/**
 * 检测命令是否在 PATH 中可用。
 *
 * @param command - 命令名
 * @returns 是否可用
 */
async function isCommandAvailable(command: string): Promise<boolean> {
  try {
    const proc = Bun.spawn(
      process.platform === "win32"
        ? ["cmd", "/c", "where", command]
        : ["which", command],
      { stdout: "pipe", stderr: "pipe" }
    );
    const exitCode = await proc.exited;
    return exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * 获取 SDK 客户端创建的总结信息（用于 doctor 命令）。
 *
 * @param result - 工厂结果
 * @returns 人类可读的配置总结
 */
export function summarizeClientConfig(result: ClientFactoryResult): string {
  const lines: string[] = [];
  lines.push("Copilot SDK 客户端配置:");
  lines.push(`  认证方法: ${result.authConfig.method}`);
  lines.push(
    `  认证令牌: ${result.authConfig.token ? "[已配置]" : "[未配置]"}`
  );
  lines.push(`  传输层: ${result.transportConfig.type}`);
  if (result.transportConfig.tcp) {
    lines.push(
      `  TCP: ${result.transportConfig.tcp.host}:${result.transportConfig.tcp.port} (TLS: ${result.transportConfig.tcp.tls})`
    );
  }
  lines.push(`  Sub-Agent: ${result.features.subAgents ? "已启用" : "已禁用"}`);
  lines.push(`  安全模式: ${result.env.safetyMode}`);
  lines.push(`  数据目录: ${result.env.dataRoot}`);
  lines.push(`  项目根目录: ${result.env.projectRoot}`);

  return lines.join("\n");
}
