'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const MEMBERS = ['deepseek', 'kimi'];
const QUESTIONS = ['团队介绍先讲整体能力，还是先讲成员？', '举一个例子。'];
const REPLIES = { deepseek: '我建议先讲整体能力，再用案例介绍分工。', kimi: '我赞成先讲团队能力，成员各用一句话介绍。' };
const SETTINGS_FRAME = 'document.querySelector("#v32-settings-frame")';
const ROUND_SECTIONS = 'document.querySelectorAll(".v32-rt-session")';

function copyProjectProfile(source, profile) {
  const spaces = path.join(source, 'spaces');
  const indexPath = path.join(spaces, 'index.json');
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const project = index.spaces.find(item => item.name === '未命名文件夹 4' && !item.archived);
  assert.ok(project && /^spc-[a-z0-9-]+$/.test(project.spaceId), '未找到真实的旧项目');
  assert.deepEqual(project.memberIds, MEMBERS);
  assert.equal(project.leaderBinding?.providerId, 'deepseek');

  const target = path.join(profile, 'spaces', project.spaceId);
  fs.mkdirSync(target, { recursive: true });
  const statePath = path.join(spaces, project.spaceId, 'state.json');
  fs.copyFileSync(statePath, path.join(target, 'state.json'));
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(profile, 'project-')));
  const { dev, ino } = fs.statSync(sandbox);
  const binding = { ...project.binding, realPath: sandbox, displayPath: sandbox, dev, ino, isGitRepo: false, gitDir: null };
  fs.writeFileSync(path.join(profile, 'spaces', 'index.json'), JSON.stringify({
    ...index, selectedSpaceId: project.spaceId,
    spaces: [index.spaces.find(item => item.spaceId === 'casual'), { ...project, binding }],
  }), { mode: 0o600 });

  const storage = path.join('Local Storage', 'leveldb');
  const originalStorage = path.join(source, storage);
  if (fs.existsSync(originalStorage)) {
    fs.cpSync(originalStorage, path.join(profile, storage), {
      recursive: true,
      filter: file => path.basename(file) !== 'LOCK' && !fs.lstatSync(file).isSymbolicLink(),
    });
  }
  return project.spaceId;
}

