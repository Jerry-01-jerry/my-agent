老板终端重跑 `cd ~/Desktop/my-agent && node project/verify-s2.cjs`

## 起因

12 月 4 日真跑时两条写手线均有产出，Kimi 功能审查只收到 283 个输入 token，回执未能通过校验。调用链确认 `redactHostKeys` 先调用了最多保留 200 个字符的错误摘要函数，导致证据 JSON 在送审前被截断。

## 改了什么

- `project/run.js` 对功能审查改用完整文本脱敏，保留换行和差异正文。
- `project/feature-members.js` 将每单验收 ID、标准原文、文件路径及冻结差异、测试命令、各步输出和退出码一并送审。回执校验逐字段报错，首答无效时只追加一次纠错调用，两次都走原有预算和厂商核验。每次脱敏原文、模型及错误写入 `featureEvidence.reviewReceipts`，沿用真跑日志出口。
- `test/ap.js` 增加「首份回执不合格，完整证据重答一次、脱敏留痕并合并」和「重答仍缺验收 ID 则终止，不审第三次也不合并」。桩走临时项目的正式起草、派发、冻结、测试和合并入口。
- `tasks/BOARD.md` 更新 S2F 交付状态。

## 验证

`node test/ap.js` 为 9 passed, 0 failed。纠错成功例 status=completed、reviews=1、merges=1，失败例保留两份回执，merges=0。老板真跑后查看 `docs/real-run-s2.log`，其中记录真实回显和调用量；旧真跑日志保留。

串行全量回归：`npm test` 946 passed, 0 failed；`npm run test:integration` 47 passed, 0 failed, 7 skipped。
