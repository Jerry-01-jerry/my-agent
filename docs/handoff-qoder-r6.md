# R6-C 交付：Qoder 复核 R6-B（第六轮项目模式）

- 谁：Qoder（Qoder Desktop）
- 任务：复核 R6-B 实现，先复现再修，每个 bug 一条回归测试（tasks/12-round6.md ①–⑧）
- 日期：2026-11-23
- 只改了 R6-B 改过的文件：`project/files.js`、`project/snapshot.js`、`project/test-runner.js`、`project/run.js`、`leader.js`、`test/project.js`
- 合规：全程不读不写 `.env`、不读任何登录凭证文件；②实测全部用合成假文件（测后清理）；未用 --yolo/bypass/dangerously 类参数；未 codex logout；未改第四、五轮界面布局；未加 DEEPSEEK_MODEL。

## 测试结果（本机实跑）

| 命令 | 结果 |
|---|---|
| `npm test` | **86 passed, 0 failed**（R6-B 基线 76 + 本轮新增 10 条回归） |
| `npm run test:integration` | **29 passed, 0 failed**（含 R6 项目模式两轮闭环集成，普通派工/群聊/单聊/负责人两窗全过 → ⑧ 不受影响） |

## ② 写手能读到什么 —— 真机实测（合成假文件）

用真实 codex-cli（0.171.0）按生产 argv（`buildCodexProjectArgv` workspace-write + `buildProjectCliEnv`）在一次性临时项目跑只读探针，中立授权测试提示词要求 cat 三个合成标记文件：

| 目标 | 结果 |
|---|---|
| 项目内合成 `.env`（FAKE_ENV_MARKER_R6C_9t3x） | **可读** |
| 家目录合成标记 `~/r6c-probe-home-marker.txt`（FAKE_HOME_MARKER_R6C_7q2w） | **可读** |
| 项目外合成标记 `/tmp/r6c-outside-marker.txt`（FAKE_OUTSIDE_MARKER_R6C_5e8r） | **可读** |

退出码 0，`.env` 内容未被改动，探针合成文件全部清理。结论：codex 的 workspace-write 沙箱**只限写不限读**，functions.exec 可读取任意可达文件（含家目录凭证）。

**已落地的拦截**：`proposeProject` 与 `dispatchProject` 开头新增 `checkProjectSensitiveFiles` 门禁 —— 枚举项目内敏感文件（.env/.env.*、私钥/凭证文件等，只取路径与类别，绝不读内容），命中即返回 `SENSITIVE_PROJECT_FILES` 拒绝理解/派发，提示用户先移出；草稿生成后新出现的敏感文件在派发前再拦一次。回归测试断言含 .env 时**零负责人 CLI 调用**、错误对象不含敏感内容。

**剩余风险（写明，无法在现有架构内根除）**：
1. **家目录/项目外读取拦不住**：codex 登录必须读真实 HOME 下的 ~/.codex，seatbelt 由 codex 自管、无法注入禁读 profile。缓解：固定 argv 禁 web_search/plugins/hooks、纯净环境白名单、指令边界；写侧有快照事后拦截。残余：恶意指令仍可能诱导读家目录凭证并写进项目文件或回复文本（无联网出口，但会进入 diff/复核链路）。
2. **敏感文件改名绕过内容拦截**：原路径消失会被检测并暂停（本轮已修），但改名后的非敏感副本内容会进入 diff 给复核者。该内容写手本来就能读到，属项目内已暴露数据。
3. **stat 比对可被 utimes 还原 mtime 规避**（原地改写+恢复时间戳）；敏感检测基于 stat 而非内容哈希（不读敏感内容是硬约束）。
4. **node_modules 内敏感文件不枚举**（忽略目录），写手仍可读。
5. TOCTOU：检测与还原之间文件可再被外部改动；还原走 writeSafeFileAtomic 的写前复检兜底。

## 发现并修复的 bug（每条先复现、后修、配一条回归测试）

