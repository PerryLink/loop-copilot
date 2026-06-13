# loop-copilot CLAUDE.md 分层模板

> **此文件是项目指令集的总索引。**
> Agent 首先读取本文件，根据当前 phase 按需加载对应的 Layer 1 阶段指令。

---

## Layer 0: 骨架指令（每次启动时自动注入）

来源: `claude_layers/layer0_skeleton.md`

本层定义：
- 角色与身份——你是 loop-copilot agent
- 全局铁律——Default-FAIL 合约、原子写盘、SAP 输出规范
- SAP 协议——<<<LOOP_STATE>>> block 格式与字段说明
- 令牌安全红线——5 条永不违反的规则
- Phase 流转图——从 part_1_1 到 routing/complete 的完整路径

**Token 消耗:** ~500 tokens

---

## Layer 1: 阶段指令片段（动态加载）

来源: `claude_layers/layer1_phases/<phase>.md`

本层定义每个 phase 的具体任务、产出物、禁止行为和完成信号。

### Part 1: 设计气泡

| Phase | 文件 | 说明 | Token 预算 |
|-------|------|------|-----------|
| part_1_1 | `part_1_1.md` | 头脑风暴——明确需求，发散思维 | ~60 tokens |
| part_1_2 | `part_1_2.md` | 研究方向——细化技术方向，候选方案对比 | ~60 tokens |
| part_1_3 | `part_1_3.md` | 方案收敛——选出最终方案，输出设计文档 | ~70 tokens |

### Part 2: 实施与验证

| Phase | 文件 | 说明 | Token 预算 |
|-------|------|------|-----------|
| part_2_1 | `part_2_1.md` | writing-plans——编写实施方案 | ~60 tokens |
| part_2_2 | `part_2_2.md` | executing-plans——按计划实施 | ~60 tokens |
| part_2_3 | `part_2_3.md` | code-review——代码审查 | ~60 tokens |
| part_2_4 | `part_2_4.md` | brainstorming——E2E 测试方案设计 | ~60 tokens |
| part_2_5 | `part_2_5.md` | writing-plans——测试计划 | ~60 tokens |
| part_2_6 | `part_2_6.md` | executing-plans——测试执行 | ~60 tokens |
| part_2_7 | `part_2_7.md` | brainstorming——验证查漏 | ~60 tokens |
| part_2_8 | `part_2_8.md` | verification-before-completion——硬验证闸门 | ~70 tokens |

### 路由

| Phase | 文件 | 说明 | Token 预算 |
|-------|------|------|-----------|
| routing | `routing.md` | 路由判断指令——P0/P1/P2 回退逻辑 | ~50 tokens |

---

## Layer 2: 安全策略（按 mode 切换）

来源: `claude_layers/layer2_safety/mode_<l1|l2|l3>.md`

本层定义安全模式的规则集。

| 文件 | 模式 | 说明 |
|------|------|------|
| `mode_l1.md` | L1 (safe) | 每次关键操作需暂停确认 |
| `mode_l2.md` | L2 (auto, 默认) | 仅灾难性操作拦截 |
| `mode_l3.md` | L3 (unsafe) | 仅灾难性操作拦截，最大自动化 |

额外:

| 文件 | 说明 |
|------|------|
| `model_adapter.md` | 模型适配指令模板——含 {{MODEL_STYLE}} / {{ROLE_STYLE}} / {{STOP_SIGNAL}} 等占位符 |

---

## 分层注入策略

### 全量注入 vs 分层注入

| 场景 | 全量注入 | 分层注入 | 节省 |
|------|---------|---------|------|
| 每轮 system context | ~2500 tokens | ~450 tokens | ~82% |
| 含 L1 安全模式 | ~2600 tokens | ~550 tokens | ~78% |
| routing phase | ~2500 tokens | ~400 tokens | ~85% |

### 注入时机

```
SessionStart Hook 触发:
  ├─ 注入 Layer 0 (骨架) + Layer 2 (安全) → systemContext
  └─ 注入 state.json 摘要 → initialContext

每次工具调用 (PreToolUse Hook):
  └─ 检测 phase 变化 → 注入对应 Layer 1 阶段指令 (additionalContext)
```

---

## 占位符速查

在 `layer0_skeleton.md` 和各 `layer1_phases/*.md` 中使用的占位符：

| 占位符 | 来源 | 说明 |
|--------|------|------|
| `{{PHASE}}` | state.json | 当前 phase |
| `{{CYCLE}}` | state.json | 当前循环轮次 |
| `{{CONVERGENCE_COUNTER}}` | state.json | 收敛计数器 |
| `{{USER_GOAL}}` | state.json | 用户目标 |
| `{{SAFETY_MODE}}` | state.json | 安全模式 (L1/L2/L3) |
| `{{MODEL_STYLE}}` | model_adapter | 模型风格 (claude/gpt/gemini) |
| `{{ROLE_STYLE}}` | model_adapter | 角色设定风格 |
| `{{STOP_SIGNAL}}` | model_adapter | 停止信号格式 |

---

## Phase 流转图

```
user_goal 输入
    │
    ▼
part_1_1 (头脑风暴) ──→ part_1_2 (研究方向) ──→ part_1_3 (方案收敛)
    │  [Part 1：设计气泡，一次会话内完成]        │
    ▼                                            │
part_2_1 (写计划) → part_2_2 (执行) → part_2_3 (审查)
    │                                            │
    ▼                                            │
part_2_4 (E2E 方案) → part_2_5 (测试计划) → part_2_6 (测试执行)
    │                                            │
    ▼                                            │
part_2_7 (查漏) → part_2_8 (硬验证闸门)
    │                    │
    │                    ▼
    │           routing (路由判断)
    │              ├─ P0 → part_1_1 (cycle += 1)
    │              ├─ P1 → part_1_3 或 part_2_2 (cycle += 1)
    │              ├─ P2 → part_2_2 (cycle += 1)
    │              ├─ 收敛达标 → complete
    │              └─ 未收敛 → part_2_8
    │
    └── 所有路径最终回到 routing → 收敛达标 → complete
```

---

## 文件 vs 目录速查

| 运行时路径 | 说明 |
|-----------|------|
| `.copilot/loop-copilot/state.json` | 文件状态机核心 |
| `.copilot/loop-copilot/gate_state.json` | 闸门状态（Hook 专管） |
| `.copilot/loop-copilot/artifacts/` | 阶段产出物 |
| `.copilot/loop-copilot/claude_layers/` | CLAUDE.md 分层运行时副本 |
| `.copilot/loop-copilot/runs.log` | 追加式审计日志 |
| `.copilot/loop-copilot/.state_lock` | state.json 写入锁 |
| `.copilot/loop-copilot/.gate_lock` | gate_state.json 写入锁 |

---

## 依赖的 SessionHook 文件

| 文件 | Hook 类型 | 说明 |
|------|----------|------|
| `src/hooks/session-start.ts` | SessionStart | CLAUDE.md 分层注入 + state 恢复 |
| `src/hooks/pre-tool-use.ts` | PreToolUse | G1-G6 三元决策矩阵 |
| `src/hooks/post-tool-use.ts` | PostToolUse | 事后审计 + 越权检测 |
| `src/hooks/session-end.ts` | SessionEnd | 六层级联 G6 闸门 |

---

**Template Version:** 0.1.0 | **适用于:** loop-copilot project | **Last Updated:** 2026-06-13
