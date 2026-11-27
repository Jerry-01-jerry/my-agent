# R9-L9RF 交付

本次实际使用模型为 **Codex · GPT-6.2 Sol · 高**（`gpt-6.2-sol`，`high`）。

## 起因

R9-L9 随机副本导致 Qoder `session/load` 失败。R9-L9F 固定了副本路径，R9-L9b 重验又发现 1.1.96 在相同 cwd 加载时重放历史 `tool_call`。R9-L9R 随后确认，二期确认卡虽然声明从笔记新开，实际准入仍可触发旧会话加载。老板撤销和解绑也缺少宿主会话清理，历史隔离目录可能残留。R9-L9RF 按任务板先关闭旧续接，再修撤销清理及相关审计和测试缺口。

## 改了什么

- `workers/harness/session-store.js`（P1-2）旧默认准入和已落盘的旧准入都能选中 `acp-resume` → 默认登记 `new-from-notes`，`loadDecision` 对 1.1.96 强制执行同样的决策，保留准入、散列、检查点与未知用量检查 → `R9P6W-4`、`R9P6W-5`、`R9-L9RF P1-2 / R9P6W-8`。
- `project/run.js`、`workers/harness/session-store.js`（P1-1）撤销和解绑完成后遗漏会话清理 → 宿主按派工冻结的六字段会话键清理。清理在固定副本锁内先失效再删除，失败时保留删除待处理标记，出卡、确认和启动受会话门禁约束。拒绝并发的低层删除请求仍保留原有重试语义 → `R9-L9RF P1-1 发布后撤销删除三处会话数据，下次从笔记新开`、`R9-L9RF P1-1 解绑清理已绑定项目的会话数据`、`R9-L9RF P1-1 删除失败时一期撤销仍提交，重开宿主也禁止派工`、既有 `R9-L9F 同会话派工在启动前互斥`。
- `project/run.js`、`workers/qoder-writer.js`、`workers/harness/session-store.js`（P2-1）ACP 写手私有索引没有项目事件写者 → 宿主打开写手同根会话库，向写手传入 `sessionStore`、会话键和尝试作用域，由项目现有单写者追加 `session.opened`（attempt）及 `session.invalidated`（project）。按 D-4 在一期操作提交后记录事实，待写事件留在私有队列中，读取视图或重开时可幂等补写。默认 print 仍是单次模式 → `R9-L9RF P2-1 会话打开与失效走单写者，审计失败后重开幂等补写`。
- `workers/harness/session-store.js`、`test/r9-session.js`（P2-2）索引只记住最新隔离目录 → 删除时枚举同一键的全部隔离目录，校验真实路径、符号链接和直属目录关系，保留其他会话键的数据 → `R9-L9RF P2-2 两次失效后撤销清理同键全部隔离目录`、既有 `R9-L9F 撤销拒绝指向 copiesRoot 外的符号链接，修复后可重试`。
- `scripts/sandbox/probe-l9-real.js`（P2-3）旧探针用真实 `.auth` 文件内容计算散列 → `snapshotAuthDir` 比对文件数、大小、mtime、inode 等元数据 → `R9-L9RF P2-3 探针仅比较合成目录元数据，可发现 inode 替换`。`docs/test-r9-phase2-qoder.md` 和 `docs/test-r9-phase2-qoder-b.md` 仅在末尾追加更正，注明历史运行实际读取内容做散列、未输出内容。
- `test/r9-session-qoder.js`、`workers/qoder-writer.js`（P3-1、P3-2）原假 CLI 没有历史帧重放，写手成功结果缺降级原因 → 假 CLI 在相同 cwd 的加载分支实际发送历史 `tool_call`。1.1.96 用例断言该分支零调用，显式准入的合成 1.1.97 用例验证安全门拦下重放、旧会话隔离、候选仍由冻结暂存重建。返回 `sessionFallbackReason` 和仅含代码的 `sessionLoadFailure` → `R9-L9RF P3-1/P3-2 同 cwd 假 CLI 重放历史工具帧，隔离旧会话并透传脱敏失败码`。
- `test/r9-l9rf.js`、`test/unit.js` 接入宿主和探针回归。P3-3 按任务板仅记录。两轮历史真机报告的原始 JSON 索引仍缺失。

## 先红后绿与变异

| 事项 | 修复前 | 修复后 |
|---|---|---|
| P1-2 | 0 通过、2 失败。默认准入仍为 `acp-resume`，端到端假 CLI 实际收到 `session/load`。 | 两条转绿，既有散列失配用例同步通过。 |
| P1-1 | 0 通过、3 失败。撤销和解绑均残留固定副本，删除失败门禁仍返回 `OK`。 | 三条全部通过。 |
| P2-1、P2-2、P2-3、P3-1/P3-2 | 分别缺审计事件、残留第一份隔离目录、读取了合成条目内容、缺 `LOAD_FAILED` 返回字段。 | 四条全部通过。 |

- P1-2 变异将 `loadDecision` 改回直接返回旧准入能力。端到端测试实跑 0 通过、1 失败，抓到 `session/load`。
- P1-1 变异移除 `undoRound` 的会话清理调用。发布后撤销回归实跑 0 通过、1 失败，抓到固定副本残留。
- 两条变异仅加载到各自的测试进程，之后原实现通过全量单测。

## 全量验证

| 命令 | 结果 |
|---|---|
| `npm test` | **517 通过、0 失败、0 跳过**，退出码 0。文件夹黑名单、Git/非 Git 快照、事后拦截三个原有临时 Git 相关用例均通过。 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **43 通过、0 失败、7 跳过**，退出码 0。7 条为已有真实调用开关用例，本轮保持关闭。 |

全量单测首跑捕获了低层删除锁冲突误留待删标记的问题，修正后原有互斥用例及全量复跑通过。集成首跑因缺少 `~/Desktop/qoder-test-note.txt` 失败 1 条。用独占创建的合成文本夹具复跑完整集成，结束后确认夹具已清理。回环服务、进程扫描和 macOS 沙盒相关测试在普通 macOS 权限下运行。应用的既有审计日志随测试追加了测试记录。

真实模型调用 0 次。未直接运行 git，单测中既有用例照常操作其临时仓库。未读取项目 `.env` 或真实凭证文件，单测照常使用合成 `.env` 夹具。历史真机探针只做了元数据路径回归，未执行真机步骤。二期事件契约 v1 保持冻结。
