'use strict';
if (require.main === module) require('./_isolate-env');
const assert = require('node:assert/strict');
const { verifyDraft, checkS3 } = require('../project/verify-s3.cjs');
const { requestTopic, userIntent } = require('../project/roundtable');
const models = { deepseek: 'deepseek-v4-pro', doubao: 'doubao-seed-2-1-pro-260915', zhipu: 'glm-4.7-flash' };
const topic = { topic: '如何匹配登记', uncertainty: 'decomposition', size: 'substantial', alternatives: ['编号', '姓名'] };
const decision = { conclusion: '用编号匹配', reason: '同名不能区分记录', question: '哪项能唯一标记记录？', options: ['编号','姓名'], expected: '编号' };
const plan = { goal: '登记', acceptance: [{ id: 'A1', text: '按编号登记' }], testCommand: 'node --test',
  roundPlan: { title: '登记', tasks: [{ id: 'T1', title: '登记', feature: '登记', providerId: 'doubao', model: models.doubao,
    capability: 'projectWrite', strength: 'default', writeScope: ['register.js'], acceptanceIds: ['A1'], dependsOn: [],
    instruction: '实现编号登记', selectionReason: '可用写手', deviationReason: '适合中文登记' }] } };
function fixture({ clear = false, mismatch = false, settings = {}, inspect, changePlan, peerReview,
  text = clear ? '生成登记任务单' : undefined, firstReply, repairReply = { roundtable: topic }, prompts = [],
  clarifyAfterMeeting = false, availableModels = models, getReviewerProvider } = {}) {
  const config = Object.fromEntries(Object.entries(availableModels).map(([id, model]) => [id, { model, apiKey: 'fixture-only' }]));
  return verifyDraft({ text, config, settings, getReviewerProvider, availability: async id => ({ available: Object.hasOwn(config, id) }), inspect,
    confirm: async () => true, getProvider(id) {
      if (!config[id]) return null;
      return { id, DEFAULT_MODEL: availableModels[id], async projectChat(messages, options) {
        const sys = messages[0].content, user = messages[1].content;
        prompts.push({ id, sys, user });
        let value;
        if (sys.includes('只读讨论成员')) {
          assert.ok(!options.tools);
          const data = JSON.parse(user);
          if (sys.includes('审查计划')) value = peerReview || { pass: true, reason: '需求与分工一致' };
          else if (sys.includes('独立推导')) {
            assert.deepEqual(Object.keys(data).sort(), ['goal','options','question','topic']);
            value = { answer: mismatch ? '姓名' : '编号', reason: '重复姓名会碰撞' };
          } else if (sys.includes('反例')) {
            assert.ok(data.others.every(p => p.member !== id));
            value = '反例是重名';
          } else { assert.deepEqual(data.alternatives, topic.alternatives); value = id + '独立方案'; }
        } else if (user.includes('为关键结论设计一道')) value = decision;
        else if (user.includes('补齐圆桌分歧')) value = repairReply;
        else if (clarifyAfterMeeting && user.includes('已独立复现的负责人圆桌决定') && !user.includes('【已确认方向')) {
          value = { clarification: { questions: [{ id: 'q1', prompt: '用哪种登记样式？', options: [
            { id: 'list', label: '列表', recommended: true }, { id: 'cards', label: '卡片', recommended: false },
          ] }] } };
        } else if (clear || user.includes('已独立复现的负责人圆桌决定')) value = changePlan || plan;
        else value = firstReply ?? { roundtable: topic };
        return { ok: true, observedModel: availableModels[id], message: { content: typeof value === 'string' ? value : JSON.stringify(value) },
          usage: { inputTokens: 60, outputTokens: 50 } };
      } };
    } });
}
async function runTests(test) {
  await test('普通起草入口：先授权，再盲写、两轮互批、定案与独立复现，决定进入草稿', async () => {
    const result = await fixture({ settings: { roundtableMaxRounds: 2 }, inspect: checkS3 });
    assert.equal(result.approvals.length, 2);
    assert.equal(result.draft.collapsibleDetails.roundtable.rounds, 2);
    assert.deepEqual(result.events.filter(e => e.type === 'roundtable:phase').map(e => e.phase),
      ['blind_draft','cross_critique','cross_critique','leader_decide','reproduce']);
  });
  await test('复现答案不一致，不发草稿', async () => { await assert.rejects(fixture({ mismatch: true }), /未被独立复现/); });
  await test('小任务或明确需求不召集', async () => {
    assert.equal(requestTopic({ ...topic, size: 'small' }), null);
    assert.equal(requestTopic({ ...topic, uncertainty: 'clear' }), null);
    assert.equal(requestTopic({ ...topic, alternatives: ['按编号', ' 按编号 '] }), null);
    const result = await fixture({ clear: true });
    assert.deepEqual(result.events, []);
    assert.equal(result.calls.length, 1);
  });
  await test('比较拆法和一起商量均能触发，提及圆桌界面、否定要求不会误触发', () => {
    for (const text of ['比较两种拆法再出计划', '请团队一起商量', '先开个圆桌']) assert.equal(userIntent(text), 'requested');
    for (const text of ['画一个圆桌图标', '无需一起商量', '不用圆桌，我自己比较两种拆法']) {
      assert.notEqual(userIntent(text), 'requested');
    }
  });
  await test('设置关闭圆桌时说明原因', async () => {
    await assert.rejects(fixture({ settings: { roundtableEnabled: false } }), /在协作设置中开启圆桌/);
  });
  await test('S3 原话点名圆桌，负责人直接交计划也会补问一次，核对后再审计划', async () => {
    const prompts = [];
    const result = await fixture({ firstReply: plan, prompts, settings: { tier: 'best' }, inspect: checkS3 });
    assert.match(prompts[0].user, /本轮必须/);
    assert.ok(prompts[0].user.includes('"alternatives":['));
    assert.equal(prompts.filter(p => p.user.includes('补齐圆桌分歧')).length, 1);
    assert.equal(result.events.filter(e => e.type === 'roundtable:start').length, 1);
    const review = prompts.find(p => p.sys.includes('只读讨论成员') && p.sys.includes('审查计划'));
    assert.equal(JSON.parse(review.user).roundtable.conclusion, decision.conclusion);
    assert.equal(result.testExitCode, 0);
  });
  await test('未点名但负责人提议圆桌时，字段不全也追问；仍不合格则停止', async () => {
    const prompts = [];
    await assert.rejects(fixture({ text: '生成登记任务单', firstReply: { roundtable: { topic: topic.topic } },
      repairReply: plan, prompts }), /没给出两种拆法/); // X26 文案；补问次数由下一行 prompts.length === 2 保证
    assert.equal(prompts.length, 2);
  });
  await test('已核对的圆桌在用户答完方向题后沿用', async () => {
    const result = await fixture({ clarifyAfterMeeting: true, inspect: checkS3 });
    assert.equal(result.events.filter(e => e.type === 'roundtable:start').length, 1);
    assert.equal(result.draft.collapsibleDetails.roundtable.conclusion, decision.conclusion);
  });
  await test('无价 Gemini 混入就绪成员时，圆桌选齐两家，计划改派写手并留痕', async () => {
    const prompts = [];
    const unpriced = 'gemini-unpriced';
    const result = await fixture({ prompts, availableModels: { ...models, gemini: unpriced }, inspect: checkS3,
      changePlan: { ...plan, roundPlan: { tasks: [{ ...plan.roundPlan.tasks[0], providerId: 'gemini', model: unpriced }] } } });
    assert.ok(!prompts[0].sys.includes('- gemini（'));
    assert.deepEqual(result.events.find(e => e.type === 'roundtable:start').participants.sort(), ['deepseek', 'doubao', 'zhipu']);
    assert.ok(result.calls.every(c => c.provider !== 'gemini'));
    const [writer] = result.draft.roundPlan.tasks;
    assert.ok(['deepseek', 'doubao'].includes(writer.providerId));
    assert.equal(writer.requiresPaidApproval, true);
    assert.ok(result.notices.some(line => line.includes(unpriced) && line.includes('写手改用')));
    assert.ok(result.notices.some(line => line.includes(unpriced) && line.includes('讨论成员')));
  });
  await test('费用可封顶的两家异厂凑不齐时说明人数', async () => {
    await assert.rejects(fixture({ availableModels: { deepseek: models.deepseek, doubao: models.doubao, gemini: 'gemini-unpriced' } }),
      /需要负责人以外两家不同厂商.*当前只有 1 家/);
  });
  await test('负责人误选无价复核员时，保留原写手并选就绪的免费异厂复核员', async () => {
    const changePlan = { ...plan, roundPlan: { ...plan.roundPlan, reviewer: {
      providerId: 'deepseek', model: 'ds-unpriced', selectionReason: '核对需求',
    } } };
    const result = await fixture({ clear: true, changePlan, getReviewerProvider: id => id === 'zhipu' ? {} : null });
    assert.equal(result.draft.roundPlan.tasks[0].providerId, 'doubao');
    assert.equal(result.draft.roundPlan.reviewerPreference.providerId, 'zhipu');
    assert.ok(result.notices.some(line => line.includes('复核员改用 zhipu')));
    await assert.rejects(fixture({ clear: true, changePlan }), /没有满足任务能力和授权要求的就绪替补/);
  });
  await test('S3 日志型号和 Gemini 当前默认型号均可按美元分授权参加圆桌', async () => {
    const { lookupPricing, estimateCallCostBound } = require('../project/leader-budget');
    for (const model of ['gemini-3.6-flash', require('../providers/gemini').DEFAULT_MODEL]) {
      const price = lookupPricing('gemini', model);
      assert.equal(price.unit, 'usd_cent');
      const expectedInput = Date.now() < Date.UTC(2027, 0, 1) ? 75 : 150;
      assert.equal(price.inputPer1M, expectedInput);
      assert.equal(price.outputPer1M, expectedInput * 5);
      const prompts = [];
      const result = await fixture({ prompts, availableModels: { deepseek: models.deepseek, gemini: model, doubao: models.doubao }, inspect: checkS3,
        changePlan: { ...plan, roundPlan: { tasks: [{ ...plan.roundPlan.tasks[0], providerId: 'gemini', model }] } } });
      assert.ok(prompts[0].sys.includes('模型 ' + model));
      assert.equal(result.draft.roundPlan.tasks[0].model, model);
      assert.equal(result.draft.roundPlan.tasks[0].requiresPaidApproval, true);
      assert.ok(result.calls.some(c => c.provider === 'gemini' && c.model === model));
      assert.ok(result.approvals.some(card => card.budget.maxSpend.some(m => m.unit === 'usd_cent' && m.amount > 0)));
      assert.equal(estimateCallCostBound({ provider: 'gemini', model: 'gemini-unpriced' }).ok, false);
    }
  });
}
async function direct(runTests) {
  let passed = 0, failed = 0;
  await runTests(async (name, fn) => { try { await fn(); passed++; console.log('ok', name); }
    catch (error) { failed++; console.error(name, error.stack); } });
  console.log(passed + ' passed, ' + failed + ' failed'); process.exitCode = failed ? 1 : 0;
}
if (require.main === module) direct(runTests);
module.exports = { runTests, fixture, direct, plan };
