'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, shell } = require('electron');

async function run() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x17-')));
  const userData = path.join(tmp, 'user-data');
  const project = path.join(tmp, '团队介绍PPT');
  const output = process.env.X17_SHOT_DIR || path.resolve(__dirname, '../docs/x17-assets');
  for (const dir of [userData, project, output]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(project, '团队资料.txt'), '我们是一支 5 人全栈与 AI 工程团队，负责智能协作产品研发。\n');

  app.setPath('userData', userData);
  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_SECRETS_PATH = path.join(userData, 'test-secrets.json');
  process.env.DEEPSEEK_API_KEY = 'x17-local-stub';
  process.env.DOUBAO_API_KEY = 'x17-local-stub';
  // 刻意不配 GEMINI_API_KEY / MOONSHOT_API_KEY / ZHIPU_API_KEY / QWEN_API_KEY，验 #58 隐藏未配 key 成员
  delete process.env.GEMINI_API_KEY;
  delete process.env.MOONSHOT_API_KEY;
  delete process.env.ZHIPU_API_KEY;
  delete process.env.QWEN_API_KEY;

  const opened = [];
  shell.showItemInFolder = file => opened.push(['reveal', file]);
  shell.openPath = async file => { opened.push(['open', file]); return ''; };

  // 仅 deepseek、doubao、openai 就绪；gemini/kimi/zhipu/qwen 未配置
  const ready = ['deepseek', 'doubao', 'openai'];
  global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ cancelled: false, filePath: project });
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({
    available: ready.includes(id),
    ...(ready.includes(id) ? {} : { error: 'NO_KEY' }),
  });
  global.__TEST_CONFIRM_DIALOG_HOOK__ = ({ title }) => {
    // X26 文案：原生合并确认保留，标题改为用户操作。
    assert.match(title, /^(确认合并改动|确认撤销本轮改动)/);
    return true;
  };

  const ds = require('../providers/deepseek');
  const doubao = require('../providers/doubao');
  const openai = require('../providers/openai');
  openai.getCliAvailability = async () => ({ available: true });

  let plans = 0;
  let engineerTurns = 0;
  let reviewerCalls = 0;
  let codexStarts = 0;

  const modelReply = (model, content, extra = {}) => ({
    ok: true,
    observedModel: model,
    message: { content, ...extra },
    usage: { inputTokens: 110, outputTokens: 35 },
  });
  const useTool = (model, stage, name, args) => modelReply(model, '', {
    tool_calls: [{ id: 'tool-' + stage, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  });

  ds.projectChat = async (messages, options) => {
    if (options.leaderMode) {
      plans++;
      await delay(250);
      options.onReasoning?.('已读取团队资料，安排内置工程师直接制作 6 页团队介绍 PPT，由宿主内置检查页数与文字。');
      await delay(250);
      return modelReply(options.model, JSON.stringify({
        goal: '制作 6 页团队介绍 PPT',
        statusSummary: '已有团队资料。',
        acceptance: [{ id: 'A1', text: '交付 6 页 team-intro.pptx，内容覆盖团队定位、成员与成果' }],
        testCommand: 'node --test verify-ppt.test.js',
        roundPlan: {
          title: '6 页团队介绍 PPT',
          tasks: [{
            id: 'T1',
            title: '制作 6 页团队介绍 PPT',
            // 故意输出 openai，验证 X17 Tail ① 自动默认切到内置 API 工程师（除非老板手动选 Codex CLI）
            providerId: 'openai',
            model: 'codex-cli',
            strength: 'default',
            selectionReason: '读取资料并制作演示文稿',
            capability: 'projectWrite',
            writeScope: ['team-intro.pptx', 'verify-ppt.test.js'],
            acceptanceIds: ['A1'],
            instruction: '读取团队资料.txt，使用 create_pptx 生成 6 页 team-intro.pptx',
          }],
        },
      }));
    }
    if (!options.tools?.length) {
      await delay(150);
      options.onDelta?.('收到，6 页结构覆盖定位、团队、项目、里程碑与合作方式。');
      return modelReply(options.model, '收到，6 页结构覆盖定位、团队、项目、里程碑与合作方式。我按刚才聊的出计划？');
    }
    engineerTurns++;
    const toolNames = options.tools.map(t => t.function.name);
    assert.equal(toolNames.includes('run_command'), false, '#56 文档交付不得提供 run_command');
    await delay(200);
    // 故意连读两次同一文件以触发连续相同状态行合并（×2）
    if (engineerTurns === 1 || engineerTurns === 2) {
      return useTool(options.model, engineerTurns, 'read_file', { path: '团队资料.txt' });
    }
    if (engineerTurns === 3) {
      return useTool(options.model, engineerTurns, 'create_pptx', {
        path: 'team-intro.pptx',
        title: '团队介绍',
        slides: [
          { title: '关于我们', bullets: ['5 人全栈与 AI 工程团队', '专注智能协作产品'] },
          { title: '核心能力', bullets: ['多模型编排与工具箱', '高可靠工程交付'] },
          { title: '成员分工', bullets: ['产品与架构设计', '前后端与质量保障'] },
          { title: '代表成果', bullets: ['桌面端多 AI 协作平台', '内置文档与图表工具箱'] },
          { title: '工作方式', bullets: ['小步快跑、独立复核', '每轮改动可追溯可撤销'] },
          { title: '联系合作', bullets: ['欢迎交流定制需求', '快速原型验证落地'] },
        ],
      });
    }
    return modelReply(options.model, '6 页团队介绍 PPT 已生成。');
  };
  ds.chat = ds.projectChat;

  doubao.projectChat = async (messages, options) => {
    reviewerCalls++;
    await delay(250);
    if (/审查整个功能/.test(messages[0].content)) {
      return modelReply(options.model, JSON.stringify({ findings: [], checked: ['A1'] }));
    }
    return modelReply(options.model, JSON.stringify({ verdict: 'approve', findings: [], reason: '6 页结构完整、内容清晰' }));
  };
  doubao.chat = doubao.projectChat;

  require('../main');
  const registry = global.__MY_AGENT_TEST_SERVICES__.workerRegistry;
  registry.getExecutor('openai').start = () => ({
    result: (async () => {
      codexStarts++;
      return { ok: false, error: 'TIMEOUT', detail: '不应在默认计划中启动 Codex CLI' };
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
    for (const deadline = Date.now() + 16000; Date.now() < deadline;) {
      if (await js(source)) return;
      await delay(35);
    }
    const state = await js('document.querySelector("#main-pane")?.innerText?.slice(-2400) || ""');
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

    // 1) #58：未配 key 的 Gemini/Kimi/智谱/千问 不出现在左栏「全部 AI」与新建项目经理下拉
    const sidebarText = await js('document.querySelector("#v32-sb")?.innerText || ""');
    assert.equal(/Gemini|千问|Kimi/.test(sidebarText), false, '#58 左侧栏不应出现未配 key 成员: ' + sidebarText);
    await js('document.querySelector("[aria-label=新建项目]").click()');
    await waitFor('document.querySelector("#v32-new-project-leader")?.open');
    const pickerOpts = await js('[...document.querySelectorAll("#v32-new-project-leader select option")].map(o => o.value)');
    assert.equal(pickerOpts.includes('gemini'), false, '#58 新建项目下拉不应含未配 key 的 Gemini');
    assert.equal(pickerOpts.includes('qwen'), false, '#58 新建项目下拉不应含未配 key 的千问');
    await shot('01-未配key已隐藏.png');
    await js('document.querySelector("#v32-new-project-leader button[value=continue]").click()');
    await waitFor('currentSpaceId !== "casual" && currentSpaceMeta()?.leaderBinding.providerId === "deepseek" && selection === "group"');
    passed++;

    // 2) 聊需求并触发出计划（Tail ①：默认内置 API 工程师，不默认 Codex CLI）
    await type('帮我做一份 6 页的团队介绍 PPT。');
    await waitFor(displayed('我按刚才聊的出计划？'));
    await type('开始吧');
    await waitFor('Boolean(document.querySelector("#group-log [data-work-approval]"))');
    assert.equal(plans, 1);
    const cardText = await js('document.querySelector("[data-work-approval]").innerText');
    assert.match(cardText, /DeepSeek/);
    const selectedWriter = await js('document.querySelector("[data-work-approval] select")?.value || ""');
    assert.notEqual(selectedWriter, 'openai', 'Tail ① 默认计划不得选中外部 Codex CLI');
    await shot('02-计划卡默认内置工程师.png');
    passed++;

    // 3) 点开工：一次成功、工具轮数 ≤ 4、群聊里有成员说话气泡、连续相同状态行合并 ×2、未分活的 openai 不进群
    await js('document.querySelector("#group-log [data-work-approval] button.pri").click()');
    await waitFor(displayed('请负责'));
    await waitFor(displayed('收到，我来做'));
    await waitFor(displayed('已完成'));
    await waitFor(displayed('我检查了'));
    await waitFor(displayed('批准合并'));
    assert.equal(codexStarts, 0, 'Tail ① 未选 Codex CLI 时不得启动 Codex');
    assert.ok(engineerTurns <= 4, `#56 文档交付工具轮数应显著少于改前，实际 ${engineerTurns}`);
    assert.equal(await js('currentSpaceMeta().memberIds.includes("openai")'), false, '#59 未分配任务的外部成员不应进群');
    assert.equal(await js('currentSpaceMeta().memberIds.includes("doubao")'), true, '复核员豆包应进群');
    await shot('03-群聊成员说话与合并进度.png');
    passed++;

    // 4) Tail ②：检查评审气泡/合并卡排在老板第一条消息下方，不会顶到最上方
    const orderOk = await js(`(() => {
      const log = document.querySelector('#group-log');
      const userMsg = log.querySelector('.msg.user, .v32-u-row, [data-role="user"]');
      const reviewArea = log.querySelector('.v32-c4-bubbles') || [...log.querySelectorAll('button')].find(b => /^批准合并$/.test(b.textContent));
      if (!userMsg || !reviewArea) return true;
      return Boolean(userMsg.compareDocumentPosition(reviewArea) & Node.DOCUMENT_POSITION_FOLLOWING);
    })()`);
    assert.equal(orderOk, true, 'Tail ② 复核气泡/合并卡必须排在老板第一条消息之后');
    await shot('04-复核气泡顺序与合并卡.png');
    passed++;

    // 5) 批准合并 → 完成，检查老板文件夹只多了 team-intro.pptx（#60）
    await js(`[...document.querySelectorAll('#group-log button')].find(b => /^批准合并$/.test(b.textContent))?.click()`);
    await waitFor(`${lastResult}?.status === 'completed'`);
    const deliveredFiles = fs.readdirSync(project).filter(f => f !== 'PROJECT.md').sort();
    assert.deepEqual(deliveredFiles, ['team-intro.pptx', '团队资料.txt'], '#60 老板文件夹只应多出 team-intro.pptx');
    const pptBytes = fs.readFileSync(path.join(project, 'team-intro.pptx'));
    assert.equal(pptBytes.subarray(0, 2).toString(), 'PK');
    for (let i = 1; i <= 6; i++) {
      assert.ok(pptBytes.includes(`ppt/slides/slide${i}.xml`), `缺少第 ${i} 页 slide${i}.xml`);
    }
    assert.ok(reviewerCalls >= 1);
    assert.deepEqual(ipcErrors, []);
    await shot('05-交付完成只多出pptx.png');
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
  if (!app) throw Error('请用 Electron 运行 test/x17-project-workflow.js');
  run().catch(error => {
    console.error(error.stack);
    console.log('0 passed, 1 failed');
    app.exit(1);
  });
}
