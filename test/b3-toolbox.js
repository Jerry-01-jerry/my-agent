'use strict';
// B3 工具箱专项测试（PPT .pptx、报告 .docx/.pdf、智谱生图免费草稿与付费红线卡、沙盒边界、湖南科技大学 5 页 PPT 真机验证）。
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const toolbox = require('../toolbox');
const {
  TOOLBOX_TOOL_DEFS,
  TOOLBOX_TASK_CAPABILITIES,
  createToolboxExecutor,
  inspectZip,
  FREE_DRAFT_MODEL,
  DEFAULT_PAID_MODEL,
} = toolbox;

// 最小 1x1 合法 PNG（测试 PPT 嵌入图片和生图落盘）
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000002050102a5b6a0c20000000049454e44ae426082',
  'hex'
);

// 湖南科技大学 5 页介绍 PPT 规格（事实核实自湖南科技大学官网 www.hnust.edu.cn）
const HNUST_5_SLIDE_SPEC = {
  path: 'hnust-intro-5pages.pptx',
  title: '湖南科技大学简介',
  subtitle: '唯实惟新 · 至诚致志',
  author: 'my-agent 工具箱',
  date: '2026-12-03',
  footer: '湖南科技大学（HNUST） · 湖南省湘潭市',
  theme: 'academic',
  slides: [
    {
      layout: 'cover',
      tag: 'HUNAN UNIVERSITY OF SCIENCE AND TECHNOLOGY',
      title: '湖南科技大学',
      subtitle: '唯实惟新，至诚致志 —— 湖南省「双一流」建设高校',
      meta: '湖南省湘潭市  |  肇始于 1949 年',
      notes: '第 1 页：开场介绍学校全称、校训「唯实惟新，至诚致志」与所在地湖南湘潭。',
    },
    {
      layout: 'metrics',
      title: '学校概况与核心数据',
      subtitle: '湖南省人民政府与自然资源部、国家国防科技工业局、原国家安监总局共建高校',
      metrics: [
        { value: '3003.88 亩', label: '校园占地面积', detail: '建筑面积 120.05 万㎡' },
        { value: '21 个', label: '教学院设置', detail: '覆盖 11 个学科门类' },
        { value: '7 个', label: 'ESI 全球前 1% 学科', detail: '工程学、计算机、化学等' },
        { value: '95 个', label: '本科专业', detail: '24 个国家级一流本科专业' },
      ],
      bullets: [
        '图书馆藏书 308.5 万余册，教学科研仪器设备总值 9.585 亿元。',
        '现有教职工 2700 余人，专任教师 1840 人，博士学位教师占比 74%。',
      ],
      notes: '第 2 页：用四组官方核心数据直观展示办学规模与师资力量。',
    },
    {
      layout: 'timeline',
      title: '办学历史与发展脉络',
      subtitle: '七十余载薪火相传，工师融合特色鲜明',
      steps: [
        { year: '1949', title: '湘北建设学院', detail: '学校办学肇始于 1949 年成立的湘北建设学院。' },
        { year: '1958', title: '湘潭师专建立', detail: '在原址建立湘潭师范专科学校，1985 年升格为湘潭师范学院。' },
        { year: '1978', title: '湘潭煤炭学院', detail: '原煤炭工业部部属本科院校创建，后更名为湘潭矿业学院、湘潭工学院。' },
        { year: '2003', title: '合并组建湖科大', detail: '湘潭工学院与湘潭师范学院正式合并组建湖南科技大学。' },
        { year: '2025+', title: '多方共建新阶段', detail: '入选湖南省「双一流」建设高校，推进创新科大、人文科大建设。' },
      ],
      notes: '第 3 页：梳理从 1949 年到 2003 年合并及新时代共建的发展历程。',
    },
    {
      layout: 'cards',
      title: '学科体系与人才培养特色',
      subtitle: '理工见长、文理渗透、工师融合的综合性学科格局',
      cards: [
        {
          title: '学位授权体系',
          bullets: [
            '9 个一级学科博士后科研流动站',
            '9 个博士学位授权一级学科',
            '30 个硕士学位授权一级学科',
            '20 个硕士专业学位授权类别',
          ],
        },
        {
          title: '优势与重点学科',
          bullets: [
            '1 个湖南省「世界一流培育学科」',
            '5 个湖南省「十四五」重点学科',
            '3 个国防特色学科',
            '工程学、计算机科学、材料科学等 7 学科居 ESI 前 1%',
          ],
        },
        {
          title: '代表性教学院',
          bullets: [
            '资源环境与安全工程学院、土木/机电学院',
            '计算机科学与工程学院、信息与电气工程学院',
            '齐白石艺术学院、黎锦晖音乐学院、人文与教育学院',
          ],
        },
      ],
      notes: '第 4 页：重点介绍硕博点规模、ESI 学科与特色学院。',
    },
    {
      layout: 'closing',
      tag: 'WELCOME TO HNUST',
      title: '唯实惟新 · 至诚致志',
      subtitle: '诚邀走进湖南科技大学，共赴创新与奋进之旅',
      meta: '官方网站：www.hnust.edu.cn  |  湖南 · 湘潭',
      notes: '第 5 页：结语与致谢，呼应校训。',
    },
  ],
};

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-b3-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    });
}

