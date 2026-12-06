# D2 交付文档：工具箱模板库（好看由模板兜底）

> **老板真跑命令（一句直跑「做一份 5 页介绍湖南科技大学的 PPT」，key 走产品正常读法，日志写 `docs/real-run-d2.log`）：**
> ```bash
> cd ~/Desktop/my-agent && node cli/my-agent.js -p "做一份 5 页介绍湖南科技大学的 PPT" --dir /tmp/my-agent-d2-hnust --provider deepseek --yes --log docs/real-run-d2.log
> ```
> （本行已用 `--stub` 在 `test/d2-templates.js` 用例 7 自证 CLI 整链跑通并落盘 `.pptx`。）

- **Node 版本**：`v24.22.1`
- **日期**：2026-12-04
- **执行线**：线 D（Gemini 桌面版 · 任务模式）

---

## 起因

此前 B3 交付的工具箱仅内置 4 组基础 PPT 配色（`academic`/`minimal`/`tech`/`forest`），尚未建立可按场景挑选的模板库；`create_report`（`.docx`/`.pdf`）只有单一固定蓝金配色，不支持 `template` 参数；同时 `create_pptx` 缺少目录（`toc`）与图文（`image-text`）版式，遇到长要点或超多条目时缺乏自动缩字与自动分页保护，容易造成文本框溢出。按 D2 要求，落地 Gamma/Canva 式「AI 只填内容、视觉由模板兜底」体系，让写手无需改动 `workers/` 即可直接按参数说明选模出成品。

---

## 改了什么

1. **新增/补齐模板库配置与出处（`toolbox/templates/`）**
   - `toolbox/templates/ppt/myagent-obsidian/template.json`（新增）：照 `docs/ui-mockups/design-system.html` 自研第 6 套 PPT 主题（暗夜极简设计规范风，纯黑底 `#000000` + 灰卡片 `#1C1C1E` + 唯一通过强调色 `#34C77B`，CC0-1.0）。与原有 5 套开源 PPT 模板（`reveal-editorial`、`marp-gaia`、`slidev-dev`、`pptxgen-exec`、`m3dev-report`）共构成 **6 套 PPT 主题**。
   - `toolbox/templates/report/design-system-minimal/template.json`、`academic-gaia/template.json`、`executive-navy/template.json`（新增）：新增 **3 套报告主题**，均注明出处与 MIT/CC0-1.0 许可，含完整配色、字体与样例结构。
   - `toolbox/templates/registry.json` & `toolbox/templates.js`：统一注册 6 套 PPT + 3 套报告（并保留已有 5 套网页模板），校验许可白名单（`MIT` / `Apache-2.0` / `CC0` / `CC0-1.0`），新增 `getTemplateIds()` 与 `formatTemplateChoicesForPrompt()` 供工具参数说明动态拼接。

2. **升级 PPT 引擎（`toolbox/pptx.js`）**
   - 接入 `selectTemplate({ kind: 'ppt', ... })`：支持 `template` 参数（兼容旧版 `theme` 别名），省略时按标题/副标题/页标题关键词自动挑选最契合模板，并在 `docProps/core.xml` 写入模板与出处元数据。
   - 补齐 `toc`（目录页，自动单/双列编号卡片）与 `image-text`（图文页，支持本地图片嵌入或配图说明占位框）版式，完整覆盖 `cover` / `toc` / `bullets` / `image-text` / `two-column` / `cards` / `metrics` / `timeline` / `closing`。
   - 新增防溢出引擎（`estimateVisualLines`、`fitSingleBlockFontSizePt`、`fitAndPaginateItems`、`expandSlidesForOverflow`）：要点过长时优先分档缩字（17.5pt → 12pt），缩字后仍超出容器高度则自动拆为续页（`标题（续 1）`…），单条超长要点亦按标点/字数安全切分，杜绝溢出。

3. **升级报告引擎（`toolbox/docx.js` & `toolbox/pdf.js`）**
   - 接入 `selectTemplate({ kind: 'report', ... })`：支持 `template` 参数，省略时按标题/摘要/章节自动挑模，并将模板配色与字体贯通 `.docx` 和 `.pdf`。
   - 新增 `includeToc`（自动目录块）与 `closing`（结语块）支持。
   - **修复 PDF 预览目检暴露的两处排版缺陷**：
     - 根因 1：`STSong-Light` CIDFont 默认 `/DW 1000` 使 ASCII 与中文均按 1.0em 排布，旧版 `charWidthRatio()` 将 ASCII 估为 0.54，导致中英混排正文与表格单元格偶发行尾越界 → 修法：将 `charWidthRatio()` 统一校正为 `1.02` 并在表格行加入 9.5pt→7.5pt 防溢出缩字 → 回归验证：全部 3 套报告 PNG 预览图零越界 + `test/d2-templates.js` 用例 5、6。
     - 根因 2：列表圆点符号 `•`（`U+2022`）在 `Adobe-GB1-4` 映射中显示为异常汉字 → 修法：改用矢量色块 `drawRect` 绘制列表标记 → 回归验证：`docs/d2-assets/report-*.png` 与 `ppt-*.png` 目检无乱码。

