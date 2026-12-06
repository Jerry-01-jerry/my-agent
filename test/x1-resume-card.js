'use strict';
// X1 成品扫除·界面：写手「可续跑」卡（W1 ④）+ 打转停人话 + 聊天 App 手感/去 AI 文案 + run.cjs 重跑命令文案。
//   node test/x1-resume-card.js            （纯 Node 部分）
//   npx electron test/x1-resume-card.js    （再加真窗口：主窗口卡片点击、聊天 App 弹性滚动，可截图）
// 截图目录：X1_SHOT_DIR（默认 docs/x1-assets）。全部用桩数据，不做任何花钱的真调用。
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

const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// 与 workers/api-writer.js 真实产出的字段一致（attachResumeState + 打转停 detail 原文）
const SPIN_DETAIL = '连续 8 轮用同一个调用（hashline_edit，参数也一样）且文件没有任何变化，判断在原地打转，已停下。已完成项与剩余项见可续跑状态，续跑时换思路继续。 可续跑：已完成 2 项、还差 1 项，续跑将从这份状态接着做（已花 ¥1.2346）。';
function stubResume(over = {}) {
  return {
    version: 1,
    writer: 'api-writer',
    taskTitle: '做日期页',
    stopCode: 'MAX_TOTAL_TOKENS',
    stopDetail: 'token 超过上限',
    attempts: 1,
    spent: { tokens: 301234, yuan: 1.2346, turns: 17, toolCalls: 22 },
    done: ['完成待办：写好 index.html', '已改文件：index.html', '已改文件：style.css'],
    remaining: ['待办：补 FORBIDDEN 分支', '验证命令还没跑到退出码 0：npm test'],
    filesChanged: ['index.html', 'style.css'],
    ...over,
  };
}

