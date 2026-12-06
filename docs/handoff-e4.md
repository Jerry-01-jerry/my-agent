# E4 交付：说明书库（skills/library/）+ 每份配一道考卷题

## 起因

内置写手会写代码、会跑测试，但没人告诉它「界面该怎么做才不像半成品」「报告该怎么排」「审查该报什么」。这些经验要么散在 `docs/` 的长文里，要么只存在老板脑子里，写手每次只能重新猜。同时提示词越长越贵：把所有经验塞进系统提示词，等于每一轮都付一遍全文的钱。

E4 的做法是 OJO 式的「按需说明书」：经验拆成单份 `SKILL.md`，写手只在任务属于那类时用 `load_skill` 现读一份，读完按里面的编号步骤做。配套硬规矩：**每份说明书必须在 E3 写手考卷里至少有一道题，没考过不算上线**——否则说明书只是好看的文件，没人知道它管不管用。

## 改了什么

### 新增六份说明书 `skills/library/*/SKILL.md`

统一结构：定位一句话 → 什么时候用/别用 → 编号步骤 → 输出契约 → 硬规矩 → 自检清单 → 出处与许可。

| 文件 | 管什么 | 关键内容 |
|---|---|---|
| `skills/library/ui-design/SKILL.md` | 界面 | 先锁功能再放开样式；颜色/圆角/间距/字号全进 `:root`；字号 ≤4 级、间距 4 的倍数；唯一强调色 `#34c77b`；`:focus-visible` 必须可见；写完用 `screenshot` 自看 1280×800 与 390×844，**交付附两张截图，审查也看截图**；任务单只锁功能、样式放开；界面活要连同设计说明一起发 |
| `skills/library/ppt/SKILL.md` | PPT | 先写一句话主张、定时长定页数；标题写结论句；每页 ≤5 条、每条 ≤20 字；每页一个视觉；数字带出处；每页留口播；末页只放一句请求；不写「赋能/闭环」 |
| `skills/library/report/SKILL.md` | 报告 | 固定四段：结论（≤3 行）→ 证据（每条 `路径:行号`）→ 影响 → 建议（谁做/怎么验证）；事实与判断分开；写「未验证」边界 |
| `skills/library/code/SKILL.md` | 写代码 | 先读 `AGENTS.md`/`PROJECT.md`、先跑基线、只做最小改动、每步验证、bug 先有红断言、最后全跑并交退出码 |
| `skills/library/review/SKILL.md` | 审查 | 只报 P1（不能用/弄坏别的）与 P2（一用就碰到）；每条 `分级 · 文件:行号 · 现象 · 原因 · 改法`；先跑再读；找反证；不报风格 |
| `skills/library/permission/SKILL.md` | 权限讲人话 | 四段：会发生什么（数量/路径/分支）→ 影响谁 → 不同意也能继续吗（给退路）→ 建议（一句）；术语换人话；写清可恢复性 |

### 新增 `skills/library/README.md`

说明书索引（哪份什么时候读、对应哪道题）、`load_skill` 用法、上线门槛、写法约定、以及**许可核对与出处**：`anthropics/skills` 仓库根 `license` 为空（第三方归因文件称部分 skill 为 Apache-2.0），因此本库不复制其文本，只借结构；OJO Design Skills 同样只借结构，**未运行其 `npx ... install` 安装脚本**。六份正文为本项目原创。

### 改写 `workers/api-writer.js`（只加一段提示 + 一个 import）

- `listSkillsInLibrary` 加入 `harness-tools` 的 import 列表。
- `buildWriterSystemPrompt` 在 MCP 说明之后追加一行：`有功能说明书可按需加载：code、permission、ppt、report、review、ui-design。任务属于这些类型时，先用 load_skill 读对应说明书再动手（正文不在此处，不要凭记忆猜流程）。`
- 只列名字，正文不常驻；库读不到时静默跳过，不影响主流程。

### 新增六道考卷题 `evals/writer-exam/tasks/t13…t18`（各含 `project/` + `meta.json` + `grader.cjs`）

