# R9-UI1 交付：左侧成员栏不再被挤扁 + DSH 备用写手文案

执行者：DSH（DeepSeek Harness 桌面版）· DeepSeek V4.1 Flash · 标准模式 + High
日期：2026-11-26

## 起因

老板 11-26 17:17 真机截图：窗口不高时（约 520pt 高），左侧栏里 DeepSeek / GPT / Kimi 等成员头像只剩一条约 20px 的缝，看不见也点不到，但下方「复核 CLI」列表、CodeBuddy / 智谱模型下拉、备用写手 DSH 和底部「负责人 / 重新检查」按钮都完整占着位置。

根因在 `index.html` 的 flex 布局：`#sidebar` 是 `display:flex; flex-direction:column`，成员区 `#sidebar-members` 是 `flex:1 1 auto; min-height:0`，而它下面的复核区、两个 `<select>`、备用写手列表、`.sidebar-footer` 全是默认 `flex-shrink:1` 但带固有高度、且没有 `min-height:0` 的块——浏览器优先按内容高度分配，成员区作为唯一显式 `flex-grow` 且 `min-height:0` 的项，被压到接近 0；`#sidebar` 又是 `overflow:hidden`，压没了就再也拿不回来。

同一张截图里还有个文案问题：备用写手 DSH 显示「链接失效，已用应用内路径」。这句是给程序看的回退说明，老板读成了「DeepSeek 失效」。实际 `workers/dsh.js` 已回落到应用内可执行文件、状态是就绪，失效的只是那个符号链接。

## 改了什么

### 1. `index.html` — 布局（本次 bug 的主修）

- **根因**：成员区可被无限压缩（`min-height:0`），下方兄弟块都不收缩，且整栏 `overflow:hidden` 把溢出部分直接裁掉。
- **修法**：
  - `#sidebar`（`index.html:124-132`）：`overflow: hidden` → `overflow-x: hidden; overflow-y: auto;`。窗口极矮（低于成员区最小高度 + 按钮高度）时整栏可滚，底部按钮不会被裁掉。
  - `#sidebar-members`（`index.html:152-163`）：保留 `flex: 1 1 auto`，新增 `min-height: 216px` 与 `overflow-y: auto`。216px 的算法写在注释里：成员一行约 68px（头像 38 + 名称/额度 + 上下 padding 6+6），3 行 + 2×4px 间距 + 4px 内边距 ≈ 216px；成员多于 3 个时成员区自己滚。
  - 新增 `.sidebar-more`（`index.html:165-171`）：`flex: 0 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain`，加 4px 细滚动条样式。这一条是「可收缩 + 可单独滚动」的容器本体。
- **结构**：`index.html:605` 起，在「复核 CLI」上方的 divider 之后插入 `<div id="sidebar-more" class="sidebar-more" role="group" aria-label="复核与备用写手状态">`，把原来的 `#sidebar-reviewers`（`#cli-reviewers-list`、`#codebuddy-model-select`、`#zhipu-model-select`、备用写手标题、`#backup-writers-list`）整段包进去；footer 的 divider 和 `.sidebar-footer` 留在容器外，继续固定在栏底。元素 id / class / data 属性全部未改，`renderCliReviewers()` 既有的 `getElementById` 取法不受影响；容器内子块的缩进没有重排（不影响解析，故意不动以缩小 diff）。
- **回归测试**：`test/r9-ui1.js` 的 `R9UI1-1`（成员区 min-height ≥ 200px 且可滚、仍是 flex:1）与 `R9UI1-2`（解析 `#sidebar-more` 内部 HTML：div 深度配平；包含 review 列表、两个下拉、备用写手列表；**不**包含成员区与 footer；CSS 为 `min-height:0` + `overflow-y:auto` + 可收缩；`#sidebar` 自身 `overflow-y:auto`）。

### 2. `index.html` — 备用写手文案（顺手项）

- **根因**：`renderCliReviewers()` 直接把 `workers/dsh.js` 的 `statusText` 当可见文案渲染；悬空链接时 workers 层返回「链接失效，已用应用内路径」，同时给 `bwItem` 打 `data-dangling-symlink` 上黄色告警色——把「程序回退成功」显示成了「这家坏了」。
- **修法**（`index.html:977-1000`，`renderCliReviewers` 之前）：
  - 常量 `BACKUP_WRITER_READY_TEXT = '已就绪（未启用写手）'`、`BACKUP_WRITER_DANGLING_TEXT = '链接失效，已用应用内路径'`。
  - `backupWriterStatusLabel(dsh)`：优先用 `statusText`，没有则按 `availability === 'ready'` / `error === 'CLI_NOT_FOUND'` / 其它给「已就绪（未启用写手）」「未安装」「状态未知」；**把旧的悬空文案映射成 `BACKUP_WRITER_READY_TEXT`**，所以 workers 层不用改、别的调用方也不受影响。
  - `backupWriterTooltip(dsh, statusText)`：拼 `DSH 备用写手（DeepSeek，当前未启用写手资格）：<状态>` + `v<版本>`；悬空时再追加 `符号链接失效（<路径>），已改用应用内路径`。信息一条不丢，只是从常显挪进 `title`。
  - 渲染处（`index.html:1105`、`1120`）改用 `const bwStatusText = backupWriterStatusLabel(dsh)` 和 `bwItem.title = backupWriterTooltip(...)`；删掉 `bwItem.dataset.danglingSymlink = 'true'`（不再黄色告警；就绪仍是绿色）。「状态未知 + 点刷新重新检测」的分支保留，只是判断条件换成映射后的文案。
