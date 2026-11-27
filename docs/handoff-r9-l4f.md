# R9-L4F 交付

## 起因

R9-L7 接线核对发现，L4 在锁内检查截止时间后会异步重建候选。如果重建期间到期，原实现仍调用 `startAttempt` 并落盘 `run.resumed`。用假时钟和生产 v1 事件库复现了截止后启动一次假尝试。

## 改了什么

- `project/member-questions.js` 核对答复在原问答期限内登记，已接受答复的恢复继续受任务硬截止约束。重建返回后、开始新尝试前复核截止。到期以 `timeout` 关闭问题并按原路径释放资源。向 `startAttempt` 传递 Unix 毫秒截止时间，宿主在提交点拒绝过期启动时也记录超时。
- `test/r9-member-questions.js` 用假时钟分别在重建和提交阶段推进到硬截止，断言启动和结算均为零、没有 `run.resumed`、问题关闭原因为 `timeout`。正常恢复断言截止时间已传给宿主。
- `tasks/BOARD.md` 仅更新 R9-L4F 状态格。

## 验证

- 专项红灯 13 通过、3 失败，修复后 16 通过、0 失败。
- `npm test` 419 通过、0 失败。`env -u ELECTRON_RUN_AS_NODE npm run test:integration` 42 通过、0 失败、7 跳过，真机测试开关均关闭。
- 真实模型调用 0 次。事件契约沿用冻结的 v1。
