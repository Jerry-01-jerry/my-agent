// R9-UI2：群聊第一轮全员并行、各自独立作答互不可见、失败/取消只影响自己；
// 第二轮必须由「让大家互相回应」触发，且每位都能看到第一轮全部回答。
// 纯逻辑测试（注入假 provider，不起 Electron、不发网络请求）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createGroupChat } = require('../group-chat');
const { detectLocal } = require('../router');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LABELS = {
  deepseek: 'DeepSeek',
  openai: 'GPT',
  kimi: 'Kimi',
  gemini: 'Gemini',
  doubao: '豆包',
};

// 假 provider 注册表：记录调用、起始/结束时间、并发峰值，便于断言“并行”。
function makeRegistry({ delays = {}, failures = {}, texts = {} } = {}) {
  const calls = [];
  const timeline = [];
  let inflightOpenai = 0;
  let maxInflightOpenai = 0;

  const map = {};
  for (const id of Object.keys(LABELS)) {
    map[id] = {
      id,
      label: LABELS[id],
      async chat(messages, options = {}) {
        const order = calls.length;
        calls.push({ id, messages: JSON.parse(JSON.stringify(messages)), options });
        const startedAt = Date.now();
        timeline.push({ id, phase: 'start', at: startedAt, order });
        if (id === 'openai') {
          inflightOpenai++;
          maxInflightOpenai = Math.max(maxInflightOpenai, inflightOpenai);
        }
        try {
          await sleep(delays[id] || 0);
          if (failures[id]) {
            return failures[id];
          }
          const text = texts[id] || `${LABELS[id]} 第一轮回答`;
          if (options.onDelta) options.onDelta(text);
          return { ok: true, message: { role: 'assistant', content: text } };
        } finally {
          if (id === 'openai') inflightOpenai--;
          timeline.push({ id, phase: 'end', at: Date.now(), order });
        }
      },
    };
  }

  return {
    calls,
    timeline,
    get maxInflightOpenai() {
      return maxInflightOpenai;
    },
    getProvider: (id) => map[id] || null,
    availabilityOf: async () => ({ authKind: 'apiKey', available: true }),
    getProviderStatus: async () =>
      Object.keys(LABELS).map((id) => ({
        id,
        label: LABELS[id],
        authKind: id === 'openai' ? 'cli' : 'apiKey',
        availability: 'ready',
        hasKey: true,
      })),
  };
}

function flattenText(messages) {
  return messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
}

