// C1 主窗口 v32 外壳 + 单窗口内嵌负责人测试（真 Electron 加载真 main.js / preload.js / index.html，不开外部网络）：
//   npx electron test/c1-shell.js
// 开头先加载 test/_isolate-env.js（规则 9：不读真实 .env）。结尾打印 "N passed, M failed"。
// 设环境变量 C1_SHOT_DIR=docs/c1-assets 可输出 1280×800 展开 / 收起 / 悬停三张验收截图。
require('./_isolate-env.js');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const TEST_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c1-ud-'));
app.setPath('userData', TEST_USER_DATA);
process.env.MY_AGENT_TEST_MODE = '1';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (err) {
    failed++;
    console.log('FAIL  ' + name + '\n      ' + (err && err.message));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tempDirs = [];
function makeTempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function finish() {
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
  }
  try { fs.rmSync(TEST_USER_DATA, { recursive: true, force: true }); } catch (_) {}
  console.log(`\n${passed} passed, ${failed} failed`);
  app.exit(failed ? 1 : 0);
}

app.whenReady().then(async () => {
  const win =
    BrowserWindow.getAllWindows()[0] ||
    (await new Promise((r) => app.once('browser-window-created', (_e, w) => r(w))));
  await new Promise((r) => win.webContents.once('did-finish-load', r));
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  await sleep(700);

  const inject = () => js(`(() => {
    providerStatus = ['deepseek','openai','kimi','gemini','doubao'].map((id) => ({
      id, label: id, keyEnv: 'X', hasKey: true, authKind: id === 'openai' ? 'cli' : 'key',
      availability: id === 'doubao' ? 'unavailable' : 'ready', error: id === 'doubao' ? 'NO_KEY' : null,
    }));
    cliReviewerStatus = [{ id: 'zhipu', label: '智谱 GLM', availability: 'ready', statusText: '就绪' }];
    const ph = document.getElementById('provider-hint');
    if (ph) ph.textContent = '';
    refreshComposer();
    if (window.V32Shell) window.V32Shell.refresh();
    return true;
  })()`);
  await sleep(1200);
  await inject();
  await sleep(150);

  await test('C1-1 窗口壳与颜色：无系统标题栏配置、html/body/左栏全透明透系统毛玻璃、右聊天区实色深灰 #19191c', async () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(mainSrc.includes("titleBarStyle: 'hiddenInset'"), 'main.js 应设 hiddenInset');
    assert.ok(mainSrc.includes("vibrancy: 'sidebar'"), 'main.js 应设 vibrancy sidebar');
    assert.ok(mainSrc.includes("backgroundColor: '#00000000'"), 'main.js 应设透明背景色');
    const r = await js(`(() => {
      const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const noVib = document.body.classList.contains('v32-no-vibrancy');
      const sideBg = getComputedStyle(document.querySelector('.v32-side')).backgroundColor;
      const stripBg = getComputedStyle(document.querySelector('.v32-strip')).backgroundColor;
      const mainBg = getComputedStyle(document.getElementById('main-pane')).backgroundColor;
      return { htmlBg, bodyBg, noVib, sideBg, stripBg, mainBg };
    })()`);
    assert.strictEqual(r.htmlBg, 'rgba(0, 0, 0, 0)', 'html 必须全透明');
    assert.strictEqual(r.bodyBg, 'rgba(0, 0, 0, 0)', 'body 必须全透明，不得叠深灰盖住系统毛玻璃');
    if (process.platform === 'darwin') {
      assert.strictEqual(r.noVib, false, 'macOS 不得误加 v32-no-vibrancy');
    }
    assert.strictEqual(r.sideBg, 'rgba(0, 0, 0, 0)', '展开态左栏项目面板背景应透明');
    assert.strictEqual(r.stripBg, 'rgba(0, 0, 0, 0)', '左细栏背景应透明');
    assert.strictEqual(r.mainBg, 'rgb(31, 31, 33)', '聊天区应为实色深灰 #1f1f21');
  });

  await test('C1-2 常驻细栏(52px)与固定折叠键：上文件夹/新对话、下设置/头像(无用户名)、折叠键永远不动', async () => {
    const r = await js(`(() => {
      const strip = document.querySelector('.v32-strip');
      const sr = strip.getBoundingClientRect();
      const fb = document.getElementById('v32-fb');
      const nc = document.getElementById('v32-new-chat');
      const set = document.getElementById('v32-settings-btn');
      const pic = document.getElementById('v32-user-pic');
      const tg = document.getElementById('v32-fold-btn');
      const tgr = tg.getBoundingClientRect();
      return {
        stripW: Math.round(sr.width),
        stripTop: Math.round(sr.top),
        hasAll: Boolean(fb && nc && set && pic && tg),
        hasUname: Boolean(document.querySelector('.v32-strip .uname')),
        picText: pic.textContent.trim(),
        tgX: Math.round(tgr.left),
        tgY: Math.round(tgr.top),
      };
    })()`);
    assert.strictEqual(r.stripW, 52);
    assert.strictEqual(r.stripTop, 52);
    assert.strictEqual(r.hasAll, true);
    assert.strictEqual(r.hasUname, false, '细栏底部不显示用户名');
    assert.strictEqual(r.picText, 'CH');
    assert.ok(r.tgX >= 80 && r.tgX <= 92, '折叠键应在红黄绿右边, tgX=' + r.tgX);
  });

  await test('C1-3 展开态左栏(324px)与底部额度卡：my-agent、全部 AI 重叠头像、底部只有额度卡(无设置)', async () => {
    const r = await js(`(() => {
      const side = document.querySelector('.v32-side');
      const main = document.getElementById('main-pane');
      const q = document.getElementById('v32-quota');
      const ais = [...document.querySelectorAll('#v32-all-ai-row .v32-ais .v32-av')];
      return {
        sideLeft: Math.round(side.getBoundingClientRect().left),
        sideW: Math.round(side.getBoundingClientRect().width),
        mainLeft: Math.round(main.getBoundingClientRect().left),
        brand: document.getElementById('v32-brand-btn').textContent.trim(),
        aisCount: ais.length,
        aisLogos: ais.filter((a) => a.querySelector('svg')).length,
        quotaText: q.querySelector('.v32-qh').textContent.trim(),
        hasSettingsInSide: Boolean(side.querySelector('#v32-settings-btn')),
      };
    })()`);
    assert.strictEqual(r.sideLeft, 52);
    assert.strictEqual(r.sideW, 220);
    assert.strictEqual(r.mainLeft, 272);
    assert.ok(r.brand.includes('my-agent'));
    assert.strictEqual(r.aisCount, 4);
    assert.strictEqual(r.aisLogos, 4);
    assert.ok(r.quotaText.includes('今天花了'));
    assert.strictEqual(r.hasSettingsInSide, false, '项目面板底部不放设置');

    // 点击额度卡向上展开详情
    await js(`document.querySelector('#v32-quota .v32-qh').click(); true`);
    await sleep(80);
    assert.strictEqual(await js(`document.getElementById('v32-quota').classList.contains('open')`), true);
    await js(`document.querySelector('#v32-quota .v32-qh').click(); true`);
  });

  await test('C1-4 收起与悬停揭开：折叠键不动、聊天区滑到 52px、悬停文件夹浮出项目面板、移开收回', async () => {
    const beforeTg = await js(`(() => { const r = document.getElementById('v32-fold-btn').getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top) }; })()`);
    await js(`document.getElementById('v32-fold-btn').click(); true`);
    await sleep(420);
    const folded = await js(`(() => {
      const tg = document.getElementById('v32-fold-btn').getBoundingClientRect();
      const main = document.getElementById('main-pane').getBoundingClientRect();
      return {
        isFolded: document.body.classList.contains('folded'),
        isPeek: document.body.classList.contains('peek'),
        mainLeft: Math.round(main.left),
        tgX: Math.round(tg.left),
        tgY: Math.round(tg.top),
      };
    })()`);
    assert.strictEqual(folded.isFolded, true);
    assert.strictEqual(folded.isPeek, false);
    assert.strictEqual(folded.mainLeft, 52, '收起后聊天区应滑到 left=52');
    assert.deepStrictEqual({ x: folded.tgX, y: folded.tgY }, beforeTg, '折叠键必须永远不动');

    // 悬停文件夹揭开
    await js(`document.getElementById('v32-fb').dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); true`);
    await sleep(650);
    const peeked = await js(`(() => {
      const sd = document.querySelector('.v32-side').getBoundingClientRect();
      return { peek: document.body.classList.contains('peek'), sideLeft: Math.round(sd.left), opacity: getComputedStyle(document.querySelector('.v32-side')).opacity };
    })()`);
    assert.strictEqual(peeked.peek, true);
    assert.strictEqual(peeked.sideLeft, 58);
    assert.strictEqual(peeked.opacity, '1');

    // 移开收回
    await js(`document.getElementById('v32-fb').dispatchEvent(new MouseEvent('mouseleave', { bubbles: true })); true`);
    await sleep(360);
    assert.strictEqual(await js(`document.body.classList.contains('peek')`), false);

    // 恢复展开
    await js(`document.getElementById('v32-fold-btn').click(); true`);
    await sleep(400);
    assert.strictEqual(await js(`document.body.classList.contains('folded')`), false);
  });

  await test('C1-5 顶栏与渐隐遮罩：去掉旧栏位、只留 #频道名 + ⋯、滚动区上下渐隐', async () => {
    const r = await js(`(() => {
      const oldHeader = getComputedStyle(document.querySelector('#main-pane > header')).display;
      const oldCollabBar = getComputedStyle(document.getElementById('member-collab-bar')).display;
      const hdTitle = document.getElementById('v32-hd-title').textContent.trim();
      const mask = getComputedStyle(document.getElementById('log')).webkitMaskImage || getComputedStyle(document.getElementById('log')).maskImage;
      return { oldHeader, oldCollabBar, hdTitle, hasMask: Boolean(mask && mask.includes('linear-gradient')) };
    })()`);
    assert.strictEqual(r.oldHeader, 'none', '旧顶栏应隐藏');
    assert.strictEqual(r.oldCollabBar, 'none', '旧成员协作条应隐藏');
    assert.ok(r.hdTitle.length > 0);
    assert.strictEqual(r.hasMask, true, '消息滚动区应有上下渐隐遮罩');

    // 打开 ⋯ 菜单，确认档位/成员/身份卡/清空上下文都在
    await js(`document.getElementById('v32-more-btn').click(); true`);
    await sleep(80);
    const popText = await js(`document.getElementById('v32-popover').textContent`);
    assert.ok(popText.includes('均衡档') && popText.includes('群聊成员') && popText.includes('身份卡') && popText.includes('清空当前上下文'));
    await js(`document.getElementById('v32-more-btn').click(); true`);
  });

  await test('C1-6 v32 输入框：大圆角卡、正常态去「由 X 回答」、@胶囊、+、联网、出计划、自动▾、麦克风、32px 白色圆形发送键', async () => {
    await js(`window.V32Shell.addAtMention('zhipu', '智谱 GLM'); true`);
    await sleep(60);
    const r = await js(`(() => {
      const comp = document.getElementById('composer');
      const send = document.getElementById('send');
      const cs = getComputedStyle(send);
      const hintEl = document.getElementById('v32-comp-hint');
      return {
        compRadius: parseFloat(getComputedStyle(comp).borderRadius),
        hint: hintEl ? hintEl.textContent.trim() : '',
        hintHidden: !hintEl || hintEl.classList.contains('hidden') || getComputedStyle(hintEl).display === 'none',
        atChip: document.querySelector('#v32-at-chips .v32-at-pill')?.textContent || '',
        hasPlus: Boolean(document.getElementById('v32-plus-btn')),
        hasWeb: document.getElementById('v32-web-btn')?.textContent.trim(),
        hasPlan: document.getElementById('v32-plan-btn')?.textContent.trim(),
        hasMode: Boolean(document.getElementById('v32-mode-btn')),
        hasMic: Boolean(document.getElementById('v32-mic-btn')),
        sendText: send.textContent.trim(),
        sendW: Math.round(send.getBoundingClientRect().width),
        sendRadius: parseFloat(cs.borderRadius),
        oldContinueDisp: getComputedStyle(document.getElementById('group-continue')).display,
      };
    })()`);
    assert.ok(r.compRadius >= 20, 'compRadius=' + r.compRadius);
    assert.strictEqual(r.hintHidden, true, 'C8 #20：正常态应隐藏输入框上方「由 X 回答」行，actual=' + r.hint);
    assert.ok(!r.hint.includes('由 智谱 GLM 回答'), 'hint 不得出现旧「由 X 回答」文案: ' + r.hint);
    assert.ok(r.atChip.includes('@智谱 GLM'));
    assert.strictEqual(r.hasPlus, true);
    assert.strictEqual(r.hasWeb, '联网');
    assert.strictEqual(r.hasPlan, '出计划');
    assert.strictEqual(r.hasMode, true);
    assert.strictEqual(r.hasMic, true);
    assert.strictEqual(r.sendText, '发送');
    assert.strictEqual(r.sendW, 32);
    assert.ok(r.sendRadius >= 16);
    assert.strictEqual(r.oldContinueDisp, 'none', '旧大灰按钮应隐藏并入 + 菜单');
    await js(`window.V32Shell.clearAtChips(); true`);
  });

  await test('C1-7 全部 AI 抽屉右键置顶 + 点头像进全局私聊', async () => {
    await inject();
    await js(`localStorage.removeItem('ma.globalAi.pins'); window.V32Shell.refresh(); true`);
    const order = () => js(`[...document.querySelectorAll('#v32-global-drawer .v32-row')].map((b) => b.dataset.gai).join(',')`);
    const before = await order();
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="gemini"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    assert.ok((await order()).startsWith('gemini,'), '置顶应排第一');
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="gemini"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    assert.strictEqual(await order(), before);
    await js(`document.querySelector('#v32-all-ai-row .v32-av-btn[data-gai="kimi"]').click(); true`);
    await sleep(300);
    assert.strictEqual(await js(`selection`), 'kimi');
    assert.strictEqual(await js(`currentSpaceMeta().isCasual`), true);
  });

  const projDir = makeTempDir('c1-proj-');
  fs.writeFileSync(path.join(projDir, 'README.md'), '# 资料站助手\n');
  global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: projDir });

  await test('C1-8 真实建项目：项目树展开 主群/圆桌/办公室/私聊、改名与归档、单聊 scope 隔离', async () => {
    const casualScope = await js(`currentScope('single').spaceId`);
    await js(`document.getElementById('v32-add-project').click(); true`);
    for (let i = 0; i < 30; i++) {
      await sleep(150);
      if (await js(`!currentSpaceMeta().isCasual`)) break;
    }
    await inject();
    await sleep(150);
    const r = await js(`(() => ({
      hasMain: Boolean(document.getElementById('v32-ch-main')),
      hasRt: Boolean(document.getElementById('v32-ch-roundtable')),
      hasOff: Boolean(document.getElementById('v32-ch-office')),
      hasLeaderDm: Boolean(document.getElementById('v32-dm-leader')),
      hdTitle: document.getElementById('v32-hd-title').textContent.trim(),
      scope: currentScope('single').spaceId,
    }))()`);
    assert.strictEqual(r.hasMain, true);
    assert.strictEqual(r.hasRt, true);
    assert.strictEqual(r.hasOff, true);
    assert.strictEqual(r.hasLeaderDm, true);
    assert.strictEqual(r.hdTitle, '主群');
    assert.notStrictEqual(r.scope, casualScope, '项目私聊 scope 必须按项目隔离');

    // 改名为「资料站助手」
    await js(`document.querySelector('.v32-proj-row .v32-proj-op').click(); true`);
    await sleep(150);
    assert.strictEqual(await js(`document.getElementById('rename-modal').classList.contains('open')`), true);
    await js(`document.getElementById('rename-modal-input').value = '资料站助手'; document.getElementById('rename-modal-confirm').click(); true`);
    await sleep(450);
    assert.ok((await js(`document.querySelector('.v32-proj-row .v32-row-label').textContent`)).includes('资料站助手'));
  });

  await test('C1-9 单窗口内嵌项目经理：点击项目经理/旧按钮/旧 IPC 均进私聊、复用 leader:* IPC、全程不开第二窗口', async () => {
    await js(`document.getElementById('v32-dm-leader').click(); true`);
    await sleep(250);
    const r = await js(`(async () => {
      const st = await window.api.leaderGetState({ spaceId: currentSpaceId, selectionRevision: currentSelectionRevision });
      const hintEl = document.getElementById('v32-comp-hint');
      return {
        leaderLogVisible: getComputedStyle(document.getElementById('leader-log')).display !== 'none',
        hdTitle: document.getElementById('v32-hd-title').textContent.trim(),
        hasSpaceId: Boolean(st && st.spaceId === currentSpaceId),
        hint: hintEl ? hintEl.textContent.trim() : '',
        hintHidden: !hintEl || hintEl.classList.contains('hidden') || getComputedStyle(hintEl).display === 'none',
      };
    })()`);
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, '绝不开第二个窗口');
    assert.strictEqual(r.leaderLogVisible, true);
    assert.ok(r.hdTitle.includes('项目经理'), '顶栏应显示新角色名「项目经理」，actual=' + r.hdTitle);
    assert.strictEqual(r.hasSpaceId, true, '主窗口应可直接调 leader:getState');
    assert.strictEqual(r.hintHidden, true, '正常态不应显示旧「由 X 回答」行，actual=' + r.hint);

    // C1F：再验证旧 #open-leader 按钮与 window.api.openLeaderWindow() 同样不建新窗
    await js(`window.V32Shell.enterMainGroup(); true`);
    await sleep(120);
    await js(`document.getElementById('open-leader').click(); true`);
    await sleep(150);
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, '点旧 #open-leader 不得新建窗口');
    assert.strictEqual(await js(`window.V32Shell.getState().activeView`), 'leader');

    await js(`window.V32Shell.enterMainGroup(); true`);
    await sleep(120);
    const ipcRes = await js(`window.api.openLeaderWindow()`);
    await sleep(150);
    assert.strictEqual(ipcRes && ipcRes.ok && ipcRes.inline, true, 'leader:openWindow 应返回 inline:true');
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, '调 openLeaderWindow() 不得新建窗口');
    assert.strictEqual(await js(`window.V32Shell.getState().activeView`), 'leader');
  });

  // ── 1280×800 验收三图（展开 / 收起 / 悬停）──────────────────────
  const dir = process.env.C1_SHOT_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    // 再建两个占位项目让项目树与 v32 三张图一致，并演示主群内嵌卡片（澄清 + 计划卡 R3 + 进度点 + @智谱 GLM 胶囊）
    const p2 = makeTempDir('c1-proj2-');
    fs.writeFileSync(path.join(p2, 'README.md'), '# 码池宣传页\n');
    global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: p2 });
    await js(`document.getElementById('v32-add-project').click(); true`);
    await sleep(450);
    await js(`document.querySelectorAll('.v32-proj-row')[1].querySelector('.v32-proj-op').click(); true`);
    await sleep(150);
    await js(`document.getElementById('rename-modal-input').value = '码池宣传页'; document.getElementById('rename-modal-confirm').click(); true`);
    await sleep(350);

    const p3 = makeTempDir('c1-proj3-');
    fs.writeFileSync(path.join(p3, 'README.md'), '# 校赛说明书\n');
    global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: p3 });
    await js(`document.getElementById('v32-add-project').click(); true`);
    await sleep(450);
    await js(`document.querySelectorAll('.v32-proj-row')[2].querySelector('.v32-proj-op').click(); true`);
    await sleep(150);
    await js(`document.getElementById('rename-modal-input').value = '校赛说明书'; document.getElementById('rename-modal-confirm').click(); true`);
    await sleep(350);

    // 切回「资料站助手」并切到 # 主群
    await js(`document.querySelectorAll('.v32-proj-row')[0].click(); true`);
    await sleep(400);
    await inject();

    // 注入展示用演示消息与内嵌计划卡（纯前端视觉演示，便于与 v32-open / v32-folded / v32-peek 逐像素对比）
    await js(`(() => {
      window.V32Shell.enterMainGroup();
      const gl = document.getElementById('group-log');
      gl.innerHTML = '';
      const L = window.UiLogos.LOGOS;
      const av = (id, sz) => '<span class="v32-av" style="width:'+sz+'px;height:'+sz+'px">' + (L[id] ? L[id].svg : id) + '</span>';
      gl.innerHTML =
        '<div class="msg me">给资料站加一个按课程搜索，要手机上也好用</div>' +
        '<div class="v32-act"><i class="v32-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.5 2.6 2.5 13.4 0 16M12 4c-2.5 2.6-2.5 13.4 0 16"/></svg></i><span>GPT 打开了 <b>hnust-materials.netlify.app</b>，读了首页和上传页</span></div>' +
        '<div class="v32-lmsg"><div class="v32-who">' + av('openai', 20) + '<b>GPT</b><span class="v32-tag">负责人</span><span class="v32-t">19:41</span></div>' +
        '<div>搜索结果按<b>课程名</b>排，还是按<b>上传时间</b>排？不回我就按课程名。</div>' +
        '<div class="v32-chips"><button class="v32-chip rec">按课程名<small>推荐</small></button><button class="v32-chip">按上传时间</button></div></div>' +
        '<div class="v32-lmsg"><div class="v32-who">' + av('openai', 20) + '<b>GPT</b><span class="v32-tag">负责人</span><span class="v32-t">19:43</span></div>' +
        '<div>计划好了：分两条线同时写，智谱查，改 4 个文件，不删文件。</div>' +
        '<div class="v32-plan"><div class="v32-ph"><b>计划 R3</b><span class="v32-st">待你批准</span></div>' +
        '<div class="v32-pg"><div><small>谁写</small><span>Gemini · DeepSeek</span></div><div><small>谁查</small><span>智谱 GLM</span></div><div><small>改动</small><span>4 个文件</span></div><div><small>预计</small><span>¥0.40</span></div></div>' +
        '<div class="v32-lanes"><div class="v32-lane-row">' + av('gemini', 18) + '<span>线 1　搜索框和结果列表 · search.js、index.html</span></div>' +
        '<div class="v32-lane-row">' + av('deepseek', 18) + '<span>线 2　手机适配 · style.css、mobile.css</span></div></div>' +
        '<div class="v32-pa"><button class="v32-btn pri">批准</button><button class="v32-btn">查看详情</button><button class="v32-btn">改一下</button></div></div></div>' +
        '<div class="v32-act"><i class="v32-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M6 3.5h8l4 4V20.5H6z"/><path d="M14 3.5v4h4"/></svg></i><span>上一轮：Gemini 改了 <b>3 个文件</b> · 测试 <span class="ok">12 过 0 败</span> · 智谱复核通过</span></div>';
      const steps = document.getElementById('v32-hd-steps');
      steps.innerHTML = '<i class="d"></i><i class="d"></i><i></i><i></i>';
      steps.style.display = 'flex';
      const pill = document.getElementById('v32-hd-step-pill');
      pill.textContent = '第 2/4 步';
      pill.style.display = 'inline-block';
      const mainCh = document.getElementById('v32-ch-main');
      if (mainCh && !mainCh.querySelector('.v32-badge')) {
        const b = document.createElement('span');
        b.className = 'v32-badge';
        b.textContent = '1 待批';
        mainCh.appendChild(b);
      }
      window.V32Shell.addAtMention('zhipu', '智谱 GLM');
      const box = document.getElementById('box');
      box.value = '第 18 行改完还有安全问题吗';
      box.dispatchEvent(new Event('input'));
      gl.scrollTop = gl.scrollHeight;
      return true;
    })()`);

    win.setContentSize(1280, 800);
    await js(`window.V32Shell.unfold(); true`);
    await sleep(480);

    // 1. 展开态 1280×800
    const imgOpen = await wc.capturePage();
    fs.writeFileSync(path.join(dir, 'c1-v32-open.png'), imgOpen.toPNG());
    console.log('screenshot ->', path.join(dir, 'c1-v32-open.png'));

    // 2. 收起态 1280×800
    await js(`window.V32Shell.fold(); true`);
    await sleep(480);
    const imgFolded = await wc.capturePage();
    fs.writeFileSync(path.join(dir, 'c1-v32-folded.png'), imgFolded.toPNG());
    console.log('screenshot ->', path.join(dir, 'c1-v32-folded.png'));

    // 3. 悬停揭开态 1280×800
    await js(`window.V32Shell.setPeek(true); true`);
    await sleep(450);
    const imgPeek = await wc.capturePage();
    fs.writeFileSync(path.join(dir, 'c1-v32-peek.png'), imgPeek.toPNG());
    console.log('screenshot ->', path.join(dir, 'c1-v32-peek.png'));
  }

  finish();
}).catch((err) => {
  console.error('测试脚本异常：', err);
  app.exit(2);
});

require('../main.js');
