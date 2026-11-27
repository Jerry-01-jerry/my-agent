# R9-L8H 宿主接口交付

## 起因

R9-L8 冻结 IPC 清单时发现两个缺口。项目管理器已经持有事件库，额外开启同一群的写者会报 `WRITER_ACTIVE`。Qoder 的派工判定还依赖群成员名单，导致移除 Qoder 这个非文本成员后，负责人、直接派工和确认复查都可能判定写手不可用。二期投影还需要一期状态提交后的事实作为回放依据。

## 改了什么

- `project/run.js` 集中持有每个项目群的事件与证据库，提供投影读取、证据读取、聊天落盘、补气泡、订阅及关闭接口。「单写者持久化模式、依据、聊天、气泡及跨重开回执」验证同一目录、磁盘回放、重试冲突和额度持久性。
- `project/run.js` 的负责人候选、老板直派和确认复查共用绑定与实验开关判定，再通过现有 Qoder 就绪探针复查。`project/spaces.js` 从文本成员候选过滤 Qoder，同时覆盖载入旧名单和建群。「只在就绪项目群列出 Qoder 写手，群成员只显示文本模型」验证项目群、闲聊群、未就绪和关闭开关。
- `project/run.js` 在二期成员卡对应的一期提交点追加提案、确认、分派、候选交付、测试、复核、发布、结束及撤销事实，并用冻结树和快照的引用串起依据。「真宿主假写手记录有序事实，复核证据按运行鉴权，撤销后才追加」检查完整序列、角色、同群跨运行拒绝、发布后真实文件内容以及撤销结果。「写手失败只记录失败和结束，回放任务保持失败」验证失败终态。
- `leader.js` 透传宿主接口。现有项目成员入口由宿主固定老板身份，负责人提案来自结构化模型输出。「负责人 IPC 入口固定老板身份，忽略上下文及表单伪造身份」检查持久事件的角色和 ID。
- `test/r9-member-host-api.js` 新增五项宿主专项，`test/unit.js` 增加一行注册。

## 验证和约定

- 专项首次运行 0 通过、4 失败。三项暴露了接口、权限和派工缺口，一项先暴露夹具调用了错误的建群方法。修正夹具、完成实现并补写手失败分支后，专项 5 通过。现有 `node test/r9-dispatch.js` 14 通过。
- 默认沙箱禁止测试的本地监听且 Electron 启动退出。全量测试使用临时代码副本、本地假服务和合成配置夹具。第一次隔离单测仍有旧用例写死了原工作区的绝对路径，造成它在本地读取真实 `.env`，内容未进入测试输出。复跑时把临时副本中的两个旧路径改指向该副本的合成夹具。
- `npm test` 457 通过、0 失败。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 42 通过、0 失败、7 跳过。真实模型调用 0 次。
- `postChat` 只保存老板消息。每日上限按绑定每 UTC 日统计新提交的消息，默认 50 条。事件库命中回执后直接复用原事件，线程版本或限额随时间变化也不重复扣减。首条线程版本传 0，成功响应给出下一版本。
- 执行事实记录遇到存储错误时，一期结果仍由其提交状态决定。宿主标记 `memberAuditPending` 并写出待核对日志。关闭后重开会回放已持久化的事件，缺失气泡可补记。

## 给 L8 的宿主方法签名

这些方法由对应项目群的 `runtime.leader.projectManager` 提供，`runtime.leader` 有同名透传。IPC 在调用前完成 sender、群选择、会话、绑定、任务和版本校验。读取运行依据时，由宿主用当前授权运行填入 `runId`。订阅推送只携带版本，宿主重验窗口作用域后再推送。

| 方法 | 输入与返回 |
| --- | --- |
| `readView(spaceId, view, version?)` | `view` 为 `'task'` 或 `'chat'`。省略版本读取当前投影，指定 0 或当前绑定的事件序号可回放。返回 `{ ok, spaceId, bindingEpoch, version, mode, modeRevision, view }` 或结构化错误。 |
| `readEvidence(spaceId, eventId, kind, context?)` | `context` 可含 `{ runId }`，缺省只读项目级依据。`kind` 由既有证据白名单规定。无权限与未知事件均返回 `{ ok: false, reason: 'unavailable' }`，已鉴权的失效依据保留墓碑。 |
| `postChat(spaceId, { threadId, threadRevision, memberId, text, requestId })` | 群内文本成员，首条线程版本为 0。返回 `{ ok, eventId, repeated, threadRevision }` 或结构化错误。开放问题返回 `USE_QUESTION_ANSWER`，当日用完返回 `CHAT_DAILY_LIMIT`。 |
| `appendMissingBubbles(spaceId)` | 确定性补记当前绑定的缺失气泡，返回 `{ ok, pending }`，其中 `pending` 是本次补记条数。 |
| `subscribe(spaceId, cb)` | `cb({ spaceId, bindingEpoch, version })` 在持久化后接收版本通知。返回退订函数，切群或换窗会话时调用。 |
| `closeMemberStores(spaceId?)` | 关闭这个管理器的事件与证据句柄及订阅。下次调用按需重开，供同进程重启回放。 |
| `await listDispatchableMembers(spaceId)` | 返回写手 ID 数组。目前在绑定有效、实验开关开启且探针就绪时为 `['qoder']`，其余为空。 |
| `leader.proposeDirectMemberTask(payload, context)` / `leader.confirmMemberTask(payload, context)` / `leader.setMemberMode(payload, context)` | `context` 提供 `{ spaceId, sessionId }`。宿主固定老板身份。 |
| `leader.answerMemberQuestion(payload, context)` | C 阶段返回 `MEMBER_QUESTIONS_UNAVAILABLE`。 |
