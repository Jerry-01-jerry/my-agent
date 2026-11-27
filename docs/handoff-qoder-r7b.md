# R7B-B 交付文档（Qoder · 复核 R7B-A：负责人自己找执行文件夹 + Notion 工作日志 + R7-G 遗留）

- 执行者：Qoder（Qwen4-Max，高）
- 对应任务板行：`R7B-B`（规格：`tasks/14-round7b.md`；被复核交付：`docs/handoff-r7b-a.md`）
- 安全合规确认：未读/未写 `.env` 或任何登录凭证文件（测试只用合成假 key/假目录）；未执行 `codex logout`；未添加 `--yolo`/bypass；未改 `workers/codex.js`；本报告不含任何真实 API key。

---

## 一、实际改动文件清单

| 类型 | 文件 | 说明 |
|---|---|---|
| 修改 | `project/folder-finder.js` | 修 B1：`isProjectWorkIntent` 误报/漏判（详见 §三） |
| 修改 | `test/round7b.js` | 新增 2 条回归：R7B-B 回归⑦（意图识别 10 句修复 + 22 句保持集）、R7B-B 回归⑧（中途回退 DeepSeek Pro 请求体只含目标+目录名单） |
| 新增 | `docs/handoff-qoder-r7b.md` | 本交付文件 |
| 修改 | `tasks/BOARD.md` | 仅更新 `R7B-B` 行状态为 `待验收` |

其余 R7B-A 文件（providers/index.js、project/run.js、leader.js、main.js、leader-preload.js、leader.html、test/unit.js、test/integration.js）复核后**零改动**。

## 二、逐项复核结论（①–⑧）

基线：接手时单测 115/115、集成 35/35 + 1 跳过，与 R7B-A 交付一致。

| 项 | 结论 | 证据 |
|---|---|---|
| ① 扫描只读元数据 | 通过 | 只用 readdirSync/lstatSync/realpathSync（folder-finder.js:122-339）；既有回归拦截 fs.open/openSync/readFile/readFileSync/createReadStream 断言零打开；禁读清单（CREDENTIAL_DIR_NAMES + .kimi-code/Library/Keychains/钥匙串/node_modules/全部隐藏目录）与 my-agent 自身/祖先/子目录跳过；符号链接双重跳过（dirent + lstat）且 realpath 后复验严格位于白名单内；敏感目录可列出但 `parseAndValidateFolderRecommendation` 硬剔除（含 displayPath 回退匹配路径）；200 条上限有回归 |
| ② 确认前零写入 + createSpace 全校验 | 通过 | 建议卡路径零建群、零 PROJECT.md、零工人调用（单测+集成断言）；`leader:confirmSuggestedFolder`（main.js:913-991）依次走 sender 校验 → validateScope → activeRun 锁 → getSuggestedFolderCandidate（敏感拒绝）→ validateProjectFolder → checkProjectSensitiveFiles → createSpace（嵌套/禁选/已有群切换/归档恢复确认+selectionRevision 复验）；返回面 space=toPublicSpace、folder=bindFolder DTO，均不含 realPath/dev/ino |
| ③ Notion key 与请求安全 | 通过 | loadHostNotionConfig 走宿主 envMod 通道；collectKnownSecrets 纳入 NOTION_API_KEY（main.js:89-92）；仅 https://api.notion.com（URL 解析 hostname 白名单，api.notion.com.evil.com 被拒有回归）；redirect:'error' + 3xx 响应与 fetch redirect 异常双拒；15 秒 AbortController 超时；请求体 14 列映射、每格 ≤2000、redactText 含 ntn_ 前缀兜底脱敏（context.js:127）；假 key 不出现在 renderer/事件/日志/磁盘/写手子进程 env（单测+集成断言）；data_source_id 动态发现并按 sha256(key):dbId 缓存、POST 404 时失效 |
| ④ Notion 失败不影响运行 | 通过 | run.js:3104-3116 在 finally 内 try/catch，绝不改 run.status；recordProjectRun 内部全捕获。补充实测：超时（fake fetch 尊重 abort）→ TIMEOUT 重试 1 次共 2 次后失败不抛；getNotionConfig 抛异常 → INTERNAL_ERROR 降级；fetch 同步抛异常 → NETWORK 降级。两窗摘要含 Notion 状态行逐字一致（既有回归） |
| ⑤ 写手 argv 仍 permissions profile | 通过 | workers/codex.js 零改动；buildCodexProjectArgv 固定构造、自检失败才降级 workspace-write；R7-G 三条单测（argv/profile 内容、Node 路径探测、自检降级）全过 |
| ⑥ RUN_REAL_CODEX 默认跳过 | 通过 | integration.js:2073/2266 门控；默认输出 `skip … 已跳过（设 RUN_REAL_CODEX=1 运行）`，汇总单列 `35 passed, 0 failed, 1 skipped` |
| ⑦ isProjectWorkIntent 误判 | **发现 B1，先复现后修** | 详见 §三；修复后 10 句全过 + 22 句保持集不回归 |
| ⑧ 回退 DeepSeek Pro 请求体 | 通过（补回归） | callLeader 中途回退复用同一 messages（leader.js:1480），buildFolderMatchMessages 只输出 id/displayPath/mtimeText/markers/敏感标注；deepseek.chat 的 buildBody 只加 model/thinking 不附内容。新增回归：GPT CLI 探测可用但调用返回 CLI_NOT_FOUND → 中途回退，捕获请求体断言含目标+~名单、不含 tmpRoot/calcDir 真实路径、不含 package.json/README 合成内容、不含 realPath 字段 |

