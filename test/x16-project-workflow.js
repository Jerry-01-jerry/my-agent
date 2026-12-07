'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, shell } = require('electron');

async function run() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x16-')));
  const userData = path.join(tmp, 'user-data');
  const project = path.join(tmp, '入学说明会');
  const output = process.env.X16_SHOT_DIR || path.resolve(__dirname, '../docs/x16-assets');
  for (const dir of [userData, project, output]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(project, '说明会.txt'), '给新生介绍图书馆和校园服务。\n');
  fs.writeFileSync(path.join(project, 'deck.test.js'), `
    const { test } = require('node:test');
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    test('PowerPoint 包含演示文稿和两张幻灯片', () => {
      const bytes = fs.readFileSync('入学说明会.pptx');
      assert.equal(bytes.subarray(0, 2).toString(), 'PK');
      for (const entry of ['ppt/presentation.xml', 'ppt/slides/slide1.xml', 'ppt/slides/slide2.xml']) {
        assert.ok(bytes.includes(entry), entry);
      }
    });
  `);
  app.setPath('userData', userData);
  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_SECRETS_PATH = path.join(userData, 'test-secrets.json');
  process.env.DEEPSEEK_API_KEY = 'x16-local-stub';
  process.env.DOUBAO_API_KEY = 'x16-local-stub';
  const opened = [];
  shell.showItemInFolder = file => opened.push(['reveal', file]);
  shell.openPath = async file => { opened.push(['open', file]); return ''; };
  const ready = ['deepseek', 'doubao', 'openai'];
  let picks = 0;
  global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => {
    picks++;
    return { cancelled: false, filePath: project };
  };
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({ available: ready.includes(id) });
  global.__TEST_CONFIRM_DIALOG_HOOK__ = ({ title }) => {
    // X26 文案：原生合并确认保留，标题改为用户操作。
    assert.match(title, /^(确认合并改动|确认撤销本轮改动)/);
    return true;
  };
  const ds = require('../providers/deepseek');
  const doubao = require('../providers/doubao');
  const openai = require('../providers/openai');
  openai.getCliAvailability = async () => ({ available: true });
  let failedCli = 0;
  let talk = 0;
  let plans = 0;
  let engineer = 0;
  let reviewer = 0;
  const modelReply = (model, content, extra = {}) => ({
    ok: true, observedModel: model, message: { content, ...extra },
    usage: { inputTokens: 100, outputTokens: 30 },
  });
  const useTool = (model, stage, name, args) => modelReply(model, '', {
    tool_calls: [{ id: 'tool-' + stage, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  });
  ds.projectChat = async (messages, options) => {
    if (options.leaderMode) {
      plans++;
      assert.match(messages.map(m => m.content).join('\n'), /两页入学说明会 PPT/);
      await delay(750);
      options.onReasoning?.('先核对新生说明会的主题与两页结构。');
      await delay(700);
      options.onReasoning?.('\n安排工程师生成 PPT，测试后交给另一家复核。');
      await delay(1600);
      return modelReply(options.model, JSON.stringify({
        goal: '制作两页入学说明会 PPT',
        statusSummary: '已有说明会素材与文件验证测试。',
        acceptance: [{ id: 'A1', text: '交付两页 .pptx，介绍图书馆与校园服务' }],
        testCommand: 'node --test deck.test.js',
        roundPlan: {
          title: '入学说明会演示文稿',
          tasks: [{
            id: 'T1', title: '制作两页演示文稿', providerId: 'openai', model: 'codex-cli',
            strength: 'default', selectionReason: '读取素材并产出演示文稿', capability: 'projectWrite',
            writeScope: ['入学说明会.pptx'], acceptanceIds: ['A1'], instruction: '使用说明会素材生成入学说明会.pptx',
          }],
        },
      }));
    }
    if (!options.tools?.length) {
      talk++;
      await delay(250);
      options.onDelta?.('首页介绍图书馆，第二页介绍校园服务。');
      return modelReply(options.model, '首页介绍图书馆，第二页介绍校园服务。我按刚才聊的出计划？');
    }
    engineer++;
    await delay(600);
    if (engineer === 1) {
      assert.match(messages.map(item => item.content).join('\n'), /外部写手已中止/);
      return useTool(options.model, engineer, 'read_file', { path: '说明会.txt' });
    }
    if (engineer === 2) {
      assert.ok(options.tools.some(tool => tool.function.name === 'create_pptx'));
      return useTool(options.model, engineer, 'create_pptx', {
        path: '入学说明会.pptx', title: '入学说明会',
        slides: [
          { title: '欢迎来到图书馆', bullets: ['办借阅证', '预约自习座位'] },
          { title: '校园服务', bullets: ['在服务大厅办理校园卡', '关注校内活动'] },
        ],
      });
    }
    return modelReply(options.model, '两页 PPT 已生成。');
  };
  ds.chat = ds.projectChat;
  doubao.projectChat = async (messages, options) => {
    reviewer++;
    await delay(650);
    if (/审查整个功能/.test(messages[0].content)) {
      return modelReply(options.model, JSON.stringify({ findings: [], checked: ['A1'] }));
    }
    return modelReply(options.model, JSON.stringify({ verdict: 'approve', findings: [], reason: '目标与文件范围一致' }));
  };
  doubao.chat = doubao.projectChat;

  require('../main');
  const registry = global.__MY_AGENT_TEST_SERVICES__.workerRegistry;
  registry.getExecutor('openai').start = (_task, _binding, { signal }) => ({
    result: (async () => {
      failedCli++;
      await delay(1200, null, { signal });
      return { ok: false, error: 'TIMEOUT', detail: 'Codex 执行超时（>120 秒）' };
    })(),
  });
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
  async function waitFor(source) {
    for (const deadline = Date.now() + 14000; Date.now() < deadline;) {
      if (await js(source)) return;
      await delay(35);
    }
    const state = await js('document.querySelector("#main-pane").innerText.slice(-2400)');
    assert.fail('等待超时 ' + source + '\n' + state);
  }
  const shot = async name => {
    await js('window.__scrollChatToBottom?.(document.querySelector("#group-log"), true)');
    await delay(120);
    fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG());
  };
  const type = value => js(`(() => {
    const box = document.querySelector('#box');
    box.value = ${JSON.stringify(value)};
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#send').click();
  })()`);
  const displayed = text => `document.querySelector("#group-log").innerText.includes(${JSON.stringify(text)})`;
  const lastResult = 'window.UiLeaderInline.getSummary().state?.project?.lastRun';
  let passed = 0;
  let failed = 0;
  try {
    await waitFor('Boolean(window.V32Shell && providerStatus.some(p => p.id === "deepseek" && p.availability === "ready"))');
    await js('document.querySelector("[aria-label=新建项目]").click()');
    await waitFor('document.querySelector("#v32-new-project-leader")?.open');
    assert.equal(await js('document.querySelector("#v32-new-project-leader select").value'), 'deepseek');
    assert.equal(picks, 0);
    await shot('01-选择项目经理.png');
    await js('document.querySelector("#v32-new-project-leader button[value=continue]").click()');
    await waitFor('currentSpaceId !== "casual" && currentSpaceMeta()?.leaderBinding.providerId === "deepseek" && selection === "group"');
    assert.deepEqual(await js('currentSpaceMeta().memberIds'), ['deepseek']);
    assert.equal(await js('document.querySelectorAll("[data-dm-member]").length'), 0);
    await shot('02-新项目主群.png');
    passed++;

    await type('请制作两页入学说明会 PPT，主题是图书馆和校园服务。');
    await waitFor(displayed('我按刚才聊的出计划？'));
    assert.equal(talk, 1);
    assert.equal(plans + failedCli + engineer, 0);
    await shot('03-主群聊需求.png');
    passed++;

    await type('开始吧');
    await waitFor(displayed('正在出计划'));
    await shot('04-开始出计划.png');
    await waitFor(displayed('安排工程师生成 PPT'));
    await shot('05-实时思考.png');
    await waitFor('Boolean(document.querySelector("#group-log [data-work-approval]"))');
    assert.equal(plans, 1);
    assert.equal(failedCli + engineer, 0);
    assert.deepEqual(await js('currentSpaceMeta().memberIds'), ['deepseek']);
    assert.equal(await js('document.querySelectorAll("#group-log [data-drafting-card-id]").length'), 0);
    const id = await js('currentSpaceId');
    const budgets = path.join(userData, 'r9-members', 'spaces', id, 'budgets');
    const dailyFile = fs.readdirSync(budgets).find(file => file.startsWith('owner-chat-') && file.endsWith('.json'));
    const daily = JSON.parse(fs.readFileSync(path.join(budgets, dailyFile), 'utf8'));
    assert.deepEqual(new Set(Object.values(daily.reservations).map(call => call.purpose)), new Set(['owner_chat', 'drafting']));
    assert.ok(Object.values(daily.reservations).every(call => call.status === 'settled'));
    assert.match(await js('document.querySelector("[data-work-approval]").innerText'), /开工成员[\s\S]*GPT[\s\S]*开工/);
    assert.equal(await js('document.querySelector("[data-work-approval] .v32-roster-sel").value'), 'deepseek');
    assert.equal(await js('document.querySelector("[data-work-approval] .v32-think-box").open'), false);
    await shot('06-带阵容的开工卡.png');
    passed++;

    await js(`(() => {
      const card = document.querySelector('#group-log [data-work-approval]');
      const writer = card.querySelector('.v32-roster-sel');
      writer.value = 'openai';
      writer.dispatchEvent(new Event('change', { bubbles: true }));
      card.querySelector('button.pri').click();
    })()`);
    await waitFor('currentSpaceMeta().memberIds.includes("openai") && currentSpaceMeta().memberIds.includes("doubao")');
    await waitFor('Boolean(document.querySelector("[data-dm-member=openai]") && document.querySelector("[data-dm-member=doubao]"))');
    await waitFor(displayed('开始 制作两页演示文稿'));
    await shot('07-阵容进群开始工作.png');
    passed++;

    await waitFor(displayed('已接手（GPT（Codex CLI） 超时'));
    await shot('08-Codex超时自动接手.png');
    await waitFor(displayed('已读 说明会.txt'));
    await waitFor(displayed('已制作演示文稿'));
    await shot('09-逐步更新进度.png');
    assert.equal(failedCli, 1);
    passed++;

    await waitFor(displayed('批准合并'));
    await shot('10-测试复核后确认合并.png');
    await js(`[...document.querySelectorAll('#group-log button')].find(b => /^批准合并$/.test(b.textContent))?.click()`);
    await waitFor(`${lastResult}?.status === 'completed'`);
    assert.equal(await js(displayed('已完成，交付文件在项目文件夹。')), true);
    assert.equal(await js(displayed('打开文件')), true);
    assert.equal(await js(displayed('在访达中显示')), true);
    assert.ok(fs.readFileSync(path.join(project, '入学说明会.pptx')).includes('ppt/presentation.xml'));
    assert.ok(reviewer >= 1);
    assert.deepEqual(ipcErrors, []);
    await shot('11-交付文件.png');
    for (const label of ['打开文件', '在访达中显示']) {
      await js(`[...document.querySelectorAll('.v32-delivery button')].find(button => button.textContent === ${JSON.stringify(label)}).click()`);
    }
    for (const deadline = Date.now() + 2500; opened.length < 2 && Date.now() < deadline;) await delay(30);
    const deliveredFile = path.join(project, '入学说明会.pptx');
    assert.deepEqual(opened, [['open', deliveredFile], ['reveal', deliveredFile]]);
    passed++;

    await js(`(() => {
      const details = document.querySelector('.v32-delivery details');
      details.open = true;
      [...details.querySelectorAll('button')].find(button => button.textContent === '撤销上一轮').click();
    })()`);
    await waitFor(displayed('已撤销部分或全部交付改动。'));
    assert.equal(fs.existsSync(deliveredFile), false);
    assert.equal(await js(displayed('打开文件')), false);
    passed++;
  } catch (error) {
    failed++;
    console.error(error.stack);
  } finally {
    console.log(`${passed} passed, ${failed} failed`);
    await global.__MY_AGENT_TEST_SERVICES__?.spacesManager.flushAll();
    app.exit(failed ? 1 : 0);
  }
}

if (require.main === module || process.versions.electron) {
  if (!app) throw Error('请用 Electron 运行 test/x16-project-workflow.js');
  run().catch(error => {
    console.error(error.stack);
    console.log('0 passed, 1 failed');
    app.exit(1);
  });
}
