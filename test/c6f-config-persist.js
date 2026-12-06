// C6F 专项测试：userData/config.json 首启复制、修改设置→真 Electron 重启持久化、写失败显式报错（不静默吞）与 electron-builder 锁版本核验。
// 直跑：node test/c6f-config-persist.js（内部自动拉起真 Electron 子进程测试重启落盘）
// 开头先加载 test/_isolate-env.js（规则 9：不读真实 .env），结尾打印 "N passed, M failed"。
require('./_isolate-env.js');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// ── Electron 子进程工作模式（由父进程通过 C6F_PHASE 驱动）──────────────────
if (process.versions && process.versions.electron && process.env.C6F_PHASE) {
  const { app, BrowserWindow } = require('electron');
  const phase = process.env.C6F_PHASE;
  const userDataDir = process.env.C6F_USER_DATA;
  assert.ok(userDataDir, '缺少 C6F_USER_DATA');
  app.setPath('userData', userDataDir);
  process.env.MY_AGENT_TEST_MODE = '1';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  app.whenReady().then(async () => {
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
      const ready = await wc.executeJavaScript(`Boolean(window.api && typeof window.api.reviewerSetCodeBuddyModel === 'function')`);
      if (ready) break;
      await sleep(50);
    }

    const cfgPath = path.join(userDataDir, 'config.json');

    if (phase === 'write') {
      assert.strictEqual(fs.existsSync(cfgPath), true, '首启应自动把自带 config.json 复制到 userData/config.json');
      const seeded = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.ok(Array.isArray(seeded.allowedDirs), '首启复制的 config.json 应保留 allowedDirs');

      const resCb = await wc.executeJavaScript(`window.api.reviewerSetCodeBuddyModel('glm-5.3')`);
      assert.strictEqual(resCb && resCb.ok, true, '写 CodeBuddy 模型应成功: ' + JSON.stringify(resCb));
      assert.strictEqual(resCb.codebuddyModel, 'glm-5.3');

      const resZp = await wc.executeJavaScript(`window.api.reviewerSetZhipuModel('glm-4-flash-250414')`);
      assert.strictEqual(resZp && resZp.ok, true, '写智谱模型应成功: ' + JSON.stringify(resZp));
      assert.strictEqual(resZp.zhipuModel, 'glm-4-flash-250414');

      const persisted = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.strictEqual(persisted.reviewers.codebuddyModel, 'glm-5.3');
      assert.strictEqual(persisted.reviewers.zhipuModel, 'glm-4-flash-250414');
      console.log('C6F_PHASE_OK:write');
      app.exit(0);
      return;
    }

    if (phase === 'verify_restart') {
      const status = await wc.executeJavaScript(`window.api.reviewerGetStatus({ force: false })`);
      assert.strictEqual(status && status.ok, true);
      assert.strictEqual(status.codebuddyModel, 'glm-5.3', '重启后 CodeBuddy 模型应保持 glm-5.3，实际 ' + status.codebuddyModel);
      assert.strictEqual(status.zhipuModel, 'glm-4-flash-250414', '重启后智谱模型应保持 glm-4-flash-250414，实际 ' + status.zhipuModel);
      console.log('C6F_PHASE_OK:verify_restart');
      app.exit(0);
      return;
    }

    if (phase === 'verify_write_error') {
      const resCb = await wc.executeJavaScript(`window.api.reviewerSetCodeBuddyModel('kimi-k3.1-pro')`);
      assert.strictEqual(resCb && resCb.ok, false, '只读 config.json 写入失败必须返回 ok:false');
      assert.strictEqual(resCb.error, 'CONFIG_WRITE_FAILED', '错误码应为 CONFIG_WRITE_FAILED，实际 ' + JSON.stringify(resCb));
      assert.ok(typeof resCb.detail === 'string' && resCb.detail.includes('保存配置文件失败'), '应返回明确中文失败详情');

      const resZp = await wc.executeJavaScript(`window.api.reviewerSetZhipuModel('glm-4.7-flash')`);
      assert.strictEqual(resZp && resZp.ok, false, '只读 config.json 写智谱模型失败必须返回 ok:false');
      assert.strictEqual(resZp.error, 'CONFIG_WRITE_FAILED');

      // 写入失败后内存值不得被错误改写
      const st = await wc.executeJavaScript(`window.api.reviewerGetStatus({ force: false })`);
      assert.strictEqual(st.codebuddyModel, 'glm-5.3', '写失败后内存 CodeBuddy 模型不应被静默篡改');
      assert.strictEqual(st.zhipuModel, 'glm-4-flash-250414', '写失败后内存智谱模型不应被静默篡改');
      console.log('C6F_PHASE_OK:verify_write_error');
      app.exit(0);
      return;
    }

    throw new Error('未知 C6F_PHASE: ' + phase);
  }).catch((err) => {
    console.error('C6F Electron 子进程异常：', err);
    app.exit(1);
  });

  require('../main.js');
  return;
}

