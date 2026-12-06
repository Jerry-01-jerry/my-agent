'use strict';
// B3 + D2 工具箱统一入口（线 D）：
// - 模板库（D2）：toolbox/templates/ 内置 6 套 PPT 主题 + 3 套报告主题（均采用 MIT/Apache-2.0/CC0 或照 design-system.html 自研）
// - create_pptx / create_report 支持 template 参数（不传则按内容自动选一套），要点过长自动缩字或分页不溢出
// - 工具定义的参数说明里直接列出全部模板名与适合场景，内置写手无需修改 workers/ 即可直接选用
// - 导出标准 OpenAI function calling 格式的 TOOLBOX_TOOL_DEFS 与对齐 workers/api-writer.js 协议的 createToolboxExecutor。

const { buildZip, inspectZip, crc32 } = require('./zip');
const { resolveToolboxPath, isWithinAllowedScope, writeBinarySafely } = require('./path-guard');
const {
  TEMPLATES_ROOT,
  REGISTRY_PATH,
  ALLOWED_LICENSES,
  SUPPORTED_KINDS,
  loadRegistry,
  listTemplates,
  getTemplate,
  selectTemplate,
  getTemplateIds,
  formatTemplateChoicesForPrompt,
} = require('./templates');
const {
  THEMES: PPTX_THEMES,
  SUPPORTED_LAYOUTS: PPTX_LAYOUTS,
  resolveTemplateAndTheme,
  expandSlidesForOverflow,
  fitAndPaginateItems,
  estimateVisualLines,
  buildPptxBuffer,
  createPptxFile,
} = require('./pptx');
const { escapeHtml, renderWebpageFromTemplate, createWebpageFile } = require('./web');
const {
  DEFAULT_REPORT_THEME,
  parseMarkdownToBlocks,
  normalizeReportSpec,
  resolveReportTemplate,
  buildDocxBuffer,
  createDocxFile,
} = require('./docx');
const { buildPdfBuffer, createPdfFile } = require('./pdf');
const {
  DEFAULT_IMAGE_ENDPOINT,
  FREE_DRAFT_MODEL,
  DEFAULT_PAID_MODEL,
  ZHIPU_IMAGE_MODELS,
  ALLOWED_SIZES: IMAGE_ALLOWED_SIZES,
  getImageModelMeta,
  resolveImageModelSelection,
  buildPaidApprovalCard,
  generateImage,
} = require('./image');

function createReportFiles(spec = {}, options = {}) {
  const rawFormat = typeof spec.format === 'string' ? spec.format.trim().toLowerCase() : 'docx';
  if (!['docx', 'pdf', 'both'].includes(rawFormat)) {
    return { ok: false, error: 'INVALID_FORMAT', detail: `不支持的报告格式：${rawFormat}，可选 docx、pdf 或 both。` };
  }
  const rawPath = typeof spec.path === 'string' ? spec.path.trim() : '';
  if (!rawPath) {
    return { ok: false, error: 'INVALID_PATH', detail: '请提供报告输出路径（例如 report.docx 或 report）。' };
  }

  const basePath = rawPath.replace(/\.(docx|pdf)$/i, '');
  if (rawFormat === 'docx') {
    const res = createDocxFile({ ...spec, path: `${basePath}.docx` }, options);
    if (!res.ok) return res;
    return { ...res, format: 'docx', files: [res] };
  }
  if (rawFormat === 'pdf') {
    const res = createPdfFile({ ...spec, path: `${basePath}.pdf` }, options);
    if (!res.ok) return res;
    return { ...res, format: 'pdf', files: [res] };
  }

  const docxRes = createDocxFile({ ...spec, path: `${basePath}.docx` }, options);
  if (!docxRes.ok) return docxRes;
  const pdfRes = createPdfFile({ ...spec, path: `${basePath}.pdf` }, options);
  if (!pdfRes.ok) return pdfRes;

  return {
    ok: true,
    format: 'both',
    path: docxRes.path,
    docxPath: docxRes.path,
    pdfPath: pdfRes.path,
    title: docxRes.title,
    template: docxRes.template,
    templateName: docxRes.templateName,
    templateAutoSelected: docxRes.templateAutoSelected,
    templateSource: docxRes.templateSource,
    files: [docxRes, pdfRes],
  };
}

