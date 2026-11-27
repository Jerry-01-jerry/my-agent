# R9-P1F 交付

## 起因

R9-P1R 对二期 L1 的事件契约给出「改后冻结」。旧校验只约束项目和草稿事件，运行、轮次、任务及尝试事件缺少定位字段也能追加。复核同时指出无调用 ID 的结算可被标成实报或估算、ID 可带控制字符、文本字段不限长、结算单位未封闭。R9-W4 的接线测试也需要纳入单测入口。

## 改了什么

- `project/member-events.js` 为 41 个动作声明作用域形态。新请求、宿主内部追加和磁盘回放共用 `validateRequest`。回归覆盖「run.started 要求 scope.runId」「round.started 要求 scope.round」「task.assigned 要求 scope.taskId」「review.assigned 要求 scope.attempt」和「外部写手阻塞需要完整的尝试定位」。
- `project/member-events.js` 在宿主字段校验中闭合用量单位，并把无调用 ID 与未知金额归入 `unknown` 约束。回归为「无调用 ID 的结算只接受 unknown」和「用量结算只接受冻结的五种单位」。
- `project/member-events.js` 在通用 ID 校验中拒绝控制字符与 Unicode 行分隔符，在发送方及宿主的文本字段校验中按 UTF-8 字节限长。对应回归为「ID 拒绝控制字符和 Unicode 行分隔符」「发送方文本每字段上限为 64 KiB」和「宿主文本每字段上限为 64 KiB」。
- `test/r9-member-events.js` 新增上述 10 条回归，并给原测试器的 `test.finished` 夹具补齐尝试定位。
- `test/unit.js` 增加一行，调用 R9-W4 的 `runRound9WiringTests`。

## 验证结果

先运行新增回归验证旧实现，17 条通过，新增 10 条均因缺少预期拒绝而失败。实现后同一专项测试 27 条通过。

| 命令 | 结果 |
|---|---|
| `node test/r9-member-events.js` | 27 通过，0 失败 |
| `npm test` | 293 通过，0 失败，含 8 条 R9-W4 接线回归 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 42 通过，0 失败，7 个真机用例按默认配置跳过 |

全量测试在隔离副本中运行，使用测试配置和本机假服务。工作区的 `.env`、登录凭证文件未复制或读取，真实模型调用为零。

## 冻结说明

- **字段表示**。事件使用 `schemaVersion: 1`，`to` 为收件人 ID 或 `null`，`mode` 取 `auto / group / independent`，`source` 取 `owner / leader`，用量 `quality` 取 `reported / estimated / unknown`。金额 `amount` 与释放量 `released` 使用对应单位的非负安全整数，货币按最小单位计。任一 `amount` 或 `callId` 为 `null` 时，`quality` 须为 `unknown`。日志首行半写且无可信事件时，修复事件使用 `bindingEpoch: 0`。
- **作用域**。每个事件都携带 `spaceId` 与 `bindingEpoch`。其余定位字段在项目级全为 `null`，草稿级只填 `taskId`。运行级必填 `runId`，轮次级另填 `round`，任务级另填 `taskId`，尝试级四项均填。运行、轮次及任务事件可携带更细的定位。确认卡允许草稿或运行形态，覆盖派工前和运行中的审批。用量和副作用事件允许项目或运行形态，覆盖普通群聊与执行。会话失效也支持绑定级和运行中记录。气泡必须逐字段使用其先行事实的作用域。动作到形态的完整对应见 `ACTIONS`。
- **时间格式**。`recordedAt`、`deadline`、`expiresAt` 接受有效 UTC 时间 `YYYY-MM-DDTHH:MM:SS(.sss)?Z`。宿主生成的 `recordedAt` 带三位毫秒。
- **限长与单位**。`text / answer / goal / question / reason / summary` 及字符串形态的 `scopeSummary` 每字段最多 64 KiB（65,536 个 UTF-8 字节，含边界）。`unit` 仅接受 `CNY / USD / credits / calls / percent`，区分大小写。ID 保留非空和首尾无空白的要求，并拒绝 Unicode 控制字符类别 `Cc` 及 `U+2028 / U+2029`。
- **权威边界**。草稿、模式和问答以 `events.jsonl` 为准。执行状态、写锁、发布、撤销仍归一期各自的状态及恢复记录，预算以现有账本为准。事件日志负责审计与投影。P2-3 沿用原回执规则，孤儿回执保留且不会占用请求键。旧日志若含本次契约判定无效的完整行，按原恢复规则保留磁盘字节，并在最后可信事件处停止回放及冻结写入。
