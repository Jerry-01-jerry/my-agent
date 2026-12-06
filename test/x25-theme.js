'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const palette = {
  dark: { main: '33, 33, 33', side: '24, 24, 24', input: '48, 48, 48', ink: '236, 236, 236', selected: '47, 47, 47' },
  light: { main: '255, 255, 255', side: '249, 249, 249', input: '244, 244, 244', ink: '13, 13, 13', selected: '234, 234, 234' },
};
const rgb = channels => `rgb(${channels})`;
const answer = [
  '我建议先走树荫多的河岸，再绕到旧街。沿途有长椅和可以避雨的屋檐，也留得出时间看展。',
  '如果午后下雨，就把顺序调过来。在旧街找家茶馆歇一歇，等雨停了再走到河边。',
].join('\n\n');

async function chatStub(_messages, options) {
  if (options.mode === 'route') return { ok: true, message: { content: '{"category":"daily"}' } };
  options.onReasoning?.('先看步行距离，再核对雨天可以停留的地方。');
  await delay(140);
  options.onDelta?.(answer);
  return {
    ok: true, observedModel: options.model, message: { content: answer },
    usage: { inputTokens: 14, outputTokens: 40 },
  };
}

function windowChecks(win) {
  const js = script => win.webContents.executeJavaScript(script);
  const wait = async predicate => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await js(predicate)) return;
      await delay(40);
    }
    assert.fail(`等待超时 ${predicate}\n${await js('document.body.innerText.slice(-1200)')}`);
  };
  const send = (input, button, text) => js(`(() => {
    const box = document.querySelector(${JSON.stringify(input)});
    box.value = ${JSON.stringify(text)};
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector(${JSON.stringify(button)}).click();
  })()`);
  const styles = (selector, ...properties) => js(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error(${JSON.stringify(`未找到元素 ${selector}`)});
    const style = getComputedStyle(element);
    return ${JSON.stringify(properties)}.map(property => style[property]);
  })()`);
  const capture = async (mode, name) => {
    const dir = process.env.MY_AGENT_X25_SCREENSHOTS || path.resolve(__dirname, '../docs/x25-assets');
    fs.mkdirSync(dir, { recursive: true });
    await win.webContents.capturePage();
    await delay(300);
    const png = (await win.webContents.capturePage()).toPNG();
    assert.ok(png.length > 30000, `截图为空 ${name}`);
    fs.writeFileSync(path.join(dir, `${mode}-${name}.png`), png);
  };
  const errors = [];
  win.webContents.on('console-message', ({ message }) => {
    if (/No handler registered|Uncaught/.test(message)) errors.push(message);
  });
  return { js, wait, send, styles, capture, errors };
}

async function assertChat(checks, mode, { sidebar, main, input, reply, user, selected }) {
  const theme = palette[mode];
  const { styles, wait } = checks;
  await wait(`matchMedia('(prefers-color-scheme: ${mode})').matches`);
  assert.deepEqual(await styles(sidebar, 'backgroundColor'), [rgb(theme.side)]);
  assert.deepEqual(await styles(main, 'backgroundColor'), [rgb(theme.main)]);
  assert.deepEqual(await styles(input, 'backgroundColor'), [rgb(theme.input)]);
  assert.deepEqual(await styles(reply, 'fontSize', 'lineHeight', 'color'), ['16px', '25.6px', rgb(theme.ink)]);
  if (user) assert.deepEqual(await styles(user, 'fontSize', 'lineHeight', 'backgroundColor'), ['16px', '25.6px', rgb(theme.input)]);
  if (selected) {
    await wait(`getComputedStyle(document.querySelector(${JSON.stringify(selected)})).backgroundColor === ${JSON.stringify(rgb(theme.selected))}`);
  }
}

async function verifyHarness(profile, check) {
  const { app, BrowserWindow, nativeTheme } = require('electron');
  for (const id of ['deepseek', 'kimi']) {
    const provider = require('../providers/' + id);
    provider.chat = provider.projectChat = chatStub;
  }
  const openai = require('../providers/openai');
  openai.getAvailability = openai.getCliAvailability = async () => ({ available: false, authKind: 'cli', error: 'CLI_NOT_FOUND' });
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({ available: ['deepseek', 'kimi'].includes(id) });
  global.__TEST_CONFIG_PATH__ = path.join(profile, 'config.json');
  process.env.MY_AGENT_TEST_HUD_ON_MINIMIZE = '1';
  const project = path.join(profile, '周末散步计划');
  fs.mkdirSync(project);
  global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: project });

  nativeTheme.themeSource = 'dark';
  require('../main');
  await app.whenReady();
  const win = BrowserWindow.getAllWindows()[0];
  assert.ok(win, '主窗口未启动');
  win.setContentSize(1320, 890);
  const checks = windowChecks(win);
  const { js, wait, send, styles, capture, errors } = checks;
  await wait('Boolean(window.V32Shell && providerStatus.some(p => p.id === "deepseek" && p.availability === "ready"))');
  if (await js('V32Shell.getWebSearchOn()')) await js('document.querySelector("#v32-web-btn").click()');

  const created = await js('window.api.spaceCreate({ name: "周末散步计划", leaderProviderId: "deepseek" })');
  assert.ok(created.ok, JSON.stringify(created));
  await js(`window.api.spaceSelect({ spaceId: ${JSON.stringify(created.spaceId || created.space.spaceId)} })`);
  await wait('currentSpaceId !== "casual" && Boolean(document.querySelector("#v32-ch-roundtable"))');
  assert.ok((await js('window.api.spaceAdmitMembers({ spaceId: currentSpaceId, memberIds: ["kimi"] })')).ok);

  const base = { sidebar: '.v32-side', main: '#main-pane', input: '#composer' };
  const bothThemes = async (name, selectors) => {
    for (const mode of Object.keys(palette)) {
      nativeTheme.themeSource = mode;
      await assertChat(checks, mode, selectors);
      await capture(mode, name);
    }
  };

  await check('主群深浅主题、正文、老板气泡、选中行及折叠侧栏', async () => {
    await js('V32Shell.enterMainGroup()');
    await send('#box', '#send', '周末想沿河散步半天，遇到下雨可以怎么安排？');
    await wait('Boolean(document.querySelector("#group-log .v32-reply-actions"))');
    await bothThemes('01-项目主群', {
      ...base, reply: '#group-log .v32-markdown', user: '#group-log .msg.me', selected: '.v32-side .v32-row.on',
    });
    assert.deepEqual(await styles('.v32-side .v32-row.on', 'fontSize'), ['14px']);
    for (const mode of Object.keys(palette)) {
      nativeTheme.themeSource = mode;
      await wait(`matchMedia('(prefers-color-scheme: ${mode})').matches`);
      await js('V32Shell.fold(); V32Shell.setPeek(true)');
      await wait('document.body.classList.contains("peek") && getComputedStyle(document.querySelector(".v32-side")).opacity === "1"');
      assert.deepEqual(await styles('.v32-side', 'backgroundColor'), [rgb(palette[mode].side)]);
      assert.deepEqual(await styles('#main-pane', 'maskImage'), ['none']);
      await js('V32Shell.unfold()');
    }
  });

  await check('项目成员私聊深浅主题', async () => {
    await js('selectSingleMember("kimi")');
    await send('#box', '#send', '下雨的话，你建议把散步顺序怎么调整？');
    await wait('Boolean(document.querySelector("#log .single-thread.active .v32-reply-actions"))');
    await bothThemes('02-项目成员私聊', {
      ...base, reply: '#log .single-thread.active .v32-markdown', user: '#log .single-thread.active .msg.me',
    });
  });

  await check('圆桌深浅主题，两位成员都有正文', async () => {
    await js('document.querySelector("#v32-ch-roundtable").click()');
    await send('#v32-rt-input', '#v32-rt-send', '请分别给一个晴天和雨天都能走的路线建议。');
    await wait('document.querySelectorAll("#v32-rt-list .v32-markdown").length >= 2 && document.querySelector("#v32-rt-list .v32-rt-status")?.textContent === "已结束"');
    await bothThemes('03-圆桌', {
      ...base, input: '.v32-rt-comp-box', reply: '#v32-rt-list [data-reply-id] .v32-markdown',
      user: '#v32-rt-list .msg.user',
    });
    await js('document.querySelector("#v32-rt-input").focus()');
    assert.deepEqual(await styles('#v32-rt-input', 'outlineStyle', 'boxShadow'), ['none', 'none']);
  });

  await check('设置深浅主题，导航和弹层均为实色', async () => {
    await js('V32Shell.enterMainGroup(); V32Shell.openSettingsModal("ui")');
    const frame = () => win.webContents.mainFrame.frames.find(child => child.url.includes('/ui/settings/index.html'));
    for (const mode of Object.keys(palette)) {
      nativeTheme.themeSource = mode;
      await wait(`matchMedia('(prefers-color-scheme: ${mode})').matches && Boolean(document.querySelector(".v32-settings-backdrop.open"))`);
      for (let i = 0; !frame() && i < 50; i++) await delay(40);
      assert.ok(frame(), '设置 iframe 未加载');
      let colors;
      for (let i = 0; i < 50; i++) {
        colors = await frame().executeJavaScript(`matchMedia('(prefers-color-scheme: ${mode})').matches &&
          document.querySelector('.ni.on[data-s="ui"]') &&
          [document.body, document.querySelector('.nav')].map(node => getComputedStyle(node).backgroundColor)`);
        if (colors && colors[0] === rgb(palette[mode].main)) break;
        await delay(40);
      }
      assert.ok(colors, '设置 iframe 未应用主题');
      const [body, nav] = colors;
      assert.equal(body, rgb(palette[mode].main));
      assert.equal(nav, rgb(palette[mode].side));
      assert.deepEqual(await styles('.v32-settings-modal', 'backgroundColor'), [rgb(palette[mode].main)]);
      await capture(mode, '04-设置');
    }
    assert.deepEqual(errors, []);
  });

  await check('办公室、引导、交付卡和 HUD 加载两套共享颜色', async () => {
    await js('V32Shell.closeSettingsModal()');
    assert.ok((await js('window.api.settingsUpdate({ officeEnabled: true })')).ok);
    await wait('Boolean(document.querySelector("#v32-ch-office"))');
    await js('document.querySelector("#v32-ch-office").click()');
    const frameCheck = async (page, selector, expected) => {
      for (const mode of Object.keys(palette)) {
        nativeTheme.themeSource = mode;
        const color = rgb(expected(palette[mode]));
        let matched = false;
        for (let i = 0; i < 60 && !matched; i++) {
          const frame = win.webContents.mainFrame.frames.find(child => child.url.includes(`/ui/${page}/index.html`));
          if (frame) matched = await frame.executeJavaScript(`(() => {
            const element = document.querySelector(${JSON.stringify(selector)});
            return element && getComputedStyle(element).backgroundColor === ${JSON.stringify(color)};
          })()`);
          if (!matched) await delay(40);
        }
        assert.ok(matched, `${page} 未应用 ${mode} 配色`);
        if (page === 'office3d') await capture(mode, '06-办公室');
      }
    };
    await frameCheck('office3d', '.hud', theme => theme.side);

    await js('V32Shell.enterMainGroup(); V32Shell.openOnboardingOverlay("full")');
    await frameCheck('onboarding', 'body', theme => theme.main);
    await js('V32Shell.closeOnboardingOverlay(); V32Shell.openOutroOverlay({ kind: "files" })');
    await frameCheck('outro', '.dc', theme => theme.input);
    await js('V32Shell.closeOutroOverlay()');

    if (process.platform === 'darwin') {
      app.focus({ steal: true });
      win.focus();
      const point = await js(`(() => {
        const button = document.querySelector('button[aria-label="最小化"]');
        const bounds = button.getBoundingClientRect();
        return { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
      })()`);
      for (const type of ['mouseDown', 'mouseUp']) {
        win.webContents.sendInputEvent({ type, button: 'left', clickCount: 1, ...point });
      }
    } else {
      win.minimize();
    }
    const getHud = () => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('/ui/hud/index.html'));
    for (let i = 0; !getHud() && i < 60; i++) await delay(40);
    assert.ok(getHud(), '最小化后 HUD 未启动');
    const hud = windowChecks(getHud());
    for (const mode of Object.keys(palette)) {
      nativeTheme.themeSource = mode;
      await hud.wait(`matchMedia('(prefers-color-scheme: ${mode})').matches && Boolean(document.querySelector('.hud'))`);
      assert.deepEqual(await hud.styles('.hud', 'backgroundColor'), [rgb(palette[mode].side)]);
    }
    win.restore();
    assert.deepEqual(errors, []);
  });
}

async function verifyStandalone(check) {
  const { app, nativeTheme } = require('electron');
  const provider = require('../providers/deepseek');
  provider.chat = provider.projectChat = chatStub;
  const openai = require('../providers/openai');
  openai.getAvailability = openai.getCliAvailability = async () => ({ available: false, authKind: 'cli', error: 'CLI_NOT_FOUND' });

  nativeTheme.themeSource = 'dark';
  const entry = require('../apps/chat/main').bootElectronApp();
  await app.whenReady();
  const win = entry.getWindow();
  win.setContentSize(1280, 860);
  const checks = windowChecks(win);
  const { js, wait, send, styles, capture, errors } = checks;

  await check('独立聊天 App 深浅主题、发送按钮与正文', async () => {
    await wait('Boolean(window.chatApi && document.querySelector("#msgInput"))');
    await send('#msgInput', '#btnSend', '想沿河散步半天，能给个雨天备选方案吗？');
    await wait('Boolean(document.querySelector("#msgCol .v32-reply-actions") && !document.querySelector("#btnSend.stop"))');
    for (const mode of Object.keys(palette)) {
      nativeTheme.themeSource = mode;
      await assertChat(checks, mode, {
        sidebar: '.side', main: '.chat', input: '.inp-box', reply: '#msgCol .v32-markdown',
        user: '#msgCol .msg.user .bubble', selected: '.conv-item.active',
      });
      assert.deepEqual(await styles('.conv-item.active .conv-title', 'fontSize'), ['14px']);
      await js(`document.querySelector('#msgInput').value = '谢谢';
        document.querySelector('#msgInput').dispatchEvent(new Event('input', { bubbles: true }));`);
      await wait('getComputedStyle(document.querySelector("#btnSend")).backgroundColor === "rgb(255, 255, 255)"');
      assert.deepEqual(await styles('#btnSend', 'backgroundColor', 'color'), [rgb('255, 255, 255'), rgb('13, 13, 13')]);
      await js(`document.querySelector('#msgInput').value = '';
        document.querySelector('#msgInput').dispatchEvent(new Event('input', { bubbles: true }));`);
      await capture(mode, '05-独立聊天App');
    }
    assert.deepEqual(errors, []);
  });
}

async function run(appKind) {
  const { app } = require('electron');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x25-'));
  app.setPath('userData', profile);
  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_SECRETS_PATH = path.join(profile, 'test-secrets.json');
  process.env.DEEPSEEK_API_KEY = 'x25-offline';
  process.env.MOONSHOT_API_KEY = 'x25-offline';
  const total = appKind === 'harness' ? 5 : 1;
  let passed = 0;
  const check = async (name, verify) => {
    await verify();
    console.log('  PASS  ' + name);
    passed++;
  };
  process.once('exit', () => fs.rmSync(profile, { recursive: true, force: true }));
  try {
    if (appKind === 'harness') await verifyHarness(profile, check);
    else await verifyStandalone(check);
  } finally {
    console.log(`${passed} passed, ${total - passed} failed`);
  }
}

if (require.main === module || process.versions.electron) {
  if (process.versions.electron) {
    run(process.argv[2]).then(() => require('electron').app.exit(0), error => {
      console.error(error.stack || error);
      require('electron').app.exit(1);
    });
  } else {
    for (const appKind of ['harness', 'chat']) {
      const result = spawnSync(require('electron'), [__filename, appKind], { stdio: 'inherit', timeout: 60000 });
      if (result.error) console.error(result.error);
      if (result.signal) console.error(`Electron ${appKind} 收到 ${result.signal}`);
      if (result.status !== 0) process.exitCode = result.status ?? 1;
    }
    if (!process.exitCode) console.log('6 passed, 0 failed (X25 真窗口)');
  }
}
