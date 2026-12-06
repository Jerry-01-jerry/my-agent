'use strict';
// C8 专项与真窗口验收测试（覆盖 docs/bugs-boss.md #16–20 与 C8 全部 11 项要求）：
//   node test/c8-fixes.js
//   npx electron test/c8-fixes.js
require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const http = require('http');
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
  await runCase('C8-U1 ipc/balance.js 支持每日累计花费与 getSpendSummary（callsDelta:0 不重复加调用）', async () => {
    const balance = require('../ipc/balance');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c8-bal-'));
    try {
      const svc = balance.createBalanceService({
        estimateStorePath: path.join(dir, 'bal.json'),
        clock: () => new Date('2026-12-04T18:00:00+08:00').getTime(),
      });
      const r1 = svc.recordUsage({ providerId: 'doubao', inputTokens: 10000, outputTokens: 5000 });
      assert.strictEqual(r1.ok, true);
      assert.strictEqual(r1.entry.calls, 1);
      assert.ok(r1.spendSummary.todaySpendCny > 0, '今日花费应大于 0');
      assert.strictEqual(r1.spendSummary.todayCalls, 1);

      // 补记估算 token 时 callsDelta:0 不增加 calls
      const r2 = svc.recordUsage({ providerId: 'doubao', inputTokens: 5000, outputTokens: 2000, callsDelta: 0 });
      assert.strictEqual(r2.entry.calls, 1);
      assert.ok(r2.spendSummary.todaySpendCny > r1.spendSummary.todaySpendCny);

      const summary = svc.getSpendSummary();
      assert.strictEqual(summary.date, '2026-12-04');
      assert.strictEqual(summary.todayCalls, 1);
      assert.ok(summary.monthSpendCny >= summary.todaySpendCny);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await runCase('C8-U2 ui/rubber-scroll.js 阻尼函数非线性越拉越重、存在上限且模块导出完整', async () => {
    const rubber = require('../ui/rubber-scroll');
    const d1 = rubber.computeDampedOffset(30);
    const d2 = rubber.computeDampedOffset(120);
    const d3 = rubber.computeDampedOffset(600);
    assert.ok(d1 > 0 && d2 > d1 && d3 > d2, '位移应单调递增');
    assert.ok(d3 <= rubber.MAX_PULL_PX, '位移不得超过上限');
    // 越拉越重：后一段相同拉距增量应小于前一段
    assert.ok((d2 - d1) / 90 < d1 / 30, '阻尼应越拉越重');
    assert.strictEqual(rubber.computeDampedOffset(-100), -rubber.computeDampedOffset(100));
  });

  await runCase('C8-U3 角色显示名统一改名（项目经理/工程师/测试工程师/评审专家），程序内部 key 不变', async () => {
    const c4 = require('../ui/c4-cards');
    assert.strictEqual(c4.POSITION_TEMPLATES.leader.roleKey, 'leader');
    assert.strictEqual(c4.POSITION_TEMPLATES.leader.roleLabel, '项目经理');
    assert.strictEqual(c4.POSITION_TEMPLATES.writer.roleKey, 'writer');
    assert.strictEqual(c4.POSITION_TEMPLATES.writer.roleLabel, '工程师');
    assert.strictEqual(c4.POSITION_TEMPLATES.tester.roleKey, 'tester');
    assert.strictEqual(c4.POSITION_TEMPLATES.tester.roleLabel, '测试工程师');
    assert.strictEqual(c4.POSITION_TEMPLATES.reviewer.roleKey, 'reviewer');
    assert.strictEqual(c4.POSITION_TEMPLATES.reviewer.roleLabel, '评审专家');
    assert.strictEqual(c4.displayRoleOf('负责人'), '项目经理');
    assert.strictEqual(c4.displayRoleOf('写手'), '工程师');
    assert.strictEqual(c4.displayRoleOf('测试员'), '测试工程师');
    assert.strictEqual(c4.displayRoleOf('复核员'), '评审专家');

    const office3d = require('../ui/office3d/state');
    const st = office3d.createOffice3dStore({ prefsPath: path.join(os.tmpdir(), `c8-o3d-${Date.now()}.json`) }).getState();
    assert.ok(st.members.leader.name.includes('项目经理'));
    assert.ok(st.members.gemini.name.includes('工程师'));
    assert.ok(st.members.claude.name.includes('评审专家'));
    assert.strictEqual(st.members.leader.role, 'leader');
    assert.strictEqual(st.members.gemini.role, 'writer');
    assert.strictEqual(st.members.claude.role, 'reviewer');

    const settingsHtml = fs.readFileSync(path.join(ROOT, 'ui/settings/index.html'), 'utf8');
    assert.ok(settingsHtml.includes('默认项目经理'));
    assert.ok(settingsHtml.includes('工程师和项目经理'));
    assert.ok(!settingsHtml.includes('默认负责人'));
    assert.ok(!settingsHtml.includes('写手与复核'));
  });
}

function startStubLlmServer() {
  const recordedRequests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch (_) {}
      recordedRequests.push({ url: req.url, model: parsed.model, messages: parsed.messages || [] });

      // 路由分类调用（非流式）
      if (!parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'chat' } }],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }));
        return;
      }

      // 模拟 Gemini 额度不足 402 → 触发回退 DeepSeek
      if (String(req.url).includes('/gemini/')) {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'insufficient_quota' } }));
        return;
      }

      // 模拟负责人起草计划（项目模式 project/run.js 或普通计划 leader.js）
      const sysText = ((parsed.messages || []).find((m) => m.role === 'system') || {}).content || '';
      const lastUser = ((parsed.messages || []).slice().reverse().find((m) => m.role === 'user') || {}).content || '';
      let replyText = '';
      if (sysText.includes('只读理解当前项目目录') || sysText.includes('roundPlan')) {
        replyText = JSON.stringify({
          goal: '帮我做个首页宣传页',
          statusSummary: '当前项目仅有 README.md，需要新增首页宣传页',
          acceptance: [{ id: 'A1', text: '页面包含主标题与卖点，测试退出码为 0' }],
          testCommand: 'node -e "process.exit(0)"',
          roundPlan: {
            title: '主群首页改版计划',
            tasks: [
              {
                id: 'T1',
                title: '编写首页结构与文案',
                providerId: 'deepseek',
                model: 'deepseek-v4.1-flash',
                selectionReason: '负责文案与页面结构',
                quotaSource: 'DeepSeek API',
                capability: 'projectWrite',
                writeScope: ['index.html'],
                acceptanceIds: ['A1'],
                instruction: '创建首页 index.html',
                dependsOn: [],
              },
            ],
          },
        });
      } else if (sysText.includes('plan') || sysText.includes('tasks') || sysText.includes('JSON') || lastUser.includes('首页宣传页')) {
        replyText = JSON.stringify({
          title: '主群首页改版计划',
          summary: '分两条线完成首页改版',
          tasks: [
            {
              id: 'T1',
              title: '编写首页文案与结构',
              providerId: 'deepseek',
              capability: 'chat',
              prompt: '整理首页文案与页面结构',
              dependsOn: [],
            },
          ],
        });
      } else if (String(req.url).includes('/doubao/')) {
        replyText = '豆包回复：已收到你的私聊消息。';
      } else {
        replyText = 'DeepSeek回复：已收到并独立处理。';
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const chunk1 = JSON.stringify({
        choices: [{ delta: { role: 'assistant', content: replyText }, finish_reason: null }],
      });
      const chunk2 = JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1800, completion_tokens: 900, total_tokens: 2700 },
      });
      res.write(`data: ${chunk1}\n\n`);
      res.write(`data: ${chunk2}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port, recordedRequests });
    });
  });
}

async function runElectronChecks() {
  const { app, BrowserWindow } = require('electron');
  const stub = await startStubLlmServer();
  const base = `http://127.0.0.1:${stub.port}`;

  process.env.DEEPSEEK_API_KEY = 'c8-test-ds-key';
  process.env.DEEPSEEK_BASE_URL = `${base}/deepseek/chat/completions`;
  process.env.DOUBAO_API_KEY = 'c8-test-db-key';
  process.env.DOUBAO_BASE_URL = `${base}/doubao/chat/completions`;
  process.env.GEMINI_API_KEY = 'c8-test-gm-key';
  process.env.GEMINI_BASE_URL = `${base}/gemini/chat/completions`;

  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c8-ud-'));
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c8-proj-'));
  fs.writeFileSync(path.join(tmpProj, 'README.md'), '# C8 测试项目\n');

  app.setPath('userData', tmpUserData);
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_MODE__ = true;
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;
  global.__TEST_CODEX_MISSING__ = true;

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

  // 确保豆包、DeepSeek、GPT 在 UI 可选
  await js(`(() => {
    providerStatus = ['deepseek','openai','kimi','gemini','doubao'].map((id) => ({
      id, label: id, keyEnv: 'X', hasKey: true, authKind: 'key', availability: 'ready', error: null,
    }));
    refreshComposer();
    if (window.V32Shell) window.V32Shell.refresh();
    return true;
  })()`);
  await sleep(150);

  await runCase('C8-E1（#16/#18）全部 AI 各成员独立对话、发给 AI 历史严格隔离、回退写明且左下角花费跟着变', async () => {
    // 1) 打开「豆包」全局私聊，发一条消息
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="doubao"]').click(); true`);
    await sleep(250);
    assert.strictEqual(await js(`selection`), 'doubao');

    const beforeSpendText = await js(`document.querySelector('#v32-quota .v32-qh').textContent.trim()`);
    assert.ok(beforeSpendText.includes('¥0.00'), '初始花费应为 ¥0.00, got ' + beforeSpendText);

    await js(`(() => {
      const box = document.getElementById('box');
      box.value = '豆包专属暗号_DB_ONLY';
      document.getElementById('send').click();
      return true;
    })()`);
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if (await js(`!isSending && document.getElementById('log').textContent.includes('豆包回复')`)) break;
    }
    const dbLog = await js(`(document.querySelector('#log .single-thread.active') || document.getElementById('log')).textContent`);
    assert.ok(dbLog.includes('豆包专属暗号_DB_ONLY'), '豆包窗口应有自己的消息');
    assert.ok(dbLog.includes('豆包回复'), '豆包窗口应收到回复');

    // 检查左下角花费已更新（数值大于 0）
    await sleep(200);
    const afterSpendText = await js(`document.querySelector('#v32-quota .v32-qh').textContent.trim()`);
    const spendMatch = afterSpendText.match(/¥([\d.]+)/);
    assert.ok(spendMatch && parseFloat(spendMatch[1]) > 0, '私聊后左下角花费应实时增长, got: ' + afterSpendText);

    // 2) 切换到 DeepSeek 全局私聊：绝不能看到豆包的聊天记录
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="deepseek"]').click(); true`);
    await sleep(300);
    assert.strictEqual(await js(`selection`), 'deepseek');
    const dsEmptyLog = await js(`(document.querySelector('#log .single-thread.active') || document.getElementById('log')).textContent`);
    assert.strictEqual(dsEmptyLog.includes('豆包专属暗号_DB_ONLY'), false, '切到 DeepSeek 不得看到豆包的记录');

    const reqBeforeDs = stub.recordedRequests.length;
    await js(`(() => {
      const box = document.getElementById('box');
      box.value = 'DeepSeek专属暗号_DS_ONLY';
      document.getElementById('send').click();
      return true;
    })()`);
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if (await js(`!isSending && (document.querySelector('#log .single-thread.active') || document.getElementById('log')).textContent.includes('DeepSeek回复')`)) break;
    }
    const dsReqs = stub.recordedRequests.slice(reqBeforeDs);
    const dsSentAllText = JSON.stringify(dsReqs);
    assert.strictEqual(dsSentAllText.includes('豆包专属暗号_DB_ONLY'), false, '发给 DeepSeek 的历史不得包含豆包对话');
    assert.ok(dsSentAllText.includes('DeepSeek专属暗号_DS_ONLY'));

    // 3) 切回豆包：豆包的原对话还在，且看不到 DeepSeek 的对话
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="doubao"]').click(); true`);
    await sleep(300);
    const dbBackLog = await js(`(document.querySelector('#log .single-thread.active') || document.getElementById('log')).textContent`);
    assert.ok(dbBackLog.includes('豆包专属暗号_DB_ONLY'), '切回豆包时原对话必须在');
    assert.strictEqual(dbBackLog.includes('DeepSeek专属暗号_DS_ONLY'), false, '切回豆包不得混入 DeepSeek 记录');

    // 4) 切到 Gemini 私聊，触发额度不足回退 DeepSeek：消息留在 Gemini 私聊且明确写明回退
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="gemini"]').click(); true`);
    await sleep(300);
    await js(`(() => {
      const box = document.getElementById('box');
      box.value = 'Gemini专属测试_FALLBACK';
      document.getElementById('send').click();
      return true;
    })()`);
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if (await js(`!isSending && document.querySelectorAll('#log .single-thread.active .reply-meta.fallback').length >= 1`)) break;
    }
    const fbInfo = await js(`(() => {
      const active = document.querySelector('#log .single-thread.active') || document.getElementById('log');
      return {
        logText: active.textContent,
        fallbackMeta: [...active.querySelectorAll('.reply-meta.fallback')].map((n) => n.textContent.trim()),
      };
    })()`);
    assert.ok(fbInfo.logText.includes('Gemini专属测试_FALLBACK'));
    assert.ok(fbInfo.fallbackMeta.some((t) => t.includes('Gemini 额度不足') && t.includes('已回退 DeepSeek')), '回退提示必须写明: ' + JSON.stringify(fbInfo.fallbackMeta));

    // 切去 DeepSeek 再切回 Gemini：带回退的消息依然留在 Gemini 自己独立的私聊里
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="deepseek"]').click(); true`);
    await sleep(250);
    assert.strictEqual(await js(`(document.querySelector('#log .single-thread.active') || document.getElementById('log')).textContent.includes('Gemini专属测试_FALLBACK')`), false, 'DeepSeek 私聊不得混入 Gemini 回退消息');
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="gemini"]').click(); true`);
    await sleep(250);
    assert.strictEqual(await js(`(document.querySelector('#log .single-thread.active') || document.getElementById('log')).textContent.includes('Gemini专属测试_FALLBACK')`), true, '切回 Gemini 时原回退消息仍在');
  });

  await runCase('C8-E2（#17/⑩）聊天区可滚、新消息贴底、往上翻不被强拉、弹性滚动生效且不干扰输入框', async () => {
    const res = await js(`(async () => {
      const log = document.getElementById('log');
      log.textContent = '';
      for (let i = 1; i <= 40; i++) {
        const u = document.createElement('div');
        u.className = 'msg me';
        u.textContent = '长历史消息 #' + i;
        log.appendChild(u);
        const r = document.createElement('div');
        r.className = 'single-reply';
        const c = document.createElement('div');
        c.className = 'single-reply-content';
        const b = document.createElement('div');
        b.className = 'msg ai';
        c.appendChild(b);
        window.V32Shell.formatMessageBody(b, Array.from({ length: 8 }, (_, k) => '第 ' + (k + 1) + ' 行内容 #' + i).join('\\n'), { toggleHost: c });
        r.appendChild(c);
        log.appendChild(r);
      }
      window.__scrollChatToBottom(log, true);
      const maxScroll = log.scrollHeight - log.clientHeight;
      const atBottomTop = log.scrollTop;

      // 往上翻到中间位置，触发 scroll 事件更新贴底状态
      log.scrollTop = Math.round(maxScroll * 0.3);
      log.dispatchEvent(new Event('scroll'));
      const scrolledUpTop = log.scrollTop;

      // 模拟流式新内容追加（非强制贴底）：不得把用户强拉回底部
      const extra = document.createElement('div');
      extra.className = 'msg ai';
      extra.textContent = '新流式到达内容';
      log.appendChild(extra);
      window.__scrollChatToBottom(log, false);
      const afterIncomingTop = log.scrollTop;

      // 点第一条折叠消息「展开全部」后仍可滚动
      const foldBtn = log.querySelector('.v32-fold-toggle');
      if (foldBtn) foldBtn.click();

      // 滚回顶部测试弹性滚动（触顶上拉 deltaY < 0 产生正向位移）
      log.scrollTop = 0;
      log.dispatchEvent(new Event('scroll'));
      log.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rubberTopTransform = log.style.transform;

      // 强制新消息贴底时立即重置弹性偏移
      window.__scrollChatToBottom(log, true);
      const afterResetTransform = log.style.transform;
      const boxBound = document.getElementById('box').dataset.rubberBound || '';
      const treeBound = document.getElementById('v32-project-tree').dataset.rubberBound || '';

      return {
        maxScroll,
        atBottomTop,
        scrolledUpTop,
        afterIncomingTop,
        rubberTopTransform,
        afterResetTransform,
        boxBound,
        treeBound,
      };
    })()`);

    assert.ok(res.maxScroll > 1000, '聊天区应有足够滚动空间');
    assert.ok(Math.abs(res.atBottomTop - res.maxScroll) <= 4, '初始应贴底');
    assert.strictEqual(res.afterIncomingTop, res.scrolledUpTop, '往上翻后新消息到达不得强行拉回底部');
    assert.ok(res.rubberTopTransform.includes('translate3d(0px,') || res.rubberTopTransform.includes('translate3d(0,'), '触顶上拉应产生弹性位移, got ' + res.rubberTopTransform);
    assert.strictEqual(res.afterResetTransform, '', '强制贴底应清零弹性偏移');
    assert.strictEqual(res.boxBound, '', '输入框内部不得加弹性滚动');
    assert.strictEqual(res.treeBound, '1', '左栏项目树必须绑定弹性滚动');
  });

  await runCase('C8-E3（④/#20/⑥/⑦/⑧）去「由 X 回答」、改名/归档线性图标、删模式菜单负责人私聊、角色名改名', async () => {
    services.spacesManager.createSpace({ rawDir: tmpProj, name: 'C8测试项目' });
    const listRes = services.spacesManager.listSpaces();
    const proj = listRes.spaces.find((s) => s.name === 'C8测试项目');
    services.spacesManager.selectSpace(proj.spaceId);
    await sleep(450);

    await js(`(() => {
      providerStatus = ['deepseek','openai','kimi','gemini','doubao'].map((id) => ({
        id, label: id, keyEnv: 'X', hasKey: true, authKind: 'key', availability: 'ready', error: null,
      }));
      refreshComposer();
      if (window.V32Shell) window.V32Shell.refresh();
      return true;
    })()`);
    await sleep(150);

    const check = await js(`(() => {
      const hint = document.getElementById('v32-comp-hint');
      const hintVisible = hint && getComputedStyle(hint).display !== 'none';
      const hintText = hint ? hint.textContent.trim() : '';
      const projOps = [...document.querySelectorAll('.v32-proj-row .v32-proj-op')].map((b) => ({
        title: b.title,
        text: b.textContent.trim(),
        hasSvg: Boolean(b.querySelector('svg')),
      }));
      const leaderTag = document.querySelector('#v32-dm-leader .v32-tag')?.textContent.trim() || '';
      const writerTags = [...document.querySelectorAll('.v32-dm[data-dm-member] .v32-tag')].map((t) => t.textContent.trim());

      document.getElementById('v32-mode-btn').click();
      const modeItems = [...document.querySelectorAll('#v32-popover .v32-pop-item')].map((b) => b.textContent.trim());
      document.getElementById('v32-mode-btn').click();

      return { hintVisible, hintText, projOps, leaderTag, writerTags, modeItems };
    })()`);

    assert.strictEqual(check.hintVisible, false, '正常状态下应去掉输入框顶上「由 X 回答」行, got: ' + check.hintText);
    assert.ok(!check.hintText.includes('由 ') && !check.hintText.includes('额度扣'));
    assert.ok(check.projOps.length >= 2);
    assert.strictEqual(check.projOps[0].title, '改名');
    assert.strictEqual(check.projOps[0].text, '', '改名按钮应为纯图标不留文字');
    assert.strictEqual(check.projOps[0].hasSvg, true);
    assert.strictEqual(check.projOps[1].title, '归档');
    assert.strictEqual(check.projOps[1].text, '', '归档按钮应为纯图标不留文字');
    assert.strictEqual(check.projOps[1].hasSvg, true);

    assert.strictEqual(check.leaderTag, '项目经理');
    assert.ok(check.writerTags.every((t) => t === '工程师' || t === '评审专家' || t === '测试工程师'), '成员角色应全部改新名: ' + JSON.stringify(check.writerTags));
    assert.strictEqual(check.modeItems.length, 3, '模式菜单应只有 3 项: ' + JSON.stringify(check.modeItems));
    assert.strictEqual(check.modeItems.some((t) => t.includes('负责人私聊') || t.includes('谈需求')), false, '模式菜单不得再包含负责人私聊');
  });

  await runCase('C8-E4（⑤）需求入口改到主群：在主群发需求走真实 IPC 不跳转私聊，计划卡直接出现在主群', async () => {
    await js(`(() => {
      window.V32Shell.enterMainGroup();
      const sel = document.getElementById('space-leader-select');
      if (sel) {
        sel.value = 'deepseek';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    })()`);
    await sleep(150);

    // 在主群输入需求并点「出计划」（或直接发送）走真实主进程 leader:propose/leader:message
    await js(`(() => {
      const box = document.getElementById('box');
      box.value = '帮我做个首页宣传页';
      document.getElementById('v32-plan-btn').click();
      return true;
    })()`);

    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const hasCard = await js(`Boolean(document.querySelector('#group-log .v32-plan'))`);
      if (hasCard) break;
    }

    const mainRes = await js(`(() => {
      const st = window.V32Shell.getState();
      const gl = document.getElementById('group-log');
      const planCard = gl ? gl.querySelector('.v32-plan') : null;
      return {
        activeView: st.activeView,
        groupLogVisible: gl && getComputedStyle(gl).display !== 'none',
        hasPlanCardInMainGroup: Boolean(planCard),
        planText: planCard ? planCard.textContent : '',
      };
    })()`);

    assert.strictEqual(mainRes.activeView, 'chat', '主群发需求/出计划应留在主群不跳私聊');
    assert.strictEqual(mainRes.groupLogVisible, true, '主群聊天区应保持可见');
    assert.strictEqual(mainRes.hasPlanCardInMainGroup, true, '真实计划卡必须出现在主群 #group-log 里');
    assert.ok(mainRes.planText.includes('批准'), '计划卡应含批准按钮');
  });

  // C8-E8: 「全部 AI」列出所有已配置 AI（含智谱 GLM、自定义 MiniMax），未配置灰显点开去设置
  await runCase('C8-E8: 全部 AI 含智谱 GLM 与自定义 MiniMax，未配置项灰显且点开去设置', async () => {
    // 先通过设置桥接配置智谱 key + 添加自定义 MiniMax 服务
    const setupRes = await js(`(async () => {
      const r1 = await window.settingsBridge.keysSet({ providerId: 'zhipu', apiKey: 'zhipu-id.secret-123456' });
      const r2 = await window.settingsBridge.keysAddCustom({
        name: 'MiniMax',
        baseUrl: 'https://api.minimaxi.com/v1',
        apiKey: 'minimax-key-9876543210',
        model: 'MiniMax-M4',
        declaredVendor: 'minimax',
      });
      await window.checkProviders();
      window.V32Shell.refreshAll();
      // 展开「全部 AI」抽屉
      const row = document.getElementById('v32-all-ai-row');
      const drawer = document.getElementById('v32-global-drawer');
      if (row && drawer && !drawer.classList.contains('open')) row.click();
      const items = Array.from(document.querySelectorAll('#v32-global-drawer .v32-row')).map((el) => ({
        id: el.dataset.gai,
        availability: el.dataset.availability || '',
        unconfigured: el.classList.contains('unconfigured'),
        custom: el.dataset.customAi === 'true',
        text: el.textContent.trim(),
      }));
      return { r1Ok: Boolean(r1 && r1.ok), r2Ok: Boolean(r2 && r2.ok), customId: r2 && r2.customProvider && r2.customProvider.id, items };
    })()`);

    assert.strictEqual(setupRes.r1Ok, true, '配置智谱 key 应成功');
    assert.strictEqual(setupRes.r2Ok, true, '添加自定义 MiniMax 服务应成功');
    assert.ok(setupRes.customId, '应返回自定义 MiniMax id');

    const zhipuItem = setupRes.items.find((i) => i.id === 'zhipu');
    assert.ok(zhipuItem, '全部 AI 列表必须包含智谱 GLM');
    assert.strictEqual(zhipuItem.availability, 'ready', '已配 key 的智谱 GLM 应为 ready');
    assert.strictEqual(zhipuItem.unconfigured, false, '已配 key 的智谱 GLM 不应灰显');

    const mmItem = setupRes.items.find((i) => i.id === setupRes.customId);
    assert.ok(mmItem, '全部 AI 列表必须包含设置里新增的自定义 MiniMax');
    assert.strictEqual(mmItem.availability, 'ready', '自定义 MiniMax 应为 ready');
    assert.strictEqual(mmItem.custom, true, '应标记为自定义服务');
    assert.ok(mmItem.text.includes('MiniMax'), '自定义服务应显示名称 MiniMax');

    // 点已配置的智谱 GLM → 进入智谱独立私聊
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="zhipu"]').click()`);
    await sleep(250);
    const zpHeader = await js(`({ title: document.getElementById('v32-hd-title').textContent.trim(), settingsOpen: window.V32Shell.getState().settingsModalOpen })`);
    assert.ok(zpHeader.title.includes('智谱'), '点击智谱 GLM 应进入智谱私聊，实际：' + zpHeader.title);
    assert.strictEqual(zpHeader.settingsOpen, false, '已配置 AI 点击不应弹设置');

    // 点已配置的自定义 MiniMax → 进入 MiniMax 独立私聊
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai=' + JSON.stringify(${JSON.stringify(setupRes.customId)}) + ']').click()`);
    await sleep(250);
    const mmHeader = await js(`({ title: document.getElementById('v32-hd-title').textContent.trim(), settingsOpen: window.V32Shell.getState().settingsModalOpen })`);
    assert.ok(mmHeader.title.includes('MiniMax'), '点击 MiniMax 应进入 MiniMax 私聊，实际：' + mmHeader.title);
    assert.strictEqual(mmHeader.settingsOpen, false, '已配置自定义 AI 点击不应弹设置');

    // 未配置的 AI（如 kimi / qwen）应显示灰色，且点击后直接打开设置浮层
    const unconfItem = setupRes.items.find((i) => i.unconfigured);
    assert.ok(unconfItem, '应存在未配置灰显的 AI 项');
    assert.ok(unconfItem.text.includes('去设置'), '未配置项应带「去设置」提示');
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai=' + JSON.stringify(${JSON.stringify(unconfItem.id)}) + ']').click()`);
    await sleep(200);
    const opened = await js(`window.V32Shell.getState().settingsModalOpen`);
    assert.strictEqual(opened, true, '点击未配置（灰色）AI 应直接打开设置浮层');
    await js(`window.V32Shell.closeSettingsModal()`);
    await sleep(150);
  });

  // C8-E9: 旧共用记录迁移不丢消息——按发言人分到对应对话，分不清的放「旧记录」
  await runCase('C8-E9: 旧共用单聊记录按发言人拆分，无法识别的归入「旧记录」不丢失', async () => {
    const svc = global.__MY_AGENT_TEST_SERVICES__;
    assert.ok(svc && svc.spacesManager, '测试服务可用');
    const casualRt = svc.spacesManager.getRuntime('casual');
    assert.ok(casualRt && casualRt.single, 'casual 单聊运行时可用');

    // 模拟升级前的旧共用记录（没有 dmMemberId，user 消息没有 provider）
    const legacyFixtures = [
      { id: 'old-1', seq: 901, role: 'user', content: '旧问豆包1', status: 'complete', origin: 'public', requestId: 'old-req-db', createdAt: Date.now() - 50000 },
      { id: 'old-2', seq: 902, role: 'assistant', content: '旧豆包答1', provider: 'doubao', status: 'complete', origin: 'public', requestId: 'old-req-db', createdAt: Date.now() - 49000 },
      { id: 'old-3', seq: 903, role: 'user', content: '旧问GPT回退', status: 'complete', origin: 'public', requestId: 'old-req-fb', createdAt: Date.now() - 48000 },
      { id: 'old-4', seq: 904, role: 'assistant', content: '旧回退答', provider: 'deepseek', fallback: { from: 'openai', to: 'deepseek', error: 'QUOTA' }, status: 'complete', origin: 'public', requestId: 'old-req-fb', createdAt: Date.now() - 47000 },
      { id: 'old-5', seq: 905, role: 'user', content: '旧无配对孤立问题', status: 'complete', origin: 'public', createdAt: Date.now() - 46000 },
      { id: 'old-6', seq: 906, role: 'assistant', content: '旧无发言人回复', status: 'complete', origin: 'public', createdAt: Date.now() - 45000 },
      { id: 'old-7', seq: 907, role: 'notice', content: '旧无归属提示', status: 'complete', origin: 'public', createdAt: Date.now() - 44000 },
    ];
    casualRt.single.messages.push(...legacyFixtures);
    casualRt.single.seq = 907;

    // 检查拆分结果：一条不丢
    const part = svc.partitionSingleMessages(legacyFixtures);
    assert.strictEqual(part.assigned.length, legacyFixtures.length);
    assert.strictEqual(part.assigned[0], 'doubao');
    assert.strictEqual(part.assigned[1], 'doubao');
    assert.strictEqual(part.assigned[2], 'openai');
    assert.strictEqual(part.assigned[3], 'openai');
    assert.strictEqual(part.assigned[4], '__legacy__');
    assert.strictEqual(part.assigned[5], '__legacy__');
    assert.strictEqual(part.assigned[6], '__legacy__');
    assert.strictEqual(part.hasLegacy, true);
    assert.strictEqual(part.legacyCount, 3);

    // 渲染层实测：先切到豆包对话能看到「旧问豆包1 / 旧豆包答1」，且抽屉出现「旧记录」入口
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="doubao"]').click()`);
    await sleep(350);
    const dbCheck = await js(`({
      text: document.querySelector('#log .single-thread.active') ? document.querySelector('#log .single-thread.active').textContent : '',
      hasLegacyRow: Boolean(document.querySelector('#v32-global-drawer .v32-row[data-gai="__legacy__"]')),
    })`);
    assert.ok(dbCheck.text.includes('旧问豆包1') && dbCheck.text.includes('旧豆包答1'), '豆包对话应自动承接旧共用记录里的豆包消息');
    assert.ok(!dbCheck.text.includes('旧无配对孤立问题'), '无法归属的消息不应混入豆包对话');
    assert.strictEqual(dbCheck.hasLegacyRow, true, '存在分不清发言人的旧消息时，全部 AI 抽屉应出现「旧记录」入口');

    // 点「旧记录」入口 → 展示全部 3 条无法归属的旧消息，且输入框为只读提示态
    await js(`document.querySelector('#v32-global-drawer .v32-row[data-gai="__legacy__"]').click()`);
    await sleep(350);
    const legacyCheck = await js(`({
      title: document.getElementById('v32-hd-title').textContent.trim(),
      text: document.querySelector('#log .single-thread.active') ? document.querySelector('#log .single-thread.active').textContent : '',
      boxDisabled: document.getElementById('box').disabled,
    })`);
    assert.ok(legacyCheck.title.includes('旧记录'), '顶栏应显示「旧记录」');
    assert.ok(legacyCheck.text.includes('旧无配对孤立问题'), '旧记录应保留无配对孤立问题');
    assert.ok(legacyCheck.text.includes('旧无发言人回复'), '旧记录应保留无发言人回复');
    assert.ok(legacyCheck.text.includes('旧无归属提示'), '旧记录应保留无归属提示');
    assert.strictEqual(legacyCheck.boxDisabled, true, '旧记录应为只读浏览态');
  });

  stub.server.close();
  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(tmpProj, { recursive: true, force: true }); } catch (_) {}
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
    console.error('C8 test fatal error:', err);
    if (process.versions && process.versions.electron) require('electron').app.exit(2);
    else process.exit(2);
  });
}
