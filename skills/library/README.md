# 说明书库（skills/library/）

按需加载的功能说明书。内置写手和负责人通过 `load_skill` 工具按名字读取**单份**说明书——不常驻提示词，不用就不占上下文。

## 有哪些

| 说明书 | 什么时候读 | 考卷里对应的题 |
|---|---|---|
| [ui-design](ui-design/SKILL.md) | 改样式、配色、间距、排版、按钮、空状态、暗色界面；用户说「太丑」「不像成品」 | `t13-ui-skill` |
| [ppt](ppt/SKILL.md) | 做 PPT / 汇报 / 路演 / 答辩稿；要把材料压成几页给人看 | `t14-ppt-skill` |
| [report](report/SKILL.md) | 报告 / 分析 / 复盘 / 事故说明 / 验收记录 / 调研结论 | `t15-report-skill` |
| [code](code/SKILL.md) | 加功能、修 bug、重构、补测试、从空目录起小工具 | `t16-code-skill` |
| [review](review/SKILL.md) | 审查 / 复核 / 验收 / 挑毛病 / 按验收 ID 取证 | `t17-review-skill` |
| [permission](permission/SKILL.md) | 写授权卡说明、把技术动作翻成人话、回答「这是什么意思」 | `t18-permission-skill` |

## 怎么用

写手/负责人在任务开始时调一次：

```json
{ "name": "load_skill", "arguments": { "name": "ui-design" } }
```

不带 `name` 或 `list: true` 会返回全部可用说明书的清单（名字 + 首行标题）。读到的内容只对本次任务生效，下一次任务要重新读。

## 上线门槛：没考过不算上线

每份说明书必须在写手考卷（`evals/writer-exam/`）里配至少 1 道题，题目的 `meta.json` 用 `skill` 字段指回说明书名：

```json
{ "id": "t13-ui-skill", "skill": "ui-design", ... }
```

`node test/writer-exam.js` 会同时检查两件事：库里有说明书却没有题、题里指的说明书不存在——任何一边缺失都会失败。改说明书后先跑：

```bash
node evals/writer-exam/run.cjs --stub --tasks t13-ui-skill   # 桩模型自证该题仍可判分
node test/writer-exam.js                                     # 5 passed
node test/skills-library.js                                  # 4 passed
```

真跑打分（key 只从环境变量读）：

```bash
cd ~/Desktop/my-agent && read -rs DEEPSEEK_API_KEY && export DEEPSEEK_API_KEY && node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash
```

## 写法约定

1. 定位一句话，说清「什么时候用 / 什么时候别用」。
2. 编号步骤，按真实顺序写，不写原则口号。
3. **输出契约**：必须交出什么、字段长什么样。
4. **硬规矩**：最容易犯的错，写成「不要……」。
5. 自检清单用勾选框，每条能机械判断。
6. 结尾必须有 `## 出处与许可`：写了出处、许可、以及「只借结构未复制文本 / 未运行安装脚本」。
7. 单份 ≤ 16KB（`load_skill` 超过会截断）。

## 出处与许可

- 组织方式（定位 → 何时用 → 编号步骤 → 输出契约 → 反例 → 自检 → 出处）借鉴 OJO Design Skills（https://github.com/touchine-ojo/OJO-Design-Skills）与 Anthropic 公开 Agent Skills（https://github.com/anthropics/skills）的写法。
- `anthropics/skills` 的许可复核（2026-12-04，线 E6）：仓库根仍无统一 license，但两个 skill 目录各自带 `LICENSE.txt` —— `skills/pptx/LICENSE.txt` 与 `skills/frontend-design/LICENSE.txt` 都是 Apache License 2.0 正文（前者含 APPENDIX 段）。据此 `ppt` 与 `ui-design` 两份说明书按 Apache-2.0 改写，保留出处与改动说明；许可全文副本在 [THIRD-PARTY-LICENSES/anthropic-skills-Apache-2.0.txt](THIRD-PARTY-LICENSES/anthropic-skills-Apache-2.0.txt)，来源、版权与逐条改动见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
- 其余四份（`report` / `code` / `review` / `permission`）正文为本项目原创，设计取值来自 `docs/ui-mockups/design-system.html`，报告体例对齐 `docs/handoff-*.md`，审查口径对齐 `tasks/BOARD.md` 规则 12。两份改写的说明书正文同样是中文重写，未整段复制上游文本。
- 未运行任何第三方安装脚本或上游 `scripts/`（OJO 的 `npx ... install`、Anthropic 的 `pip install` / `python scripts/*.py` 一律不执行）。
