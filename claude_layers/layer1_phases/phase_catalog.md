# Phase Catalog — Layer 1 阶段目录

> loop-copilot 全流程 11-phase 阶段定义

## Part 1: 设计阶段

| Phase | ID | 描述 | 输入 | 输出 |
|-------|-----|------|------|------|
| 需求澄清 | part_1_1 | 多轮头脑风暴，消除歧义 | 用户目标 | 01-requirements.md |
| 方向研究 | part_1_2 | 技术选型、可行性分析 | 01-requirements.md | 02-direction.md |
| 方案设计 | part_1_3 | 完整可实施方案 | 02-direction.md | 03-solution.md |

## Part 2: 实施阶段

| Phase | ID | 描述 | 输入 | 输出 |
|-------|-----|------|------|------|
| 实施规划 | part_2_1 | 方案 -> Plan + Task | 03-solution.md | 04-plan.md, task-plan.json |
| 代码实施 | part_2_2 | 按 Plan 执行 | task-plan.json | diffs/, modified_files |
| 代码审查 | part_2_3 | 结构化审查 | diffs/ | 05-review.md |
| E2E 策略 | part_2_4 | E2E 测试策略研究 | 05-review.md | 06-e2e-strategy.md |
| 测试规划 | part_2_5 | 策略 -> 可执行 Task | 06-e2e-strategy.md | 07-test-plan.md |
| 测试执行 | part_2_6 | 编写 + 运行测试 | 07-test-plan.md | test-results/ |
| 验证审计 | part_2_7 | 全量 artifact 审计 | test-results/ | 08-audit.md |
| 硬验证 | part_2_8 | 验证命令 + 证据 | 08-audit.md | 09-verification.md |

## 路由决策

路由决策在每个 phase 完成后触发，判断前进/回退/终止。
