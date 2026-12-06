'use strict';
require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const hudMod = require(path.join(ROOT, 'ui/hud/index.js'));

function runTests() {
  let passed = 0;
  let failed = 0;
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const hudJs = fs.readFileSync(path.join(ROOT, 'ui/hud/hud.js'), 'utf8');

  test('主窗口最小化自动显示 HUD，恢复自动隐藏 HUD', () => {
    assert(mainSrc.includes('bindMainWindowHud(win);'));
    assert(mainSrc.includes("win.on('minimize'") && mainSrc.includes('if (showHud) hudRuntime.setVisible(true)'));
    assert(mainSrc.includes("win.on('restore'") && mainSrc.includes('hudRuntime.setVisible(false)'));
  });

  test('删除「左/上/右」切换按钮，保留拖动吸边与 0.18s 悬停展开', () => {
    assert(!hudJs.includes('dock-pills') && !hudJs.includes("label: '左'"));
    assert(hudJs.includes('}, hovered ? 180 : 260);'));
    const area = { x: 0, y: 0, width: 1440, height: 900 };
    assert.strictEqual(hudMod.computeHudBounds('top', area, 0.7).x, 698);
    assert.strictEqual(hudMod.computeHudBounds('left', area, 0.6).y, 260);
    assert.strictEqual(hudMod.computeHudBounds('left', area, 0.7).y, 340);
    assert.strictEqual(hudMod.resolveDockFromPoint(100, 450, { x: 0, y: 0, width: 1440, height: 900 }), 'left');
    assert.strictEqual(hudMod.resolveDockFromPoint(720, 80, { x: 0, y: 0, width: 1440, height: 900 }), 'top');
    assert.strictEqual(hudMod.resolveDockFromPoint(1300, 450, { x: 0, y: 0, width: 1440, height: 900 }), 'right');
  });

  test('项目图标改为文件夹图标（FOLDER_SVG），超过 3 个项目折叠空闲项目', () => {
    assert(hudJs.includes('FOLDER_SVG') && hudJs.includes('el.innerHTML = FOLDER_SVG;'));
    assert(hudJs.includes('const many = projects.length > 3;'));
    assert(hudJs.includes('many && p.idle'));
  });

  test('吸在顶边时展开面板宽度 ≥ 小条宽度，且点击项目恢复主窗、支持直接批准与纸飞机动画', () => {
    assert(hudJs.includes("panel.style.width = `${Math.max(330, strip.offsetWidth || 330)}px`"));
    assert(hudJs.includes('api.focusProject(p.id)'));
    assert(hudJs.includes('api.approvePending'));
    assert(hudJs.includes('flyPaperPlane'));
  });

  for (const t of tests) {
    try {
      t.fn();
      console.log(`PASS: ${t.name}`);
      passed += 1;
    } catch (e) {
      console.error(`FAIL: ${t.name}\n  ${e && e.stack ? e.stack : e}`);
      failed += 1;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  runTests();
}

module.exports = { runTests };
