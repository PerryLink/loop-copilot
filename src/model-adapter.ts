/**
 * model-adapter.ts —— 模型适配层
 *
 * 根据检测到的模型提供商调整提示词格式、工具调用模式和终止信号。
 * 提供统一的适配接口，使上层 loop-driver 无需关心底层模型差异。
 *
 * 适配维度（6 个）：
 *   - 角色定义格式（XML vs JSON vs 自然语言）
 *   - 工具调用格式（tool_use XML vs function_call JSON）
 *   - 停止信号（不同模型的特殊 token）
 *   - 推理风格（chain-of-thought 位置与方式）
 *   - 禁止项表达（显式 vs 隐式）
 *   - 自我纠正能力（re-prompt 策略）
 */

import type { ModelInfo, CopilotMessage, PromptAdaptation } from "./types";
import { modelDetector } from "./model-detector";

// ═══════════════════════════════════════════
// 适配器注册表
// ═══════════════════════════════════════════

interface ModelAdapterConfig {
  /** 角色定义格式：xml | json | natural */
  roleFormat: "xml" | "json" | "natural";
  /** 工具调用格式 */
  toolCallFormat: "tool_use_xml" | "function_call_json" | "native";
  /** 自定义停止序列 */
  stopSequences: string[];
  /** 提示词模板前缀 */
  promptPrefix: string;
  /** 提示词模板后缀 */
  promptSuffix: string;
  /** 是否支持预填充 assistant 消息 */
  supportsPrefill: boolean;
  /** 最大工具调用嵌套深度 */
  maxToolCallDepth: number;
  /** 推荐的温度范围 */
  temperatureRange: [number, number];
}

const ADAPTER_REGISTRY: Record<string, ModelAdapterConfig> = {
  anthropic: {
    roleFormat: "xml",
    toolCallFormat: "tool_use_xml",
    stopSequences: ["</tool_call>", "</thinking>", "\n\nHuman:", "\n\nAssistant:"],
    promptPrefix: "",
    promptSuffix: "",
    supportsPrefill: true,
    maxToolCallDepth: 50,
    temperatureRange: [0.0, 1.0],
  },
  openai: {
    roleFormat: "json",
    toolCallFormat: "function_call_json",
    stopSequences: [],
    promptPrefix: "",
    promptSuffix: "",
    supportsPrefill: false,
    maxToolCallDepth: 20,
    temperatureRange: [0.0, 2.0],
  },
  google: {
    roleFormat: "natural",
    toolCallFormat: "native",
    stopSequences: [],
    promptPrefix: "",
    promptSuffix: "\n\nRemember to stay focused and follow the instructions carefully.",
    supportsPrefill: false,
    maxToolCallDepth: 15,
    temperatureRange: [0.0, 1.0],
  },
  unknown: {
    roleFormat: "natural",
    toolCallFormat: "native",
    stopSequences: [],
    promptPrefix: "",
    promptSuffix: "",
    supportsPrefill: false,
    maxToolCallDepth: 10,
    temperatureRange: [0.0, 1.0],
  },
};

// ═══════════════════════════════════════════
// 主类
// ═══════════════════════════════════════════

export class ModelAdapter {
  private config: ModelAdapterConfig;
  private provider: string;

  constructor(provider: string) {
    this.provider = provider;
    this.config = ADAPTER_REGISTRY[provider] ?? ADAPTER_REGISTRY["unknown"] ?? {
      roleFormat: "natural",
      toolCallFormat: "native",
      stopSequences: [],
      promptPrefix: "",
      promptSuffix: "",
      supportsPrefill: false,
      maxToolCallDepth: 10,
      temperatureRange: [0.0, 1.0],
    };
  }

  /**
   * 从检测结果创建适配器。
   */
  static fromDetection(provider: string, modelName: string): ModelAdapter {
    return new ModelAdapter(provider);
  }

  /**
   * 获取适配器配置。
   */
  getConfig(): ModelAdapterConfig {
    return { ...this.config };
  }

  /**
   * 适配提示词：添加特定供应商的前缀/后缀。
   */
  adaptSystemPrompt(basePrompt: string): string {
    let adapted = basePrompt;

    // 添加前缀
    if (this.config.promptPrefix) {
      adapted = this.config.promptPrefix + "\n" + adapted;
    }

    // 添加后缀
    if (this.config.promptSuffix) {
      adapted = adapted + "\n" + this.config.promptSuffix;
    }

    // Anthropic 模型：添加 XML 标签包装关键约束
    if (this.provider === "anthropic") {
      adapted = this.wrapCriticalConstraints(adapted);
    }

    // OpenAI 模型：简化结构，避免过长的嵌套指令
    if (this.provider === "openai") {
      adapted = this.flattenNestedInstructions(adapted);
    }

    // Google 模型：在末尾重申关键约束
    if (this.provider === "google") {
      adapted = this.reiterateKeyConstraints(adapted);
    }

    return adapted;
  }

