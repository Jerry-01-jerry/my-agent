'use strict';
if (require.main === module) require('./_isolate-env');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { createProjectManager } = require('../project/run');
const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry } = require('../workers');
const { fixture, direct, plan } = require('./a2');
const { stub, model } = require('./ap');
const { verifyS2 } = require('../project/verify-s2.cjs');
const { planReviewReason } = require('../project/collaboration-policy');

async function runTests(test) {
  await test('同群重启及换目录仍记住模式，其他群使用自己的默认值', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a3-group-'));
    const folders = ['old', 'new'].map(name => { const p = path.join(root, name); fs.mkdirSync(p); return p; });
    function group(spaceId, mode) {
      return createProjectManager({ spaceId, memberDataDir: root, autonomyDataDir: root, autonomyEventsV2: true,
        lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root,'backups'),
        groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
        workerRegistry: createWorkerRegistry(), getCollaborationSettings: () => ({ defaultMode: mode }) });
    }
    let pm = group('spc-group-a', 'group');
    try {
      assert.ok(pm.bindFolder(folders[0]).ok);
      assert.equal(pm.getMemberMode().mode, 'group');
      const result = pm.setMemberMode({ mode: 'independent', modeRevision: pm.getMemberMode().modeRevision, requestId: 'user-choice' });
      assert.ok(result.ok, result.error);
      pm.closeMemberStores();
      pm = group('spc-group-a', 'auto');
      assert.ok(pm.bindFolder(folders[1]).ok);
      assert.equal(pm.getMemberMode().mode, 'independent');
      pm.closeMemberStores();
      pm = group('spc-group-b', 'auto');
      assert.ok(pm.bindFolder(folders[1]).ok);
      assert.equal(pm.getMemberMode().mode, 'auto');
    } finally { pm.closeMemberStores(); fs.rmSync(root, { recursive: true, force: true }); }
  });
  await test('均衡档五项不审、六项与删除或支出必审，省钱不额外审计划', () => {
    const args = { goal: '整理资料', tasks: Array(5).fill({ title: '记录' }) };
    assert.equal(planReviewReason('balanced', args), null);
    assert.ok(planReviewReason('balanced', { ...args, tasks: [...args.tasks, {}] }));
    for (const goal of ['删除旧文件', '购买存储容量']) {
      assert.ok(planReviewReason('balanced', { ...args, goal }));
      assert.equal(planReviewReason('budget', { ...args, goal }), null);
    }
    assert.ok(planReviewReason('best', args));
  });
  await test('正常入口拒绝未通过的计划，理由返回给负责人和用户', async () => {
    await assert.rejects(fixture({ clear: true, settings: { tier: 'balanced' },
      changePlan: { ...plan, goal: '删除旧文件' }, peerReview: { pass: false, reason: '缺少删除范围' } }), /缺少删除范围/);
  });
  await test('S2 均衡档触发豆包审计划后继续派发、审成品并合并一次', async () => {
    const providers = Object.fromEntries(Object.keys(model).map(id => [id, stub(id, false, false, ['spend'])]));
    const prompts = [];
    const out = await verifyS2({ config: Object.fromEntries(Object.entries(model).map(([id, m]) =>
      [id, { apiKey: 'fixture-only', model: m }])), getProvider: id => providers[id],
      confirm: async prompt => { prompts.push(prompt); return true; }, keep: false });
    assert.match(prompts[0], /豆包.*审.*计划/);
    assert.match(prompts[0], /3 元、16 次调用/);
    assert.equal(prompts.length, 3); // 总预算、派发、功能合并
    assert.equal(out.status, 'completed');
    assert.equal(out.plan.limit, 3);
    assert.equal(out.leader.length, 1);
    assert.equal(out.planReviewCall.observed, model.doubao);
    assert.equal(out.planReview.pass, true);
    assert.equal(out.evidence.reviews.length, 1);
    assert.equal(out.evidence.reviews[0].model, model.kimi);
    assert.equal(out.evidence.merges.length, 1);
    assert.equal(out.evidence.merges[0].exitCode, 0);
  });
  await test('最好档先异厂审计划，再派工、异厂审成品；履历只记本块调用', async () => {
    const providers = Object.fromEntries(Object.keys(model).map(id => [id, stub(id, false)]));
    const out = await verifyS2({ verifyTier: true, config: Object.fromEntries(Object.entries(model).map(([id, m]) =>
      [id, { apiKey: 'fixture-only', model: m }])), getProvider: id => providers[id], confirm: async () => true, keep: false });
    assert.equal(out.plan.limit, 5);
    assert.equal(out.planReviewCall.observed, model.doubao);
    assert.equal(out.evidence.reviews[0].model, model.kimi);
    assert.deepEqual(out.history.filter(r => r.role === 'writer').map(r => r.taskId).sort(), ['en','zh']);
    assert.ok(out.history.every(r => r.rounds === 1 && r.costCny > 0));
  });
  await test('设置中的省钱档进入正常草稿、并发为一', async () => {
    const out = await fixture({ clear: true, settings: { tier: 'budget' } });
    assert.equal(out.draft.featurePlan.limit, 1);
    assert.equal(out.draft.collapsibleDetails.planReview, undefined);
  });
}
if (require.main === module) direct(runTests);
module.exports = { runTests };
