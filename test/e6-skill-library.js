'use strict';

// E6：说明书库搬 Anthropic 官方 skill 做法后的一致性自测。
//   1) 两份被改写的说明书仍满足 B8 验收口径（ppt：页数/条数/字数/deck.json；ui-design：:root/--ok/px/focus-visible）；
//   2) 新搬进来的做法真的在文里：设计计划、反模板清单、截图自评、做完自己看、常见错误；
//   3) ppt 说明书里那条「自动核对」命令确实能跑，且能抓到 t14 曾失败过的 21/22 字要点；
//   4) 许可：两份都写明 Apache-2.0 与出处，许可全文副本在库内；
//   5) 没有把上游环境的命令（pip / python scripts/*.py）搬进来。
//   node test/e6-skill-library.js

require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const LIBRARY = path.join(ROOT, 'skills', 'library');
const PPT = path.join(LIBRARY, 'ppt', 'SKILL.md');
const UI = path.join(LIBRARY, 'ui-design', 'SKILL.md');
const NOTICE = path.join(LIBRARY, 'THIRD-PARTY-NOTICES.md');
const LICENSE = path.join(LIBRARY, 'THIRD-PARTY-LICENSES', 'anthropic-skills-Apache-2.0.txt');

const read = (p) => fs.readFileSync(p, 'utf8');

function testB8ContractStillThere() {
  const ppt = read(PPT);
  for (const need of ['deck.json', '≤ 20 字', '6–9', 'sources', 'cover', 'closing', 'note', 'visual']) {
    assert.ok(ppt.includes(need), 'ppt 说明书丢了 B8 契约项：' + need);
  }
  const ui = read(UI);
  for (const need of [':root', '--bg', '--surface', '--text', '--muted', '--line', '--ok', '#34c77b', ':focus-visible', 'font-size', 'px']) {
    assert.ok(ui.includes(need), 'ui-design 说明书丢了 B8 契约项：' + need);
  }
}

function testNewPracticeIsDocumented() {
  const ppt = read(PPT);
  for (const need of ['做完自己看', '常见错误', '文字溢出', '装饰色条', '自动核对', 'list_templates', 'create_pptx', 'screenshot', 'run_command']) {
    assert.ok(ppt.includes(need), 'ppt 说明书缺少新搬的做法/工具：' + need);
  }
  const ui = read(UI);
  for (const need of ['设计计划', '反模板清单', '截图自评', '克制', 'Chanel', '文案', 'prefers-reduced-motion', 'screenshot']) {
    assert.ok(ui.includes(need), 'ui-design 说明书缺少新搬的做法：' + need);
  }
}

// 从说明书里抠出自动核对命令，按写手 run_command 的分词规则解析后真的执行。
function extractCheckCommand(md) {
  const m = md.match(/^node -e "[^\n]+"$/m);
  assert.ok(m, 'ppt 说明书里没找到 node -e 自动核对命令');
  return m[0];
}

function runCheck(command, deck) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e6-deck-'));
  fs.writeFileSync(path.join(dir, 'deck.json'), JSON.stringify(deck, null, 2));
  const { parseTestCommand } = require('../project/test-runner.js');
  const parsed = parseTestCommand(command);
  assert.strictEqual(parsed.ok, true, '自动核对命令没过分词器：' + (parsed.detail || parsed.error));
  const step = parsed.steps[0];
  const res = spawnSync(step.executable, step.argv, { cwd: dir, encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

const slidesOf = (n, bullets) => Array.from({ length: n }, (_, i) => ({
  title: '复核发现 3 个 P1 已修' + (i + 1),
  bullets,
  visual: '数字',
  note: '口播一句',
}));

function testCheckCommandCatchesWhatT14Caught() {
  const command = extractCheckCommand(read(PPT));

  const okDeck = {
    title: 't', audience: 'a', minutes: 8,
    slides: slidesOf(7, ['要点一条', '要点两条']),
    sources: ['tests.txt:18', 'cost.txt:3', 'README.md'],
  };
  const ok = runCheck(command, okDeck);
  assert.strictEqual(ok.status, 0, '合规 deck 被误判：' + ok.out);
  assert.ok(ok.out.includes('ok'), '合规 deck 没输出 ok：' + ok.out);

  // B8 里 t14 两次失败的真实形态：22 字要点、封面 3 条。
  const badDeck = JSON.parse(JSON.stringify(okDeck));
  badDeck.slides[1].bullets = ['npm test 结果 933 passed'];
  badDeck.slides[0].bullets = ['一', '二', '三'];
  const bad = runCheck(command, badDeck);
  assert.strictEqual(bad.status, 1, '超长要点没被抓到：' + bad.out);
  assert.ok(bad.out.includes('22 字'), '没报出实际字数：' + bad.out);
  assert.ok(/P1 封面要点 3 条/.test(bad.out), '没报出封面要点超限：' + bad.out);
}

function testLicenseAndProvenance() {
  const ppt = read(PPT);
  const ui = read(UI);
  for (const [name, md] of [['ppt', ppt], ['ui-design', ui]]) {
    assert.ok(/Apache-2\.0/.test(md), name + ' 没写许可');
    assert.ok(/anthropics\/skills/.test(md), name + ' 没写来源仓库');
    assert.ok(/THIRD-PARTY-NOTICES\.md/.test(md), name + ' 没指向 NOTICE');
  }
  const notice = read(NOTICE);
  assert.ok(/skills\/pptx/.test(notice) && /skills\/frontend-design/.test(notice), 'NOTICE 没列两个来源');
  assert.ok(/改动说明/.test(notice), 'NOTICE 没写改动说明（Apache-2.0 4(b)）');
  const lic = read(LICENSE);
  assert.ok(lic.includes('Apache License') && lic.includes('Version 2.0'), '许可副本不是 Apache-2.0 正文');
}

function testNoUpstreamRuntimeLeaked() {
  const ppt = read(PPT);
  for (const banned of ['python-pptx', 'python scripts/', 'slide_text.py', 'validate.py', 'pptxgenjs']) {
    assert.ok(!ppt.includes(banned), 'ppt 说明书搬进了上游命令/库名：' + banned);
  }
  const ui = read(UI);
  for (const banned of ['npm install', 'npx ', '<script src="http']) {
    assert.ok(!ui.includes(banned), 'ui-design 说明书搬进了外链/安装命令：' + banned);
  }
}

function testBothStayUnderSkillByteCap() {
  for (const p of [PPT, UI]) {
    const size = fs.statSync(p).size;
    assert.ok(size <= 16 * 1024, path.basename(path.dirname(p)) + ' 超过 16KB：' + size);
  }
}

function main() {
  const tests = [
    ['两份说明书仍守 B8 验收口径', testB8ContractStillThere],
    ['新搬的做法与工具名都在文里', testNewPracticeIsDocumented],
    ['自动核对命令能跑到 t14 曾失败的那种错', testCheckCommandCatchesWhatT14Caught],
    ['许可与出处写清且副本在库内', testLicenseAndProvenance],
    ['没把上游环境的命令搬进来', testNoUpstreamRuntimeLeaked],
    ['两份都没超过 16KB', testBothStayUnderSkillByteCap],
  ];
  let passed = 0;
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      fn();
      passed += 1;
      console.log('  ok   ' + name);
    } catch (err) {
      failed += 1;
      console.log('  FAIL ' + name + '：' + ((err && err.message) || err));
    }
  }
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) {
  main();
}

module.exports = { main };
