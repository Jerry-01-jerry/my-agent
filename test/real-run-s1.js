'use strict';

// S1R 自测：cli/real-run-s1.js 的桩模型链路必须在无网络、无 key 的情况下跑完两项，
// 并且真的触发一次上下文压缩、两位测试都判通过、日志不含 key。
//   node test/real-run-s1.js

require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'cli', 'real-run-s1.js');

function testStubChain() {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's1r-test-')), 's1.log');
  const env = { ...process.env };
  delete env.DEEPSEEK_API_KEY;
  delete env.MOONSHOT_API_KEY;
  const r = spawnSync(process.execPath, [SCRIPT, '--stub', '--out', out], { cwd: ROOT, encoding: 'utf8', timeout: 180000, env });
  assert.strictEqual(r.status, 0, '桩跑应退出 0，实际 ' + r.status + '\n' + (r.stderr || ''));
  const log = fs.readFileSync(out, 'utf8');
  assert.ok(/① 空文件夹做日期网页/.test(log), '日志缺少场景 ①');
  assert.ok(/② Campus Ledger 小改动/.test(log), '日志缺少场景 ②');
  assert.ok(/上下文压缩 \| 第 \d+ 轮 \d+→\d+ tokens/.test(log), '场景 ② 应触发一次压缩，实际日志没有压缩记录');
  const passes = log.match(/退出码 0，通过/g) || [];
  assert.ok(passes.length >= 2, '两项测试都应通过，实际通过条目 ' + passes.length);
  assert.ok(!/sk-[A-Za-z0-9]{8,}/.test(log), '日志里不该出现 key 样式字符串');
  assert.ok(/本文件不含任何 key/.test(log), '日志应声明脱敏');
}

function main() {
  const tests = [['桩模型跑完 S1 两个场景并触发压缩', testStubChain]];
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
