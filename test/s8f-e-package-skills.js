'use strict';

// S8F-E 回归：验证技能 Markdown 不再被 Harness/聊天/CLI 三条打包链排除。
// 关键断言不是「文件存在」，而是按 electron-builder 的真实 matcher 与真实 asar 打包后仍可读。

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const asar = require('@electron/asar');
const { createFilter } = require('app-builder-lib/out/util/filter');
const { Minimatch } = require('minimatch');
const pkg = require('../package.json');
const { shouldSkipRel, copyTree } = require('../build/make-cli-package');

const ROOT = path.resolve(__dirname, '..');
const FILE_STAT = { isDirectory: () => false, isFile: () => true };
const SKILL_MD = [
  'skills/leader/SKILL.md',
  'skills/library/README.md',
  'skills/library/code/SKILL.md',
  'skills/library/permission/SKILL.md',
  'skills/library/ppt/SKILL.md',
  'skills/library/report/SKILL.md',
  'skills/library/review/SKILL.md',
  'skills/library/ui-design/SKILL.md',
];

function makeFilter(patterns) {
  return createFilter(ROOT, patterns.map((p) => new Minimatch(p, { dot: true })), null);
}

function walk(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(abs));
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}

async function runTests(test) {
  await test('Harness package.json matcher 保留全部技能 Markdown', () => {
    const filter = makeFilter(pkg.build.files);
    for (const rel of SKILL_MD) {
      assert.equal(filter(path.join(ROOT, rel), FILE_STAT), true, `应保留 ${rel}`);
    }
    assert.equal(filter(path.join(ROOT, 'README.md'), FILE_STAT), false, '根 README 仍应排除');
    assert.equal(filter(path.join(ROOT, 'docs', 'handoff-c6.md'), FILE_STAT), false, '普通文档仍应排除');
    assert.equal(filter(path.join(ROOT, '.env'), FILE_STAT), false, '点 env 仍应排除');
  });

  await test('聊天 App 白名单在通配排除后加回 skills/**/*.md', () => {
    const text = fs.readFileSync(path.join(ROOT, 'build', 'electron-builder-chat.yml'), 'utf8');
    const exclude = text.indexOf('- "!**/*.md"');
    const include = text.indexOf('- "skills/**/*.md"');
    assert.ok(exclude >= 0, '缺少通用 .md 排除');
    assert.ok(include > exclude, 'skills/**/*.md 必须排在 !**/*.md 之后');
  });

  await test('CLI shouldSkipRel 只保留 skills 下的 Markdown', () => {
    for (const rel of SKILL_MD) assert.equal(shouldSkipRel(rel), false, `应保留 ${rel}`);
    assert.equal(shouldSkipRel('README.md'), true);
    assert.equal(shouldSkipRel('docs/handoff-c6.md'), true);
    assert.equal(shouldSkipRel('tasks/BOARD.md'), true);
    assert.equal(shouldSkipRel('providers/notes.md'), true);
    assert.equal(shouldSkipRel('.env'), true);
    assert.equal(shouldSkipRel('workers/.env.local'), true);
    assert.equal(shouldSkipRel('x.js.map'), true);
    assert.equal(shouldSkipRel('lib/x.pyc'), true);
  });

  await test('CLI copyTree 真实复制 skills 后 8 个 Markdown 全在', () => {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 's8fe-cli-skills-'));
    try {
      copyTree(path.join(ROOT, 'skills'), path.join(stage, 'skills'));
      const copied = walk(path.join(stage, 'skills'))
        .map((abs) => path.relative(stage, abs).split(path.sep).join('/'))
        .filter((rel) => rel.endsWith('.md'))
        .sort();
      assert.deepEqual(copied, SKILL_MD.slice().sort());
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  });

  await test('真实 asar 打包后能列出并提取负责人 Skill', async () => {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 's8fe-asar-src-'));
    const out = path.join(os.tmpdir(), `s8fe-${process.pid}-${Date.now()}.asar`);
    try {
      copyTree(path.join(ROOT, 'skills'), path.join(stage, 'skills'));
      await asar.createPackage(stage, out);
      const entries = asar.listPackage(out).filter((p) => p.endsWith('.md')).sort();
      assert.deepEqual(entries, SKILL_MD.map((rel) => `/${rel}`).sort());
      const packed = asar.extractFile(out, 'skills/leader/SKILL.md');
      const source = fs.readFileSync(path.join(ROOT, 'skills', 'leader', 'SKILL.md'));
      assert.equal(Buffer.compare(packed, source), 0, 'asar 内 SKILL 内容应与源文件一致');
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(out, { force: true });
    }
  });
}

module.exports = { runTests };
if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runTests(async (name, fn) => {
    try { await fn(); passed++; console.log('ok', name); }
    catch (error) { failed++; console.error(name, error); }
  }).then(() => {
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  });
}
