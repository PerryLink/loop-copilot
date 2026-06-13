/**
 * 认证解析器 —— 6 方法 + BYOK 优先级链自动探测
 * ===============================================
 *
 * 按优先级从高到低依次尝试以下认证方式：
 *   P1: gitHubToken  —— 代码中显式传入的令牌
 *   P2: capi_hmac     —— CAPI_HMAC_KEY 环境变量
 *   P3: copilot_api_token —— GITHUB_COPILOT_API_TOKEN 环境变量
 *   P4: github_token  —— GITHUB_TOKEN / GH_TOKEN 环境变量
 *   P5: oauth         —— 系统凭据管理器 / copilot CLI login
 *   P6: gh_auth       —— gh auth token 命令输出
 *   BYOK: bringYourOwnKey —— 自备 API key + endpoint override
 *
 * 令牌安全红线：
 *   - 令牌绝不写入 state.json
 *   - 令牌绝不出现于 artifacts
 *   - 令牌绝不出现于 SAP block
 *   - 令牌绝不出现于 runs.log（红action 自动过滤）
 *
 * @module auth-resolver
 */

import type { AuthConfig, AuthMethod } from "../types.js";

/**
 * 按优先级链解析认证配置。
 *
 * 探测顺序（第一个匹配即返回）：
 * 1. 显式传入的 gitHubToken（最高优先级）
 * 2. CAPI_HMAC_KEY 环境变量
 * 3. GITHUB_COPILOT_API_TOKEN 环境变量
 * 4. GITHUB_TOKEN 或 GH_TOKEN 环境变量
 * 5. OAuth 凭据（系统凭据管理器占位）
 * 6. gh auth token（fallback，运行时通过 subprocess 解析）
 * BYOK: 传入自备 key + endpoint
 *
 * @param explicitToken - 可选的显式 gitHubToken
 * @param byokConfig  - 可选的 BYOK 配置 { key, apiEndpoint }
 * @returns AuthConfig - 包含方法、令牌和可选的 API endpoint
 */
export function resolveAuth(
  explicitToken?: string,
  byokConfig?: { key: string; apiEndpoint?: string }
): AuthConfig {
  // ── BYOK: 自备 API key —— 最高优先级（显式传入 + endpoint override）──
  if (byokConfig?.key) {
    const method: AuthMethod = "byok";
    if (isTokenSuspicious(byokConfig.key)) {
      console.warn(
        "[auth-resolver] BYOK token 匹配已知令牌模式，" +
          "请确认使用的是自备 key 而非 GitHub 令牌。"
      );
    }
    return {
      method,
      token: byokConfig.key,
      apiEndpoint: byokConfig.apiEndpoint,
    };
  }

  // ── P1: 显式传入的 gitHubToken ──
  if (explicitToken && explicitToken.trim().length > 0) {
    const method: AuthMethod = "gitHubToken";
    logAuthResolution(method, "显式传入的 gitHubToken");
    return { method, token: explicitToken };
  }

  // ── P2: CAPI_HMAC_KEY 环境变量 ──
  if (process.env.CAPI_HMAC_KEY) {
    const method: AuthMethod = "capi_hmac";
    logAuthResolution(method, "CAPI_HMAC_KEY");
    return { method, token: process.env.CAPI_HMAC_KEY };
  }

  // ── P3: GITHUB_COPILOT_API_TOKEN 环境变量 ──
  if (process.env.GITHUB_COPILOT_API_TOKEN) {
    const method: AuthMethod = "copilot_api_token";
    logAuthResolution(method, "GITHUB_COPILOT_API_TOKEN");
    return { method, token: process.env.GITHUB_COPILOT_API_TOKEN };
  }

  // ── P4: GITHUB_TOKEN 或 GH_TOKEN 环境变量 ──
  if (process.env.GITHUB_TOKEN) {
    const method: AuthMethod = "github_token";
    logAuthResolution(method, "GITHUB_TOKEN");
    return { method, token: process.env.GITHUB_TOKEN };
  }
  if (process.env.GH_TOKEN) {
    const method: AuthMethod = "github_token";
    logAuthResolution(method, "GH_TOKEN");
    return { method, token: process.env.GH_TOKEN };
  }

  // ── P5: OAuth —— 系统凭据管理器（占位）──
  // Copilot SDK v1.0.0 支持 OAuth 2.0 设备流
  // 此处为占位——实际通过 SDK 自身的 login 流程处理
  const oauthToken = resolveOAuthPlaceholder();
  if (oauthToken) {
    const method: AuthMethod = "oauth";
    logAuthResolution(method, "OAuth 系统凭据管理器");
    return { method, token: oauthToken };
  }

  // ── P6: gh auth token —— fallback（运行时通过 subprocess 解析）──
  // 最低优先级，由 client-factory.ts 在创建客户端时异步解析
  const method: AuthMethod = "gh_auth";
  logAuthResolution(method, "gh auth token (fallback)");
  return { method };
}

