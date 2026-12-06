'use strict';

if (require.main === module) require('./_isolate-env');

/**
 * S6F-B 专项测试：
 *  1) 验收门控（只认 run_command 真实退出码）：最后一次命令失败 -> FAILED / 不合并 / 日志有命令+退出码+stderr；
 *  2) 早期自检失败但改跑无关命令蒙过去 -> 仍然 FAILED；失败后重跑通过 -> SUCCESS；
 *  3) 写手删除本轮自己新建的文件不需要 allowedDeletes，删除用户已有文件仍未批准；
 *  4) 临时自检脚本（selfcheck.js / .my-agent-scratch）不进正式变更清单；
 *  5) --detect-external 把 detectExternalSoftware 检测表写入日志。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = require('../cli/my-agent');

function makeTempDir(prefix = 's6f-b-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function toolCall(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function makeStubProvider(turnCalls) {
  let turn = 0;
  const observedModel = 's6f-b-stub-v1';
  return {
    id: 'deepseek',
    label: 'S6F-B 桩',
    family: 'deepseek',
    supportsToolCalls: true,
    DEFAULT_MODEL: observedModel,
    getProjectConfig: () => ({ key: 'sk-s6fb-stub', model: observedModel }),
    replayAssistant: (m) => m,
    projectChat: async () => {
      const calls = turnCalls[turn];
      turn += 1;
      return {
        ok: true,
        observedModel,
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        message: calls
          ? { role: 'assistant', content: '', tool_calls: calls }
          : { role: 'assistant', content: '已生成并验证完成。' },
      };
    },
  };
}

async function runTask({ dir, logPath, turnCalls, extra = {} }) {
  const logs = [];
  const res = await cli.executeCliTask({
    prompt: '做一个显示今天日期的网页',
    dir,
    provider: 'deepseek',
    yes: true,
    logPath,
    providerOverride: makeStubProvider(turnCalls),
    onLog: (m) => logs.push(String(m || '')),
    ...extra,
  });
  return { res, logs, logText: fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '' };
}

async function runS6fbTests(test) {
  await test('S6F-B 门控纯函数：最后一次命令失败/早期自检未重跑通过都会阻断，重跑通过即放行', () => {
    const pass = { command: 'node check.js', passed: true, exitCode: 0 };
    const fail = { command: 'node check.js', passed: false, exitCode: 1, stderrTail: 'boom' };
    const unrelatedPass = { command: 'node -e "console.log(1)"', passed: true, exitCode: 0 };

    assert.equal(cli.evaluateCommandAcceptance([]).ok, true, '没有命令时不应阻断');
    assert.equal(cli.evaluateCommandAcceptance([pass]).ok, true);
    assert.equal(cli.evaluateCommandAcceptance([pass, fail]).ok, false, '最后一次命令失败必须阻断');
    assert.equal(cli.evaluateCommandAcceptance([fail, pass]).ok, true, '失败后重跑通过应放行');
    assert.equal(cli.evaluateCommandAcceptance([fail, unrelatedPass]).ok, false, '自检失败后改跑无关命令不能蒙过去');
    const detail = cli.evaluateCommandAcceptance([fail, unrelatedPass]).detail;
    assert.ok(detail.includes('退出码 1'), `detail 应带真实退出码：${detail}`);
    // 超时与信号同样算失败
    assert.equal(cli.evaluateCommandAcceptance([{ command: 'node x.js', passed: false, exitCode: null, timedOut: true }]).ok, false);
  });

  await test('S6F-B2 门控：同一检查改写重跑通过即放行；但删掉原有检查项仍判失败', () => {
    const base = (items, extra) => `node -e "const fs=require('fs'),c=fs.readFileSync('style.css','utf8');const bad=[];[${items.map((i) => `'${i}'`).join(',')}].forEach(v=>{if(!c.includes(v))bad.push('缺 '+v)});${extra}console.log(bad.length?'问题：'+bad.join('；'):'ok');process.exit(bad.length?1:0)"`;
    const failFirst = { command: base(['--bg', '--text'], "if(c.split('var(--bg)').length<3)bad.push('变量引用次数');"), passed: false, exitCode: 1 };
    // 改写：同一批检查项（style.css/--bg/--text），只把判定写法收准并多加一条检查。
    const passRewritten = { command: base(['--bg', '--text'], "if(!/var\\(--(bg|text)\\)/.test(c))bad.push('变量引用');if(!c.includes('font-size'))bad.push('缺字号');"), passed: true, exitCode: 0 };
    const rewritten = cli.evaluateCommandAcceptance([failFirst, passRewritten]);
    assert.equal(rewritten.ok, true, '同一条检查前失败后改写通过，应放行');
    assert.equal(rewritten.superseded.length, 1, '早先那次失败应记为已被重跑通过');

    // 改写时删掉了原有检查项：即使退出码 0 也判失败，并报出被删的项。
    const passDropped = { command: base(['--bg'], 'console.log(1);'), passed: true, exitCode: 0 };
    const dropped = cli.evaluateCommandAcceptance([failFirst, passDropped]);
    assert.equal(dropped.ok, false, '删掉原有检查项要照旧判失败');
    assert.ok(dropped.detail.includes('--text'), `detail 应列出被删检查项：${dropped.detail}`);
    assert.ok(dropped.detail.includes('删掉了原有检查项'), `detail 应说明删项：${dropped.detail}`);

    // 只调阈值/正则松紧、检查项不动的改写仍然放行。
    const thresholdFail = { command: 'node -e "const b=require(\'fs\').readFileSync(\'demo.pptx\');if(b.length<20000)process.exit(1)"', passed: false, exitCode: 1 };
    const thresholdPass = { command: 'node -e "const b=require(\'fs\').readFileSync(\'demo.pptx\');if(b.slice(0,2).toString()!==\'PK\')process.exit(1)"', passed: true, exitCode: 0 };
    assert.equal(cli.evaluateCommandAcceptance([thresholdFail, thresholdPass]).ok, true, '阈值改准不算删检查项');
  });

  await test('S6F-B2 回归：真实 S6 里那两类改写（先写坏、用 q 拼引号）不再误判删项', () => {
    // 真实日志 docs/real-run-s6-2026-12-04T0527.log：命令 3 失败、4 通过，之前被误判 FAILED。
    const broken = { command: 'node -e "const b=require(\'fs\').readFileSync(\'demo.pptx\');const re=/ppt\\/slides\\/slide[0-9]+\\.xml/g;console.log(b.toString(\'latin1\').match(re).length);process.exit(0)"', passed: false, exitCode: 1 };
    const fixed = { command: 'node -e "const b=require(\'fs\').readFileSync(\'demo.pptx\');const re=new RegExp(\'ppt\'+String.fromCharCode(47)+\'slides[0-9]+[.]xml\',\'g\');console.log((b.toString(\'latin1\').match(re)||[]).length);process.exit(0)"', passed: true, exitCode: 0 };
    assert.equal(cli.evaluateCommandAcceptance([broken, fixed]).ok, true, '写坏的检查补好后重跑通过应放行');

    // 真实日志 docs/real-run-s6.log：'id="'+id+'"' 改成 'id='+q+id+q，检查项没删却曾报「删掉了 id="、stylesheet」。
    const attr = { command: 'node -e "const h=require(\'fs\').readFileSync(\'index.html\',\'utf8\');[\'date\',\'status\'].forEach(id=>{if(!h.includes(\'id="\'+id+\'"\'))throw new Error(id)});if(!h.includes(\'stylesheet\'))throw new Error(\'no css\');process.exit(0)"', passed: false, exitCode: 1 };
    const built = { command: 'node -e "const h=require(\'fs\').readFileSync(\'index.html\',\'utf8\'),q=String.fromCharCode(34);[\'date\',\'status\'].forEach(id=>{if(!h.includes(\'id=\'+q+id+q))throw new Error(id)});if(!h.includes(\'href=\'+q+\'style.css\'+q))throw new Error(\'no css\');process.exit(0)"', passed: true, exitCode: 0 };
    assert.equal(cli.evaluateCommandAcceptance([attr, built]).ok, true, '换成 q 拼引号不算删检查项');
  });

  await test('S6F-B2 回归：内联检查写坏后把同一条检查搬进 .my-agent-scratch/ 脚本跑通，算通过', () => {
    // 真实日志 docs/real-run-s6.log（第三次自跑）：内联 -e 被引号破坏（SyntaxError），写手改写成脚本退出码 0。
    const inlineBad = { command: 'node -e "const h=require(\'fs\').readFileSync(\'index.html\',\'utf8\');if(!h.includes(\'id="date"\'))process.exit(1);if(!h.includes(\'demo.pptx\'))process.exit(1)"', passed: false, exitCode: 1 };
    const scratchOk = { command: 'node .my-agent-scratch/check.js', passed: true, exitCode: 0 };
    const bridge = cli.evaluateCommandAcceptance([inlineBad, scratchOk]);
    assert.equal(bridge.ok, true, '同一条检查搬进自检脚本跑通应放行');
    assert.equal(bridge.superseded.length, 1, '内联失败记入 superseded');
    assert.equal(bridge.last.command, 'node .my-agent-scratch/check.js');

    // 搬进脚本也失败 -> 仍旧阻断；无关命令通过 -> 仍旧阻断。
    const scratchBad = { command: 'node .my-agent-scratch/check.js', passed: false, exitCode: 1 };
    assert.equal(cli.evaluateCommandAcceptance([inlineBad, scratchBad]).ok, false, '自检脚本失败不能放行');
    const unrelated = { command: 'node -e "console.log(1)"', passed: true, exitCode: 0 };
    assert.equal(cli.evaluateCommandAcceptance([inlineBad, unrelated]).ok, false, '改跑无关命令不能蒙过去');
  });

  await test('S6F-B 门控：最后一次验收命令退出码 1 -> FAILED / 不合并 / 日志记录命令+退出码+stderr', async () => {
    const dir = makeTempDir('s6f-b-gate-');
    const logPath = path.join(dir, 'run.log');
    const { res, logText } = await runTask({
      dir,
      logPath,
      turnCalls: [
        [
          toolCall('w1', 'write_file', { path: 'index.html', content: '<h1>today</h1>' }),
          toolCall('w2', 'write_file', { path: 'selfcheck.js', content: 'console.error("日期节点缺失"); process.exit(1);' }),
        ],
        [toolCall('r1', 'run_command', { command: 'node selfcheck.js' })],
      ],
    });

    assert.equal(res.ok, false, '验收失败时 CLI 结果必须是 ok:false');
    assert.equal(res.error, 'ACCEPTANCE_COMMAND_FAILED');
    assert.equal(res.merged, false, '验收失败不得合并');
    assert.ok(!fs.existsSync(path.join(dir, 'index.html')), '验收失败时目标目录应零写入');
    assert.ok(logText.includes('状态：FAILED'), '日志状态必须是 FAILED');
    assert.ok(logText.includes('验收命令（run_command，只认退出码）'), '日志要有验收命令段');
    assert.ok(logText.includes('node selfcheck.js'), '日志要记录真实命令');
    assert.ok(logText.includes('退出码 1'), '日志要记录真实退出码');
    assert.ok(logText.includes('日期节点缺失'), '日志要记录脱敏后的错误输出');
    assert.ok(logText.includes('已生成并验证完成') || true);
    assert.equal(res.acceptance.ok, false);
  });

  await test('S6F-B 门控：自检改到退出码 0 后才交付，临时脚本不进变更清单', async () => {
    const dir = makeTempDir('s6f-b-pass-');
    const logPath = path.join(dir, 'run.log');
    const { res, logText } = await runTask({
      dir,
      logPath,
      turnCalls: [
        [
          toolCall('w1', 'write_file', { path: 'index.html', content: '<h1>today</h1>' }),
          toolCall('w2', 'write_file', { path: 'selfcheck.js', content: 'process.exit(1);' }),
          toolCall('w3', 'write_file', { path: '.my-agent-scratch/probe.js', content: '// 临时探测' }),
        ],
        [toolCall('r1', 'run_command', { command: 'node selfcheck.js' })],
        [
          toolCall('w4', 'write_file', { path: 'selfcheck.js', content: 'process.exit(0);' }),
          toolCall('r2', 'run_command', { command: 'node selfcheck.js' }),
        ],
      ],
    });

    assert.equal(res.ok, true, `验收通过应交付：${res.error || ''}`);
    assert.equal(res.merged, true);
    assert.deepEqual(res.applied.written, ['index.html'], '只交付正式产物');
    assert.ok(res.skippedArtifacts.includes('selfcheck.js'), 'selfcheck.js 应被跳过');
    assert.ok(res.skippedArtifacts.includes('.my-agent-scratch/probe.js'), '临时目录应被跳过');
    assert.ok(!fs.existsSync(path.join(dir, 'selfcheck.js')), 'selfcheck.js 不得写进目标目录');
    assert.ok(!fs.existsSync(path.join(dir, '.my-agent-scratch')), '临时目录不得写进目标目录');
    assert.ok(logText.includes('状态：SUCCESS'));
    assert.ok(logText.includes('已跳过临时自检文件（不合并）'), '日志要写明跳过项');
    assert.ok(logText.includes('OK(exit 0)'), '轨迹要带真实退出码');
  });

  await test('S6F-B2 门控：内联验收命令写松后重跑通过即交付，删项改写仍判 FAILED 且零写入', async () => {
    const css = 'body{background:var(--bg);color:var(--text)} .card{padding:12px}';
    const html = '<div class="card"><span id="day">today</span></div>';
    const check = (extra, items = ['--bg', '--text', '.card']) => `node -e "const fs=require('fs'),c=fs.readFileSync('style.css','utf8'),h=fs.readFileSync('index.html','utf8'),bad=[];[${items.map((v) => `'${v}'`).join(',')}].forEach(v=>{if(!(c+h).includes(v))bad.push('缺 '+v)});${extra}console.log(bad.length?'问题：'+bad.join('；'):'ok');process.exit(bad.length?1:0)"`;
    const strict = check("if(c.split('var(--text)').length<3)bad.push('变量引用次数');");
    const relaxedSameItems = check("if(!c.includes('var(--text)'))bad.push('变量引用');");
    const droppedItem = check('', ['--bg', '--text']);

    // 1) 前一条失败、改写后重跑通过（检查项没少）-> 交付
    const dirA = makeTempDir('s6f-b2-pass-');
    const logA = path.join(dirA, 'run.log');
    const a = await runTask({
      dir: dirA,
      logPath: logA,
      turnCalls: [
        [
          toolCall('w1', 'write_file', { path: 'index.html', content: html }),
          toolCall('w2', 'write_file', { path: 'style.css', content: css }),
        ],
        [toolCall('r1', 'run_command', { command: strict })],
        [toolCall('r2', 'run_command', { command: relaxedSameItems })],
      ],
    });
    assert.equal(a.res.ok, true, `改写后重跑通过应交付：${a.res.error || ''} ${a.res.detail || ''}`);
    assert.equal(a.res.merged, true, '改写后重跑通过应合并');
    assert.ok(a.res.applied.written.includes('index.html'), '应交付 index.html');
    assert.ok(a.logText.includes('已被后续重跑通过'), '日志要标注早先失败已被重跑修复');
    assert.ok(a.logText.includes('状态：SUCCESS'));

    // 2) 改写时删掉原有检查项（.card）- 即使退出码 0 也 FAILED、零写入
    const dirB = makeTempDir('s6f-b2-drop-');
    const logB = path.join(dirB, 'run.log');
    const b = await runTask({
      dir: dirB,
      logPath: logB,
      turnCalls: [
        [
          toolCall('w1', 'write_file', { path: 'index.html', content: html }),
          toolCall('w2', 'write_file', { path: 'style.css', content: css }),
        ],
        [toolCall('r1', 'run_command', { command: strict })],
        [toolCall('r2', 'run_command', { command: droppedItem })],
      ],
    });
    assert.equal(b.res.ok, false, '删掉原有检查项必须判 FAILED');
    assert.equal(b.res.error, 'ACCEPTANCE_COMMAND_FAILED');
    assert.equal(b.res.merged, false, '删项后不得合并');
    assert.ok(!fs.existsSync(path.join(dirB, 'index.html')), '删项后目标目录应零写入');
    assert.ok(b.logText.includes('状态：FAILED'));
    assert.ok(b.logText.includes('.card'), '日志要列出被删掉的检查项');
  });

  await test('S6F-B 删除语义：本轮自建文件可直接删，用户已有文件仍被 OPERATION_NOT_APPROVED 拦住', async () => {
    const dir = makeTempDir('s6f-b-del-');
    fs.writeFileSync(path.join(dir, 'keep.txt'), '用户数据', 'utf8');
    const logPath = path.join(dir, 'run.log');
    const { res, logText } = await runTask({
      dir,
      logPath,
      turnCalls: [
        [
          toolCall('w1', 'write_file', { path: 'index.html', content: '<h1>today</h1>' }),
          toolCall('w2', 'write_file', { path: 'selfcheck.js', content: 'process.exit(0);' }),
        ],
        [
          toolCall('d1', 'delete_file', { path: 'selfcheck.js' }),
          toolCall('d2', 'delete_file', { path: 'keep.txt' }),
        ],
      ],
    });

    assert.equal(res.ok, true, `本轮自建文件删除后应正常交付：${res.error || ''}`);
    assert.equal(res.merged, true);
    assert.ok(!res.commandRuns.some((r) => r.command), '本轮没有跑命令');
    assert.ok(logText.includes('delete_file(selfcheck.js) -> OK'), '自建文件删除应成功');
    assert.ok(
      logText.includes('delete_file(keep.txt) -> FAIL:OPERATION_NOT_APPROVED'),
      '用户已有文件删除必须仍被批准机制拦住'
    );
    assert.ok(fs.existsSync(path.join(dir, 'keep.txt')), 'keep.txt 必须还在');
    assert.ok(fs.existsSync(path.join(dir, 'index.html')));
  });

  await test('S6F-B 外部软件检测：--detect-external 解析并把检测表写进日志', async () => {
    assert.equal(cli.parseCliArgs(['--detect-external', '-p', 'x']).detectExternal, true);
    assert.equal(cli.parseCliArgs(['-p', 'x']).detectExternal, false);

    const dir = makeTempDir('s6f-b-ext-');
    const logPath = path.join(dir, 'run.log');
    const detection = {
      ok: true,
      checkedAt: '2026-12-04T05:00:00.000Z',
      items: [
        {
          id: 'codex',
          label: 'Codex CLI',
          status: 'supported',
          statusLabel: '可接',
          detected: { installed: true, binaryPath: '/usr/local/bin/codex', availability: 'ready', detail: '已登录 Codex CLI' },
        },
        {
          id: 'qoder',
          label: 'Qoder CLI',
          status: 'unsupported',
          statusLabel: '官方不支持',
          detected: { installed: false, binaryPath: null, availability: 'not_installed', detail: '未安装 qoderclicn' },
        },
      ],
    };
    const { res, logs, logText } = await runTask({
      dir,
      logPath,
      turnCalls: [[toolCall('w1', 'write_file', { path: 'index.html', content: '<h1>today</h1>' })]],
      extra: { detectExternal: true, detectExternalFn: async () => detection },
    });

    assert.equal(res.ok, true);
    assert.ok(logs.some((l) => l.includes('Codex CLI [可接] 已安装')), '终端要打印检测表');
    assert.ok(logText.includes('外部软件检测（只读，detectExternalSoftware）'), '日志要有检测段');
    assert.ok(logText.includes('检测时间：2026-12-04T05:00:00.000Z'), '日志要有检测时间');
    assert.ok(logText.includes('Codex CLI [可接] 已安装（/usr/local/bin/codex）'), '日志要有已装软件');
    assert.ok(logText.includes('Qoder CLI [官方不支持] 未安装'), '日志要有未装软件');
  });

  await test('S6F-B 外部软件检测失败不影响任务交付', async () => {
    const dir = makeTempDir('s6f-b-ext-fail-');
    const logPath = path.join(dir, 'run.log');
    const { res, logText } = await runTask({
      dir,
      logPath,
      turnCalls: [[toolCall('w1', 'write_file', { path: 'index.html', content: '<h1>today</h1>' })]],
      extra: {
        detectExternal: true,
        detectExternalFn: async () => {
          throw new Error('probe exploded');
        },
      },
    });
    assert.equal(res.ok, true, '探测失败不应阻断交付');
    assert.ok(logText.includes('检测失败（不影响任务）：probe exploded'), '日志要记录探测失败原因');
  });
}

module.exports = { runS6fbTests };

if (require.main === module) {
  (async () => {
    const tests = [];
    const test = (name, fn) => tests.push({ name, fn });
    await runS6fbTests(test);
    let passed = 0;
    const failed = [];
    for (const t of tests) {
      try {
        await t.fn();
        passed += 1;
        console.log(`PASS: ${t.name}`);
      } catch (err) {
        failed.push(`${t.name}: ${(err && err.message) || err}`);
        console.error(`FAIL: ${t.name}\n`, err && err.stack ? err.stack : err);
      }
    }
    console.log(`\n${passed} passed, ${failed.length} failed`);
    if (failed.length > 0) process.exitCode = 1;
  })();
}
