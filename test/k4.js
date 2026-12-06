'use strict';

if (require.main === module) require('./_isolate-env');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectManager } = require('../project/run');
const { createWorkerRegistry } = require('../workers');
const { createGroupChat } = require('../group-chat');
const { parseTestCommand } = require('../project/test-runner');

async function runTests(test) {
  await test('空目录先问风格，跳过后保留推荐及可执行测试，草稿无需派发', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'k4-plan-')));
    const folder = path.join(root, 'demo');
    fs.mkdirSync(folder);
    const calls = [];
    const events = [];
    const options = [{ id: 'light', label: '明亮卡片', recommended: true },
      { id: 'dark', label: '暗色终端', recommended: false }];
    const answers = [{ clarification: { questions: [{ id: 'style', prompt: '想要哪种风格？', options }] } },
      { goal: '做宣传页', acceptance: [{ id: 'A1', text: '展示已核实卖点' }],
        testCommand: 'node --test', roundPlan: { title: '宣传页', tasks: [{
          id: 'T1', title: '视觉实现', instruction: '交付页面及入口测试', providerId: 'openai',
          model: 'codex-cli', strength: 'default', selectionReason: '写页面', capability: 'projectWrite',
          writeScope: ['index.html', 'test/page.test.cjs'], acceptanceIds: ['A1'], dependsOn: [],
        }] } }];
    const spaceId = 'spc-k4-plan';
    const registry = createWorkerRegistry({ codexOptions: { binFinder: () => null } });
    const manager = createProjectManager({
      spaceId, memberDataDir: root, autonomyDataDir: root, autonomyEventsV2: true,
      lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
      getProvider: () => null, projectAvailabilityOf: async id => ({ available: id === 'openai' }),
      onEvent: event => events.push(event.type),
      workerRegistry: { ...registry, getExecutor: id => id === 'openai' ? { start(task) {
        assert.equal(task.mode, 'read-only');
        calls.push(task.prompt);
        return { result: Promise.resolve({ ok: true, text: JSON.stringify(answers[calls.length - 1]) }) };
      } } : null },
    });
    try {
      assert.equal(manager.bindFolder(folder).ok, true);
      const payload = { text: '做个好看的宣传页', providerId: 'openai', prePlanWebSearch: false };
      const first = await manager.proposeProject(payload);
      assert.equal(first.needsClarification, true);
      assert.deepEqual(first.clarification.questions[0].options, options);
      assert.match(calls[0], /口味词.*推荐/);
      assert.match(calls[0], /文案与视觉分别成单/);
      assert.doesNotMatch(calls[0], /需用户填写/);
      const next = await manager.proposeProject({ ...payload, requirementId: first.requirementId, skipClarification: true });
      assert.equal(next.ok, true, JSON.stringify(next));
      assert.match(calls[1], /已确认方向[^]*明亮卡片/);
      assert.doesNotMatch(calls[1], /需要问时只输出/);
      assert.ok(parseTestCommand(next.draft.testCommand).ok);
      assert.equal(next.draft.dispatchable, true);
      assert.equal(calls.length, 2);
      assert.ok(events.includes('project-draft-ready'));
    } finally {
      manager.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

module.exports = { runTests };
if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runTests(async (name, fn) => {
    try { await fn(); passed++; console.log('ok', name); }
    catch (error) { failed++; console.error(name, error); }
  }).then(() => {
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  });
}