function makeJsonResponse(status, body, extra = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: Boolean(extra.redirected),
    type: extra.type || 'basic',
    headers: new Map(Object.entries(extra.headers || {})),
    text: async () => raw,
    arrayBuffer: async () => Buffer.from(raw, 'utf8'),
  };
}

const tests = [
  {
    name: '1. 导出工具定义与负责人任务能力格式符合内置写手协议',
    fn: async () => {
      assert.equal(Array.isArray(TOOLBOX_TOOL_DEFS), true);
      assert.equal(TOOLBOX_TOOL_DEFS.length, 3);
      const names = TOOLBOX_TOOL_DEFS.map((t) => {
        assert.equal(t.type, 'function');
        assert.equal(typeof t.function.name, 'string');
        assert.equal(typeof t.function.description, 'string');
        assert.equal(t.function.parameters.type, 'object');
        return t.function.name;
      });
      assert.deepEqual(names, ['create_pptx', 'create_report', 'generate_image']);
      assert.equal(TOOLBOX_TASK_CAPABILITIES.length, 3);
      assert.ok(TOOLBOX_TASK_CAPABILITIES.some((c) => c.blockType === 'pptx'));
      assert.ok(TOOLBOX_TASK_CAPABILITIES.some((c) => c.blockType === 'report'));
    },
  },
  {
    name: '2. 真机场景：「做一份 5 页介绍湖南科技大学的 PPT」生成标准可打开 .pptx 并通过 OOXML 校验',
    fn: async () => {
      await withTempDir(async (dir) => {
        const exec = createToolboxExecutor({ sandboxRealPath: dir });
        const res = await exec.executeTool('create_pptx', HNUST_5_SLIDE_SPEC);
        assert.equal(res.ok, true, res.detail);
        assert.equal(res.slideCount, 5);
        assert.equal(res.path, 'hnust-intro-5pages.pptx');
        assert.ok(res.bytes > 4000);
        assert.deepEqual(exec.getConfirmedWrites(), ['hnust-intro-5pages.pptx']);

        const buf = fs.readFileSync(res.absPath);
        const inspected = inspectZip(buf);
        assert.equal(inspected.ok, true, inspected.error);

        for (const reqEntry of [
          '[Content_Types].xml',
          '_rels/.rels',
          'ppt/presentation.xml',
          'ppt/_rels/presentation.xml.rels',
          'ppt/slideMasters/slideMaster1.xml',
          'ppt/slideLayouts/slideLayout1.xml',
          'ppt/theme/theme1.xml',
          'ppt/slides/slide1.xml',
          'ppt/slides/slide2.xml',
          'ppt/slides/slide3.xml',
          'ppt/slides/slide4.xml',
          'ppt/slides/slide5.xml',
          'ppt/notesSlides/notesSlide1.xml',
          'docProps/app.xml',
        ]) {
          assert.ok(inspected.entries.has(reqEntry), `缺少 OOXML 条目：${reqEntry}`);
        }
        assert.ok(inspected.entries.get('docProps/app.xml').toString('utf8').includes('<Slides>5</Slides>'));
        assert.ok(inspected.entries.get('ppt/slides/slide1.xml').toString('utf8').includes('湖南科技大学'));
        assert.ok(inspected.entries.get('ppt/slides/slide2.xml').toString('utf8').includes('3003.88 亩'));
        assert.ok(inspected.entries.get('ppt/slides/slide3.xml').toString('utf8').includes('2003'));
      });
    },
  },
  {
    name: '3. PPT 支持嵌入本地 PNG 图片与全部版式及 XML 特殊字符转义',
    fn: async () => {
      await withTempDir(async (dir) => {
        fs.writeFileSync(path.join(dir, 'cover.png'), TINY_PNG);
        const exec = createToolboxExecutor({ sandboxRealPath: dir });
        const res = await exec.executeTool('create_pptx', {
          path: 'decks/full.pptx',
          title: 'A & B <测试> "演示"',
          theme: 'tech',
          slides: [
            { layout: 'cover', title: '封面 & <标签>', imagePath: 'cover.png' },
            { layout: 'bullets', title: '要点', bullets: ['条目 1 & 2', '条目 <3>'], imagePath: 'cover.png' },
            { layout: 'two-column', title: '双栏', left: { title: '左', bullets: ['L1'] }, right: { title: '右', bullets: ['R1'] } },
            { layout: 'closing', title: '致谢' },
          ],
        });
        assert.equal(res.ok, true, res.detail);
        assert.equal(res.slideCount, 4);
        const inspected = inspectZip(fs.readFileSync(res.absPath));
        assert.equal(inspected.ok, true, inspected.error);
        assert.ok(inspected.entries.has('ppt/media/image1.png'));
        assert.ok(inspected.entries.has('ppt/media/image2.png'));
        assert.ok(inspected.entries.get('[Content_Types].xml').toString('utf8').includes('Extension="png"'));
      });
    },
  },
  {
    name: '4. 报告工具 create_report 同时生成 .docx 与 .pdf（format: both），含中文、表格、列表、引用、代码块与分页',
    fn: async () => {
      await withTempDir(async (dir) => {
        const exec = createToolboxExecutor({ sandboxRealPath: dir });
        const longPara = '这是一段用于验证自动折行和分页能力的中文测试段落，包含英文字母 ABC123 与标点符号。'.repeat(25);
        const res = await exec.executeTool('create_report', {
          path: 'reports/hnust-report',
          format: 'both',
          title: '湖南科技大学调研报告',
          subtitle: '校园概况与学科发展分析',
          author: '学生调研组',
          date: '2026-12-03',
          abstract: '本报告整理湖南科技大学的办学历史、核心数据与学科特色。',
          sections: [
            {
              heading: '一、学校概况',
              level: 1,
              body: longPara,
              bullets: ['位于湖南省湘潭市', '校训：唯实惟新，至诚致志'],
              quote: '倡导严谨治学，坚持与时俱进，崇尚以德为先。',
            },
            {
              heading: '二、关键数据对比',
              level: 2,
              table: {
                headers: ['指标', '数值', '说明'],
                rows: [
                  ['占地面积', '3003.88 亩', '建筑面积 120.05 万㎡'],
                  ['教学院', '21 个', '覆盖 11 个学科门类'],
                  ['ESI 前 1% 学科', '7 个', '工程学、计算机科学等'],
                ],
              },
              code: 'const school = "HNUST";\nconsole.log(school);',
              pageBreak: true,
            },
            {
              heading: '三、结论与建议',
              level: 1,
              numbered: ['持续推进工师融合特色发展', '强化国家级一流本科专业建设'],
            },
          ],
        });

        assert.equal(res.ok, true, res.detail);
        assert.equal(res.format, 'both');
        assert.equal(res.docxPath, 'reports/hnust-report.docx');
        assert.equal(res.pdfPath, 'reports/hnust-report.pdf');

        const docxAbs = path.join(dir, res.docxPath);
        const docxZip = inspectZip(fs.readFileSync(docxAbs));
        assert.equal(docxZip.ok, true, docxZip.error);
        assert.ok(docxZip.entries.has('word/document.xml'));
        assert.ok(docxZip.entries.has('word/styles.xml'));
        assert.ok(docxZip.entries.has('word/numbering.xml'));
        const docXml = docxZip.entries.get('word/document.xml').toString('utf8');
        assert.ok(docXml.includes('湖南科技大学调研报告'));
        assert.ok(docXml.includes('3003.88 亩'));

        const pdfAbs = path.join(dir, res.pdfPath);
        const pdfText = fs.readFileSync(pdfAbs, 'latin1');
        assert.ok(pdfText.startsWith('%PDF-1.4\n'));
        assert.ok(pdfText.includes('/BaseFont /STSong-Light'));
        assert.ok(pdfText.includes('/Encoding /UniGB-UTF16-H'));
        assert.ok(pdfText.includes('xref\n'));
        assert.ok(pdfText.trimEnd().endsWith('%%EOF'));
        assert.ok(res.files[1].pageCount >= 2, `期望至少 2 页，实际 ${res.files[1].pageCount}`);
      });
    },
  },
  {
    name: '5. 智谱图片生成：默认免费草稿 cogview-3-flash 落盘，且免费档失败绝不自动切付费',
    fn: async () => {
      await withTempDir(async (dir) => {
        const calls = [];
        const stubFetch = async (url, init) => {
          calls.push({ url, init });
          if (String(url).includes('/images/generations')) {
            const body = JSON.parse(init.body);
            assert.equal(body.model, FREE_DRAFT_MODEL);
            assert.equal(init.redirect, 'error');
            return makeJsonResponse(200, {
              data: [{ b64_json: TINY_PNG.toString('base64') }],
            });
          }
          throw new Error(`unexpected url: ${url}`);
        };

        const exec = createToolboxExecutor({
          sandboxRealPath: dir,
          hostConfig: { zhipu: { apiKey: 'fakezhipuid.fakezhipusec' } },
          fetchFn: stubFetch,
        });
        const okRes = await exec.executeTool('generate_image', {
          path: 'assets/campus-draft.png',
          prompt: '湖南科技大学樱花园春日风景，写实插画风格',
        });
        assert.equal(okRes.ok, true, okRes.detail);
        assert.equal(okRes.model, FREE_DRAFT_MODEL);
        assert.equal(okRes.tier, 'free');
        assert.equal(okRes.free, true);
        assert.equal(okRes.autoFallbackToPaid, false);
        assert.equal(calls.length, 1);
        assert.deepEqual(fs.readFileSync(okRes.absPath), TINY_PNG);

        let failCalls = 0;
        const failFetch = async () => {
          failCalls += 1;
          return makeJsonResponse(429, {
            error: { code: '1302', message: '并发限流 key=fakezhipuid.fakezhipusec' },
          });
        };
        const execFail = createToolboxExecutor({
          sandboxRealPath: dir,
          hostConfig: { zhipu: { apiKey: 'fakezhipuid.fakezhipusec' } },
          fetchFn: failFetch,
        });
        const failRes = await execFail.executeTool('generate_image', {
          path: 'assets/fail.png',
          prompt: '测试限流',
        });
        assert.equal(failRes.ok, false);
        assert.equal(failCalls, 1, '免费档失败绝不可自动重试切付费');
        assert.equal(failRes.model, FREE_DRAFT_MODEL);
        assert.equal(failRes.autoFallbackToPaid, false);
        assert.equal(failRes.detail.includes('fakezhipusec'), false, '两段式密钥必须脱敏');
        assert.equal(failRes.detail.includes('fakezhipuid'), false, '两段式密钥前段也必须脱敏');
      });
    },
  },
  {
    name: '6. 智谱图片付费档红线卡门控：未批准零请求弹卡、拒绝零请求、批准才放行',
    fn: async () => {
      await withTempDir(async (dir) => {
        let networkCalls = 0;
        const countingFetch = async (_url, init) => {
          networkCalls += 1;
          const body = JSON.parse(init.body);
          return makeJsonResponse(200, {
            data: [{ b64_json: TINY_PNG.toString('base64') }],
            model: body.model,
          });
        };

        const execNoCb = createToolboxExecutor({
          sandboxRealPath: dir,
          hostConfig: { zhipu: { apiKey: 'fakezhipuid.fakezhipusec' } },
          fetchFn: countingFetch,
        });
        const needCard = await execNoCb.executeTool('generate_image', {
          path: 'assets/hd.png',
          prompt: '高清宣传海报',
          tier: 'paid',
          reason: '需要印刷级高清海报',
        });
        assert.equal(needCard.ok, false);
        assert.equal(needCard.needsApproval, true);
        assert.equal(needCard.error, 'PAID_APPROVAL_REQUIRED');
        assert.equal(needCard.approvalCard.riskLevel, 'red');
        assert.equal(needCard.approvalCard.model, DEFAULT_PAID_MODEL);
        assert.equal(networkCalls, 0, '未批准绝不能发网络请求');

        const sneak = await execNoCb.executeTool('generate_image', {
          path: 'assets/sneak.png',
          prompt: '偷切付费测试',
          tier: 'free',
          model: 'glm-image',
        });
        assert.equal(sneak.ok, false);
        assert.equal(sneak.needsApproval, true);
        assert.equal(sneak.error, 'PAID_APPROVAL_REQUIRED');
        assert.equal(networkCalls, 0);

        let cardSeen = null;
        const execDeny = createToolboxExecutor({
          sandboxRealPath: dir,
          hostConfig: { zhipu: { apiKey: 'fakezhipuid.fakezhipusec' } },
          fetchFn: countingFetch,
          confirmPaidImage: async (card) => {
            cardSeen = card;
            return { approved: false };
          },
        });
        const denied = await execDeny.executeTool('generate_image', {
          path: 'assets/denied.png',
          prompt: '付费图',
          tier: 'paid',
        });
        assert.equal(denied.ok, false);
        assert.equal(denied.error, 'PAID_APPROVAL_DENIED');
        assert.ok(cardSeen && cardSeen.riskLevel === 'red');
        assert.equal(networkCalls, 0);

        const execApprove = createToolboxExecutor({
          sandboxRealPath: dir,
          hostConfig: { zhipu: { apiKey: 'fakezhipuid.fakezhipusec' } },
          fetchFn: countingFetch,
          confirmPaidImage: async () => ({ approved: true }),
        });
        const approved = await execApprove.executeTool('generate_image', {
          path: 'assets/approved.png',
          prompt: '高清海报',
          tier: 'paid',
          model: 'cogview-4',
        });
        assert.equal(approved.ok, true, approved.detail);
        assert.equal(approved.model, 'cogview-4');
        assert.equal(approved.tier, 'paid');
        assert.equal(networkCalls, 1);
        assert.ok(fs.existsSync(approved.absPath));
      });
    },
  },
  {
    name: '7. 沙盒安全边界：拒越界路径、拒敏感文件名、拒写集外与只读模式、拒非官方主机与重定向',
    fn: async () => {
      await withTempDir(async (dir) => {
        const exec = createToolboxExecutor({
          sandboxRealPath: dir,
          allowedPaths: ['docs/'],
        });

        const r1 = await exec.executeTool('create_pptx', { path: path.join('..', 'out.pptx'), slides: [{ title: 'x' }] });
        assert.equal(r1.ok, false);
        assert.equal(r1.error, 'OUTSIDE_ROOT');

        const sensitiveName = ['.', 'en', 'v.pptx'].join('');
        const r2 = await exec.executeTool('create_pptx', { path: sensitiveName, slides: [{ title: 'x' }] });
        assert.equal(r2.ok, false);
        assert.equal(r2.error, 'SENSITIVE_PATH');

        const r4 = await exec.executeTool('create_pptx', { path: 'other/a.pptx', slides: [{ title: 'x' }] });
        assert.equal(r4.ok, false);
        assert.equal(r4.error, 'WRITE_NOT_APPROVED');

        const execRo = createToolboxExecutor({ sandboxRealPath: dir, mode: 'read-only' });
        const r5 = await execRo.executeTool('create_report', { path: 'r.docx', title: 't', abstract: 'a' });
        assert.equal(r5.ok, false);
        assert.equal(r5.error, 'READ_ONLY_MODE');

        const execBadHost = createToolboxExecutor({
          sandboxRealPath: dir,
          hostConfig: { zhipu: { apiKey: 'fakezhipuid.fakezhipusec', imageEndpoint: 'https://untrusted.invalid/api/paas/v4/images/generations' } },
          fetchFn: async () => { throw new Error('should not fetch'); },
        });
        const r6 = await execBadHost.executeTool('generate_image', { path: 'a.png', prompt: 'test' });
        assert.equal(r6.ok, false);
        assert.equal(r6.error, 'DISALLOWED_HOST');

        const execRedirect = createToolboxExecutor({
          sandboxRealPath: dir,
          hostConfig: { zhipu: { apiKey: 'fakezhipuid.fakezhipusec' } },
          fetchFn: async () => makeJsonResponse(302, '', { redirected: true }),
        });
        const r7 = await execRedirect.executeTool('generate_image', { path: 'a.png', prompt: 'test' });
        assert.equal(r7.ok, false);
        assert.equal(r7.error, 'REDIRECT_BLOCKED');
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

module.exports = { runAll, HNUST_5_SLIDE_SPEC };
