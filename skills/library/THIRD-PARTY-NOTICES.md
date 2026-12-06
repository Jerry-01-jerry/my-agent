# 第三方出处与许可（THIRD-PARTY NOTICES）

本目录记录 `skills/library/` 里改写自第三方公开说明书的段落。只改写了**做法与清单**，正文按本项目的工具名、交付格式与验收口径重新用中文写；没有整段复制原文，也没有执行对方任何脚本或安装命令。

## anthropics/skills（Apache-2.0）

| 来源路径 | 上游文件 | 落到本库 |
|---|---|---|
| https://github.com/anthropics/skills/tree/main/skills/pptx | `SKILL.md`、`LICENSE.txt` | `skills/library/ppt/SKILL.md` |
| https://github.com/anthropics/skills/tree/main/skills/frontend-design | `SKILL.md`、`LICENSE.txt` | `skills/library/ui-design/SKILL.md` |

- **许可核对（2026-12-04）**：两个 skill 目录各自带 `LICENSE.txt`，正文为 Apache License 2.0 全文（`pptx/LICENSE.txt` 含 APPENDIX 段，`frontend-design/LICENSE.txt` 少该段，正文其余一致）。仓库根目录没有统一 license 文件，因此按「每个 skill 目录自带许可」认定：**两份都是 Apache-2.0，可以改写，须保留许可与出处**。
- **许可全文副本**：`skills/library/THIRD-PARTY-LICENSES/anthropic-skills-Apache-2.0.txt`（取自 `pptx/LICENSE.txt`）。Apache-2.0 第 4(a) 条要求随分发附一份许可证副本，此文件即该副本。
- **版权人**：上游 `LICENSE.txt` 为 Apache-2.0 标准正文，未填写版权行；版权归 `anthropics/skills` 仓库各文件作者（Anthropic PBC 及其贡献者）。
- **改动说明（Apache-2.0 第 4(b) 条）**：
  - `ppt/SKILL.md`：保留「内容与流程 → 版式选择 → 设计规则 → 常见错误 → QA」的骨架；删去 pptxgenjs/python-pptx/LibreOffice/validate.py/slide_text.py 等本环境没有的实现细节；工具名改为内置写手的 `list_templates` / `create_pptx` / `screenshot` / `run_command`；页数、字数、`deck.json` 字段按 `evals/writer-exam/tasks/t14-ppt-skill/` 重写；新增一条可复制的 `node -e` 自动核对命令。
  - `ui-design/SKILL.md`：保留「做设计计划 → 对照任务单复审 → 写码 → 截图自评 → 克制删装饰」的流程、反模板判定与文案规矩；把「挑字体/配色」改成项目既定色板与 4 的倍数间距；输出契约、px 验收、`--ok` 等按 B8 口径保留。
- **未做的事**：未运行上游 `scripts/`、`pip install`、`npm install`；未复制上游图片、模板或代码。

## OJO Design Skills

`skills/library/` 的组织方式（定位 → 何时用 → 编号步骤 → 输出契约 → 反例 → 自检）参考 https://github.com/touchine-ojo/OJO-Design-Skills 的公开写法，只借结构，未复制文本，未运行其安装脚本。
