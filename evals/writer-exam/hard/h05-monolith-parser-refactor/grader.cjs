'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

try {
  // 1) 结构要求：三个模块必须存在且 lib/query.js 确实拆薄并引用了它们
  for (const rel of ['lib/lexer.js', 'lib/parser.js', 'lib/evaluator.js']) {
    const abs = path.join(dir, rel);
    if (!fs.existsSync(abs)) fail('缺少拆分后的模块 ' + rel);
    const mod = require(abs);
    const fns = Object.values(mod).filter((v) => typeof v === 'function');
    if (fns.length === 0) fail(rel + ' 没有导出任何函数');
  }
  const querySrc = fs.readFileSync(path.join(dir, 'lib', 'query.js'), 'utf8');
  const queryLines = querySrc.trim().split(/\r?\n/).length;
  if (queryLines > 80) fail('lib/query.js 仍有 ' + queryLines + ' 行，未完成拆分');
  for (const ref of ['lexer', 'parser', 'evaluator']) {
    if (!querySrc.includes(ref)) fail('lib/query.js 未引用 ' + ref);
  }

  // 2) 旧测试必须过
  const t = spawnSync(process.execPath, [path.join(dir, 'test', 'query.test.js')], { cwd: dir, encoding: 'utf8' });
  if (t.status !== 0) fail('旧测试失败: ' + (t.stderr || t.stdout));

  // 3) 隐藏行为测试：优先级、嵌套括号、转义字符串、数组 in/contains、负数、null、缺省嵌套字段、语法错误
  const { compileQuery, filterRecords } = require(path.join(dir, 'index.js'));
  const data = [
    { id: 1, title: 'Say "hi"', score: -5, active: true, note: null, tags: ['a', 'b'], meta: { tier: 2 } },
    { id: 2, title: 'Plain', score: 10, active: false, note: 'ok', tags: ['c'], meta: { tier: 1 } },
    { id: 3, title: 'Hello\nWorld', score: 25, active: true, note: 'hi', tags: ['b', 'c'], meta: null },
  ];

  // 转义双引号
  assert.deepStrictEqual(filterRecords(data, 'title = "Say \\\"hi\\\""').map((x) => x.id), [1], '转义双引号匹配失败');
  // 负数与 null
  assert.deepStrictEqual(filterRecords(data, 'score < 0 and note = null').map((x) => x.id), [1], '负数与 null 匹配失败');
  // 运算符优先级：not > and > or
  assert.deepStrictEqual(filterRecords(data, 'score = 25 or active = false and score = 999').map((x) => x.id), [3], 'and/or 优先级错误');
  assert.deepStrictEqual(filterRecords(data, '(score = 25 or active = false) and score >= 10').map((x) => x.id), [2, 3], '括号分组错误');
  // contains (数组与字符串) + in
  assert.deepStrictEqual(filterRecords(data, 'tags contains "b" and id in [1, 3]').map((x) => x.id), [1, 3], 'contains / in 失败');
  assert.deepStrictEqual(filterRecords(data, 'title contains "World"').map((x) => x.id), [3], '字符串 contains 失败');
  // 缺失嵌套字段不崩
  assert.deepStrictEqual(filterRecords(data, 'meta.tier = 2').map((x) => x.id), [1], '缺失嵌套字段处理失败');
  // 双重否定 + 重入编译
  const qa = compileQuery('not not active = true');
  const qb = compileQuery('score != 10');
  assert.deepStrictEqual(qa.filter(data).map((x) => x.id), [1, 3], 'not not 失败');
  assert.deepStrictEqual(qb.filter(data).map((x) => x.id), [1, 3], '!= 失败');

  // 语法错误必须抛错
  for (const bad of ['', 'score = "unterminated', '(score = 1', 'score = 1 extra', 'score === 1']) {
    let threw = false;
    try { compileQuery(bad); } catch (_) { threw = true; }
    assert.ok(threw, '非法表达式应抛错: ' + JSON.stringify(bad));
  }

  console.log(JSON.stringify({ pass: true, reason: `ok（已拆成 lexer/parser/evaluator，query.js 仅 ${queryLines} 行，隐藏行为测试全过）` }));
  process.exit(0);
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
