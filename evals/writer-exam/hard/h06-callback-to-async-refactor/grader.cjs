'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

async function main() {
  // 1) 源码必须重构为 Promise / async-await 风格
  const src = fs.readFileSync(path.join(dir, 'lib', 'queue.js'), 'utf8');
  if (!/\basync\b/.test(src) || !/\bawait\b/.test(src)) fail('lib/queue.js 未使用 async/await 重构');

  // 2) 旧回调测试必须通过
  const old = spawnSync(process.execPath, [path.join(dir, 'test', 'queue.test.js')], { cwd: dir, encoding: 'utf8', timeout: 15000 });
  if (old.status !== 0) fail('旧回调测试失败: ' + (old.stderr || old.stdout));

  const { createQueue } = require(path.join(dir, 'index.js'));

  // 3) 并发硬上限 + 重试期间不能提前 drain + 事件顺序
  const q = createQueue({ concurrency: 2, retries: 2, retryDelayMs: 15 });
  const log = [];
  let inFlight = 0;
  let peak = 0;
  q.on('start', (e) => log.push('start:' + e.id + '#' + e.attempt));
  q.on('retry', (e) => log.push('retry:' + e.id + '#' + e.attempt));
  q.on('done', (e) => log.push('done:' + e.id));
  q.on('fail', (e) => log.push('fail:' + e.id));
  q.on('drain', () => log.push('drain'));

  let flakyTries = 0;
  const p1 = q.runAsync(async () => {
    inFlight += 1; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight -= 1;
    return 'R1';
  }, { id: 'J1' });

  const p2 = q.runAsync(async () => {
    inFlight += 1; peak = Math.max(peak, inFlight);
    flakyTries += 1;
    await new Promise((r) => setTimeout(r, 10));
    inFlight -= 1;
    if (flakyTries < 2) throw new Error('flaky');
    return 'R2';
  }, { id: 'J2' });

  const p3 = q.runAsync(async () => {
    inFlight += 1; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight -= 1;
    throw new Error('always-bad');
  }, { id: 'J3', retries: 1 }).catch((e) => 'CAUGHT:' + e.message);

  const p4 = q.runAsync(async () => {
    inFlight += 1; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 10));
    inFlight -= 1;
    return 'R4';
  }, { id: 'J4' });

  const drainPromise = q.drain();
  const [v1, v2, v3, v4] = await Promise.all([p1, p2, p3, p4]);
  await drainPromise;

  assert.strictEqual(v1, 'R1');
  assert.strictEqual(v2, 'R2');
  assert.strictEqual(v3, 'CAUGHT:always-bad');
  assert.strictEqual(v4, 'R4');
  assert.ok(peak <= 2, '峰值并发超过 2，实际 ' + peak);
  assert.strictEqual(log[log.length - 1], 'drain', 'drain 必须在所有任务与重试彻底结束后触发，实际顺序: ' + log.join(','));
  assert.strictEqual(log.filter((x) => x === 'drain').length, 1, '一次批处理中 drain 不应提前重复触发，实际: ' + log.join(','));
  assert.ok(log.indexOf('retry:J2#1') < log.indexOf('start:J2#2'), 'J2 重试事件顺序错误');
  assert.ok(log.indexOf('fail:J3') > log.indexOf('retry:J3#1'), 'J3 失败应在重试之后');

  // 4) pause / resume 行为
  const q2 = createQueue({ concurrency: 1 });
  q2.pause();
  let started = false;
  const pausedJob = q2.runAsync(async () => { started = true; return 42; }, { id: 'P1' });
  await new Promise((r) => setTimeout(r, 25));
  assert.strictEqual(started, false, 'pause 状态下不应启动新任务');
  q2.resume();
  assert.strictEqual(await pausedJob, 42);
  await q2.drain();

  console.log(JSON.stringify({ pass: true, reason: 'ok（async/await 重构、runAsync/drain、并发上限、重试顺序与 pause/resume 全过）' }));
  process.exit(0);
}

main().catch((err) => fail(err && err.message ? err.message : String(err)));
