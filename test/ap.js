'use strict';

if (require.main === module) require('./_isolate-env');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { verifyS2 } = require('../project/verify-s2.cjs');
const { planFeatureLines, runLines } = require('../project/feature-lines');

const model = { kimi: 'kimi-k3.1-pro', doubao: 'doubao-seed-2-1-pro-260915' };
const terms = { zh: '欢迎', en: 'Welcome' };
function welcomeTask(lang) {
  return { id: lang, title: lang + ' 欢迎语', feature: '欢迎词', instruction: '交付 ' + lang + '.txt，写入 ' + terms[lang],
    providerId: 'doubao', model: model.doubao, strength: 'default', capability: 'projectWrite', dependsOn: [],
    writeScope: [lang + '.txt'], acceptanceIds: ['A1'], selectionReason: '豆包已获准', deviationReason: '该成员在本次确认的名单内' };
}
function stub(id, repair, retry = false, planRisks = []) {
  let reviews = 0;
  return { id, family: id, DEFAULT_MODEL: model[id], supportsToolCalls: true, replayAssistant: m => m,
    async projectChat(messages) {
      let message;
      if (messages[0].content.includes('审查计划')) {
        assert.equal(id, 'doubao');
        message = { content: JSON.stringify({ pass: true, reason: '两份欢迎词均有任务与验收' }) };
      } else if (id === 'kimi' && messages[0].content.includes('负责人说明书')) {
        assert.match(messages[0].content, /自家履历列.*本地排名列/);
        message = { content: JSON.stringify({ goal: '欢迎词', planRisks, acceptance: [{ id: 'A1', text: '欢迎词中英文均正确' }],
          testCommand: 'node --test', roundPlan: { title: '欢迎词', tasks: ['zh','en'].map(welcomeTask),
            reviewer: { providerId: 'kimi', model: model.kimi, strength: 'low', selectionReason: '与豆包不同厂', deviationReason: '已获准' } } }) };
      } else if (id === 'kimi') {
        reviews++;
        const evidence = JSON.parse(messages[1].content);
        assert.equal(evidence.testCommand, 'node --test');
        assert.equal(evidence.exitCode, 0);
        assert.deepEqual(evidence.tasks.map(t => t.acceptanceIds), [['A1'], ['A1']]);
        for (const [lang, term] of Object.entries(terms)) {
          assert.ok(evidence.files.find(f => f.path === lang + '.txt').diffText.includes('+' + term));
        }
        if (retry === 'invalid' || (retry && reviews === 1)) return { ok: true, observedModel: model[id],
          message: { content: '{"checked":[],"note":"fixture-only"}' }, usage: { inputTokens: 50, outputTokens: 30 } };
        assert.equal(reviews, retry ? 2 : 1);
        if (retry) assert.match(messages.at(-1).content, /checked 缺少验收 ID A1/);
        message = { content: JSON.stringify({ checked: ['A1'], findings: repair ? [{ severity: 'P2', taskId: 'zh', path: 'zh.txt', detail: '请补文件末尾换行' }] : [] }) };
      } else if (!messages.some(m => m.role === 'tool')) {
        await new Promise(resolve => setTimeout(resolve, 10));
        const prompt = messages.find(m => m.role === 'user').content;
        const lang = prompt.includes('交付 zh.txt') ? 'zh' : 'en';
        message = { role: 'assistant', content: '', tool_calls: [{ id: 'write', type: 'function', function: { name: 'write_file',
          arguments: JSON.stringify({ path: lang + '.txt', content: terms[lang] + (prompt.includes('首次审查') ? '\n' : '') }) } }] };
      } else message = { role: 'assistant', content: '已完成文件' };
      return { ok: true, observedModel: model[id], message, usage: { inputTokens: 50, outputTokens: 30 } };
    } };
}

