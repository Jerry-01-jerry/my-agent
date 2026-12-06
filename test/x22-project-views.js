'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const QUESTION = '团队介绍先讲整体能力，还是先讲成员？';
const REPLIES = {
  deepseek: '我建议先讲整体能力，再用成员的案例说明分工。',
  kimi: '我赞成先讲团队能力，成员部分可以各用一句话介绍专长。',
};

async function run() {
  const { app, BrowserWindow } = require('electron');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x22-'));
  const project = path.join(profile, '团队介绍');
  fs.mkdirSync(project);
  app.setPath('userData', profile);
  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_SECRETS_PATH = path.join(profile, 'test-secrets.json');
  process.env.DEEPSEEK_API_KEY = 'x22-offline';
  process.env.MOONSHOT_API_KEY = 'x22-offline';
  global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: project });
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({ available: Object.hasOwn(REPLIES, id) });
  const calls = [];
  const gate = Promise.withResolvers();
  const draft = Promise.withResolvers();
  for (const [id, content] of Object.entries(REPLIES)) {
    const provider = require('../providers/' + id);
    provider.chat = provider.projectChat = async (messages, options) => {
      calls.push({ id, messages, options });
      if (options.leaderMode) {
        await draft.promise;
        return {
          ok: true, observedModel: options.model,
          message: { content: JSON.stringify({
            goal: '制作 2 页团队介绍 PPT',
            statusSummary: '顺序已确认。',
            acceptance: [{ id: 'A1', text: '输出 2 页 team-intro.pptx' }],
            testCommand: 'node --test verify-ppt.test.js',
            roundPlan: { title: '制作团队介绍', tasks: [{
              id: 'T1', title: '制作两页团队介绍', providerId: 'deepseek', model: 'deepseek-v4-flash',
              strength: 'default', selectionReason: '可用内置工程师', capability: 'projectWrite',
              writeScope: ['team-intro.pptx'], acceptanceIds: ['A1'], instruction: '生成两页 team-intro.pptx',
            }] },
          }) },
        };
      }
      await gate.promise;
      options.onDelta?.(content);
      return { ok: true, observedModel: options.model, message: { content }, usage: { inputTokens: 30, outputTokens: 14 } };
    };
  }

  require('../main');
  await app.whenReady();
  const win = BrowserWindow.getAllWindows()[0] ||
    await new Promise(resolve => app.once('browser-window-created', (_event, created) => resolve(created)));
  if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.setContentSize(1240, 780);
  const services = global.__MY_AGENT_TEST_SERVICES__;
  const js = source => win.webContents.executeJavaScript(source);
  const errors = [];
  win.webContents.on('console-message', details => {
    if (/No handler registered|Uncaught/.test(details.message)) errors.push(details.message);
  });
  const waitFor = async source => {
    for (const deadline = Date.now() + 12000; Date.now() < deadline;) {
      if (await js(source)) return;
      await delay(40);
    }
    assert.fail('等待超时 ' + source + '\n' + await js('document.querySelector("#main-pane").innerText.slice(-1000)'));
  };
  const output = path.resolve(__dirname, '../docs/x22-assets');
  fs.mkdirSync(output, { recursive: true });
  const capture = async name => fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG());
  const roomLabels = `[...document.querySelector('#v32-office-frame').contentDocument.querySelectorAll('.lbl:not([hidden])')]`;
  let passed = 0;
  try {
    await waitFor('Boolean(window.V32Shell && providerStatus.some(p => p.id === "deepseek" && p.availability === "ready"))');
    await js('document.querySelector("[aria-label=新建项目]").click()');
    await waitFor('document.querySelector("#v32-new-project-leader")?.open');
    await js('document.querySelector("#v32-new-project-leader button[value=continue]").click()');
    await waitFor('currentSpaceId !== "casual" && window.UiLeaderInline.getSummary().state?.spaceId === currentSpaceId');
    const spaceId = await js('currentSpaceId');
    const members = await js('window.api.spaceAdmitMembers({ spaceId: currentSpaceId, memberIds: ["kimi"] })');
    assert.equal(members.ok, true);
    assert.deepEqual(services.spacesManager.getSpaceMeta(spaceId).memberIds, ['deepseek', 'kimi']);
    assert.equal(services.c2Services.settingsStore.storePath, path.join(profile, 'settings.json'));
    const setting = await js('window.api.settingsUpdate({ tier: "budget", officeEnabled: true })');
    assert.equal(setting.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8')).tier, 'budget');
    await js('window.api.settingsUpdate({ tier: "balanced" })');
    console.log('ok 新建项目、加入 Kimi，并隔离两次档位写入');
    passed++;

    await js('document.querySelector("#v32-ch-office").click()');
    await waitFor(`document.querySelector('#v32-office-frame').contentWindow.__office3d && ${roomLabels}.length === 2`);
    const office = services.c2Services.office3dRuntime.store;
    const state = office.getState();
    assert.deepEqual(Object.keys(state.members), ['deepseek', 'kimi']);
    assert.equal(state.members.deepseek.role, 'leader');
    assert.equal(state.members.kimi.role, 'member');
    assert.deepEqual(await js(`${roomLabels}.map(e => e.dataset.memberId).sort()`), ['deepseek', 'kimi']);
    await delay(500);
    await capture('01-办公室-DeepSeek和Kimi.png');
    console.log('ok 办公室只显示项目成员及真实角色');
    passed++;

    const runtime = services.spacesManager.getRuntime(spaceId);
    const beforeLeader = runtime.leader.getState().log;
    const beforeGroup = runtime.groupChat.getState().messages;
    await js('document.querySelector("#v32-ch-roundtable").click()');
    await js(`document.querySelector("#v32-rt-input").value = ${JSON.stringify(QUESTION)};
      document.querySelector("#v32-rt-send").click();`);
    const roundtable = 'document.querySelector("#v32-roundtable-pane").innerText';
    assert.equal(await js('document.querySelector(".v32-ttl").innerText.trim()'), '圆桌');
    assert.ok((await js(roundtable)).includes(QUESTION));
    await waitFor('document.querySelector("#v32-rt-list .v32-rt-status")?.textContent === "进行中"');
    await capture('02-圆桌-原话立即显示.png');
    await waitFor('window.api.office3dGetState().then(({ state }) => state.roundtable.phaseLabel === "讨论中")');
    assert.deepEqual(office.getState().roundtable.participants.sort(), ['deepseek', 'kimi']);
    gate.resolve();
    await waitFor(`${roundtable}.includes(${JSON.stringify(REPLIES.deepseek)}) && ${roundtable}.includes(${JSON.stringify(REPLIES.kimi)})`);
    await waitFor('document.querySelector("#v32-rt-list .v32-rt-status")?.textContent === "已结束"');
    assert.deepEqual(runtime.leader.getState().log, beforeLeader);
    assert.deepEqual(runtime.groupChat.getState().messages, beforeGroup);
    assert.equal(runtime.leader.getState().project.draft, null);
    assert.deepEqual(calls.map(call => call.id).sort(), ['deepseek', 'kimi']);
    assert.ok(calls.every(call => call.options.mode === 'chat' && !call.options.leaderMode
      && call.messages.some(message => message.content.includes(QUESTION))));
    assert.deepEqual(errors, []);
    await capture('03-圆桌-两位成员回复.png');
    console.log('ok 圆桌立即显示原话及两位成员回复，主群记录和计划均未变化');
    passed++;

    await js(`void window.UiLeaderInline.sendToLeader('制作 2 页团队介绍 PPT，先讲团队能力再讲成员。', 'plan')`);
    await js('document.querySelector("#v32-ch-office").click()');
    const managerStatus = `${roomLabels}.find(e => e.dataset.memberId === 'deepseek')?.innerText`;
    await waitFor(`${managerStatus}?.includes('正在出计划')`);
    assert.equal(office.getState().members.kimi.status, 'idle');
    draft.resolve();
    await waitFor(`${managerStatus}?.includes('计划待批')`);
    await js('window.api.spaceSelect({ spaceId: "casual" })');
    assert.deepEqual(office.getState().members, {});
    await js(`window.api.spaceSelect({ spaceId: ${JSON.stringify(spaceId)} })`);
    assert.equal(office.getState().members.deepseek.taskText, '计划待批');
    console.log('ok 办公室显示项目经理出计划和待批，切换项目不串状态');
    passed++;
  } finally {
    gate.resolve();
    draft.resolve();
    await services.spacesManager.flushAll();
    console.log(`${passed} passed, ${4 - passed} failed`);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

if (require.main === module || process.versions.electron) {
  if (process.versions.electron) {
    run().then(() => require('electron').app.exit(0), error => {
      console.error(error.stack || error);
      require('electron').app.exit(1);
    });
  } else {
    const result = spawnSync(require('electron'), [__filename], { stdio: 'inherit', timeout: 40000 });
    if (result.error) console.error(result.error);
    process.exitCode = result.status ?? 1;
  }
}
