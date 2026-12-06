# B3 交付：工具箱（PPT / Word 与 PDF 报告 / 智谱图片生成）

## 起因

此前内置写手（K-AW）只具备读写文本文件与运行命令的基础能力，遇到学生高频的「做一份 PPT」「写一份 Word/PDF 报告」「生成配图」需求时缺少标准文件生成与生图工具，负责人也无法把 PPT / 报告当成独立块派发。按任务板第十三阶段线 D 的 B3 要求，在独占目录 `toolbox/` 下实现零外部依赖的 PPT（`.pptx`）、报告（`.docx` 与 `.pdf`）与智谱图片生成（默认免费模型出草稿，付费档弹红线确认卡、永不自动切付费）独立模块，并导出与内置写手协议对齐的工具定义与执行器，供线 B（K-AW2 / B4）直接注册进 `workers/`。

## 改了什么

### 1. `toolbox/` 新增模块（纯 Node.js 零外部依赖，未改 `package.json`）

- [`toolbox/zip.js`](file:///Users/a1/Desktop/my-agent/toolbox/zip.js)：标准 PKWARE ZIP 归档生成器（`buildZip`，支持 UTF-8 标志位、IEEE 802.3 CRC32、DeflateRaw 压缩）与轻量结构校验器（`inspectZip`），为 `.pptx` 与 `.docx` 提供零依赖打包能力。
- [`toolbox/path-guard.js`](file:///Users/a1/Desktop/my-agent/toolbox/path-guard.js)：工具箱沙盒路径与写入守卫（`resolveToolboxPath`、`isWithinAllowedScope`、`writeBinarySafely`），复用 `project/files.js` 的敏感文件判定与路径包含检查，确保输出严格落在私有副本内，拒绝越界、符号链接逃逸、`.git`/`.my-agent`/敏感文件、写集外写入与只读模式写入。
- [`toolbox/pptx.js`](file:///Users/a1/Desktop/my-agent/toolbox/pptx.js)：标准 OOXML PresentationML（`.pptx`）生成器（`buildPptxBuffer`、`createPptxFile`），16:9 宽屏，内置 4 套主题（`academic`/`minimal`/`tech`/`forest`）与 7 种版式（`cover`/`bullets`/`two-column`/`cards`/`metrics`/`timeline`/`closing`），支持中文、页眉页脚页码、演讲者备注（`notesSlides`）与本地 PNG/JPG 图片嵌入。
- [`toolbox/docx.js`](file:///Users/a1/Desktop/my-agent/toolbox/docx.js)：标准 OOXML WordprocessingML（`.docx`）报告生成器（`parseMarkdownToBlocks`、`normalizeReportSpec`、`buildDocxBuffer`、`createDocxFile`），支持结构化 `sections` 与 `markdown` 双入口、多级标题、摘要、无序/有序列表、表格、引用块、代码块、分页符及页眉页码。
- [`toolbox/pdf.js`](file:///Users/a1/Desktop/my-agent/toolbox/pdf.js)：标准 PDF 1.4 报告生成器（`buildPdfBuffer`、`createPdfFile`），使用 Type0 CIDFont（`STSong-Light` + `UniGB-UTF16-H` / `Adobe-GB1-4`）原生支持简体中文与英文混排、自动折行与跨页、表格边框与着色、页眉及居中页码。
- [`toolbox/image.js`](file:///Users/a1/Desktop/my-agent/toolbox/image.js)：智谱图片生成工具（`generateImage`、`buildPaidApprovalCard`、`resolveImageModelSelection`）：
  - 端点仅限官方白名单 `https://open.bigmodel.cn/api/paas/v4/images/generations`（复用 `providers/zhipu.js` 的 `isAllowedZhipuUrl`、`classifyZhipuError`、`redactZhipuSecret`），`redirect: 'error'` 拒收 3xx，绝不读 `.env`，两段式密钥全量脱敏；
  - 默认免费草稿模型 `cogview-3-flash`（免费），免费档失败/限流时绝不自动切换付费（`autoFallbackToPaid: false`）；
  - 付费档模型（`cogview-4`、`cogview-4-250304`、`glm-image`）必须通过红线确认卡门控（未传 `confirmPaidImage` 且未批准时零 HTTP 请求返回 `needsApproval: true, error: 'PAID_APPROVAL_REQUIRED'` 与 `approvalCard`；用户拒绝时零请求返回 `PAID_APPROVAL_DENIED`；批准后仅放行单次请求）。
- [`toolbox/index.js`](file:///Users/a1/Desktop/my-agent/toolbox/index.js)：统一导出：
  - `TOOLBOX_TOOL_DEFS`（OpenAI function calling 格式：`create_pptx`、`create_report`、`generate_image`）；
  - `createToolboxExecutor({ sandboxRealPath, mode, allowedPaths, hostConfig, fetchFn, confirmPaidImage })`（与 `workers/api-writer.js` 的 `createSandboxToolExecutor` 协议完全一致，提供 `hasTool`、`executeTool`、`getChangedHints`、`getConfirmedWrites`）；
  - `TOOLBOX_TASK_CAPABILITIES`（供负责人按块派发 PPT / 报告 / 配图任务）；
  - `createReportFiles`（支持 `docx`、`pdf`、`both` 同步双格式输出）。

### 2. 测试与真机验证样本

- [`test/b3-toolbox.js`](file:///Users/a1/Desktop/my-agent/test/b3-toolbox.js)：新增 B3 专项测试（开头加载 `test/_isolate-env.js`，含 `require.main` 直跑入口并打印计数），覆盖工具协议导出、5 页湖南科技大学 PPT 真机场景、图片嵌入与特殊字符转义、Word/PDF 双格式报告、智谱免费草稿与付费红线卡门控、沙盒与主机安全边界。
- [`toolbox/samples/hnust-intro-5pages.pptx`](file:///Users/a1/Desktop/my-agent/toolbox/samples/hnust-intro-5pages.pptx)：真机生成的「5 页介绍湖南科技大学的 PPT」可打开样本（20,631 字节，含封面、核心数据指标、1949–2025+ 发展时间轴、学科与院系卡片、封底致谢及每页演讲者备注）。

## 验证结果（未跑任何 git 命令，未读 `.env`）

1. **B3 专项测试**：
   ```bash
   node test/b3-toolbox.js
   → 7 passed, 0 failed
   ```
2. **真机样本生成与独立 ZIP/XML 校验**：
   - 生成 [`toolbox/samples/hnust-intro-5pages.pptx`](file:///Users/a1/Desktop/my-agent/toolbox/samples/hnust-intro-5pages.pptx)（5 页，20,631 字节）。
   - 使用 Python `zipfile.testzip()` + `xml.etree.ElementTree.fromstring()` 对压缩包内全部 31 个条目（31 个 XML/rels 文件）进行独立校验：`PYTHON_XML_VERIFY: OK (31 entries, 31 XML/rels parsed)`。

## 给线 B 的接线说明（供 K-AW2 / B4 注册进内置写手）

```js
const { TOOLBOX_TOOL_DEFS, createToolboxExecutor } = require('../toolbox');
// 1. 工具定义合并：const tools = [...WRITER_TOOL_DEFS, ...TOOLBOX_TOOL_DEFS];
// 2. 执行器委托：
// const toolboxExec = createToolboxExecutor({ sandboxRealPath, mode, allowedPaths, hostConfig, fetchFn, confirmPaidImage });
// if (toolboxExec.hasTool(name)) return toolboxExec.executeTool(name, args);
```

## 遗留

- 线 D 沙盒无法运行全量 `npm test` 与 Electron 集成测试，已按任务板规则完成本行专项测试（`7 passed, 0 failed`）及独立 ZIP/XML 校验。
- 将 `TOOLBOX_TOOL_DEFS` 注册进 `workers/api-writer.js` 与负责人任务块模板由线 B（K-AW2 / B4）与线 A 后续接上。
