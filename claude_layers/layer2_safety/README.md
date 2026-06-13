# Layer 2 — 安全模式定义

> loop-copilot 三级安全模式系统

## 可用模式

| 模式 | 级别 | Gate 数量 | 自动确认 | 适用场景 |
|------|------|----------|----------|----------|
| L1 Safe | 最高 | 6/6 | 手动 | 生产环境、新用户 |
| L2 Standard | 标准 | 6/6 | G2/G3 自动 | 日常开发 |
| L3 Unrestricted | 最低 | 3/6 | 全部自动 | 沙箱、CI/CD |

## 详细参考

- [mode_l1.md](./mode_l1.md) — 安全模式
- [mode_l2.md](./mode_l2.md) — 标准模式
- [mode_l3.md](./mode_l3.md) — 无限制模式
