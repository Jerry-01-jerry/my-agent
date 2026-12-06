'use strict';
// X5 重启恢复 + 界面传图（主群 + 成员私聊）测试：
//   node test/x5-restart-images.js                                    （纯 Node 单元测试）
//   env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/x5-restart-images.js （加真 Electron 窗口端到端 + 2 张截图）
// 截图目录：X5_SHOT_DIR（默认 docs/x5-assets）。全部用桩数据，不做任何花钱的真模型调用。
if (require.main === module || Boolean(process.versions && process.versions.electron)) require('./_isolate-env.js');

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

const flush = (ms = 80) => new Promise((r) => setTimeout(r, ms));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// 最小有效 1x1 彩色 PNG（亮蓝 / 暖橙），供渲染层 <img> 真实显示缩略图与魔数校验
const BLUE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==';
const ORANGE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const MIN_JPEG_BUF = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const MIN_WEBP_BUF = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x20, 0x0e, 0x00, 0x00, 0x00, 0x30, 0x01, 0x00, 0x9d,
  0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

function makeStubResume(over = {}) {
  return {
    version: 1,
    writer: 'api-writer',
    taskId: 'T-nav',
    runId: 'run-prev-x5',
    taskTitle: '把首页导航栏改成响应式',
    taskGoal: '把首页导航栏改成响应式并兼容手机端',
    testCommand: 'npm test',
    stopCode: 'MAX_TOTAL_TOKENS',
    stopDetail: 'token 超过上限',
    stoppedAt: Date.now() - 120000,
    attempts: 1,
    budgetYuan: 2.0,
    spent: { tokens: 120400, yuan: 0.42, turns: 8, toolCalls: 11 },
    done: ['完成待办：新建响应式样式变量', '已改文件：src/nav.css'],
    remaining: ['待办：补齐移动端折叠菜单', '验证命令还没跑到退出码 0：npm test'],
    filesChanged: ['src/nav.css', 'src/nav.js'],
    ...over,
  };
}

