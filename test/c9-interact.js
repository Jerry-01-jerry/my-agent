'use strict';
// C9 专项与真窗口验收测试（全 App macOS 交互手感统一）：
//   node test/c9-interact.js
//   npx electron test/c9-interact.js
//   CAPTURE_C9_SHOTS=1 npx electron test/c9-interact.js   # 同时输出真窗口悬停/按下截图到 docs/c9-assets/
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

async function runUnitChecks() {
  await runCase('C9-U1 ui/interact.css 定义深浅主题悬停/按下/光标/聚焦/禁用/入场/减弱动态公共样式', async () => {
    const css = fs.readFileSync(path.join(ROOT, 'ui/interact.css'), 'utf8');
    const theme = fs.readFileSync(path.join(ROOT, 'ui/theme.css'), 'utf8');
    assert.ok(css.includes('--ma-hover-bg: var(--theme-hover)'), '悬停颜色来自共享主题');
    assert.ok(theme.includes('--theme-hover: light-dark(rgb(0 0 0 / 6%), rgb(255 255 255 / 6%))'));
    assert.ok(css.includes('--ma-focus-ring: var(--theme-focus)'), '键盘聚焦圈使用中性色');
    assert.ok(css.includes('--ma-active-scale: 0.97'), '按下缩到 0.97');
    assert.ok(css.includes('--ma-dur-hover-in: 100ms'), '悬停进 100ms');
    assert.ok(css.includes('--ma-dur-hover-out: 150ms'), '悬停出 150ms');
    assert.ok(css.includes('--ma-dur-press-out: 120ms'), '松手约 120ms 弹回');
    assert.ok(css.includes('--ma-dur-enter: 150ms'), '弹层/计划卡入场约 150ms');
    assert.ok(css.includes('cursor: default !important;'), '按钮与列表保持 Mac 箭头光标');
    assert.ok(css.includes('a[href]') && css.includes('cursor: pointer !important;'), '仅网页链接用小手');
    assert.ok(css.includes(':focus-visible'), '包含键盘 Tab focus-visible 聚焦圈');
    assert.ok(css.includes('@keyframes ma-pop-in'), '包含弹层/计划卡淡入微放大关键帧');
    assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'), '支持减弱动态效果降级');
  });

  await runCase('C9-U2 全部线 C 界面（主窗口/设置/HUD/3D办公室/交付动画）统一复用 interact.css 与 tooltip.js', async () => {
    const targets = [
      { file: 'index.html', css: 'ui/interact.css', js: 'ui/tooltip.js' },
      { file: 'ui/settings/index.html', css: '../interact.css', js: '../tooltip.js' },
      { file: 'ui/hud/index.html', css: '../interact.css', js: '../tooltip.js' },
      { file: 'ui/office3d/index.html', css: '../interact.css', js: '../tooltip.js' },
      { file: 'ui/outro/index.html', css: '../interact.css', js: '../tooltip.js' },
    ];
    for (const t of targets) {
      const html = fs.readFileSync(path.join(ROOT, t.file), 'utf8');
      assert.ok(html.includes(t.css), `${t.file} 必须引入 ${t.css}`);
      assert.ok(html.includes(t.js), `${t.file} 必须引入 ${t.js}`);
      assert.ok(html.includes('theme.css'), `${t.file} 必须引入深浅共享主题`);
    }
  });

  await runCase('C9-U3 ui/tooltip.js 默认悬停 500ms 延迟，定位贴边自动夹紧与上下翻转', async () => {
    const tip = require('../ui/tooltip');
    assert.strictEqual(tip.DELAY_MS, 500, '图标提示悬停延迟必须为 500ms（0.5s）');
    const pBottom = tip.computePosition({ left: 100, top: 20, width: 32, height: 32, bottom: 52 }, { width: 80, height: 26 }, 1280, 800);
    assert.strictEqual(pBottom.top, 60, '上方空间够时显示在按钮下方');
    const pFlip = tip.computePosition({ left: 100, top: 760, width: 32, height: 32, bottom: 792 }, { width: 80, height: 26 }, 1280, 800);
    assert.ok(pFlip.top < 760, '贴近窗口底部时应自动翻到上方');
    const pClamp = tip.computePosition({ left: 2, top: 40, width: 20, height: 20, bottom: 60 }, { width: 140, height: 26 }, 1280, 800);
    assert.ok(pClamp.left >= 8, '贴左边缘应夹紧在安全边距内');
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runElectronChecks() {
  const electron = require('electron');
  const { app, BrowserWindow, nativeTheme } = electron;

  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c9-ud-'));
  app.setPath('userData', tmpUserData);
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_MODE__ = true;
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;
  global.__TEST_CODEX_MISSING__ = true;
  process.env.DEEPSEEK_API_KEY = 'sk-test-c9-deepseek';

  nativeTheme.themeSource = 'dark';
  require('../main.js');
  await app.whenReady();

  let win = null;
  for (let i = 0; i < 60; i++) {
    const wins = BrowserWindow.getAllWindows();
    if (wins.length > 0) { win = wins[0]; break; }
    await sleep(100);
  }
  assert.ok(win, '主窗口应已创建');
  win.setSize(1280, 800);
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code, true);

  for (let i = 0; i < 60; i++) {
    const ok = await js(`Boolean(window.V32Shell && window.UiTooltip && document.getElementById('v32-fold-btn'))`).catch(() => false);
    if (ok) break;
    await sleep(100);
  }
  await sleep(300);

  // 挂 CDP Debugger 用于精准验证真实 :hover / :active / prefers-reduced-motion 状态
  wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('DOM.enable');
  await wc.debugger.sendCommand('CSS.enable');

  let cachedRootNodeId = null;
  async function getNodeId(selector, forceRefreshDoc = false) {
    if (!cachedRootNodeId || forceRefreshDoc) {
      const { root } = await wc.debugger.sendCommand('DOM.getDocument', { depth: -1 });
      cachedRootNodeId = root.nodeId;
    }
    const { nodeId } = await wc.debugger.sendCommand('DOM.querySelector', {
      nodeId: cachedRootNodeId,
      selector,
    });
    if (!nodeId && !forceRefreshDoc) {
      return getNodeId(selector, true);
    }
    return nodeId;
  }

  async function forcePseudo(selector, states, nodeIdOverride = null) {
    const nodeId = nodeIdOverride || (await getNodeId(selector));
    assert.ok(nodeId > 0, `未找到节点 ${selector}`);
    await wc.debugger.sendCommand('CSS.forcePseudoState', {
      nodeId,
      forcedPseudoClasses: states,
    });
    return nodeId;
  }

  // C9-E1: 光标（按钮箭头、仅链接小手）+ 悬停背景约 6%（进 100ms / 出 150ms）
  await runCase('C9-E1（①③）按钮与列表保持箭头光标、仅链接用小手，悬停背景浅一层约 6% 且进 100ms 出 150ms', async () => {
    const base = await js(`(() => {
      const link = document.createElement('a');
      link.id = 'c9-probe-link';
      link.href = 'https://example.com';
      link.textContent = '示例链接';
      link.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:1;';
      document.body.appendChild(link);

      const row = document.getElementById('v32-all-ai-row');
      const btn = document.getElementById('v32-fold-btn');
      const planBtn = document.getElementById('v32-plan-btn');
      const csRow = getComputedStyle(row);
      const csBtn = getComputedStyle(btn);
      const csPlan = getComputedStyle(planBtn);
      const csLink = getComputedStyle(link);
      return {
        rowCursor: csRow.cursor,
        btnCursor: csBtn.cursor,
        planCursor: csPlan.cursor,
        linkCursor: csLink.cursor,
        rowDurations: csRow.transitionDuration,
        btnDurations: csBtn.transitionDuration,
        rowBgRest: csRow.backgroundColor,
      };
    })()`);

    assert.strictEqual(base.rowCursor, 'default', '列表行应保持 Mac 箭头光标');
    assert.strictEqual(base.btnCursor, 'default', '图标按钮应保持 Mac 箭头光标');
    assert.strictEqual(base.planCursor, 'default', '文字按钮应保持 Mac 箭头光标');
    assert.strictEqual(base.linkCursor, 'pointer', '网页链接应使用小手光标');
    assert.ok(base.rowDurations.includes('0.15s'), '悬停退出时长应含 150ms，实际：' + base.rowDurations);
    assert.ok(base.rowDurations.includes('0.12s'), '松手回弹时长应含 120ms，实际：' + base.rowDurations);

    await forcePseudo('#v32-all-ai-row', ['hover']);
    await sleep(160);
    const hovered = await js(`(() => {
      const cs = getComputedStyle(document.getElementById('v32-all-ai-row'));
      return { bg: cs.backgroundColor, durations: cs.transitionDuration };
    })()`);
    await forcePseudo('#v32-all-ai-row', []);
    await js(`document.getElementById('c9-probe-link')?.remove()`);

    assert.strictEqual(hovered.bg, 'rgba(255, 255, 255, 0.06)', '深色悬停背景应为 rgba(255,255,255,0.06)');
    assert.ok(hovered.durations.includes('0.1s'), '悬停进入时长应为 100ms，实际：' + hovered.durations);
  });

  // C9-E2: 按下更深一层 + 轻微缩到 0.97，松手弹回
  await runCase('C9-E2（②）按下背景再深一层并缩至 0.97，松手恢复 1.0', async () => {
    await forcePseudo('#v32-all-ai-row', ['hover', 'active']);
    await sleep(120);
    const pressedRow = await js(`(() => {
      const cs = getComputedStyle(document.getElementById('v32-all-ai-row'));
      return { bg: cs.backgroundColor, transform: cs.transform };
    })()`);
    await forcePseudo('#v32-all-ai-row', []);

    assert.strictEqual(pressedRow.bg, 'rgba(255, 255, 255, 0.12)', '按下背景应再深一层（0.11）');
    assert.strictEqual(pressedRow.transform, 'matrix(0.97, 0, 0, 0.97, 0, 0)', '按下应缩到 0.97');

    await forcePseudo('#v32-plan-btn', ['hover', 'active']);
    await sleep(120);
    const pressedBtn = await js(`getComputedStyle(document.getElementById('v32-plan-btn')).transform`);
    await forcePseudo('#v32-plan-btn', []);
    await sleep(180);
    assert.strictEqual(pressedBtn, 'matrix(0.97, 0, 0, 0.97, 0, 0)', '按钮按下应缩到 0.97');

    const releasedBtn = await js(`getComputedStyle(document.getElementById('v32-plan-btn')).transform`);
    assert.strictEqual(releasedBtn, 'none', '松手后应弹回原始大小');
  });

  // C9-E3: 键盘 Tab focus-visible 聚焦圈（鼠标点击不显示）+ 禁用状态变淡且无悬停按下效果
  await runCase('C9-E3（④⑤）键盘 Tab 有 focus-visible 聚焦圈、鼠标点击不显示；禁用态变淡且无悬停按下', async () => {
    // 键盘 focus-visible
    await forcePseudo('#v32-fold-btn', ['focus', 'focus-visible']);
    await sleep(120);
    const kbFocus = await js(`(() => {
      const cs = getComputedStyle(document.getElementById('v32-fold-btn'));
      return { outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, boxShadow: cs.boxShadow };
    })()`);
    await forcePseudo('#v32-fold-btn', []);

    assert.strictEqual(kbFocus.outlineStyle, 'solid', 'focus-visible 应显示清晰聚焦圈');
    assert.strictEqual(kbFocus.outlineWidth, '2px', '聚焦圈宽度应为 2px');
    assert.notStrictEqual(kbFocus.boxShadow, 'none', '聚焦圈应带柔和光晕');

    // 仅鼠标聚焦（无 focus-visible）
    await forcePseudo('#v32-fold-btn', ['focus']);
    await sleep(80);
    const mouseFocus = await js(`getComputedStyle(document.getElementById('v32-fold-btn')).outlineStyle`);
    await forcePseudo('#v32-fold-btn', []);
    assert.strictEqual(mouseFocus, 'none', '鼠标点击不应显示聚焦圈');

    // 禁用状态
    await js(`document.getElementById('v32-plan-btn').disabled = true`);
    await forcePseudo('#v32-plan-btn', ['hover', 'active']);
    await sleep(220);
    const disabledState = await js(`(() => {
      const cs = getComputedStyle(document.getElementById('v32-plan-btn'));
      return { opacity: parseFloat(cs.opacity), cursor: cs.cursor, transform: cs.transform, bg: cs.backgroundColor };
    })()`);
    await forcePseudo('#v32-plan-btn', []);
    await js(`document.getElementById('v32-plan-btn').disabled = false`);

    assert.ok(disabledState.opacity <= 0.5, '禁用态应变淡，实际 opacity=' + disabledState.opacity);
    assert.strictEqual(disabledState.cursor, 'default', '禁用态光标保持箭头');
    assert.strictEqual(disabledState.transform, 'none', '禁用态按下不得缩放');
    assert.strictEqual(disabledState.bg, 'rgba(0, 0, 0, 0)', '禁用态悬停不得亮背景');
  });

  // C9-E4: 弹层淡入+微放大约 150ms + 图标提示悬停约 0.5s 再出
  await runCase('C9-E4（⑥）菜单弹层 150ms 淡入微放大，图标悬停提示延迟 0.5s 弹出', async () => {
    // 1. 打开模式菜单验证 150ms 弹入动画
    await js(`document.getElementById('v32-mode-btn').click()`);
    const popAnim = await js(`(() => {
      const cs = getComputedStyle(document.getElementById('v32-popover'));
      return { open: document.getElementById('v32-popover').classList.contains('open'), name: cs.animationName, dur: cs.animationDuration };
    })()`);
    assert.strictEqual(popAnim.open, true, '模式菜单应已展开');
    assert.strictEqual(popAnim.name, 'ma-pop-in', '菜单应使用 ma-pop-in 淡入微放大动画');
    assert.strictEqual(popAnim.dur, '0.15s', '菜单入场动画时长应为 150ms');
    await js(`document.body.click()`);
    await sleep(60);

    // 2. 悬停图标按钮验证 0.5s 延迟提示
    const tipCheck = await js(`(async () => {
      const btn = document.getElementById('v32-settings-btn');
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      await new Promise((r) => setTimeout(r, 220));
      const early = window.UiTooltip.getState();
      await new Promise((r) => setTimeout(r, 380));
      const shown = window.UiTooltip.getState();
      btn.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body, pointerType: 'mouse' }));
      const afterLeave = window.UiTooltip.getState();
      return { early, shown, afterLeave, restoredTitle: btn.getAttribute('title') };
    })()`);

    assert.strictEqual(tipCheck.early.visible, false, '悬停 220ms 时提示不应提前弹出');
    assert.strictEqual(tipCheck.early.pending, true, '悬停 220ms 时应在 0.5s 计时等待中');
    assert.strictEqual(tipCheck.shown.visible, true, '悬停满 0.5s 后应显示图标提示');
    assert.strictEqual(tipCheck.shown.text, '设置', '提示文字应与按钮 title 一致');
    assert.strictEqual(tipCheck.afterLeave.visible, false, '移开后提示应立即隐藏');
    assert.strictEqual(tipCheck.restoredTitle, '设置', '移开后原生 title 应完好还原');
  });

  // C9-E5: 减弱动态效果（prefers-reduced-motion: reduce）只留颜色变化
  await runCase('C9-E5（⑦）开启 prefers-reduced-motion: reduce 后去掉缩放与弹入动画，只留颜色变化', async () => {
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await forcePseudo('#v32-all-ai-row', ['hover', 'active']);
    await sleep(160);
    const rmRow = await js(`(() => {
      const cs = getComputedStyle(document.getElementById('v32-all-ai-row'));
      return { bg: cs.backgroundColor, transform: cs.transform };
    })()`);
    await forcePseudo('#v32-all-ai-row', []);

    await js(`document.getElementById('v32-mode-btn').click()`);
    const rmPop = await js(`getComputedStyle(document.getElementById('v32-popover')).animationName`);
    await js(`document.body.click()`);

    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });

    assert.strictEqual(rmRow.bg, 'rgba(255, 255, 255, 0.12)', '减弱动态效果下仍保留颜色变化');
    assert.strictEqual(rmRow.transform, 'none', '减弱动态效果下按下不得缩放');
    assert.strictEqual(rmPop, 'none', '减弱动态效果下弹层不得播放微放大动画');
  });

  // 可选：捕获真窗口悬停/按下交互证据截图进 docs/c9-assets/
  if (process.env.CAPTURE_C9_SHOTS === '1') {
    await runCase('C9-SHOT 捕获真窗口悬停（含 0.5s 图标提示）与按下+菜单弹层两张截图', async () => {
      const assetsDir = path.join(ROOT, 'docs', 'c9-assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      await js(`(() => {
        document.getElementById('box')?.blur();
      })()`);
      await sleep(80);

      // 截图 1：悬停态（左栏「全部 AI」悬停浅 6% + 底部设置齿轮悬停 0.5s 提示弹出）
      await forcePseudo('#v32-all-ai-row', ['hover']);
      await forcePseudo('#v32-settings-btn', ['hover']);
      await js(`window.UiTooltip.showNow(document.getElementById('v32-settings-btn'))`);
      await sleep(220);
      const img1 = await wc.capturePage();
      fs.writeFileSync(path.join(assetsDir, 'c9-hover-tooltip.png'), img1.toPNG());
      await js(`window.UiTooltip.hide()`);
      await forcePseudo('#v32-all-ai-row', []);
      await forcePseudo('#v32-settings-btn', []);

      // 截图 2：按下态 + 弹层 + 键盘聚焦圈（先刷新 DOM 索引，再同时激活菜单首项悬停 + 出计划按钮按下 0.97 + 折叠键 Tab 聚焦圈）
      await js(`document.getElementById('v32-mode-btn').click()`);
      await sleep(220);
      const popItemId = await getNodeId('#v32-popover .v32-pop-item', true);
      const planBtnId = await getNodeId('#v32-plan-btn');
      const foldBtnId = await getNodeId('#v32-fold-btn');
      await forcePseudo('#v32-popover .v32-pop-item', ['hover'], popItemId);
      await forcePseudo('#v32-plan-btn', ['hover', 'active'], planBtnId);
      await forcePseudo('#v32-fold-btn', ['focus', 'focus-visible'], foldBtnId);
      await sleep(180);
      const img2 = await wc.capturePage();
      fs.writeFileSync(path.join(assetsDir, 'c9-press-focus-popover.png'), img2.toPNG());
      await forcePseudo('#v32-plan-btn', [], planBtnId);
      await forcePseudo('#v32-fold-btn', [], foldBtnId);
      await forcePseudo('#v32-popover .v32-pop-item', [], popItemId);
      await js(`document.body.click();`);

      assert.ok(fs.statSync(path.join(assetsDir, 'c9-hover-tooltip.png')).size > 10000);
      assert.ok(fs.statSync(path.join(assetsDir, 'c9-press-focus-popover.png')).size > 10000);
    });
  }

  try { wc.debugger.detach(); } catch (_) {}
  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
}

if (require.main === module || (process.versions && process.versions.electron)) {
  (async () => {
    await runUnitChecks();
    if (process.versions && process.versions.electron) {
      await runElectronChecks();
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    if (process.versions && process.versions.electron) {
      require('electron').app.exit(failed ? 1 : 0);
    } else if (failed > 0) {
      process.exitCode = 1;
    }
  })().catch((err) => {
    console.error('C9 test fatal error:', err);
    if (process.versions && process.versions.electron) require('electron').app.exit(2);
    else process.exit(2);
  });
}
