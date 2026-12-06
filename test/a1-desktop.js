'use strict';
require('./_isolate-env');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function waitFor(read, message) {
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(message);
}

async function run() {
  const { app, BrowserWindow } = require('electron');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a1-window-')));
  const folder = path.join(root, 'copy');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'smoke.test.js'),
    "require('node:test').test('有标题',()=>require('node:assert').ok(require('node:fs').readFileSync('title.txt','utf8').trim()));");
  app.setPath('userData', root);
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({ available: ['openai','zhipu'].includes(id) });
  const providers = require('../providers');
  const getProvider = providers.getProvider;
  let decisions = 0, writes = 0, drafts = 0;
  let originalWords;
  const review = { id: 'zhipu', DEFAULT_MODEL: 'glm-4.7-flash', async projectChat() {
    return { ok: true, observedModel: 'glm-4.7-flash', message: { content: '{"checked":["A1"],"findings":[]}' } };
  } };
  let dmCalls = 0;
  const chat = { ...getProvider('openai'), async chat(messages, options) {
    dmCalls++;
    assert.equal(options.tools, undefined);
    assert.match(messages[0].content, /^【角色身份卡 · 写手】/);
    return { ok: true, message: { role: 'assistant', content: '已听清你的标题要求。' } };
  } };
  const availability = providers.availabilityOf;
  providers.availabilityOf = id => id === 'openai' ? { available: true } : availability(id);
  providers.getProvider = id => id === 'zhipu' ? review : id === 'openai' ? chat : getProvider(id);
  // Seed the profile using the previous space format (no runtime flag in its metadata).
  const former = require('../project/spaces').createSpacesManager({ userDataDir: root });
  const existing = former.createSpace({ rawDir: folder, name: '已有文案项目', memberIds: ['openai','zhipu'] });
  assert.ok(existing.ok);
  assert.equal(former.isSpaceAutonomyV2Enabled(existing.spaceId), false);
  former.selectSpace('casual');
  // Project manager and IPC are real. Only replace the model transports for this process.
  require('../main');
  await app.whenReady();
  const window = await waitFor(() => BrowserWindow.getAllWindows()[0], '主窗口未就绪');
  const services = await waitFor(() => global.__MY_AGENT_TEST_SERVICES__, '测试服务未就绪');
  const originalExecutor = services.workerRegistry.getExecutor;
  services.workerRegistry.getExecutor = id => id !== 'openai' ? originalExecutor(id) : { start(task, binding) {
    let text;
    if (task.mode !== 'read-only') {
      writes++;
      const short = task.instruction.includes('再短点');
      fs.writeFileSync(path.join(binding.realPath, 'title.txt'), short ? '欢迎' : '欢迎来到候车厅');
      text = '已写好标题';
    } else if (task.instruction.includes('成员私聊的需求裁决')) {
      decisions++;
      const data = JSON.parse(task.instruction.split('\n').at(-1));
      originalWords = data.userWords;
      const previous = data.records.find(r => r.userWords === '标题再短点');
      text = JSON.stringify({ decision: previous ? 'conflict' : 'approve', taskId: 'title', priorId: previous?.id || 0,
        summary: data.userWords, reason: '同一标题的长度要求相反', recommendation: '保留短标题',
        keepCost: '介绍放到正文', changeCost: '重做标题并重新验收' });
    } else {
      drafts++;
      text = JSON.stringify({ goal: '写欢迎标题', acceptance: [{ id: 'A1', text: '标题可见' }], testCommand: 'node --test',
        roundPlan: { title: '文案', tasks: [{ id: 'title', title: '欢迎标题', instruction: '写欢迎标题',
          feature: '欢迎', capability: 'projectWrite', providerId: 'openai', model: 'codex-cli', strength: 'default',
          selectionReason: '文案写手', writeScope: ['title.txt'], dependsOn: [], acceptanceIds: ['A1'] }],
          reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', strength: 'default',
            selectionReason: '免费异厂复核', deviationReason: '使用就绪型号' } } });
    }
    return { result: Promise.resolve({ ok: true, text }), stop() {} };
  } };
  let interval;
  try {
    const ready = () => window.webContents.executeJavaScript('Boolean(window.V32Shell && window.api)');
    await waitFor(ready, '渲染器未就绪');
    const created = services.spacesManager.createSpace({ rawDir: folder, name: 'A1 文案', memberIds: ['openai','zhipu'] });
    assert.ok(created.ok && created.alreadyExists);
    assert.equal(created.spaceId, existing.spaceId);
    const spaceId = created.space.spaceId;
    assert.equal(services.spacesManager.isSpaceAutonomyV2Enabled(spaceId), true);
    assert.equal(services.spacesManager.isSpaceAutonomyV2Enabled('casual'), false);
    const empty = path.join(root, 'new-project');
    fs.mkdirSync(empty);
    const fresh = services.spacesManager.createSpace({ rawDir: empty, name: '新文案项目' });
    assert.ok(fresh.ok && fresh.space.autonomyEventsV2);
    services.spacesManager.selectSpace(spaceId);
    const leader = services.spacesManager.getRuntime(spaceId).leader;
    const pm = leader.projectManager;
    const proposed = await pm.proposeProject({ text: '写欢迎标题', providerId: 'openai', prePlanWebSearch: false });
    assert.ok(proposed.ok, JSON.stringify(proposed));
    interval = setInterval(() => {
      const action = pm.getState().activeRun?.pendingAction;
      if (action?.type === 'candidate_gate_approval') pm.resolveAction({ ...action, decision: 'approve' });
    }, 40);
    const dispatched = await pm.dispatchProject({ planId: proposed.draft.planId, revision: proposed.draft.revision });
    assert.ok(dispatched.ok, JSON.stringify(dispatched));
    await dispatched.done;
    assert.equal(pm.getState().lastRun.status, 'completed', pm.getState().lastRun.failReason);
    const js = source => window.webContents.executeJavaScript(source);
    await waitFor(() => js("Boolean(window.UiLeaderInline?.getSummary()?.state?.project?.roleCards?.openai?.writer)"), '界面未收到写手角色卡');
    await js(`providerStatus = ['deepseek','openai','kimi','gemini','doubao'].map(id => ({id, availability:'ready', hasKey:true}));
      window.V32Shell.refresh(); document.querySelector('[data-dm-member="openai"]').click();`);
    await js("document.getElementById('box').value = '标题再短点'; document.getElementById('box').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))");
    await waitFor(() => js("document.getElementById('log').textContent.includes('已听清你的标题要求。')"), '成员私聊未收到文字回执');
    assert.equal(decisions, 0);
    assert.equal(writes, 1);
    await js("document.getElementById('box').value = '就这样'; document.getElementById('box').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))");
    await waitFor(() => js("Boolean(document.querySelector('#log .status-auto_approved'))"), '私聊缺少自动批准回执');
    await pm.whenIdle();
    assert.equal(fs.readFileSync(path.join(folder, 'title.txt'), 'utf8'), '欢迎');
    await js("document.getElementById('box').value = '把标题加长'; document.getElementById('v32-escalate-btn').click()");
    await waitFor(() => js("document.querySelector('#log .status-conflict')?.textContent.includes('重做标题')"), '私聊缺少冲突与代价');
    assert.equal(originalWords, '把标题加长');
    await js("document.querySelector('#log .status-conflict button:last-child').click()");
    await waitFor(() => js("Boolean(document.querySelector('#log .status-kept'))"), '保留按钮未交回宿主');
    assert.deepEqual([drafts, writes, decisions, dmCalls], [1, 2, 2, 1]);
    assert.equal(fs.readFileSync(path.join(folder, 'title.txt'), 'utf8'), '欢迎');
    console.log('ok 真窗口按钮 → IPC → 负责人裁决 → 原写手改文件 → 冲突卡保留旧决定');
  } finally {
    clearInterval(interval);
    if (!window.isDestroyed()) window.destroy();
    // Electron still has open profile files until process exit.
    process.once('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });
  }
}
if (require.main === module || process.versions.electron) {
  run().then(() => { console.log('1 passed, 0 failed'); require('electron').app.exit(0); },
    err => { console.error(err.stack); console.log('0 passed, 1 failed'); require('electron').app.exit(1); });
}
