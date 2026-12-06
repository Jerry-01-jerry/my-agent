# E6 交付说明：把 Anthropic 官方说明书搬进库（PPT / 界面设计）

## 起因

老板 12-04 派 E6：从 `github.com/anthropics/skills` 取 `skills/pptx` 与 `skills/frontend-design` 两份官方说明书，先核协议，不是 MIT/Apache 就只学做法重写；把做法改写进现有 `skills/library` 的 `ppt/SKILL.md` 与 `ui-design/SKILL.md`，保留 B8 挪进去的规则、工具名换成内置写手的，**重点搬「做完渲染成图自己看、不对就改」和常见错误清单**，写明出处与许可；不跑对方安装脚本。完成标准：桩自证 + 给老板一句 DeepSeek 真跑 3 次的命令，平均分不低于 B8 的 17.33/18，目标 t13、t14 三次都过，`npm test` 全绿。

B8 留下的具体缺口就是这次要补的：t14 三次里两次栽在「要点超 20 字」——22 字的「npm test 结果 933 passed」、21 字的「47 与 7 见 tests.txt:18」，工具回了页号和实际字数，但模型 12 次工具用尽也没改完；t13 的界面能过，但样式偏模板化，B8 只是把 `--ok`、px 个数这类硬指标塞进去了，没有「先出设计计划、别做模板脸」的做法。Anthropic 这两份说明书恰好就是讲这两件事，所以搬的不是工具命令，是**自查流程与错误清单**。

## 改了什么

### 1. 协议先核（结论：可改写，须留声明）

- `skills/pptx`：`LICENSE.txt` 11357 B，Apache License 2.0 全文（含 APPENDIX）；`SKILL.md` 28365 B。
- `skills/frontend-design`：`LICENSE.txt` 10174 B，同为 Apache-2.0 正文（仅少 APPENDIX 段）；`SKILL.md` 9390 B。
- 两份都是 Apache-2.0，按 4(b) 要求：改动处写明、保留版权与许可声明、不暗示原作者背书。上游 `LICENSE` 未填版权行（`Copyright [yyyy] [name of copyright owner]` 仍是模板），版权归仓库作者，交付里如实写明这一点。
- 新增 `skills/library/THIRD-PARTY-NOTICES.md`：两处来源路径、许可核对结论、改动说明、未运行对方脚本（`pip`/`npm`/`python scripts/*.py` 一条没跑）。

### 2. `skills/library/ppt/SKILL.md`（现 9351 B）

保留 B8 的 `deck.json` 契约、页数 6–9、封面 ≤2 条、每条 ≤20 字、自检清单与 2 轮上限，新增：

- **三条铁律**：内容先于版式 / 版式交给模板 / 做完自己看。
- **版式与字数配额表**：按 `create_pptx` 的 7 种 `layout` 分别给标题、正文、标签的字数上限（模板字号固定，`toolbox/pptx.js` 没有 autofit，溢出只能删字）。
- **设计五条**：一页一个视觉、主色六七成、字号对比、同类型页一致、留白。
- **常见错误 15 条**：连页同版式、标题带句号、正文居中、标题下装饰线与卡片侧条、默认蓝米底、字号对比不足、间距随意、只精修一页、纯文字页、低对比、溢出、图表标签不一致、数字无出处（29.96 写成 30）、占位残留、封面 3 条与讲稿搬进 slide。
- **做完自己看（4 步）**：① 有 `.pptx` → 核 `slideCount` + `node -e` 认文件头 PK 且包内 slide 页数与 `deck.json` 一致（不按文件大小）；② 有 HTML 预览 → `screenshot` 1280×720 按错误清单看；③ 只有 `deck.json` → 跑自动核对；④ 只重看改动页，2 轮后写清差在哪。
- **自动核对（复制即用）**：一条 `node -e "…"`，直接读 `./deck.json` 查页数 6–9、封面 ≤2、每页 ≤5、每条 ≤20 字（**报页号 + 实际字数**）、标题不带句号、`note`/`visual` 非空、`sources` ≥3 且含 `tests.txt`/`cost.txt`、占位词残留；输出 `ok` 或「问题：…」，不符 `exit 1`。这条直接用 `run_command` 跑，绕开写手「自己数不清字数」的老毛病。
- 工具段落写明：`list_templates(kind:ppt)` → `create_pptx` → `screenshot`（只认 HTML）/`run_command`/`read_file`；明确 `screenshot` 不能直接看 `.pptx`。

### 3. `skills/library/ui-design/SKILL.md`（现 8381 B）

保留 B8 的全部硬指标（`:root` 六变量、`--ok:#34c77b`、`font-size` ≥3 处具体 px、`margin/padding/gap` ≥3 处具体 px、功能锁、无外链、色板与阶梯 40/22/15/12.5、间距 4 的倍数），新增：

- **四拍流程**：设计计划 → 对照任务单复审 → 写码 → 截图自评再改。
- **5 行设计计划**写进 `style.css` 顶部注释（主题一句 / 4–6 个 hex 与角色 / 1–2 个字体族 / 一行版式骨架 / 一条原则），复审问题是「换个主题这套计划还成立吗」——成立就是模板，重做。
- **反模板清单 8 条**：同款圆角卡 + 同层灰阴影、标题下强调线/卡片侧条、渐变光晕与点阵底纹、全大写大字距小标签、「A · B · C」元信息、每块淡入上移与卡片 hover、三段式营销落地页、浅灰小字压浅底凑高级感。任务单点名时照任务单。
- **结构/动效/文案**：编号只给真序列；一次编排好的入场 120–220 ms、位移 ≤8 px、尊重 `prefers-reduced-motion`；按钮说清动作且全流程同名；错误说原因与下一步不道歉；空状态给动作；克制（Chanel 法则：出门前摘掉一件）。
- **截图自评（最多 2 轮）**三问：第一眼看到什么 / 哪里挤哪里空 / 哪里淡到看不见；外加 CSS 优先级坑（`.section` 与元素选择器互相抵消）。

