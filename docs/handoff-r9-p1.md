# R9-P1 交付

## 起因

R9-L 的 AWS Quick 复核指出，二期初稿需要明确事件的权威范围、发送方与宿主的字段边界，以及重试和半写日志的恢复规则。R9-L2 将这些裁定写入二期架构 §4–4.2，并在 §6 将事件契约与存储列为 L1 的完成条件。交付前的第一轮专项测试覆盖了这些条件，17 条均因事件模块尚未实现而失败。

## 改了什么

- `project/member-events.js` 实现 schema v1 的 41 个动作与角色矩阵。事件按项目追加到宿主私有的 `events.jsonl`。外部请求从单独的认证参数取得发送者，按项目及绑定代次校验授权，拒收凭证后用 I-JSON 和 RFC 8785 JCS 计算摘要。摘要随事件 ID 预写至私有回执目录，完整事件落盘后才生效。用原请求重试可取回原事件，同键异文返回 `REQUEST_CONFLICT`。
- `project/member-events.js` 恢复时验证事件、作用域、序号、身份和回执。尾部半写的原始字节先归档，再截断并同步日志，最后追加 `log.repaired`。完整坏行、序号缺口或身份冲突冻结写入，未知版本或动作返回升级状态。宿主和测试器可使用空 `logRef`，内部 `requestId` 由宿主生成。
- `test/r9-member-events.js` 新增 17 条回归。包含「假时钟、宿主期限变化与重启后原回执」「子进程无应答退出后，同键重试返回已落盘的原事件」「尾部半写保留原字节，修复标记顺序正确，重开不重复修复」和「真实中段损坏、完整坏末行与序号缺口都保留原盘并冻结」。
- `test/unit.js` 增加一行，接入独立测试。
- `tasks/BOARD.md` 将 R9-P1 状态改为「待验收」。

## 供 L1-R 复核的接口

- 宿主用 `openMemberEventStore({ dataDir, spaceId, authorize, now, secrets })` 打开项目日志。它依赖现有 Electron 单实例边界，进程内每项目仅能打开一个同步写者。项目目录和回执目录为 0700，文件为 0600。生产调用可传宿主已加载的凭证字面量，默认使用 R9-W2 的进程环境收集规则及令牌特征。模块没有凭证文件读取入口。
- `append(rawJson, authenticatedWho, deriveHost)` 接收原始 JSON 文本或 UTF-8 字节，以便在解析时拒绝重复键。`authorize({ who, scope, to, action })` 每次都由宿主核验当前身份与路由。`deriveHost(request, { eventId, readEvents })` 只在新请求上同步执行，用于校验业务状态转换和推导宿主字段。调用者可在持久追加返回后广播。
- `appendInternal({ scope, to, action, causationId, host, who })` 供宿主和测试器追加事实，默认使用宿主身份。调用者在一期权威记录提交后追加审计事件。`read()` 返回可信前缀与可能的冻结或升级状态。工作视图和证据读取由 L2 接入，状态转换与副作用对账由对应业务模块接入。
- 架构动作表留给 L1-R 冻结的字段表示已在实现中显式选定。`to` 为收件者 ID 或 `null`，模式取 `auto / group / independent`，来源取 `owner / leader`，用量质量取 `reported / estimated / unknown`。结算金额与释放量使用带单位的非负安全整数，未知实耗的金额可为空。新日志第一行即半写时，修复事件使用绑定代次 0。

## 验证结果

| 命令 | 结果 |
|---|---|
| `node test/r9-member-events.js` | 17 通过，0 失败 |
| `npm test` | 275 通过，0 失败 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 41 通过，0 失败，7 个真机用例按默认配置跳过 |

全量测试使用隔离工作副本、合成配置与本地假服务。临时副本中的桌面路径指向合成夹具，工作区已有的 `.env` 和登录凭证文件未复制或读取。真实模型调用为零。
