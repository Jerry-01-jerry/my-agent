'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const projectId = 'spc-mxbslwi8-e9f1f393';
const replayId = 'spc-x27-replay';
const fileName = 'ChatGPT介绍.pptx';
const offer = '现在出计划可以吗？';
const retries = 'Kimi 的 key 无效，去设置里重贴，或换一位评审专家。';
const reviewKey = 'sk-x27-offline-kimi';
const settingsMain = 'document.querySelector("#v32-settings-frame").contentDocument.querySelector("#main")';

function prepareProfile(root, source) {
  const profile = path.join(root, 'user-data');
  const index = [{ spaceId: 'casual', name: '闲聊' }];
  for (const spaceId of [projectId, replayId]) {
    const project = path.join(root, spaceId);
    const space = path.join(profile, 'spaces', spaceId);
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(space, { recursive: true, mode: 0o700 });
    const original = path.join(space, 'state.json');
    fs.copyFileSync(source, original);
    if (spaceId === replayId) {
      const state = JSON.parse(fs.readFileSync(original, 'utf8'));
      state.spaceId = spaceId;
      state.leader.log = state.leader.log.filter(item => item.seq <= 6);
      state.leader.seq = 6;
      state.leader.lastRunSummary = null;
      fs.writeFileSync(original, JSON.stringify(state), { mode: 0o600 });
    }
    const { dev, ino } = fs.statSync(project);
    index.push({ spaceId, name: spaceId === projectId ? '未命名文件夹 3' : '未命名文件夹 3 · 复现',
      binding: { projectId: spaceId, realPath: project, displayPath: project, dev, ino, isGitRepo: false },
      memberIds: ['deepseek', 'kimi', 'doubao'], leaderBinding: { providerId: 'deepseek' },
    });
  }
  fs.writeFileSync(path.join(profile, 'spaces', 'index.json'), JSON.stringify({
    schemaVersion: 1, selectedSpaceId: projectId, spaces: index,
  }));
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ outroEnabled: false }));
  return profile;
}

