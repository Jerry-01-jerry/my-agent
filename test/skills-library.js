'use strict';

// 说明书库（skills/library/）自测：
//   1) 六份说明书都在，load_skill 能按名读到、不常驻提示词；
//   2) 名字校验拦得住 .. 与路径穿越，缺文件时干净报错；
//   3) 每份都写了出处与许可，且单份不超过 16KB（避免撑爆上下文）。
//   node test/skills-library.js

require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LIBRARY = path.join(ROOT, 'skills', 'library');
const EXPECTED = ['ui-design', 'ppt', 'report', 'code', 'review', 'permission'];

const { listSkillsInLibrary, loadSkillFromLibrary, LOAD_SKILL_TOOL_DEF } = require('../workers/harness-tools.js');

function testLibraryHasSixSkills() {
  const listed = listSkillsInLibrary(LIBRARY);
  assert.strictEqual(listed.ok, true);
  const names = listed.skills.map((s) => s.name).sort();
  assert.deepStrictEqual(names, [...EXPECTED].sort(), '说明书清单不符：' + names.join(','));
  for (const s of listed.skills) {
    assert.ok(s.title && s.title.length > 2, s.name + ' 缺首行标题');
    assert.ok(fs.existsSync(path.join(ROOT, s.path)), s.name + ' 路径不存在：' + s.path);
  }
}

function testLoadEachSkill() {
  for (const name of EXPECTED) {
    const got = loadSkillFromLibrary({ name, libraryRoot: LIBRARY });
    assert.strictEqual(got.ok, true, name + ' 读取失败：' + (got.detail || got.error));
    assert.strictEqual(got.skill, name);
    assert.strictEqual(got.clipped, false, name + ' 超过 16KB 被截断');
    assert.ok(got.content.includes('## 出处与许可'), name + ' 没写「出处与许可」');
    assert.ok(got.content.length > 400, name + ' 内容太短，像占位符');
  }
}

function testRejectsBadNames() {
  for (const bad of ['../providers', 'a/b', '..', 'x\\y']) {
    const got = loadSkillFromLibrary({ name: bad, libraryRoot: LIBRARY });
    assert.strictEqual(got.ok, false, '应拒绝非法名字：' + bad);
    assert.strictEqual(got.error, 'INVALID_SKILL_NAME');
  }
  const missing = loadSkillFromLibrary({ name: 'no-such-skill', libraryRoot: LIBRARY });
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.error, 'SKILL_NOT_FOUND');
}

function testToolDefIsOnDemandOnly() {
  assert.strictEqual(LOAD_SKILL_TOOL_DEF.function.name, 'load_skill');
  const desc = LOAD_SKILL_TOOL_DEF.function.description;
  assert.ok(/按需/.test(desc), '工具说明要写明按需读取');
  // 说明书正文不许出现在工具定义里（否则等于常驻提示词）
  assert.ok(!/## 做法/.test(JSON.stringify(LOAD_SKILL_TOOL_DEF)), '工具定义里混进了说明书正文');
}

function main() {
  const tests = [
    ['库里有六份说明书且路径正确', testLibraryHasSixSkills],
    ['每份都能按名读取且不截断', testLoadEachSkill],
    ['非法名字与不存在都干净报错', testRejectsBadNames],
    ['load_skill 只是按需工具，不是常驻正文', testToolDefIsOnDemandOnly],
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
