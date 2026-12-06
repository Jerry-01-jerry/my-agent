老板终端真跑 `cd ~/Desktop/my-agent && node project/verify-s3.cjs`

## 起因

负责人遇到两种可行的拆法时，项目起草入口原先只能直接交计划或向用户提问。A1 已交付角色卡，C5 已定义会议室事件，但没有实际召集成员、形成决定和核对结论的流程。

## 改了什么

- `project/run.js` 在普通项目起草时识别负责人结构化提出的实质分歧。任务规模、分歧类型、备选方案和题目齐全才召集；尊重圆桌开关与轮数。宿主选取两家异厂 API 成员，通过单独的只读文本调用讨论，核实真实回显厂商。新增开销先走确认卡，每次调用走同一套预留、限额和结算。已批准的卡可以接着处理提出分歧的那份回复。
- `project/roundtable.js` 先盲写，两人互看其他方案并给出批评，每轮结束后才公开本轮意见。负责人对照需求决定，给出结论、理由和可从原始约束复算的问题。另一厂从空对话独立作答，程序比对选项并检查推导说明。结果不一致就结束会议并返回分歧；通过后，最终草稿带上已核对的决定。
- 线 C 可以直接订阅项目事件 `roundtable:start/phase/speak/end`，同场使用一个 roundtableId，带 spaceId、参与者、阶段、发言人与摘要。结束事件带 verified 或 failed；字段与现有 office3d 的 applyRoundtableEvent 对齐。
- `project/verify-s3.cjs` 在新的临时目录从普通起草入口验证，使用宿主配置的 DeepSeek 负责人及两家就绪异厂 API 成员。终端显示每张预算卡，输入 y 才会批准。成功时记录角色卡、会议事件、真实模型及用量、获准上限、草稿开销、文件清单和落盘测试退出码到 `docs/real-run-s3.log`；失败时保留已发生的调用和脱敏原因。
- `test/a2.js` 用同一真跑脚本替换为桩模型，验证首次需授权、盲写不串内容、互批轮数、复现隔离、不一致停下和简单需求直接起草。
- `tasks/BOARD.md` 更新 A2 与 S3 状态。

## 验证

`node test/a2.js` 3 passed, 0 failed；`node test/a1.js` 3 passed, 0 failed。S3 付费模型真跑留给老板，会议室和气泡的界面订阅归线 C。

串行全量回归：`npm test` 946 passed, 0 failed；`npm run test:integration` 47 passed, 0 failed, 7 skipped。