async function verifyLegacy({ js, waitFor, capture, win, projectId, calls }) {
  for (const id of MEMBERS) {
    const saved = await js(`window.settingsBridge.keysSet({ providerId: ${JSON.stringify(id)}, apiKey: 'sk-x23-offline-' + ${JSON.stringify(id)} })`);
    assert.ok(saved.ok, `无法保存 ${id} 的临时桩 Key`);
    assert.equal((await require('../providers').availabilityOf(id)).available, false, '旧的环境变量检查必须不就绪');
  }
  await waitFor(`currentSpaceId === ${JSON.stringify(projectId)} && Boolean(document.querySelector('#v32-ch-roundtable'))`);
  const statuses = await js('window.api.getProviderStatus()');
  assert.deepEqual(statuses.filter(item => MEMBERS.includes(item.id) && item.availability === 'ready').map(item => item.id), MEMBERS);
  await js('document.querySelector("#v32-ch-roundtable").click()');
  const send = text => js(`document.querySelector('#v32-rt-input').value = ${JSON.stringify(text)};
    document.querySelector('#v32-rt-send').click();`);
  const latest = `${ROUND_SECTIONS}[${ROUND_SECTIONS}.length - 1]`;
  const countBefore = await js(`${ROUND_SECTIONS}.length`);
  const oldBubbles = await js(`(${latest}?.querySelectorAll('.v32-rt-bubble').length || 0)`);
  await send(QUESTIONS[0]);
  await waitFor(`${latest}?.querySelector('.v32-rt-status').textContent !== '进行中'`);
  const firstResult = await js(`${latest}.innerText`);
  assert.ok(firstResult.includes(REPLIES.deepseek) && firstResult.includes(REPLIES.kimi), firstResult);
  assert.equal(await js(`${ROUND_SECTIONS}.length`), Math.max(1, countBefore));
  assert.ok(await js(`${latest}.querySelectorAll('.v32-rt-bubble').length`) >= oldBubbles + 3);
  const firstSection = await js(`${latest}.dataset.roundtableId`);
  await capture('01-旧项目-DeepSeek和Kimi回复.png');

  await send(QUESTIONS[1]);
  await waitFor(`${latest}.querySelector('.v32-rt-status').textContent !== '进行中'`);
  assert.equal(await js(`${latest}.dataset.roundtableId`), firstSection);
  assert.equal(await js(`${ROUND_SECTIONS}.length`), Math.max(1, countBefore));
  assert.match(await js(`${latest}.innerText`), /举一个例子/);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(call => call.id).sort(), ['deepseek', 'deepseek', 'kimi', 'kimi']);
  for (const call of calls.slice(2)) {
    assert.ok(call.messages.some(message => message.content.includes(QUESTIONS[0])), '追问需要带上同场前文');
  }
  await capture('02-旧项目-同一场追问.png');
  console.log('  PASS  旧项目仅用设置账户 Key，两位成员回复，追问留在同段并带上前文');

  for (const id of MEMBERS) await js(`window.settingsBridge.keysDelete(${JSON.stringify(id)})`);
  await send('现在谁能回复？');
  const system = `${latest}.querySelector('.v32-rt-bubble:last-child')`;
  await waitFor(`${latest}.querySelector('.v32-rt-status').textContent === '未完成'`);
  const failed = await js(`${latest}.innerText`);
  // X26 文案：成员缺 Key 时指向 AI 账户。
  assert.match(failed, /DeepSeek[^\n]*还没加 Key/);
  assert.match(failed, /Kimi[^\n]*还没加 Key/);
  const newBubbles = await js(`${latest}.querySelectorAll('.v32-rt-bubble').length`);
  assert.ok(newBubbles >= oldBubbles + 9);
  assert.equal(calls.length, 4);
  const copy = `${system}.querySelector('.v32-reply-actions')`;
  const visibility = `getComputedStyle(${copy}).visibility`;
  win.webContents.sendInputEvent({ type: 'mouseMove', x: 50, y: 50 });
  await waitFor(`${visibility} === 'hidden'`);
  const point = await js(`(() => { const r = ${system}.querySelector('.msg').getBoundingClientRect();
    return { x: Math.floor(r.left + 8), y: Math.floor(r.top + 6) }; })()`);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
  await waitFor(`${visibility} === 'visible'`);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: 50, y: 50 });
  await waitFor(`${visibility} === 'hidden'`);
  await js(`${system}.querySelector('.v32-rt-settings-link').click()`);
  await waitFor(`document.querySelector('#v32-settings-backdrop').classList.contains('open') &&
    ${SETTINGS_FRAME}.contentDocument?.querySelector('.ni.on')?.dataset.s === 'acc'`);
  console.log('  PASS  无 Key 时列出两位成员及原因，可打开账户设置，复制仅在悬停时出现');
}

async function verifyFresh({ js, waitFor, capture, profile, services }) {
  assert.equal(fs.existsSync(path.join(profile, 'settings.json')), false);
  const project = path.join(profile, 'project');
  fs.mkdirSync(project);
  assert.ok(services.spacesManager.createSpace({ rawDir: project, name: '默认设置验证' }).ok);
  await waitFor('Boolean(document.querySelector("#v32-ch-roundtable"))');
  assert.equal(await js('!!document.querySelector("#v32-ch-office")'), false);
  const settings = await js('window.api.settingsGet()');
  assert.equal(settings.settings.officeEnabled, false);
  assert.equal(settings.settings.hudEnabled, true);
  await js('window.api.settingsOpenWindow({ section: "ui" })');
  await waitFor(`${SETTINGS_FRAME}.contentDocument?.querySelector('.ni.on')?.dataset.s === 'ui'`);
  const switchOn = id => `${SETTINGS_FRAME}.contentDocument.querySelector('[data-bool="${id}"]').classList.contains('on')`;
  await waitFor(switchOn('hudEnabled'));
  assert.equal(await js(switchOn('officeEnabled')), false);
  await delay(350);
  await capture('03-新用户-办公室关-HUD开.png');
  await js(`${SETTINGS_FRAME}.contentDocument.querySelector('[data-bool=officeEnabled]').click()`);
  await waitFor(`(${switchOn('officeEnabled')}) && Boolean(document.querySelector('#v32-ch-office'))`);
  console.log('  PASS  新用户办公室默认关且可开启，HUD 默认开');
}