// ── Node 协调器：执行静态断言 + 串行拉起 3 个真 Electron 子进程 ──────────────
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

function runElectronPhase(phase, userDataDir) {
  const electronBin = path.join(ROOT, 'node_modules', '.bin', 'electron');
  const env = { ...process.env, C6F_PHASE: phase, C6F_USER_DATA: userDataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(electronBin, [__filename], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 60000,
  });
  return r;
}

async function main() {
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c6f-ud-'));
  const repoConfigPath = path.join(ROOT, 'config.json');
  const repoConfigBefore = fs.readFileSync(repoConfigPath, 'utf8');
  const userConfigPath = path.join(tmpUserData, 'config.json');

  try {
    await test('C6F-1 electron-builder@26.0.12 已锁入 package.json 与 package-lock.json，且 main.js 使用 userData/config.json', async () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
      assert.strictEqual(pkg.devDependencies['electron-builder'], '26.0.12');
      assert.strictEqual(lock.packages[''].devDependencies['electron-builder'], '26.0.12');
      assert.strictEqual(lock.packages['node_modules/electron-builder'].version, '26.0.12');

      const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
      assert.ok(mainSrc.includes("const APP_CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');"), 'APP_CONFIG_PATH 必须指向 userData/config.json');
      assert.strictEqual(mainSrc.includes("const APP_CONFIG_PATH = path.join(__dirname, 'config.json');"), false, '不得再将 APP_CONFIG_PATH 指向 __dirname/config.json');
    });

    await test('C6F-2 真 Electron 首次启动：自动复制自带 config.json 到 userData，修改设置后写入 userData 且不改仓库 config.json', async () => {
      assert.strictEqual(fs.existsSync(userConfigPath), false, '首启前 userData/config.json 尚不存在');
      const r = runElectronPhase('write', tmpUserData);
      assert.strictEqual(r.status, 0, `write 子进程失败（code=${r.status}）：\nstdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.ok(r.stdout.includes('C6F_PHASE_OK:write'));
      assert.strictEqual(fs.existsSync(userConfigPath), true, '首启后 userData/config.json 应已存在');
      assert.strictEqual(fs.readFileSync(repoConfigPath, 'utf8'), repoConfigBefore, '仓库自带 config.json 绝不能被修改');
    });

    await test('C6F-3 真 Electron 重启：新进程启动后仍读到之前保存的 CodeBuddy 与智谱模型设置', async () => {
      const r = runElectronPhase('verify_restart', tmpUserData);
      assert.strictEqual(r.status, 0, `verify_restart 子进程失败（code=${r.status}）：\nstdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.ok(r.stdout.includes('C6F_PHASE_OK:verify_restart'));
    });

    await test('C6F-4 写失败显式报错不静默吞：userData/config.json 只读时返回 CONFIG_WRITE_FAILED 且 stderr 打印错误、内存不误改', async () => {
      fs.chmodSync(userConfigPath, 0o444);
      try {
        const r = runElectronPhase('verify_write_error', tmpUserData);
        assert.strictEqual(r.status, 0, `verify_write_error 子进程失败（code=${r.status}）：\nstdout=${r.stdout}\nstderr=${r.stderr}`);
        assert.ok(r.stdout.includes('C6F_PHASE_OK:verify_write_error'));
        assert.ok(r.stderr.includes('[config]') && r.stderr.includes('保存配置文件失败'), '写失败必须在 stderr 报出明确错误，不许静默吞');
      } finally {
        try { fs.chmodSync(userConfigPath, 0o644); } catch (_) {}
      }
    });
  } finally {
    try { fs.chmodSync(userConfigPath, 0o644); } catch (_) {}
    try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { main };
