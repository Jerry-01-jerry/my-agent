'use strict';
if (require.main === module) require('./_isolate-env');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectManager } = require('../project/run');
const { createWorkerRegistry } = require('../workers');
const { createGroupChat } = require('../group-chat');
const { formatRoleCardForPrompt, leaderOutcome, deliveryJudgment } = require('../project/role-cards');
const { decisionJournal } = require('../project/member-decisions');

async function runTests(test) {
  await test('身份卡在内置提示词首位，界面任务有风格和实际设计说明', () => {
    const task = { title: '登录界面', styleChoice: '浅色', acceptanceIds: ['登录成功'] };
    const writer = require('../workers/harness-tools').resolveRoleCardPrefix({ task });
    assert.equal(writer, formatRoleCardForPrompt({ role: 'writer', task }));
    assert.match(writer, /浅色/);
    assert.match(writer, /# 界面设计说明书/);
    for (const role of ['leader','tester','reviewer']) {
      const text = formatRoleCardForPrompt({ role, task });
      assert.match(text, /^【角色身份卡/);
      assert.doesNotMatch(text, /# 界面设计说明书/);
    }
    const outcome = leaderOutcome({ diff: { files: [{ path: 'title.txt', diffText: '私有实现' }] },
      reviewResult: { ok: true, verdict: 'pass', summary: '私有意见' },
      testResult: { ran: true, exitCode: 0, steps: [{ stdout: '调试日志' }] } }, null);
    assert.doesNotMatch(JSON.stringify(outcome), /私有|调试/);
    const met = { verdict: 'met', reason: '标题通过验收' };
    assert.deepEqual(deliveryJudgment(met, [outcome]), met);
    assert.equal(deliveryJudgment({ ...met, patch: '修改实现' }, [outcome]), null);
    assert.equal(deliveryJudgment(met, [{ ...outcome, test: false }]), null);
  });
  await test('独立 API 盲测员每次以程序卡开头，接口包原文只进 user，调用不带工具', async () => {
    const { createApiRoleSplitAdapter } = require('../workers/api-writer');
    const received = [];
    const adapter = createApiRoleSplitAdapter({
      kind: 'tester', providerId: 'deepseek', getHostConfig: () => ({ apiKey: 'fixture' }),
      provider: { id: 'deepseek', async projectChat(messages, options) {
        received.push({ messages, options });
        const files = [{ path: 'test/title.js', source: 'require("node:test")', acceptanceId: 'A1' }];
        return { ok: true, observedModel: 'deepseek-chat', message: { content: JSON.stringify({ files }) } };
      } },
    });
    const pack = { acceptanceIds: ['A1', 'A2'] };
    const card = formatRoleCardForPrompt({ role: 'tester', task: pack });
    const body = JSON.stringify({ interfacePack: pack });
    for (const wire of [card + '\n' + body, body]) {
      const result = await adapter.invoke({ request: { pack, wire } });
      assert.ok(result.ok, JSON.stringify(result));
    }
    assert.equal(received.length, 2);
    for (const { messages, options } of received) {
      assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
      assert.ok(messages[0].content.startsWith(card + '\n'));
      assert.equal(messages[1].content, body);
      assert.equal(options.tools, undefined);
    }
  });
  await test('真实项目派发、私聊返工和冲突两选一；重放与跨项目请求不执行', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a1-escalation-')));
    const folder = path.join(root, 'project');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'title.test.js'), "require('node:test').test('标题存在',()=>require('node:assert/strict').ok(require('node:fs').readFileSync('title.txt','utf8').trim()));");
    const spaceId = 'spc-member-a1';
    let drafts = 0, writes = 0, decisions = 0;
    const executor = { start(task, binding) {
      let text;
      if (task.mode === 'read-only') {
        assert.match(task.prompt, /^【角色身份卡 · 负责人】/);
        if (task.instruction.includes('成员私聊的需求裁决')) {
          decisions++;
          const data = JSON.parse(task.instruction.split('\n').at(-1));
          const old = data.records.find(r => r.userWords === '标题再短点');
          assert.equal(data.memberId, 'openai');
          const conflict = data.userWords.includes('加长');
          text = JSON.stringify({ decision: conflict ? 'conflict' : 'approve', taskId: 'title',
            priorId: conflict ? old.id : 0, summary: data.userWords, reason: '核对标题原话',
            recommendation: '保留短标题', keepCost: '信息更少', changeCost: '需再次测试' });
        } else {
          drafts++;
          text = drafts === 1 ? '我来直接写代码' : JSON.stringify({ goal: '做好欢迎标题',
            testCommand: 'node --test', acceptance: [{ id: 'A1', text: '有欢迎标题' }],
            roundPlan: { title: '文案', tasks: [{ id: 'title', title: '欢迎标题', instruction: '写欢迎标题',
              feature: '标题', providerId: 'openai', model: 'codex-cli', strength: 'default',
              capability: 'projectWrite', selectionReason: '就绪的文案写手', writeScope: ['title.txt'], dependsOn: [], acceptanceIds: ['A1'] }],
              reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', strength: 'default', selectionReason: '异厂只读复核', deviationReason: '使用当前就绪的免费型号' } } });
        }
      } else {
        assert.notEqual(binding.realPath, folder);
        assert.match(task.systemPrompt, /^【角色身份卡 · 写手】/);
        writes++;
        text = task.instruction.includes('加长') ? '欢迎各位来访' : task.instruction.includes('再短') ? '欢迎' : '欢迎来到候车厅';
        fs.writeFileSync(path.join(binding.realPath, 'title.txt'), text);
      }
      return { result: Promise.resolve({ ok: true, text }), stop() {} };
    } };
    const registry = createWorkerRegistry({ codexOptions: { binFinder: () => null } });
    const reviewer = { DEFAULT_MODEL: 'glm-4.7-flash', async projectChat(messages) {
      assert.match(messages[0].content, /^【角色身份卡 · 复核员】/);
      return { ok: true, observedModel: 'glm-4.7-flash', message: { content: '{"checked":["A1"],"findings":[]}' } };
    } };
    const pm = createProjectManager({ spaceId, autonomyEventsV2: true, autonomyDataDir: root, memberDataDir: root,
      lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId, availabilityOf: async () => false }),
      getHostConfigMap: () => ({}), getProvider: id => id === 'zhipu' ? reviewer : null,
      projectAvailabilityOf: async id => ({ available: ['openai','zhipu'].includes(id) }),
      workerRegistry: { ...registry, getExecutor: id => id === 'openai' ? executor : null },
      onEvent: ev => {
        if (ev.type === 'project-paused') queueMicrotask(() => pm.resolveAction({ ...ev.action, decision: 'approve' }));
      } });
    const dm = { memberId: 'openai', spaceId, userWords: '标题再短点', requestId: 'one' };
    const readTitle = () => fs.readFileSync(path.join(folder, 'title.txt'), 'utf8');
    try {
      assert.ok(pm.bindFolder(folder).ok);
      const proposed = await pm.proposeProject({ text: '写个欢迎标题', providerId: 'openai', prePlanWebSearch: false });
      assert.ok(proposed.ok, JSON.stringify(proposed));
      assert.equal(drafts, 2);
      const d = proposed.draft;
      assert.equal(pm.getState().roleCards.openai.writer.taskBlock, '欢迎标题');
      const dispatched = await pm.dispatchProject({ planId: d.planId, revision: d.revision });
      assert.ok(dispatched.ok, JSON.stringify(dispatched));
      await dispatched.done;
      assert.equal(pm.getState().lastRun.status, 'completed', pm.getState().lastRun.failReason);
      assert.equal(readTitle(), '欢迎来到候车厅');
      const short = await pm.handleMemberEscalation(dm);
      assert.equal(short.status, 'auto_approved', JSON.stringify(short));
      await pm.whenIdle();
      assert.equal(readTitle(), '欢迎');
      assert.equal((await pm.handleMemberEscalation(dm)).receiptId, short.receiptId);
      const longer = { ...dm, requestId: 'two', userWords: '把标题加长' };
      const conflict = await pm.handleMemberEscalation(longer);
      assert.equal(conflict.status, 'conflict', JSON.stringify(conflict));
      assert.match(conflict.conflictDetail, /标题再短点/);
      assert.match(conflict.conflictDetail, /需再次测试/);
      assert.equal(readTitle(), '欢迎');
      assert.equal((await pm.handleMemberEscalation({ ...longer, receiptId: conflict.receiptId, resolution: 'keep' })).status, 'kept');
      const again = await pm.handleMemberEscalation({ ...longer, requestId: 'three' });
      const applied = await pm.handleMemberEscalation({ ...longer, resolution: 'replace', receiptId: again.receiptId });
      assert.equal(applied.status, 'auto_approved', JSON.stringify(applied));
      await pm.whenIdle();
      assert.equal(readTitle(), '欢迎各位来访');
      assert.equal(writes, 3);
      assert.equal(drafts, 2);
      assert.equal(decisions, 3);
      assert.equal((await pm.handleMemberEscalation({ ...dm, spaceId: 'spc-other' })).ok, false);
      const rows = decisionJournal(root, { spaceId, bindingEpoch: pm.getMemberBindingEpoch() }).read();
      assert.equal(rows.at(-1).replaces, rows.find(r => r.receiptId === short.receiptId).id);
    } finally { pm.closeMemberStores(); fs.rmSync(root, { recursive: true, force: true }); }
  });
}
module.exports = { runTests };
if (require.main === module) {
  let passed = 0, failed = 0;
  runTests(async (name, fn) => {
    try { await fn(); passed++; console.log('ok', name); }
    catch (error) { failed++; console.error(name, error.stack); }
  }).then(() => { console.log(passed + ' passed, ' + failed + ' failed'); process.exitCode = failed ? 1 : 0; });
}