async function runR9Ui2Tests(test) {
  await test('R9UI2-1 第一轮全员并行：请求几乎同时发出，总耗时≈最慢一家', async () => {
    const reg = makeRegistry({ delays: { deepseek: 60, openai: 80, kimi: 120 } });
    const gc = createGroupChat({ ...reg, detectLocal });
    const t0 = Date.now();
    const res = await gc.send({ text: '并行测速', memberIds: ['deepseek', 'openai', 'kimi'] });
    assert.strictEqual(res.ok, true);
    await res.done;
    const elapsed = Date.now() - t0;

    assert.deepStrictEqual(reg.calls.map((c) => c.id).sort(), ['deepseek', 'kimi', 'openai']);
    // 串行下总耗时至少 60+80+120=260ms；并行应接近最慢的 120ms
    assert.ok(elapsed < 240, `并行总耗时应接近最慢一家，实际 ${elapsed}ms`);
    assert.ok(elapsed >= 110, `总耗时不小于最慢一家，实际 ${elapsed}ms`);

    const starts = reg.timeline.filter((e) => e.phase === 'start');
    const ends = reg.timeline.filter((e) => e.phase === 'end');
    const lastStart = Math.max(...starts.map((e) => e.at));
    const firstEnd = Math.min(...ends.map((e) => e.at));
    assert.ok(lastStart <= firstEnd, '最后一家必须在第一家结束前就开始（真并行）');

    const replies = gc.getState().messages.filter((m) => m.kind === 'reply');
    assert.strictEqual(replies.length, 3);
    assert.ok(replies.every((m) => m.status === 'complete'));
  });

  await test('R9UI2-2 各自独立作答：第一轮互相看不到同轮回答', async () => {
    const reg = makeRegistry({ delays: { deepseek: 40, kimi: 10 } });
    const gc = createGroupChat({ ...reg, detectLocal });
    const res = await gc.send({ text: '互不可见测试', memberIds: ['deepseek', 'kimi'] });
    await res.done;

    const dsCall = reg.calls.find((c) => c.id === 'deepseek');
    const kimiCall = reg.calls.find((c) => c.id === 'kimi');
    const dsText = flattenText(dsCall.messages);
    const kimiText = flattenText(kimiCall.messages);

    assert.ok(dsText.includes('[用户] 互不可见测试'), '每位都能看到用户提问');
    assert.strictEqual(dsText.includes('[Kimi] Kimi 第一轮回答'), false, 'DeepSeek 不应看到 Kimi 同轮回答');
    assert.strictEqual(kimiText.includes('[DeepSeek] DeepSeek 第一轮回答'), false, 'Kimi 不应看到 DeepSeek 同轮回答');
    // 并行轮不能宣称“结合前面的讨论”或“第一位发言”
    for (const call of [dsCall, kimiCall]) {
      const sys = call.messages.find((m) => m.role === 'system').content;
      assert.ok(sys.includes('同时独立作答'), 'system 提示应说明本轮同时独立作答');
      assert.strictEqual(sys.includes('第一位发言'), false);
      assert.strictEqual(sys.includes('结合前面的讨论'), false);
    }
  });

  await test('R9UI2-3 一家失败只影响自己：其余照常完成，只多一条失败说明', async () => {
    const reg = makeRegistry({
      delays: { gemini: 20 },
      failures: { gemini: { ok: false, error: 'HTTP', status: 500, detail: 'boom' } },
    });
    const gc = createGroupChat({ ...reg, detectLocal });
    const res = await gc.send({ text: '一家失败', memberIds: ['deepseek', 'gemini', 'kimi'] });
    assert.strictEqual(res.ok, true);
    const done = await res.done;
    void done;

    const st = gc.getState();
    const replies = st.messages.filter((m) => m.kind === 'reply');
    const ok = replies.filter((m) => m.status === 'complete').map((m) => m.authorId).sort();
    const failed = replies.filter((m) => m.status === 'failed').map((m) => m.authorId);
    assert.deepStrictEqual(ok, ['deepseek', 'kimi']);
    assert.deepStrictEqual(failed, ['gemini']);

    const notices = st.messages.filter((m) => m.kind === 'notice' && m.authorId === 'gemini');
    assert.strictEqual(notices.length, 1);
    assert.ok(notices[0].text.includes('这轮没说上'), '沿用既有失败文案');
    assert.strictEqual(st.activeRun, null);
    assert.strictEqual(st.completedRounds, 1);
  });

  await test('R9UI2-4 取消一次停全部：所有在途成员被中止并标为 cancelled', async () => {
    const reg = makeRegistry({ delays: { deepseek: 400, kimi: 400, doubao: 400 } });
    const gc = createGroupChat({ ...reg, detectLocal });
    const res = await gc.send({ text: '取消测试', memberIds: ['deepseek', 'kimi', 'doubao'] });
    assert.strictEqual(res.ok, true);
    await sleep(40);

    const stopRes = gc.stop({ runId: res.runId });
    assert.strictEqual(stopRes.ok, true);
    assert.strictEqual(stopRes.stopped, true);
    await res.done;

    const signals = reg.calls.map((c) => c.options.signal);
    assert.strictEqual(signals.length, 3);
    assert.ok(signals.every((s) => s && s.aborted === true), '每个在途请求的信号都应被中止');

    const replies = gc.getState().messages.filter((m) => m.kind === 'reply');
    assert.strictEqual(replies.length, 3);
    assert.ok(replies.every((m) => m.status === 'cancelled'), '所有气泡都应标为已中断');
    assert.strictEqual(gc.getState().completedRounds, 0);
    assert.strictEqual(gc.getState().canContinue, false);
  });

  await test('R9UI2-5 不自动进第二轮；点按钮后每位都能看到第一轮全部回答', async () => {
    const reg = makeRegistry({ delays: { deepseek: 5, kimi: 5 } });
    const gc = createGroupChat({ ...reg, detectLocal });
    const r1 = await gc.send({ text: '第一轮议题', memberIds: ['deepseek', 'kimi'] });
    await r1.done;
    await sleep(20);

    assert.strictEqual(reg.calls.length, 2, '第一轮结束后不得自动发起第二轮');
    assert.strictEqual(gc.getState().canContinue, true);

    const r2 = await gc.continueRound({ memberIds: ['deepseek', 'kimi'] });
    assert.strictEqual(r2.ok, true);
    await r2.done;

    const secondRound = reg.calls.slice(2);
    assert.strictEqual(secondRound.length, 2);
    const ds2 = flattenText(secondRound[0].messages);
    const kimi2 = flattenText(secondRound[1].messages);
    assert.ok(ds2.includes('DeepSeek 第一轮回答'), '自己第一轮回答作为 assistant 上下文');
    assert.ok(ds2.includes('[Kimi] Kimi 第一轮回答'), '第二轮必须能看到第一轮其他人的回答');
    assert.ok(kimi2.includes('[Kimi] Kimi 第一轮回答'));
    assert.ok(kimi2.includes('[DeepSeek] DeepSeek 第一轮回答'), '第二轮必须能看到第一轮全部回答');
  });

  await test('R9UI2-6 @ 时只并行被点名的成员', async () => {
    const reg = makeRegistry({ delays: { deepseek: 30, kimi: 30 } });
    const gc = createGroupChat({ ...reg, detectLocal });
    const res = await gc.send({
      text: '@DeepSeek @Kimi 只问你们俩',
      memberIds: ['deepseek', 'openai', 'kimi', 'doubao'],
    });
    assert.strictEqual(res.ok, true);
    await res.done;
    assert.deepStrictEqual(reg.calls.map((c) => c.id).sort(), ['deepseek', 'kimi']);
  });

  await test('R9UI2-7 气泡同时出现 + Codex 同一时刻只有一个进程', async () => {
    const reg = makeRegistry({ delays: { deepseek: 20, openai: 30, kimi: 10 } });
    const events = [];
    const gc = createGroupChat({ ...reg, detectLocal, onEvent: (ev) => events.push(ev) });
    const res = await gc.send({ text: '气泡与 Codex', memberIds: ['deepseek', 'openai', 'kimi'] });
    await res.done;

    assert.strictEqual(reg.maxInflightOpenai, 1, '同一时刻只能有一个 Codex 进程');

    // 三个气泡的 message-add 必须都早于任何一次“流式结束”的 message-update
    const addIdx = events
      .map((ev, i) => ({ ev, i }))
      .filter(({ ev }) => ev.type === 'message-add' && ev.message && ev.message.kind === 'reply')
      .map(({ i }) => i);
    const firstUpdate = events.findIndex(
      (ev) => ev.type === 'message-update' && ev.message && ev.message.kind === 'reply'
    );
    assert.strictEqual(addIdx.length, 3, '三位成员各有一个气泡 add 事件');
    assert.ok(firstUpdate > addIdx[2], '所有气泡应在任何一位结算前就已同时出现');
    const replies = gc.getState().messages.filter((m) => m.kind === 'reply');
    assert.strictEqual(replies.length, 3, '所有成员的气泡都应存在');
  });

  await test('R9UI2-8 UI：按钮文案与并发“正在说”渲染', () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.ok(html.includes('>让大家互相回应<'), '按钮文案应为「让大家互相回应」');
    assert.ok(!html.includes('让他们接着讨论'), '旧按钮文案应移除');
    assert.ok(html.includes('function getSpeakingProviderIds()'), 'UI 应支持多位成员同时显示“正在说”');
    assert.ok(html.includes('const speakingIds = getSpeakingProviderIds();'), '成员栏应使用并发说者集合');
  });
}

module.exports = { runR9Ui2Tests };

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log('  ok  ' + name);
    } catch (err) {
      failed++;
      console.log('FAIL  ' + name + '\n      ' + (err && err.message));
    }
  };
  runR9Ui2Tests(test).then(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
}
