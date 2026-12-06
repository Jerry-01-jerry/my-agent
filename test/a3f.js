'use strict';
if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const { verifyS2 } = require('../project/verify-s2.cjs');
const { stub, model } = require('./ap');
const { direct } = require('./a2');

const missingEnglish = '用户要求同时交付英文欢迎词，计划遗漏 en.txt。';

function scenario({ verifyTier = false, secondReason, badReceipt = false, badRevision = false } = {}) {
  const calls = [];
  const providers = {};
  for (const id of Object.keys(model)) {
    const provider = stub(id, false);
    providers[id] = { ...provider, async projectChat(messages, opts) {
      const result = await provider.projectChat(messages, opts);
      const system = messages[0].content;
      if (system.includes('审查计划')) {
        assert.match(system, /宿主.*退出码/);
        assert.match(system, /异厂成品复核.*合并卡/);
        assert.match(system, /换行.*措辞/);
        const data = JSON.parse(messages[1].content);
        assert.match(data.userWords, /候车厅/);
        assert.equal(data.reviewer.providerId, 'kimi');
        calls.push('审计划');
        const complete = data.tasks.some(task => task.writeScope.includes('en.txt'));
        const reason = complete ? secondReason : missingEnglish;
        result.message.content = JSON.stringify(badReceipt ? {} : { pass: !reason, reason: reason || '两份文件齐全' });
      } else if (id === 'kimi' && system.includes('负责人说明书')) {
        const plan = JSON.parse(result.message.content);
        if (!calls.length) {
          calls.push('起草');
          plan.roundPlan.tasks.pop();
          plan.planRisks = ['spend'];
        } else {
          calls.push('修订');
          assert.ok(messages[1].content.includes(missingEnglish));
          assert.match(messages[1].content, /"writeScope":\["zh\.txt"\]/);
          assert.match(messages[1].content, /候车厅/);
        }
        result.message.content = JSON.stringify(badRevision && calls.includes('修订') ? {} : plan);
      } else calls.push(id === 'kimi' ? '审成品' : '写作');
      return result;
    } };
  }
  const run = () => verifyS2({ verifyTier, config: Object.fromEntries(Object.entries(model).map(([id, m]) =>
    [id, { model: m, apiKey: 'fixture-only' }])), getProvider: id => providers[id], confirm: async () => true, keep: false });
  return { calls, run };
}

async function runTests(test) {
  for (const verifyTier of [false, true]) {
    await test((verifyTier ? 'S4 最好档' : 'S2 均衡档') + ' 补回遗漏的英文任务，重审后 reviews 1、merges 1', async () => {
      const { calls, run } = scenario({ verifyTier });
      const out = await run();
      assert.deepEqual(calls.slice(0, 4), ['起草', '审计划', '修订', '审计划']);
      assert.equal(out.draftingSpend.calls, 4);
      assert.equal(out.status, 'completed');
      assert.ok(out.files.includes('zh.txt') && out.files.includes('en.txt'));
      assert.equal(out.evidence.reviews.length, 1);
      assert.equal(out.evidence.merges.length, 1);
      assert.equal(out.evidence.merges[0].exitCode, 0);
    });
  }
  await test('重审仍驳回时保留两次理由，派发前停止', async () => {
    const secondReason = '英文文件的内容与用户原话不符';
    const { calls, run } = scenario({ secondReason });
    await assert.rejects(run(), err => {
      assert.deepEqual(err.record.planReviewReasons, [missingEnglish, secondReason]);
      assert.ok(err.message.includes(missingEnglish) && err.message.includes(secondReason));
      return true;
    });
    assert.deepEqual(calls, ['起草', '审计划', '修订', '审计划']);
  });
  await test('无效审查回执直接报错', async () => {
    const { calls, run } = scenario({ badReceipt: true });
    // X26 文案：用户看到的报错改人话，断言新文案；调用顺序断言不变。
    await assert.rejects(run(), /计划没评审完/);
    assert.deepEqual(calls, ['起草', '审计划']);
  });
  await test('无效修订不再派发或补问', async () => {
    const { calls, run } = scenario({ badRevision: true });
    await assert.rejects(run(), /没写出新版任务单/); // X26 文案
    assert.deepEqual(calls, ['起草', '审计划', '修订']);
  });
}

if (require.main === module) direct(runTests);
module.exports = { runTests };