async function runTests(test) {
  await test('按 transitive require 和别名相同的写路径串线', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'features-'));
    try {
      fs.writeFileSync(path.join(root,'a.js'), 'require("./b")');
      fs.writeFileSync(path.join(root,'b.js'), 'require("./c")');
      fs.writeFileSync(path.join(root,'c.js'), 'exports.value=1');
      const tasks = ['a.js','c.js','new.txt','NEW.txt'].map((p,i) => ({ ...welcomeTask('en'), id: 't'+i, writeScope: [p] }));
      const plan = planFeatureLines(tasks, tasks.map(t=>t.id), root);
      assert.deepEqual(plan.lines.map(l=>l.taskIds), [['t0','t1'],['t2','t3']]);
    } finally { fs.rmSync(root, { recursive:true, force:true }); }
  });
  for (const limit of [1,3,5]) await test('写手并发上限 ' + limit, async () => {
    let active = 0, peak = 0;
    await runLines(Array.from({length: 8}), limit, async () => {
      peak = Math.max(peak, ++active);
      await new Promise(r => setTimeout(r, 5)); active--;
    });
    assert.equal(peak,limit);
  });
  await test('两项独立功能分别审与合并，拒绝第二张卡仅保留第一项', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-approve-')));
    try {
      const folder = path.join(root, 'demo');
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'smoke.test.js'), "require('node:test').test('smoke', () => {});");
      const binding = require('../project/files').createFolderRegistry().bind(folder).binding;
      const { parseTestCommand, computeTestConfigFingerprint, runProjectTests } = require('../project/test-runner');
      const tasks = ['en','zh'].map(id => ({ ...welcomeTask(id), feature: id }));
      const order = tasks.map(t => t.id), steps = parseTestCommand('node --test').steps;
      const run = { runId: 'two-features', binding, initialRoundPlan: { tasks }, initialTopoOrder: order, rounds: [],
        featurePlan: planFeatureLines(tasks, order, folder), acceptance: [], parsedTestSteps: steps, testCommand: 'node --test',
        testConfigFingerprint: computeTestConfigFingerprint(binding, steps) };
      let approvals = 0;
      await assert.rejects(require('../project/feature-run').executeFeaturePlan({ run, backupBaseDir: path.join(root,'bak'),
        alive: () => true, onUpdate() {}, test: copy => runProjectTests(copy,'node --test'),
        write: async (task, copy) => { fs.writeFileSync(path.join(copy.realPath,task.writeScope[0]), terms[task.id]); return { ok:true }; },
        review: async () => ({ findings: [], reviewerModel: model.kimi }),
        ask: async () => ({ decision: ++approvals === 1 ? 'approve' : 'reject' }),
      }), /用户未批准/);
      assert.equal(approvals,2);
      assert.equal(run.featureEvidence.reviews.length,2);
      assert.equal(run.featureEvidence.merges.length,1);
      assert.equal(fs.readFileSync(path.join(folder,'en.txt'),'utf8'),'Welcome');
      assert.ok(!fs.existsSync(path.join(folder,'zh.txt')));
    } finally { fs.rmSync(root, { recursive:true, force:true }); }
  });
  await test('首份回执不合格，完整证据重答一次、脱敏留痕并合并', async () => {
    const providers = Object.fromEntries(Object.keys(model).map(id => [id, stub(id, false, true)]));
    const result = await verifyS2({ config: Object.fromEntries(Object.entries(model).map(([id, m]) => [id,{ apiKey:'fixture-only', model:m }])),
      getProvider: id => providers[id], confirm: async () => true, keep: false });
    assert.equal(result.status, 'completed');
    assert.equal(result.evidence.reviewReceipts.length, 2);
    assert.match(result.evidence.reviewReceipts[0].raw, /REDACTED/);
    assert.equal(result.evidence.reviews.length, 1);
    assert.equal(result.evidence.merges.length, 1);
  });
  await test('重答仍缺验收 ID 则终止，不审第三次也不合并', async () => {
    const providers = Object.fromEntries(Object.keys(model).map(id => [id, stub(id, false, 'invalid')]));
    await assert.rejects(verifyS2({ config: Object.fromEntries(Object.entries(model).map(([id, m]) => [id, { apiKey: "fixture-only", model: m }])),
      getProvider: id => providers[id], confirm: async () => true, keep: false }), error => {
      assert.match(error.message, /checked 缺少验收 ID A1/);
      assert.equal(error.record.evidence.reviewReceipts.length, 2);
      assert.deepEqual(error.record.evidence.merges, []);
      return true;
    });
  });
  for (const repair of [false, true]) await test('正常项目入口双线、单次审查、真实测试和合并 ' + (repair ? '原线修复' : '直接通过'), async () => {
    const providers = Object.fromEntries(Object.keys(model).map(id => [id, stub(id, repair)]));
    const result = await verifyS2({ config: Object.fromEntries(Object.entries(model).map(([id, m]) => [id,{ apiKey:'fixture-only', model:m }])),
      getProvider: id => providers[id], confirm: async () => true, keep: false });
    assert.equal(result.status, 'completed');
    assert.equal(result.evidence.repairs.length, Number(repair));
    assert.equal(result.planReviewCall, undefined);
    const cards = result.approvals.filter(item => item.type === 'candidate_gate_approval');
    assert.equal(cards.length, 1);
    assert.ok(!cards[0].realFilesBeforeApproval.includes('zh.txt'));
    assert.equal(result.evidence.reviews[0].model, model.kimi);
    assert.equal(result.evidence.merges[0].exitCode, 0);
  });
}
module.exports = { runTests, stub, model };
if (require.main === module) {
  let passed = 0, failed = 0;
  runTests(async (name, fn) => {
    try { await fn(); passed++; console.log('ok', name); }
    catch (err) { failed++; console.error(name, err.stack); }
  }).then(() => { console.log(passed + ' passed, ' + failed + ' failed'); process.exitCode = failed ? 1 : 0; });
}
