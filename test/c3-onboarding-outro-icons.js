'use strict';
require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const onboarding = require('../ui/onboarding');
const outro = require('../ui/outro');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) { handlers.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
    async invoke(channel, ...args) {
      if (!handlers.has(channel)) throw new Error(`No handler for ${channel}`);
      return handlers.get(channel)({}, ...args);
    },
  };
}

async function runTests() {
  const tests = [];
  function test(name, fn) { tests.push({ name, fn }); }

  test('1. build/icons 全套 icon-F2 图标资产合法（.icns / .ico / .svg / 多尺寸 PNG）', () => {
    const iconsDir = path.join(ROOT, 'build', 'icons');
    const icnsPath = path.join(iconsDir, 'icon.icns');
    const icoPath = path.join(iconsDir, 'icon.ico');
    const svgPath = path.join(iconsDir, 'icon.svg');
    const pngPath = path.join(iconsDir, 'icon.png');

    assert.ok(fs.existsSync(icnsPath), 'icon.icns 存在');
    const icns = fs.readFileSync(icnsPath);
    assert.strictEqual(icns.subarray(0, 4).toString('ascii'), 'icns', 'icns 魔数正确');
    assert.strictEqual(icns.readUInt32BE(4), icns.length, 'icns 总长度头一致');
    assert.ok(icns.includes(Buffer.from('ic10', 'ascii')), 'icns 含 1024px ic10 块');

    assert.ok(fs.existsSync(icoPath), 'icon.ico 存在');
    const ico = fs.readFileSync(icoPath);
    assert.strictEqual(ico.readUInt16LE(0), 0, 'ico reserved=0');
    assert.strictEqual(ico.readUInt16LE(2), 1, 'ico type=1');
    assert.strictEqual(ico.readUInt16LE(4), 5, 'ico 含 5 档尺寸');

    assert.ok(fs.existsSync(svgPath), 'icon.svg 存在');
    assert.ok(fs.readFileSync(svgPath, 'utf8').includes('<svg'), 'icon.svg 为合法 SVG');

    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const name of ['icon.png', '16x16.png', '32x32.png', '64x64.png', '128x128.png', '256x256.png', '512x512.png', '1024x1024.png']) {
      const p = path.join(iconsDir, name);
      assert.ok(fs.existsSync(p), `${name} 存在`);
      const buf = fs.readFileSync(p);
      assert.ok(buf.subarray(0, 8).equals(pngSig), `${name} PNG 文件头合法`);
    }
    assert.strictEqual(onboarding.getAppIconPath('icns'), icnsPath);
    assert.strictEqual(onboarding.getAppIconPath('png'), pngPath);
  });

  test('2. 引导页状态持久化与 IPC 契约（约 3.5 秒定稿 + 贴 key→选成员→建项目 + 零密钥落盘）', async () => {
    const tmp = makeTempDir('c3-onboard-');
    try {
      const statePath = path.join(tmp, 'ui-onboarding.json');
      const store = onboarding.createOnboardingStore({ statePath, appVersion: '1.0.0' });
      assert.strictEqual(onboarding.INTRO_DURATION_MS, 3500);
      assert.strictEqual(store.shouldShow(), true, '首次启动应显示引导页');

      let callbackState = null;
      const ipc = makeMockIpcMain();
      onboarding.register(ipc, {
        store,
        onComplete: (st) => { callbackState = st; },
        pickFolder: async () => '/tmp/demo-first-project',
      });

      const init = await ipc.invoke('onboarding:get-state');
      assert.strictEqual(init.ok, true);
      assert.strictEqual(init.shouldShow, true);
      assert.strictEqual(init.introDurationMs, 3500);

      const picked = await ipc.invoke('onboarding:pick-folder');
      assert.strictEqual(picked.ok, true);
      assert.strictEqual(picked.folderPath, '/tmp/demo-first-project');

      const done = await ipc.invoke('onboarding:complete', {
        leader: 'deepseek',
        members: ['deepseek', 'gemini'],
        tier: 'balanced',
        apiKey: 'sk-should-never-be-saved',
        firstProject: {
          name: '湖科大资料站',
          folderPath: '/tmp/demo-first-project',
          initialPrompt: '帮我做一个按课程搜试卷的网页',
        },
      });
      assert.strictEqual(done.ok, true);
      assert.strictEqual(done.state.completed, true);
      assert.strictEqual(store.shouldShow(), false, '完成后不再自动弹出');
      assert.ok(callbackState && callbackState.firstProject.name === '湖科大资料站');

      const rawDisk = fs.readFileSync(statePath, 'utf8');
      assert.ok(!rawDisk.includes('sk-should-never-be-saved'), '状态文件绝不保存任何 API Key');

      const reset = await ipc.invoke('onboarding:reset');
      assert.strictEqual(reset.ok, true);
      assert.strictEqual(store.shouldShow(), true, '重置后可重新引导');

      const skipped = await ipc.invoke('onboarding:skip');
      assert.strictEqual(skipped.state.skipped, true);
      assert.strictEqual(store.shouldShow(), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('3. 交付动画门控：只在整轮交付且测试+复核都过才播、每版本一次、可关可跳', async () => {
    const tmp = makeTempDir('c3-outro-');
    try {
      const statePath = path.join(tmp, 'ui-outro.json');
      const gate = outro.createOutroGate({ statePath, appVersion: '1.0.0' });

      // 任一条件不满足均禁播
      assert.strictEqual(gate.shouldPlay({ roundDelivered: false, testsPassed: true, reviewPassed: true }).shouldPlay, false);
      assert.strictEqual(gate.shouldPlay({ roundDelivered: false, testsPassed: true, reviewPassed: true }).reason, 'NOT_FULL_ROUND_DELIVERY');
      assert.strictEqual(gate.shouldPlay({ roundDelivered: true, testsPassed: false, reviewPassed: true }).reason, 'TESTS_NOT_PASSED');
      assert.strictEqual(gate.shouldPlay({ roundDelivered: true, testsPassed: true, reviewPassed: false }).reason, 'REVIEW_NOT_PASSED');

      // 三条件全满 → 允许播放
      const eligible = gate.shouldPlay({ roundDelivered: true, testsPassed: true, reviewPassed: true });
      assert.strictEqual(eligible.shouldPlay, true);
      assert.strictEqual(eligible.reason, 'ELIGIBLE');

      // 播完/跳过一次后 → 同版本不再播
      gate.markPlayed({ appVersion: '1.0.0', skipped: true });
      const second = gate.shouldPlay({ roundDelivered: true, testsPassed: true, reviewPassed: true });
      assert.strictEqual(second.shouldPlay, false);
      assert.strictEqual(second.reason, 'ALREADY_PLAYED_THIS_VERSION');

      // 升级新版本 → 再次允许播放一次
      const nextVer = gate.shouldPlay({ roundDelivered: true, testsPassed: true, reviewPassed: true, appVersion: '1.1.0' });
      assert.strictEqual(nextVer.shouldPlay, true);

      // 用户在设置里关闭 → 即使新版本也不播，但 force: true 手动重播仍允许
      gate.setEnabled(false);
      const disabled = gate.shouldPlay({ roundDelivered: true, testsPassed: true, reviewPassed: true, appVersion: '1.1.0' });
      assert.strictEqual(disabled.shouldPlay, false);
      assert.strictEqual(disabled.reason, 'DISABLED_BY_USER');

      const forced = gate.shouldPlay({ roundDelivered: false, testsPassed: false, reviewPassed: false, force: true });
      assert.strictEqual(forced.shouldPlay, true);
      assert.strictEqual(forced.reason, 'FORCED_REPLAY');

      // IPC 契约与 maybeOpenOutroWindow 门控拦截
      const ipc = makeMockIpcMain();
      outro.register(ipc, { gate });
      await ipc.invoke('outro:set-enabled', { enabled: true });
      const check = await ipc.invoke('outro:should-play', { roundDelivered: true, testsPassed: true, reviewPassed: true, appVersion: '1.2.0' });
      assert.strictEqual(check.shouldPlay, true);

      const blocked = outro.maybeOpenOutroWindow({ roundDelivered: true, testsPassed: false, reviewPassed: true }, { gate });
      assert.strictEqual(blocked.opened, false);
      assert.strictEqual(blocked.window, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('4. 前端产物完整性检查（离线字体、零 CDN、关键交互元素齐全）', () => {
    const fontsCss = fs.readFileSync(path.join(ROOT, 'ui', 'onboarding', 'fonts.css'), 'utf8');
    assert.ok((fontsCss.match(/@font-face/g) || []).length >= 3, '离线 fonts.css 含完整 @font-face');

    const onboardHtml = fs.readFileSync(onboarding.getOnboardingHtmlPath(), 'utf8');
    const onboardJs = fs.readFileSync(path.join(ROOT, 'ui', 'onboarding', 'onboarding.js'), 'utf8');
    assert.ok(onboardHtml.includes('贴上 API Key'), '引导页含贴 Key 步骤');
    assert.ok(onboardHtml.includes('选成员与默认档位'), '引导页含选成员步骤');
    assert.ok(onboardHtml.includes('建第一个项目'), '引导页含建第一个项目步骤');
    assert.ok(onboardHtml.includes('../logos.js'), '引导页复用 ui/logos.js');
    assert.ok(onboardJs.includes('3500'), '引导页入场动画定稿 3500ms');
    assert.ok(!/https?:\/\/[^\s"']*cdn/i.test(onboardHtml + onboardJs), '引导页零 CDN 依赖');

    const outroHtml = fs.readFileSync(outro.getOutroHtmlPath(), 'utf8');
    const outroJs = fs.readFileSync(path.join(ROOT, 'ui', 'outro', 'outro.js'), 'utf8');
    assert.ok(outroHtml.includes('../onboarding/fonts.css'), '交付动画复用离线字体');
    assert.ok(outroHtml.includes('../logos.js'), '交付动画复用 ui/logos.js');
    assert.ok(outroHtml.includes('id="skip"'), '交付动画支持跳过');
    assert.ok(outroHtml.includes('id="disable-btn"'), '交付动画支持关闭自动播放');
    assert.ok(outroJs.includes('markPlayed'), '交付动画播放/跳过后回写版本记录');
    assert.ok(!/https?:\/\/[^\s"']*cdn/i.test(outroHtml + outroJs), '交付动画零 CDN 依赖');
  });

  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${t.name}`);
      console.error(err && err.stack ? err.stack : err);
      failed++;
    }
  }
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  runTests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { runTests };
