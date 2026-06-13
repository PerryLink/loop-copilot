# loop-copilot — Autonomous Multi-Turn Coding Loop for GitHub Copilot SDK

*A [**Loop Engineering**](https://github.com/PerryLink/loop-everything) autonomous coding loop engine — turn goals into production code.*

> 封装 GitHub Copilot SDK，通过 Think-Act-Observe 循环与 4 个 SessionHook 实现全自动多轮编码闭环。

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)]()
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)]()
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![CI](https://github.com/PerryLink/loop-copilot/actions/workflows/ci.yml/badge.svg)](https://github.com/PerryLink/loop-copilot/actions)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

**English** | [中文](#中文)

**This project is an alternative to default Copilot chat, optimized for autonomous multi-turn coding loops with hook-based safety enforcement via the Copilot SDK SessionHooks extension system.**

## Features

- 4 SessionHook implementations — PreToolUse (ternary allow/deny/ask matrix with modifiedArgs and additionalContext), PostToolUse (audit logging + output validation + side-effect tracking), SessionStart (context injection + state recovery + CLAUDE.md skeleton), SessionEnd (final verification gate + state persistence)
- Think-Act-Observe autonomous loop — 3-phase cycle: Think (analyze goal + context) -> Act (invoke Copilot SDK with tool execution) -> Observe (validate results, run watchdog, update state), repeating until goal completion or turn limit
- Watchdog with 6 safety checks — file system safety, network boundary enforcement, token leak detection, path traversal protection, scope violation detection, catastrophic operation blocking
- Session-Hooks-Registry — full CRUD API for dynamic hook lifecycle management: register new hooks with priority + condition matchers, query by event type, update configuration at runtime, unregister without restart
- Hook-based safety enforcement — ternary decision matrix (allow/deny/ask), Default-FAIL contract (any unclassified operation is denied by default)
- @github/copilot-sdk integration — wraps the official Copilot SDK to drive multi-turn autonomous coding sessions

## Architecture

loop-copilot is organized into four logical layers:

1. **Layer 1: CLI Entry (`src/index.ts`)** — parses `npx loop-copilot --goal "..."` commands, initializes the loop driver.
2. **Layer 2: Think-Act-Observe Loop (`src/loop/`)** — 3-phase autonomous cycle driving Copilot through multi-turn sessions.
3. **Layer 3: SessionHooks Interception (`src/hooks/`)** — 4 hook handlers enforcing safety at every Copilot session lifecycle stage.
4. **Layer 4: Watchdog + Registry (`src/watchdog/`, `src/registry/`)** — 6 real-time safety checks + full CRUD hook registry.

### SessionHooks (`src/hooks/`)

| Hook | File | Purpose |
|------|------|---------|
| SessionStart | `hooks/session-start.ts` | Context injection, CLAUDE.md skeleton, state recovery from previous sessions |
| PreToolUse | `hooks/pre-tool-use.ts` | Ternary decision matrix (allow/deny/ask), tool interception with modifiedArgs, additionalContext |
| PostToolUse | `hooks/post-tool-use.ts` | Audit logging, output validation, side-effect tracking, scope violation detection |
| SessionEnd | `hooks/session-end.ts` | Final verification gate, Default-FAIL contract enforcement, session summary, state persistence |

### Think-Act-Observe Loop (`src/loop/`)

```
┌─────────────────────────────────────────┐
│               Think                      │
│     Analyze goal, context, state          │
│            (plan next action)             │
└──────────────┬──────────────────────────┘
               │ next action
               ▼
┌─────────────────────────────────────────┐
│               Act                        │
│   Invoke Copilot SDK, execute tool call  │
│          (PreToolUse hook check)          │
└──────────────┬──────────────────────────┘
               │ tool output
               ▼
┌─────────────────────────────────────────┐
│              Observe                     │
│  Validate results, run watchdog (6       │
│  checks), update state, decide continue  │
└──────────────┬──────────────────────────┘
               │
      ┌────────┴────────┐
      │ goal complete?   │
      │ or turn limit?   │
      └────────┬────────┘
         yes   │   no ──► back to Think
               ▼
            STOP
```

### Watchdog — 6 Safety Checks (`src/watchdog/`)

| # | Check | Purpose |
|---|-------|---------|
| 1 | File System Safety | Prevent unauthorized file reads/writes outside declared project scope |
| 2 | Network Boundary | Block outbound connections to non-whitelisted domains |
| 3 | Token Leak Detection | Scan tool outputs for credential, API key, or secret leaks |
| 4 | Path Protection | Prevent directory traversal outside allowed boundaries |
| 5 | Scope Violation | Detect tool calls operating outside declared task scope |
| 6 | Catastrophic Ops | Block destructive commands (rm -rf, force push, etc.) |

### Session-Hooks-Registry (`src/registry/`)

| Operation | Description |
|-----------|-------------|
| **Create** | Register new hooks with priority level and condition matchers |
| **Read** | Query hooks by name, priority, or event type (SessionStart/PreToolUse/PostToolUse/SessionEnd) |
| **Update** | Modify hook configuration, decision matrix rules, or guard parameters at runtime |
| **Delete** | Unregister hooks dynamically without restarting the loop |

## Quick Start

```bash
# Clone and install
git clone https://github.com/PerryLink/loop-copilot.git
cd loop-copilot
npm install

# Run with a goal
npx loop-copilot --goal "Build a REST API rate limiter middleware in TypeScript"
```

Requirements: Node.js >= 22, npm >= 9, GitHub Copilot extension installed, Copilot API access.

## FAQ

### Q: How does this compare to just chatting with GitHub Copilot?
A: Copilot Chat is turn-by-turn — you prompt, it responds, you decide the next step. loop-copilot wraps the Copilot SDK to drive autonomous multi-turn loops: Think (analyze context, plan next action) -> Act (invoke Copilot SDK with tool execution, intercepted by PreToolUse hook) -> Observe (validate outputs via PostToolUse hook, run 6 watchdog checks, update state), repeating until the goal is achieved or turn limit reached. It adds 4 SessionHooks for safety enforcement at every lifecycle stage that Copilot Chat does not provide.

### Q: What are the 4 SessionHooks and why are they needed?
A: The Copilot SDK exposes four hook points — SessionStart, PreToolUse, PostToolUse, SessionEnd. loop-copilot registers handlers at each to: inject project context and recover state on session start (SessionStart), intercept and decide on every tool call with ternary allow/deny/ask + modifiedArgs before execution (PreToolUse), audit and validate results after execution (PostToolUse), and enforce the Default-FAIL verification gate on session end (SessionEnd). Without these hooks, the loop has no mechanism for safety enforcement or state tracking across Copilot sessions.

### Q: What does the watchdog check?
A: The watchdog performs 6 real-time safety checks on every tool output before the loop continues: (1) file system safety — prevent unauthorized reads/writes outside project scope, (2) network boundary — block connections to non-whitelisted domains, (3) token leak detection — scan outputs for credential or API key leaks, (4) path protection — prevent directory traversal attacks, (5) scope violation — detect tool calls operating outside declared task scope, (6) catastrophic ops — block destructive commands like rm -rf or force push.

### Q: How does the session-hooks-registry work?
A: The registry provides a full CRUD API for dynamic hook lifecycle management. Register custom hooks with priority levels and condition matchers via Create. Query active hooks by event type (PreToolUse, PostToolUse, etc.) via Read. Modify hook decision matrix rules or guard parameters at runtime via Update. Unregister hooks dynamically without restarting the loop via Delete. All operations are available through the registry's TypeScript API.

## Related Projects

- [loop-everything](https://github.com/PerryLink/loop-everything) — umbrella meta-project: 11 loop engines, unified entry point
- [loop-claudecode](https://github.com/PerryLink/loop-claudecode) — goal-driven fully autonomous development closed-loop meta-skill for Claude Code
- [loop-superpowers](https://github.com/PerryLink/loop-superpowers) — pure Skill mini-loops for Claude Code
- [loop-opencode](https://github.com/PerryLink/loop-opencode) — closed-loop driver for OpenCode CLI
- [loop-codex](https://github.com/PerryLink/loop-codex) — dual-channel (JSON-RPC + CDP) driver for Codex Desktop
- [loop-cursor](https://github.com/PerryLink/loop-cursor) — closed-loop driver for Cursor IDE SDK
- [loop-deepseek](https://github.com/PerryLink/loop-deepseek) — self-built ReAct agent loop for DeepSeek API
- [loop-hermes](https://github.com/PerryLink/loop-hermes) — production-grade autonomous coding loop wrapping Hermes SDK
- [loop-aider](https://github.com/PerryLink/loop-aider) — autonomous coding loop driver wrapping Aider CLI
- [loop-ollama](https://github.com/PerryLink/loop-ollama) — self-built ReAct agent loop for local Ollama models
- [loop-antigravity](https://github.com/PerryLink/loop-antigravity) — closed-loop driver for Google Antigravity / Gemini
- [loop-openclaw](https://github.com/PerryLink/loop-openclaw) — multi-agent loop config generator for OpenClaw Gateway

## License

Apache License 2.0 — see [LICENSE](./LICENSE) for full text.

Copyright 2026 Perry Link

---

## 中文

# loop-copilot —— 面向 GitHub Copilot SDK 的全自动多轮编码闭环系统

> 封装 GitHub Copilot SDK，通过 Think-Act-Observe 循环与 4 个 SessionHook 实现全自动多轮编码闭环。

**本项目是默认 Copilot Chat 的替代方案，专为基于 Copilot SDK SessionHooks 扩展系统的自主多轮编码闭环而优化，内置钩子级安全强制执行机制。**

## 特性

- **4 个 SessionHook 实现** —— PreToolUse（三元 allow/deny/ask 决策矩阵，支持 modifiedArgs 和 additionalContext）、PostToolUse（审计日志 + 输出验证 + 副作用追踪）、SessionStart（上下文注入 + 状态恢复 + CLAUDE.md 骨架）、SessionEnd（最终验证闸门 + 状态持久化）
- **Think-Act-Observe 自主循环** —— 三阶段循环：Think（分析目标 + 上下文）-> Act（调用 Copilot SDK 执行工具）-> Observe（验证结果、运行看门狗、更新状态），重复直到目标完成或达到轮次上限
- **Watchdog 看门狗（6 项安全检查）** —— 文件系统安全、网络边界强制执行、令牌泄露检测、路径穿越防护、越权检测、灾难性操作拦截
- **Session-Hooks-Registry（完整 CRUD）** —— 动态钩子生命周期管理 API：注册新钩子（含优先级与条件匹配器）、按事件类型查询、运行时修改配置、无需重启即可注销
- **钩子级安全强制执行** —— 三元决策矩阵（allow/deny/ask），Default-FAIL 合约（任何未分类操作默认拒绝）
- **@github/copilot-sdk 集成** —— 封装官方 Copilot SDK，驱动多轮自主编码会话

## 架构

loop-copilot 分为四个逻辑层：

1. **第 1 层：CLI 入口（`src/index.ts`）** —— 解析 `npx loop-copilot --goal "..."` 命令，初始化循环驱动器。
2. **第 2 层：Think-Act-Observe 循环（`src/loop/`）** —— 三阶段自主循环，驱动 Copilot 完成多轮会话。
3. **第 3 层：SessionHooks 拦截（`src/hooks/`）** —— 4 个钩子处理器，在 Copilot 会话生命周期的每个阶段强制执行安全策略。
4. **第 4 层：Watchdog + Registry（`src/watchdog/`、`src/registry/`）** —— 6 项实时安全检查 + 完整 CRUD 钩子注册中心。

### SessionHooks（`src/hooks/`）

| 钩子 | 文件 | 用途 |
|------|------|------|
| SessionStart | `hooks/session-start.ts` | 上下文注入、CLAUDE.md 骨架、从上次会话恢复状态 |
| PreToolUse | `hooks/pre-tool-use.ts` | 三元决策矩阵（allow/deny/ask），工具拦截含 modifiedArgs、additionalContext |
| PostToolUse | `hooks/post-tool-use.ts` | 审计日志、输出验证、副作用追踪、越权检测 |
| SessionEnd | `hooks/session-end.ts` | 最终验证闸门、Default-FAIL 合约强制执行、会话摘要、状态持久化 |

### Think-Act-Observe 循环（`src/loop/`）

```
┌─────────────────────────────────────────┐
│               Think 思考                  │
│    分析目标、上下文、状态                  │
│          （规划下一步动作）                 │
└──────────────┬──────────────────────────┘
               │ 下一步动作
               ▼
┌─────────────────────────────────────────┐
│               Act 执行                    │
│  调用 Copilot SDK，执行工具调用            │
│       （PreToolUse 钩子检查）              │
└──────────────┬──────────────────────────┘
               │ 工具输出
               ▼
┌─────────────────────────────────────────┐
│              Observe 观察                 │
│  验证结果，运行看门狗（6 项检查），         │
│        更新状态，决定是否继续               │
└──────────────┬──────────────────────────┘
               │
      ┌────────┴────────┐
      │ 目标完成？        │
      │ 或达到轮次上限？   │
      └────────┬────────┘
         是    │   否 ──► 回到 Think
               ▼
            停止
```

### Watchdog 看门狗 — 6 项安全检查（`src/watchdog/`）

| # | 检查项 | 用途 |
|---|--------|------|
| 1 | 文件系统安全 | 防止在声明的项目范围外进行未授权的文件读写 |
| 2 | 网络边界 | 拦截向非白名单域名的出站连接 |
| 3 | 令牌泄露检测 | 扫描工具输出中的凭证、API 密钥或机密泄露 |
| 4 | 路径防护 | 防止超出允许边界的目录穿越 |
| 5 | 越权检测 | 检测在声明的任务范围外操作的工具调用 |
| 6 | 灾难性操作 | 拦截破坏性命令（rm -rf、force push 等） |

### Session-Hooks-Registry（`src/registry/`）

| 操作 | 说明 |
|------|------|
| **Create 创建** | 注册新钩子，含优先级和条件匹配器 |
| **Read 读取** | 按名称、优先级或事件类型（SessionStart/PreToolUse/PostToolUse/SessionEnd）查询钩子 |
| **Update 更新** | 运行时修改钩子配置、决策矩阵规则或守卫参数 |
| **Delete 删除** | 动态注销钩子，无需重启循环 |

## 快速开始

```bash
# 克隆并安装
git clone https://github.com/PerryLink/loop-copilot.git
cd loop-copilot
npm install

# 以目标驱动运行
npx loop-copilot --goal "用 TypeScript 构建一个 REST API 限流中间件"
```

依赖要求：Node.js >= 22，npm >= 9，已安装 GitHub Copilot 扩展，Copilot API 访问权限。

## 常见问题

### Q：这和直接跟 GitHub Copilot 聊天有什么区别？
A：Copilot Chat 是逐轮交互 —— 你提问，它回答，你决定下一步。loop-copilot 封装 Copilot SDK 来驱动自主多轮循环：Think（分析上下文、规划下一步）-> Act（调用 Copilot SDK 执行工具，经 PreToolUse 钩子拦截）-> Observe（通过 PostToolUse 钩子验证输出，运行 6 项看门狗检查，更新状态），重复直到目标完成或达到轮次上限。它在 Copilot Chat 无法覆盖的每个生命周期阶段通过 4 个 SessionHook 强制执行安全策略。

### Q：4 个 SessionHook 是什么？为什么需要它们？
A：Copilot SDK 暴露了四个钩子点 —— SessionStart、PreToolUse、PostToolUse、SessionEnd。loop-copilot 在每个点上注册处理程序，用于：会话启动时注入项目上下文并恢复状态（SessionStart）、在每次工具调用执行前以三元 allow/deny/ask + modifiedArgs 进行拦截决策（PreToolUse）、执行后审计和验证结果（PostToolUse）、会话结束时强制执行 Default-FAIL 验证闸门（SessionEnd）。没有这些钩子，循环就无法在 Copilot 会话之间强制执行安全策略或追踪状态。

### Q：Watchdog 看门狗检查什么？
A：看门狗在每次工具输出后、循环继续前执行 6 项实时安全检查：（1）文件系统安全 —— 防止在项目范围外进行未授权的读写操作，（2）网络边界 —— 拦截向非白名单域名的连接，（3）令牌泄露检测 —— 扫描输出中的凭证或 API 密钥泄露，（4）路径防护 —— 防止目录穿越攻击，（5）越权检测 —— 检测在任务范围外的工具调用，（6）灾难性操作 —— 拦截 rm -rf 或 force push 等破坏性命令。

### Q：Session-Hooks-Registry 如何工作？
A：注册中心提供完整的 CRUD API 用于动态钩子生命周期管理。通过 Create 注册带优先级和条件匹配器的自定义钩子。通过 Read 按事件类型（PreToolUse、PostToolUse 等）查询活跃钩子。通过 Update 在运行时修改钩子的决策矩阵规则或守卫参数。通过 Delete 动态注销钩子而无需重启循环。所有操作均通过注册中心的 TypeScript API 提供。

## 相关项目

- [loop-everything](https://github.com/PerryLink/loop-everything) —— 伞形元项目：涵盖全部 11 个循环引擎，统一入口与交叉链接
- [loop-claudecode](https://github.com/PerryLink/loop-claudecode) —— 面向 Claude Code 的目标驱动全自动开发闭环元技能
- [loop-superpowers](https://github.com/PerryLink/loop-superpowers) —— 面向 Claude Code 的纯 Skill 迷你循环
- [loop-opencode](https://github.com/PerryLink/loop-opencode) —— OpenCode CLI 闭环驱动
- [loop-codex](https://github.com/PerryLink/loop-codex) —— Codex Desktop 双通道（JSON-RPC + CDP）驱动
- [loop-cursor](https://github.com/PerryLink/loop-cursor) —— Cursor IDE SDK 闭环驱动
- [loop-deepseek](https://github.com/PerryLink/loop-deepseek) —— 面向 DeepSeek API 的自建 ReAct 代理循环
- [loop-hermes](https://github.com/PerryLink/loop-hermes) —— 面向 Hermes SDK 的生产级自主编码闭环驱动
- [loop-aider](https://github.com/PerryLink/loop-aider) —— 封装 Aider CLI 的自主编码循环驱动
- [loop-ollama](https://github.com/PerryLink/loop-ollama) —— 面向本地 Ollama 模型的自建 ReAct 代理循环
- [loop-antigravity](https://github.com/PerryLink/loop-antigravity) —— Google Antigravity / Gemini 闭环驱动
- [loop-openclaw](https://github.com/PerryLink/loop-openclaw) —— OpenClaw Gateway 多代理循环配置生成器

## 许可证

Apache License 2.0 —— 详见 [LICENSE](./LICENSE) 文件。

Copyright 2026 Perry Link

---

## 完成度声明 / Completeness Declaration

当前完成度：**88%**

已完成模块：4 个 SessionHook 完整实现（SessionStart 上下文注入 + 状态恢复、PreToolUse 三元决策矩阵 allow/deny/ask + modifiedArgs + additionalContext、PostToolUse 审计日志 + 输出验证 + 副作用追踪、SessionEnd 最终验证闸门 + Default-FAIL 合约）、Think-Act-Observe 三阶段自主循环、Watchdog 6 项安全检查（文件系统安全、网络边界、令牌泄露、路径防护、越权检测、灾难性操作）、Session-Hooks-Registry 完整 CRUD API、@github/copilot-sdk 集成、TypeScript + Node.js >= 22 技术栈、CI 流水线（typecheck、test、build）、中英双语文档

待完善：单元测试/集成测试子目录待填充实际测试用例；跨平台 CI 测试矩阵待拓展；ESLint 静态分析配置待添加；Copilot SDK token 用量追踪待实现

Completion: **88%**

Completed: 4 SessionHooks fully implemented (SessionStart context injection + state recovery, PreToolUse ternary decision matrix allow/deny/ask + modifiedArgs + additionalContext, PostToolUse audit logging + output validation + side-effect tracking, SessionEnd final verification gate + Default-FAIL contract), Think-Act-Observe 3-phase autonomous loop, Watchdog 6 safety checks (file system safety, network boundary, token leak detection, path protection, scope violation, catastrophic ops), Session-Hooks-Registry full CRUD API, @github/copilot-sdk integration, TypeScript + Node.js >= 22 tech stack, CI pipeline (typecheck, test, build), bilingual docs (English + Chinese)

Pending: Unit/integration test subdirectories to be populated with actual test cases; cross-platform CI test matrix to be expanded; ESLint static analysis config to be added; Copilot SDK token usage tracking to be implemented
