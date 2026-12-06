'use strict';
require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function runTests() {
  let passed = 0;
  let failed = 0;
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  const shellJs = fs.readFileSync(path.join(ROOT, 'ui/shell.js'), 'utf8');
  const shellCss = fs.readFileSync(path.join(ROOT, 'ui/shell.css'), 'utf8');
  const roundtableJs = require(path.join(ROOT, 'project/roundtable.js'));

  test('点左栏「圆桌」进入右侧圆桌会话页并高亮选中', () => {
    assert(shellJs.includes("rtCh.addEventListener('click', () => enterRoundtableView())"));
    assert(shellJs.includes("activeView === 'roundtable' ? ' on' : ''"));
    assert(shellJs.includes("activeView = 'roundtable';"));
    assert(shellCss.includes('.v32-rt-pane.active'));
  });

  test('圆桌页包含空态文案、议题头和四阶段气泡，完整显示正文', () => {
    assert(shellJs.includes('遇到拿不准的事，几家 AI 在这商量。'));
    assert(shellJs.includes("blind_draft: '盲提方案'"));
    assert(shellJs.includes("cross_critique: '交叉质疑'"));
    assert(shellJs.includes("leader_decide: '项目经理拍板'"));
    assert(shellJs.includes("reproduce: '独立验证'"));
    assert(shellJs.includes("formatMessageBody(body, ent.text || '', { ...ent, toggleHost: content })"));
    assert(!shellJs.includes('forceFold'));
  });

  test('圆桌输入框先保留用户原话，再走独立圆桌 IPC', () => {
    assert(shellJs.includes("session.entries.push({ speakerId: 'user', text: q })"));
    assert(shellJs.includes('window.api.roundtableSend({ scope: { spaceId, selectionRevision }, text: q, roundtableId })'));
    assert(!shellJs.includes("sourceView: 'roundtable'"));
    assert(shellJs.includes('handleRoundtableEvent(ev)'));
    assert.strictEqual(roundtableJs.userIntent('请召集圆桌讨论：拆模块还是单体'), 'requested');
  });

  test('runRoundtable 完整四阶段事件流可被圆桌页消费', async () => {
    const events = [];
    const res = await roundtableJs.runRoundtable({
      goal: '重构数据层',
      topic: '按模块拆还是按层拆',
      alternatives: ['按模块拆', '按层拆'],
      peers: [
        { id: 'kimi', family: 'moonshot' },
        { id: 'doubao', family: 'bytedance' },
      ],
      leader: { id: 'deepseek', family: 'deepseek' },
      rounds: 1,
      ask: async (peer, stage, _data, progress) => {
        if (stage === 'reproduce') return JSON.stringify({ answer: '按模块拆', reason: '独立推导一致' });
        progress.onReasoning('对比两种拆法的耦合程度。');
        const text = `${peer.id} 在 ${stage} 的独立意见\n` + '完整保留的依据。'.repeat(60) + '结束。';
        progress.onDelta(text);
        return text;
      },
      decide: async () => ({
        conclusion: '采用按模块拆',
        reason: '耦合更低',
        question: '应该采用哪种拆法？',
        options: ['按模块拆', '按层拆'],
        expected: '按模块拆',
      }),
      emit: (ev) => events.push(ev),
    });
    assert.strictEqual(res.topic, '按模块拆还是按层拆');
    const types = events.map((e) => e.type);
    assert(types.includes('roundtable:start'));
    assert(types.includes('roundtable:phase'));
    assert(types.includes('roundtable:speak'));
    const speech = events.find(event => event.type === 'roundtable:speak');
    assert(speech.text.length > 240 && speech.text.endsWith('结束。'));
    assert(events.some(event => event.type === 'roundtable:delta' && event.messageId === speech.messageId && event.reasoning));
    assert(types.includes('roundtable:end'));
  });

  (async () => {
    for (const t of tests) {
      try {
        await t.fn();
        console.log(`PASS: ${t.name}`);
        passed += 1;
      } catch (e) {
        console.error(`FAIL: ${t.name}\n  ${e && e.stack ? e.stack : e}`);
        failed += 1;
      }
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  })();
}

if (require.main === module) {
  runTests();
}

module.exports = { runTests };
