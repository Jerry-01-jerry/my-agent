# R3-B 交付说明：第三轮阶段① 群聊实现 + 单聊状态行修复

- 执行方：Gemini（Antigravity · Gemini 4 Neon High）
- 依据文档：`docs/group-chat.md` §①、`tasks/08-round3.md`、`bakeoff/gemini/NOTES.md`
- 范围：仅实现阶段①「群聊」并合入 `bakeoff/gemini/index.html` 的单聊路由状态行修复，未触碰阶段②「负责人窗口」及未列入任务板的文件，未读写 `.env` 或任何登录凭证。

---

## 一、改动文件清单

| 文件 | 类型 | 说明 |
|---|---|---|
| `group-chat.js` | 新建 | 群聊纯逻辑（成员过滤/排序、`@` 解析、队列解析、历史投影与预算裁剪、错误格式化）及注入 provider 的状态机 `createGroupChat()` |
| `providers/kimi.js` | 修改 | 维护 60 秒请求滑动窗口：旧单聊照原规则发起并计入窗口；新群聊通过 `options.enforceRateLimit` 启用每分钟最多 3 次本地限额；保留 `replayAssistant` |
| `main.js` | 修改 | 创建主进程唯一群聊状态实例；注册 `group:getState` / `group:send` / `group:continue` / `group:stop` IPC（校验 sender 与 mainFrame）并广播 `group:event`；关闭主窗口触发同一取消路径；原有单聊路径与回退逻辑保持不变 |
| `preload.js` | 修改 | 在 `window.api` 白名单补充 `groupGetState`、`groupSend`、`groupContinue`、`groupStop`、`onGroupEvent`；原有接口不变 |
| `index.html` | 修改 | ① 合入 `bakeoff/gemini/index.html` 路由状态行修复（`routingEl` + `clearRoutingStep()`）；② 增加「群聊」模式、ready 成员勾选栏（首次进入默认全选，保留手动勾选，重查处理新增/掉线）、独立 `#group-log` 与 `#log` 历史切换、气泡署名与错误/中断状态、「让他们接着讨论」与「停止」控件、先订阅再拉快照的 `eventSeq` 去重恢复 |
| `test/group-chat.js` | 新建 | 阶段①群聊 12 组单元测试（覆盖全部「阶段①验收」单测项及真实 `providers/kimi.js` 60 秒滑窗） |
| `test/unit.js` | 修改 | 接入 `runGroupChatTests(test)`，保留原有 30 项单测 |
| `test/integration.js` | 修改 | 保留原有 11 项集成测试，新增 5 项阶段① Electron 端到端测试（单聊状态行收尾、群聊 ready 勾选/顺序/署名/不传 tools、模式切换保留历史、重查+继续讨论+Kimi 滑窗第 4 次限流错误行、停止按钮中止流并跳过余项） |

---

## 二、核心实现要点对照（`docs/group-chat.md` §①）

1. **成员过滤、排序与状态**：
   - 仅展示并允许 `availability === 'ready'` 的成员，固定发言顺序为 `deepseek → openai → kimi → gemini → doubao`（与 `providers/index.js` 的 `IDS` 一致）。
   - 首次进入「群聊」模式默认全选当前 `ready` 成员，随后保留用户手动勾选；点「重新检查」时移除掉线成员、将新增 `ready` 成员展示为可勾选；空选时禁用发送/继续按钮，后端同步返回 `EMPTY_MEMBERS` 拒绝。
2. **消息结构、私有回灌与事件去重**：
   - 消息由主进程分配 `id` 和递增 `seq`，字段为 `{ id, seq, runId, kind, authorId, text, status, errorCode?, sources?, planId?, taskId?, attempt? }`（阶段① `kind ∈ user | reply | notice`）。
   - Kimi 成功回复通过 `kimi.replayAssistant` 存入主进程私有 `Map`，仅调用 Kimi 时使用，快照/事件及其他模型历史绝不暴露 `reasoning_content`；缺少必要 `reasoning_content` 的旧段落自动降级为 `[Kimi] …` 署名讨论材料。
   - 快照与事件均带递增 `eventSeq`，渲染层先订阅 `group:event` 再拉 `group:getState` 并按 `eventSeq` 去重重放。