async function run(mode, source) {
  const { app, BrowserWindow } = require('electron');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x23-'));
  let passed = 0;
  const total = mode === 'legacy' ? 2 : 1;
  try {
    const projectId = mode === 'legacy' ? copyProjectProfile(source, profile) : null;
    app.setPath('userData', profile);
    process.env.MY_AGENT_TEST_MODE = '1';
    process.env.MY_AGENT_SECRETS_PATH = path.join(profile, 'secrets.json');
    global.__TEST_CONFIG_PATH__ = path.join(profile, 'config.json');
    const unavailable = async () => ({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
    const openai = require('../providers/openai');
    openai.getAvailability = openai.getCliAvailability = unavailable;
    const calls = [];
    for (const id of MEMBERS) {
      const provider = require('../providers/' + id);
      provider.chat = async () => { throw new Error('意外走了环境变量聊天路径'); };
      provider.projectChat = async (messages, options) => {
        assert.equal(options.hostConfig?.apiKey, `sk-x23-offline-${id}`);
        assert.equal(options.mode, 'chat');
        assert.ok(!options.leaderMode);
        calls.push({ id, messages });
        return { ok: true, observedModel: options.model, message: { content: REPLIES[id] }, usage: { inputTokens: 30, outputTokens: 14 } };
      };
    }

    require('../main');
    await app.whenReady();
    const win = BrowserWindow.getAllWindows()[0] ||
      await new Promise(resolve => app.once('browser-window-created', (_event, created) => resolve(created)));
    if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    win.setContentSize(1240, 780);
    const js = async sourceCode => {
      try {
        return await win.webContents.executeJavaScript(sourceCode);
      } catch (cause) {
        throw new Error(`执行页面检查失败 ${sourceCode}`, { cause });
      }
    };
    const waitFor = async sourceCode => {
      for (const deadline = Date.now() + 12000; Date.now() < deadline;) {
        if (await js(sourceCode)) return;
        await delay(40);
      }
      assert.fail('等待超时 ' + sourceCode);
    };
    const output = path.resolve(__dirname, '../docs/x23-assets');
    fs.mkdirSync(output, { recursive: true });
    const capture = async name => fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG());
    const services = global.__MY_AGENT_TEST_SERVICES__;
    const errors = [];
    win.webContents.on('console-message', details => {
      if (/No handler registered|Uncaught/.test(details.message)) errors.push(details.message);
    });
    await waitFor('Boolean(window.V32Shell)');
    const fixtures = { js, waitFor, capture, profile, services, win, projectId, calls };
    if (mode === 'legacy') await verifyLegacy(fixtures);
    else await verifyFresh(fixtures);
    assert.deepEqual(errors, []);
    passed = total;
    await services.spacesManager.flushAll();
  } finally {
    console.log(`${passed} passed, ${total - passed} failed`);
    process.once('exit', () => fs.rmSync(profile, { recursive: true, force: true }));
  }
}

if (require.main === module || process.versions.electron) {
  if (process.versions.electron) {
    run(process.argv[2], process.argv[3]).then(() => require('electron').app.exit(0), error => {
      console.error(error.stack || error);
      require('electron').app.exit(1);
    });
  } else {
    const source = process.argv[2] || path.join(os.homedir(), 'Library', 'Application Support', 'my-agent');
    for (const mode of ['legacy', 'fresh']) {
      const result = spawnSync(require('electron'), [__filename, mode, source], { stdio: 'inherit', timeout: 40000 });
      if (result.error) console.error(result.error);
      if (result.status !== 0) {
        if (result.signal) console.error(`Electron ${mode} 收到 ${result.signal}`);
        process.exitCode = result.status ?? 1;
      }
    }
    if (!process.exitCode) console.log('3 passed, 0 failed (X23 专项)');
  }
}