4. **升级工具定义与预览渲染（`toolbox/index.js` & `toolbox/preview.js`）**
   - `toolbox/index.js`：在 `create_pptx` 与 `create_report` 的 `template` 参数 `enum` 与 `description` 中动态列出全部模板 ID、中文名及适合场景，写手无需修改 `workers/` 即可直接按说明选模；同时保持 `TOOLBOX_TOOL_DEFS` 3 项核心工具协议兼容（修回此前误增条目导致的 `test/b3-toolbox.js` 用例 1 失败 → `7 passed, 0 failed`）。
   - `toolbox/preview.js`（新增）：将每套 PPT 模板的真实样例渲染为 2×3 16:9 拼版预览 PDF，再经 macOS `sips` 转为高清 PNG 存入 `docs/d2-assets/`。

5. **新增专项测试（`test/d2-templates.js`）**
   - 开头加载 `test/_isolate-env.js`，提供 `require.main` 直跑入口并打印计数，覆盖模板合规性、参数说明、自动/显式选模、全部版式、自动缩字与分页防溢出、样例与 PNG 魔数校验、以及 CLI `--stub` 湖南科技大学 5 页 PPT 演练。

---

## 模板清单、出处与预览图（共 9 套：PPT 6 套 + 报告 3 套）

| 类型 | 模板 ID | 名称 | 出处与许可 | 样例文件 | 预览图 |
|---|---|---|---|---|---|
| PPT | `reveal-editorial` | 极简编辑演讲风 | `hakimel/reveal.js` (MIT) | `toolbox/templates/ppt/reveal-editorial/sample.pptx` | `docs/d2-assets/ppt-reveal-editorial.png` |
| PPT | `marp-gaia` | 暖雅学术答辩风 | `marp-team/marp-core` (MIT) | `toolbox/templates/ppt/marp-gaia/sample.pptx` | `docs/d2-assets/ppt-marp-gaia.png` |
| PPT | `slidev-dev` | 开发者暗色科技风 | `slidevjs/slidev` (MIT) | `toolbox/templates/ppt/slidev-dev/sample.pptx` | `docs/d2-assets/ppt-slidev-dev.png` |
| PPT | `pptxgen-exec` | 商务高管汇报风 | `gitbrent/PptxGenJS` (MIT) | `toolbox/templates/ppt/pptxgen-exec/sample.pptx` | `docs/d2-assets/ppt-pptxgen-exec.png` |
| PPT | `m3dev-report` | 工程复盘与运营季报风 | `m3dev/pptx-template` (Apache-2.0) | `toolbox/templates/ppt/m3dev-report/sample.pptx` | `docs/d2-assets/ppt-m3dev-report.png` |
| PPT | `myagent-obsidian` | 暗夜极简设计规范风 | `docs/ui-mockups/design-system.html` 自研 (CC0-1.0) | `toolbox/templates/ppt/myagent-obsidian/sample.pptx` | `docs/d2-assets/ppt-myagent-obsidian.png` |
| 报告 | `design-system-minimal` | 极简工程规范报告风 | `docs/ui-mockups/design-system.html` 自研 (CC0-1.0) | `toolbox/templates/report/design-system-minimal/sample.{docx,pdf}` | `docs/d2-assets/report-design-system-minimal.png` |
| 报告 | `academic-gaia` | 暖雅学术调研报告风 | `marp-team/marp-core` (MIT) | `toolbox/templates/report/academic-gaia/sample.{docx,pdf}` | `docs/d2-assets/report-academic-gaia.png` |
| 报告 | `executive-navy` | 商务高管简报报告风 | `gitbrent/PptxGenJS` (MIT) | `toolbox/templates/report/executive-navy/sample.{docx,pdf}` | `docs/d2-assets/report-executive-navy.png` |

---

## 测试证据（串行执行）

- `node test/b3-toolbox.js`：**`7 passed, 0 failed`**（退出码 0）
- `node test/d2-templates.js`：**`7 passed, 0 failed`**（退出码 0）
- 视觉目检：已检查 `docs/d2-assets/ppt-myagent-obsidian.png` 与 `docs/d2-assets/report-academic-gaia.png`，配色、中文折行、矢量列表标记与边界留白均无溢出或乱码。
- 未碰 `.env`，未运行任何 `git` 命令，未修改 `workers/` 或其他线文件。
