'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const DEMAND = '帮我做一份面向团队的 2 页项目介绍 PPT。';
const QUESTION = '这份介绍要用哪种风格？';
const MERGE_LINE = '检查通过，可以把改动合进项目。';
const READINESS = 'Boolean(window.V32Shell && providerStatus.some(p => p.id === "deepseek" && p.availability === "ready"))';

function runAllPhases() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x19-')));
  const electron = require('electron');
  let passed = 0;
  let failed = 0;
  try {
    for (const phase of ['workflow', 'restart', 'hud']) {
      const result = spawnSync(electron, [__filename], {
        env: { ...process.env, X19_TEMP_ROOT: root, X19_PHASE: phase },
        stdio: 'inherit',
        timeout: phase === 'hud' ? 25000 : 70000,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, `${phase} 阶段失败`);
      passed++;
    }
  } catch (error) {
    failed++;
    console.error(error.stack || error);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = Number(failed > 0);
  }
}

async function composeComparisonPng(BrowserWindow, leftPngBuf, rightPngBuf, leftLabel, rightLabel, outPath) {
  const w = 960;
  const h = 580;
  const cw = new BrowserWindow({
    width: w,
    height: h,
    show: false,
    frame: false,
    backgroundColor: '#12131a',
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    const leftB64 = leftPngBuf.toString('base64');
    const rightB64 = rightPngBuf.toString('base64');
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0;padding:0}
      body{width:${w}px;height:${h}px;background:#12131a;color:#f4f4f6;font-family:-apple-system,"PingFang SC",sans-serif;display:flex;flex-direction:column;padding:16px;gap:12px}
      .grid{flex:1;display:grid;grid-template-columns:1fr 1fr;gap:16px;min-height:0}
      .col{display:flex;flex-direction:column;gap:8px;min-height:0}
      .lbl{font-size:13px;font-weight:600;color:rgba(255,255,255,.86);letter-spacing:.2px;display:flex;align-items:center;justify-content:space-between}
      .lbl small{font-weight:400;color:rgba(255,255,255,.45)}
      .box{flex:1;border-radius:14px;overflow:hidden;border:1px solid rgba(255,255,255,.1);background:radial-gradient(80% 70% at 20% 30%,#3b4a7a 0%,transparent 60%),radial-gradient(70% 60% at 80% 80%,#7a4a5e 0%,transparent 60%),#1b1d2a;display:flex;align-items:center;justify-content:center}
      .box img{max-width:100%;max-height:100%;object-fit:contain;display:block}
    </style></head><body>
      <div class="grid">
        <div class="col"><div class="lbl"><span>${leftLabel}</span><small>docs/ui-mockups/hud.html</small></div><div class="box"><img id="l" src="data:image/png;base64,${leftB64}"></div></div>
        <div class="col"><div class="lbl"><span>${rightLabel}</span><small>真 App HUD</small></div><div class="box"><img id="r" src="data:image/png;base64,${rightB64}"></div></div>
      </div>
    </body></html>`;
    await cw.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    await cw.webContents.executeJavaScript(`Promise.all([...document.images].map(i => i.complete ? null : new Promise(r => { i.onload = i.onerror = r; })))`);
    await delay(120);
    const png = (await cw.webContents.capturePage()).toPNG();
    fs.writeFileSync(outPath, png);
  } finally {
    if (!cw.isDestroyed()) cw.destroy();
  }
}

async function captureHudMockup(BrowserWindow, { dock = 'right', open = false } = {}) {
  const mw = new BrowserWindow({
    width: 640,
    height: open ? 720 : 540,
    show: false,
    frame: false,
    backgroundColor: '#1b1d2a',
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    const query = { static: '1', dock };
    if (open) query.open = '1';
    await mw.loadFile(path.resolve(__dirname, '../docs/ui-mockups/hud.html'), { query });
    await delay(250);
    await mw.webContents.executeJavaScript(`(() => {
      document.querySelectorAll('.ctl, .hint, .win, .menubar').forEach(el => { el.style.display = 'none'; });
      if (typeof size === 'function') size();
    })()`);
    await delay(200);
    return (await mw.webContents.capturePage()).toPNG();
  } finally {
    if (!mw.isDestroyed()) mw.destroy();
  }
}

async function runHudPhase(root, output) {
  const { app, BrowserWindow, screen } = require('electron');
  const profile = path.join(root, 'hud-user-data');
  fs.mkdirSync(profile, { recursive: true });
  const folders = [];
  for (let i = 1; i <= 5; i++) {
    const d = path.join(root, `hud-proj-${i}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'README.md'), `# Project ${i}\n`);
    folders.push(d);
  }
  app.setPath('userData', profile);
  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_TEST_HUD_ON_MINIMIZE = '1';
  process.env.MY_AGENT_SECRETS_PATH = path.join(profile, 'test-secrets.json');
  process.env.DEEPSEEK_API_KEY = 'x19-offline-stub';
  process.env.DOUBAO_API_KEY = 'x19-offline-stub';
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({ available: ['deepseek', 'doubao'].includes(id) });

  require('../main');
  await app.whenReady();
  let cursor = { x: -100000, y: -100000 };
  screen.getCursorScreenPoint = () => cursor;
  const win = BrowserWindow.getAllWindows()[0] ||
    await new Promise(resolve => app.once('browser-window-created', (_e, created) => resolve(created)));
  if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.setContentSize(1180, 760);
  await delay(300);

  const services = global.__MY_AGENT_TEST_SERVICES__;
  const sm = services.spacesManager;
  const hudRuntime = services.c2Services.hudRuntime;
  assert.equal(services.c2Services.settingsStore.storePath, path.join(profile, 'settings.json'));
  const hudEvents = () => fs.readFileSync(path.join(profile, 'hud-window.log'), 'utf8').trim()
    .split('\n').map(line => JSON.parse(line));

  async function hudCenter(selector) {
    return hudRuntime.getWindow().webContents.executeJavaScript(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
  }

  async function hoverHud() {
    const { x, y } = await hudCenter('#hud');
    const bounds = hudRuntime.getWindow().getBounds();
    cursor = { x: bounds.x + x, y: bounds.y + y };
  }

  async function dragHud(selector, getTarget) {
    const hudWin = hudRuntime.getWindow();
    const debug = hudWin.webContents.debugger;
    const start = await hudCenter(selector);
    const original = hudWin.getBounds();
    const area = screen.getDisplayMatching(original).workArea;
    const target = getTarget(area);
    const firstMove = { x: start.x + (start.x < 65 ? 26 : -40), y: start.y + 32 };
    cursor = { x: original.x + start.x, y: original.y + start.y };
    debug.attach('1.3');
    const input = (type, point, buttons) => debug.sendCommand('Input.dispatchMouseEvent', {
      type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', buttons, clickCount: 1,
    });
    try {
      await input('mouseMoved', start, 0);
      await input('mousePressed', start, 1);
      await delay(35);
      cursor = { x: original.x + firstMove.x, y: original.y + firstMove.y };
      await input('mouseMoved', firstMove, 1);
      for (let attempt = 0; attempt < 10 && hudWin.getBounds().x === original.x; attempt++) await delay(30);
      const moved = hudWin.getBounds();
      assert.notDeepEqual(moved, original, 'HUD 必须在松手前随指针移动');
      await hudWin.webContents.executeJavaScript("document.querySelector('#hud').dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }))");
      cursor = target;
      await delay(50);
      const atTarget = hudWin.getBounds();
      assert.notDeepEqual(atTarget, moved, '拖出旧窗口仍应跟随屏幕坐标');
      await input('mouseReleased', { x: Math.max(0, target.x - atTarget.x), y: Math.max(0, target.y - atTarget.y) }, 0);
      await delay(50);
      return target;
    } finally {
      debug.detach();
    }
  }

  const createdSpaces = [];
  const names = ['项目介绍 PPT', '资料站', '数模论文', '课程作业', '个人笔记'];
  for (let i = 0; i < 5; i++) {
    const res = sm.createSpace({ rawDir: folders[i], name: names[i], leaderProviderId: 'deepseek' });
    assert.equal(res.ok, true);
    createdSpaces.push(res.space);
  }
  sm.admitMembers(createdSpaces[0].spaceId, ['deepseek', 'doubao']);

  // Build realistic snapshot with 1 active running project + 4 idle projects (total = 5 > 3)
  const sampleProjects = [
    {
      id: createdSpaces[0].spaceId,
      icon: '项',
      name: '项目介绍 PPT',
      step: '第 1/2 步',
      prog: 55,
      idle: false,
      badge: 0,
      members: [
        { id: 'deepseek', name: 'DeepSeek', role: '工程师', q: 82, st: 'work', line: '正在制作 project-intro.pptx' },
        { id: 'doubao', name: '豆包', role: '评审专家', q: 95, st: 'wait', line: '等待检查交付' },
      ],
      card: null,
    },
    ...createdSpaces.slice(1).map((sp) => ({
      id: sp.spaceId,
      icon: sp.name.slice(0, 1),
      name: sp.name,
      step: '空闲',
      prog: 0,
      idle: true,
      badge: 0,
      members: [{ id: 'deepseek', name: 'DeepSeek', role: '项目经理', q: 82, st: 'wait', line: '空闲' }],
      card: null,
    })),
  ];

  let passed = 0;
  let failed = 0;
  const checks = [];
  const check = (name, fn) => checks.push({ name, fn });

  const hudTimeout = setTimeout(() => {
    console.error('HUD 阶段超过 12 秒超时退出');
    app.exit(1);
  }, 12000);
  hudTimeout.unref?.();

  check('HUD 初始随主窗口隐藏，最小化监听自动弹出右边缘细条并合并 4 个空闲项目', async () => {
    assert.equal(hudRuntime.isVisible(), false, '主窗口展开时 HUD 应隐藏');
    if (process.platform === 'darwin') {
      app.focus({ steal: true });
      win.focus();
      const point = await win.webContents.executeJavaScript(`(() => {
        const bounds = document.querySelector('button[aria-label="最小化"]').getBoundingClientRect();
        return { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
      })()`);
      for (const type of ['mouseDown', 'mouseUp']) {
        win.webContents.sendInputEvent({ type, button: 'left', clickCount: 1, ...point });
      }
    } else {
      win.minimize();
    }
    for (let attempt = 0; attempt < 40 && !hudRuntime.isVisible(); attempt++) await delay(50);
    assert.equal(hudRuntime.isVisible(), true, '点击最小化后 HUD 应自动显示');
    const windowEvents = hudEvents();
    assert.ok(windowEvents.some(({ event }) => event === 'main.minimize' || event === 'main.stage-manager-parked'));
    const shown = windowEvents.find(({ event }) => event === 'hud.after-show');
    assert.equal(shown?.isVisible, true, 'HUD 原生显示调用应成功');
    assert.ok(shown.display && shown.bounds, '日志应记录 HUD 的屏幕与边界');
    const hudWin = hudRuntime.getWindow();
    assert.ok(hudWin && !hudWin.isDestroyed());
    if (hudWin.webContents.isLoading()) {
      await new Promise(r => hudWin.webContents.once('did-finish-load', r));
    }
    hudWin.webContents.send('hud:update', { ok: true, visible: true, dock: 'right', projects: sampleProjects });
    await delay(350);

    const inspect = await hudWin.webContents.executeJavaScript(`(() => {
      const hud = document.getElementById('hud');
      const strip = document.getElementById('strip');
      const picons = [...strip.querySelectorAll('.picon')];
      const idleGroups = strip.querySelectorAll('.picon[data-idle-group="true"]');
      const firstBg = picons[0] ? getComputedStyle(picons[0]).backgroundColor : '';
      const svgs = [...strip.querySelectorAll('.av .pl svg')].length;
      const hudRect = hud.getBoundingClientRect();
      return {
        dockClass: hud.className,
        open: hud.classList.contains('open'),
        piconCount: picons.length,
        idleGroupCount: idleGroups.length,
        idleBadge: idleGroups[0]?.querySelector('.count-badge')?.textContent || '',
        firstBg,
        logoSvgCount: svgs,
        width: Math.round(hudRect.width),
      };
    })()`);
    assert.ok(inspect.dockClass.includes('dock-right'), '默认吸在右边');
    assert.equal(inspect.open, false, '默认收起为细条');
    assert.equal(inspect.piconCount, 2, '1 个在干活项目 + 4 个空闲项目合并为 1 个图标 = 2 个文件夹图标');
    assert.equal(inspect.idleGroupCount, 1, '超过 3 个项目时空闲项目合成 1 个图标');
    assert.equal(inspect.idleBadge, '4', '合并空闲图标显示数量 4');
    assert.notEqual(inspect.firstBg, 'rgb(255, 255, 255)', '文件夹图标不得为白底大方块');
    assert.ok(inspect.logoSvgCount >= 1, '成员头像渲染官方 SVG 图标');
    assert.ok(inspect.width <= 60, `收起细条宽度应 ≤60px，实际 ${inspect.width}`);

    const realCollapsed = (await hudWin.webContents.capturePage()).toPNG();
    const mockCollapsed = await captureHudMockup(BrowserWindow, { dock: 'right', open: false });
    await composeComparisonPng(BrowserWindow, mockCollapsed, realCollapsed, '小样 · 收起细条（右边）', '真 App · 最小化自动出现（收起）', path.join(output, '06-HUD对比-收起细条.png'));
  });

  check('HUD 悬停 0.18s 后展开，显示干活成员、进度条与紧凑空闲项', async () => {
    const hudWin = hudRuntime.getWindow();
    await hoverHud();
    await delay(80);
    const earlyOpen = await hudWin.webContents.executeJavaScript(`document.getElementById('hud').classList.contains('open')`);
    assert.equal(earlyOpen, false, '悬停不足 0.18s 不应立即展开');
    await delay(650);
    const expanded = await hudWin.webContents.executeJavaScript(`(() => {
      const hud = document.getElementById('hud');
      const panel = document.getElementById('panel');
      return {
        open: hud.classList.contains('open'),
        width: Math.round(hud.getBoundingClientRect().width),
        text: panel.innerText,
        progWidth: panel.querySelector('.prog i')?.style.width || '',
        idleRows: panel.querySelectorAll('.proj.idle').length,
      };
    })()`);
    assert.equal(expanded.open, true, '悬停 0.18s 后应展开');
    assert.ok(expanded.width >= 300, `展开宽度应 ≥300px，实际 ${expanded.width}`);
    assert.ok(expanded.text.includes('正在制作 project-intro.pptx'), '显示谁在干什么');
    assert.ok(expanded.text.includes('第 1/2 步'), '显示步骤进度');
    assert.equal(expanded.progWidth, '55%', '显示进度条');
    assert.equal(expanded.idleRows, 4, '空闲项目紧凑单行');
    const events = hudEvents();
    const enter = events.findLast(e => e.event === 'hud.hover-enter');
    const opened = events.findLast(e => e.event === 'hud.hover-expanded');
    assert.ok(opened && enter && Date.parse(opened.time) - Date.parse(enter.time) >= 175, '真正展开也应写入日志');

    await delay(100);
    const realExpanded = (await hudWin.webContents.capturePage()).toPNG();
    const mockExpanded = await captureHudMockup(BrowserWindow, { dock: 'right', open: true });
    await composeComparisonPng(BrowserWindow, mockExpanded, realExpanded, '小样 · 悬停展开', '真 App · 悬停 0.18s 展开', path.join(output, '07-HUD对比-悬停展开.png'));
  });

  check('HUD 展开和收起时均能拖动吸边并记住位置，主窗口恢复后 HUD 自动收起', async () => {
    const hudWin = hudRuntime.getWindow();
    const left = await dragHud('#panel .head', area => ({ x: area.x + 14, y: area.y + Math.round(area.height * 0.29) }));
    cursor = { x: -100000, y: -100000 };
    await delay(500);
    assert.equal(services.c2Services.settingsStore.get().hudDock, 'left', '展开时可拖到左侧');
    const leftBounds = hudWin.getBounds();
    const leftCenter = await hudCenter('#hud');
    assert.ok(Math.abs(left.y - leftBounds.y - leftCenter.y) < 3, '左边细条应停在松手的纵向位置');
    const top = await dragHud('#hud', area => ({ x: area.x + Math.round(area.width * 0.7), y: area.y + 16 }));
    cursor = { x: -100000, y: -100000 };
    await delay(500);

    const topState = await hudWin.webContents.executeJavaScript(`(() => {
      const hud = document.getElementById('hud');
      const r = hud.getBoundingClientRect();
      return { dockClass: hud.className, open: hud.classList.contains('open'), width: Math.round(r.width), height: Math.round(r.height) };
    })()`);
    assert.ok(topState.dockClass.includes('dock-top'), '拖到上边应吸附 dock-top');
    assert.equal(topState.open, false);
    assert.ok(topState.height <= 60, `顶边细条高度应 ≤60px，实际 ${topState.height}`);
    assert.equal(services.c2Services.settingsStore.get().hudDock, 'top', '停靠边应持久化');
    const saved = JSON.parse(fs.readFileSync(services.c2Services.settingsStore.storePath, 'utf8'));
    assert.equal(saved.hudDock, 'top');
    const topBounds = hudWin.getBounds();
    const topCenter = await hudCenter('#hud');
    assert.ok(Math.abs(top.x - topBounds.x - topCenter.x) < 3, '顶边细条应停在松手的横向位置');
    const topArea = screen.getDisplayMatching(topBounds).workArea;
    assert.equal(saved.hudPosition.offset, (top.x - topArea.x) / topArea.width);
    const restored = require('../ui/hud').createHudRuntime({ initialDock: saved.hudDock, initialPosition: saved.hudPosition });
    try {
      restored.setVisible(true);
      assert.deepEqual(restored.getWindow().getBounds(), topBounds);
    } finally {
      restored.destroy();
    }
    const events = hudEvents();
    assert.deepEqual(events.filter(e => e.event === 'hud.drag-start').map(e => e.expanded), [true, false]);
    assert.deepEqual(events.filter(e => e.event === 'hud.drag-snap').map(e => e.dock), ['left', 'top']);
    assert.deepEqual(events.filter(e => e.event === 'hud.dock-changed').map(e => e.source), ['drag', 'drag']);

    const realTop = (await hudWin.webContents.capturePage()).toPNG();
    const mockTop = await captureHudMockup(BrowserWindow, { dock: 'top', open: false });
    await composeComparisonPng(BrowserWindow, mockTop, realTop, '小样 · 拖到上边', '真 App · 拖到上边吸附', path.join(output, '08-HUD对比-拖到上边.png'));

    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    for (let attempt = 0; attempt < 40 && hudRuntime.isVisible(); attempt++) await delay(50);
    assert.equal(hudRuntime.isVisible(), false, '主窗口恢复后 HUD 应自动收起');
  });

  for (const { name, fn } of checks) {
    try {
      await fn();
      console.log('ok ' + name);
      passed++;
    } catch (error) {
      console.error('FAIL ' + name + '\n' + (error.stack || error));
      failed++;
      break;
    }
  }
  clearTimeout(hudTimeout);
  hudRuntime.destroy();
  await sm.flushAll();
  console.log(`${passed} passed, ${failed} failed`);
  app.exit(Number(failed > 0));
}

async function runWorkflowOrRestartPhase(root, phase, output) {
  const { app, BrowserWindow } = require('electron');
  const profile = path.join(root, 'user-data');
  const folder = path.join(root, '项目介绍');
  for (const dir of [profile, folder, output]) fs.mkdirSync(dir, { recursive: true });
  app.setPath('userData', profile);
  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_SECRETS_PATH = path.join(profile, 'test-secrets.json');
  process.env.DEEPSEEK_API_KEY = 'x19-offline-stub';
  process.env.DOUBAO_API_KEY = 'x19-offline-stub';
  global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ cancelled: false, filePath: folder });
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({ available: ['deepseek', 'doubao'].includes(id) });
  global.__TEST_CONFIRM_DIALOG_HOOK__ = ({ title }) => {
    // X26 文案：原生合并确认保留，标题改为用户操作。
    assert.match(title, /^确认合并改动/);
    return true;
  };
  const openedActions = [];
  global.__TEST_OPEN_DELIVERABLE_HOOK__ = (payload) => {
    openedActions.push(payload);
    return { ok: true, ...payload, testIntercepted: true };
  };

  const reply = (model, content, extra = {}) => ({
    ok: true, observedModel: model, message: { content, ...extra },
    usage: { inputTokens: 110, outputTokens: 35 },
  });
  let drafts = 0;
  let writerTurns = 0;
  let requestsClarification = true;
  const ds = require('../providers/deepseek');
  ds.chat = ds.projectChat = async (messages, options) => {
    if (options.leaderMode) {
      drafts++;
      await delay(120);
      options.onReasoning?.('先确认风格和重点，再安排制作两页项目介绍。');
      const prompt = messages.map(m => m.content).join('\n');
      if (requestsClarification && !prompt.includes('同一需求已澄清')) {
        return reply(options.model, JSON.stringify({
          clarification: { questions: [
            { id: 'style', prompt: QUESTION, options: [
              { id: 'simple', label: '简洁清晰', recommended: true }, { id: 'visual', label: '侧重图片' },
            ] },
            { id: 'accent', prompt: '重点介绍什么？', options: [
              { id: 'goals', label: '项目目标', recommended: true }, { id: 'results', label: '已经取得的成果' },
            ] },
          ] },
        }));
      }
      return reply(options.model, JSON.stringify({
        goal: '制作 2 页项目介绍 PPT',
        statusSummary: '目标与结构已明确。',
        acceptance: [{ id: 'A1', text: '输出 2 页 project-intro.pptx' }],
        testCommand: 'node --test verify-ppt.test.js',
        roundPlan: { title: '制作项目介绍', tasks: [{
          id: 'T1', title: '制作两页项目介绍', providerId: 'deepseek', model: 'deepseek-v4-flash',
          strength: 'default', selectionReason: '可用内置工程师', capability: 'projectWrite',
          writeScope: ['project-intro.pptx'], acceptanceIds: ['A1'],
          instruction: '用 create_pptx 生成两页 project-intro.pptx',
        }] },
      }));
    }
    if (!options.tools?.length) {
      await delay(60);
      const text = '收到，我可以先确认介绍的风格和重点。';
      options.onDelta?.(text);
      return reply(options.model, text);
    }
    writerTurns++;
    if (writerTurns === 1) return reply(options.model, '', {
      tool_calls: [{ id: 'create-ppt', type: 'function', function: {
        name: 'create_pptx', arguments: JSON.stringify({ path: 'project-intro.pptx', title: '项目介绍', slides: [
          { title: '项目目标', bullets: ['统一协作流程', '减少交付等待'] },
          { title: '交付节奏', bullets: ['确认需求', '制作和复核'] },
        ] }),
      } }],
    });
    return reply(options.model, '两页项目介绍已生成。');
  };
  const doubao = require('../providers/doubao');
  doubao.chat = doubao.projectChat = async (messages, options) => {
    if (/审查整个功能/.test(messages[0].content)) {
      return reply(options.model, JSON.stringify({ findings: [], checked: ['A1'] }));
    }
    return reply(options.model, JSON.stringify({ verdict: 'approve', findings: [], reason: '页数正确，内容清楚。' }));
  };

  require('../main');
  const services = global.__MY_AGENT_TEST_SERVICES__;
  const manager = services.spacesManager;
  await app.whenReady();
  const win = BrowserWindow.getAllWindows()[0] ||
    await new Promise(resolve => app.once('browser-window-created', (_e, created) => resolve(created)));
  if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.setContentSize(1280, 800);

  const ipcErrors = [];
  win.webContents.on('console-message', details => {
    if (/No handler registered|Uncaught/.test(details.message)) ipcErrors.push(details.message);
  });
  const js = source => win.webContents.executeJavaScript(source);
  const textInLog = text => `document.querySelector('#group-log').innerText.includes(${JSON.stringify(text)})`;
  async function waitFor(source, timeoutMs = 18000) {
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
      if (await js(source)) return;
      await delay(40);
    }
    assert.fail('等待超时 ' + source + '\n' + await js('document.querySelector("#main-pane").innerText.slice(-2200)'));
  }
  async function screenshot(name, center) {
    if (center) await js(`document.querySelector(${JSON.stringify(center)})?.scrollIntoView({ block: 'center' })`);
    else await js('window.__scrollChatToBottom?.(document.querySelector("#group-log"), true)');
    await delay(220);
    fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG());
  }
  const click = label => js(`(() => {
    const button = [...document.querySelectorAll('#group-log button')].find(el =>
      el.textContent === ${JSON.stringify(label)} && !el.disabled);
    if (!button) throw Error('未找到可点的按钮: ' + ${JSON.stringify(label)});
    button.click();
  })()`);
  async function type(text) {
    await waitFor('!groupActiveRun && !groupActionBusy && !window.UiLeaderInline.getSummary().running');
    await js(`(() => {
      const box = document.querySelector('#box');
      box.value = ${JSON.stringify(text)};
      box.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('!document.querySelector("#send").disabled');
    await js('document.querySelector("#send").click()');
  }

  const clarify = '#group-log [data-clarification]';
  const work = '#group-log [data-work-approval]';
  const merge = '#group-log .v32-compact-merge';
  const checks = [];
  const check = (name, fn) => checks.push({ name, fn });

  if (phase === 'workflow') {
    check('#66②、#67、#70：项目经理兼任时只发一次接活消息，主群进度与评审依次出现，复制仅悬停显示', async () => {
      await waitFor(READINESS);
      await js('document.querySelector("[aria-label=新建项目]").click()');
      await waitFor('document.querySelector("#v32-new-project-leader")?.open');
      await js('document.querySelector("#v32-new-project-leader button[value=continue]").click()');
      await waitFor('currentSpaceId !== "casual" && selection === "group" && window.UiLeaderInline.getSummary().state?.spaceId === currentSpaceId');

      await type(DEMAND);
      await waitFor(textInLog('收到，我可以先确认'));
      await type('开始吧');
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(clarify)})) && !window.UiLeaderInline.getSummary().running`);
      await click('按推荐继续');
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(work)})) && !window.UiLeaderInline.getSummary().running`);
      await js(`document.querySelector(${JSON.stringify(work + ' button.pri')}).click()`);
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(merge)}))`);

      const logText = await js('document.querySelector("#group-log").innerText');
      assert.equal(logText.includes('@DeepSeek，请负责'), false, '项目经理自己接活不得 @ 自己');
      const idxAccept = logText.indexOf('收到，我来做「制作两页项目介绍」');
      const idxProgress = logText.indexOf('开始 制作两页项目介绍');
      const idxDone = logText.indexOf('已完成「制作两页项目介绍」');
      const idxAskReview = logText.indexOf('@豆包，请检查交付结果');
      const idxVerdict = logText.indexOf('我检查了「制作项目介绍」，可以交付');
      assert.equal(logText.split('我来做「制作两页项目介绍」').length - 1, 1, '同一成员兼任时只说一次「我来做」');
      assert.ok(idxAccept >= 0, '应保留工程师接活消息');
      assert.ok(idxAccept < idxProgress, `接活(${idxAccept}) 应在 状态(${idxProgress}) 之前`);
      assert.ok(idxProgress < idxDone, `状态(${idxProgress}) 应在 完工(${idxDone}) 之前`);
      assert.ok(idxDone < idxAskReview, `完工(${idxDone}) 应在 @评审(${idxAskReview}) 之前`);
      assert.ok(idxAskReview < idxVerdict, `@评审(${idxAskReview}) 应在 评审结论(${idxVerdict}) 之前`);

      // 验证复制按钮默认隐藏，不常驻显示
      const copyStyle = await js(`(() => {
        const acts = [...document.querySelectorAll('#group-log .v32-reply-actions')];
        if (!acts.length) return { count: 0 };
        const st = getComputedStyle(acts[0]);
        return { count: acts.length, opacity: st.opacity, visibility: st.visibility, pointerEvents: st.pointerEvents };
      })()`);
      assert.ok(copyStyle.count >= 1);
      assert.equal(copyStyle.opacity, '0', '非悬停时复制栏 opacity 应为 0');
      assert.equal(copyStyle.visibility, 'hidden', '非悬停时复制栏 visibility 应为 hidden');
      assert.equal(copyStyle.pointerEvents, 'none', '非悬停时复制栏 pointerEvents 应为 none');

      await screenshot('01-主群完整顺序与合并卡.png', merge);
    });

    check('#68、#70：真实 PPTX 合并时动画显示成果与老板原话，操作位于卡内，失败不播且同版本只播一次', async () => {
      await click('批准合并');
      await waitFor('window.UiLeaderInline.getSummary().state?.project?.lastRun?.status === "completed"');
      assert.ok(fs.existsSync(path.join(folder, 'project-intro.pptx')), '真实 PPTX 已落盘');

      // 等待 outro 内嵌浮层自动打开并加载
      await waitFor('document.getElementById("v32-outro-overlay")?.classList.contains("open")');
      await waitFor(`(() => {
        const f = document.getElementById('v32-outro-frame');
        return Boolean(f && f.contentDocument && f.contentDocument.getElementById('build') && f.contentDocument.getElementById('bopen'));
      })()`);
      await delay(1400);
      fs.writeFileSync(path.join(output, '02-交付动画构建过程.png'), (await win.webContents.capturePage()).toPNG());

      // 跳到结尾卡片态，核对「打开文件」「在访达中显示」并触发真动作
      await js(`(() => {
        const doc = document.getElementById('v32-outro-frame').contentDocument;
        const skip = doc.getElementById('skip');
        if (skip && getComputedStyle(skip).display !== 'none') skip.click();
      })()`);
      await delay(450);
      await waitFor(`['file', 'thumbnail'].includes(document.getElementById('v32-outro-frame').contentDocument.getElementById('thumb').dataset.preview)`);
      const outroButtons = await js(`(() => {
        const doc = document.getElementById('v32-outro-frame').contentDocument;
        const card = doc.getElementById('card');
        const icon = doc.getElementById('file-icon');
        const preview = doc.getElementById('file-preview');
        const disable = doc.getElementById('disable-btn');
        return {
          open: doc.getElementById('bopen')?.textContent,
          reveal: doc.getElementById('bdiff')?.textContent,
          backButtons: [...doc.querySelectorAll('button')].filter(button => button.textContent === '回到主窗口').length,
          sub: doc.getElementById('csub')?.textContent,
          prompt: doc.getElementById('ask').textContent,
          checkPassed: doc.getElementById('chipok').textContent,
          cardText: card.innerText,
          thumbText: doc.getElementById('thumb').innerText.trim(),
          iconShown: !icon.hidden,
          previewForPptx: !preview.hidden && preview.naturalWidth > 0 && preview.alt === 'project-intro.pptx 缩略图',
          disableInCard: card.contains(disable),
          barHidden: doc.getElementById('outro-bar').hidden,
          disableAboveInput: disable.getBoundingClientRect().bottom <= doc.querySelector('.inp').getBoundingClientRect().top,
        };
      })()`);
      assert.equal(outroButtons.open, '打开文件');
      assert.equal(outroButtons.reveal, '在访达中显示');
      assert.equal(outroButtons.backButtons, 1, '只保留一处回到主窗口');
      assert.ok(outroButtons.sub.includes('project-intro.pptx'));
      assert.equal(outroButtons.prompt, DEMAND, '老板气泡只显示本人输入的需求');
      assert.equal(outroButtons.checkPassed, '文件检查通过 · 评审通过');
      assert.doesNotMatch(outroButtons.cardText, /测试\s*\d/);
      assert.ok(outroButtons.previewForPptx || (outroButtons.iconShown && outroButtons.thumbText === 'PPTX'), '缩略图必须来自交付文件，失败时显示 PPTX 图标');
      assert.ok(outroButtons.disableInCard && outroButtons.barHidden && outroButtons.disableAboveInput, '禁播开关在卡内且不压住输入框');
      console.log(`X20 PPTX 预览：${outroButtons.previewForPptx ? '实际文件缩略图' : '文件类型图标'}`);
      fs.writeFileSync(path.join(output, '03-交付动画结束停在打开文件.png'), (await win.webContents.capturePage()).toPNG());

      // 点击「打开文件」与「在访达中显示」
      await js(`document.getElementById('v32-outro-frame').contentDocument.getElementById('bopen').click()`);
      await delay(180);
      await js(`document.getElementById('v32-outro-frame').contentDocument.getElementById('bdiff').click()`);
      await delay(180);
      assert.equal(openedActions.length, 2, '打开文件与在访达中显示均触发主进程安全处理');
      assert.equal(openedActions[0].action, 'open');
      assert.equal(openedActions[0].file, 'project-intro.pptx');
      assert.ok(fs.existsSync(openedActions[0].absPath));
      assert.equal(openedActions[1].action, 'reveal');

      // 回到主窗口
      await js(`document.getElementById('v32-outro-frame').contentDocument.getElementById('brevert').click()`);
      await waitFor('!document.getElementById("v32-outro-overlay")?.classList.contains("open")');
      await waitFor(textInLog('已完成，交付文件在项目文件夹'));
      assert.ok(await js(textInLog('打开文件')));
      assert.ok(await js(textInLog('在访达中显示')));
      await screenshot('04-主群完成与打开文件.png');

      // 失败不播 & 同版本不重复播
      const failCheck = services.c2Services.maybeTriggerOutroForRun({
        type: 'project-run-end',
        spaceId: manager.getSelection().spaceId,
        projectRun: { runId: 'run-fail-1', status: 'failed', cancelled: false, deliverables: [], rounds: [] },
      });
      assert.equal(failCheck.triggered, false, '失败不得播 outro');
      const replayCheck = services.c2Services.maybeTriggerOutroForRun({
        type: 'project-run-end',
        spaceId: manager.getSelection().spaceId,
        projectRun: {
          runId: 'run-second-2',
          status: 'completed',
          cancelled: false,
          deliverables: ['project-intro.pptx'],
          featureEvidence: { merges: [{ files: ['project-intro.pptx'] }] },
          rounds: [{ round: 1, testResult: { passed: true }, reviewResult: { verdict: 'pass', ok: true }, gateResult: { published: true } }],
        },
      });
      assert.equal(replayCheck.triggered, false, '同版本已播过不再重复播');
      assert.equal(replayCheck.reason, 'ALREADY_PLAYED_THIS_VERSION');

      // 再起草一份未开工的计划，供重启后校验真失效仍显示「已过期」
      requestsClarification = false;
      await type('再做一份未开工的草稿用于检验过期标签。');
      await waitFor(textInLog('再做一份未开工的草稿'));
      await type('开始吧');
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(work)})) && !window.UiLeaderInline.getSummary().running`);
    });
  } else {
    check('#66①：重启后已答澄清写「已选：…」、已开工写「已开工」、已合并写「已批准合并」，仅真失效写「已过期」', async () => {
      await waitFor(READINESS);
      await waitFor(textInLog(DEMAND));
      const logText = await js('document.querySelector("#group-log").innerText');
      assert.ok(logText.includes('已选：简洁清晰、项目目标'), '已答澄清应显示「已选：简洁清晰、项目目标」');
      assert.ok(logText.includes('已开工'), '已开工计划应显示「已开工」');
      assert.ok(logText.includes('已批准合并'), '已批准合并卡应显示「已批准合并」');
      assert.ok(logText.includes('已过期'), '未开工的失效草稿仍应显示「已过期」');

      const cardStats = await js(`(() => {
        const clarifyEl = document.querySelector('#group-log [data-clarification]');
        const expiredCards = [...document.querySelectorAll('#group-log .v32-expired-card')];
        const resolvedCards = [...document.querySelectorAll('#group-log .v32-resolved-card')];
        return {
          clarifyHasExpired: clarifyEl ? clarifyEl.innerText.includes('已过期') : null,
          clarifyHasSelected: clarifyEl ? clarifyEl.innerText.includes('已选：简洁清晰、项目目标') : null,
          expiredCount: expiredCards.length,
          resolvedCount: resolvedCards.length,
        };
      })()`);
      assert.equal(cardStats.clarifyHasExpired, false, '已答澄清不应显示已过期');
      assert.equal(cardStats.clarifyHasSelected, true, '已答澄清应显示已选内容');
      assert.equal(cardStats.expiredCount, 1, '仅有 1 张未开工计划卡为真过期');
      assert.ok(cardStats.resolvedCount >= 3, '已答澄清 + 已开工计划 + 已批准合并至少 3 张已处理状态');
      await screenshot('05-重启后状态准确.png', clarify);
    });
  }

  let passed = 0;
  let failed = 0;
  for (const { name, fn } of checks) {
    try {
      await fn();
      console.log('ok ' + name);
      passed++;
    } catch (error) {
      console.error('FAIL ' + name + '\n' + (error.stack || error));
      failed++;
      break;
    }
  }
  if (ipcErrors.length) {
    console.error('IPC errors:', ipcErrors);
    failed++;
  }
  await manager.flushAll();
  console.log(`${passed} passed, ${failed} failed`);
  app.exit(Number(failed > 0));
}

if (require.main === module || process.versions.electron) {
  if (process.versions.electron) {
    const root = process.env.X19_TEMP_ROOT;
    assert.ok(root && root.startsWith(fs.realpathSync(os.tmpdir()) + path.sep));
    const phase = process.env.X19_PHASE;
    const output = process.env.X19_SHOT_DIR || path.resolve(__dirname, '../docs/x19-assets');
    fs.mkdirSync(output, { recursive: true });
    const runner = phase === 'hud'
      ? () => runHudPhase(root, output)
      : () => runWorkflowOrRestartPhase(root, phase, output);
    runner().catch(error => {
      console.error(error.stack || error);
      console.log('0 passed, 1 failed');
      require('electron').app.exit(1);
    });
  } else {
    runAllPhases();
  }
}