  /**
   * 格式化工具调用指令。
   * 不同模型有不同的工具调用语法。
   */
  formatToolInstruction(toolName: string, toolSchema: Record<string, unknown>): string {
    switch (this.config.toolCallFormat) {
      case "tool_use_xml": {
        // Anthropic 风格：XML 格式
        const params = JSON.stringify(toolSchema.parameters ?? {}, null, 2);
        return [
          `Use the following tool when appropriate:`,
          ``,
          `<tool_description>`,
          `<tool_name>${toolName}</tool_name>`,
          `<description>${toolSchema.description ?? ""}</description>`,
          `<parameters>`,
          params,
          `</parameters>`,
          `</tool_description>`,
          ``,
          `To use this tool, respond with:`,
          `<tool_call>{"name": "${toolName}", "arguments": { ... }}</tool_call>`,
        ].join("\n");
      }
      case "function_call_json": {
        // OpenAI 风格：JSON 函数定义
        return JSON.stringify(
          {
            type: "function",
            function: {
              name: toolName,
              description: toolSchema.description ?? "",
              parameters: toolSchema.parameters ?? {},
            },
          },
          null,
          2,
        );
      }
      case "native":
      default: {
        // 通用格式
        return `Tool: ${toolName}\nDescription: ${toolSchema.description ?? ""}\nArguments: ${JSON.stringify(toolSchema.parameters ?? {})}`;
      }
    }
  }

  /**
   * 检查给定的完成信号是否是合法的模型停止信号。
   */
  isStopSequence(text: string): boolean {
    for (const seq of this.config.stopSequences) {
      if (text.includes(seq)) return true;
    }
    return false;
  }

  /**
   * 获取 JSON 修复提示词（用于容错场景）。
   * 不同模型对不同提示词格式的响应不同。
   */
  getJSONFixPrompt(malformedJSON: string, error: string): string {
    if (this.provider === "anthropic") {
      return `The following JSON response was malformed. Please fix it and return only valid JSON:\n\n${malformedJSON}\n\nError: ${error}\n\nReturn ONLY the fixed JSON, no other text.`;
    }
    if (this.provider === "openai") {
      return `Fix this malformed JSON and return only the corrected version:\n${malformedJSON}\n\nError: ${error}`;
    }
    // 通用
    return `Please correct this invalid JSON. Error: ${error}\n\n${malformedJSON}\n\nReturn only valid JSON.`;
  }

  /**
   * 获取 re-prompt 策略（自我纠正）。
   * 当 agent 偏离轨道时使用的提示词。
   */
  getRePrompt(currentTask: string, deviation: string): string {
    if (this.provider === "anthropic") {
      return [
        `<re_align>`,
        `You have deviated from the current task.`,
        ``,
        `<current_task>${currentTask}</current_task>`,
        `<deviation>${deviation}</deviation>`,
        ``,
        `Please return to the current task and continue. Do not acknowledge this message directly — just resume your work on the task.`,
        `</re_align>`,
      ].join("\n");
    }
    // 通用
    return `You have deviated from: ${currentTask}\nDeviation: ${deviation}\nPlease return to the task. Continue working without acknowledging this message.`;
  }

  // ═══ Private ═══

  private wrapCriticalConstraints(prompt: string): string {
    // 查找关键安全/规则段落并用 <critical> 标签包裹
    const sections = prompt.split("\n\n");
    const result: string[] = [];
    for (const section of sections) {
      const lower = section.toLowerCase();
      if (
        lower.includes("禁止") ||
        lower.includes("do not") ||
        lower.includes("never") ||
        lower.includes("always") ||
        lower.includes("must") ||
        lower.includes("rule")
      ) {
        result.push(`<critical>${section}</critical>`);
      } else {
        result.push(section);
      }
    }
    return result.join("\n\n");
  }

  private flattenNestedInstructions(prompt: string): string {
    // 减少嵌套深度：将子列表转化为平级 bullet
    return prompt.replace(/^(\s{4,})[-*]/gm, (match) => {
      const depth = match.trimStart().length;
      return depth <= 4 ? "  -" : "  *";
    });
  }

  private reiterateKeyConstraints(prompt: string): string {
    // 在末尾附加精简版关键约束
    const lines = prompt.split("\n");
    const criticals: string[] = [];
    for (const line of lines) {
      if (
        line.includes("MUST") ||
        line.includes("禁止") ||
        line.includes("always") ||
        line.includes("重要")
      ) {
        criticals.push(line.trim());
      }
    }
    if (criticals.length > 0) {
      return (
        prompt +
        "\n\n--- Key constraints (repeated for emphasis) ---\n" +
        criticals.slice(0, 5).join("\n")
      );
    }
    return prompt;
  }
}

// ═══════════════════════════════════════════
// 工厂函数
// ═══════════════════════════════════════════

/**
 * 创建一个基于检测结果的模型适配器。
 */
export function createAdapter(provider: string): ModelAdapter {
  return new ModelAdapter(provider);
}