async function runNodeTests() {
  const c4 = require('../ui/c4-cards');

  await runCase('X1-U1 撞上限：卡上写「工程师撞到了…已花 ¥A，已经…，还差 …。再花 ¥B 接着做？」，¥B 优先用本任务原预算', async () => {
    const m = c4.buildResumeCardModel({ type: 'writer_resumable', stopCode: 'MAX_TOTAL_TOKENS', resumable: true, resume: stubResume(), budgetYuan: 2.5 });
    assert.strictEqual(m.canResume, true);
    // X26 文案：保留原先断言的状态和用户操作。
    assert.ok(m.text.startsWith('这次任务用完了额度，工程师先停下了。'), m.text);
    assert.ok(!m.text.includes('写手'), '不用旧角色名「写手」：' + m.text);
    assert.ok(m.text.includes('已花 ¥1.23'), m.text);
    assert.ok(m.text.includes('已经写好 index.html（改了 index.html、style.css）'), '去叠词且文件不重复：' + m.text);
    assert.ok(!m.text.includes('做完了 写好') && !m.text.includes('index.html、index.html'), m.text);
    assert.ok(m.text.includes('还差 '), m.text);
    assert.ok(m.text.includes('补 FORBIDDEN 分支'), m.text);
    assert.ok(m.text.includes('再花 ¥2.50 接着做？'), '¥B 应取本任务原预算 2.5：' + m.text);
    assert.strictEqual(m.budgetYuan, 2.5);
    assert.strictEqual(m.approveLabel, '接着做');
    assert.strictEqual(m.rejectLabel, '先停');
    assert.ok(!/WRITER_SPIN|MAX_TOTAL/.test(m.text), '卡上不出现内部错误码');
    // 没给原预算时，退回按已花（撞上限停下时已花 ≈ 原预算）
    const m2 = c4.buildResumeCardModel({ resumable: true, resume: stubResume() });
    assert.ok(m2.text.includes('再花 ¥1.23 接着做？'), m2.text);
  });

  await runCase('X1-U2 打转停（WRITER_SPIN_DETECTED）：卡上写「卡在 X 上反复试了 N 次」，不露错误码', async () => {
    const m = c4.buildResumeCardModel({
      resumable: true,
      stopCode: 'WRITER_SPIN_DETECTED',
      stopDetail: SPIN_DETAIL,
      resume: stubResume({ stopCode: 'WRITER_SPIN_DETECTED', stopDetail: SPIN_DETAIL }),
    });
    assert.strictEqual(m.isSpin, true);
    assert.strictEqual(m.spinStreak, 8);
    assert.strictEqual(m.spinTool, 'hashline_edit');
    assert.ok(m.text.startsWith('卡在「改文件」上反复试了 8 次'), m.text);
    assert.ok(m.text.includes('再花') && m.text.includes('接着做？'), m.text);
    assert.ok(!m.text.includes('WRITER_SPIN_DETECTED') && !m.text.includes('hashline_edit'), '不露内部名：' + m.text);
    // 事件里直接带 tool/streak 也认；不认识的工具名原样放进「」
    const m3 = c4.buildResumeCardModel({ resumable: true, stopCode: 'WRITER_SPIN_DETECTED', spinTool: 'weird_tool', spinStreak: 5, resume: stubResume() });
    assert.ok(m3.text.startsWith('卡在「weird_tool」上反复试了 5 次'), m3.text);
  });

  await runCase('X1-U3 summarizeEventToBubble 给 writer_resumable 出 warn 气泡并带 resume 模型；done/remaining 超 3 项折叠', async () => {
    const many = Array.from({ length: 5 }, (_, i) => `待办：第${i + 1}项`);
    const b = c4.summarizeEventToBubble({ type: 'writer_resumable', actorId: 'deepseek', role: '工程师', resumable: true, resume: stubResume({ remaining: many }) });
    assert.ok(b && b.resume && b.resume.kind === 'writer_resume');
    assert.strictEqual(b.tone, 'warn');
    assert.strictEqual(b.pill, '可续跑');
    assert.strictEqual(b.actorName, 'DeepSeek');
    assert.ok(b.text.includes('等 5 项'), b.text);
    const s = c4.summarizeEventToBubble({ type: 'writer_resumable', actorId: 'kimi', stopCode: 'WRITER_SPIN_DETECTED', resumable: true, resume: stubResume({ stopCode: 'WRITER_SPIN_DETECTED' }), spinTool: 'read_file', spinStreak: 6 });
    assert.strictEqual(s.pill, '原地打转');
    assert.ok(s.text.includes('卡在「读文件」上反复试了 6 次'), s.text);
  });

  await runCase('X1-U4 没有 resume 状态时只说人话、不给「接着做」按钮（canResume=false）', async () => {
    const m = c4.buildResumeCardModel({ stopCode: 'WRITER_SPIN_DETECTED', stopDetail: SPIN_DETAIL, resumable: false });
    assert.strictEqual(m.canResume, false);
    assert.ok(m.text.includes('卡在「改文件」上反复试了 8 次'), m.text);
    assert.ok(m.text.includes('已改的文件都还在'), m.text);
    assert.ok(!m.text.includes('接着做？'), m.text);
  });

  await runCase('X1-U5 运行时事件适配层：失败且 resumable 的写手任务 → 一张 writer_resumable 卡（同一次尝试不重复）；成功任务不出卡', async () => {
    const { createRuntimeEventAdapter } = require('../ui/runtime-event-adapter');
    const adapter = createRuntimeEventAdapter({});
    const run = (tasks, extra = {}) => ({
      type: 'project-update',
      spaceId: 'sp-x1',
      projectRun: { runId: 'run-1', status: 'running', phase: 'writing', rounds: [{ round: 1, tasks, ...extra }] },
    });
    const failedTask = { id: 'T1', title: '做日期页', providerId: 'deepseek', status: 'failed', errorCode: 'MAX_TOTAL_TOKENS', resumable: true, resume: stubResume(), budgetYuan: 3 };
    const okTask = { id: 'T2', title: '写文案', providerId: 'kimi', status: 'succeeded' };
    const first = adapter.handleLeaderEvent(run([failedTask, okTask]));
    const cards = first.filter((e) => e.type === 'writer_resumable');
    assert.strictEqual(cards.length, 1, '只有失败且可续跑的任务出卡');
    assert.strictEqual(cards[0].actorId, 'deepseek');
    assert.strictEqual(cards[0].taskId, 'T1');
    assert.strictEqual(cards[0].runId, 'run-1');
    assert.strictEqual(cards[0].budgetYuan, 3);
    assert.strictEqual(cards[0].resumable, true);
    assert.strictEqual(cards[0].resume.attempts, 1);
    assert.strictEqual(cards[0].spaceId, 'sp-x1');
    const again = adapter.handleLeaderEvent(run([failedTask, okTask]));
    assert.strictEqual(again.filter((e) => e.type === 'writer_resumable').length, 0, '同一次尝试不重复弹卡');
    // 续跑后又停下（attempts=2）→ 可以再弹一张
    const t2 = { ...failedTask, resume: stubResume({ attempts: 2 }) };
    assert.strictEqual(adapter.handleLeaderEvent(run([t2])).filter((e) => e.type === 'writer_resumable').length, 1);
  });

  await runCase('X1-U6 适配层：打转停但项目线还没把 resume 带上来 → 只出人话说明卡（不给按钮），不是静默', async () => {
    const { createRuntimeEventAdapter } = require('../ui/runtime-event-adapter');
    const adapter = createRuntimeEventAdapter({});
    const evs = adapter.handleLeaderEvent({
      type: 'project-update',
      spaceId: 'sp-x1b',
      projectRun: { runId: 'run-2', status: 'running', phase: 'writing', rounds: [{ round: 1, tasks: [
        { id: 'T1', title: 'x', providerId: 'doubao', status: 'failed', errorCode: 'WRITER_SPIN_DETECTED', detail: SPIN_DETAIL },
      ] }] },
    });
    const card = evs.find((e) => e.type === 'writer_resumable');
    assert.ok(card, '打转停必须有卡');
    const b = c4.summarizeEventToBubble(card);
    assert.strictEqual(b.resume.canResume, false);
    assert.ok(b.text.includes('卡在「改文件」上反复试了 8 次'), b.text);
  });

  await runCase('X1-U7 接线：leader:resumeWriter 主进程通道 + 两个 preload 暴露 + 渲染层只带 resume 与原预算', async () => {
    const main = read('main.js');
    assert.ok(main.includes("ipcMain.handle('leader:resumeWriter'"));
    assert.ok(main.includes('RESUME_NOT_WIRED'), '续跑入口没接上时要有人话兜底');
    assert.ok(main.includes('isLeaderWindowSender'), '要校验发送方');
    assert.ok(read('preload.js').includes("leaderResumeWriter: (payload) => ipcRenderer.invoke('leader:resumeWriter'"));
    assert.ok(read('leader-preload.js').includes("resumeWriter: (payload) => ipcRenderer.invoke('leader:resumeWriter'"));
    const inline = read('ui/leader-inline.js');
    assert.ok(inline.includes('leaderResumeWriter'));
    assert.ok(inline.includes('onResume: resumeWriterFromCard'));
  });

  await runCase('X1-U8 evals/writer-exam/run.cjs：重跑提示带 env -u ELECTRON_RUN_AS_NODE，不再只说「请改用 Electron 运行」', async () => {
    const run = require('../evals/writer-exam/run.cjs');
    const cmd = run.buildElectronRerunCommand({ set: 'hard', provider: 'minimax', model: 'MiniMax-M4', tasks: ['h01', 'h02'] });
    assert.strictEqual(cmd, 'cd ~/Desktop/my-agent && env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron evals/writer-exam/run.cjs --set hard --provider minimax --model MiniMax-M4 --tasks h01,h02');
    const plain = run.buildElectronRerunCommand({ set: 'default', provider: 'minimax', tasks: null });
    assert.ok(!plain.includes('--set') && !plain.includes('--tasks'), plain);
    const src = read('evals/writer-exam/run.cjs');
    assert.ok(!src.includes('请改用 Electron 运行以读取'), '旧的误导文案必须删掉');
    assert.ok(src.includes('env -u ELECTRON_RUN_AS_NODE'));
  });

  await runCase('X1-U9 聊天 App 静态：引入 interact.css / rubber-scroll / tooltip，滚动区打标，去 AI 文案', async () => {
    const html = read('apps/chat/index.html');
    assert.ok(html.includes('../../ui/interact.css'));
    assert.ok(html.includes('../../ui/rubber-scroll.js'));
    assert.ok(html.includes('../../ui/tooltip.js'));
    assert.ok(/id="msgsScroll"[^>]*data-rubber-scroll="true"/.test(html));
    assert.ok(/id="convList"[^>]*data-rubber-scroll="true"/.test(html));
    const rend = read('apps/chat/renderer.js');
    const css = read('apps/chat/styles.css');
    for (const bad of ['safeStorage）加密保存在', '不访问项目文件', '流式实时回答', '当前模型：', '已保存在本机', '正在检测模型…']) {
      assert.ok(!html.includes(bad) && !rend.includes(bad), `聊天 App 不应残留旧文案：${bad}`);
    }
    assert.ok(rend.includes('UiRubberScroll'));
    assert.ok(css.includes('--ma-active-scale') && css.includes('--ma-hover-bg'), '聊天 App 样式要用 C9 的悬停/按下变量');
    assert.ok(/cursor:\s*default !important/.test(css));
    // 不改 apps/chat 只用 providers/ 的边界
    for (const f of ['store.js', 'service.js', 'main.js', 'preload.js', 'renderer.js']) {
      const s = read('apps/chat/' + f);
      assert.ok(!/require\([^)]*workers\//.test(s) && !/require\([^)]*project\//.test(s), f);
    }
  });
}

async function runElectronTests() {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'x1-e2e-ud-'));
  const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'x1-e2e-proj-'));
  const tmpChat = fs.mkdtempSync(path.join(os.tmpdir(), 'x1-e2e-chat-'));
  fs.writeFileSync(path.join(tmpProject, 'README.md'), '# X1 Test Project\n');
  const shotDir = process.env.X1_SHOT_DIR || path.join(ROOT, 'docs', 'x1-assets');
  fs.mkdirSync(shotDir, { recursive: true });

  app.setPath('userData', tmpUserData);
  process.env.MY_AGENT_SECRETS_PATH = path.join(tmpUserData, 'secrets.json');
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_MODE__ = true;
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;

  require('../main.js');
  await app.whenReady();
  const mainWin = BrowserWindow.getAllWindows()[0] || (await new Promise((r) => app.once('browser-window-created', (_e, w) => r(w))));
  if (mainWin.webContents.isLoading()) await new Promise((r) => mainWin.webContents.once('did-finish-load', r));
  await flush(450);

  const services = global.__MY_AGENT_TEST_SERVICES__;
  const created = services.spacesManager.createSpace({ rawDir: tmpProject, name: 'X1验收项目' });
  assert.strictEqual(created.ok, true);
  const spaceId = created.spaceId || (created.space && created.space.spaceId);
  assert.ok(spaceId, '应拿到新项目群 id');
  await flush(300);
  mainWin.setContentSize(1280, 800);

  // 用真适配层把桩 projectRun 变成 C4 事件，再喂给真窗口（和生产里 leader:event → __c4Events 同一条路）
  const { createRuntimeEventAdapter } = require('../ui/runtime-event-adapter');
  const adapter = createRuntimeEventAdapter({});
  function c4From(tasks, runId) {
    return adapter.handleLeaderEvent({
      type: 'project-update',
      spaceId,
      projectRun: { runId, status: 'running', phase: 'writing', rounds: [{ round: 1, tasks }] },
    }).filter((e) => e.type === 'writer_resumable');
  }
  const pushToWindow = (evs) => mainWin.webContents.executeJavaScript(`(() => {
    window.V32Shell.enterMainGroup();
    const evs = ${JSON.stringify(evs)};
    evs.forEach((e) => window.UiLeaderInline.pushGroupEvent(e));
    return evs.length;
  })()`);

  await runCase('X1-E1 真窗口：限额卡出现在项目主群，写明已花/做完了/还差/再花 ¥B；截图', async () => {
    const evs = c4From([{ id: 'T1', title: '做日期页', providerId: 'deepseek', status: 'failed', errorCode: 'MAX_TOTAL_TOKENS', resumable: true, resume: stubResume(), budgetYuan: 2.5 }], 'run-e1');
    assert.strictEqual(evs.length, 1);
    await pushToWindow(evs);
    await flush(900);
    const info = await mainWin.webContents.executeJavaScript(`(() => {
      const card = document.querySelector('#v32-c4-bubbles .c4-resume-card');
      if (!card) return null;
      return {
        text: card.textContent,
        go: card.querySelector('[data-c4-resume-go]') && card.querySelector('[data-c4-resume-go]').textContent,
        stop: card.querySelector('[data-c4-resume-stop]') && card.querySelector('[data-c4-resume-stop]').textContent,
        state: card.dataset.c4Resume,
      };
    })()`);
    assert.ok(info, '主群里应有可续跑卡');
    assert.ok(info.text.includes('已花 ¥1.23') && info.text.includes('再花 ¥2.50 接着做？'), info.text);
    assert.strictEqual(info.go, '接着做');
    assert.strictEqual(info.stop, '先停');
    const img = await mainWin.webContents.capturePage();
    const p = path.join(shotDir, 'x1-resume-card.png');
    fs.writeFileSync(p, img.toPNG());
    console.log('  shot  ' + p);
  });

  await runCase('X1-E2 点「接着做」：真 IPC 把 resume 状态与原预算交给续跑入口；没接上时给人话、卡不消失、能再点', async () => {
    // 先不接续跑入口 → RESUME_NOT_WIRED 人话
    const rt = services.spacesManager.getRuntime(spaceId);
    delete rt.leader.resumeWriterTask;
    const res1 = await mainWin.webContents.executeJavaScript(`(async () => {
      const btn = document.querySelector('#v32-c4-bubbles .c4-resume-card [data-c4-resume-go]');
      btn.click();
      await new Promise((r) => setTimeout(r, 400));
      const card = document.querySelector('#v32-c4-bubbles .c4-resume-card');
      return { note: card.querySelector('.c4-resume-note').textContent, stillThere: !!card.querySelector('[data-c4-resume-go]'), state: card.dataset.c4Resume };
    })()`);
    assert.ok(res1.note.includes('续跑入口还没接上') && res1.note.includes('已改的文件都还在'), res1.note);
    assert.strictEqual(res1.stillThere, true, '失败后按钮还在，能再点');

    // 接上桩续跑入口 → 收到 resume 状态与 ¥B
    let received = null;
    rt.leader.resumeWriterTask = async (p) => { received = p; return { ok: true, detail: '已带着上次的进度接着做，预算 ¥2.50。' }; };
    const res2 = await mainWin.webContents.executeJavaScript(`(async () => {
      document.querySelector('#v32-c4-bubbles .c4-resume-card [data-c4-resume-go]').click();
      await new Promise((r) => setTimeout(r, 500));
      const card = document.querySelector('#v32-c4-bubbles .c4-resume-card');
      return { note: card.querySelector('.c4-resume-note').textContent, hasBtn: !!card.querySelector('[data-c4-resume-go]'), state: card.dataset.c4Resume };
    })()`);
    assert.ok(received, '续跑入口应被调用');
    assert.strictEqual(received.taskId, 'T1');
    assert.strictEqual(received.runId, 'run-e1');
    assert.strictEqual(received.budgetYuan, 2.5);
    assert.strictEqual(received.resume.attempts, 1);
    assert.deepStrictEqual(received.resume.filesChanged, ['index.html', 'style.css']);
    assert.strictEqual(res2.state, 'resumed');
    assert.strictEqual(res2.hasBtn, false, '续跑后按钮收起，防止重复花钱');
    assert.ok(res2.note.includes('接着做'), res2.note);
    // 卡重画（有新事件进来）后状态不丢
    await mainWin.webContents.executeJavaScript(`window.UiLeaderInline.pushGroupEvent({ type: 'test_result', actorId: 'deepseek', role: '测试员', passed: true, passedCount: 1, totalCount: 1 })`);
    await flush(150);
    const kept = await mainWin.webContents.executeJavaScript(`(() => { const c = document.querySelector('#v32-c4-bubbles .c4-resume-card'); return { state: c.dataset.c4Resume, hasBtn: !!c.querySelector('[data-c4-resume-go]') }; })()`);
    assert.strictEqual(kept.state, 'resumed');
    assert.strictEqual(kept.hasBtn, false);
  });

  await runCase('X1-E3 点「先停」：不调续跑入口、收起按钮、写明已改文件保留；打转停卡写人话', async () => {
    const rt = services.spacesManager.getRuntime(spaceId);
    let calls = 0;
    rt.leader.resumeWriterTask = async () => { calls += 1; return { ok: true }; };
    const evs = c4From([{
      id: 'T9', title: '打转任务', providerId: 'kimi', status: 'failed', errorCode: 'WRITER_SPIN_DETECTED',
      resumable: true, resume: stubResume({ stopCode: 'WRITER_SPIN_DETECTED', stopDetail: SPIN_DETAIL }), detail: SPIN_DETAIL,
    }], 'run-e3');
    await pushToWindow(evs);
    await flush(200);
    const res = await mainWin.webContents.executeJavaScript(`(async () => {
      const cards = Array.from(document.querySelectorAll('#v32-c4-bubbles .c4-resume-card'));
      const card = cards[cards.length - 1];
      const text = card.textContent;
      card.querySelector('[data-c4-resume-stop]').click();
      await new Promise((r) => setTimeout(r, 200));
      return { text, count: cards.length, state: card.dataset.c4Resume, note: card.querySelector('.c4-resume-note').textContent, hasBtn: !!card.querySelector('[data-c4-resume-go]') };
    })()`);
    assert.ok(res.text.includes('卡在「改文件」上反复试了 8 次'), res.text);
    assert.strictEqual(res.state, 'stopped');
    assert.ok(res.note.includes('已改的文件都保留着'), res.note);
    assert.strictEqual(res.hasBtn, false);
    assert.strictEqual(calls, 0, '先停不能触发续跑');
  });

  await runCase('X1-E4 聊天 App 真窗口：加载 interact.css / 弹性滚动 / 提示；按钮箭头光标；到顶下拉有橡皮筋偏移；无旧文案；截图', async () => {
    const { createWindow, registerChatIpc } = require('../apps/chat/main');
    const { createChatService } = require('../apps/chat/service');
    const service = createChatService({ dataDir: tmpChat });
    registerChatIpc(ipcMain, service);
    const win = createWindow(BrowserWindow);
    await new Promise((r) => win.webContents.once('did-finish-load', r));
    await flush(500);
    win.setContentSize(1180, 780);
    const info = await win.webContents.executeJavaScript(`(async () => {
      const cs = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el) : null; };
      const msgs = document.getElementById('msgsScroll');
      // 塞满消息让它能滚动，再到顶用触控板方向下拉
      const col = document.getElementById('msgCol');
      col.innerHTML = Array.from({ length: 60 }, (_, i) => '<div style="height:40px">消息 ' + i + '</div>').join('');
      msgs.scrollTop = 0;
      for (let i = 0; i < 4; i++) {
        msgs.dispatchEvent(new WheelEvent('wheel', { deltaY: -(8 + i * 3), bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 16));
      }
      const transform = msgs.style.transform;
      return {
        rubber: typeof window.UiRubberScroll === 'object',
        tooltip: !!document.querySelector('link[href$="interact.css"]') && getComputedStyle(document.documentElement).getPropertyValue('--ma-active-scale').trim(),
        sendCursor: cs('#btnSend').cursor,
        newChatCursor: cs('#btnNewChat').cursor,
        transform,
        bodyText: document.body.innerText,
        top: document.getElementById('chatSub').textContent,
      };
    })()`);
    assert.strictEqual(info.rubber, true, '聊天 App 要加载到 ui/rubber-scroll.js（CSP 与相对路径都得通）');
    assert.strictEqual(info.tooltip, '0.97', 'interact.css 变量应已生效');
    assert.strictEqual(info.sendCursor, 'default');
    assert.strictEqual(info.newChatCursor, 'default');
    assert.ok(/translate3d\(0px, [0-9.]+px, 0px\)/.test(info.transform), '到顶继续下拉应出现橡皮筋偏移，实际：' + JSON.stringify(info.transform));
    assert.ok(!info.bodyText.includes('不访问项目文件') && !info.bodyText.includes('流式实时回答'), info.bodyText.slice(0, 200));
    await flush(500);
    await win.webContents.executeJavaScript(`document.getElementById('msgCol').innerHTML = ''; window.__chatAppTestHook.boot();`);
    await flush(500);
    const img = await win.webContents.capturePage();
    const p = path.join(shotDir, 'x1-chat-app.png');
    fs.writeFileSync(p, img.toPNG());
    console.log('  shot  ' + p);
    win.destroy();
  });

  if (services && services.c2Services && services.c2Services.hudRuntime) services.c2Services.hudRuntime.destroy();
  for (const d of [tmpUserData, tmpProject, tmpChat]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
}

async function main() {
  console.log('=== X1 测试：写手可续跑卡 + 打转停人话 + 聊天 App 手感/文案 + run.cjs 重跑命令 ===');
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

module.exports = { main };