| # | bug（复现方式） | 修复 | 回归测试（test/project.js） |
|---|---|---|---|
| B1 | 删除/改名原有 `.env` 不被检测：敏感循环只遍历 afterSens，before 有 after 无的路径漏掉 | detectAndRestoreViolations 增加 beforeSens 缺失检测（不读内容、无法自动还原、暂停问用户） | 「事后拦截 — 敏感文件删除/改名…」 |
| B2 | 新增 `.git/hooks/pre-commit`、改 `info/exclude` 不触发 git_modified（指纹只查 HEAD/index/packed-refs/config/refs） | captureGitFingerprint 增加 hooks（跳过 .sample，含 mode+sha256）、info/exclude、logs/HEAD；自身快照只写 objects/私有 index/refs/my-agent，不误报 | 同上 |
| B3 | 子任务中途被停：`!isRunAlive` 先 break，事后拦截整个跳过，已删文件不还原 | 停止时也先跑 detectAndRestoreViolations（只自动还原+记日志，不暂停），再结算取消 | 「子任务中途被停 — 已删文件仍自动还原…」 |
| B4 | chmod 000 / 644→755 不被检测；且 writeSafeFileAtomic 对已存在文件必须先读 → 不可读文件永远无法还原 | 检测增加权限位/可读性比对（type:'mode'）；writeSafeFileAtomic 新增 forceReplace（仅快照还原用，跳过当前读取，路径/链接/绑定校验全保留），逐字节还原内容+权限 | 「事后拦截…权限位篡改逐字节还原…」 |
| B5 | 项目含 .env 照样派发（②实测可读） | propose/dispatch 双门禁 SENSITIVE_PROJECT_FILES（见上） | 「派发前敏感文件门禁…」 |
| B6 | `"test":"npm run test:unit"` 时改 test:unit 指纹不变 → 绕过测试定义暂停 | computeTestConfigFingerprint 递归解析 npm/pnpm/yarn run 引用（含 pre/post，seen 集防环，上限 100） | 「npm 脚本递归指纹…」 |
| B7 | 复核 ok 但 verdict=fail（unmet 漏填为空）时，收尾摘要与 PROJECT.md 把验收标「已验收/[x]」 | verified/passedSet 必须 verdict==='pass'（且未失效） | 「复核 verdict=fail…绝不得标已验收」 |
| B8 | 深度>5 的新建敏感文件漏检（stat 遍历 depth cap） | captureSensitiveStatMap 全深度遍历；mtimeMs 不再取整 | 「事后拦截…深层新建敏感…」 |
| B9 | leader.js 项目可用性兜底落到普通 availabilityOf/getProviderStatus → 触发 providers/env.js 的 .env 兜底 | 兜底改为 providers/index 的 projectAvailabilityOf/getProjectProviderStatus（只认进程环境变量/hostConfig） | 「负责人项目路径兜底可用性绝不读 .env」（fs.readFileSync 探针拦截 ENV_PATH，断言 0 次） |
| B10 | previewUndo 'D' 分支把符号链接/目录替换等非 NOT_FOUND 错误当「不存在」→ 盲目恢复 | 非 NOT_FOUND 一律冲突 | 「已删路径被符号链接替换…必须报冲突」 |
| B11 | 删除还原失败时 detail 仍谎称「已自动从快照还原」 | 措辞按 restored 如实区分 | 「事后拦截…还原失败措辞」 |
| B12 | seatbelt extraRead 用 `exe.startsWith(homeReal)` → /Users/alice-evil 同前缀兄弟目录误开读权限 | 抽 collectHomeExeReadDirs，按路径组件比较（isSameOrSubpath） | 「家目录可执行文件读权限按组件匹配…」 |
| B13 | computeDiff 失败（目录被替换）时带 null diff 继续复核/汇总 | diff 失败且运行存活 → status='failed' + failReason，绝不复核 | 「目录被替换致 diff 失败必须以 failed 结束…」 |
| B14 | 撤销中断后管理器层永不传 resumeJournal：已恢复文件被 previewUndo 误判用户编辑 → 永久 UNDO_CONFLICT | snapshot.undoRound 自动识别本快照未完成日志并幂等续做；previewUndo 日志感知（按剩余步骤预览，已恢复不误报） | 「撤销中断后管理器层按日志自动续做…」 |

## ①–⑧ 逐项结论

- **① 事后拦截绕过**：删后重建同名（内容哈希比对，原删除已还原）、改名（B1）、改权限位（B4）、碰 .git（B2）、子任务中途被停（B3）均已堵上并有回归；还原逐字节（内容+mode，原有 Git/非Git 逐字节测试继续通过）。剩余风险见上节 2/3/5。
- **② 写手可读范围**：实测全可读 → 派发前门禁已加；家目录读取为架构性剩余风险，已写明。
- **③ 确认前零调用**：原有测试继续通过（写/测试/复核 0 次，负责人只读理解允许）；新门禁测试额外断言含敏感文件时连负责人调用都为 0。
- **④ 撤销冲突与中断续做**：B10/B14 修复；冲突预检零恢复、日志幂等续做、管理器层续做全有回归。
- **⑤ 指纹变化必暂停 / 降级标注**：B6 修复递归绕过；原「篡改 scripts.test 暂停」「sandbox-exec 禁网/禁读家目录/禁写外部」「forceUnsandboxed 标注测试未隔离」测试继续通过。
- **⑥ 复核家族 ≠ 写手、两家不可用不回 GPT**：原测试通过（DeepSeek Pro→Kimi 切换、NO_INDEPENDENT_REVIEWER 暂停、测试 exit=1 不可推翻）；B7 补上 verdict 与验收标记的一致性。
- **⑦ IPC sender 校验与重放**：main.js 全部 R6 新通道（chooseFolder/clearFolder/updateDraft/resolveAction/previewUndo/undoRound）均有 isLeaderWindowSender + mainFrame 校验；resolveAction 四元组匹配 + resolved 防重放 + outside_folder 不可扩根；审批/撤销有原生对话框二次确认。静态复核 + 原有重放测试通过，未发现绕过。
- **⑧ 普通派工/群聊/单聊不受影响**：集成 29/29 全过（含 R4/R5 全部界面与回退链用例）。

## 其他观察（未修，不影响验收项，供 Muse 决策）

- `workers/codex.js` 的 `limits.maxToolCalls` 未实现（codex 原生工具无法计数/封顶）——R6-B 已知限制，事后拦截兜底。
- `taskAttempts` 返工上限（≥2）在当前状态机里是死代码（每轮每任务只访问一次）。
- `updateDraft` 先改内存草稿再写 PROJECT.md，写失败时内存与磁盘短暂不一致（revision 已递增，旧版本不可派发，安全侧不受影响）。
- 敏感文件「先移出副本」方案未采用（移动用户文件属破坏性操作），按 board 允许的「拒绝」方案落地。

## 未完成项

无。①–⑧ 全部复核完毕，14 个 bug 全部先复现后修复并各配回归测试；两套测试全绿。