async function runNodeTests(testFn = runCase) {
  const { scanUnfinishedTasksOnRestart } = require('../ui/restart-recovery');
  const { createRecoveryStore } = require('../project/role-recovery');
  const c4 = require('../ui/c4-cards');
  const imgMod = require('../ui/image-attachments');

  await testFn('X5-U1 重启扫描：扫描副本里的 .my-agent-resume.json 并对 role-recovery.json 运行 reconcileOnRestart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x5-rec-'));
    try {
      const projDir = path.join(tmpDir, 'demo-proj');
      const sandboxDir = path.join(projDir, '.my-agent', 'sandboxes', 'run-prev-x5');
      fs.mkdirSync(sandboxDir, { recursive: true });
      fs.writeFileSync(path.join(sandboxDir, '.my-agent-resume.json'), JSON.stringify(makeStubResume(), null, 2), 'utf8');

      // 写入含在途调用的 role-recovery 账本（与 project/role-recovery.js 落盘结构一致）
      const recStorePath = path.join(projDir, '.my-agent', 'role-recovery.json');
      fs.writeFileSync(recStorePath, JSON.stringify({
        version: 1,
        issues: {},
        processedEvents: {},
        sentCalls: {
          'call-inflight-1': { callId: 'call-inflight-1', status: 'sent', charged: false, doNotResend: false, updatedAt: Date.now() - 5000 },
        },
        cooldowns: {},
        revisedIssues: [],
      }, null, 2), 'utf8');

      // 放一个 node_modules 下的假 resume，验证扫描会跳过
      const nmDir = path.join(projDir, 'node_modules', 'fake-pkg');
      fs.mkdirSync(nmDir, { recursive: true });
      fs.writeFileSync(path.join(nmDir, '.my-agent-resume.json'), JSON.stringify(makeStubResume({ taskTitle: '不应被扫到' })), 'utf8');

      const map = scanUnfinishedTasksOnRestart({
        spaces: [
          { spaceId: 'casual', name: '闲聊', isCasual: true },
          { spaceId: 'sp-demo', name: '演示项目', isCasual: false, binding: { realPath: projDir } },
        ],
        userDataDir: tmpDir,
        createRecoveryStore,
      });

      assert.strictEqual(map.has('casual'), false);
      const items = map.get('sp-demo');
      assert.ok(Array.isArray(items) && items.length === 1, '应只扫到 1 条有效未完成任务');
      assert.strictEqual(items[0].type, 'restart_recovery');
      assert.strictEqual(items[0].taskTitle, '把首页导航栏改成响应式');
      assert.strictEqual(items[0].spentYuan, 0.42);
      assert.strictEqual(items[0].budgetYuan, 2.0);
      assert.strictEqual(items[0].resumable, true);
      assert.ok(items[0].reconcile && items[0].reconcile.inFlightCount === 1, 'reconcileOnRestart 应发现 1 条在途调用');

      // 验证 role-recovery.json 已被 reconcileOnRestart 标记为 doNotResend + charged
      const after = JSON.parse(fs.readFileSync(recStorePath, 'utf8'));
      const recCall = after.sentCalls && after.sentCalls['call-inflight-1'];
      assert.ok(recCall && recCall.doNotResend === true && recCall.charged === true, '在途调用必须记账并标 doNotResend');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await testFn('X5-U2 重启恢复卡文案：上次没做完：…，已花 ¥A。按钮为「接着做 / 先不管」，不露内部错误码', async () => {
    const model = c4.buildRestartRecoveryCardModel({
      id: 'rec-1',
      spaceId: 'sp-demo',
      taskId: 'T-nav',
      runId: 'run-prev-x5',
      taskTitle: '把首页导航栏改成响应式',
      spentYuan: 0.42,
      budgetYuan: 2.0,
      resumable: true,
      resume: makeStubResume(),
    });
    assert.strictEqual(model.kind, 'restart_recovery');
    assert.strictEqual(model.canResume, true);
    assert.ok(model.text.startsWith('上次没做完：把首页导航栏改成响应式，已花 ¥0.42。'), model.text);
    assert.strictEqual(model.approveLabel, '接着做');
    assert.strictEqual(model.rejectLabel, '先不管');
    assert.ok(!/MAX_TOTAL_TOKENS|WRITER_SPIN/.test(model.text), '不能露出内部错误码');

    const bubble = c4.summarizeEventToBubble({
      type: 'restart_recovery',
      id: 'rec-1',
      spaceId: 'sp-demo',
      taskTitle: '把首页导航栏改成响应式',
      spentYuan: 0.42,
      budgetYuan: 2.0,
      resumable: true,
      resume: makeStubResume(),
    });
    assert.strictEqual(bubble.type, 'restart_recovery');
    assert.strictEqual(bubble.pill, '上次未完成');
    assert.ok(bubble.resume && bubble.resume.kind === 'restart_recovery');
  });

  await testFn('X5-U3 图片校验与落盘：接受 PNG/JPG/WebP，拒绝非白名单格式、>5MB、>4 张，落到项目 .my-agent/attachments/', async () => {
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'x5-img-proj-'));
    try {
      const saved = imgMod.saveImagesToAttachments({
        projectRealPath: tmpProj,
        spaceId: 'sp-img',
        images: [
          { name: 'design.png', dataUrl: `data:image/png;base64,${BLUE_PNG_B64}` },
          { name: 'photo.jpg', dataUrl: `data:image/jpeg;base64,${MIN_JPEG_BUF.toString('base64')}` },
          { name: 'wireframe.webp', dataUrl: `data:image/webp;base64,${MIN_WEBP_BUF.toString('base64')}` },
        ],
      });
      assert.strictEqual(saved.ok, true);
      assert.strictEqual(saved.paths.length, 3);
      assert.strictEqual(saved.attachments.length, 3);
      for (const p of saved.paths) {
        assert.ok(p.startsWith(path.join(tmpProj, '.my-agent', 'attachments')), p);
        assert.ok(fs.existsSync(p), '落盘文件应真实存在：' + p);
      }

      // 拒绝 GIF
      const badFmt = imgMod.saveImagesToAttachments({
        projectRealPath: tmpProj,
        images: [{ name: 'anim.gif', dataUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' }],
      });
      assert.strictEqual(badFmt.ok, false);
      assert.strictEqual(badFmt.error, 'UNSUPPORTED_IMAGE_FORMAT');

      // 拒绝伪装 PNG 魔数的垃圾数据
      const spoofed = imgMod.saveImagesToAttachments({
        projectRealPath: tmpProj,
        images: [{ name: 'fake.png', dataUrl: 'data:image/png;base64,' + Buffer.from('not a real png file').toString('base64') }],
      });
      assert.strictEqual(spoofed.ok, false);
      assert.strictEqual(spoofed.error, 'UNSUPPORTED_IMAGE_FORMAT');

      // 拒绝 > 5MB
      const hugeBuf = Buffer.concat([Buffer.from(BLUE_PNG_B64, 'base64'), Buffer.alloc(5 * 1024 * 1024 + 64, 0x01)]);
      const tooBig = imgMod.saveImagesToAttachments({
        projectRealPath: tmpProj,
        images: [{ name: 'huge.png', base64: hugeBuf.toString('base64') }],
      });
      assert.strictEqual(tooBig.ok, false);
      assert.strictEqual(tooBig.error, 'IMAGE_TOO_LARGE');

      // 拒绝 > 4 张
      const tooMany = imgMod.saveImagesToAttachments({
        projectRealPath: tmpProj,
        images: Array.from({ length: 5 }, (_, i) => ({ name: `p${i}.png`, dataUrl: `data:image/png;base64,${BLUE_PNG_B64}` })),
      });
      assert.strictEqual(tooMany.ok, false);
      assert.strictEqual(tooMany.error, 'TOO_MANY_IMAGES');
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  });

  await testFn('X5-U4 静态接线检查：main.js / preload.js / ui/leader-inline.js / ui/shell.js', async () => {
    const main = read('main.js');
    assert.ok(main.includes("ipcMain.handle('leader:getRestartRecovery'"));
    assert.ok(main.includes("ipcMain.handle('leader:dismissRestartRecovery'"));
    assert.ok(main.includes("ipcMain.handle('attachments:pickImages'"));
    assert.ok(main.includes("ipcMain.handle('attachments:saveImages'"));
    assert.ok(main.includes('scanRestartRecovery({ push: true })'));
    const preload = read('preload.js');
    assert.ok(preload.includes('leaderGetRestartRecovery'));
    assert.ok(preload.includes('leaderDismissRestartRecovery'));
    assert.ok(preload.includes('onRestartRecovery'));
    assert.ok(preload.includes('attachmentsPickImages'));
    assert.ok(preload.includes('attachmentsSaveImages'));
    assert.ok(preload.includes('attachmentsStageNextSend'));
    const inline = read('ui/leader-inline.js');
    assert.ok(inline.includes('onRestartRecovery'));
    assert.ok(inline.includes('leaderDismissRestartRecovery'));
    const shell = read('ui/shell.js');
    assert.ok(shell.includes('上传图片…'));
    assert.ok(shell.includes('v32-img-tray'));
    assert.ok(shell.includes('v32-msg-thumbs'));
  });
}

async function runElectronTests() {
  const { app, BrowserWindow } = require('electron');
  const { createRecoveryStore } = require('../project/role-recovery');
  const { getProvider } = require('../providers');

  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'x5-e2e-ud-'));
  // Muse 12-05：macOS 的 /var 是 /private/var 的链接，产品按真实路径落盘，这里也取真实路径再比对。
  const tmpProject = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'x5-e2e-proj-')));
  const tmpPickDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x5-e2e-pick-'));
  fs.writeFileSync(path.join(tmpProject, 'README.md'), '# X5 Test Project\n');

  // 预先放好副本里的 .my-agent-resume.json 与 role-recovery.json（模拟上次崩掉/关闭后重启）
  const sandboxDir = path.join(tmpProject, '.my-agent', 'sandboxes', 'run-prev-x5');
  fs.mkdirSync(sandboxDir, { recursive: true });
  fs.writeFileSync(path.join(sandboxDir, '.my-agent-resume.json'), JSON.stringify(makeStubResume(), null, 2), 'utf8');
  const recStorePath = path.join(tmpProject, '.my-agent', 'role-recovery.json');
  fs.writeFileSync(recStorePath, JSON.stringify({
    version: 1,
    issues: {},
    processedEvents: {},
    sentCalls: {
      'call-x5-e2e': { callId: 'call-x5-e2e', status: 'sent', charged: false, doNotResend: false, updatedAt: Date.now() - 5000 },
    },
    cooldowns: {},
    revisedIssues: [],
  }, null, 2), 'utf8');

  // 准备 2 张供 + 选图弹窗返回的真实图片文件
  const pickPng1 = path.join(tmpPickDir, 'mockup-blue.png');
  const pickPng2 = path.join(tmpPickDir, 'mockup-orange.png');
  fs.writeFileSync(pickPng1, Buffer.from(BLUE_PNG_B64, 'base64'));
  fs.writeFileSync(pickPng2, Buffer.from(ORANGE_PNG_B64, 'base64'));

  const shotDir = process.env.X5_SHOT_DIR || path.join(ROOT, 'docs', 'x5-assets');
  fs.mkdirSync(shotDir, { recursive: true });

  app.setPath('userData', tmpUserData);
  process.env.MY_AGENT_SECRETS_PATH = path.join(tmpUserData, 'secrets.json');
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_MODE__ = true;
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;
  global.__TEST_PICK_IMAGES_HOOK__ = async () => ({ cancelled: false, filePaths: [pickPng1, pickPng2] });

  require('../main.js');
  await app.whenReady();
  const mainWin = BrowserWindow.getAllWindows()[0] || (await new Promise((r) => app.once('browser-window-created', (_e, w) => r(w))));
  if (mainWin.webContents.isLoading()) await new Promise((r) => mainWin.webContents.once('did-finish-load', r));
  await flush(450);

  const services = global.__MY_AGENT_TEST_SERVICES__;
  const created = services.spacesManager.createSpace({ rawDir: tmpProject, name: 'X5验收项目' });
  assert.strictEqual(created.ok, true);
  const spaceId = created.spaceId || (created.space && created.space.spaceId);
  assert.ok(spaceId, '应拿到新项目群 id');
  await flush(300);
  mainWin.setContentSize(1280, 800);

  // 触发重启恢复扫描并推到主窗口（等价于应用冷启动时已存在该项目并完成扫描）
  const scanRes = services.c2Services.scanRestartRecovery({ push: true });
  assert.strictEqual(scanRes.ok, true);
  assert.ok(scanRes.bySpace[spaceId] && scanRes.bySpace[spaceId].length === 1, '扫描结果应包含该项目的未完成任务');

  await mainWin.webContents.executeJavaScript(`window.V32Shell.enterMainGroup();`);
  await flush(500);

  await runCase('X5-E1 真窗口重启恢复卡：项目主群自动弹出「上次没做完：…，已花 ¥0.42。接着做 / 先不管」并截图', async () => {
    const info = await mainWin.webContents.executeJavaScript(`(() => {
      const card = document.querySelector('#v32-c4-bubbles .c4-restart-recovery-card');
      if (!card) return null;
      return {
        text: card.textContent,
        go: card.querySelector('[data-c4-resume-go]') && card.querySelector('[data-c4-resume-go]').textContent,
        stop: card.querySelector('[data-c4-resume-stop]') && card.querySelector('[data-c4-resume-stop]').textContent,
      };
    })()`);
    assert.ok(info, '项目主群中应出现重启恢复卡');
    assert.ok(info.text.includes('上次没做完：把首页导航栏改成响应式，已花 ¥0.42。'), info.text);
    assert.strictEqual(info.go, '接着做');
    assert.strictEqual(info.stop, '先不管');

    // 验证 role-recovery.json 已被 reconcileOnRestart 结算
    const recAfter = JSON.parse(fs.readFileSync(recStorePath, 'utf8'));
    assert.strictEqual(recAfter.sentCalls['call-x5-e2e'].doNotResend, true);
    assert.strictEqual(recAfter.sentCalls['call-x5-e2e'].charged, true);

    const img = await mainWin.webContents.capturePage();
    const shotPath = path.join(shotDir, 'x5-restart-recovery.png');
    fs.writeFileSync(shotPath, img.toPNG());
    console.log('  shot  ' + shotPath);
  });

  await runCase('X5-E2 重启恢复卡点击「接着做」走 X1 leader:resumeWriter IPC，「先不管」走 dismiss', async () => {
    const rt = services.spacesManager.getRuntime(spaceId);
    let receivedResume = null;
    rt.leader.resumeWriterTask = async (p) => {
      receivedResume = p;
      return { ok: true, detail: '已带着上次的进度接着做。' };
    };
    const r1 = await mainWin.webContents.executeJavaScript(`(async () => {
      document.querySelector('#v32-c4-bubbles .c4-restart-recovery-card [data-c4-resume-go]').click();
      await new Promise((r) => setTimeout(r, 350));
      const card = document.querySelector('#v32-c4-bubbles .c4-restart-recovery-card');
      return { state: card.dataset.c4Resume, note: card.querySelector('.c4-resume-note').textContent };
    })()`);
    assert.ok(receivedResume, 'leader:resumeWriter 应被调用');
    assert.strictEqual(receivedResume.taskId, 'T-nav');
    assert.strictEqual(receivedResume.runId, 'run-prev-x5');
    assert.strictEqual(receivedResume.budgetYuan, 2.0);
    assert.strictEqual(receivedResume.resume.taskTitle, '把首页导航栏改成响应式');
    assert.strictEqual(r1.state, 'resumed');

    // 再推一条恢复卡测「先不管」
    await mainWin.webContents.executeJavaScript(`window.UiLeaderInline.pushGroupEvent({
      type: 'restart_recovery',
      id: 'rec-dismiss-test',
      spaceId: ${JSON.stringify(spaceId)},
      taskTitle: '整理登录页表单校验',
      spentYuan: 0.15,
      budgetYuan: 1.0,
      resumable: true,
      resume: { version: 1, taskTitle: '整理登录页表单校验', spent: { yuan: 0.15 } },
    });`);
    await flush(150);
    const r2 = await mainWin.webContents.executeJavaScript(`(async () => {
      const card = document.querySelector('#v32-c4-bubbles .c4-restart-recovery-card');
      card.querySelector('[data-c4-resume-stop]').click();
      await new Promise((r) => setTimeout(r, 200));
      return { state: card.dataset.c4Resume, note: card.querySelector('.c4-resume-note').textContent };
    })()`);
    assert.strictEqual(r2.state, 'stopped');
    assert.ok(r2.note.includes('先不管'), r2.note);
  });

  await runCase('X5-E3 主群传图（+ 选图 + 粘贴 + 落盘到项目附件目录 + 路径传给项目经理 + 气泡缩略图）并截图', async () => {
    const rt = services.spacesManager.getRuntime(spaceId);
    let capturedLeaderPayload = null;
    const origHandleOwner = rt.leader.handleOwnerMessage;
    const origPropose = rt.leader.propose;
    // Muse 12-05：getState() 每次返回日志副本，往副本里 push 不会留住；改为包一层 getState 把桩消息并进去，
    // 效果等同真实项目经理 appendLog({ kind: 'user', text }) 之后再回一句。
    const extraLog = [];
    const origGetState = rt.leader.getState;
    rt.leader.getState = (...args) => {
      const s = origGetState.apply(rt.leader, args);
      if (s && extraLog.length) s.log = [...(Array.isArray(s.log) ? s.log : []), ...extraLog.map((e) => ({ ...e }))];
      return s;
    };
    const stubLeaderSend = async (p) => {
      capturedLeaderPayload = p;
      extraLog.push({ kind: 'user', text: p.text, ts: Date.now() });
      extraLog.push({
        kind: 'leader',
        text: `收到你附的 ${(p.images || []).length} 张参考图，我会按图里的布局调整导航栏样式。`,
        ts: Date.now(),
      });
      return { ok: true, mode: 'discuss' };
    };
    rt.leader.handleOwnerMessage = stubLeaderSend;
    rt.leader.propose = stubLeaderSend;

    // 1) 通过 + 选图按钮触发（挂了 __TEST_PICK_IMAGES_HOOK__ 返回 2 张 PNG）+ 再通过粘贴接口加 1 张 PNG
    const trayCheck = await mainWin.webContents.executeJavaScript(`(async () => {
      // 先测一张非法格式被拒
      const bad = window.V32Shell.addPendingImages([{ name: 'bad.gif', mimeType: 'image/gif', size: 100, dataUrl: 'data:image/gif;base64,R0lGODlh' }]);
      await window.V32Shell.pickImagesViaDialog();
      window.V32Shell.addPendingImages([{
        name: 'pasted-shot.png',
        mimeType: 'image/png',
        size: 120,
        dataUrl: 'data:image/png;base64,${BLUE_PNG_B64}',
      }]);
      return {
        badOk: bad.ok,
        trayCount: document.querySelectorAll('#v32-img-tray .v32-img-thumb').length,
        countText: document.querySelector('#v32-img-tray .v32-img-count')?.textContent,
      };
    })()`);
    assert.strictEqual(trayCheck.badOk, false, '非法格式必须被拒');
    assert.strictEqual(trayCheck.trayCount, 3, '托盘应显示 3 张待发缩略图');
    assert.strictEqual(trayCheck.countText, '3/4');

    // 2) 在项目主群输入文字并发送
    await mainWin.webContents.executeJavaScript(`(async () => {
      const box = document.getElementById('box');
      box.value = '按这三张参考图把导航栏改一下';
      box.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('send').click();
      await new Promise((r) => setTimeout(r, 450));
    })()`);
    await flush(300);

    assert.ok(capturedLeaderPayload, '项目经理应收到主群消息');
    assert.ok(Array.isArray(capturedLeaderPayload.images) && capturedLeaderPayload.images.length === 3, '项目经理应收到 3 条本地图片路径');
    for (const imgPath of capturedLeaderPayload.images) {
      assert.ok(imgPath.startsWith(path.join(tmpProject, '.my-agent', 'attachments')), '图片应落盘在项目 .my-agent/attachments/：' + imgPath);
      assert.ok(fs.existsSync(imgPath), '落盘图片应真实存在：' + imgPath);
    }

    const bubbleCheck = await mainWin.webContents.executeJavaScript(`(() => {
      const thumbs = Array.from(document.querySelectorAll('#group-log .msg.me .v32-msg-thumbs .v32-msg-thumb'));
      return {
        thumbCount: thumbs.length,
        paths: thumbs.map((el) => el.dataset.imagePath || ''),
        trayAfterSend: document.querySelectorAll('#v32-img-tray .v32-img-thumb').length,
      };
    })()`);
    assert.strictEqual(bubbleCheck.thumbCount, 3, '已发送的用户消息气泡应展示 3 张缩略图');
    assert.strictEqual(bubbleCheck.trayAfterSend, 0, '发送后输入框托盘应清空');

    // 再往输入框托盘塞 2 张待发图，让截图同屏呈现「已发消息缩略图 + 输入框待发缩略图托盘」
    await mainWin.webContents.executeJavaScript(`(() => {
      window.V32Shell.addPendingImages([
        { name: 'header-v2.png', mimeType: 'image/png', size: 120, dataUrl: 'data:image/png;base64,${BLUE_PNG_B64}' },
        { name: 'mobile-menu.png', mimeType: 'image/png', size: 120, dataUrl: 'data:image/png;base64,${ORANGE_PNG_B64}' },
      ]);
      const box = document.getElementById('box');
      box.value = '再补两张移动端展开态参考图';
      box.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await flush(350);

    const img = await mainWin.webContents.capturePage();
    const shotPath = path.join(shotDir, 'x5-composer-images.png');
    fs.writeFileSync(shotPath, img.toPNG());
    console.log('  shot  ' + shotPath);

    // 清空待发托盘，恢复 stub
    await mainWin.webContents.executeJavaScript(`window.V32Shell.clearPendingImages(); document.getElementById('box').value = '';`);
    rt.leader.handleOwnerMessage = origHandleOwner;
    rt.leader.propose = origPropose;
    rt.leader.getState = origGetState;
  });

  await runCase('X5-E4 成员私聊传图：落盘到项目附件目录、路径传给成员（chatOptions.images + 消息内容）、私聊气泡显示缩略图', async () => {
    const dsProv = getProvider('deepseek');
    const origChat = dsProv.chat;
    const origHasKey = dsProv.getApiKey;
    let capturedChatOpts = null;
    let capturedMsgs = null;

    // 临时桩：让 deepseek 在单聊中返回确定性回复且不发真实网络请求
    dsProv.getApiKey = () => 'stub-key-for-x5-test';
    // Muse 12-05：主进程发送前先查 availabilityOf（读 env 里的 key），隔离环境没有 key 会直接报未配置，这里一并打桩。
    const hadOwnAvail = Object.prototype.hasOwnProperty.call(dsProv, 'getAvailability');
    const origAvail = dsProv.getAvailability;
    dsProv.getAvailability = async () => ({ authKind: 'apiKey', available: true });
    dsProv.chat = async (messages, opts) => {
      capturedMsgs = messages;
      capturedChatOpts = opts;
      return {
        ok: true,
        message: { role: 'assistant', content: '我看到你附的图片路径了，按这个改没问题。' },
      };
    };

    try {
      // 切到项目内的 DeepSeek 成员私聊，添加 1 张图片并发送
      const dmRes = await mainWin.webContents.executeJavaScript(`(async () => {
        // Muse 12-05：窗口启动时已缓存「deepseek 未配 key」，打桩后要让窗口重新读一次配置状态，否则发送按钮直接拦下。
        if (typeof window.checkProviders === 'function') await window.checkProviders();
        if (typeof window.selectSingleMember === 'function') {
          window.selectSingleMember('deepseek');
        }
        await new Promise((r) => setTimeout(r, 200));
        window.V32Shell.addPendingImages([{
          name: 'dm-spec.png',
          mimeType: 'image/png',
          size: 120,
          dataUrl: 'data:image/png;base64,${ORANGE_PNG_B64}',
        }]);
        const box = document.getElementById('box');
        box.value = '私聊发张图你看下细节';
        box.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('send').click();
        await new Promise((r) => setTimeout(r, 500));
        const thumbs = document.querySelectorAll('#log .msg.me .v32-msg-thumbs .v32-msg-thumb');
        return { thumbCount: thumbs.length };
      })()`);

      assert.ok(capturedChatOpts && Array.isArray(capturedChatOpts.images) && capturedChatOpts.images.length === 1, '成员私聊 chatOptions.images 应收到本地图片路径');
      const savedPath = capturedChatOpts.images[0];
      assert.ok(savedPath.startsWith(path.join(tmpProject, '.my-agent', 'attachments')), '成员私聊图片应落盘到项目附件目录：' + savedPath);
      assert.ok(fs.existsSync(savedPath), '成员私聊图片文件应存在');
      const lastUserMsg = Array.isArray(capturedMsgs) ? capturedMsgs[capturedMsgs.length - 1] : null;
      assert.ok(lastUserMsg && String(lastUserMsg.content || '').includes(savedPath), '发给成员的消息内容应包含落盘图片路径');
      assert.strictEqual(dmRes.thumbCount, 1, '成员私聊已发送气泡应显示 1 张缩略图');
    } finally {
      dsProv.chat = origChat;
      dsProv.getApiKey = origHasKey;
      if (hadOwnAvail) dsProv.getAvailability = origAvail; else delete dsProv.getAvailability;
    }
  });

  if (services && services.c2Services && services.c2Services.hudRuntime) services.c2Services.hudRuntime.destroy();
  for (const d of [tmpUserData, tmpProject, tmpPickDir]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
  }
}

async function main() {
  console.log('=== X5 测试：重启恢复卡 + 主群与成员私聊传图 ===');
  await runNodeTests();
  if (process.versions && process.versions.electron) await runElectronTests();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (process.versions && process.versions.electron) {
    require('electron').app.exit(failed > 0 ? 1 : 0);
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

async function runX5NodeTests(testFn) {
  console.log('\n— X5：重启恢复卡与图片附件（纯 Node 部分）—');
  await runNodeTests(testFn);
}

module.exports = { main, runNodeTests, runX5NodeTests };
