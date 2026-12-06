'use strict';
// D2 模板库专项测试：
// 覆盖 PPT 6 套主题 + 报告 3 套主题（许可与出处校验、参数说明列出模板名与场景、
// template 参数显式指定与省略自动选模、封面/目录/要点/图文/结尾全部版式、
// 要点过长自动缩字与自动分页防溢出、样例文件与 docs/d2-assets/ 预览图校验）。
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const toolbox = require('../toolbox');
const {
  TOOLBOX_TOOL_DEFS,
  ALLOWED_LICENSES,
  listTemplates,
  getTemplate,
  selectTemplate,
  createToolboxExecutor,
  inspectZip,
} = toolbox;
const { executeCliTask } = require('../cli/my-agent');

const ROOT_DIR = path.resolve(__dirname, '..');
const D2_ASSETS_DIR = path.join(ROOT_DIR, 'docs', 'd2-assets');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-d2-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    });
}

const tests = [
  {
    name: '1. 模板库数量、许可与出处合规（PPT 4–6 套、报告 2–3 套，均为 MIT/Apache-2.0/CC0）',
    fn: async () => {
      const pptList = listTemplates({ kind: 'ppt' });
      const reportList = listTemplates({ kind: 'report' });
      assert.equal(pptList.ok, true);
      assert.equal(reportList.ok, true);
      assert.ok(pptList.count >= 4 && pptList.count <= 6, `PPT 模板数应在 4–6，实际 ${pptList.count}`);
      assert.ok(reportList.count >= 2 && reportList.count <= 3, `报告模板数应在 2–3，实际 ${reportList.count}`);

      for (const item of [...pptList.templates, ...reportList.templates]) {
        assert.ok(item.id && item.name && item.description, `模板元数据不完整：${item.id}`);
        assert.ok(item.source && item.source.repo && item.source.license && item.source.author, `模板缺少出处：${item.id}`);
        assert.ok(ALLOWED_LICENSES.has(item.source.license), `模板许可不合规：${item.id} -> ${item.source.license}`);
        const full = getTemplate(item.id, item.kind);
        assert.ok(full && full.spec && full.spec.theme, `模板缺少 template.json 主题配置：${item.id}`);
      }
    },
  },
  {
    name: '2. 工具定义参数说明列出全部 PPT 与报告模板名及适合场景（写手不改 workers/ 即可使用）',
    fn: async () => {
      const pptDef = TOOLBOX_TOOL_DEFS.find((d) => d.function.name === 'create_pptx');
      const repDef = TOOLBOX_TOOL_DEFS.find((d) => d.function.name === 'create_report');
      assert.ok(pptDef && repDef);

      const pptTplProp = pptDef.function.parameters.properties.template;
      const repTplProp = repDef.function.parameters.properties.template;
      assert.ok(pptTplProp && Array.isArray(pptTplProp.enum) && pptTplProp.enum.length >= 4);
      assert.ok(repTplProp && Array.isArray(repTplProp.enum) && repTplProp.enum.length >= 2);

      for (const t of listTemplates({ kind: 'ppt' }).templates) {
        assert.ok(pptTplProp.enum.includes(t.id), `create_pptx enum 缺少 ${t.id}`);
        assert.ok(pptTplProp.description.includes(t.id), `create_pptx 说明缺少模板 ID ${t.id}`);
        assert.ok(pptTplProp.description.includes(t.name), `create_pptx 说明缺少模板名 ${t.name}`);
      }
      for (const t of listTemplates({ kind: 'report' }).templates) {
        assert.ok(repTplProp.enum.includes(t.id), `create_report enum 缺少 ${t.id}`);
        assert.ok(repTplProp.description.includes(t.id), `create_report 说明缺少模板 ID ${t.id}`);
        assert.ok(repTplProp.description.includes(t.name), `create_report 说明缺少模板名 ${t.name}`);
      }

      const layoutEnum = pptDef.function.parameters.properties.slides.items.properties.layout.enum;
      for (const reqLayout of ['cover', 'toc', 'bullets', 'image-text', 'closing']) {
        assert.ok(layoutEnum.includes(reqLayout), `create_pptx 版式缺少 ${reqLayout}`);
      }
    },
  },
  {
    name: '3. PPT 自动选模与显式选模：不传 template 按内容自动匹配，显式传 template 严格生效',
    fn: async () => {
      await withTempDir(async (dir) => {
        const exec = createToolboxExecutor({ sandboxRealPath: dir });

        // 自动匹配高校介绍 -> marp-gaia
        const autoSchool = await exec.executeTool('create_pptx', {
          path: 'auto-school.pptx',
          title: '湖南科技大学学术介绍',
          slides: [
            { layout: 'cover', title: '湖南科技大学' },
            { layout: 'toc', title: '目录', items: ['学校概况', '学科特色', '历史沿革'] },
            { layout: 'image-text', title: '校园风光与特色', bullets: ['位于湖南省湘潭市', '校训：唯实惟新，至诚致志'], imageCaption: '樱花园实景图' },
            { layout: 'closing', title: '感谢聆听' },
          ],
        });
        assert.equal(autoSchool.ok, true, autoSchool.detail);
        assert.equal(autoSchool.template, 'marp-gaia');
        assert.equal(autoSchool.templateAutoSelected, true);

        // 自动匹配技术架构 -> slidev-dev
        const autoTech = selectTemplate({ kind: 'ppt', topic: '微服务技术架构与开源工程评审' });
        assert.equal(autoTech.ok, true);
        assert.equal(autoTech.template.id, 'slidev-dev');

        // 显式指定自研暗夜设计规范模板 myagent-obsidian
        const explicitObs = await exec.executeTool('create_pptx', {
          path: 'obsidian.pptx',
          template: 'myagent-obsidian',
          title: '设计规范评审',
          slides: [
            { layout: 'cover', title: '设计规范' },
            { layout: 'toc', title: '议程', items: ['色彩', '字体', '卡片'] },
            { layout: 'bullets', title: '要点', bullets: ['纯黑底 #000000', '翡翠绿 #34C77B'] },
            { layout: 'closing', title: '结束' },
          ],
        });
        assert.equal(explicitObs.ok, true, explicitObs.detail);
        assert.equal(explicitObs.template, 'myagent-obsidian');
        assert.equal(explicitObs.templateAutoSelected, false);

        const inspected = inspectZip(fs.readFileSync(explicitObs.absPath));
        assert.equal(inspected.ok, true);
        const coreXml = inspected.entries.get('docProps/core.xml').toString('utf8');
        assert.ok(coreXml.includes('template=myagent-obsidian'));
        const slide2Xml = inspected.entries.get('ppt/slides/slide2.xml').toString('utf8');
        assert.ok(slide2Xml.includes('01') && slide2Xml.includes('色彩'));
      });
    },
  },
  {
    name: '4. PPT 防溢出机制：中等超长自动缩字不拆页，极长要点自动分页并生成续页不溢出',
    fn: async () => {
      await withTempDir(async (dir) => {
        const exec = createToolboxExecutor({ sandboxRealPath: dir });

        // 4a: 中等长度要点（11 条）-> 自动缩字保持单页
        const moderateBullets = Array.from({ length: 11 }, (_, i) =>
          `要点 ${i + 1}：说明系统在模板选型、视觉配色、排版约束与自动校验方面的关键工程实现细节，确保最终演示文稿清晰易读且不溢出。`
        );
        const shrunkRes = await exec.executeTool('create_pptx', {
          path: 'shrunk.pptx',
          template: 'pptxgen-exec',
          title: '自动缩字验证',
          slides: [
            { layout: 'cover', title: '自动缩字验证' },
            { layout: 'bullets', title: '中等要点列表', bullets: moderateBullets },
          ],
        });
        assert.equal(shrunkRes.ok, true, shrunkRes.detail);
        assert.equal(shrunkRes.autoShrunk, true, '中等超长要点应触发自动缩字');
        assert.equal(shrunkRes.autoPaginated, false, '缩字后可容纳时不应拆页');
        assert.equal(shrunkRes.slideCount, 2);

        // 4b: 极长要点（18 条长要点）-> 自动分页，产生续页
        const hugeBullets = Array.from({ length: 18 }, (_, i) =>
          `超长要点 ${i + 1}：这是一段故意构造的超长演示文稿内容，用于验证当单页要点数量与字数远超 16:9 文本框最大容纳高度时，引擎能够自动将内容切分为多个续页而不会发生任何文字溢出或截断。`
        );
        const pagedRes = await exec.executeTool('create_pptx', {
          path: 'paged.pptx',
          template: 'reveal-editorial',
          title: '自动分页验证',
          slides: [
            { layout: 'cover', title: '自动分页验证' },
            { layout: 'bullets', title: '长内容自动分页', bullets: hugeBullets },
            { layout: 'closing', title: '结束' },
          ],
        });
        assert.equal(pagedRes.ok, true, pagedRes.detail);
        assert.equal(pagedRes.autoShrunk, true);
        assert.equal(pagedRes.autoPaginated, true, '超长要点必须触发自动分页');
        assert.ok(pagedRes.slideCount > 3, `期望分页后总页数 > 3，实际 ${pagedRes.slideCount}`);

        const zip = inspectZip(fs.readFileSync(pagedRes.absPath));
        assert.equal(zip.ok, true);
        const slide3Xml = zip.entries.get('ppt/slides/slide3.xml').toString('utf8');
        assert.ok(slide3Xml.includes('（续 1）'), '续页标题应包含「（续 1）」');
      });
    },
  },
  {
    name: '5. 报告工具支持 3 套模板（显式与自动选模）、自动目录、结语块及 Word/PDF 双格式输出',
    fn: async () => {
      await withTempDir(async (dir) => {
        const exec = createToolboxExecutor({ sandboxRealPath: dir });

        // 自动匹配商务简报 -> executive-navy
        const autoBiz = await exec.executeTool('create_report', {
          path: 'reports/q4-biz',
          format: 'both',
          title: '2026 Q4 商业运营周报与高管汇报',
          abstract: '汇总季度 KPI 指标与核心复盘结论。',
          includeToc: true,
          closing: '报告结束，欢迎反馈。',
          sections: [
            { heading: '一、核心指标', body: '交付周期缩短 42%。', table: { headers: ['指标', '数值'], rows: [['交付周期', '27.8 分钟']] } },
            { heading: '二、下阶段计划', bullets: ['扩充模板库', '优化打包体验'] },
          ],
        });
        assert.equal(autoBiz.ok, true, autoBiz.detail);
        assert.equal(autoBiz.template, 'executive-navy');
        assert.equal(autoBiz.templateAutoSelected, true);

        const docxZip = inspectZip(fs.readFileSync(path.join(dir, autoBiz.docxPath)));
        assert.equal(docxZip.ok, true);
        const docXml = docxZip.entries.get('word/document.xml').toString('utf8');
        assert.ok(docXml.includes('0F2942'), 'DOCX 应应用 executive-navy 主色 #0F2942');
        assert.ok(docXml.includes('目录'), 'DOCX 应包含自动目录块');
        assert.ok(docXml.includes('报告结束，欢迎反馈。'), 'DOCX 应包含结语块');

        // 显式指定 design-system-minimal
        const explicitDs = await exec.executeTool('create_report', {
          path: 'reports/arch.pdf',
          format: 'pdf',
          template: 'design-system-minimal',
          title: '系统架构评审文档',
          abstract: '基于设计规范的技术方案说明。',
          sections: [{ heading: '一、设计原则', body: '分层靠明暗，不靠彩色。' }],
        });
        assert.equal(explicitDs.ok, true, explicitDs.detail);
        assert.equal(explicitDs.template, 'design-system-minimal');
        assert.equal(explicitDs.templateAutoSelected, false);
        assert.ok(fs.readFileSync(explicitDs.absPath, 'latin1').startsWith('%PDF-1.4\n'));
      });
    },
  },
  {
    name: '6. 每套 PPT 与报告模板均已生成真实样例与 docs/d2-assets/ 合法 PNG 预览图',
    fn: async () => {
      const pptTemplates = listTemplates({ kind: 'ppt' }).templates;
      const reportTemplates = listTemplates({ kind: 'report' }).templates;

      for (const t of pptTemplates) {
        const samplePath = path.join(ROOT_DIR, t.sampleFile);
        assert.ok(fs.existsSync(samplePath), `缺少 PPT 样例：${t.sampleFile}`);
        const zip = inspectZip(fs.readFileSync(samplePath));
        assert.equal(zip.ok, true, `PPT 样例 ZIP 校验失败：${t.id}`);

        const pngPath = path.join(D2_ASSETS_DIR, `ppt-${t.id}.png`);
        assert.ok(fs.existsSync(pngPath), `缺少 PPT 预览图：docs/d2-assets/ppt-${t.id}.png`);
        const pngBuf = fs.readFileSync(pngPath);
        assert.ok(pngBuf.length > 5000, `PPT 预览图体积异常偏小：${pngPath}`);
        assert.deepEqual(pngBuf.subarray(0, 8), PNG_MAGIC, `非合法 PNG 文件：${pngPath}`);
      }

      for (const t of reportTemplates) {
        const samplePdfPath = path.join(ROOT_DIR, t.sampleFile);
        const sampleDocxPath = samplePdfPath.replace(/\.pdf$/i, '.docx');
        assert.ok(fs.existsSync(samplePdfPath), `缺少报告 PDF 样例：${t.sampleFile}`);
        assert.ok(fs.existsSync(sampleDocxPath), `缺少报告 DOCX 样例：${sampleDocxPath}`);
        assert.ok(fs.readFileSync(samplePdfPath, 'latin1').startsWith('%PDF-1.4\n'));
        assert.equal(inspectZip(fs.readFileSync(sampleDocxPath)).ok, true);

        const pngPath = path.join(D2_ASSETS_DIR, `report-${t.id}.png`);
        assert.ok(fs.existsSync(pngPath), `缺少报告预览图：docs/d2-assets/report-${t.id}.png`);
        const pngBuf = fs.readFileSync(pngPath);
        assert.ok(pngBuf.length > 5000, `报告预览图体积异常偏小：${pngPath}`);
        assert.deepEqual(pngBuf.subarray(0, 8), PNG_MAGIC, `非合法 PNG 文件：${pngPath}`);
      }
    },
  },
  {
    name: '7. CLI --stub 演练「做一份 5 页介绍湖南科技大学的 PPT」整链跑通',
    fn: async () => {
      await withTempDir(async (dir) => {
        const res = await executeCliTask({
          prompt: '做一份 5 页介绍湖南科技大学的 PPT',
          dir,
          provider: 'deepseek',
          stub: true,
          yes: true,
          onLog: () => {},
        });
        assert.equal(res.ok, true, res.detail);
        assert.equal(res.merged, true);
        assert.ok(res.applied.written.some((f) => f.endsWith('.pptx')), '应写入 .pptx 文件');
      });
    },
  },
  {
    name: '8. 稀疏内容自适应放大字号并收缩卡片高度、封面/结尾自动取当前年份、image-text 明显配图位与本地图嵌入',
    fn: async () => {
      await withTempDir(async (dir) => {
        const exec = createToolboxExecutor({ sandboxRealPath: dir });
        const curYear = String(new Date().getFullYear());
        // 复制一张真实 PNG 到沙箱内用于本地图嵌入验证
        const samplePng = path.join(D2_ASSETS_DIR, 'ppt-marp-gaia.png');
        fs.copyFileSync(samplePng, path.join(dir, 'campus.png'));

        const res = await exec.executeTool('create_pptx', {
          path: 'hnust-check.pptx',
          template: 'marp-gaia',
          title: '湖南科技大学介绍',
          date: '2025', // 故意传旧年份，校验引擎自动替换为当前年份
          slides: [
            { layout: 'cover', title: '湖南科技大学', subtitle: '唯实惟新，至诚致志' },
            { layout: 'bullets', title: '办学定位', bullets: ['位于湖南省湘潭市', '省属重点高校', '工科与师范并重'] },
            { layout: 'cards', title: '核心特色', cards: [{ title: '学科', body: '工理文管教协调发展' }, { title: '校园', body: '湘江之畔风景优美' }] },
            { layout: 'image-text', title: '校园实景（本地图）', bullets: ['樱花园春景', '图书馆与教学楼'], imagePath: 'campus.png', imageCaption: '湖南科技大学校园实景' },
            { layout: 'image-text', title: '校园风貌（配图位）', bullets: ['学术氛围浓厚', '社团活动丰富'], imageCaption: '建议插入樱花园实拍图' },
            { layout: 'closing', title: '欢迎报考湖南科技大学', meta: '学校介绍 | 2025' },
          ],
        });
        assert.equal(res.ok, true, res.detail);
        const zip = inspectZip(fs.readFileSync(res.absPath));
        assert.equal(zip.ok, true);

        // ② 封面与结尾年份已自动替换为当前年份，不再写死 2025
        const s1 = zip.entries.get('ppt/slides/slide1.xml').toString('utf8');
        const s6 = zip.entries.get('ppt/slides/slide6.xml').toString('utf8');
        assert.ok(s1.includes(curYear) && !s1.includes('2025'), `封面应使用当前年份 ${curYear}`);
        assert.ok(s6.includes(curYear) && !s6.includes('2025'), `结尾应使用当前年份 ${curYear}`);

        // ① 稀疏 bullets/cards 卡片高度已按内容收缩（小于满页 5.05in = 4617720 EMU）且字号放大
        const s2 = zip.entries.get('ppt/slides/slide2.xml').toString('utf8');
        const s2CardH = Number((s2.match(/name="BulletsCard"[\s\S]*?<a:ext cx="\d+" cy="(\d+)"/) || [])[1]);
        assert.ok(s2CardH > 0 && s2CardH < 4500000, `稀疏要点框应按内容收缩，实际 cy=${s2CardH}`);
        assert.ok(/sz="2200"|sz="2050"|sz="1900"/.test(s2), '稀疏要点框应自动放大字号');

        const s3 = zip.entries.get('ppt/slides/slide3.xml').toString('utf8');
        const s3CardH = Number((s3.match(/name="CardBody_0"[\s\S]*?<a:ext cx="\d+" cy="(\d+)"/) || [])[1]);
        assert.ok(s3CardH > 0 && s3CardH < 4400000, `稀疏卡片框应按内容收缩，实际 cy=${s3CardH}`);

        // ③ image-text 本地图片嵌入 + 无图明显虚线配图位
        const s4 = zip.entries.get('ppt/slides/slide4.xml').toString('utf8');
        assert.ok(s4.includes('<p:pic>') && zip.entries.has('ppt/media/image1.png'), 'image-text 应嵌入本地图');
        const s5 = zip.entries.get('ppt/slides/slide5.xml').toString('utf8');
        assert.ok(s5.includes('【配图位】') && s5.includes('prstDash val="dash"'), '无本地图时应留明显虚线配图位');
      });
    },
  },
];

async function runAll() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL: ${t.name}`);
      console.error(err && err.stack ? err.stack : err);
    }
  }
  console.log(`${passed} passed, ${failed} failed`);
  return { passed, failed };
}

if (require.main === module) {
  runAll().then(({ failed }) => {
    process.exitCode = failed > 0 ? 1 : 0;
  });
}

module.exports = { runAll };
