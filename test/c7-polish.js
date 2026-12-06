'use strict';
// C7 真机 bug 清单（docs/bugs-boss.md #1–4, #6–9, #11–15）回归与验收测试
// 支持直接 Node 静态验证与真 Electron 全量运行：
//   node test/c7-polish.js
//   npx electron test/c7-polish.js
// 设 C7_SHOT_DIR=docs/c7-assets 可同步生成 1280×800 after-main / after-settings / office3d-idle 截图。
require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}\n        ${err && err.stack ? err.stack : err}`);
  }
}

async function runStaticChecks() {
  await runCase('C7-S1 文案清单存在、测试路径隔离、界面去 .env/Codex CLI 引导与去 AI 味', async () => {
    const copyDoc = path.join(ROOT, 'docs', 'c7-copy.md');
    assert.ok(fs.existsSync(copyDoc), 'docs/c7-copy.md 必须存在');
    const copyMd = fs.readFileSync(copyDoc, 'utf8');
    assert.ok(copyMd.includes('主窗口') && copyMd.includes('设置') && copyMd.includes('3D 办公室') && copyMd.includes('HUD'));

    // 测试隔离环境变量必须指向临时目录，绝不指向真实 ~/.my-agent/
    const realHomeCfg = path.join(os.homedir(), '.my-agent');
    assert.ok(process.env.MY_AGENT_ONBOARDING_STATE_PATH && !process.env.MY_AGENT_ONBOARDING_STATE_PATH.startsWith(realHomeCfg));
    assert.ok(process.env.MY_AGENT_OUTRO_STATE_PATH && !process.env.MY_AGENT_OUTRO_STATE_PATH.startsWith(realHomeCfg));

    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.ok(!indexHtml.includes('请在项目目录的 .env 填写'), 'index.html 不得再叫用户改 .env');
    assert.ok(!indexHtml.includes('请配置 .env 或登录 Codex CLI'), 'index.html 不得再叫用户配置 .env 或登录 Codex CLI');
    assert.ok(!indexHtml.includes('请在终端运行 codex login'), 'index.html 不得再叫用户在终端运行 codex login');

    const shellJs = fs.readFileSync(path.join(ROOT, 'ui', 'shell.js'), 'utf8');
    assert.ok(!shellJs.includes("'出主意'"), 'ui/shell.js 不得再保留「出主意」');
    assert.ok(!shellJs.includes("'看谁在干嘛'"), 'ui/shell.js 不得再保留「看谁在干嘛」');

    const officeHtml = fs.readFileSync(path.join(ROOT, 'ui', 'office3d', 'index.html'), 'utf8');
    assert.ok(!officeHtml.includes('真实事件驱动'), '办公室页不得再保留「真实事件驱动」');
    assert.ok(!officeHtml.includes('拖动微转'), '办公室页不得再保留「拖动微转」');
    assert.ok(officeHtml.includes('项目开工后，这里实时显示谁在写、谁在测、谁在审'));
  });
}

async function runElectronChecks() {
  const { app, BrowserWindow } = require('electron');
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c7-ud-'));
  const tmpProj1 = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c7-proj1-'));
  const tmpProj2 = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c7-proj2-'));
  fs.writeFileSync(path.join(tmpProj1, 'README.md'), '# 资料站助手\n');
  fs.writeFileSync(path.join(tmpProj2, 'README.md'), '# 码池宣传页\n');

  app.setPath('userData', tmpUserData);
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_MODE__ = true;
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  require('../main.js');
  await app.whenReady();

  const win =
    BrowserWindow.getAllWindows()[0] ||
    (await new Promise((r) => app.once('browser-window-created', (_e, w) => r(w))));
  if (win.webContents.isLoading()) {
    await new Promise((r) => win.webContents.once('did-finish-load', r));
  }
  win.setContentSize(1280, 800);
  await sleep(900);

  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const services = global.__MY_AGENT_TEST_SERVICES__;
  const shotDir = process.env.C7_SHOT_DIR ? path.resolve(ROOT, process.env.C7_SHOT_DIR) : null;
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

  // 建两个真实项目
  services.spacesManager.createSpace({ rawDir: tmpProj1, name: '资料站助手' });
  services.spacesManager.createSpace({ rawDir: tmpProj2, name: '码池宣传页' });
  const listRes = services.spacesManager.listSpaces();
  const proj1 = listRes.spaces.find((s) => s.name === '资料站助手');
  services.spacesManager.selectSpace(proj1.spaceId);
  await sleep(500);

  await runCase('C7-1（#4/#15⑦）无 key 时单行提示「去设置 → AI 账户贴 key」+ 去设置按钮直达设置浮层（零 .env）', async () => {
    const r = await js(`(() => {
      providerStatus = ['deepseek','openai','kimi','gemini','doubao'].map((id) => ({
        id, label: id, keyEnv: 'X', hasKey: false, authKind: 'key', availability: 'unavailable', error: 'NO_KEY',
      }));
      refreshComposer();
      if (window.V32Shell) window.V32Shell.refresh();
      const hint = document.getElementById('v32-comp-hint');
      const btn = hint ? hint.querySelector('.v32-hint-btn') : null;
      const banner = document.getElementById('banner');
      return {
        hintText: hint ? hint.textContent : '',
        hasBtn: Boolean(btn),
        btnText: btn ? btn.textContent.trim() : '',
        bannerText: banner ? banner.textContent : '',
      };
    })()`);
    assert.ok(r.hintText.includes('去设置 → AI 账户贴 key'), 'hintText=' + r.hintText);
    assert.ok(!r.hintText.includes('.env'), '提示不得含 .env');
    assert.ok(!r.bannerText.includes('.env'), 'banner 不得含 .env');
    assert.strictEqual(r.hasBtn, true, '必须带直达设置按钮');
    assert.strictEqual(r.btnText, '去设置');

    await js(`document.querySelector('#v32-comp-hint .v32-hint-btn').click(); true`);
    await sleep(350);
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, '点去设置按钮必须保持单窗口');
    assert.strictEqual(await js(`window.V32Shell.getState().settingsModalOpen`), true);
    await js(`window.V32Shell.closeSettingsModal(); true`);
    await sleep(220);
  });

  // 注入可用成员，验证后续场景
  await js(`(() => {
    providerStatus = ['deepseek','openai','kimi','gemini','doubao'].map((id) => ({
      id, label: id, keyEnv: 'X', hasKey: true, authKind: 'key', availability: 'ready', error: null,
    }));
    cliReviewerStatus = [{ id: 'zhipu', label: '智谱 GLM', availability: 'ready', statusText: '可用' }];
    refreshComposer();
    if (window.V32Shell) window.V32Shell.refresh();
    return true;
  })()`);
  await sleep(200);

  await runCase('C7-2（#8/#12）左栏收窄到 220px、删掉重复灰色目录名、左下花费卡上滑不挤项目树', async () => {
    const r = await js(`(() => {
      const side = document.querySelector('.v32-side').getBoundingClientRect();
      const main = document.getElementById('main-pane').getBoundingClientRect();
      const projRows = [...document.querySelectorAll('.v32-proj-row')];
      const secondRowMeta = projRows[1] ? projRows[1].querySelector('.v32-meta') : null;
      const treeBefore = document.getElementById('v32-project-tree').getBoundingClientRect();
      document.querySelector('#v32-quota .v32-qh').click();
      return {
        sideW: Math.round(side.width),
        mainLeft: Math.round(main.left),
        hasSecondRowMeta: Boolean(secondRowMeta && secondRowMeta.textContent.trim()),
        treeHeightBefore: Math.round(treeBefore.height),
        treeBottomBefore: Math.round(treeBefore.bottom),
      };
    })()`);
    await sleep(340);
    const after = await js(`(() => {
      const treeAfter = document.getElementById('v32-project-tree').getBoundingClientRect();
      const isOpen = document.getElementById('v32-quota').classList.contains('open');
      const qb = document.querySelector('#v32-quota .v32-qb').getBoundingClientRect();
      document.querySelector('#v32-quota .v32-qh').click();
      return {
        isOpen,
        qbH: Math.round(qb.height),
        treeHeightAfter: Math.round(treeAfter.height),
        treeBottomAfter: Math.round(treeAfter.bottom),
      };
    })()`);
    assert.strictEqual(r.sideW, 220, '项目面板应为 220px');
    assert.strictEqual(r.mainLeft, 272, '左栏合计应为 272px');
    assert.strictEqual(r.hasSecondRowMeta, false, '非当前项目右边不得显示重复文件夹名');
    assert.strictEqual(after.isOpen, true);
    assert.ok(after.qbH > 60, '展开后额度详情应滑出显示');
    assert.strictEqual(after.treeHeightAfter, r.treeHeightBefore, '展开花费卡不得挤压项目树高度');
    assert.strictEqual(after.treeBottomAfter, r.treeBottomBefore, '展开花费卡不得挤压项目树位置');
  });

  await runCase('C7-3（#1/#2/#3/#7）3D 办公室右侧内嵌不单开窗、空闲提示、暂无数据、标签零重叠、真实事件冒气泡、能切回主群', async () => {
    await js(`document.getElementById('v32-ch-office').click(); true`);
    await sleep(1100);

    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, '打开办公室后窗口数必须仍为 1');
    const ipcOpen = await js(`window.api.office3dOpenWindow()`);
    await sleep(200);
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, '调用 office3d:openWindow 窗口数必须仍为 1');
    assert.strictEqual(ipcOpen && ipcOpen.ok && ipcOpen.inline, true);

    const frameCheck = await js(`(() => {
      const pane = document.getElementById('v32-office-pane');
      const frame = document.getElementById('v32-office-frame');
      const doc = frame && frame.contentDocument;
      const win3d = frame && frame.contentWindow;
      const idleHint = doc && doc.getElementById('idle-hint');
      const quotasText = doc && doc.getElementById('hud-quotas') ? doc.getElementById('hud-quotas').textContent : '';
      const rects = win3d && win3d.__office3d && win3d.__office3d.getLabelRects ? win3d.__office3d.getLabelRects() : {};
      return {
        activeView: window.V32Shell.getState().activeView,
        paneActive: pane && pane.classList.contains('active'),
        hdTitle: document.getElementById('v32-hd-title').textContent.trim(),
        idleHintVisible: Boolean(idleHint && !idleHint.hidden),
        idleHintText: idleHint ? idleHint.textContent.trim() : '',
        quotasText,
        rects,
      };
    })()`);

    assert.strictEqual(frameCheck.activeView, 'office');
    assert.strictEqual(frameCheck.paneActive, true);
    assert.strictEqual(frameCheck.hdTitle, '办公室');
    assert.strictEqual(frameCheck.idleHintVisible, true, '全员空闲时必须显示中间说明');
    assert.ok(frameCheck.idleHintText.includes('项目开工后，这里实时显示谁在写、谁在测、谁在审'));
    assert.ok(frameCheck.quotasText.includes('暂无数据'), '无额度数据时必须显示暂无数据');
    assert.ok(!frameCheck.quotasText.includes('--'), '不得显示 --');

    // 检查 6 个标签两两零重叠
    const keys = Object.keys(frameCheck.rects);
    assert.strictEqual(keys.length, 6, '应有 6 位成员标签');
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const a = frameCheck.rects[keys[i]];
        const b = frameCheck.rects[keys[j]];
        const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        assert.strictEqual(overlap, false, `标签重叠: ${keys[i]} vs ${keys[j]}`);
      }
    }

    // 截一张办公室空闲态 1280×800 图进 docs/c7-assets/
    if (shotDir) {
      const imgOff = await wc.capturePage();
      fs.writeFileSync(path.join(shotDir, 'office3d-idle.png'), imgOff.toPNG());
    }

    // 推一条真实成员事件 → 空闲说明自动隐藏、头上冒说话气泡
    services.c2Services.office3dRuntime.store.applyMemberEvent({
      memberId: 'deepseek',
      status: 'writing',
      taskText: '写代码中',
      bubble: '正在改 ui/shell.css',
    });
    await sleep(300);
    const busyCheck = await js(`(() => {
      const doc = document.getElementById('v32-office-frame').contentDocument;
      const idleHint = doc.getElementById('idle-hint');
      const dsLbl = doc.querySelector('.lbl[data-member-id="deepseek"]');
      const bub = dsLbl && dsLbl.querySelector('.bub');
      return {
        idleHidden: Boolean(idleHint && idleHint.hidden),
        bubVisible: Boolean(bub && bub.style.display !== 'none'),
        bubText: bub ? bub.textContent.trim() : '',
      };
    })()`);
    assert.strictEqual(busyCheck.idleHidden, true, '有人干活时应隐藏空闲提示');
    assert.strictEqual(busyCheck.bubVisible, true, '真实事件时成员头上应冒说话气泡');
    assert.strictEqual(busyCheck.bubText, '正在改 ui/shell.css');

    // 复位空闲并切回主群
    services.c2Services.office3dRuntime.store.applyMemberEvent({ memberId: 'deepseek', status: 'idle', taskText: '空闲', bubble: '' });
    await js(`document.getElementById('v32-ch-main').click(); true`);
    await sleep(250);
    assert.strictEqual(await js(`window.V32Shell.getState().activeView`), 'chat');
    assert.strictEqual(await js(`document.getElementById('v32-office-pane').classList.contains('active')`), false);
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1);
  });

  await runCase('C7-4（#6/#15）统一消息气泡、Codex/Antigravity 字号与底色、代码路径小块、长消息默认 6 行折叠', async () => {
    const r = await js(`(() => {
      window.V32Shell.enterMainGroup();
      const gl = document.getElementById('group-log');
      gl.innerHTML = '';
      const longSummary = [
        '### 改动总结',
        '- 调整了 \`ui/shell.css\` 中的字号、行高与消息气泡配色',
        '- 将 \`ui/office3d/index.html\` 内嵌到主窗口右侧区域',
        '- 把 \`ui/settings/index.html\` 改为居中浮层，不再单开新窗口',
        '- 修复了 \`main.js\` 首次启动未播入场动画的问题',
        '- 清理了所有叫用户改 \`.env\` 的提示语，改为直达设置按钮',
        '- 第 7 行：补充了全量单测、集成测试与 1280×800 对比截图',
        '- 第 8 行：确认左下花费卡向上浮出时不挤压项目树',
      ].join('\\n');

      const u = buildGroupMessageElement({ id: 'm1', kind: 'user', text: '把聊天区气泡、字体、办公室和设置浮层一起整理干净' });
      const r1 = buildGroupMessageElement({ id: 'm2', kind: 'reply', authorId: 'doubao', status: 'complete', text: '已核对 \`ui/shell.css\` 与 \`index.html\`，成员消息现在统一左头像、名字与圆角气泡。' });
      const r2 = buildGroupMessageElement({ id: 'm3', kind: 'assignment', authorId: 'openai', status: 'complete', text: '已分派给 DeepSeek 修改 \`ui/shell.css\`，修改完由智谱复核。' });
      const r3 = buildGroupMessageElement({ id: 'm4', kind: 'summary', authorId: 'openai', status: 'complete', text: longSummary });
      gl.append(u, r1, r2, r3);

      const csRoot = getComputedStyle(document.documentElement);
      const csBody = getComputedStyle(document.body);
      const csMain = getComputedStyle(document.getElementById('main-pane'));
      const csAssign = getComputedStyle(r2.querySelector('.msg.ai'));
      const csBubble = getComputedStyle(r1.querySelector('.msg.ai'));
      const codeChips = gl.querySelectorAll('.v32-code-chip').length;
      const foldContent = r3.querySelector('.v32-fold-content');
      const foldBtn = r3.querySelector('.v32-fold-toggle');
      const initiallyCollapsed = Boolean(foldContent && foldContent.classList.contains('collapsed'));
      return {
        fontSize: csBody.fontSize,
        mainBg: csMain.backgroundColor,
        bubbleBg: csBubble.backgroundColor,
        bubbleRadius: parseFloat(csBubble.borderRadius),
        assignBg: csAssign.backgroundColor,
        codeChips,
        hasFoldBtn: Boolean(foldBtn),
        initiallyCollapsed,
        rootTextSize: csRoot.getPropertyValue('--v32-text-size').trim(),
      };
    })()`);
    assert.strictEqual(r.fontSize, '14px');
    assert.strictEqual(r.rootTextSize, '14px');
    assert.strictEqual(r.mainBg, 'rgb(31, 31, 33)');
    assert.strictEqual(r.bubbleBg, 'rgb(38, 38, 42)', '成员回复必须放进圆角气泡');
    assert.ok(r.bubbleRadius >= 12);
    assert.strictEqual(r.assignBg, 'rgb(38, 38, 42)', '负责人派活消息不得再是旧蓝色方框');
    assert.ok(r.codeChips >= 4, '代码/路径必须用深色圆角小块包裹');
    assert.strictEqual(r.hasFoldBtn, true, '长消息必须出现折叠开关');
    assert.strictEqual(r.initiallyCollapsed, true, '长消息默认折叠到 6 行');

    if (shotDir) {
      await sleep(250);
      const imgMain = await wc.capturePage();
      fs.writeFileSync(path.join(shotDir, 'after-main.png'), imgMain.toPNG());
    }

    // 验证点「展开全部」可展开
    await js(`document.querySelector('#group-log .v32-fold-toggle').click(); true`);
    assert.strictEqual(await js(`document.querySelector('#group-log .v32-fold-content').classList.contains('collapsed')`), false);
  });

  await runCase('C7-5（#14/#13）设置改主窗口居中浮层（20px 圆角、60%×75%、Esc 关、重播入场动画按钮）+ 入场动画', async () => {
    await js(`document.getElementById('v32-settings-btn').click(); true`);
    await sleep(650);
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, '打开设置不得建第二窗');

    const modal = await js(`(() => {
      const bd = document.getElementById('v32-settings-backdrop');
      const md = document.getElementById('v32-settings-modal');
      const closeBtn = document.getElementById('v32-settings-close');
      const frame = document.getElementById('v32-settings-frame');
      const mr = md.getBoundingClientRect();
      const doc = frame && frame.contentDocument;
      return {
        open: bd.classList.contains('open'),
        radius: parseFloat(getComputedStyle(md).borderRadius),
        width: Math.round(mr.width),
        height: Math.round(mr.height),
        centerXDiff: Math.abs((mr.left + mr.width / 2) - window.innerWidth / 2),
        centerYDiff: Math.abs((mr.top + mr.height / 2) - window.innerHeight / 2),
        closeRadius: parseFloat(getComputedStyle(closeBtn).borderRadius),
        hasReplayBtn: Boolean(doc && doc.getElementById('btn-replay-intro')),
        navCount: doc ? doc.querySelectorAll('.nav .ni').length : 0,
      };
    })()`);
    assert.strictEqual(modal.open, true);
    assert.ok(modal.radius >= 18, '大圆角约 20px, got ' + modal.radius);
    assert.ok(modal.width >= 680 && modal.width <= 880, '宽约 60%, got ' + modal.width);
    assert.ok(modal.height >= 500 && modal.height <= 740, '高约 75%, got ' + modal.height);
    assert.ok(modal.centerXDiff <= 6 && modal.centerYDiff <= 6, '浮层必须居中');
    assert.ok(modal.closeRadius >= 14, '右上角关闭按钮应为圆形');
    assert.strictEqual(modal.hasReplayBtn, true, '外观与边栏必须有「重播入场动画」按钮');
    assert.ok(modal.navCount >= 8);

    if (shotDir) {
      const imgSet = await wc.capturePage();
      fs.writeFileSync(path.join(shotDir, 'after-settings.png'), imgSet.toPNG());
    }

    // 点「重播入场动画」→ 关设置浮层并在单窗口内播放入场动画
    await js(`document.getElementById('v32-settings-frame').contentDocument.getElementById('btn-replay-intro').click(); true`);
    await sleep(450);
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1);
    const obState = await js(`(() => ({
      settingsOpen: window.V32Shell.getState().settingsModalOpen,
      onboardingOpen: window.V32Shell.getState().onboardingOverlayOpen,
      frameSrc: document.getElementById('v32-onboarding-frame').getAttribute('src') || '',
    }))()`);
    assert.strictEqual(obState.settingsOpen, false);
    assert.strictEqual(obState.onboardingOpen, true);
    assert.ok(obState.frameSrc.includes('introOnly=1'));

    // 全新安装状态校验：shouldAutoShowOnboarding() 为 true
    assert.strictEqual(services.c2Services.shouldAutoShowOnboarding(), true, '全新安装首次启动必须触发入场动画与引导');

    await js(`window.V32Shell.closeOnboardingOverlay(); true`);
    await sleep(150);
  });

  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(tmpProj1, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(tmpProj2, { recursive: true, force: true }); } catch (_) {}
}

(async () => {
  await runStaticChecks();
  if (process.versions && process.versions.electron) {
    await runElectronChecks();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (process.versions && process.versions.electron) {
    require('electron').app.exit(failed ? 1 : 0);
  } else if (failed > 0) {
    process.exitCode = 1;
  }
})();
