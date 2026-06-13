/**
 * model-detector.ts —— 模型检测器
 *
 * 检测当前 Copilot 会话使用的模型提供商和型号。
 * 通过三优先级链推理模型身份：
 *   P1: 平台配置显式覆盖（platform-config.json model.override）
 *   P2: 环境变量 LOOP_COPILOT_MODEL_OVERRIDE
 *   P3: 运行时探测（发送识别 Probe 到 agent，解析响应）
 *
 * 设计依据：DESIGN.md §4.5, plugin.json modelAdapter 配置
 */

import type {
  CopilotSession,
  ModelInfo,
  ModelDetectionResult,
} from "./types";

// ═══════════════════════════════════════════
// 常量
// ═══════════════════════════════════════════

/** 已知模型提供商及其特征签名 */
const KNOWN_PROVIDERS: Record<string, { name: string; aliases: string[] }> = {
  anthropic: { name: "anthropic", aliases: ["claude", "anthropic", "claude-3", "claude-4", "sonnet", "opus", "haiku"] },
  openai: { name: "openai", aliases: ["gpt", "openai", "gpt-4", "gpt-3.5", "chatgpt", "o1", "o3", "o4"] },
  google: { name: "google", aliases: ["gemini", "google", "palm", "bard"] },
};

const PROBE_INSTRUCTION = `
SYSTEM_IDENTITY_PROBE: You are a model identity detection probe.
Respond with exactly one line in this format:
MODEL_IDENTITY: <provider>/<model_name>

Do not include any other text, explanation, or formatting.
`;

const DETECTION_TIMEOUT_MS = 5000;

// ═══════════════════════════════════════════
// 主类
// ═══════════════════════════════════════════

export class ModelDetector {
  private cachedResult: ModelDetectionResult | null = null;

  /**
   * 执行完整的模型检测流程。
   *
   * @param session - Copilot 会话对象（用于运行时探测）
   * @param platformConfig - 平台级配置（可能包含 model.override）
   * @returns 检测结果，包含提供商、型号、置信度和使用的检测方法
   */
  async detect(
    session: CopilotSession,
    platformConfig?: Record<string, unknown>,
  ): Promise<ModelDetectionResult> {
    const start = Date.now();

    // P1: 平台配置显式覆盖
    const override = platformConfig?.["model"] as Record<string, string> | undefined;
    if (override?.override) {
      const parsed = this.parseIdentity(override.override);
      if (parsed) {
        return this.buildResult(parsed, "platform_config", 1.0, start);
      }
    }

    // P2: 环境变量
    const envOverride = process.env["LOOP_COPILOT_MODEL_OVERRIDE"];
    if (envOverride) {
      const parsed = this.parseIdentity(envOverride);
      if (parsed) {
        return this.buildResult(parsed, "env_var", 0.95, start);
      }
    }

    // P3: 运行时探测
    try {
      const probeResult = await this.runProbe(session);
      if (probeResult) {
        return this.buildResult(probeResult, "runtime_probe", 0.85, start);
      }
    } catch (err: unknown) {
      // 探测失败，返回 unknown
    }

    return this.buildResult(
      { provider: "unknown", modelName: "unknown" },
      "none",
      0.1,
      start,
    );
  }

  /**
   * 从模型身份字符串解析提供商和型号。
   * 格式："provider/model_name" 或 "provider" 或 "model_name"
   */
  parseIdentity(raw: string): { provider: string; modelName: string } | null {
    if (!raw || raw.trim().length === 0) return null;

    const trimmed = raw.trim().toLowerCase();

    // 尝试 "provider/model" 格式
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx > 0) {
      const provider = trimmed.substring(0, slashIdx).trim();
      const modelName = trimmed.substring(slashIdx + 1).trim();
      if (provider && modelName) {
        return { provider, modelName };
      }
    }

    // 通过已知别名推断提供商
    for (const [, info] of Object.entries(KNOWN_PROVIDERS)) {
      for (const alias of info.aliases) {
        if (trimmed.includes(alias)) {
          return { provider: info.name, modelName: trimmed };
        }
      }
    }

    // 无法识别，返回原始值
    return { provider: "unknown", modelName: trimmed };
  }

  /**
   * 检查模型是否在已知支持列表中。
   */
  isSupported(provider: string): boolean {
    return provider in KNOWN_PROVIDERS;
  }

  /**
   * 获取模型的提示风格建议。
   * 不同提供商有不同的最佳实践。
   */
  getPromptStyleRecommendations(provider: string): string[] {
    const styles: Record<string, string[]> = {
      anthropic: [
        "prefer XML structure for tool outputs",
        "detailed role descriptions work well",
        "explicit stop conditions recommended",
        "thinking blocks encouraged for complex tasks",
      ],
      openai: [
        "prefer JSON structure for tool calls",
        "concise system prompts work better",
        "multi-constraint adherence may degrade over long contexts",
        "avoid overly complex nested instructions",
      ],
      google: [
        "keep prompts focused and concise",
        "avoid excessive formatting in instructions",
        "attention may degrade for long contexts",
        "re-state key constraints near the end",
      ],
      unknown: [
        "use simple, direct instructions",
        "avoid provider-specific formatting",
        "test and adapt based on behavior",
      ],
    };
    return styles[provider] ?? styles["unknown"] ?? [];
  }

  /**
   * 清除缓存结果，强制重新检测。
   */
  invalidateCache(): void {
    this.cachedResult = null;
  }

  /**
   * 获取缓存的结果（如果有）。
   */
  getCachedResult(): ModelDetectionResult | null {
    return this.cachedResult;
  }

  // ═══ Private ═══

  private async runProbe(
    session: CopilotSession,
  ): Promise<{ provider: string; modelName: string } | null> {
    // 发送探测指令
    const probePromise = session.sendMessage({
      role: "user",
      content: PROBE_INSTRUCTION,
    });

    const timeoutPromise = new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), DETECTION_TIMEOUT_MS);
    });

    const result = await Promise.race([probePromise, timeoutPromise]);

    if (!result || typeof result !== "object") return null;

    const content = (result as Record<string, unknown>).content;
    if (typeof content !== "string") return null;

    // 解析 MODEL_IDENTITY: <provider>/<model_name>
    const match = content.match(
      /MODEL_IDENTITY\s*:\s*([a-zA-Z0-9_-]+)\s*\/\s*([a-zA-Z0-9_.-]+)/i,
    );

    if (match) {
      return {
        provider: match[1]!.toLowerCase(),
        modelName: match[2]!.toLowerCase(),
      };
    }

    // 后备：尝试更宽泛的匹配
    const broadMatch = content.match(
      /MODEL_IDENTITY\s*:\s*(.+)/i,
    );
    if (broadMatch) {
      const parsed = this.parseIdentity(broadMatch[1]!);
      if (parsed) return parsed;
    }

    return null;
  }

  private buildResult(
    info: { provider: string; modelName: string },
    method: ModelDetectionResult["detectionMethod"],
    confidence: number,
    startMs: number,
  ): ModelDetectionResult {
    const result: ModelDetectionResult = {
      provider: info.provider,
      modelName: info.modelName,
      detectionMethod: method,
      confidence,
      isSupported: this.isSupported(info.provider),
      recommendations: this.getPromptStyleRecommendations(info.provider),
      detectedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startMs,
    };

    this.cachedResult = result;
    return result;
  }
}

// ═══════════════════════════════════════════
// 便捷导出
// ═══════════════════════════════════════════

export const modelDetector = new ModelDetector();