## 三、Bug B1：isProjectWorkIntent 误报 5 句 + 漏判 5 句（先复现后修）

**复现**（修复前实测，全部命中错误分支）：

误报（普通闲聊被当项目 → 白扫描、白调负责人）：
1. 「帮我把桌面上那个文件夹改个名字」→ true（位置+名词）
2. 「帮我清理一下下载文件夹里的安装包」→ true（名词+动作）
3. 「文稿里那个报告帮我修改一下措辞」→ true（位置+动作）
4. 「我的电脑程序运行很慢，帮我优化一下」→ true（程序+优化）
5. 「这个手机应用老是报错，帮我排查一下」→ true（应用+报错）

漏判（项目任务被当普通闲聊，不出建议卡）：
1. 「帮我把今天写的消息队列代码改一下」→ false（「代码」不在名词表）
2. 「修复购物车的 bug」→ false（无项目名词）
3. 「帮我重构一下 utils 模块」→ false（「模块」不在名词表）
4. 「修复登录接口的问题」→ false（「接口」不在名词表）
5. 「帮我给组件加上单元测试」→ false（「组件」不在名词表）

**修复**（project/folder-finder.js `isProjectWorkIntent`）：
- 名词表扩充代码实体词：代码|函数|模块|接口|组件（修漏判 1/3/4/5）；
- 新增「排障动词（修复/修好/修一下/调试/排查/重构）+ 故障名词（bug/报错/出错/故障）」规则，排除「怎么/如何/为什么+动词」纯提问（修漏判 2）；
- 新增四道守卫（修误报）：孤立代码片段（量词/指代+函数/脚本/代码/片段/示例/组件，且无本地位置、无强项目名词）、非代码文件杂务（改名/清理/整理/删除/移动/找一下等 + 文件/文件夹/照片等，且无代码上下文）、文档文字编辑（报告/文档/简历/措辞等，且无代码上下文）、第三方设备故障咨询（电脑/手机/系统 + 慢/卡/闪退/报错等，且无开发/自研上下文）。

**回归**：`R7B-B 回归⑦`（test/round7b.js）——10 句修复断言 + 22 句保持集（含既有单测的 5 句、snippet 边界「帮我优化这段代码」「帮我实现一个快速排序函数」「写个工具函数」、自研例外「我开发的那个手机应用报错了」、项目内杂务例外「帮我清理一下项目里的无用文件」等）+ 非字符串输入。修复后 32 句全过，既有单测/集成零回归。

## 四、测试结果

- `npm test`：**117 passed, 0 failed**（115 基线 + 2 条新回归）
- `npm run test:integration`：**35 passed, 0 failed, 1 skipped**（第 35 条真实 Codex 写手默认跳过，输出「已跳过（设 RUN_REAL_CODEX=1 运行）」）
- 补充实验（node 直跑，合成假 key）：Notion 超时/getNotionConfig 抛异常/fetch 同步抛异常三条失败路径均安全降级、不抛异常、不改运行结果。

## 五、观察（非 bug，不阻塞验收）

- O1：Notion 超时提示文案硬编码「请求超时（15 秒）」，自定义 timeoutMs 时数字不随动（生产恒为 15 秒，无实际影响）。
- O2：Notion 用量统计（aggregateUsageNumbers）计入已撤销轮的 token/调用，而「改动文件」排除已撤销轮——口径不同但各自合理（token 已真实消耗）。
- O3：confirmSuggestedFolder 在 createSpace 返回 warning（敏感文件 TOCTOU）时仍自动出草稿，chooseFolder 同场景会跳过；proposeProject/dispatchProject 均有敏感门禁兜底（run.js:1545/1909），无安全影响，仅交互不一致。
- O4：意图识别仍是启发式，边界句如「帮我优化代码性能」（无上下文）判项目、「帮我实现一个登录模块」判项目；已用保持集锁住当前口径，后续如需更准可换模型判定（会增加调用，本轮不做）。
- O5：getSuggestedFolderCandidate 在 suggestionId 为空时跳过过期检查；UI 恒传 suggestionId，且候选仍走全量校验，无安全影响。

## 六、剩余风险

- 沿用 R7-C/R7-G 结论：写手 permissions profile 收紧读取范围后，家目录读取风险已由 profile 拦截（R7-H 真机+集成第 35 条证明）；本轮未触碰写手权限。
- Notion 凭据由用户自行填入 .env，程序侧只经宿主通道读取；本轮所有测试用合成假 key，未接触真实凭据。