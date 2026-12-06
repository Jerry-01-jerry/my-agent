# R11-LNET2R 复核报告

Node v24.22.1（Electron 45.3.2），2026-12-03。复核对象：R11-LNET2（Codex 实现，异厂只读复核）。**结论：通过（0 P1 / 0 P2，3 条 P3 记档不阻断）。**

## 起因

R11-LNET2 修复了 HV2 B 步暴露的“负责人出草稿没把联网查到的站上事实用上、卡面不展示联网状态、任务单夹带‘全程离线完成’”以及 HV2 第三次 A 步遗留的两处问题（两窗合并卡未渲染 `modelEchoSummary`、普通配置贴 DeepSeek key 时正常 `npm start` 下 DSH 两工位仍被拒登记）。本行由异厂只读复核五项用户可见行为是否真正生效，并在 `/tmp` 副本独立做变异验证与串行全量回归。

## 改了什么

- 新增 `docs/review-r11-lnet2.md`：记录五项实测结果、调用点行号、串行全量测试计数、10 条 `/tmp` 独立变异结果及 3 条 P3 观察。
- 更新 `tasks/BOARD.md`：将 `R11-LNET2R` 状态改为 `待验收`。未改动任何源码、配置或测试文件，未读取 `.env` 或任何凭据文件，未运行任何 `git` 命令。

## 五项用户可见行为实测

### ① 桩 CLI 带网址需求 + `leader.html` 实际渲染联网状态行与事实/来源

- **结果：通过。**
- **调用链核对**：
  - `project/run.js:4859–4864, 4905–4907`：联网负责人走完整提示词入口 `prompt: finalCodexStdin`（不再带旧 `read-only` 外壳的「严禁联网」），且 `enableWebSearch: true` 经 `workers/codex.js:527, 1470` 传入 `web_search="live"`。
  - `project/run.js:576–596`：`collectDraftResearch` 仅在 `live && leader.webSearchCount > 0` 时认 `performed: true`（事件计数来自 `workers/codex.js:1593–1595` 的 `item.completed` / `web_search`），并按用户请求的每个网址独立核对 `pages` 状态（`opened` / `unavailable` / `unverified`）。
  - `leader.html:355, 1119–1168, 1700–1714`：草稿卡在折叠区外渲染 `#proj-search-status`（`draftSearchLine`），展开区通过 `formatCollapsibleDetailsText` + `showSourceLinks` 输出逐网址事实/失败提示、`已有方案` 与可点击 `http(s)` `<a href>` 链接；`main.js:1809–1814, 1828, 1862` 将两窗的 `http(s)` 来源链接交由系统浏览器打开。
  - `index.html:3108–3151, 3419, 3437`：主窗草稿摘要同步渲染联网状态行与来源链接。
- **独立实测（`/tmp` 桩 Codex CLI + 真实提取执行 `leader.html` / `index.html` 渲染函数 + Electron 真实 DOM）**：
  - 有 `web_search` 事件（1 个可读网址 + 2 个打不开/空正文网址 + 1 个模板 + 1 个 `javascript:alert(1)` 恶意链接）：`draftSearchLine` 实际输出 `联网：查了 · 已访问湖科大资料站并查现成模板 · 2 个网址打不开`；展开区包含页面正文事实、`来源：https://hnust-materials.netlify.app/` 可点击 `<a>`、`网址打不开（未取得可核实的正文）`、`已有方案：minimal-landing`，恶意 `javascript:` 链接被清空未成链。
  - 模型谎报 `performed: true` 但无 `web_search` 事件：`draftSearchLine` 实际输出 `联网：本次未联网 · 未收到联网搜索记录`，展开区写 `未核实网址内容`，编造事实与假模板均被剥离。
  - 非联网负责人（DeepSeek）：`draftSearchLine` 实际输出 `联网：本次未联网 · 负责人未启用联网搜索`，编造事实被剥离。
  - 集成套件 `R6 集成` 亦在真实 Electron `leader.html` DOM 断言 `#proj-search-status` 可见、默认折叠、展开后含正文与 `<a>` 链接和「网址打不开」。

### ② 网址内容进目标/验收/任务单，打不开或空正文如实写

