# R9-P5 成员笔记交付

## 起因

二期架构 §5 要求写手在代码发布后独立提交笔记，下一次派工只载入该写手最近一次已提交的条目。新增的 10 条初始验收测试在模块创建前均失败，覆盖字节边界、成员归属、缺失事件补记、人工编辑冲突和快照撤销等路径。当笔记写入或记事件失败时，代码仍按一期已提交的发布结果结算。

## 改了什么

- `project/member-notes.js` 增加宿主专用的笔记载入、提交、恢复与撤销模块。按登记的厂商 ID 定位 Markdown 文件，按 `memberId` 读取条目，按冻结契约追加 `note.committed`。提交前校验当前发布记录、成员归属、证据引用、文件所有者、路径及载入时的散列。事件缺失时用宿主私有回执和已落盘字节核对并补记。撤销将笔记提交的散列交给 `project/snapshot.js` 的现有撤销流程。
- `test/r9-member-notes.js` 增加 12 条离线验收测试。含元数据的 2,048 字节条目可写，多一字节拒收。测试注入替换失败和事件追加失败，分别验证重试与补记，检查代码发布结果仍成功。覆盖同厂多前端、跨厂拒绝、链接拒绝、证据归属、16 KiB 淘汰、人工编辑冲突以及撤销恢复旧条目和移除首次新增条目。
- `test/unit.js` 增加一行测试接入。
- `tasks/BOARD.md` 更新 R9-P5 本行状态。

## 给后续接线的接口

- `createMemberNotes({ binding, spaceId, bindingEpoch, receiptDir, families, eventStore, readPublication, logTask, secrets })` 由宿主创建。传入宿主项目外既有的自有 0700 回执目录，和宿主登记的 `Map<memberId, familyId>`。提交、恢复和撤销使用与一期发布共用的项目写锁。模块在进程内按项目身份拒绝重入。
- `load(memberId)` 返回 `{fileHash, note}`。宿主把 `note` 作为带 `untrusted: true` 标记的结构化资料交给当前写手，把 `fileHash` 留在宿主作为后续写入的预期值。其他前端即使共用此厂商文件，也只能通过自己的登记身份载入自己的条目。
- `commit({scope, memberId, checkpointId, expectedFileHash, summary})` 返回 `{publication, note}`。宿主从一期权威发布记录提供 `readPublication(scope)`，含 `scope, memberId, checkpointId, checkpointRef, treeRef, outcome, evidenceIds`。`outcome: 'published'` 表示已完成发布和验收，`evidenceIds` 为宿主已核实的引用。笔记模块另查证引用是否同一尝试和候选，且未失效。写手的摘要只接受 `goal, acceptance, facts, evidenceIds, openIssues`，目标为单行文本，后四项为单行文本或 ID 数组。拒绝额外字段、控制字符、常见令牌和宿主传入的凭证字面量。等待、失败或取消时，已通过格式及凭证检查的短摘要只进入任务日志。
- 持久意图先使用独立临时文件、文件同步、原子替换及父目录同步保存到私有回执目录。然后以相同方式替换笔记，最后追加 `note.committed`。事件的 `noteHash` 是 Markdown 单条字节的 SHA-256，回执另存整文件的前后散列。同一个检查点可安全重试。整文件固定按 UTF-8 字节计量，优先移除最旧的已关闭条目，保留有未决问题的条目和文件中每个成员最新的条目。
- `recover({scope, memberId, checkpointId})` 让宿主在项目启动时按仍有效的一期检查点核对回执。若替换尚未发生，返回 `pending`，提交端可用原摘要重试；若文件已替换且事件缺失，则核对整文件与条目散列后补记。恢复只需要宿主元数据，原摘要无需重传。
- 宿主按一期发布结果结算。笔记的 `note.status` 单独反映提交状态；将成功或待补事件时的 `note.change` 按提交顺序并入该轮权威发布记录。撤销调用 `undo(snapshot, postDiff, noteChanges)`，先将可信散列加入现有代码撤销计划，再由快照流程进行冲突预检和原子恢复。待核对的笔记提交先恢复再撤销。L7/L8 负责把这些接口接入运行链路，撤销后的私有会话清理由 §2.2 对应的会话层执行。

## 验证

| 验证 | 结果 |
|---|---|
| `node test/r9-member-notes.js`，实现前 | 0 通过，10 失败（成员笔记模块缺失） |
| `node test/r9-member-notes.js`，实现后 | 12 通过，0 失败 |
| `npm test` | 305 通过，0 失败 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 42 通过，0 失败，7 跳过 |

直接运行仓库的全量测试时，工具沙盒拒绝绑定本机假服务端口，Electron 也以 SIGABRT 退出。全量通过结果来自排除真实 `.env` 与凭证目录的临时副本。副本用独立目录存放桌面夹具，调整其中的 Home 路径解析，并为既有 nvm 路径测试提供虚拟用户目录。单测中涉及 `.env` 的夹具只生成合成值。真实模型调用 0 次。
