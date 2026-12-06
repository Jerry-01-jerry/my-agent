# K-AL 项目负责人

## 起因

项目草稿和讨论入口原先只接受 OpenAI、DeepSeek。即使另一个成员已经就绪，调用、预算预留、实际结算和轮次切换也按 DeepSeek 的型号或厂商处理。B6 已交付可以按角色调用的外部成员名单。

## 改了什么

- `project/run.js` 从主持成员的登记信息选择传输，首轮、续轮、改稿和讨论使用同一份说明书、项目只读摘要与宿主网页正文。付费起草卡、预留和结算使用本次选中的厂商、型号和档位。保留原自动回退和显式选择失败的处理；千问默认型号使用其已登记费率。正式接点为 `lookupProjectLeader` 和 `invokeProjectLeader`。
- `project/member-roster.js` 在正式项目经理中读取 B6 的 `listUnifiedExternalMembers()`；外部成员仅在名单允许该角色时走其 `runRole`，宿主也可传入与设置页共享的 manager。外部工位没有申明型号或可控预算时，原预算校验仍可拒绝；不从进程名猜模型回显。
- `evals/prompt-exam/bin/api-seats.cjs`、`api-candidates.json`、`promptfoo-api.yaml` 新增 Kimi、豆包、Gemini、智谱和千问的固定 API 考生。`candidate.cjs`、`run.cjs`、`baseline.cjs` 复用 K3F 的直接 HTTP、响应侧录和 K2 评分，按注册端点和回显型号判断；Kimi 考卷串行并设置 25 秒间隔。已有 Codex/DSH 注册文件及其成绩哈希保留。
- `project/verify-leader.cjs` 为宿主复现入口。`test/k-al.js` 从同一入口验证 Kimi、豆包付费确认和含原站资料的草稿，另验 B6 开关及角色、固定考场端点和模型回显不符剔除。
- `tasks/BOARD.md` 记录本行状态。功能统一审查为 S2，最后一行为 AP。

## 老板终端真跑

```zsh
cd ~/Desktop/my-agent && node project/verify-leader.cjs kimi
```

命令按产品正常方式取得已配置的 Kimi key，批准本次受预算限制的只读起草卡，对 AI 码池原句先问方向、再按推荐出草稿。它只对临时文件夹运行，将回答、来源、模型请求值与真实回显、调用用量、花费和产物路径写入 `docs/real-run-k-al.log`。改末尾为 `doubao` 即换用豆包；每次重跑会更新同一日志。缺回显记 null。没有调用写手和页面测试，执行轮数为 0，测试退出码为 null。按老板要求，真 key 命令留给宿主执行；开发验收使用桩。

## 验证

- `node test/k-al.js` 为 5 passed, 0 failed，Kimi 与豆包均在付费确认后才真正调用桩，各 1 次。B6 使用真实管理器、临时设置与角色调用桩。
- `node test/k4.js` 为 1 passed, 0 failed。考场 K1 为 9/0、K2 为 151/0、K3 为 15/0。
- B6 接通后最终串行全量：`npm test` 为 **933 passed, 0 failed**；`npm run test:integration` 为 **47 passed, 0 failed, 7 skipped**。早先 K4 记录的三个 R4-A 失败以及一次 R9-L8RF 缺事件在此轮均通过。

### 12 月 4 日宿主真跑

宿主首次运行返回 REVIEWER_NOT_ADMITTED。根因是起草入口把负责人建议的复核人选当作生成草稿的前置条件。现在候选不合格时保存原因并撤下该候选，继续出草稿。复核阶段仍走异厂、就绪和授权检查。专项在 Kimi 与豆包两例里指定未就绪的智谱，验证两份 PROJECT.md 和拒选原因；R10-EF 回归保留次轮拒绝未就绪复核员及零调用断言。

按老板一次授权执行正式命令成功。日志 docs/real-run-k-al.log 记录两次 kimi-k3.1-pro 回显（澄清和起草），账本 10 分，草稿含 Gemini 文案和 OpenAI 页面任务。临时项目 PROJECT.md 已核验存在，执行轮数 0。