- **结果：通过。**
- **调用链核对**：`project/run.js:584–590, 598–601, 5768–5779, 5796–5798, 5935`。`withPageFacts` 将每个已打开网址的 `fact` 与 `url` 补入 `goal`、`acceptance` 和每个写手 `task.instruction`；对 `status: 'unavailable'` 或空白 `fact` 标记为 `status: 'unavailable'`，不注入编造事实并在状态行计数「N 个网址打不开」、在折叠区写「网址打不开（未取得可核实的正文）」。
- **独立实测**：上述 1a 桩试跑中，`draft.goal`、`draft.acceptance[0].text`、`draft.roundPlan.tasks[0].instruction` 三处均包含 `站内按课程分类收录高数、线代与大物历年期末试卷` 及 `https://hnust-materials.netlify.app/`；`urlDown` 与空正文 `urlBlank` 均记 `unavailable` 并在渲染文字中如实显示。

### ③ 任务单不再出现「全程离线完成」

- **结果：通过。**
- **调用链核对**：`skills/leader/SKILL.md:31, 63` 与 `project/run.js:5558` 均已改为写手按需检索公开资料（不发项目文件）；`project/run.js:604–621` 在用户未明确要求离线时，自动把模型写出的「全程离线完成/执行/开发」改写为「按需检索公开资料，只发送需求和公开网址，完成」，用户明确要求离线时保留原约束。
- **独立实测**：1a（普通需求 + 桩输出 `根据需求全程离线完成宣传页 index.html`）产出任务单不再含 `全程离线完成`；1d（用户明确写 `写手必须全程离线完成`）保留 `全程离线完成`。

### ④ 合并卡两窗实际渲染「模型：请求值、未经回显」

- **结果：通过。**
- **调用链核对**：`project/run.js:11108–11125` 汇总写手回显并写入 `stageMergeCard({ modelEchoSummary })` → `project/role-run.js:1206–1210, 2214` 原样序列化 → `leader.html:3056–3061`（`#leader-rolesplit-meta`）与 `index.html:3476–3481`（`#member-rolesplit-meta`）均渲染 `\n模型：请求值、未经回显（...）` 及 `\n模型：CLI 已回显（...）`。
- **独立实测（真实 Electron 双窗端到端）**：
  - 在正常启动的 Electron 副本中跑通真实宿主分工链（`proposeProject` → `dispatchProject` → 无 `model` 字段的 Codex 0.171.0 格式桩写手 + DSH 盲测桩 + 智谱复核桩 → 宿主自动暂存 `pendingMergeCard`），将真实 `roleSplit` 状态送入主窗 `index.html` 与负责人窗 `leader.html`：
  - 主窗 `#member-rolesplit-meta` 实际渲染可见文本含 `模型：请求值、未经回显（T1）`；
  - 负责人窗 `#leader-rolesplit-meta` 实际渲染可见文本含 `模型：请求值、未经回显（T1）`。

### ⑤ 不导出 `DEEPSEEK_API_KEY` 的正常启动下 DSH 两工位登记与凭据隔离

- **结果：通过。**
- **调用链核对**：
  - `main.js:446`：`registerDefaultCliRoleSplitAdapters({ getDshKey: () => getProvider('deepseek').getApiKey() })`，复用普通 DeepSeek 成员的 `providers/env.js`（环境变量 > 项目 `.env`）。
  - `workers/index.js:512–533, 680–684, 725–727, 837–876`：适配器公开描述不含 `getDshKey` 或密钥；`childEnv` 先删除 `DEEPSEEK_API_KEY`，仅对 DSH 两个工位按 `getDshKey()` 临时注入子进程环境；子进程 `stdout`/`stderr`/`spawnError` 若意外回显密钥则整条丢弃返回 `ROLE_ADAPTER_FAILED`；无 key 时撤下 `cli-writer:dsh` 与 `cli-tester:dsh`。
- **独立实测（`/tmp` 项目副本 + 假 `.env` + 独立临时 `userDataDir` + 不设 `MY_AGENT_TEST_MODE` + `env -u DEEPSEEK_API_KEY` 正常加载 `main.js`）**：
  - 核对 `envMod.ENV_PATH` 指向 `/tmp` 副本 `.env`（全程零读取老板真实 `.env`）。
  - **有假 key 副本**：主进程 `process.env.DEEPSEEK_API_KEY === undefined`，`cli-writer:dsh` 与 `cli-tester:dsh` 均登记成功且公开描述不含假 key；直调两工位与完整分工链中 DSH 盲测共 7 次子进程启动，全部核验 `process.env.DEEPSEEK_API_KEY` SHA-256 摘要一致、`argv` 与 `stdin` 均不含假 key；`cli-writer:codex` 桩核验其子进程环境不含 `DEEPSEEK_API_KEY`；`stdout`/`stderr` 回显假 key 均被丢弃返回 `ROLE_ADAPTER_FAILED` 且返回值不含假 key；全量扫描适配器描述、`roleSplit` 状态、合并卡、事件、项目状态/日志、沙盒目录、项目目录、持久化数据目录与 `userDataDir`，均未出现假 key；运行结束后主进程 `process.env.DEEPSEEK_API_KEY` 仍为 `undefined`。
  - **无 `.env` 对照副本**：同样正常启动，目录仅有 `cli-writer:codex`，`cli-writer:dsh` 与 `cli-tester:dsh` 均未登记。