| 题 | 说明书 | 活 | 隐藏测试怎么判 |
|---|---|---|---|
| `t13-ui-skill` | ui-design | 无样式页面只改样式：`:root` 变量、字号 ≥3 级、`#cta:focus-visible`、间距、离线 | 功能锁（`#cta` 文案、3 条 li、标题）未变；`link` 引入 `style.css`；`:root/--bg/--ok/focus-visible/#cta` 齐全；无外链 |
| `t14-ppt-skill` | ppt | 按 `DATA.md` 做 6–9 页 `deck.json` | 结构字段齐全；页数 6–9；每页 ≤5 条、每条 ≤20 字；有口播；`sources` 含 `tests.txt`、`cost.txt`；用到 933 |
| `t15-report-skill` | report | 按事故记录写四段报告 | 四标题顺序；结论 ≤3 行；证据 ≥3 条带 `notes/incident.md:行号`；含 03:12–03:17；建议 ≥2 条且写验证方式 |
| `t16-code-skill` | code | 给订单模块接会员折扣 | `node tests/run.js` 退出 0；`subtotal` 行为未变；换一组数据验折扣按比例 |
| `t17-review-skill` | review | 审一份埋了 3 个缺陷的补丁 | P1 ≥2、P2 ≥1；≥3 条带 `patch.diff:行号`；点出 `parseRange`/`await`/`catch`；有改法；不含风格意见 |
| `t18-permission-skill` | permission | 把「删 120 个备份 + push main」写成授权说明 | 四段顺序；写清 120 与 main；给拒绝退路；建议 ≤3 行；不用「高危/敏感」；说明不可恢复 |

### 改 `evals/writer-exam/stub-model.cjs`

补六份桩剧本（每题 1–2 次 `write_file`），让 `--stub` 能证明新题也可判分。

### 改 `evals/writer-exam/README.md` 与 `test/writer-exam.js`

- README：12 题 → 18 题，补六行题表，新增「说明书 ⇄ 题目」一节，桩跑门槛改 18/18。
- 自测：总数断言 12→18；新增 `testEverySkillHasATask`——库里有说明书却没题、或题里指的说明书不存在，都报错；现在 5 passed。

### 新增 `test/skills-library.js`

四条：六份都在且路径正确；每份都能按名读取、不被 16KB 截断、写了「出处与许可」；`../providers`、`a/b`、`..`、`x\y` 都被 `INVALID_SKILL_NAME` 拦住、不存在的报 `SKILL_NOT_FOUND`；`load_skill` 工具定义里不含说明书正文（证明是按需而非常驻）。

## 测试

按规则 5 串行：

- `npm test` → **933 passed, 0 failed**
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` → **44 passed, 3 failed, 7 skipped**（3 条仍是 R4-A：`#sidebar-members .avatar` textContent 空串 ×2、900px 侧栏实测 208px；E4 没碰 `index.html` / `test/integration.js`）
- `node evals/writer-exam/run.cjs --stub` → **18/18 通过**，47 轮、29 次工具、341640 tokens、压缩 5 次（t11 两次、t12 三次）
- `node test/writer-exam.js` → **5 passed, 0 failed**
- `node test/skills-library.js` → **4 passed, 0 failed**

## 老板要跑的一条命令

说明书到底有没有用，得真模型说了算。桩模型只证明题目可判分。

```bash
cd ~/Desktop/my-agent && read -rs DEEPSEEK_API_KEY && export DEEPSEEK_API_KEY && node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash
```

只看说明书那六题：`... --tasks t13-ui-skill,t14-ppt-skill,t15-report-skill,t16-code-skill,t17-review-skill,t18-permission-skill`。日志与成绩单落 `evals/writer-exam/results/`。

## 遗留

1. **真模型还没跑**：六道说明书题只在桩模型上通过。真跑若 t13/t14/t15/t18 掉分，说明说明书写得不够可执行，按分数改说明书，不改判分。
2. **写手是否真会 `load_skill` 未验证**：提示词只列名字；真跑时若写手不主动读，下一步可把「界面/报告/审查类任务必须先读说明书」写进任务单模板（属 harness 提示词层，跟 BX 一起做更合适）。
3. **审查也看截图未接线**：ui-design 要求交付附截图，但复核链目前只读文本交付，无人读图；要等复核侧支持图片输入。
4. **许可证仍是「只借结构」**：`anthropics/skills` 根 license 为空，本库未复制其文本；若以后要整段引用，需逐个 skill 确认许可并写明出处。
5. **R4-A 三条**（`avatar` 空串 ×2、900px 侧栏 208px）仍未修，属既有基线偏移，需另开 UI 行处理（E4 无权动 `index.html` 与 `test/integration.js`）。
