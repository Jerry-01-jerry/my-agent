'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

async function run() {
  console.log('X15: starting Electron production main and local model stubs');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x15-')));
  const userData = path.join(tmp, 'user-data');
  const project = path.join(tmp, 'project');
  fs.mkdirSync(userData);
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const output = process.env.X15_SHOT_DIR || path.resolve(__dirname, '../docs/x15-assets');
  fs.mkdirSync(output, { recursive: true });

  app.setPath('userData', userData);
  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_SECRETS_PATH = path.join(userData, 'test-secrets.json');
  process.env.DEEPSEEK_API_KEY = 'x15-local-stub';
  process.env.DOUBAO_API_KEY = 'x15-local-stub';
  global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ cancelled: false, filePath: project });
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({ available: id === 'deepseek' || id === 'doubao' });
  const ds = require('../providers/deepseek');
  const doubao = require('../providers/doubao');
  const openai = require('../providers/openai');
  openai.getCliAvailability = async () => ({ available: false, error: 'CLI_NOT_FOUND' });

  let chats = 0;
  let drafts = 0;
  let doubaoCalls = 0;
  const stubReply = async (options, first, last) => {
    await delay(500);
    options.onReasoning?.('先确认用户的需求，再给出简短回答。');
    await delay(600);
    options.onDelta?.(first);
    await delay(600);
    options.onDelta?.(last);
    return { ok: true, message: { content: first + last }, usage: { inputTokens: 120, outputTokens: 45 } };
  };
  ds.projectChat = async (_messages, options) => {
    if (options.leaderMode) {
      drafts++;
      const plan = {
        goal: '新增日期页',
        statusSummary: '已有测试入口。',
        acceptance: [{ id: 'A1', text: '页面显示今天的日期' }],
        testCommand: 'node --test',
        roundPlan: {
          title: '新增日期页',
          tasks: [{
            id: 'T1', title: '实现日期页', providerId: 'deepseek', model: 'deepseek-v4-pro',
            strength: 'high', selectionReason: '实现静态日期页', capability: 'projectWrite',
            writeScope: ['index.html', 'date.test.js'], acceptanceIds: ['A1'], instruction: '写日期页与测试',
          }],
        },
      };
      return { ok: true, message: { content: JSON.stringify(plan) }, usage: { inputTokens: 220, outputTokens: 180 } };
    }
    chats++;
    assert.equal(options.maxTokens, 4096);
    return stubReply(options, '你好！', chats === 1 ? '\n\n**我在。** 今天想先做什么？' : '\n\n**我在。** 我们先从需求开始。');
  };
  ds.chat = async (_messages, options) => stubReply(options, '你好！', ' 我是 DeepSeek。');
  doubao.chat = doubao.projectChat = async (_messages, options) => {
    doubaoCalls++;
    return stubReply(options, '你好！', '\n\n**我是豆包。** 可以先把需求聊清楚。');
  };

  require('../main');
  await app.whenReady();
  const win = BrowserWindow.getAllWindows()[0] ||
    await new Promise(resolve => app.once('browser-window-created', (_event, created) => resolve(created)));
  if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.setContentSize(1280, 800);

  const ipcErrors = [];
  win.webContents.on('console-message', details => {
    if (/No handler registered|Uncaught/.test(details.message)) ipcErrors.push(details.message);
  });
  const js = source => win.webContents.executeJavaScript(source);
  const waitFor = async (source) => {
    const deadline = Date.now() + 8000;
    do {
      if (await js(source)) return;
      await delay(25);
    } while (Date.now() < deadline);
    const state = await js('document.querySelector("#main-pane").innerText.slice(-1600)');
    assert.fail(`等待超时 ${source}\n${state}`);
  };
  const shot = async name => {
    fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG());
  };
  const type = (value, button = '#send') => js(`(() => {
    const box = document.querySelector('#box');
    box.value = ${JSON.stringify(value)};
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector(${JSON.stringify(button)}).click();
  })()`);

  let passed = 0;
  let failed = 0;
  try {
    await waitFor('Boolean(window.V32Shell && window.api)');
    const created = await js('window.api.spaceCreate({ name: "日期页项目", memberIds: ["deepseek", "doubao"] })');
    assert.equal(created.ok, true, JSON.stringify(created));
    const spaceId = created.spaceId || created.space.spaceId;
    await js(`window.api.spaceSelect({ spaceId: ${JSON.stringify(spaceId)} })`);
    await waitFor(`currentSpaceId === ${JSON.stringify(spaceId)} && providerStatus.some(p => p.id === 'deepseek' && p.availability === 'ready')`);
    await js('V32Shell.enterMainGroup()');
    await waitFor('document.querySelector(".v32-hd").innerText.includes("主群")');
    assert.equal(await js('document.querySelector("#box").placeholder'), '说点什么');

    await type('你好');
    await waitFor('document.querySelectorAll("#group-log [data-leader-stream] .v32-typing-dots i").length === 3');
    assert.equal(await js('document.querySelector("#group-log .v32-me-row .v32-me-avatar").textContent'), 'CH');
    await shot('main-01-thinking.png');
    await waitFor('document.querySelector("#group-log [data-leader-stream] .v32-think-body")?.textContent.includes("需求")');
    await waitFor('document.querySelector("#group-log [data-leader-stream] .v32-msg-md")?.textContent.includes("你好") || document.querySelector("#group-log [data-leader-stream] .msg.ai")?.textContent.includes("你好！")');
    await shot('main-02-streaming.png');
    await waitFor('Boolean(document.querySelector("#group-log .v32-leader-reply strong"))');
    assert.equal(await js('document.querySelectorAll("#group-log [data-drafting-card-id], #group-log [data-work-approval]").length'), 0);
    assert.equal(await js('document.querySelectorAll("#group-log .v32-leader-reply .v32-reply-act-btn[title=重试]").length'), 1);
    await shot('main-03-final.png');
    passed++;

    await js('document.querySelector("#group-log .v32-leader-reply button[title=重试]").click()');
    await waitFor('document.querySelector("#group-log .v32-leader-reply strong") && document.querySelector("#group-log").innerText.includes("从需求开始")');
    assert.equal(chats, 2);
    assert.equal(await js('document.querySelectorAll("#group-log .v32-me-row").length'), 1);
    passed++;

    await type('做一个静态网页，只显示今天的日期。', '#v32-plan-btn');
    // Muse 12-05 22:10 裁定 #51：出计划走项目日账本，只保留开工卡。
    await waitFor('Boolean(document.querySelector("#group-log [data-work-approval]"))');
    assert.equal(drafts, 1);
    assert.equal(await js('document.querySelectorAll("#group-log [data-drafting-card-id]").length'), 0);
    assert.equal(await js('document.querySelectorAll("#group-log [data-work-approval]").length'), 1);
    assert.match(await js('document.querySelector("#group-log [data-work-approval]").innerText'), /最多花 ¥[\d.]+[\s\S]*开工/);
    passed += 2;
    await waitFor('getComputedStyle(document.querySelector("#v32-hd-stop")).display === "none"');
    await js('window.__scrollChatToBottom(document.querySelector("#group-log"), true)');
    await delay(250);
    await waitFor(`(() => {
      const log = document.querySelector('#group-log').getBoundingClientRect();
      const card = document.querySelector('#group-log [data-work-approval]').getBoundingClientRect();
      return card.top >= log.top + 30 && card.bottom <= log.bottom - 100;
    })()`);
    await shot('plan-approval.png');

    await js('selectSingleMember("doubao")');
    await waitFor('selection === "doubao" && document.querySelector("#v32-plan-btn").hidden');
    assert.equal(await js('document.querySelector("#v32-escalate-btn").textContent'), '交给项目经理');
    await type('你好，豆包');
    await waitFor('Boolean(document.querySelector("#log .single-reply .v32-typing-dots"))');
    await waitFor('document.querySelector("#log .single-reply strong")?.textContent === "我是豆包。"');
    assert.equal(doubaoCalls, 1);
    await shot('doubao-dm.png');
    passed++;
    await js('document.querySelector("#log .single-thread.active .single-reply button[title=重试]").click()');
    await waitFor('Boolean(document.querySelector("#log .single-thread.active .single-reply .v32-typing-dots"))');
    await waitFor('document.querySelector("#log .single-thread.active .single-reply strong")?.textContent === "我是豆包。"');
    assert.equal(doubaoCalls, 2);
    assert.equal(await js('document.querySelectorAll("#log .single-thread.active .v32-me-row").length'), 1);
    passed++;

    await js('V32Shell.enterLeaderDm()');
    await type('你好，项目经理');
    await waitFor('Boolean(document.querySelector("#leader-log [data-leader-stream] .v32-typing-dots"))');
    await waitFor('Boolean(document.querySelector("#leader-log .v32-leader-reply strong"))');
    assert.equal(await js('document.querySelectorAll("#leader-log [data-drafting-card-id]").length'), 0);
    assert.equal(await js('document.querySelector("#leader-log .msg.me").textContent'), '你好，项目经理');
    passed++;
    const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==';
    const attached = await js(`V32Shell.addPendingImages([{ name: '日期页参考.png', mimeType: 'image/png',
      size: 70, dataUrl: ${JSON.stringify(pixel)} }])`);
    assert.equal(attached.ok, true);
    await type('');
    await waitFor('Boolean(document.querySelector("#leader-log .msg.me.v32-img-only img"))');
    await waitFor('document.querySelectorAll("#leader-log .v32-leader-reply strong").length === 2');
    assert.equal(await js('document.querySelector("#leader-log .msg.me.v32-img-only").textContent'), '');
    passed++;

    await js('V32Shell.enterMainGroup()');
    await type('@豆包 你怎么看？');
    await waitFor('Boolean(document.querySelector("#group-log .group-reply[data-author=doubao][data-status=complete] strong"))');
    const groupReply = '#group-log .group-reply[data-author=doubao][data-status=complete]';
    const beforeRetry = await js(`document.querySelector('${groupReply}').dataset.msgId`);
    const callsBeforeRetry = doubaoCalls;
    await js(`document.querySelector('${groupReply} button[title=重试]').click()`);
    await waitFor('Boolean(document.querySelector("#group-log .group-reply[data-author=doubao][data-status=streaming]"))');
    await waitFor(`Boolean(document.querySelector('${groupReply} strong'))`);
    assert.equal(await js(`document.querySelector('${groupReply}').dataset.msgId`), beforeRetry);
    assert.equal(doubaoCalls, callsBeforeRetry + 1);
    assert.equal(await js('Array.from(document.querySelectorAll("#group-log .msg.me")).filter(e => e.textContent.includes("你怎么看")).length'), 1);
    passed++;
    assert.deepEqual(ipcErrors, []);
  } catch (err) {
    failed++;
    console.error(err.stack);
  } finally {
    console.log(`${passed} passed, ${failed} failed`);
    await global.__MY_AGENT_TEST_SERVICES__?.spacesManager.flushAll();
    app.exit(failed ? 1 : 0);
  }
}

if (require.main === module || process.versions.electron) {
  if (!app) throw Error('请用 Electron 运行 test/x15-project-chat.js');
  run().catch(err => {
    console.error(err.stack);
    console.log('0 passed, 1 failed');
    app.exit(1);
  });
}
