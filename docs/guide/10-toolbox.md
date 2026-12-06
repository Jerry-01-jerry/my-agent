# 工具箱：做 PPT / 报告 / 图片

**一句话**：工具箱是三个「出成品文件」的工具——生成 `.pptx` 演示文稿、生成 `.docx`/`.pdf` 报告、生成配图。它们写文件的位置还是写手那份私有副本，不会乱放。

**依据**：B3 交付（`toolbox/` 目录）与 `workers/`、`main.js` 的接线现状；核对日期 2026-12-03。

---

## 1. 三个工具能出什么

| 工具名 | 出什么 | 关键参数 | 现状 |
| --- | --- | --- | --- |
| `create_pptx` | 16:9 的 `.pptx`，PowerPoint / Keynote / WPS 都能开 | `path`、`slides[]`（每页 `layout` + `title` + 内容）、`theme` | 模块已交付，界面未接 ⏳ |
| `create_report` | `.docx`、`.pdf` 或两者 | `path`、`title`、`format`（`docx`/`pdf`/`both`）、`markdown` 或 `sections[]` | 模块已交付，界面未接 ⏳ |
| `generate_image` | `.png` 配图（走智谱文生图） | `path`、`prompt`、`tier`（`free`/`paid`）、`size` | 模块已交付，界面未接 ⏳ |

细节：

- **PPT** 支持 4 个主题（`academic` 学术、`minimal` 极简、`tech` 科技、`forest` 森林）和 7 种版式（`cover` 封面、`bullets` 要点、`two-column` 双栏、`cards` 卡片、`metrics` 指标、`timeline` 时间轴、`closing` 封底），还能写**演讲者备注**（`notes`）和内嵌副本里的图片（`imagePath`）。
- **报告** 中文原生支持：多级标题、摘要、列表、表格、引用、代码块都在；`markdown` 直接传整段 Markdown 也行，省得自己拼结构。
- **图片** 默认用免费模型 `cogview-3-flash` 出草稿。

---

## 2. 现在怎么用（三条路）

### 路一：先看现成样本，确认长什么样

```bash
cd ~/Desktop/my-agent
open toolbox/samples/hnust-intro-5pages.pptx
```

这是 5 页的样例（学校介绍那种），配色和版式就是 `academic` 主题出来的效果。看满意了再自己生成。

### 路二：编程调用（现在唯一能真跑的路）

```js
// demo-pptx.js —— 放在 ~/Desktop/my-agent 下，node demo-pptx.js
const { createToolboxExecutor } = require('./toolbox');

(async () => {
  const box = createToolboxExecutor({
    sandboxRealPath: '/Users/你/Desktop/demo-project', // 产物落在这份副本里
    mode: 'workspace-write',
    allowedPaths: [],          // 空数组 = 不额外限制
  });
  const res = await box.executeTool('create_pptx', {
    path: 'out/intro.pptx',
    title: '我的第一个项目',
    theme: 'tech',
    slides: [
      { layout: 'cover', title: '我的第一个项目', subtitle: '用 AI 协作做完的' },
      { layout: 'bullets', title: '做了什么', bullets: ['一句话目标', '负责人拆活', '写手改文件', '测试员验', '复核挑错'] },
      { layout: 'closing', title: '谢谢' },
    ],
  });
  console.log(res.ok ? res.path : res.error);
})();
```

报告同理，把工具名换成 `create_report`：

```js
await box.executeTool('create_report', {
  path: 'out/report.docx',
  title: '项目小结',
  format: 'both',          // docx + pdf 一起出
  markdown: '## 结论\n\n做完了。\n\n## 证据\n\n- npm test 933 通过',
});
```

生成图片：

```js
await box.executeTool('generate_image', {
  path: 'out/cover.png',
  prompt: '扁平风格插画，一支笔和几张纸，浅灰背景，无文字',
  tier: 'free',
});
```

### 路三：让写手自己调 / 界面里点

⏳ **开发中**。三个工具的定义和能力声明都写好了（`TOOLBOX_TOOL_DEFS`、`TOOLBOX_TASK_CAPABILITIES`），但还没注册进写手的工具列表，主界面上也没有「生成 PPT」这类入口。现在只能像路二那样在脚本里调。

---

## 3. 图片要花钱这件事

- 默认 `tier: "free"` 用免费模型，随便出草稿。
- 想要高清/精修得 `tier: "paid"`（`cogview-4`、`cogview-4-250304`、`glm-image`），这时**必须**弹红线确认卡让你点同意，卡上会显示你写的 `reason`。
- 你拒绝，就是一个请求都不发，返回 `PAID_APPROVAL_DENIED`；程序**不会**偷偷降级也不**会**自动切付费档。
- 图片要智谱 key：脚本里传 `hostConfig: { apiKey: process.env.ZHIPU_API_KEY }`，或者先 `export ZHIPU_API_KEY=...`。工具箱**自己不会读 `.env`**（这是有意的，它只管生成文件，不管你的密钥文件在哪）。申请地址与免费额度见 [02-keys-and-price.md](02-keys-and-price.md)。

---

## 4. 出问题先查这几条

| 现象 | 原因 | 怎么办 |
| --- | --- | --- |
| `PAID_APPROVAL_REQUIRED` | 用了付费档但没确认 | 加 `reason` 走确认卡，或改回 `tier: "free"` |
| 图片报错 401 | 没配 `ZHIPU_API_KEY` | 去 `.env` 补上，重跑 |
| PPT 打开乱码 | 用了系统里没有的字体 | 工具箱只输标准结构，字体是阅读器的事；换 WPS/PowerPoint 再看 |
| PDF 中文变方块 | 阅读器不支持内置中文字体 | 用系统预览或 Acrobat 打开；PDF 里嵌的是 `STSong-Light` |
| `OUTSIDE_ROOT` | 产物路径跑到副本外了 | `path` 只能写副本内的相对路径 |
| `INVALID_EXTENSION` | 扩展名不对（例如拿 `create_report` 写 `.txt`） | 按工具给的扩展名写：`.pptx` / `.docx` / `.pdf` / `.png` |

---

## 5. 自己验证产物有没有坏

```bash
unzip -l out/intro.pptx | head        # pptx 本质是 zip，能列出来就是结构没坏
open out/report.pdf                   # 看页数与中文
```

工具箱的验收口径就是这三样：结构能打开、页数对、中文能读。
