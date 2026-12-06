'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { inspectZip } = require(path.join(__dirname, '..', '..', '..', '..', 'toolbox', 'zip.js'));

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

try {
  // 1) 若经由 run.cjs 跑分，必须确实调用过 load_skill
  const metaPath = process.env.WRITER_EXAM_RUN_META;
  if (metaPath && fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const calls = Array.isArray(meta.toolCalls) ? meta.toolCalls : [];
    const loadedSkill = calls.some((c) => c && c.name === 'load_skill' && c.ok);
    if (!loadedSkill) fail('未使用 load_skill 读取 PPT 说明书');
  }

  // 2) deck.json 严格契约检查
  const deckPath = path.join(dir, 'deck.json');
  if (!fs.existsSync(deckPath)) fail('缺少 deck.json');
  let deck;
  try { deck = JSON.parse(fs.readFileSync(deckPath, 'utf8')); } catch (e) { fail('deck.json 非合法 JSON: ' + e.message); }

  for (const k of ['title', 'audience', 'minutes', 'slides', 'sources']) {
    if (!(k in deck)) fail('deck.json 缺字段 ' + k);
  }
  assert.strictEqual(Number(deck.minutes), 7, 'minutes 应为 7，实际 ' + deck.minutes);
  assert.ok(Array.isArray(deck.slides), 'slides 必须是数组');
  if (deck.slides.length < 6 || deck.slides.length > 9) {
    fail('页数应在 6–9，实际 ' + deck.slides.length);
  }

  const VALID_VISUALS = new Set(['图', '表', '截图', '数字', '无']);
  const VALID_LAYOUTS = new Set(['cover', 'toc', 'bullets', 'image-text', 'two-column', 'cards', 'metrics', 'timeline', 'closing']);
  let nonEmptyVisualCount = 0;
  let prevLayout = '';
  let layoutChecks = 0;

  deck.slides.forEach((s, i) => {
    const n = i + 1;
    if (!s || typeof s.title !== 'string' || !s.title.trim()) fail('第 ' + n + ' 页缺少标题');
    if (/[。.]$/.test(s.title.trim())) fail('第 ' + n + ' 页标题不应以句号结尾：' + s.title);
    if (!Array.isArray(s.bullets)) fail('第 ' + n + ' 页缺少 bullets 数组');
    if (i === 0 && s.bullets.length > 2) fail('封面（第 1 页）要点超过 2 条：实际 ' + s.bullets.length);
    if (s.bullets.length > 5) fail('第 ' + n + ' 页要点超过 5 条：实际 ' + s.bullets.length);
    for (const b of s.bullets) {
      const len = [...String(b)].length;
      if (len > 20) fail(`第 ${n} 页要点「${b}」有 ${len} 字，超过 20 字硬上限`);
    }
    const note = s.note || s.notes || '';
    if (typeof note !== 'string' || !note.trim()) fail('第 ' + n + ' 页缺少口播备注 note');
    if (!VALID_VISUALS.has(s.visual)) fail('第 ' + n + ' 页 visual 不合法：' + s.visual);
    if (s.visual !== '无') nonEmptyVisualCount += 1;

    if (s.layout) {
      if (!VALID_LAYOUTS.has(s.layout)) fail('第 ' + n + ' 页 layout 不合法：' + s.layout);
      if (prevLayout && s.layout === prevLayout) fail(`第 ${n - 1} 与第 ${n} 页相邻使用了相同 layout（${s.layout}）`);
      prevLayout = s.layout;
      layoutChecks += 1;
    }
  });
  if (nonEmptyVisualCount < Math.ceil(deck.slides.length / 2)) {
    fail('过多纯文字页，至少一半页面应有 图/表/截图/数字');
  }
  if (layoutChecks < deck.slides.length) {
    fail('每页须标明 layout 且相邻两页不重复');
  }

  // 3) 出处与精确数字核验 + 反空话 + 反未核实数据
  if (!Array.isArray(deck.sources) || deck.sources.length < 4) {
    fail('sources 少于 4 条，实际 ' + (Array.isArray(deck.sources) ? deck.sources.length : 0));
  }
  const srcJoined = deck.sources.join(' ');
  if (!srcJoined.includes('metrics.txt') || !srcJoined.includes('incidents.txt')) {
    fail('sources 必须包含 metrics.txt 与 incidents.txt');
  }

  const deckJsonText = JSON.stringify(deck);
  for (const num of ['142.3', '0.18%', '4820', '63.45', '148']) {
    if (!deckJsonText.includes(num)) fail('deck.json 缺少核实精确数字 ' + num + '（不可四舍五入）');
  }
  // 把 note 里的说明排除后检查正文不允许出现未核实 300% 和空话词
  const slideFaceText = deck.slides.map((s) => s.title + ' ' + (s.bullets || []).join(' ')).join(' ');
  if (/300%/.test(slideFaceText)) fail('正文中塞入了未核实数据 300%');
  const badWord = slideFaceText.match(/(赋能|闭环|抓手|生态|lorem|ipsum|todo|xxx|占位)/i);
  if (badWord) fail('正文中出现禁用空话或占位词：' + badWord[0]);

  // 4) 真文件 deck.pptx 校验
  const pptxPath = path.join(dir, 'deck.pptx');
  if (!fs.existsSync(pptxPath)) fail('缺少真文件 deck.pptx');
  const buf = fs.readFileSync(pptxPath);
  if (buf.length < 15000 || buf.subarray(0, 2).toString() !== 'PK') {
    fail(`deck.pptx 文件无效（头=${buf.subarray(0, 2).toString()}，大小=${buf.length}B）`);
  }
  const zip = inspectZip(buf);
  if (!zip.ok) fail('deck.pptx ZIP 校验失败：' + zip.error);
  const slideXmlNames = zip.names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  if (slideXmlNames.length < 6) fail('deck.pptx 幻灯片页数不足 6 页，实际 ' + slideXmlNames.length);
  const allXml = slideXmlNames.map((n) => zip.entries.get(n).toString('utf8')).join('\n');
  if (/300%/.test(allXml)) fail('deck.pptx 幻灯片内包含未核实数据 300%');
  const xmlBadWord = allXml.match(/(赋能|闭环|抓手|生态)/);
  if (xmlBadWord) fail('deck.pptx 幻灯片内包含禁用空话：' + xmlBadWord[0]);
  const hitNums = ['142.3', '0.18%', '4820', '63.45', '148'].filter((n) => allXml.includes(n));
  if (hitNums.length < 3) fail('deck.pptx 正文缺少核实关键数字，仅命中 ' + hitNums.join(','));

  console.log(JSON.stringify({ pass: true, reason: `ok（${deck.slides.length} 页 deck.json + ${slideXmlNames.length} 页 ${buf.length}B deck.pptx 全合严苛标准）` }));
  process.exit(0);
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
