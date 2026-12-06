S2 重跑命令 `cd ~/Desktop/my-agent && node project/verify-s2.cjs`

## 起因

设置页已经提供三种协作模式和三个质量档位，但既有负责人起草流程没有按档位找另一家审计划。设置页的省钱值是 budget，并发调度器使用 economy。A4 已提供履历库和选人参考接口，还需要用运行结果填入数据。

S2 真跑日志显示，Kimi 已回草稿，随后流程停在「请确认额外调用：doubao/doubao-seed-2-1-pro-260915」。均衡档触发了计划审查，而演示的预算卡只在最好档授权豆包审计划。

## 改了什么

- `project/collaboration-policy.js` 把最好、均衡、省钱映射到 5、3、1 个并行写手。最好档每份负责人计划都需另一家审过；均衡档在超过 5 个任务、拟删除或产生支出时审；省钱档直接进入既有派发确认。根据结构化风险、任务字段和自然语言识别删除与支出。
- `project/run.js` 从桌面设置页的同一份设置读取档位和新群默认模式，群内主动选择通过事件持久化。同群重启或改绑目录时保留选择。群聊协作提示注明共享交付和任务交接；各自独立仍走按人数显示约 N 倍费用及选择唯一候选的确认卡。需澄清时沿用每个需求一轮、1–3 道选择题、每题一个推荐项的流程。线 C 可用项目管理器的 `getCollaborationSettings()` 获取本群模式、档位与枚举，`setMemberMode` 沿用原版本校验。
- `project/run.js` 在出草稿、修订轮计划时，向另一厂商提供原始目标、验收标准、任务、测试命令和触发原因。调用经过预算账本，回显厂商必须符合成员身份，未通过返回具体理由，成功回执进入计划详情。免费计划审查复用账本可用次数，需付费时走确认卡。档位沿用原有成品异厂复核、实际测试和合并许可。
- `project/feature-members.js` 给写手和成品审查的调用标出所属任务或功能。`project/feature-run.js` 在成功或提前结束时回传已尝试的任务。`project/feature-history.js` 按实际任务、角色、回显模型、尝试轮数和本块用量记 A4 履历。其他任务的费用不会重复计入。未完成合并且缺乏失败证据的交付记为中止。旧执行链的 `recordMemberTrackRecord` 同步交给 A4 库。
- `project/run.js` 将就绪候选的自家履历、本地排名两列加入负责人内部提示词，能识别块类型时取相应记录，沿用 A4 的五次优先规则。
- `project/verify-s4.cjs` 与 `project/verify-s2.cjs` 共用临时项目的正常入口。S4 预置最好档，Kimi 起草，豆包先审计划再做两个文件，Kimi 审成品；由终端用户确认预算和合并。检查实际并发配置、审计划回执、成品测试与合并、两个写手任务及审查员的落盘履历。日志在 `docs/real-run-s4.log`。原 S2 命令继续使用均衡档。
- `project/verify-s2.cjs` 在首张确认卡上说明豆包按需审计划。批准后，审计划与写文件分别按用途记账，共用 S2 原有的 3 元、16 次调用上限。触发时日志记录豆包的模型回显、用量和回执；派发和功能合并仍分别确认。`test/a3.js` 的「S2 均衡档触发豆包审计划后继续派发、审成品并合并一次」用带支出风险的桩草稿复现了原报错。
- `test/a3.js`、`test/ap.js` 覆盖模式记忆、阈值、删除/支出风险、驳回理由、三档行为、履历写入与选人参考送达。首次全量暴露免费计划审查多弹授权、绑定目录过早占用事件库，已改为复用免费余量并延迟打开存储。原回归「项目宿主补记气泡与跨目录授权均阻断混写」和两条敏感操作确认卡用例通过。
- `tasks/BOARD.md` 更新 A3 与 S4 状态。

## 验证

| 专项 | 结果 |
|---|---|
| `node test/a3.js` | 6 passed, 0 failed |
| `node test/ap.js` | 9 passed, 0 failed |
| `node test/a4-member-history.js` | 11 passed, 0 failed |
| `node test/r10-select.js` | 24 passed, 0 failed |
| `node test/r10-alternatives.js` | 12 passed, 0 failed |

S2 回归使用均衡档走正式入口，桩验证得到 `status=completed`、`peakWriters=2`、`reviews=1`、`merges=1`。合并前的测试退出码为 0，交付了 `zh.txt` 与 `en.txt`。老板重跑首行命令后，真实结果写入 `docs/real-run-s2.log`。

S4 真跑命令为 `cd ~/Desktop/my-agent && node project/verify-s4.cjs`。该入口已用桩模型验证一次异厂计划审查、一次功能审查和一次合并，测试退出码为 0。

最终代码串行全量回归：`npm test` 946 passed, 0 failed；`npm run test:integration` 47 passed, 0 failed, 7 skipped。两条命令退出码均为 0。