/**
 * OAuth 凭据解析占位。
 *
 * 未来实现：
 * - 检查系统凭据管理器（Windows Credential Manager / macOS Keychain / Linux secret-service）
 * - 检查 copilot CLI 缓存的登录凭据
 * - 检查 GH_HOST 环境变量覆盖的 GitHub Enterprise Server
 *
 * @returns 解析到的令牌，失败返回 null
 */
function resolveOAuthPlaceholder(): string | null {
  // 检查是否有 copilot CLI 缓存的凭据
  // 路径参考: ~/.config/github-copilot/hosts.json
  const homeDir = process.env.HOME || process.env.USERPROFILE || "~";
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");

  const configPath = path.join(
    homeDir,
    ".config",
    "github-copilot",
    "hosts.json"
  );
  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf-8");
      const hosts = JSON.parse(raw) as Record<string, { token?: string }>;
      const ghHost = process.env.GH_HOST || "github.com";
      const hostConfig = hosts[ghHost];
      if (hostConfig?.token) {
        return hostConfig.token;
      }
    }
  } catch {
    // 凭据文件不存在或损坏——跳过，回退到 P6
  }

  return null;
}

/**
 * 检测令牌是否匹配已知的 GitHub 令牌模式。
 * 用于 BYOK 场景下的误用检测——BYOK 传入的不应是 GitHub 令牌。
 *
 * @param token - 待检测的令牌字符串
 * @returns 是否匹配 GitHub 令牌模式
 */
export function isTokenSuspicious(token: string): boolean {
  const suspiciousPatterns = [
    /^ghp_[a-zA-Z0-9]{36,}/,   // GitHub Personal Access Token (classic)
    /^github_pat_[a-zA-Z0-9]{22,}_[a-zA-Z0-9]{59,}/, // Fine-grained PAT
    /^gho_[a-zA-Z0-9]{36,}/,   // OAuth access token
    /^ghu_[a-zA-Z0-9]{36,}/,   // GitHub App user-to-server token
    /^ghs_[a-zA-Z0-9]{36,}/,   // GitHub App server-to-server token
    /^ghr_[a-zA-Z0-9]{36,}/,   // Refresh token
  ];
  return suspiciousPatterns.some((pattern) => pattern.test(token));
}

/**
 * 记录认证解析日志（debug 级别）。
 *
 * @param method - 选定的认证方法
 * @param source - 令牌来源描述
 */
function logAuthResolution(method: AuthMethod, source: string): void {
  const isDebug =
    process.env.LOOP_COPILOT_LOG_LEVEL === "debug" ||
    process.env.DEBUG?.includes("loop-copilot");
  if (isDebug) {
    console.error(
      `[auth-resolver] 认证方法: ${method} (来源: ${source})`
    );
  }
}

/**
 * 验证认证配置是否有效。
 *
 * @param config - 认证配置
 * @returns 错误消息列表（空数组表示有效）
 */
export function validateAuthConfig(config: AuthConfig): string[] {
  const errors: string[] = [];

  if (config.method === "gh_auth" && !config.token) {
    // P6 方法：令牌尚未解析——这是正常状态
    // 实际解析由 client-factory 通过 gh auth token subprocess 完成
  } else if (!config.token || config.token.trim().length === 0) {
    errors.push(
      `认证方法 ${config.method} 未提供有效令牌。请设置认证凭据后重试。`
    );
  }

  // BYOK 额外校验
  if (config.method === "byok" && !config.apiEndpoint) {
    errors.push(
      "BYOK 模式需要指定 apiEndpoint。请通过 BYOK_CONFIG 环境变量提供。"
    );
  }

  return errors;
}

/**
 * 获取认证状态的友好描述。
 *
 * @param config - 认证配置
 * @returns 人类可读的状态字符串
 */
export function describeAuth(config: AuthConfig): string {
  const methodLabels: Record<AuthMethod, string> = {
    gitHubToken: "显式传入的 gitHubToken",
    capi_hmac: "CAPI_HMAC_KEY 环境变量",
    copilot_api_token: "GITHUB_COPILOT_API_TOKEN 环境变量",
    github_token: "GITHUB_TOKEN / GH_TOKEN 环境变量",
    oauth: "OAuth 系统凭据管理器",
    gh_auth: "gh auth token (CLI fallback)",
    byok: "自备 API key (BYOK)",
  };

  const methodLabel = methodLabels[config.method] || config.method;
  const tokenStatus = config.token
    ? `[已配置: ${maskToken(config.token)}]`
    : "[待解析]";

  return `认证方法: ${methodLabel} ${tokenStatus}`;
}

/**
 * 安全遮蔽令牌——仅显示前 4 和后 4 字符。
 *
 * @param token - 原始令牌
 * @returns 遮蔽后的令牌字符串
 */
function maskToken(token: string): string {
  if (token.length <= 8) return "****";
  return token.slice(0, 4) + "****" + token.slice(-4);
}
