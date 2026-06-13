# routing — 路由判断

## 目标
在每个 phase 完成后判断：继续前进 / 回退修补 / 终止。

## 输入
- state.json（phase / cycle / issues / convergence_counter）
- 当前阶段产出物

## 路由规则

### 终止条件（同时满足 → complete）
1. 问题清零：P0/P1/P2 全部为空数组
2. 收敛达标：convergence_counter >= 2
3. 轮次上限：cycle <= 5

### 回退规则
| 严重度 | 动作 | 目标 phase |
|--------|------|-----------|
| P0（方向性错误） | 回 Part 1 | part_1_1 |
| P1（design 级） | 回方案设计 | part_1_3 |
| P1（implementation 级） | 回实施 | part_2_2 |
| P2（质量瑕疵） | 就地修补 | part_2_2 |

### 未收敛处理
- 无新问题但未收敛：回到 part_2_8 重新验证
- 有未解决问题：按问题最高严重度执行对应回退

## 禁止行为
- 不 skip 路由判断——每个 phase 完成后必须到达 routing
- P0 未清零时不得声明 complete

## 完成信号
- 路由决策写入 state.json.phase（下一阶段）
- 如终止：state.json.termination.status = "complete"
