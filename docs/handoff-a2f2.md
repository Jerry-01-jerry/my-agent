重跑 S3：`cd ~/Desktop/my-agent && node project/verify-s3.cjs`

## 起因

12 月 5 日 10:20，DeepSeek 负责人输出了 2,076 个 token。宿主随后为圆桌候选 `gemini-3.6-flash` 创建讨论预算卡，查不到价格，返回 `UNBOUNDED_COST_CHANNEL`。日志里的圆桌事件为空。选人时只检查了成员是否就绪、厂商是否重复，直到建卡才检查能否封顶。当前 `providers/gemini.js` 的默认型号是 3.8 Flash，圆桌席位也可以使用宿主配置的型号，因此需要覆盖日志中的 3.6 Flash。

## 改了什么

- `project/run.js` 在构造项目负责人名单和选择圆桌成员时，调用预算账本的 `estimateCallCostBound`。某一席位无法封顶时，继续寻找异厂成员；人数不足时返回还剩几家。宿主配置为 3.6 Flash 时，提示词、写手校验和功能成员名单都能识别这个型号。
- 对负责人仍然写进任务单的无价成员，宿主按同角色、任务能力、就绪状态和现有授权选择替补，并记录原因和替补型号。付费写手仍需走派发确认，复核员须满足异厂和授权条件。初稿中实际替换后的分工送交计划审查；后续改计划也执行同一检查。
- `project/leader-budget.js` 给日志型号和当前默认型号按标准 API 的文字费率登记，以美元分预留和结算。候选参考表从同一次预算估算取得是否付费和计价单位，使授权与发送前的校验一致。现有按宿主价格表明确配置的免费席位和渠道硬上限仍有效。
- `project/verify-s3.cjs` 将宿主通知写入验证日志的 `notices`，可和会议参与者、模型调用及预算卡对照。
- `test/a2.js` 在 S3 正常入口覆盖四种情况：无价 Gemini 混入后圆桌正常召开并改派写手、只剩一家时说明人数、无价复核员改派到就绪异厂、3.6 和 3.8 分别经美元预算授权参加圆桌并进入写手计划。检查无价模型的调用数为零，以及替补原因有记录。
- `test/r10-budget.js`、`test/r10-select.js`、`test/r10-intent.js` 给依赖 Gemini 免费档的旧测试显式注入免费价格。原有的拒绝未授权付费调用、改派、审查及总结断言照常运行。`tasks/BOARD.md` 记录本行交付。

## 定价依据

2026-12-05 核对 Google Gemini Developer API 的 Standard 档。两款模型均有免费档。宿主无法从一个 API 型号判断账号档位，默认按付费档预留。费用按每百万 token 计，输出包含思考 token。[Gemini 3.6 Flash](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.6-flash) · [Gemini 3.8 Flash](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.8-flash)

| 适用日期 | 输入（美元 / 百万 token） | 输出（美元 / 百万 token） |
| --- | ---: | ---: |
| 至 2026-12-31 | 0.75 | 3.75 |
| 自 2027-01-01 | 1.50 | 7.50 |

## 验证

- `node test/a2.js`：12 passed, 0 failed。无价 Gemini 的用例中，讨论成员为豆包和智谱。两款有价 Gemini 的用例均通过 S3 的独立核对和落盘测试。
- 本次使用桩模型，保留原真跑日志。首行命令使用产品现有配置，确认预算后会更新 `docs/real-run-s3.log`。