const PPT_TEMPLATE_IDS = getTemplateIds('ppt');
const REPORT_TEMPLATE_IDS = getTemplateIds('report');
const PPT_TEMPLATE_DESC = formatTemplateChoicesForPrompt('ppt');
const REPORT_TEMPLATE_DESC = formatTemplateChoicesForPrompt('report');

const CURRENT_YEAR_STR = String(new Date().getFullYear());

const TOOLBOX_TOOL_DEFS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'create_pptx',
      description: `在私有工作副本中生成标准 16:9 .pptx 演示文稿（兼容 PowerPoint/Keynote/WPS）。由内置模板库兜底视觉（支持封面/目录/要点/图文/双栏/卡片/指标/时间轴/结尾），要点过长自动缩字分页、要点较少自动放大字号并收缩卡片避免留白；不传 template 按内容自动挑模。当前年份为 ${CURRENT_YEAR_STR} 年，date 省略即可自动填当前日期，不要写死 2025 等旧年份；做高校/城市/产品/公司等介绍类 PPT 时：①写任何具体数字前必须先调用 web_search（必要时 web_read 读官网）核实并把来源网址记入 deck.json 的 sources，搜不到就不写具体数字；②至少安排 1 页 image-text 图文页（有本地图传 imagePath，无图写清 imageCaption 留明显配图位）。`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '输出相对路径，例如 intro.pptx 或 docs/deck.pptx' },
          template: {
            type: 'string',
            enum: PPT_TEMPLATE_IDS,
            description: `PPT 主题模板（省略时按内容自动挑选）。可选模板及适合场景：${PPT_TEMPLATE_DESC}`,
          },
          title: { type: 'string', description: '演示文稿主标题' },
          subtitle: { type: 'string', description: '封面副标题（可选）' },
          author: { type: 'string', description: '作者/单位（可选）' },
          date: { type: 'string', description: `日期（可选；省略时自动取当前年份 ${CURRENT_YEAR_STR}，不要写死过时年份）` },
          footer: { type: 'string', description: '页脚文字（可选）' },
          theme: { type: 'string', enum: ['academic', 'minimal', 'tech', 'forest'], description: '兼容旧版配色主题别名（推荐改用 template）' },
          slides: {
            type: 'array',
            description: '幻灯片页面数组（至少 1 页；要点过多会自动缩字或续页分页，绝不溢出）',
            items: {
              type: 'object',
              properties: {
                layout: {
                  type: 'string',
                  enum: ['cover', 'toc', 'bullets', 'image-text', 'two-column', 'cards', 'metrics', 'timeline', 'closing'],
                  description: '页面版式：cover 封面、toc 目录、bullets 要点页、image-text 图文页、two-column 双栏、cards 卡片、metrics 指标、timeline 时间轴、closing 结尾',
                },
                title: { type: 'string', description: '本页标题' },
                subtitle: { type: 'string', description: '本页副标题（可选）' },
                tag: { type: 'string', description: '封面/封底顶部标签（可选）' },
                items: { type: 'array', items: { type: 'string' }, description: '目录页（toc）条目列表' },
                bullets: { type: 'array', items: { type: 'string' }, description: '要点列表（bullets/image-text/toc 版式或补充说明）' },
                left: { type: 'object', description: 'two-column 左侧栏：{ title, bullets }' },
                right: { type: 'object', description: 'two-column 右侧栏：{ title, bullets }' },
                cards: { type: 'array', description: 'cards 版式卡片数组：[{ title, body?, bullets? }]' },
                metrics: { type: 'array', description: 'metrics 版式指标数组：[{ value, label, detail? }]' },
                steps: { type: 'array', description: 'timeline 版式时间轴数组：[{ year, title, detail }]' },
                imagePath: { type: 'string', description: '可选：嵌入私有副本内的 PNG/JPG 图片相对路径（image-text/bullets/cover 均支持）' },
                imageCaption: { type: 'string', description: '可选：image-text 版式无本地图片时的配图说明' },
                notes: { type: 'string', description: '可选：演讲者备注' },
              },
              required: ['title'],
            },
          },
        },
        required: ['path', 'slides'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_report',
      description: '在私有工作副本中生成正式文档报告（支持 .docx Word、.pdf 或 both 同时输出两者），由内置报告模板库兜底视觉配色与版式，原生支持中文、自动目录、摘要、多级标题、列表、表格、引用、代码块与结语；不传 template 时按内容自动挑一套。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '输出相对路径，例如 report.docx、report.pdf 或 report（format=both 时自动加扩展名）' },
          format: { type: 'string', enum: ['docx', 'pdf', 'both'], description: '输出格式，默认 docx' },
          template: {
            type: 'string',
            enum: REPORT_TEMPLATE_IDS,
            description: `报告主题模板（省略时按内容自动挑选）。可选模板及适合场景：${REPORT_TEMPLATE_DESC}`,
          },
          title: { type: 'string', description: '报告标题' },
          subtitle: { type: 'string', description: '副标题（可选）' },
          author: { type: 'string', description: '作者/团队（可选）' },
          date: { type: 'string', description: '日期（可选）' },
          abstract: { type: 'string', description: '摘要（可选）' },
          includeToc: { type: 'boolean', description: '是否在正文前自动生成目录块（可选，默认 false）' },
          closing: { type: 'string', description: '报告结尾说明或致谢块（可选）' },
          markdown: { type: 'string', description: '可选：直接传入 Markdown 正文自动解析为结构化排版' },
          sections: {
            type: 'array',
            description: '可选：结构化章节数组',
            items: {
              type: 'object',
              properties: {
                heading: { type: 'string', description: '章节标题' },
                level: { type: 'integer', description: '标题级别 1-3，默认 1' },
                body: { type: 'string', description: '正文段落（双换行分段）' },
                paragraphs: { type: 'array', items: { type: 'string' } },
                bullets: { type: 'array', items: { type: 'string' } },
                numbered: { type: 'array', items: { type: 'string' } },
                quote: { type: 'string' },
                code: { type: 'string' },
                table: { type: 'object', description: '{ headers: string[], rows: string[][] }' },
                pageBreak: { type: 'boolean' },
              },
            },
          },
        },
        required: ['path', 'title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_image',
      description: '调用智谱文生图生成配图并保存到私有工作副本。默认使用免费模型 cogview-3-flash 出草稿；使用付费档（cogview-4/glm-image）时必须弹出红线确认卡经用户批准，绝不自动切付费。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '图片保存相对路径，例如 assets/cover.png' },
          prompt: { type: 'string', description: '详细的中文或英文图像描述' },
          tier: { type: 'string', enum: ['free', 'paid'], description: '档位：free（默认，免费草稿）或 paid（付费精修，必弹红线确认卡）' },
          model: { type: 'string', enum: ['cogview-3-flash', 'cogview-4', 'cogview-4-250304', 'glm-image'], description: '指定模型（可选，默认 cogview-3-flash）' },
          size: { type: 'string', description: '分辨率，默认 1024x1024（支持 1344x768、768x1344、1440x720 等）' },
          reason: { type: 'string', description: '若申请付费档，说明为什么需要付费高清图（展示在红线确认卡上）' },
        },
        required: ['path', 'prompt'],
      },
    },
  },
]);

