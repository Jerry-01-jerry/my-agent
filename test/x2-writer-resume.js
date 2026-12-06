'use strict';
if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectManager } = require('../project/run');
const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry } = require('../workers');
const { freezeAutonomyCard } = require('../project/leader-budget');
const { computeTestConfigFingerprint, parseTestCommand } = require('../project/test-runner');
const { createFolderRegistry } = require('../project/files');
const { createLeader } = require('../leader');
const { verifyS2 } = require('../project/verify-s2.cjs');
const { createFeatureMembers } = require('../project/feature-members');
const { createWriterResumes } = require('../project/writer-resume');
const { createRuntimeEventAdapter } = require('../ui/runtime-event-adapter');
const { buildResumeCardModel } = require('../ui/c4-cards');
const { direct } = require('./a2');
const { stub, model } = require('./ap');

function tool(id, name, args) {
  return { id: String(id), type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

async function runTests(test) {
  await test('X2 工具撞限 → 主群续跑卡 → 原副本完成 → 宿主测试、异厂审查、合并', async () => {
    const adapter = createRuntimeEventAdapter({});
    const writer = stub('doubao', false);
    const providers = { kimi: stub('kimi', false), doubao: { ...writer, async projectChat(messages, opts) {
      const result = await writer.projectChat(messages, opts);
      const prompt = messages.find(m => m.role === 'user')?.content || '';
      if (!prompt.includes('交付 zh.txt')) return result;
      const brief = messages.find(m => String(m.content).startsWith('【续跑】'));
      if (brief) {
        assert.match(brief.content, /完成待办：写好欢迎词/);
        assert.match(brief.content, /已改文件：zh.txt/);
        assert.match(brief.content, /核对交付/);
        resumed++;
        result.message = { role: 'assistant', content: '上次已写好欢迎词，交给宿主测试。' };
      } else {
        writes++;
        const calls = [tool(1, 'write_file', { path: 'zh.txt', content: '欢迎' }),
          tool(2, 'todo_write', { todos: [{ content: '写好欢迎词', status: 'completed' },
            { content: '核对交付', status: 'pending' }] })];
        while (calls.length < 24) calls.push(tool(calls.length + 1, 'list_files', {}));
        result.message = { role: 'assistant', content: '', tool_calls: calls };
      }
      return result;
    } } };
    let writes = 0, resumed = 0, cards = 0;
    const result = await verifyS2({ getProvider: id => providers[id],
      config: Object.fromEntries(Object.entries(model).map(([id, name]) => [id, { model: name, apiKey: 'fixture-only' }])),
      confirm: async () => true, keep: false, onProjectUpdate(event, pm) {
        for (const ev of adapter.handleLeaderEvent(event)) {
          if (ev.type !== 'writer_resumable') continue;
          cards++;
          const card = buildResumeCardModel(ev);
          assert.equal(card.canResume, true);
          assert.equal(card.stopCode, 'MAX_TOOL_CALLS_EXCEEDED', card.resume.stopDetail);
          assert.ok(card.spentYuan > 0);
          assert.equal(card.budgetYuan, 3);
          assert.equal(pm.resumeWriterTask({ ...card, runId: 'stale' }).ok, false);
          assert.equal(pm.resumeWriterTask({ ...card, budgetYuan: 99 }).ok, false);
          assert.equal(pm.resumeWriterTask({ ...card, resume: { ...card.resume, done: [] } }).ok, false);
          assert.equal(pm.resumeWriterTask(card).ok, true);
          assert.equal(pm.resumeWriterTask(card).ok, false);
        }
      } });
    assert.deepEqual([cards, writes, resumed], [1, 1, 1]);
    assert.equal(result.status, 'completed');
    assert.equal(result.evidence.reviews.length, 1);
    assert.equal(result.evidence.merges[0].exitCode, 0);
    assert.deepEqual(result.evidence.merges[0].files.sort(), ['en.txt', 'zh.txt']);
  });

  await test('X2 一分钱任务按请求上界硬停，每张卡追加一分，保留此前用量', async () => {
    const adapter = createRuntimeEventAdapter({});
    const providers = { doubao: stub('doubao', false), kimi: stub('kimi', false) };
    const planOrReview = providers.kimi.projectChat;
    providers.kimi.projectChat = async (messages, opts) => {
      const res = await planOrReview(messages, opts);
      if (messages[0].content.includes('负责人说明书')) {
        const plan = JSON.parse(res.message.content);
        plan.roundPlan.tasks.find(t => t.id === 'zh').budgetYuan = 0.01;
        res.message.content = JSON.stringify(plan);
      }
      return res;
    };
    let cards = 0, writes = 0;
    const write = providers.doubao.projectChat;
    providers.doubao.projectChat = async (messages, opts) => {
      const zh = messages.some(m => String(m.content).includes('交付 zh.txt'));
      const filed = messages.some(m => String(m.content).startsWith('【续跑】') && m.content.includes('已改文件：zh.txt'));
      if (filed) return { ok: true, observedModel: model.doubao, usage: { inputTokens: 40, outputTokens: 10 },
        message: { content: '欢迎词已写入，交给宿主验证。' } };
      const res = await write(messages, opts);
      if (zh && res.message.tool_calls?.length) writes++;
      return res;
    };
    const out = await verifyS2({ getProvider: id => providers[id],
      config: Object.fromEntries(Object.entries(model).map(([id, m]) => [id, { model: m, apiKey: 'fixture-only' }])),
      keep: false, confirm: async () => true, onProjectUpdate(event, pm) {
        for (const ev of adapter.handleLeaderEvent(event).filter(e => e.type === 'writer_resumable')) {
          const card = buildResumeCardModel(ev);
          assert.equal(card.stopCode, 'WRITER_TASK_BUDGET');
          assert.equal(card.budgetYuan, 0.01);
          assert.ok(++cards <= 10, '追加预算后必须向前推进');
          assert.equal(pm.resumeWriterTask(card).ok, true);
        }
      } });
    assert.ok(cards > 0);
    assert.equal(writes, 1);
    assert.equal(out.evidence.merges[0].exitCode, 0);
  });

  await test('X2 备用模型按序跳过当前、无 key 和不可用成员，逐次计费、播报重试和切换', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x2-fallback-'));
    try {
      const models = { doubao: model.doubao, kimi: model.kimi, deepseek: 'deepseek-flash' };
      const calls = [], notices = [];
      const providers = Object.fromEntries(Object.entries(models).map(([id, name]) => [id, {
        id, family: id, DEFAULT_MODEL: name, supportsToolCalls: true,
        async projectChat() {
          calls.push(id);
          if (calls.length === 1) return { ok: false, error: 'RATE_LIMIT', retryAfterMs: 1 };
          if (id === 'doubao') return { ok: false, error: 'QUOTA' };
          return { ok: true, observedModel: name, message: { content: '完成' }, usage: { inputTokens: 20, outputTokens: 10 } };
        },
      }]));
      providers.unpriced = { id: 'unpriced', family: 'unpriced', DEFAULT_MODEL: 'mystery-unpriced-9', supportsToolCalls: true,
        async projectChat() { throw Error('无价模型不得被当作备用写手调用'); } };
      const roster = [...Object.keys(models).map(id => ({ id, model: models[id], vendor: id, roles: ['writer'], provider: providers[id] })),
        { id: 'unpriced', model: 'mystery-unpriced-9', vendor: 'unpriced', roles: ['writer'], provider: providers.unpriced }];
      const run = { featureEvidence: { calls: [] } };
      const harness = createFeatureMembers({ run, writerCandidates: [
          { memberId: 'doubao', model: models.doubao },
          { memberId: 'unpriced', model: 'mystery-unpriced-9' },
          { memberId: 'kimi', model: models.kimi },
          { memberId: 'deepseek', model: models.deepseek },
        ],
        getRoster: () => roster, getProvider: id => providers[id], config: { doubao: { apiKey: 'fixture-only' },
          unpriced: { apiKey: 'fixture-only' }, kimi: {}, deepseek: { apiKey: 'fixture-only' } }, redact: s => s, onWriterNotice: (_, msg) => notices.push(msg),
        invoke: async (selection, send) => { assert.equal(selection.model, models[selection.provider]); return send(); } });
      const task = { id: 't', capability: 'projectWrite', providerId: 'doubao', model: model.doubao, writeScope: ['a.js'],
        instruction: '核对', writerBudget: { limitFen: 0, spentFen: 0 } };
      const write = () => harness.write(task, { realPath: dir }, [], []);
      const paused = await write();
      assert.equal(paused.code, 'WRITER_TASK_BUDGET');
      assert.equal(calls.length, 0);
      task.writerBudget.limitFen = 100;
      const completed = await harness.write(task, { realPath: dir }, [], [], { providerId: task.providerId,
        model: task.model, resume: paused.resume });
      assert.equal(completed.family, 'deepseek');
      assert.deepEqual(calls, ['doubao', 'doubao', 'deepseek']);
      assert.match(notices[0], /重试/);
      assert.match(notices[1], /已换 deepseek-flash/);
      assert.ok(task.writerBudget.spentFen > 0 && task.writerBudget.spentFen <= 100);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('X2 并行卡单独追加、取消唤醒等待中的任务', async () => {
    const controller = new AbortController();
    const queue = createWriterResumes();
    const task = id => ({ id, budgetYuan: 0.15, resume: { id }, writerBudget: { limitFen: 15, spentFen: 10 } });
    const a = task('a'), b = task('b');
    const one = queue.wait(a, controller.signal), two = queue.wait(b, controller.signal);
    assert.ok(queue.resume({ taskId: 'b', resume: b.resume, budgetYuan: 0.15 }).ok);
    await two;
    assert.equal(b.writerBudget.limitFen, 30);
    assert.equal(b.writerBudget.spentFen, 10);
    controller.abort();
    await assert.rejects(one, /已停止/);
    assert.equal(queue.resume({ taskId: 'a', resume: a.resume, budgetYuan: 0.15 }).ok, false);
  });

  await test('X2 原地打转停（WRITER_SPIN_DETECTED）→ 续跑卡人话 → 接着做换思路完成并合并', async () => {
    const adapter = createRuntimeEventAdapter({});
    const writer = stub('doubao', false);
    let spinCalls = 0, cards = 0, resumed = 0;
    const providers = { kimi: stub('kimi', false), doubao: { ...writer, async projectChat(messages, opts) {
      const prompt = messages.find(m => m.role === 'user')?.content || '';
      if (!prompt.includes('交付 zh.txt')) return writer.projectChat(messages, opts);
      const brief = messages.find(m => String(m.content).startsWith('【续跑】'));
      if (brief) {
        if (!messages.some(m => m.role === 'tool')) {
          resumed++;
          return { ok: true, observedModel: model.doubao, usage: { inputTokens: 40, outputTokens: 20 },
            message: { role: 'assistant', content: '', tool_calls: [tool('w1', 'write_file', { path: 'zh.txt', content: '欢迎' })] } };
        }
        return { ok: true, observedModel: model.doubao, usage: { inputTokens: 40, outputTokens: 15 },
          message: { role: 'assistant', content: '换思路直接写好了 zh.txt，交给宿主验证。' } };
      }
      spinCalls++;
      return { ok: true, observedModel: model.doubao, usage: { inputTokens: 30, outputTokens: 15 },
        message: { role: 'assistant', content: '', tool_calls: [tool('s' + spinCalls, 'list_files', {})] } };
    } } };
    const result = await verifyS2({ getProvider: id => providers[id],
      config: Object.fromEntries(Object.entries(model).map(([id, name]) => [id, { model: name, apiKey: 'fixture-only' }])),
      confirm: async () => true, keep: false, onProjectUpdate(event, pm) {
        for (const ev of adapter.handleLeaderEvent(event)) {
          if (ev.type !== 'writer_resumable') continue;
          cards++;
          const card = buildResumeCardModel(ev);
          assert.equal(card.canResume, true);
          assert.equal(card.stopCode, 'WRITER_SPIN_DETECTED');
          assert.equal(card.isSpin, true);
          assert.match(card.text, /卡在「.*」上反复试了 8 次/);
          assert.equal(pm.resumeWriterTask(card).ok, true);
        }
      } });
    assert.equal(spinCalls, 8);
    assert.deepEqual([cards, resumed], [1, 1]);
    assert.equal(result.status, 'completed');
    assert.equal(result.evidence.merges[0].exitCode, 0);
  });

  for (const [tier, expectedModel] of [['budget', 'deepseek-flash'], ['best', 'deepseek-v4-pro']]) {
    await test(`X2 项目层按档位顺序（${tier} → ${expectedModel}）切备用写手并把重试/切换播到项目主群`, async () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'x2-tier-' + tier + '-')));
      const folder = path.join(root, 'welcome');
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'welcome.test.js'), [
        "const { test } = require('node:test');",
        "const assert = require('node:assert/strict');",
        "const fs = require('node:fs');",
        "test('zh.txt', () => assert.equal(fs.readFileSync('zh.txt', 'utf8').trim(), '欢迎'));",
        "test('en.txt', () => assert.equal(fs.readFileSync('en.txt', 'utf8').trim(), 'Welcome'));",
      ].join('\n'));
      const notices = [];
      let doubaoZhCalls = 0;
      const fallbackModelsUsed = [];
      const baseKimi = stub('kimi', false);
      const baseDoubao = stub('doubao', false);
      const providers = {
        kimi: baseKimi,
        doubao: { ...baseDoubao, async projectChat(messages, opts) {
          const prompt = messages.find(m => m.role === 'user')?.content || '';
          if (prompt.includes('交付 zh.txt')) {
            doubaoZhCalls++;
            if (doubaoZhCalls === 1) return { ok: false, error: 'RATE_LIMIT', retryAfterMs: 1 };
            return { ok: false, error: 'QUOTA' };
          }
          return baseDoubao.projectChat(messages, opts);
        } },
        deepseek: { id: 'deepseek', family: 'deepseek', DEFAULT_MODEL: 'deepseek-v4-pro', supportsToolCalls: true, replayAssistant: m => m,
          async projectChat(messages, opts) {
            if (messages[0].content.includes('审查计划')) {
              return { ok: true, observedModel: opts.model || 'deepseek-v4-pro', usage: { inputTokens: 40, outputTokens: 20 },
                message: { content: JSON.stringify({ pass: true, reason: '计划覆盖 zh.txt 与 en.txt 及验收' }) } };
            }
            fallbackModelsUsed.push(opts.model);
            if (!messages.some(m => m.role === 'tool')) {
              return { ok: true, observedModel: opts.model, usage: { inputTokens: 40, outputTokens: 20 },
                message: { role: 'assistant', content: '', tool_calls: [tool('fb1', 'write_file', { path: 'zh.txt', content: '欢迎' })] } };
            }
            return { ok: true, observedModel: opts.model, usage: { inputTokens: 40, outputTokens: 15 },
              message: { role: 'assistant', content: '已由备用模型完成 zh.txt。' } };
          } },
      };
      const config = {
        kimi: { model: model.kimi, apiKey: 'fixture-only' },
        doubao: { model: model.doubao, apiKey: 'fixture-only' },
        deepseek: { model: 'deepseek-v4-pro', apiKey: 'fixture-only' },
      };
      const spaceId = 'spc-x2-tier-' + tier;
      const groupChat = createGroupChat({ spaceId, getProvider: id => providers[id], availabilityOf: async () => false,
        onEvent: ev => { if (ev.type === 'message-add' && ev.message?.kind === 'notice') notices.push(ev.message); } });
      const pm = createProjectManager({ spaceId, autonomyEventsV2: true, memberDataDir: root, autonomyDataDir: root,
        lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
        groupChat, workerRegistry: createWorkerRegistry({ apiWriterOptions: { getHostConfig: id => config[id] || {} } }),
        getHostConfigMap: () => config, getProvider: id => providers[id],
        getCollaborationSettings: () => ({ tier, defaultMode: 'auto' }),
        projectAvailabilityOf: async id => ({ available: ['kimi', 'doubao', 'deepseek'].includes(id) }),
        onEvent: event => {
          if (event.type === 'project-paused') {
            Promise.resolve().then(() => pm.resolveAction({ ...event.action, decision: 'approve' }));
          }
        },
      });
      try {
        assert.ok(pm.bindFolder(folder).ok);
        const snapshot = pm.getAutonomyReferenceTable({ includeMultiModels: true });
        const binding = createFolderRegistry().bind(folder).binding;
        const fp = computeTestConfigFingerprint(binding, parseTestCommand('node --test').steps);
        assert.ok(fp.ok);
        const goal = '交付中英文欢迎词 zh.txt 和 en.txt';
        const budget = { estimatedCalls: 8, maxCalls: 24, estimatedSpend: [], maxSpend: [{ unit: 'cny_fen', amount: 300 }],
          acceptanceReserve: { calls: 1, spend: [] }, estimateRevision: 1, draftingUsed: { calls: 0, spend: [] } };
        const grant = (id, m, strength, purpose) => ({ provider: id, model: m, family: id, strength, purpose, unit: 'cny_fen', maxSpend: 300 });
        const frozen = freezeAutonomyCard({ cardId: 'card-x2-' + tier, cardVersion: 2, planRevision: 1, priorApprovalRef: null,
          source: 'leader', spaceId, bindingEpoch: pm.getMemberBindingEpoch(), modeRevision: pm.getMemberMode().modeRevision,
          goal, acceptanceIds: ['A1'], testFingerprint: fp.hash, risks: [], deadline: new Date(Date.now() + 1200000).toISOString(),
          roundLeader: { provider: 'kimi', model: model.kimi, family: 'kimi', round: 1, settingsRevision: 1 },
          scopePolicy: { paths: ['zh.txt', 'en.txt'], acceptanceIds: ['A1'], capabilities: ['projectWrite'], quality: tier === 'budget' ? 'economy' : tier },
          selections: [
            { role: 'leader', selected: { memberId: 'kimi', provider: 'kimi', family: 'kimi', model: model.kimi, strength: 'low', quotaSource: 'API key', paid: true }, alternatives: [], selectionReason: '测试', deviationReason: null },
            { role: 'writer', selected: { memberId: 'doubao', provider: 'doubao', family: 'doubao', model: model.doubao, strength: 'default', quotaSource: 'API key', paid: true }, alternatives: [], selectionReason: '测试', deviationReason: null },
            { role: 'reviewer', selected: { memberId: 'kimi', provider: 'kimi', family: 'kimi', model: model.kimi, strength: 'low', quotaSource: 'API key', paid: true }, alternatives: [], selectionReason: '测试', deviationReason: null },
          ],
          referenceSnapshotRef: snapshot.referenceSnapshotRef, budget,
          paidGrants: [
            grant('kimi', model.kimi, 'low', 'drafting'),
            grant('kimi', model.kimi, 'low', 'review'),
            grant('doubao', model.doubao, 'default', 'work'),
            grant('doubao', model.doubao, 'default', 'plan_review'),
            grant('deepseek', 'deepseek-flash', 'low', 'work'),
            grant('deepseek', 'deepseek-v4-pro', 'high', 'work'),
            grant('deepseek', 'deepseek-v4-pro', 'high', 'plan_review'),
          ],
          collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
          alternatives: null, assumptions: [], decompositionReason: '按档位切备用写手测试', clarificationRef: null });
        assert.ok(frozen.card, JSON.stringify(frozen));
        const approved = pm.approveDraftingCard({ card: frozen.card });
        assert.ok(approved.ok, approved.detail || approved.error);
        const proposed = await pm.proposeProject({ providerId: 'kimi', draftingApprovalRef: approved.approvalRef, testCommand: 'node --test', text: goal });
        assert.ok(proposed.draft, proposed.detail || proposed.error);
        const dispatch = await pm.dispatchProject({ planId: proposed.draft.planId, revision: proposed.draft.revision });
        assert.ok(dispatch.ok, dispatch.detail || dispatch.error);
        await dispatch.done;
        const lastRun = pm.getState().lastRun;
        assert.equal(lastRun.status, 'completed');
        assert.equal(fallbackModelsUsed[0], expectedModel);
        assert.ok(notices.some(m => m.taskId === 'zh' && /重试/.test(m.text)), '主群应播报写手重试消息');
        assert.ok(notices.some(m => m.taskId === 'zh' && m.text.includes(`已换 ${expectedModel} 接着做`)), '主群应播报切备用模型消息');
        assert.equal(lastRun.featureEvidence.merges[0].exitCode, 0);
      } finally {
        pm.closeMemberStores();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  await test('X2 leader.js 转发 resumeWriterTask，接通主进程 leader:resumeWriter 通道', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'x2-leader-fwd-')));
    try {
      const groupChat = createGroupChat({ spaceId: 'spc-x2-fwd', getProvider: () => null, availabilityOf: async () => false });
      const leader = createLeader({ spaceId: 'spc-x2-fwd', groupChat, getProvider: () => null,
        availabilityOf: async () => false, memberDataDir: root, autonomyDataDir: root,
        lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups') });
      try {
        assert.equal(typeof leader.resumeWriterTask, 'function');
        const res = leader.resumeWriterTask({ runId: 'no-active-run', taskId: 'T1', resume: { version: 1 }, budgetYuan: 1 });
        assert.equal(res.ok, false);
        assert.equal(res.error, 'STALE_RESUME');
      } finally {
        leader.closeMemberStores();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

module.exports = { runTests };
if (require.main === module) direct(runTests);