function stubModels() {
  const calls = { plan: 0, discuss: 0, writer: 0, reused: 0, kimi: 0, doubao: 0, balance: 0, kimiChat: 0 };
  const deepseek = require('../providers/deepseek');
  const kimi = require('../providers/kimi');
  const doubao = require('../providers/doubao');
  const openai = require('../providers/openai');
  openai.getAvailability = openai.getCliAvailability = async () => ({ authKind: 'cli', available: false });
  openai.chat = async () => { throw Error('意外调用 GPT'); };

  const reply = (model, content, extra) => ({
    ok: true, observedModel: model, message: { content, ...extra }, usage: { inputTokens: 140, outputTokens: 38 },
  });
  deepseek.chat = deepseek.projectChat = async (messages, options) => {
    if (options.leaderMode) {
      calls.plan++;
      const context = messages.map(message => message.content).join('\n');
      assert.match(context, /ChatGPT|gpt吧/);
      await delay(100);
      return reply(options.model, JSON.stringify({
        goal: '制作 ChatGPT 产品介绍演示文稿', statusSummary: '已确定内容与顺序。',
        acceptance: [{ id: 'A1', text: '演示文稿可以打开' }, { id: 'A2', text: '包含使用场景' },
          { id: 'A3', text: '内容面向用户' }, { id: 'A4', text: '结尾介绍如何上手' }],
        roundPlan: { title: '制作 ChatGPT 产品介绍', tasks: [{
          id: 'T1', providerId: 'deepseek', model: 'deepseek-v4-flash', strength: 'default',
          title: '制作 ChatGPT 产品演示文稿', capability: 'projectWrite', writeScope: [fileName],
          acceptanceIds: ['A1', 'A2', 'A3', 'A4'], instruction: '用 create_pptx 制作 ' + fileName,
          selectionReason: '使用已连接的内置工程师',
        }] },
      }));
    }
    if (options.tools?.length && messages.some(message => /create_pptx|工程师角色/.test(message.content || ''))) {
      calls.writer++;
      if (messages.some(message => /已恢复上次待评审文件/.test(message.content || ''))) {
        calls.reused++;
        return reply(options.model, '确认继续使用原有演示文稿。');
      }
      await delay(450);
      if (messages.some(message => message.role === 'tool')) return reply(options.model, '演示文稿已生成。');
      return reply(options.model, '', { tool_calls: [{ id: 'x27-create', type: 'function', function: {
        name: 'create_pptx', arguments: JSON.stringify({ path: fileName, title: 'ChatGPT 产品介绍',
          slides: Array.from({ length: 15 }, (_, i) => ({
            title: i === 14 ? '如何上手' : 'ChatGPT 产品介绍 · ' + (i + 1),
            bullets: ['面向普通用户', '介绍功能与使用场景'],
          })) }),
      } }] });
    }
    calls.discuss++;
    const line = '测试回复。' + '\n\n' + '我这就安排出 PPT 计划。';
    await delay(600);
    options.onDelta?.(line);
    return reply(options.model, line);
  };
  kimi.chat = async () => { throw Error('Kimi 绕过了宿主的账户配置'); };
  doubao.chat = doubao.projectChat = async (messages, options) => {
    assert.equal(options.hostConfig?.apiKey, 'sk-x27-offline-doubao');
    if (!messages.some(message => /审查整个功能/.test(message.content))) return reply(options.model, '豆包的圆桌回复。');
    calls.doubao++;
    return reply(options.model, JSON.stringify({ checked: ['A1', 'A2', 'A3', 'A4'], findings: [] }));
  };
  global.fetch = async (url, options = {}) => {
    const target = new URL(url);
    if (target.hostname === 'api.deepseek.com' && target.pathname === '/user/balance') {
      return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '23.40' }] }));
    }
    assert.equal(target.hostname, 'api.moonshot.cn', '测试仅允许访问桩 Kimi 国内站');
    assert.equal(options.headers.Authorization, 'Bearer ' + reviewKey);
    if (target.pathname.endsWith('/users/me/balance')) {
      calls.balance++;
      return new Response(JSON.stringify({ status: true, data: { available_balance: 5.8 } }), { status: 200 });
    }
    assert.equal(target.pathname, '/v1/chat/completions');
    const body = JSON.parse(options.body);
    if (body.messages.some(message => /审查整个功能/.test(message.content))) {
      calls.kimi++;
      await delay(400);
      return new Response(JSON.stringify({ error: { message: 'Invalid Authentication' } }), { status: 401 });
    }
    calls.kimiChat++;
    const frame = { model: body.model, choices: [{ index: 0, delta: { content: 'Kimi 已从设置页账户回复。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 26, completion_tokens: 15 } };
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  };
  return calls;
}

async function run() {
  const { app, BrowserWindow } = require('electron');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x27-test-')));
  const output = process.env.X27_SHOT_DIR || path.resolve(__dirname, '../docs/x27-assets');
  fs.mkdirSync(output, { recursive: true });
  process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  const profile = prepareProfile(root, process.env.X27_STATE_COPY);
  app.setPath('userData', profile);
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_CONFIG_PATH__ = path.join(profile, 'config.json');
  global.__TEST_CONFIRM_DIALOG_HOOK__ = () => true;
  let opened;
  global.__TEST_OPEN_DELIVERABLE_HOOK__ = args => { opened = args; return { ok: true }; };
  const calls = stubModels();
  require('../main');
  await app.whenReady();
  const win = BrowserWindow.getAllWindows()[0] ||
    await new Promise(resolve => app.once('browser-window-created', (_event, created) => resolve(created)));
  if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.setContentSize(1240, 790);
  win.show();
  win.focus();
  const js = source => win.webContents.executeJavaScript(source);
  const inLog = words => `document.querySelector('#group-log').innerText.includes(${JSON.stringify(words)})`;
  const waitFor = async source => {
    for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
      if (await js(source)) return;
      await delay(45);
    }
    assert.fail('等待超时 ' + source + '\n' + await js('document.querySelector("#main-pane").innerText.slice(-1400)'));
  };
  const capture = async name => {
    await delay(200);
    fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG());
  };
  const send = words => js(`document.querySelector('#box').value = ${JSON.stringify(words)};
    document.querySelector('#box').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#send').click();`);
  const buttonExpr = words => `[...document.querySelectorAll('#group-log button')].find(el =>
    el.textContent === ${JSON.stringify(words)} && !el.disabled)`;
  const click = async words => {
    await waitFor(`!!(${buttonExpr(words)})`);
    await js(`(${buttonExpr(words)}).click()`);
  };
  const saveKey = async (id, apiKey) => {
    const result = await js(`window.settingsBridge.keysSet(${JSON.stringify({ providerId: id, apiKey })})`);
    assert.ok(result.ok);
    await js('checkProviders()');
  };
  const wheel = async (selector, deltaY, precise) => {
    const point = await js(`(() => { const e=${selector}; const r=e.getBoundingClientRect();
      const f=e.ownerDocument.defaultView.frameElement?.getBoundingClientRect();
      return { x: Math.round((f?.left || 0) + r.left + r.width / 2),
        y: Math.round((f?.top || 0) + r.top + r.height / 2) }; })()`);
    win.webContents.sendInputEvent({ type: 'mouseWheel', ...point, deltaX: 0, deltaY,
      hasPreciseScrollingDeltas: precise, canScroll: true });
  };
  const group = 'document.querySelector("#group-log")';
  const gap = selector => `(${selector}.scrollHeight - ${selector}.clientHeight - ${selector}.scrollTop)`;
  const wheelTo = async (selector, deltaY, precise, condition) => {
    for (let step = 0; step < 30 && !(await js(condition)); step++) {
      await wheel(selector, deltaY, precise);
      await delay(100);
    }
    await waitFor(condition);
  };
  const revision = n => `UiLeaderInline.getSummary().state.project.draft?.revision === ${n} &&
    Array.from(${group}.querySelectorAll('button')).some(b => b.textContent === '开工' && !b.disabled)`;
  let passed = 0;
  const total = 8;
  try {
    await waitFor(`currentSpaceId === ${JSON.stringify(projectId)} && ${inLog('做一个能介绍这个软件的ppt')}`);
    await saveKey('deepseek', 'sk-x27-offline-deepseek');
    await saveKey('kimi', reviewKey);
    await waitFor('providerStatus.some(p => p.id === "deepseek" && p.availability === "ready")');
    await js(`window.__scrollChatToBottom(${group},true)`);
    await wheel(group, 4500, true);
    await waitFor(`${group}.scrollTop <= 1`);
    assert.equal(await js(`${group}.querySelectorAll('[data-work-progress]').length`), 0);
    await capture('01-旧项目主群滚到顶.png');
    passed++;

    await js('window.api.settingsOpenWindow({section:"acc"})');
    await waitFor(`document.querySelector('#v32-settings-backdrop').classList.contains('open') &&
      ${settingsMain}?.scrollHeight > ${settingsMain}?.clientHeight`);
    await waitFor(`${settingsMain}.innerText.includes('¥5.80')`);
    await delay(300);
    await wheelTo(settingsMain, -900, false, `${gap(settingsMain)} <= 1`);
    assert.ok(calls.balance > 0);
    await capture('02-设置滚到底.png');
    await js('window.V32Shell.closeSettingsModal()');
    passed++;

    await js(`window.api.spaceSelect({spaceId:${JSON.stringify(replayId)}})`);
    await waitFor(`currentSpaceId === ${JSON.stringify(replayId)} &&
      UiLeaderInline.getSummary().state?.spaceId === currentSpaceId && ${inLog('我现在就安排出计划')}`);
    await send('好');
    await waitFor(revision(1));
    assert.equal(calls.discuss, 0, '同意应直接出计划');
    assert.equal(calls.plan, 1);
    const planLog = await js(`UiLeaderInline.getSummary().state.log.map(e => [e.kind,e.text])`);
    assert.equal(planLog.filter(([kind, words]) => kind === 'user' && words === '好').length, 1, JSON.stringify(planLog));
    await waitFor(`${gap(group)} <= 1`);
    await capture('03-回复好直接出现计划卡.png');
    passed++;

    await click('开工');
    await waitFor(`${group}.querySelector('[data-work-progress]')?.textContent.includes('正在检查交付')`);
    await waitFor(`!!(${buttonExpr('接着做')}) && ${inLog('待评审')} && ${inLog(retries)}`);
    assert.equal(calls.kimi, 1);
    assert.equal(calls.doubao, 0);
    assert.equal(await js(`${group}.querySelectorAll('[data-work-progress]').length`), 0);
    assert.equal(await js(inLog('交付没能合并到项目文件夹')), false);
    await click('打开文件');
    await waitFor(`!(${inLog('文件不可用')})`);
    for (let i = 0; i < 30 && !opened; i++) await delay(30);
    assert.ok(opened?.absPath.includes('/review-documents/'));
    assert.ok(fs.statSync(opened.absPath).size > 0);
    const { verifyDocuments } = require('../project/document-delivery');
    assert.ok(verifyDocuments({ realPath: path.dirname(opened.absPath) }, [fileName], { pages: 15 }).passed);
    assert.equal(fs.existsSync(path.join(root, replayId, fileName)), false);
    await capture('04-评审认证失败后保留PPT.png');
    passed++;

    await saveKey('doubao', 'sk-x27-offline-doubao');
    await waitFor('providerStatus.some(p => p.id === "doubao" && p.availability === "ready")');
    await click('接着做');
    await waitFor(revision(2));
    await capture('05-接着做的第二版计划卡.png');
    await click('开工');
    await waitFor(`${inLog('已换 豆包 继续评审')}`);
    await waitFor(`${inLog('检查通过，可以把改动合进项目')}`);
    assert.equal(calls.kimi, 2);
    assert.equal(calls.doubao, 1);
    assert.equal(calls.reused, 1);
    assert.equal(await js(`${group}.querySelectorAll('[data-work-progress]').length`), 0);
    await capture('06-Kimi认证失败后豆包接手.png');
    await click('批准合并');
    await waitFor(inLog('已完成，交付文件在项目文件夹'));
    assert.ok(verifyDocuments({ realPath: path.join(root, replayId) }, [fileName], { pages: 15 }).passed);
    assert.deepEqual(fs.readFileSync(path.join(root, replayId, fileName)), fs.readFileSync(opened.absPath));
    const delivery = await js(`UiLeaderInline.getSummary().state.log.findLast(entry => entry.kind === 'delivery')`);
    for (const id of ['A1', 'A2', 'A3', 'A4']) assert.ok(delivery.technicalDetail.includes(id + '：已验收'));
    passed++;

    await js(`localStorage.setItem('ma.casual.history.v1', JSON.stringify([
      { id: 'old-gpt', title: '你好', messages: [{ role:'user', text:'你好' },
        { role:'assistant', provider:'openai', text:'你好，有什么可以帮你？' }] },
      { id: 'old-long', title: '旧私聊滚动', messages: Array.from({length:24}, (_, i) =>
        ({role:i%2 ? 'assistant' : 'user', provider:'openai', text:'较长的私聊记录 ' + (i + 1)})) }
      ]));
      window.V32Shell.refreshAll();
      document.querySelector('#v32-all-ai-row').click();`);
    await waitFor('!!document.querySelector(".v32-global-drawer.open [data-casual-history-id=old-long]")');
    await js(`document.querySelector('.v32-global-drawer [data-gai="deepseek"]').click()`);
    await waitFor('currentSpaceId === "casual" && selection === "deepseek"');
    await js('document.querySelector("[data-casual-history-id=old-long]").click()');
    const single = 'document.querySelector("#log")';
    await waitFor(`selection === "openai" && ${gap(single)} <= 1 && ${single}.scrollTop > 200`);
    await wheelTo(single, 1000, false, `${single}.scrollTop <= 1`);
    await js('document.querySelector("[data-casual-history-id=old-gpt]").click()');
    assert.equal(await js('selection'), 'openai');
    assert.ok(await js(`${single}.innerText.includes('你好')`));
    assert.equal(await js('document.querySelector("#v32-project-tree").innerText.includes("历史对话")'), false);
    await capture('07-全部AI里的GPT旧私聊.png');
    passed++;

    await js(`window.api.spaceSelect({spaceId:${JSON.stringify(replayId)}})`);
    await waitFor(`currentSpaceId === ${JSON.stringify(replayId)} && ${inLog('已完成，交付文件在项目文件夹')}`);
    await send('谢谢');
    await waitFor(`${inLog('谢谢')}`);
    await wheel(group, 3000, true);
    await waitFor(`${group}.scrollTop <= 1`);
    await waitFor(inLog(offer));
    assert.equal(await js(inLog('我这就安排出 PPT 计划')), false);
    assert.ok(await js(`${group}.scrollTop <= 1`), '新回复不能把正在向上翻的人拉回去');
    await wheelTo(group, -850, false, `${gap(group)} <= 1`);
    await send('还有一个问题');
    await waitFor(`UiLeaderInline.getSummary().state.log.at(-1)?.text.includes(${JSON.stringify(offer)}) &&
      UiLeaderInline.getSummary().state.log.at(-2)?.text === '还有一个问题'`);
    assert.ok(await js(`${gap(group)} <= 1`));
    passed++;

    process.env.MOONSHOT_API_KEY = 'x27-unused-env-key';
    process.env.MOONSHOT_BASE_URL = 'https://api.moonshot.ai/v1/chat/completions';
    require('../providers/kimi').resetRateWindow();
    await js(`document.querySelector('#v32-ch-roundtable').click();
      document.querySelector('#v32-rt-input').value = '验证圆桌账户';
      document.querySelector('#v32-rt-send').click();`);
    await waitFor(`document.querySelector('.v32-rt-list')?.innerText.includes('Kimi 已从设置页账户回复。')`);
    const updated = await js(`window.api.spaceSetLeader({ scope: currentScope('leader'), providerId: 'kimi' })`);
    assert.ok(updated.ok);
    await waitFor(`UiLeaderInline.getSummary().leaderProviderId === 'kimi'`);
    await js('window.V32Shell.enterMainGroup()');
    await send('验证项目经理账户');
    await waitFor(`UiLeaderInline.getSummary().state.log.at(-1)?.providerId === 'kimi' && ${inLog('Kimi 已从设置页账户回复。')}`);
    assert.equal(calls.kimiChat, 2);
    passed++;
    await global.__MY_AGENT_TEST_SERVICES__.spacesManager.flushAll();
  } finally {
    console.log(`${passed} passed, ${total - passed} failed`);
  }
}

if (process.versions.electron) {
  run().then(() => require('electron').app.exit(0), error => {
    console.error(error.stack);
    require('electron').app.exit(1);
  });
} else if (require.main === module) {
  const source = process.argv[2] || path.join(os.homedir(), 'Library', 'Application Support', 'my-agent', 'spaces', projectId, 'state.json');
  const result = spawnSync(require('electron'), [__filename], {
    env: { ...process.env, X27_STATE_COPY: source }, stdio: 'inherit', timeout: 120000,
  });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
}