const TOOLBOX_TOOL_NAMES = new Set(TOOLBOX_TOOL_DEFS.map((t) => t.function.name));

const TOOLBOX_TASK_CAPABILITIES = Object.freeze([
  Object.freeze({
    blockType: 'pptx',
    label: '演示文稿（PPT）',
    toolName: 'create_pptx',
    outputExtensions: ['.pptx'],
    verificationHint: '使用模板库（6 套开源/自研主题）生成；校验 .pptx ZIP 结构、防溢出分页、幻灯片页数及核心文案。',
  }),
  Object.freeze({
    blockType: 'report',
    label: '文档报告（Word / PDF）',
    toolName: 'create_report',
    outputExtensions: ['.docx', '.pdf'],
    verificationHint: '使用报告模板库（3 套主题）生成；校验 .docx OOXML 结构或 .pdf 页数与中文编码，核对章节与表格完整。',
  }),
  Object.freeze({
    blockType: 'image',
    label: '配图生成（智谱）',
    toolName: 'generate_image',
    outputExtensions: ['.png', '.jpg', '.webp'],
    verificationHint: '默认使用免费模型 cogview-3-flash 出草稿；付费精修须经红线确认卡批准。',
  }),
]);

function createToolboxExecutor({
  sandboxRealPath,
  mode = 'workspace-write',
  allowedPaths = [],
  hostConfig = null,
  fetchFn = fetch,
  confirmPaidImage = null,
  timeoutMs = 60 * 1000,
  signal = null,
} = {}) {
  const isReadOnly = mode === 'read-only';
  const changedHints = [];
  const confirmedWrites = new Set();

  function recordWrite(relPath, kind = 'created') {
    if (!relPath) return;
    changedHints.push({ path: relPath, kind: kind === 'updated' ? 'update' : 'add' });
    confirmedWrites.add(relPath);
  }

  function hasTool(name) {
    return TOOLBOX_TOOL_NAMES.has(String(name || ''));
  }

  async function executeTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

    if (name === 'list_templates') {
      return listTemplates({ kind: args.kind || null });
    }

    if (name === 'create_pptx') {
      const res = createPptxFile(args, {
        sandboxDir: sandboxRealPath,
        allowedPaths,
        readOnly: isReadOnly,
      });
      if (res.ok) recordWrite(res.path, res.kind);
      return res;
    }

    if (name === 'create_webpage') {
      const res = createWebpageFile(args, {
        sandboxDir: sandboxRealPath,
        allowedPaths,
        readOnly: isReadOnly,
      });
      if (res.ok && Array.isArray(res.files)) {
        for (const f of res.files) recordWrite(f.path, f.kind);
      }
      return res;
    }

    if (name === 'create_report') {
      const res = createReportFiles(args, {
        sandboxDir: sandboxRealPath,
        allowedPaths,
        readOnly: isReadOnly,
      });
      if (res.ok && Array.isArray(res.files)) {
        for (const f of res.files) recordWrite(f.path, f.kind);
      }
      return res;
    }

    if (name === 'generate_image') {
      const zhipuCfg = hostConfig && hostConfig.zhipu ? hostConfig.zhipu : hostConfig;
      const res = await generateImage(args, {
        sandboxDir: sandboxRealPath,
        allowedPaths,
        readOnly: isReadOnly,
        hostConfig: zhipuCfg,
        fetchFn,
        confirmPaidImage,
        timeoutMs,
        signal,
      });
      if (res.ok && res.path) recordWrite(res.path, res.kind);
      return res;
    }

    return { ok: false, error: 'UNKNOWN_TOOL', detail: `工具箱不包含工具：${String(name || '')}` };
  }

  return {
    toolDefs: TOOLBOX_TOOL_DEFS,
    hasTool,
    executeTool,
    getChangedHints: () => changedHints.slice(),
    getConfirmedWrites: () => [...confirmedWrites],
  };
}

