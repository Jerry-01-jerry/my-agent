// C1F 去掉单独负责人窗口专项测试（真 Electron 加载真 main.js / preload.js / index.html / ui/*）：
//   npx electron test/c1f-single-leader.js
// 开头先加载 test/_isolate-env.js（规则 9：不读真实 .env），结尾打印 "N passed, M failed"。
require('./_isolate-env.js');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
const ROOT = path.resolve(__dirname, '..');

async function runStaticChecks() {
  await test('C1F-S1 leader.html 参考文件保留未删，且 main.js leader:openWindow 不再建窗', async () => {
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'leader.html')), true, 'leader.html 必须保留作参考不删');
    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const handlerMatch = mainSrc.match(/ipcMain\.handle\('leader:openWindow'[\s\S]*?\n\}\);/);
    assert.ok(handlerMatch, 'main.js 应保留 leader:openWindow handler 以兼容旧调用');
    assert.strictEqual(handlerMatch[0].includes('new BrowserWindow'), false, 'leader:openWindow 不得新建 BrowserWindow');
    assert.ok(handlerMatch[0].includes('focusMainWindowInlineLeader'), 'leader:openWindow 应通知主窗口切内嵌负责人私聊');
  });
}

async function runElectronSuite() {
  const { app, BrowserWindow } = require('electron');
  const TEST_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c1f-ud-'));
  app.setPath('userData', TEST_USER_DATA);
  process.env.MY_AGENT_TEST_MODE = '1';

  const tempDirs = [];
  const makeTempDir = (prefix) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  };

  function finish() {
    for (const d of tempDirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
    }
    try { fs.rmSync(TEST_USER_DATA, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${passed} passed, ${failed} failed`);
    app.exit(failed ? 1 : 0);
  }

  app.whenReady().then(async () => {
    await runStaticChecks();

    // 等主窗口加载完成
    let win = null;
    for (let i = 0; i < 120; i++) {
      win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
      if (win) break;
      await sleep(50);
    }
    assert.ok(win, '主窗口应已创建');
    const wc = win.webContents;
    if (wc.isLoading()) {
      await new Promise((r) => wc.once('did-finish-load', r));
    }
    for (let i = 0; i < 100; i++) {
      const ready = await wc.executeJavaScript(`Boolean(window.V32Shell && window.UiLeaderInline && document.getElementById('v32-side'))`);
      if (ready) break;
      await sleep(50);
    }
    const js = (code) => wc.executeJavaScript(code);

    const assertSingleWindowInlineLeader = async (label) => {
      assert.strictEqual(BrowserWindow.getAllWindows().length, 1, `${label}：窗口数必须始终为 1`);
      const st = await js(`({
        activeView: window.V32Shell.getState().activeView,
        leaderVisible: getComputedStyle(document.getElementById('leader-log')).display !== 'none',
        groupHidden: getComputedStyle(document.getElementById('group-log')).display === 'none',
        logHidden: getComputedStyle(document.getElementById('log')).display === 'none',
        hdTitle: document.getElementById('v32-hd-title').textContent.trim(),
      })`);
      assert.strictEqual(st.activeView, 'leader', `${label}：activeView 应切到 leader`);
      assert.strictEqual(st.leaderVisible, true, `${label}：#leader-log 应可见`);
      assert.strictEqual(st.groupHidden, true, `${label}：#group-log 应隐藏`);
      assert.strictEqual(st.logHidden, true, `${label}：#log 应隐藏`);
      assert.ok(st.hdTitle.includes('负责人'), `${label}：顶栏标题应包含负责人，实际 ${st.hdTitle}`);
    };

    const backToMainGroup = async () => {
      await js(`window.V32Shell.enterMainGroup(); true`);
      await sleep(120);
      assert.strictEqual(await js(`window.V32Shell.getState().activeView`), 'chat');
    };

    // 先在闲聊态验证旧入口不开第二窗
    await test('C1F-1 闲聊态：点击旧 #open-leader 与调 window.api.openLeaderWindow 均不开第二窗', async () => {
      await js(`document.getElementById('open-leader').click(); true`);
      await sleep(150);
      await assertSingleWindowInlineLeader('闲聊态 #open-leader');

      await backToMainGroup();
      const res = await js(`window.api.openLeaderWindow({ source: 'test-casual-ipc' })`);
      await sleep(150);
      assert.strictEqual(res && res.ok, true);
      assert.strictEqual(res && res.inline, true);
      await assertSingleWindowInlineLeader('闲聊态 openLeaderWindow IPC');
    });

    // 新建一个真实项目群，覆盖项目群里的所有入口
    const projDir = makeTempDir('c1f-proj-');
    fs.writeFileSync(path.join(projDir, 'README.md'), '# C1F 单窗口验证项目\n');
    global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: projDir });
    await js(`document.getElementById('v32-add-project').click(); true`);
    await sleep(450);
    delete global.__TEST_CHOOSE_FOLDER_HOOK__;
    assert.strictEqual(await js(`currentSpaceId !== 'casual'`), true, '应已切到新项目群');

    await test('C1F-2 项目群入口①：旧 #open-leader 按钮（index.html）切内嵌负责人私聊且窗口数=1', async () => {
      await backToMainGroup();
      await js(`document.getElementById('open-leader').click(); true`);
      await sleep(150);
      await assertSingleWindowInlineLeader('#open-leader 按钮');
    });

    await test('C1F-3 项目群入口②：旧 IPC window.api.openLeaderWindow() 通知主窗切私聊且窗口数=1', async () => {
      await backToMainGroup();
      const res = await js(`window.api.openLeaderWindow({ source: 'test-proj-ipc' })`);
      await sleep(150);
      assert.strictEqual(res && res.ok, true);
      assert.strictEqual(res && res.inline, true);
      await assertSingleWindowInlineLeader('leader:openWindow IPC');
    });

    await test('C1F-4 项目群入口③：左侧项目树 #v32-dm-leader 行切内嵌负责人私聊且窗口数=1', async () => {
      await backToMainGroup();
      await js(`document.getElementById('v32-dm-leader').click(); true`);
      await sleep(150);
      await assertSingleWindowInlineLeader('#v32-dm-leader 行');
    });

    await test('C1F-5 项目群入口④：输入框「出计划」按钮 #v32-plan-btn 切内嵌负责人私聊且窗口数=1', async () => {
      await backToMainGroup();
      await js(`document.getElementById('box').value = ''; document.getElementById('v32-plan-btn').click(); true`);
      await sleep(150);
      await assertSingleWindowInlineLeader('#v32-plan-btn');
    });

    await test('C1F-6 项目群入口⑤：顶栏进度胶囊 #v32-hd-step-pill 切内嵌负责人私聊且窗口数=1', async () => {
      await backToMainGroup();
      await js(`document.getElementById('v32-hd-step-pill').click(); true`);
      await sleep(150);
      await assertSingleWindowInlineLeader('#v32-hd-step-pill');
    });

    await test('C1F-7 项目群入口⑥：模式菜单「负责人私聊」与 ⋯ 菜单「打开负责人私聊」均切私聊且窗口数=1', async () => {
      await backToMainGroup();
      await js(`document.getElementById('v32-mode-btn').click(); true`);
      await sleep(100);
      const modeClicked = await js(`(() => {
        const btn = [...document.querySelectorAll('#v32-popover .v32-pop-item')].find((b) => b.textContent.includes('负责人私聊'));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.strictEqual(modeClicked, true, '模式菜单应包含「负责人私聊」');
      await sleep(150);
      await assertSingleWindowInlineLeader('模式菜单「负责人私聊」');

      await backToMainGroup();
      await js(`document.getElementById('v32-more-btn').click(); true`);
      await sleep(100);
      const moreClicked = await js(`(() => {
        const btn = [...document.querySelectorAll('#v32-popover .v32-pop-item')].find((b) => b.textContent.includes('打开负责人私聊'));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.strictEqual(moreClicked, true, '⋯ 菜单应包含「打开负责人私聊」');
      await sleep(150);
      await assertSingleWindowInlineLeader('⋯ 菜单「打开负责人私聊」');
    });

    await test('C1F-8 快捷键入口：Cmd/Ctrl+Shift+L 切内嵌负责人私聊且窗口数=1', async () => {
      await backToMainGroup();
      await js(`(() => {
        const ev = new KeyboardEvent('keydown', { key: 'L', metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(ev);
        return true;
      })()`);
      await sleep(150);
      await assertSingleWindowInlineLeader('Cmd+Shift+L 快捷键');
    });

    await test('C1F-9 连续多次触发所有入口后 BrowserWindow.getAllWindows().length 仍严格为 1', async () => {
      for (let i = 0; i < 3; i++) {
        await js(`document.getElementById('open-leader').click(); true`);
        await js(`window.api.openLeaderWindow()`);
        await js(`document.getElementById('v32-dm-leader').click(); true`);
      }
      await sleep(150);
      assert.strictEqual(BrowserWindow.getAllWindows().length, 1, '连续触发所有入口后仍只能有 1 个主窗口');
    });

    finish();
  }).catch((err) => {
    console.error('C1F 测试脚本异常：', err);
    app.exit(2);
  });

  require('../main.js');
}

if (require.main === module || Boolean(process.versions && process.versions.electron)) {
  if (process.versions && process.versions.electron) {
    runElectronSuite();
  } else {
    runStaticChecks().then(() => {
      console.log(`\n${passed} passed, ${failed} failed`);
      process.exit(failed ? 1 : 0);
    });
  }
}