### 4. 许可副本与索引

- 新增 `skills/library/THIRD-PARTY-LICENSES/anthropic-skills-Apache-2.0.txt`（Apache 2.0 全文，11357 B）。
- `skills/library/README.md` 的「出处与许可」四段更新：许可复核日期 2026-12-04、两份按 Apache-2.0 改写并留 NOTICE/LICENSE、其余四份原创、未运行对方安装脚本。

### 5. 为什么没加考卷第 19 题

老板的完成标准锁死「平均 ≥17.33/18、t13、t14 三次都过」，加新题会让平均分不可比；且 `test/writer-exam.js` 的 `testStubRunsWholeExam` 硬断言 `total === 18`。每份说明书本来就有 t13/t14 在考，新做法直接进这两题的口径，比另开一题更能证明「搬进来的东西有用」。

## 验证（全部实跑）

按 BOARD 规则 5 串行跑；本机 shell 已设 `ELECTRON_RUN_AS_NODE=1`，集成测试需 `env -u` 才起得来 Electron。

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 新增专项 | `node test/e6-skill-library.js` | **6 passed, 0 failed** |
| 说明书库 | `node test/skills-library.js` | 4 passed, 0 failed |
| 考卷自测 | `node test/writer-exam.js` | 6 passed, 0 failed |
| 桩自证（两题） | `node evals/writer-exam/run.cjs --stub --tasks t13-ui-skill,t14-ppt-skill` | 2/2 通过（t13 3 轮/2 工具，t14 2 轮/1 工具） |
| 桩自证（全卷） | `node evals/writer-exam/run.cjs --stub` | **18/18 通过**，48 轮、30 工具、351360 tokens、压缩 3 次（`evals/writer-exam/results/stub-stub-writer-2026-12-04T03-18-14-281Z.json`） |
| 单元 | `npm test` | **933 passed, 0 failed** |
| 集成 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **47 passed, 0 failed, 7 skipped** |

`test/e6-skill-library.js` 是行为测试，不只是字符串 grep：

1. 两份说明书仍守 B8 验收口径（`deck.json`/`≤ 20 字`/`6–9`/`:root`/`--ok`/`#34c77b`/`:focus-visible`/px）；
2. 新做法与真实工具名都在文里（`list_templates`/`create_pptx`/`screenshot`/`run_command`/设计计划/反模板清单/截图自评）；
3. **从 `ppt/SKILL.md` 里抠出那条 `node -e` 命令**，用 `project/test-runner.js` 的 `parseTestCommand` 解析（证明能过 `run_command` 的分词白名单），再 `spawn` 到临时目录：合规 deck 输出 `ok` + exit 0；把 B8 里 t14 两次失败的形态灌进去（22 字要点 + 封面 3 条）→ exit 1，且打印「22 字」「P1 封面要点 3 条」；
4. 许可与出处齐全、NOTICE 列两处来源与改动说明、LICENSE 含 Apache License/Version 2.0；
5. 没搬上游运行时（`python-pptx`/`python scripts/`/`slide_text.py`/`validate.py`/`pptxgenjs`）；
6. 两份都 ≤16 KB（`load_skill` 的 `MAX_SKILL_BYTES` 截断线）。

## 给老板的真跑命令（一次跑 3 遍）

本 shell 没有 `DEEPSEEK_API_KEY`，真跑请在你终端执行这一句（key 走产品正常读法，不用重输）：

```bash
cd ~/Desktop/my-agent && set -a; . ./.env; set +a; for i in 1 2 3; do env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash | tail -26; done
```

看三张成绩单的「总分」与 t13/t14 两行：目标平均 ≥17.33/18，t13、t14 三次都过。只看两题的话：

```bash
cd ~/Desktop/my-agent && set -a; . ./.env; set +a; for i in 1 2 3; do env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash --tasks t13-ui-skill,t14-ppt-skill | tail -12; done
```

## 遗留与风险（照实写）

- **t14 的 20 字上限现在有机器兜底**：说明书给了 `run_command` 一条命令，模型不用自己数字数；但它得愿意跑。若真跑仍超字，下一步该在 `collectContentHints` 里对 `deck.json` 写入时直接回字数超限提示（属 B 线文件，本行不动）。
- **说明书变长**：ppt 9351 B、ui 8381 B，仍在 16 KB 内；t14 的 200k / t13 的 260k token 预算足够（桩跑全卷 351k 是 18 题合计）。
- **没有视觉渲染工具**：`screenshot` 只认 HTML，`.pptx` 只能核页数与文件头；「渲染成图自己看」在只有 `deck.json` 的路径上退化为数字核对 + 自动核对，说明书里已写清这个边界，没有假装能看图。
- **许可**：上游 `LICENSE` 版权行是未填模板，NOTICE 里写明版权归仓库作者、我方只按 Apache-2.0 改写并保留声明；若后续要把大段原文贴进产品，仍需补一份完整的 NOTICE 分发说明。
- 未跑任何 git 命令（BOARD 规则 8）；未改 `evals/writer-exam/tasks/` 下任何旧题。
