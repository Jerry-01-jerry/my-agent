require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseCliArgs, runRealRunS1 } = require('../cli/real-run-s1');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test('S1R ① CLI 参数解析（--primary / --also / --compact-threshold / --log / --stub）', async () => {
  const parsed = parseCliArgs(['--primary', 'deepseek', '--also', 'kimi,doubao', '--compact-threshold', '900', '--stub']);
  assert.strictEqual(parsed.primary, 'deepseek');
  assert.deepStrictEqual(parsed.also, ['kimi', 'doubao']);
  assert.strictEqual(parsed.compactThreshold, 900);
  assert.strictEqual(parsed.stub, true);
});

test('S1R ② 桩模型完整跑完 ①空文件夹日期网页 + ②中等项目触发压缩 + --also kimi/doubao，日志字段齐全且零密钥泄露', async () => {
  const dir = mkTmpDir('my-agent-s1r-log-');
  const logPath = path.join(dir, 'real-run-s1.log');
  try {
    const out = await runRealRunS1({
      primary: 'deepseek',
      also: ['kimi', 'doubao'],
      compactThreshold: 900,
      logPath,
      stub: true,
    });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.results.length, 4);
    assert.strictEqual(out.results[0].observedModel, 'deepseek-v4.1-flash');
    assert.strictEqual(out.results[0].hostVerifyExitCode, 0);
    assert.strictEqual(out.results[1].observedModel, 'deepseek-v4.1-flash');
    assert.ok(out.results[1].compactions.length >= 1, '用例②必须触发至少一次上下文压缩');
    assert.strictEqual(out.results[1].hostVerifyExitCode, 0);
    assert.strictEqual(out.results[2].observedModel, 'kimi-k2-0905-preview');
    assert.strictEqual(out.results[3].observedModel, 'doubao-seed-2.0');

    const logText = fs.readFileSync(logPath, 'utf8');
    assert.ok(logText.includes(`Node 版本：${process.version}`));
    assert.ok(logText.includes('deepseek-v4.1-flash'));
    assert.ok(logText.includes('kimi-k2-0905-preview'));
    assert.ok(logText.includes('doubao-seed-2.0'));
    assert.ok(logText.includes('上下文压缩'));
    assert.ok(!logText.includes('sk-stub-'), '日志中不得泄漏任何 key');
  } finally {
    rmDirSafe(dir);
  }
});

test('S1R ③ 回归：独立子进程跑 --also kimi,doubao 且真实经过 defaultSleep 间隔等待时绝不静默退出，必打印结果并写日志', async () => {
  const { spawnSync } = require('child_process');
  const dir = mkTmpDir('my-agent-s1r-subproc-');
  const logPath = path.join(dir, 'real-run-s1-pace.log');
  try {
    // 强制经过真实 defaultSleep（120ms），模拟真实 Kimi ≥25s 间隔在独立 CLI 进程里等待时事件循环不能提前排空
    const res = spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, '..', 'cli', 'real-run-s1.js'),
        '--stub',
        '--also', 'kimi,doubao',
        '--min-interval-ms', '120',
        '--log', logPath,
      ],
      { encoding: 'utf8', timeout: 20000 }
    );
    assert.strictEqual(res.status, 0, `子进程退出码应为 0，实际 ${res.status}，stderr=${res.stderr}`);
    assert.ok(res.stdout.includes('case1-kimi') && res.stdout.includes('case1-doubao'), `stdout 必须打印 kimi 与 doubao 结果，实际：\n${res.stdout}`);
    assert.ok(res.stdout.includes('S1 真跑完成：4 passed, 0 failed'), `stdout 必须打印汇总，实际：\n${res.stdout}`);
    assert.ok(fs.existsSync(logPath), '必须落盘日志文件');
    const logText = fs.readFileSync(logPath, 'utf8');
    assert.ok(logText.includes('case1-kimi') && logText.includes('case1-doubao'));
  } finally {
    rmDirSafe(dir);
  }
});

test('S1R ④ 回归：缺 key 失败场景仍打印报错并写完整日志（绝不零输出静默退出）', async () => {
  const { spawnSync } = require('child_process');
  const dir = mkTmpDir('my-agent-s1r-nokey-');
  const logPath = path.join(dir, 'real-run-s1-nokey.log');
  try {
    const res = spawnSync(
      process.execPath,
      [
        '-e',
        `require('./test/_isolate-env'); process.argv = [process.execPath, 'cli/real-run-s1.js', '--also', 'kimi,doubao', '--log', ${JSON.stringify(logPath)}]; require('./cli/real-run-s1.js').runRealRunS1({ primary: 'deepseek', also: ['kimi', 'doubao'], logPath: ${JSON.stringify(logPath)} }).then((o)=>{ console.log('DONE_OK=' + o.ok + ' COUNT=' + o.results.length); });`,
      ],
      { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 20000 }
    );
    assert.strictEqual(res.status, 0);
    assert.ok(res.stdout.includes('case1-kimi') && res.stdout.includes('NO_KEY'), `缺 key 必须明确打印 NO_KEY，实际：\n${res.stdout}`);
    assert.ok(fs.existsSync(logPath), '缺 key 场景也必须写入日志');
    const logText = fs.readFileSync(logPath, 'utf8');
    assert.ok(logText.includes('NO_KEY') && logText.includes('case1-doubao'));
  } finally {
    rmDirSafe(dir);
  }
});

async function main() {
  let passed = 0;
  let failed = 0;
  console.log('\n— S1R：S1 真跑脚本桩模型自证 —');
  for (const t of TESTS) {
    try {
      await t.fn();
      console.log(`  ok  ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`  FAIL ${t.name}`);
      console.error('      ', err && err.stack ? err.stack : err);
      failed += 1;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  main();
}

module.exports = { TESTS, main };