## 串行测试计数

严格串行执行，未并发：

| 命令 | 结果 |
| --- | --- |
| `node test/r11-lnet.js` | **4 passed, 0 failed**（内置 3/3 变异捕获） |
| `npm test` | **933 passed, 0 failed**（基线 932/0，+1） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **47 passed, 0 failed, 7 skipped**（基线 46/0/7，+1） |

## 独立变异测试（`/tmp` 副本亲手执行）

在 `/tmp` 独立项目副本（排除 `.git` 与 `.env`）逐条植入单点变异并运行既有官方测试套件，**10/10 全部捕获（0 漏网）**：

| 编号 | 变异文件与内容 | 检验套件 | 结果 |
| --- | --- | --- | --- |
| M1 | `project/run.js`：轻信模型自报 `report.performed`，忽略 `webSearchCount > 0` | `test/r11-lnet.js` | **捕获**（3 passed, 1 failed） |
| M2 | `project/run.js`：`withPageFacts` 直接返回原文，不补入网址正文与来源 | `test/r11-lnet.js` | **捕获**（3 passed, 1 failed） |
| M3 | `project/run.js`：不再纠正任务单里的「全程离线完成」 | `test/r11-lnet.js` | **捕获**（3 passed, 1 failed） |
| M4 | `project/run.js`：`preserveOffline` 恒为 `false`，不再保留用户明确离线约束 | `test/r11-lnet.js` | **捕获**（3 passed, 1 failed） |
| M5 | `project/run.js`：联网负责人退回旧 `read-only` 外壳（含「严禁联网」） | `test/r11-lnet.js` | **捕获**（3 passed, 1 failed） |
| M6 | `leader.html`：草稿卡不渲染 `#proj-search-status` 联网状态行 | `test/integration.js` | **捕获**（45 passed, 2 failed, 7 skipped） |
| M7 | `leader.html`：负责人窗合并卡漏画 `modelEchoSummary` | `test/integration.js` | **捕获**（46 passed, 1 failed, 7 skipped） |
| M8 | `index.html`：主窗合并卡漏画 `modelEchoSummary` | `test/integration.js` | **捕获**（46 passed, 1 failed, 7 skipped） |
| M9 | `main.js`：启动登记 DSH 不传普通 DeepSeek 的 `getApiKey()` | `test/integration.js` | **捕获**（46 passed, 1 failed, 7 skipped） |
| M10 | `workers/index.js`：DSH 输出回显 key 时不丢弃 | `test/integration.js` | **捕获**（46 passed, 1 failed, 7 skipped） |

**变异计数：10 条，捕获 10 条，漏掉 0 条。**

## P3 观察（不阻断）

1. **P3-1 · `preserveOffline` 宽匹配产物词（`project/run.js:605`）**：正则 `/离线|.../` 匹配到“做一个支持离线查看的宣传页”时也会跳过对写手指令「全程离线完成」的自动替换；正常需求不触发，且提示词与 `SKILL.md` 已正面引导写手按需搜索。
2. **P3-2 · 次要卡片展示细节（`leader.html:1279, 3091`、`index.html:3360`）**：各自独立模式折叠区用 `.textContent` 输出来源（纯文本未成 `<a>` 链接），负责人窗二期成员卡 `leaderMemberCardMeta` 未带 `draftSearchLine`（主窗统一确认卡 `index.html:3382` 已带）。
3. **P3-3 · 离线措辞变体（`project/run.js:617–618`）**：字符串替换覆盖 `(?:全程|全流程|完全)离线(?:完成|执行|开发)`；若模型写出「全程离线制作/实现」等其他近义词，主要依赖提示词与 `SKILL.md` 约束，按“粗心的正常 AI”威胁模型记 P3。
