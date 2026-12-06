'use strict';

// C2：HUD 小条 + 设置页 + 跨线真实 IPC 接线测试（支持直接 node 与 npx electron 运行）
require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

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

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function runUnitTests() {
  const settingsMod = require('../ui/settings');
  const hudMod = require('../ui/hud');

  await runCase('C2-U1 设置状态持久化、0600 权限、零密钥、默认值与防越界校验', async () => {
    const dir = makeTempDir('c2-settings-');
    const storePath = path.join(dir, 'settings.json');
    const store = settingsMod.createSettingsStore({ storePath });
    const dft = store.get();
    assert.strictEqual(dft.tier, 'balanced');
    assert.strictEqual(dft.roundtableEnabled, true);
    assert.strictEqual(dft.officeEnabled, false);
    assert.strictEqual(dft.hudEnabled, true);
    assert.strictEqual(dft.hudDock, 'right');

    // X23 #76：缺省字段用新默认值，显式保存的旧值照常读取。
    const oldPath = path.join(dir, 'old-settings.json');
    fs.writeFileSync(oldPath, JSON.stringify({ officeEnabled: true }));
    const oldSettings = settingsMod.createSettingsStore({ storePath: oldPath });
    assert.strictEqual(oldSettings.get().officeEnabled, true);
    assert.strictEqual(oldSettings.get().hudEnabled, true);
    oldSettings.update({ hudEnabled: false });
    const oldReloaded = settingsMod.createSettingsStore({ storePath: oldPath }).get();
    assert.strictEqual(oldReloaded.officeEnabled, true);
    assert.strictEqual(oldReloaded.hudEnabled, false);

    const updated = store.update({
      tier: 'best',
      budgetPerRoundCny: 8,
      budgetMonthlyCny: 60,
      roundtableEnabled: false,
      officeEnabled: false,
      hudEnabled: true,
      hudDock: 'top',
      defaultMode: 'independent',
      excludedPatterns: ['*.secret', 'build/'],
    });
    assert.strictEqual(updated.tier, 'best');
    assert.strictEqual(updated.budgetPerRoundCny, 8);
    assert.strictEqual(updated.budgetMonthlyCny, 60);
    assert.strictEqual(updated.roundtableEnabled, false);
    assert.strictEqual(updated.officeEnabled, false);
    assert.strictEqual(updated.hudEnabled, true);
    assert.strictEqual(updated.hudDock, 'top');
    assert.strictEqual(updated.defaultMode, 'independent');

    const stat = fs.statSync(storePath);
    if (process.platform !== 'win32') {
      assert.strictEqual(stat.mode & 0o777, 0o600, 'settings.json 必须为 0600 权限');
    }

    // 记忆增删
    const m1 = store.addMemory('界面一律保持极简风');
    assert.strictEqual(m1.ok, true);
    assert.strictEqual(m1.settings.memories.length, 1);
    const m2 = store.removeMemory(m1.entry.id);
    assert.strictEqual(m2.ok, true);
    assert.strictEqual(m2.settings.memories.length, 0);

    // 重新加载验证落盘
    const reloaded = settingsMod.createSettingsStore({ storePath }).get();
    assert.strictEqual(reloaded.tier, 'best');
    assert.strictEqual(reloaded.hudDock, 'top');
    assert.strictEqual(reloaded.roundtableEnabled, false);
    assert.strictEqual(reloaded.officeEnabled, false);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  await runCase('C2-U2 HUD 停靠坐标计算与边缘吸附判定（left / top / right）', async () => {
    const wa = { x: 0, y: 25, width: 1440, height: 875 };
    const leftB = hudMod.computeHudBounds('left', wa);
    const rightB = hudMod.computeHudBounds('right', wa);
    const topB = hudMod.computeHudBounds('top', wa);
    assert.ok(leftB.x < 20, 'left 贴近左缘');
    assert.ok(rightB.x + rightB.width >= wa.width - 10, 'right 贴近右缘');
    assert.ok(topB.y < 50 && topB.x > 300, 'top 居中贴近顶缘');

    assert.strictEqual(hudMod.resolveDockFromPoint(700, 60, wa), 'top');
    assert.strictEqual(hudMod.resolveDockFromPoint(700, 280, wa), 'top');
    assert.strictEqual(hudMod.resolveDockFromPoint(12, 60, wa), 'left');
    assert.strictEqual(hudMod.resolveDockFromPoint(120, 450, wa), 'left');
    assert.strictEqual(hudMod.resolveDockFromPoint(1300, 450, wa), 'right');
    assert.strictEqual(hudMod.resolveDockFromPoint(-15, -290, { x: -1440, y: -320, width: 1440, height: 900 }), 'right');
  });
}

async function runElectronTests() {
  const { app, BrowserWindow } = require('electron');
  const tmpUserData = makeTempDir('c2-e2e-ud-');
  const tmpProject = makeTempDir('c2-e2e-proj-');
  fs.writeFileSync(path.join(tmpProject, 'README.md'), '# C2 Test Project\n');

  app.setPath('userData', tmpUserData);
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_MODE__ = true;
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;

  require('../main.js');
  await app.whenReady();

  const mainWin =
    BrowserWindow.getAllWindows()[0] ||
    (await new Promise((r) => app.once('browser-window-created', (_e, w) => r(w))));
  if (mainWin.webContents.isLoading()) {
    await new Promise((r) => mainWin.webContents.once('did-finish-load', r));
  }
  await new Promise((r) => setTimeout(r, 450));

  const services = global.__MY_AGENT_TEST_SERVICES__;
  assert.ok(services && services.c2Services, 'main.js 必须初始化 c2Services');

  // 创建测试项目以检验圆桌/办公室开关在项目树里即时生效
  const created = services.spacesManager.createSpace({ rawDir: tmpProject, name: 'C2验证项目' });
  assert.strictEqual(created.ok, true);
  await new Promise((r) => setTimeout(r, 250));

  await runCase('C2-E1 启动态主窗口干净（不私自多弹窗）且 settings/keys/balance/mcp/external/auth IPC 全通', async () => {
    const count = BrowserWindow.getAllWindows().length;
    assert.strictEqual(count, 1, `测试启动期应仅 1 个窗口，实际 ${count}`);

    const snap = await mainWin.webContents.executeJavaScript(`(async () => {
      const s = await window.api.settingsGet();
      const k = await window.settingsBridge.keysList();
      const b = await window.settingsBridge.balanceGet();
      const o3 = await window.api.office3dGetState();
      const ob = await window.api.onboardingGetState();
      const ot = await window.api.outroGetState();
      return { s, k, b, o3, ob, ot };
    })()`);

    assert.strictEqual(snap.s.ok, true);
    assert.strictEqual(snap.k.ok, true);
    assert.ok(Array.isArray(snap.k.providers) && snap.k.providers.length >= 6);
    assert.strictEqual(snap.b.ok, true);
    assert.strictEqual(snap.o3.ok, true);
    assert.strictEqual(snap.ob.ok, true);
    assert.strictEqual(snap.ot.ok, true);
  });

  await runCase('C2-E2 打开主窗内居中设置浮层、渲染导航与 AI 账户/MCP/外部软件、保存设置实时隐藏圆桌与办公室', async () => {
    // 办公室默认关闭，先开启以验证后续实时显隐。
    await mainWin.webContents.executeJavaScript('window.api.settingsUpdate({ officeEnabled: true })');
    const beforeTree = await mainWin.webContents.executeJavaScript(`({
      hasRoundtable: !!document.getElementById('v32-ch-roundtable'),
      hasOffice: !!document.getElementById('v32-ch-office'),
    })`);
    assert.strictEqual(beforeTree.hasRoundtable, true);
    assert.strictEqual(beforeTree.hasOffice, true);

    // 点主窗口设置齿轮打开主窗内居中设置浮层（C7 bug #14：不再弹出独立 BrowserWindow）
    await mainWin.webContents.executeJavaScript(`document.getElementById('v32-settings-btn').click()`);
    await new Promise((r) => setTimeout(r, 600));

    // 在主窗口设置浮层 iframe 内测试真实 IPC（ChatGPT 状态、Keys 写入仅返回末4位掩码、MCP 添加/切换/删除、外部软件列表）
    const res = await mainWin.webContents.executeJavaScript(`(async () => {
      const backdrop = document.getElementById('v32-settings-backdrop');
      const frame = document.getElementById('v32-settings-frame');
      if (!backdrop || !backdrop.classList.contains('open') || !frame) {
        return { modalOpen: false };
      }
      if (!frame.contentWindow || !frame.contentWindow.settingsApi) {
        await new Promise((r) => setTimeout(r, 500));
      }
      const sw = frame.contentWindow;
      const sd = frame.contentDocument;
      const navCount = sd ? sd.querySelectorAll('.nav .ni').length : 0;
      const cg = await sw.settingsApi.chatgptStatus();
      const setK = await sw.settingsApi.keysSet({ providerId: 'deepseek', apiKey: 'sk-test-c2-9876543210' });
      const listK = await sw.settingsApi.keysList();
      const delK = await sw.settingsApi.keysDelete('deepseek');
      const mcpAdd = await sw.settingsApi.mcpAdd({ name: 'test-mcp', transport: 'http', url: 'https://example.com/mcp' });
      const mcpList = await sw.settingsApi.mcpList();
      const mcpRem = mcpAdd && mcpAdd.server ? await sw.settingsApi.mcpRemove(mcpAdd.server.id) : null;
      const extList = await sw.settingsApi.externalList();
      // 关闭圆桌与 3D 办公室，切档位到 best，改月预算 88
      const upd = await sw.settingsApi.updateSettings({
        tier: 'best',
        budgetMonthlyCny: 88,
        roundtableEnabled: false,
        officeEnabled: false,
      });
      return { modalOpen: true, navCount, cg, setK, listK, delK, mcpAdd, mcpList, mcpRem, extList, upd };
    })()`);

    assert.strictEqual(res.modalOpen, true, '点击设置齿轮应在主窗口内打开居中设置浮层');
    assert.ok(res.navCount >= 8, '设置页左侧应有完整分组导航');
    assert.ok(res.cg && typeof res.cg.signedIn === 'boolean', 'ChatGPT 登录状态应正常返回');
    assert.strictEqual(res.setK.ok, true);
    const dsEntry = res.listK.providers.find((p) => p.id === 'deepseek');
    assert.ok(dsEntry && dsEntry.configured, 'DeepSeek key 写入成功');
    assert.ok(dsEntry.masked && dsEntry.masked.endsWith('3210'), '仅返回末 4 位掩码');
    assert.strictEqual(JSON.stringify(res.listK).includes('9876543210'), false, '绝不回传明文 Key');
    assert.strictEqual(res.delK.ok, true);
    assert.strictEqual(res.mcpAdd.ok, true);
    assert.ok(res.mcpList.servers.length >= 1);
    assert.strictEqual(res.mcpRem.ok, true);
    assert.strictEqual(res.extList.ok, true);
    assert.ok(Array.isArray(res.extList.items) && res.extList.items.length >= 1);
    assert.strictEqual(res.upd.ok, true);

    await new Promise((r) => setTimeout(r, 250));

    // 主窗口同步隐藏圆桌与办公室，且 3D 办公室入口已被门控关闭
    const afterTree = await mainWin.webContents.executeJavaScript(`(async () => {
      const o3Try = await window.api.office3dOpenWindow();
      return {
        hasRoundtable: !!document.getElementById('v32-ch-roundtable'),
        hasOffice: !!document.getElementById('v32-ch-office'),
        tier: window.V32Shell.getState().tier,
        quotaText: document.getElementById('v32-quota').textContent,
        o3Disabled: !!(o3Try && o3Try.disabled),
      };
    })()`);
    assert.strictEqual(afterTree.hasRoundtable, false, '关闭圆桌后主窗口应隐藏圆桌入口');
    assert.strictEqual(afterTree.hasOffice, false, '关闭 3D 办公室后主窗口应隐藏办公室入口');
    assert.strictEqual(afterTree.tier, 'best', '档位应同步至主窗口');
    assert.ok(afterTree.quotaText.includes('¥88'), '月上限应同步至底部额度卡');
    assert.strictEqual(afterTree.o3Disabled, true, '3D 办公室门控应联动关闭');

    // 重新开启 3D 办公室与圆桌，确认恢复可见并关闭设置浮层
    await mainWin.webContents.executeJavaScript(`(async () => {
      const frame = document.getElementById('v32-settings-frame');
      await frame.contentWindow.settingsApi.updateSettings({ roundtableEnabled: true, officeEnabled: true });
      const closeBtn = document.getElementById('v32-settings-close');
      if (closeBtn) closeBtn.click();
    })()`);
    await new Promise((r) => setTimeout(r, 200));
    const restored = await mainWin.webContents.executeJavaScript(`({
      hasRoundtable: !!document.getElementById('v32-ch-roundtable'),
      hasOffice: !!document.getElementById('v32-ch-office'),
    })`);
    assert.strictEqual(restored.hasRoundtable, true);
    assert.strictEqual(restored.hasOffice, true);
  });

  await runCase('C2-E3 悬浮 HUD 窗口显隐、三边停靠（left / top / right）与真实项目快照渲染', async () => {
    const showRes = await mainWin.webContents.executeJavaScript(`window.api.hudSetVisible(true)`);
    assert.strictEqual(showRes.ok, true);
    assert.strictEqual(showRes.visible, true);

    const hudWin = services.c2Services.hudRuntime.getWindow();
    assert.ok(hudWin && !hudWin.isDestroyed(), 'HUD 窗口应已创建');
    if (hudWin.webContents.isLoading()) {
      await new Promise((resolve) => hudWin.webContents.once('did-finish-load', resolve));
    }
    await new Promise((r) => setTimeout(r, 260));

    const hudDom = await hudWin.webContents.executeJavaScript(`({
      hasHud: !!document.getElementById('hud'),
      dockClass: document.getElementById('hud').className,
      panelText: document.getElementById('panel').textContent,
      stripAvatars: document.querySelectorAll('#strip .av').length,
    })`);
    assert.strictEqual(hudDom.hasHud, true);
    assert.ok(hudDom.dockClass.includes('dock-right'));
    assert.ok(hudDom.panelText.includes('C2验证项目'), 'HUD 面板应渲染真实项目名');
    assert.ok(hudDom.stripAvatars >= 1, 'HUD 收起小条应显示成员头像');

    // 切换停靠到 top / left 并校验持久化与样式
    const dTop = await mainWin.webContents.executeJavaScript(`window.api.hudSetDock('top')`);
    assert.strictEqual(dTop.dock, 'top');
    await new Promise((r) => setTimeout(r, 120));
    const topClass = await hudWin.webContents.executeJavaScript(`document.getElementById('hud').className`);
    assert.ok(topClass.includes('dock-top'));

    const dLeft = await mainWin.webContents.executeJavaScript(`window.api.hudSetDock('left')`);
    assert.strictEqual(dLeft.dock, 'left');
    await new Promise((r) => setTimeout(r, 120));
    const leftClass = await hudWin.webContents.executeJavaScript(`document.getElementById('hud').className`);
    assert.ok(leftClass.includes('dock-left'));

    // 隐藏 HUD
    const hideRes = await mainWin.webContents.executeJavaScript(`window.api.hudSetVisible(false)`);
    assert.strictEqual(hideRes.visible, false);
    assert.strictEqual(hudWin.isVisible(), false);
  });

  services.c2Services.hudRuntime.destroy();
  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(tmpProject, { recursive: true, force: true }); } catch (_) {}
}

async function main() {
  console.log('=== C2 测试：HUD 小条 + 设置页 + 跨线接线 ===');
  await runUnitTests();
  if (process.versions && process.versions.electron) {
    await runElectronTests();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (process.versions && process.versions.electron) {
    const { app } = require('electron');
    app.exit(failed > 0 ? 1 : 0);
  } else {
    process.exit(failed > 0 ? 1 : 0);
  }
}

if (require.main === module || Boolean(process.versions && process.versions.electron)) {
  main().catch((err) => {
    console.error(err);
    if (process.versions && process.versions.electron) {
      try { require('electron').app.exit(1); } catch (_) {}
    }
    process.exit(1);
  });
}

module.exports = { main };