3. **历史投影与 48,000 字符输入预算**：
   - 每次调用前按 `seq` 从主进程记录重建历史，只纳入已完成的 `user` / `reply`（排除 `notice`、出错/取消流片段及未完成流）。
   - 用户发言标记 `[用户]`，其他 AI 发言标记 `[成员名]` 并合并连续 `user` 段；目标自己的已完成回复作为 `assistant`；尾部若为自己 `assistant` 时补最后一条 `user` 发言提示；「让他们接着讨论」在程序生成的提示中附上原议题且不插入伪造用户消息。
   - 预算默认 48,000 字符（可配置），优先按完整旧轮从最旧开始裁剪；若本轮仍超预算则按水位裁剪超长正文并附 `…[已截断]` 标记，界面保留原文；Kimi 私有回灌计入预算并整段保留或整段丢弃，绝不截坏 `reasoning_content`。
4. **`@` 解析、串行调度、取消与 Kimi 滑窗**：
   - 仅从当次用户正文解析 `@`：支持注册表 label 与 provider ID、英文大小写不敏感、中文紧跟动词（如 `@豆包帮我…`）、英文别名后接 `[A-Za-z0-9_]` 视为未匹配、按词边界识别 `@`（邮箱地址中的 `@` 视为普通字符）、多匹配按固定顺序去重。
   - 未知 `@` 直接拒绝（`INVALID_MENTION`）不触发全员花费；已知但未勾选/不可用时全部无效则拒绝（`NO_VALID_TARGETS`），部分有效时跳过无效成员并给提示；模型回复里的 `@` 不触发调用；上一轮 `@` 不影响继续讨论。
   - 主进程在异步预检前同步占住运行槽（防双击，返回 `BUSY`）；每轮固定成员快照，轮到成员时再校验可用性；直接调用 `provider.chat(messages, { mode: 'chat', signal, onDelta })` 绕开 `router.js`，不传 `tools`（若仍收到 `tool_calls` 记失败并继续，命中 `detectLocal` 时发切回单聊提示）。
   - 停止在预检后、成员调用前、收到 chunk、收到最终响应 4 个检查点生效，立即标记 `cancelled`、丢弃余项、调用 `AbortController.abort()`，并保持内部占用直至在途调用退栈，防止迟到流污染或新旧请求重叠；关闭主窗口走同一取消路径。
   - `providers/kimi.js` 启动请求即计入 60 秒滑动窗口（含旧单聊、失败、取消、多轮工具调用），新群聊遇本地限额直接返回 `RATE_LIMIT` 并继续队列，过 60 秒自动恢复。
5. **单聊路由状态行修复（合入 `bakeoff/gemini/index.html`）**：
   - `addStep()` 返回节点并由 `routingEl` 跟踪；`routing`、`fallback`、以及 `ask()` 结算与 `finally` 均通过 `clearRoutingStep()` 清理临时「正在分给 X…」行，保留工具步骤与下方 `.reply-meta`。

---

## 三、测试验证结果

执行环境：Node v24.22.1，Electron 45.3.2，所有测试均使用本地假服务与内存注入，未读写 `.env`。

| 命令 | 结果 | 详情 |
|---|---|---|
| `npm test` | **通过（退出码 0）** | **42 passed, 0 failed**：原有 30 项单测全部通过（其中 3 处 `.env` 夹具按规则 6 在 `.env` 已存在时自动 skip），新增 12 项阶段①群聊单测全部通过 |
| `npm run test:integration` | **通过（退出码 0）** | **16 passed, 0 failed**：原有 11 项单聊集成测试全部通过，新增 5 项 Electron 窗口集成测试（单聊状态行收尾 + 群聊 UI/请求顺序/模式切换/重查与继续/Kimi 滑窗限流/停止按钮）全部通过 |

---

## 四、交接备注（给 R3-C 复核 / 后续 R3-E）

- `group-chat.js` 已预留消息的可选计划字段（`planId` / `taskId` / `attempt`）和统一 `eventSeq` 事件流，阶段②接入负责人窗口共用运行槽时可直接复用或扩展。
- 集成测试过程中额外发现并修复了一处渲染层问题：此前 `refreshComposer()` 在勾选 checkbox 的 `change` 事件里重建了 `#group-members` DOM，导致连续勾选/键盘焦点受影响；已拆分为仅更新控件状态的 `updateGroupMembersControls()`，仅在 `syncGroupMembersSelection()` 时重绘列表。