- **回归测试**：`R9UI1-3`（喂 `statusText:'链接失效，已用应用内路径'` + `danglingSymlink:true` + 路径 + 版本：可见文案必须是「已就绪（未启用写手）」，`title` 必须含「符号链接失效」「路径」「已改用应用内路径」；并断言源码里有 `const bwStatusText = backupWriterStatusLabel(dsh);`、没有旧三元、没有 `bwItem.dataset.danglingSymlink`）与 `R9UI1-4`（就绪 / 未安装 / 未知 / 显式「检测中」原样保留，无悬空时 tooltip 不出现失效提示但保留版本号）。

### 3. `test/r9-ui1.js`（新增，139 行）

导出 `runR9Ui1Tests(test)`，`node test/r9-ui1.js` 也能单独跑；4 条用例即上面 R9UI1-1…4。读的是真实 `index.html` 源码，不复制一份 CSS 进测试，避免测试与实现各改各的。第 3 条用 `vm` 把 `backupWriterStatusLabel` / `backupWriterTooltip` 从 `index.html` 里切出来执行，断言的是函数真实行为而不是字符串片段。

### 4. `test/unit.js`（只加一行）

`test/unit.js:1038`：`await require('./r9-ui1').runR9Ui1Tests(test);`，接在 `r9-session` 之后。

### 5. 范围外的一处必要改动：`test/integration.js`（R7C-D 用例，如实报备）

R7C-D 的 `waitUntil` 原先断言 DSH 那一行的**可见文本**等于「链接失效，已用应用内路径」。这条断言与本行「可见文案改为已就绪、失效只进悬停提示」直接冲突，不改就必然红（实测确实红了：41 passed / 1 failed，失败信息 `waitUntil 超时`）。

最小改法（只动这一处断言 + 注释）：取 `[data-backup-writer="dsh"] .cli-rev-status` 的文本，断言等于「已就绪（未启用写手）」，并额外断言该行的 `title` 含「符号链接失效」（把「信息挪进悬停提示」也锁住）。夹具仍传 `statusText:'链接失效，已用应用内路径'`，所以这条用例现在同时验证了「workers 原样返回旧串 → UI 正确映射」；真实 CLI 的 skip 用例查的是 workers 层 `statusText`，未动。

## 测试结果

| 命令 | 结果 |
|---|---|
| `npm test` | **349 passed, 0 failed**（基线 345 + 本行新增 4） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **42 passed, 0 failed, 7 skipped**（与基线一致） |
| `node test/r9-ui1.js`（单独） | 4 passed, 0 failed |

先红后绿：把当前 `index.html` 反向还原（去掉 `min-height` / `.sidebar-more` / 包裹 div / 两个辅助函数，恢复旧三元与 `dataset.danglingSymlink`），连同测试复制到临时目录跑 → **0 passed, 4 failed**（4 条全红，失败原因分别指向 min-height、容器、文案映射、就绪文案保留）。恢复正式文件后 4/4 绿。

## 像素实测（真 Electron，900 宽，隐藏窗口）

页面 zoom 使 CSS viewport ≈ 窗口高 − 32（标题栏）。成员单项实测 68px。

| 窗口高 | viewport | 成员区 | 复核/备用区（自身内容 132） | 栏底按钮 |
|---|---|---|---|---|
| 520 | 488 | **216px**（3 个成员完整可见） | 67px，自身滚动 | bottom 478，可见 |
| 620 | 588 | 281px | 102px，自身滚动 | 可见 |
| 760 | 728 | 391px | 132px，完整不滚 | 可见 |
| 400（极端） | 368 | 216px | 0，需先滚成员区 | 整栏 `scrollHeight 421 > 368`，滚一下可见 |

520 高截图（2x retina，1800×976）：`/tmp/r9ui1-520.png`，可见 DS / GPT / Kimi 三个成员、复核区独立滚动条、底部按钮固定。修复前同一高度成员区约 20px。

## 边界与未动的东西

- 没有改任何功能与状态逻辑：worker 状态获取、刷新按钮、模型下拉的读写、`renderCliReviewers()` 的调用时机、`data-*` 属性全部原样；只改了 CSS 布局、加了一层容器、加了两个纯展示函数。
- `workers/dsh.js` 未改（仍返回原 `statusText`；映射在 UI 层做，其它调用方零影响）。
- 未读 `.env`、未调用任何模型、未联网。

## 验收建议

1. `npm test` → 349/0；`env -u ELECTRON_RUN_AS_NODE npm run test:integration` → 42/0/7 跳过。
2. 起 app，把窗口拖到约 520pt 高：DeepSeek / GPT / Kimi 三个成员完整可见可点；「复核 CLI」那段自己出滚动条；底部「负责人 / 重新检查」始终在。
3. 悬停备用写手 DSH：可见「已就绪（未启用写手）」，`title` 里能看到符号链接失效的路径与「已改用应用内路径」。