module.exports = {
  TOOLBOX_TOOL_DEFS,
  TOOLBOX_TOOL_NAMES,
  TOOLBOX_TASK_CAPABILITIES,
  createToolboxExecutor,

  buildZip,
  inspectZip,
  crc32,
  resolveToolboxPath,
  isWithinAllowedScope,
  writeBinarySafely,

  TEMPLATES_ROOT,
  REGISTRY_PATH,
  ALLOWED_LICENSES,
  SUPPORTED_KINDS,
  loadRegistry,
  listTemplates,
  getTemplate,
  selectTemplate,
  getTemplateIds,
  formatTemplateChoicesForPrompt,

  PPTX_THEMES,
  PPTX_LAYOUTS,
  resolveTemplateAndTheme,
  expandSlidesForOverflow,
  fitAndPaginateItems,
  estimateVisualLines,
  buildPptxBuffer,
  createPptxFile,

  escapeHtml,
  renderWebpageFromTemplate,
  createWebpageFile,

  DEFAULT_REPORT_THEME,
  parseMarkdownToBlocks,
  normalizeReportSpec,
  resolveReportTemplate,
  buildDocxBuffer,
  createDocxFile,
  buildPdfBuffer,
  createPdfFile,
  createReportFiles,

  DEFAULT_IMAGE_ENDPOINT,
  FREE_DRAFT_MODEL,
  DEFAULT_PAID_MODEL,
  ZHIPU_IMAGE_MODELS,
  IMAGE_ALLOWED_SIZES,
  getImageModelMeta,
  resolveImageModelSelection,
  buildPaidApprovalCard,
  generateImage,
};
