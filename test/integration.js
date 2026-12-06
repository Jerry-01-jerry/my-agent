// 端到端集成测试（真 Electron + 真 main.js / preload.js / index.html + 假 DeepSeek/Kimi 服务）：
//   npx electron test/integration.js
// 覆盖：自动分派、缺 key 预检回退、请求失败回退（不占轮次）、工具调用回灌、
// 联网回退、混合拆分、无效选择、Kimi 跨轮 reasoning 回灌、MAX_ROUNDS 上限。
require('./_isolate-env');
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { app, BrowserWindow } = require('electron');

// 隔离集成测试的 userData 目录，避免读写本机应用数据或触发后台外部额度轮询
const TEST_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-integ-ud-'));
app.setPath('userData', TEST_USER_DATA);
process.env.MY_AGENT_TEST_MODE = '1';

const NOTE_DIR = fs.mkdtempSync(path.join(os.homedir(), 'Desktop', 'my-agent-integ-'));
const NOTE_PATH = path.join(NOTE_DIR, 'qoder-test-note.txt');
const NOTE_ALIAS = '~/Desktop/' + path.basename(NOTE_DIR) + '/qoder-test-note.txt';
fs.writeFileSync(NOTE_PATH, '测试内容：今天晴，适合出门。', { flag: 'wx' });

const requests = [];
const interactionsRequests = [];
const configOnlyDshKey = crypto.randomBytes(32).toString('hex');
let testingConfigOnlyKey = true;
let interactionsError = null;
let chatCount = 0;

function frame(obj) {
  return 'data: ' + JSON.stringify(obj) + '\n\n';
}
function deltaFrame(delta, finish) {
  return frame({ choices: [{ index: 0, delta, finish_reason: finish || null }] });
}
function writeChunked(res, text, bytesPerChunk = 9) {
  const buf = Buffer.from(text, 'utf8');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let i = 0;
  const tick = () => {
    if (i >= buf.length) { res.end(); return; }
    res.write(buf.subarray(i, i + bytesPerChunk));
    i += bytesPerChunk;
    setImmediate(tick);
  };
  tick();
}

function lastUserText(body) {
  for (let i = body.messages.length - 1; i >= 0; i--) {
    if (body.messages[i].role === 'user') return body.messages[i].content;
  }
  return '';
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw);

    // Gemini Interactions 原生公开检索端点（阶段②公搜验收 + R5 错误透出）
    if (req.url === '/interactions') {
      interactionsRequests.push(body);
      if (interactionsError) {
        res.writeHead(interactionsError.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(interactionsError.body));
        return;
      }
      const stream =
        frame({ type: 'step.start', step: { type: 'google_search' } }) +
        frame({ type: 'step.delta', delta: { type: 'text', text: '公开检索结果：' } }) +
        frame({ type: 'step.delta', delta: { type: 'text', text: '今日空气优良。' } }) +
        frame({
          type: 'interaction.completed',
          interaction: {
            status: 'completed',
            steps: [
              {
                content: [
                  {
                    annotations: [
                      { type: 'url_citation', url: 'https://example.com/weather', title: '公开气象站' },
                    ],
                  },
                ],
              },
            ],
          },
        });
      writeChunked(res, stream);
      return;
    }

    requests.push(body);
    const user = lastUserText(body);
    const sys = (body.messages || []).find((m) => m.role === 'system')?.content || '';

    // 分类请求
    if (body.response_format && body.response_format.type === 'json_object') {
      const category = /防抖|代码/.test(user) ? 'code' : 'daily';
      writeChunked(res,
        deltaFrame({ content: `{"category":"${category}","provider":"x","reason":"x"}` }, 'stop') +
        'data: [DONE]\n\n');
      return;
    }

    // 负责人 DeepSeek Pro 专用响应（阶段② + 第六轮独立复核 + 第七轮 B 步找目录推荐）
    if (body.model === 'deepseek-v4-pro') {
      if (sys.includes('候选文件夹名单')) {
        const lines = user.split('\n');
        const idFor = (substr) => {
          const line = lines.find((l) => l.includes(substr));
          return line ? line.match(/-\s+(cand-\d+)\s+\|/)?.[1] : null;
        };
        const calcId = idFor('r7b-calc-proj') || idFor('r7c-int-calc');
        const altId = idFor('r7b-alt-proj');
        const envId = idFor('r7b-env-proj');
        const recObj = calcId
          ? {
              found: true,
              primary: { id: calcId, reason: '桌面上的计算器 Node 项目，与修复 bug 目标匹配' },
              alternatives: [
                ...(altId ? [{ id: altId, reason: '桌面上的备选项目' }] : []),
                ...(envId ? [{ id: envId, reason: '敏感目录（测试程序二次过滤）' }] : []),
              ],
              message: '已匹配到建议目录',
            }
          : {
              found: false,
              primary: null,
              alternatives: [],
              message: '没找到匹配的项目文件夹',
            };
        writeChunked(res, deltaFrame({ content: JSON.stringify(recObj) }, 'stop') + 'data: [DONE]\n\n');
        return;
      }
      if (sys.includes('只读理解当前项目目录')) {
        const draftObj = {
          goal: '把桌面上那个计算器项目的 bug 修了',
          statusSummary: 'calc.js 的 add 实现为减法',
          acceptance: [{ id: 'A1', text: 'add(2, 3) === 5 且测试退出码为 0' }],
          testCommand: 'node test.js',
          roundPlan: {
            title: '第 1 轮修复计划',
            tasks: [
              {
                id: 'T1',
                title: '修复 calc.js',
                providerId: 'openai',
                model: 'codex-cli',
                selectionReason: '需要修改项目代码',
                quotaSource: 'ChatGPT Plus 订阅',
                capability: 'projectWrite',
                writeScope: ['calc.js'],
                acceptanceIds: ['A1'],
                instruction: '修复 calc.js 中的 add',
                dependsOn: [],
              },
            ],
          },
        };
        writeChunked(res, deltaFrame({ content: JSON.stringify(draftObj) }, 'stop') + 'data: [DONE]\n\n');
        return;
      }
      if (sys.includes('独立代码复核专家')) {
        const testPassed = user.includes('通过：true');
        const reviewObj = testPassed
          ? {
              verdict: 'pass',
              unmetAcceptanceIds: [],
              evidence: [{ acceptanceId: 'A1', file: 'calc.js', summary: 'calc.add 实现正确且真实测试退出码 0' }],
              summary: 'DeepSeek Pro 独立复核通过',
            }
          : {
              verdict: 'fail',
              unmetAcceptanceIds: ['A1'],
              evidence: [],
              summary: '测试退出码非 0，需下一轮继续修复',
            };
        writeChunked(res, deltaFrame({ content: JSON.stringify(reviewObj) }, 'stop') + 'data: [DONE]\n\n');
        return;
      }
      if (sys.includes('逐项审核所有「成功」的子任务结果')) {
        const m = sys.match(/\[([^\]]+)\]/);
        const ids = m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
        const reviews = ids.map((id) => ({ taskId: id, verdict: 'pass', reason: '符合要求' }));
        writeChunked(res,
          deltaFrame({ content: JSON.stringify({ reviews }) }, 'stop') +
          'data: [DONE]\n\n');
        return;
      }
      if (sys.includes('撰写一份简洁、清晰的最终中文总结')) {
        writeChunked(res,
          deltaFrame({ content: '负责人总结：本地文件与公开检索任务均已按策略完成。' }, 'stop') +
          'data: [DONE]\n\n');
        return;
      }
      if (user.includes('慢速计划停止测试')) {
        const plan = {
          schemaVersion: 1,
          title: '慢速停止演练计划',
          tasks: [
            { id: 'T1', title: '慢速任务', providerId: 'deepseek', instruction: '执行慢速计划任务', kind: 'code', capability: 'text', dependsOn: [] },
            { id: 'T2', title: '后续任务', providerId: 'doubao', instruction: '承接 T1 结果', kind: 'chineseChat', capability: 'text', dependsOn: ['T1'] },
          ],
        };
        writeChunked(res, deltaFrame({ content: JSON.stringify(plan) }, 'stop') + 'data: [DONE]\n\n');
        return;
      }
      if (user.includes('请改版')) {
        const planV2 = {
          schemaVersion: 1,
          title: '本地文件与公开检索协作计划 v2',
          tasks: [
            { id: 'T1', title: '读本地天气笔记', providerId: 'deepseek', instruction: '请读一下 ' + NOTE_ALIAS + ' 并提取天气', kind: 'code', capability: 'localFiles', dependsOn: [] },
            { id: 'T2', title: '整理出行建议', providerId: 'doubao', instruction: '根据 T1 的结果写一句简短出行建议', kind: 'chineseChat', capability: 'text', dependsOn: ['T1'] },
            { id: 'T3', title: '检索公开气象', providerId: 'gemini', instruction: '联网查一下公开气象指数', kind: 'research', capability: 'publicWeb', dependsOn: [] },
          ],
        };
        writeChunked(res, deltaFrame({ content: JSON.stringify(planV2) }, 'stop') + 'data: [DONE]\n\n');
        return;
      }
      const planV1 = {
        schemaVersion: 1,
        title: '初版草案 v1',
        tasks: [
          { id: 'T1', title: '初版任务', providerId: 'deepseek', instruction: '初版简单回复', kind: 'code', capability: 'text', dependsOn: [] },
        ],
      };
      writeChunked(res, deltaFrame({ content: JSON.stringify(planV1) }, 'stop') + 'data: [DONE]\n\n');
      return;
    }

    chatCount++;
    const isKimi = /^kimi/.test(body.model);
    const isDoubao = /^doubao/.test(body.model);

    // GPT 请求一律 500，模拟接口失败回退
    if (/^gpt/.test(body.model)) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"upstream boom"}}');
      return;
    }

    // R5：503 过载（含伪造 key 与 HTML 标签，测脱敏与纯文本渲染；放前面避免被历史关键字抢先匹配）
    if (user.includes('R5-503报错测试') && !isKimi && !isDoubao) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{
        error: {
          code: 503,
          status: 'UNAVAILABLE',
          message: 'This model is currently experiencing high demand <img src=x> at https://api.test/v1?key=AIzaSySecretKey12345',
        },
      }]));
      return;
    }
    if (user.includes('R5-群聊503测试') && /^gemini/.test(body.model)) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{
        error: {
          code: 503,
          status: 'UNAVAILABLE',
          message: 'This model is currently experiencing high demand at https://api.test/v1?key=AIzaSyGroupSecret999',
        },
      }]));
      return;
    }

    // R4-A 正在说标记测试：先吐首段 chunk 停留片刻再正常完成，便于断言“正在说”出现后自动消失
    // 放在慢速停止测试之前，避免群聊历史中的「慢速停止测试」文本抢先匹配 5s 分支
    if (user.includes('正在说标记测试') && !isKimi && !isDoubao) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(deltaFrame({ content: '正在发言中…' }));
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.write(deltaFrame({ content: '发言完毕。' }, 'stop') + 'data: [DONE]\n\n');
          res.end();
        }
      }, 300);
      res.on('close', () => clearTimeout(timer));
      return;
    }

    // 群聊/计划流中停止测试：先吐一段 chunk 后挂起，等客户端 abort 关闭连接
    if ((user.includes('慢速停止测试') || user.includes('慢速计划任务')) && !isKimi && !isDoubao) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(deltaFrame({ content: '正在慢速流出…' }));
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.write(deltaFrame({ content: '超时补完' }, 'stop') + 'data: [DONE]\n\n');
          res.end();
        }
      }, 5000);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    // 上限测试：一直要求调工具
    if (user.includes('转圈测试')) {
      writeChunked(res,
        deltaFrame({ tool_calls: [{ index: 0, id: 'loop_' + chatCount, function: { name: 'list_dir', arguments: '{"path":"~/Desktop"}' } }] }, 'tool_calls') +
        'data: [DONE]\n\n');
      return;
    }
    // DeepSeek 自身失败
    if (user.includes('报错测试') && !isKimi && !isDoubao) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"boom"}}');
      return;
    }
    // 工具结果已回灌 → 给最终答案
    if (body.messages[body.messages.length - 1].role === 'tool') {
      writeChunked(res, deltaFrame({ content: '文件里说今天晴。' }, 'stop') + 'data: [DONE]\n\n');
      return;
    }
    // 要求读文件 → 拆碎的 tool_call（名字、参数、汉字都切包）
    if (user.includes('读一下') && body.tools) {
      writeChunked(res,
        deltaFrame({ role: 'assistant' }) +
        deltaFrame({ tool_calls: [{ index: 0, id: 'call_read_1', function: { name: 'read_', arguments: JSON.stringify({ path: NOTE_ALIAS }).split('test-note.txt')[0] } }] }) +
        deltaFrame({ tool_calls: [{ index: 0, function: { name: 'file', arguments: 'test-note.txt"}' } }] }, 'tool_calls') +
        'data: [DONE]\n\n');
      return;
    }
    // 普通回答（Kimi 带 reasoning_content）
    const prefix = isKimi ? deltaFrame({ reasoning_content: '这是思考过程。' }) : '';
    const who = isKimi ? 'Kimi' : isDoubao ? '豆包' : 'DeepSeek';
    writeChunked(res,
      prefix +
      deltaFrame({ content: who + ' 答复：收到。' }, 'stop') +
      'data: [DONE]\n\n');
  });
});

let passed = 0;
let failed = 0;
let skipped = 0;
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
async function testLegacyProject(name, fn) {
  await test(name, async () => {
    const previous = global.__TEST_SPACE_AUTONOMY_V2__;
    global.__TEST_SPACE_AUTONOMY_V2__ = () => false;
    try { await fn(); } finally {
      if (previous) global.__TEST_SPACE_AUTONOMY_V2__ = previous;
      else delete global.__TEST_SPACE_AUTONOMY_V2__;
    }
  });
}

function skipTest(name, reason) {
  skipped++;
  console.log(`skip  ${name} — ${reason}`);
}

function cleanup() {
  try { fs.rmSync(NOTE_DIR, { recursive: true }); } catch (_) {}
  try { fs.rmSync(TEST_USER_DATA, { recursive: true, force: true }); } catch (_) {}
}

app.whenReady().then(async () => {
  // main.js 的 whenReady 回调注册得比这里晚，窗口可能还没建，等一下
  const win =
    BrowserWindow.getAllWindows()[0] ||
    (await new Promise((r) => app.once('browser-window-created', (_e, w) => r(w))));
  await new Promise((r) => win.webContents.once('did-finish-load', r));
  const wc = win.webContents;
  const call = (history, selection, rid) =>
    wc.executeJavaScript(`window.api.chat(${JSON.stringify(history)}, ${JSON.stringify(selection)}, ${JSON.stringify(rid)})`);
  const user = (t) => [{ role: 'user', content: t }];

  // 收集状态事件，验证 streamId 不撞号
  await wc.executeJavaScript(`window.__statuses = []; window.api.onStatus((s) => window.__statuses.push(s)); true`);

  await test('R11-LNET2 普通配置的假 key 只进入 DSH 两工位的子进程环境', async () => {
    const workers = require('../workers');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnet2-child-'));
    const cli = path.join(root, 'dsh');
    const previousBin = process.env.DSH_CLI_BIN;
    try {
      assert.strictEqual(process.env.DEEPSEEK_API_KEY, undefined);
      const directory = workers.listRoleSplitAdapters();
      assert.ok(!JSON.stringify(directory).includes(configOnlyDshKey));
      const digest = crypto.createHash('sha256').update(configOnlyDshKey).digest('hex');
      fs.writeFileSync(cli, [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        "const key = process.env.DEEPSEEK_API_KEY || '';",
        `if (require('node:crypto').createHash('sha256').update(key).digest('hex') !== ${JSON.stringify(digest)}) process.exit(2);`,
        "const input = fs.readFileSync(0, 'utf8');",
        "if (process.argv.join(' ').includes(key) || input.includes(key)) process.exit(3);",
        "if (input === 'echo-error') { process.stderr.write(key); process.exit(4); }",
        "console.log(JSON.stringify({ model: 'deepseek-v4', files: [{ path: 'tests/demo.js', source: 'void 0' }] }));",
      ].join('\n'), { mode: 0o755 });
      process.env.DSH_CLI_BIN = cli;
      for (const kind of ['writer', 'tester']) {
        const adapter = workers.getRoleSplitAdapter(`cli-${kind}:dsh`);
        assert.ok(adapter, kind);
        const res = await adapter.invoke({ request: { sandboxDir: root, instruction: 'check', wire: 'check' } });
        assert.ok(res.ok, res.code);
        assert.strictEqual(res.meta.modelEchoed, true);
        assert.ok(!JSON.stringify(res).includes(configOnlyDshKey));
        const failure = await adapter.invoke({ request: { sandboxDir: root, instruction: 'echo-error', wire: 'echo-error' } });
        assert.strictEqual(failure.ok, false);
        assert.ok(!JSON.stringify(failure).includes(configOnlyDshKey));
      }
      assert.deepStrictEqual(fs.readdirSync(root), ['dsh']);
      assert.ok(!fs.readFileSync(cli, 'utf8').includes(configOnlyDshKey));
      assert.strictEqual(process.env.DEEPSEEK_API_KEY, undefined);
    } finally {
      testingConfigOnlyKey = false;
      process.env.DEEPSEEK_API_KEY = 'integration-test-key';
      if (previousBin === undefined) delete process.env.DSH_CLI_BIN;
      else process.env.DSH_CLI_BIN = previousBin;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('provider 状态：deepseek/kimi 有 key，openai 无', async () => {
    const status = await wc.executeJavaScript('window.api.getProviderStatus()');
    assert.strictEqual(status.length, 6);
    assert.strictEqual(status.find((p) => p.id === 'deepseek').hasKey, true);
    assert.strictEqual(status.find((p) => p.id === 'kimi').hasKey, true);
    assert.strictEqual(status.find((p) => p.id === 'openai').hasKey, false);
  });

  await test('自动 + 日常 → 分类后 DeepSeek 回答', async () => {
    const r = await call(user('今天午饭吃面还是吃饭？'), 'auto', 't-daily');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.provider, 'deepseek');
    assert.ok(r.text.includes('DeepSeek'));
  });

  await test('自动 + 代码 → 选 GPT，缺 key 预检回退 DeepSeek（不发 OpenAI 请求）', async () => {
    const r = await call(user('用 JavaScript 写一个防抖函数'), 'auto', 't-code');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.provider, 'deepseek');
    assert.deepStrictEqual(r.fallback, { from: 'openai', to: 'deepseek', error: 'NO_KEY' });
    assert.ok(r.steps.some((s) => s.type === 'fallback'));
  });

  await test('手动 DeepSeek + 读文件 → 拆包 tool_call 执行并回灌，tool_call_id 对上', async () => {
    const before = requests.length;
    const r = await call(user('读一下 ' + NOTE_ALIAS + '，一句话总结'), 'deepseek', 't-tool');
    assert.strictEqual(r.ok, true);
    assert.ok(r.steps.some((s) => s.name === 'read_file' && s.ok));
    assert.ok(r.text.includes('今天晴'));
    const second = requests[before + 1];
    const toolMsg = second.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg, '第二轮应带 tool 消息');
    assert.strictEqual(toolMsg.tool_call_id, 'call_read_1');
    assert.ok(toolMsg.content.includes('今天晴'));
    const assistantMsg = second.messages.find((m) => m.role === 'assistant' && m.tool_calls);
    assert.strictEqual(assistantMsg.tool_calls[0].function.name, 'read_file');
  });

  // X26 文案：联网状态提示简化，路由与事件断言保持原有覆盖。
  await test('自动 + 联网词 → GPT CLI 联网，CLI 不可用且 Gemini 缺 key 时回退 DeepSeek 普通对话 + 未联网提示', async () => {
    const r = await call(user('查一下最新的 Electron 稳定版版本号'), 'auto', 't-web');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.provider, 'deepseek');
    assert.strictEqual(r.fallback.from, 'openai');
    assert.strictEqual(r.fallback.error, 'CLI_NOT_FOUND');
    assert.ok(r.steps.some((s) => s.type === 'fallback' && s.summary.includes('本次未联网')));
    const statuses = await wc.executeJavaScript('window.__statuses');
    assert.ok(
      statuses.some((s) => s.requestId === 't-web' && s.type === 'notice' && s.reason.includes('这次没联网')),
      '回退 DeepSeek 普通对话时应推送本次未联网提示'
    );
  });

  await test('混合任务 → 直接拆分提示，不发模型请求', async () => {
    const before = chatCount;
    const r = await call(user('联网查一下最新版本，顺便读一下 ' + NOTE_ALIAS), 'auto', 't-mixed');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.mode, 'mixed');
    assert.ok(r.text.includes('拆成两条'));
    assert.strictEqual(chatCount, before);
  });

  await test('无效手动选择 → INVALID_INPUT', async () => {
    const r = await call(user('你好'), 'claude', 't-bad');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'INVALID_INPUT');
  });

  await test('GPT 请求失败（500）→ 回退 DeepSeek 完成回答，streamId 不撞号', async () => {
    // 临时给 GPT 配 key（同进程直接改环境变量），让它真的发出请求再失败
    process.env.OPENAI_API_KEY = 'integration-test-key';
    const r = await call(user('用 JavaScript 写一个防抖函数'), 'openai', 't-httpfail');
    delete process.env.OPENAI_API_KEY;
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.provider, 'deepseek');
    assert.strictEqual(r.fallback.error, 'HTTP');
    const statuses = await wc.executeJavaScript('window.__statuses');
    const ids = statuses.filter((s) => s.type === 'stream-start' && s.requestId === 't-httpfail').map((s) => s.streamId);
    assert.strictEqual(new Set(ids).size, ids.length, 'streamId 必须唯一');
    assert.ok(ids.length >= 2, '失败流 + 回退流各一个 stream-start');
  });

  await test('Kimi 连续两轮：第二轮请求回灌了第一轮的 reasoning_content', async () => {
    const r1 = await call(user('你好，介绍一下你自己'), 'kimi', 't-kimi1');
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.provider, 'kimi');
    const history = [
      { role: 'user', content: '你好，介绍一下你自己' },
      { role: 'assistant', content: r1.text },
      { role: 'user', content: '再用一句话说说你能干什么' },
    ];
    const before = requests.length;
    const r2 = await call(history, 'kimi', 't-kimi2');
    assert.strictEqual(r2.ok, true);
    const second = requests[before];
    const assistants = second.messages.filter((m) => m.role === 'assistant');
    assert.ok(assistants.some((m) => m.reasoning_content === '这是思考过程。'), '应回灌 reasoning_content');
    assert.strictEqual(second.max_tokens, 16000);
    assert.strictEqual(second.reasoning_effort, 'low');
  });

  await test('DeepSeek 自身失败 → 直接报错，不死循环', async () => {
    const r = await call(user('报错测试'), 'deepseek', 't-dsfail');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'HTTP');
  });

  await test('一直调工具 → 6 轮封顶', async () => {
    const before = chatCount;
    const r = await call(user('转圈测试'), 'deepseek', 't-loop');
    assert.strictEqual(r.ok, true);
    assert.ok(r.text.includes('跑满 6 轮'));
    assert.strictEqual(chatCount - before, 6);
  });

  // ── 阶段① 群聊 & 路由状态行修复集成测试 ──────────────────────────
  async function waitUntil(fn, timeoutMs = 10000, label = '') {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 30));
    }
    // 诊断用：把调用点的行号写进报错，失败时能直接定位到是哪一处 waitUntil。
    const at = (new Error().stack || '').split('\n').slice(2, 4).join(' | ');
    throw new Error('waitUntil 超时' + (label ? ': ' + label : '') + ' @ ' + at);
  }

  await test('旧单聊 UI：回复完成后临时「正在分给 …」状态行消失，保留 reply-meta', async () => {
    await wc.executeJavaScript(`
      document.querySelector('.provider-btn[data-provider="auto"]').click();
      document.getElementById('box').value = '单聊状态行收尾测试';
      document.getElementById('send').click();
      true
    `);
    await waitUntil(() =>
      wc.executeJavaScript(`
        document.querySelectorAll('#log .reply-meta').length >= 1 &&
        !document.getElementById('send').disabled
      `)
    );
    const ui = await wc.executeJavaScript(`({
      routingSteps: [...document.querySelectorAll('#log .step')].map((el) => el.textContent).filter((t) => t.includes('正在分给')),
      metas: [...document.querySelectorAll('#log .reply-meta')].map((el) => el.textContent),
      bubbles: [...document.querySelectorAll('#log .msg')].map((el) => el.textContent),
    })`);
    assert.strictEqual(ui.routingSteps.length, 0, '回复完成后「正在分给…」必须移除');
    assert.ok(ui.metas.some((m) => m.includes('DeepSeek 回复')));
    assert.ok(ui.bubbles.some((b) => b.includes('单聊状态行收尾测试')));
  });

  await test('群聊 UI：ready 成员勾选、固定顺序请求、不传 tools、气泡标明成员署名', async () => {
    await wc.executeJavaScript(`
      document.querySelector('.provider-btn[data-provider="group"]').click();
      true
    `);
    await waitUntil(() =>
      wc.executeJavaScript(`document.querySelectorAll('#sidebar-members .member-item[data-availability="ready"]').length >= 2`)
    );

    const memberInfo = await wc.executeJavaScript(`({
      members: [...document.querySelectorAll('#sidebar-members .member-item[data-availability="ready"]')].map((el) => ({
        id: el.dataset.member,
        checked: el.dataset.selected === 'true',
      })),
      openaiSelected: document.querySelector('#sidebar-members .member-item[data-member="openai"]').dataset.selected === 'true',
      oldCheckboxes: document.querySelectorAll('#group-members input[type="checkbox"]').length,
      groupVisible: getComputedStyle(document.getElementById('group-log')).display !== 'none',
      singleHidden: getComputedStyle(document.getElementById('log')).display === 'none',
    })`);
    assert.strictEqual(memberInfo.groupVisible, true);
    assert.strictEqual(memberInfo.singleHidden, true);
    assert.strictEqual(memberInfo.oldCheckboxes, 0, '旧底部复选框应已删除');
    const ids = memberInfo.members.map((m) => m.id);
    assert.ok(ids.includes('deepseek') && ids.includes('kimi'), 'ready 成员应可勾选');
    assert.strictEqual(ids.includes('openai'), false, 'unavailable 的 openai 不得进入 ready 列表');
    assert.strictEqual(memberInfo.openaiSelected, false, 'unavailable 的 openai 不得被默认勾选');
    assert.ok(ids.indexOf('deepseek') < ids.indexOf('kimi'), '成员顺序应为 DeepSeek 在 Kimi 之前');
    assert.ok(memberInfo.members.every((m) => m.checked), '首次进入群聊应默认全选 ready 成员');

    // 空选时发送与继续按钮禁用，然后只勾选 deepseek 和 kimi 发一轮
    const emptyDisabled = await wc.executeJavaScript(`(() => {
      for (const el of document.querySelectorAll('#sidebar-members .member-item[data-availability="ready"]')) {
        if (el.dataset.selected === 'true') el.click();
      }
      const res = {
        sendDisabled: document.getElementById('send').disabled,
        contDisabled: document.getElementById('group-continue').disabled,
      };
      for (const id of ['deepseek', 'kimi']) {
        const el = document.querySelector('#sidebar-members .member-item[data-member="' + id + '"]');
        if (el && el.dataset.selected !== 'true') el.click();
      }
      return res;
    })()`);
    assert.strictEqual(emptyDisabled.sendDisabled, true, '空选时发送按钮应禁用');
    assert.strictEqual(emptyDisabled.contDisabled, true, '空选时继续按钮应禁用');

    const before = requests.length;
    await wc.executeJavaScript(`
      document.getElementById('box').value = '群聊议题：缓存策略怎么选？';
      document.getElementById('send').click();
      true
    `);
    await waitUntil(() =>
      wc.executeJavaScript(`window.api.groupGetState().then((s) => s.activeRun === null && s.completedRounds >= 1)`)
    );

    const newReqs = requests.slice(before);
    // R9-UI2：第一轮两位同时发出，到达顺序不定，只能按集合断言
    assert.strictEqual(newReqs.length, 2, '第一轮应向 DeepSeek、Kimi 各发一次请求');
    assert.deepStrictEqual(
      newReqs.map((r) => (/^kimi/.test(r.model) ? 'kimi' : 'deepseek')).sort(),
      ['deepseek', 'kimi']
    );
    assert.strictEqual(newReqs[0].tools, undefined, '群聊不得传 tools');
    assert.strictEqual(newReqs[1].tools, undefined, '群聊不得传 tools');
    const kimiReq = newReqs.find((r) => /^kimi/.test(r.model));
    const kimiPrompt = JSON.stringify(kimiReq.messages);
    assert.ok(kimiPrompt.includes('[用户] 群聊议题：缓存策略怎么选？'));
    assert.strictEqual(kimiPrompt.includes('[DeepSeek] DeepSeek 答复：收到。'), false, '第一轮并行：Kimi 不应看到同轮 DeepSeek 的回复');

    const dom = await wc.executeJavaScript(`({
      authors: [...document.querySelectorAll('#group-log .group-reply .group-author')].map((el) => el.textContent.trim()),
      users: [...document.querySelectorAll('#group-log .msg.me')].map((el) => el.textContent),
    })`);
    assert.deepStrictEqual(dom.users, ['群聊议题：缓存策略怎么选？']);
    assert.deepStrictEqual(dom.authors, ['DeepSeek', 'Kimi']);
  });

  await test('群聊 UI：切换单聊与群聊模式各自恢复历史', async () => {
    await wc.executeJavaScript(`document.querySelector('.provider-btn[data-provider="auto"]').click(); true`);
    const singleState = await wc.executeJavaScript(`({
      singleVisible: getComputedStyle(document.getElementById('log')).display !== 'none',
      hasSingleMsg: document.getElementById('log').textContent.includes('单聊状态行收尾测试'),
    })`);
    assert.strictEqual(singleState.singleVisible, true);
    assert.strictEqual(singleState.hasSingleMsg, true);

    await wc.executeJavaScript(`document.querySelector('.provider-btn[data-provider="group"]').click(); true`);
    await waitUntil(() => wc.executeJavaScript(`document.getElementById('group-log').textContent.includes('缓存策略怎么选')`));
    const groupState = await wc.executeJavaScript(`({
      groupVisible: getComputedStyle(document.getElementById('group-log')).display !== 'none',
      hasGroupMsg: document.getElementById('group-log').textContent.includes('缓存策略怎么选'),
    })`);
    assert.strictEqual(groupState.groupVisible, true);
    assert.strictEqual(groupState.hasGroupMsg, true);
  });

  await test('群聊 UI：重新检查新增 ready 成员、点击「让大家互相回应」、Kimi 滑窗第 4 次本地限流错误行并继续下一位', async () => {
    // 动态开启豆包并点重新检查，验证新增 ready 成员可勾选
    process.env.DOUBAO_API_KEY = 'integration-test-key';
    await wc.executeJavaScript(`document.getElementById('recheck').click(); true`);
    await waitUntil(() =>
      wc.executeJavaScript(`document.querySelector('#sidebar-members .member-item[data-member="doubao"]').dataset.availability === 'ready'`)
    );
    await wc.executeJavaScript(`
      const btn = document.querySelector('#sidebar-members .member-item[data-member="doubao"]');
      if (btn && btn.dataset.selected !== 'true') btn.click();
      true
    `);

    const canClickContinue = await wc.executeJavaScript(`!document.getElementById('group-continue').disabled`);
    assert.strictEqual(canClickContinue, true, '完成一轮后「让大家互相回应」应可用');

    const before = requests.length;
    await wc.executeJavaScript(`document.getElementById('group-continue').click(); true`);
    await waitUntil(() =>
      wc.executeJavaScript(`window.api.groupGetState().then((s) => s.activeRun === null && s.completedRounds >= 2)`)
    );

    // 本进程内 Kimi 已在前面单聊用了 2 次 + 上轮群聊用了 1 次 = 3 次，本轮第 4 次触发本地滑窗限流（不发 HTTP）
    const newReqs = requests.slice(before);
    assert.strictEqual(newReqs.length, 2, 'DeepSeek 与豆包发请求，Kimi 本地限流不打服务端');
    assert.strictEqual(newReqs.some((r) => /^kimi/.test(r.model)), false, 'Kimi 第 4 次应本地限流跳过');
    assert.ok(/^doubao/.test(newReqs[1].model), '限流后应继续执行豆包');
    const dsContinuePrompt = JSON.stringify(newReqs[0].messages);
    assert.strictEqual(dsContinuePrompt.includes('这是思考过程'), false, 'DeepSeek 不得收到 Kimi reasoning');
    assert.ok(dsContinuePrompt.includes('[Kimi]'), '第二轮必须能看到第一轮其他人的回答');
    assert.strictEqual(newReqs[1].tools, undefined);

    const ui = await wc.executeJavaScript(`({
      badNotices: [...document.querySelectorAll('#group-log .step.bad')].map((el) => el.textContent),
      authors: [...document.querySelectorAll('#group-log .group-reply .group-author')].map((el) => el.textContent.trim()),
      userCount: document.querySelectorAll('#group-log .msg.me').length,
    })`);
    assert.ok(ui.badNotices.some((t) => t.includes('Kimi 这轮没说上：限流')), '应展示 Kimi 限流错误行');
    assert.ok(ui.authors.includes('豆包'), '豆包气泡应标明作者');
    assert.strictEqual(ui.userCount, 1, '继续讨论不得插入伪造用户气泡');
  });

  await test('群聊 UI：停止按钮一次中止所有在途成员（先答完的保留）', async () => {
    // 取消勾选 kimi，保留 deepseek + doubao
    await wc.executeJavaScript(`
      const k = document.querySelector('#sidebar-members .member-item[data-member="kimi"]');
      if (k && k.dataset.selected === 'true') k.click();
      true
    `);
    const before = requests.length;
    await wc.executeJavaScript(`
      document.getElementById('box').value = '慢速停止测试';
      document.getElementById('send').click();
      true
    `);
    // 等到停止按钮出现且 DeepSeek 已流出第一段 chunk
    await waitUntil(() =>
      wc.executeJavaScript(`
        getComputedStyle(document.getElementById('group-stop')).display !== 'none' &&
        document.getElementById('group-log').textContent.includes('正在慢速流出…')
      `)
    );
    await wc.executeJavaScript(`document.getElementById('group-stop').click(); true`);
    await waitUntil(() =>
      wc.executeJavaScript(`
        window.api.groupGetState().then((s) => s.activeRun === null)
      `)
    );
    await waitUntil(() =>
      wc.executeJavaScript(`getComputedStyle(document.getElementById('group-stop')).display === 'none'`)
    );

    const newReqs = requests.slice(before);
    // R9-UI2：第一轮并行，豆包已在停止前一起进场；停止必须把它也中止并标为已中断
    assert.ok(newReqs.some((r) => /^doubao/.test(r.model)), '并行轮里豆包应已同时进场');
    const latest = await wc.executeJavaScript(`window.api.groupGetState().then((s) => {
      const replies = s.messages.filter((m) => m.kind === 'reply');
      const runId = replies.length ? replies[replies.length - 1].runId : null;
      return {
        runId,
        ofRun: replies.filter((m) => m.runId === runId).map((m) => m.authorId + ':' + m.status),
        anyStreaming: replies.some((m) => m.status === 'streaming'),
      };
    })`);
    // 已经先答完的成员保留回答；停止时仍在途的必须就地取消，且不得留下 streaming
    assert.strictEqual(latest.anyStreaming, false, '停止后不得再有 streaming 气泡');
    assert.ok(
      latest.ofRun.includes('deepseek:cancelled'),
      '停止时仍在流中的 DeepSeek 应标为 cancelled，实际 ' + JSON.stringify(latest.ofRun)
    );
    const ui = await wc.executeJavaScript(`({
      notices: [...document.querySelectorAll('#group-log .step')].map((el) => el.textContent),
      cancelledNodes: [...document.querySelectorAll('#group-log .group-reply[data-status="cancelled"]')].map((el) => el.textContent),
    })`);
    assert.ok(ui.notices.some((t) => t.includes('已停止本轮讨论')));
    assert.ok(ui.cancelledNodes.some((t) => t.includes('正在慢速流出…') && t.includes('中断')));
    delete process.env.DOUBAO_API_KEY;
  });

  // ── 阶段② 负责人端到端集成测试（C1F：点击 #open-leader 与 leader:openWindow 改走单窗口内嵌私聊，不再弹第二窗；历史 leader.html 回归用例仅通过测试专用夹具加载参考页）──
  async function openAndGetLeaderWindow() {
    const existing = BrowserWindow.getAllWindows().find((w) => w !== win && !w.isDestroyed());
    if (existing) return existing;
    const svc = global.__MY_AGENT_TEST_SERVICES__;
    const res = svc && typeof svc.openLegacyLeaderWindowForTest === 'function'
      ? svc.openLegacyLeaderWindowForTest()
      : null;
    const lw = (res && res.win) || BrowserWindow.getAllWindows().find((w) => w !== win && !w.isDestroyed());
    assert.ok(lw, '测试专用夹具应能加载保留作参考的 leader.html');
    if (lw.webContents.isLoading()) {
      await new Promise((r) => lw.webContents.once('did-finish-load', r));
    }
    return lw;
  }

  let leaderWin = null;
  let draftV1 = null;
  let draftV2 = null;

  await test('负责人入口（C1F 单窗口内嵌）与计划起草：#open-leader / openLeaderWindow 不开第二窗、GPT CLI 不可用回退 DeepSeek Pro、修改草案后旧版本不可派发且确认前零工人调用', async () => {
    process.env.DOUBAO_API_KEY = 'integration-test-key';
    process.env.GEMINI_API_KEY = 'integration-test-key';

    // C1F 新行为：点击 #open-leader 与调用 window.api.openLeaderWindow 均切到主窗口内嵌「负责人」私聊，绝不开第二个窗口
    await wc.executeJavaScript(`document.getElementById('open-leader').click(); true`);
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, 'C1F：点击 #open-leader 不得打开第二个窗口');
    const afterBtnClick = await wc.executeJavaScript(`({
      activeView: window.V32Shell && window.V32Shell.getState().activeView,
      leaderVisible: getComputedStyle(document.getElementById('leader-log')).display !== 'none',
    })`);
    assert.strictEqual(afterBtnClick.activeView, 'leader', '点击 #open-leader 应切入主窗口负责人私聊');
    assert.strictEqual(afterBtnClick.leaderVisible, true, '负责人私聊流应可见');

    // 切回主群后再直接调用旧 IPC window.api.openLeaderWindow()，仍只保留 1 个窗口并切回负责人私聊
    await wc.executeJavaScript(`window.V32Shell.enterMainGroup(); document.querySelector('.mode-btn[data-provider="group"]').click(); window.V32Shell.refresh(); true`);
    const ipcRes = await wc.executeJavaScript(`window.api.openLeaderWindow()`);
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(ipcRes && ipcRes.ok, true, 'leader:openWindow 应返回 ok:true');
    assert.strictEqual(ipcRes && ipcRes.inline, true, 'leader:openWindow 应标记 inline:true');
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, 'C1F：调用 leader:openWindow 不得打开第二个窗口');
    const afterIpc = await wc.executeJavaScript(`window.V32Shell && window.V32Shell.getState().activeView`);
    assert.strictEqual(afterIpc, 'leader', '调用 leader:openWindow 应通知主窗口切入负责人私聊');

    // 切回群聊视图供后续群聊断言使用，并用测试夹具加载 leader.html 参考页继续核对历史起草/派发契约
    await wc.executeJavaScript(`window.V32Shell.enterMainGroup(); document.querySelector('.mode-btn[data-provider="group"]').click(); window.V32Shell.refresh(); true`);
    leaderWin = await openAndGetLeaderWindow();

    const lwc = leaderWin.webContents;
    await waitUntil(() =>
      lwc.executeJavaScript(`document.getElementById('leader-model-badge').textContent.includes('DeepSeek')`)
    );

    const before = requests.length;
    // 起草初版 v1
    await lwc.executeJavaScript(`
      document.getElementById('box').value = '两窗端到端计划';
      document.getElementById('propose-btn').click();
      true
    `);
    await waitUntil(() =>
      lwc.executeJavaScript(`window.leaderApi.getState().then((s) => Boolean(s.draft && !s.activeDraft))`)
    );
    draftV1 = await lwc.executeJavaScript(`window.leaderApi.getState().then((s) => s.draft)`);
    assert.strictEqual(draftV1.plan.title, '初版草案 v1');

    // 修改草案为 v2
    await lwc.executeJavaScript(`
      document.getElementById('box').value = '请改版：加上本地读文件与公开检索';
      document.getElementById('propose-btn').click();
      true
    `);
    await waitUntil(() =>
      lwc.executeJavaScript(`window.leaderApi.getState().then((s) => Boolean(s.draft && s.draft.revision > ${draftV1.revision} && !s.activeDraft))`)
    );
    draftV2 = await lwc.executeJavaScript(`window.leaderApi.getState().then((s) => s.draft)`);
    assert.strictEqual(draftV2.plan.title, '本地文件与公开检索协作计划 v2');
    assert.strictEqual(draftV2.plan.tasks.length, 3);

    // 验证确认前零工人调用，全部请求均是 DeepSeek Pro（deepseek-v4-pro + thinking enabled + 无 tools）
    const draftReqs = requests.slice(before);
    assert.strictEqual(draftReqs.length, 2, '两次起草应仅发 2 次负责人请求，零工人调用');
    for (const r of draftReqs) {
      assert.strictEqual(r.model, 'deepseek-v4-pro', '回退 DeepSeek Pro 应覆盖为 deepseek-v4-pro');
      assert.deepStrictEqual(r.thinking, { type: 'enabled' }, '负责人 Pro 应启用专用推理选项');
      assert.strictEqual(r.tools, undefined, '负责人起草不得传 tools');
    }

    // 尝试用旧版本 v1 派发必须被拒绝
    const staleRes = await lwc.executeJavaScript(
      `window.leaderApi.dispatch({ planId: ${JSON.stringify(draftV1.planId)}, revision: ${draftV1.revision} })`
    );
    assert.strictEqual(staleRes.ok, false);
    assert.strictEqual(staleRes.error, 'STALE_REVISION');
    assert.strictEqual(requests.length, before + 2, '旧版本拒绝派发不得触发工人调用');
  });

  await test('负责人两窗：确认派发全链路 — 主窗逐项呈现指派与响应、本地/公搜/纯文本按策略启用、两窗汇总一致', async () => {
    const lwc = leaderWin.webContents;
    const beforeReqs = requests.length;
    const beforeInter = interactionsRequests.length;

    await lwc.executeJavaScript(`document.getElementById('dispatch-btn').click(); true`);
    await waitUntil(() =>
      lwc.executeJavaScript(`window.leaderApi.getState().then((s) => !s.activePlanRun && Boolean(s.lastPlanRun && s.lastPlanRun.summary))`)
    );

    const newReqs = requests.slice(beforeReqs);
    const newInter = interactionsRequests.slice(beforeInter);

    // 验证 T1(localFiles DeepSeek 传 tools)、T2(text 豆包不传 tools)、T3(publicWeb Gemini 走 Interactions)
    const dsLocalReq = newReqs.find((r) => r.model !== 'deepseek-v4-pro' && !/^doubao|^kimi/.test(r.model) && Array.isArray(r.tools));
    assert.ok(dsLocalReq, 'T1 localFiles 任务应向 DeepSeek 传入本地只读 tools');
    const doubaoReq = newReqs.find((r) => /^doubao/.test(r.model));
    assert.ok(doubaoReq, 'T2 应调用豆包');
    assert.strictEqual(doubaoReq.tools, undefined, 'T2 text 任务不得传 tools');
    assert.ok(JSON.stringify(doubaoReq.messages).includes('文件里说今天晴'), 'T2 应收到 T1 公开结果');
    assert.strictEqual(newInter.length, 1, 'T3 publicWeb 应通过 Gemini Interactions 端点执行');
    assert.deepStrictEqual(newInter[0].tools, [{ type: 'google_search' }]);

    // 核对主窗群聊展示的指派、响应与汇总，以及与负责人窗口汇总正文完全一致。
    // R11-I4 修偶发（I1R 移交 ③）：运行刚结束时渲染可能还没落到 3 条指派/3 条回复/1 条汇总，
    // 单次采样会把「还没画完」误判成「少了」——改成原子轮询，等到整体形状正确再断言。
    const readMainUi = () => wc.executeJavaScript(`({
      assignments: [...document.querySelectorAll('#group-log .group-assignment')].map((el) => el.textContent),
      taskReplies: [...document.querySelectorAll('#group-log .group-reply[data-kind="reply"][data-task-id]')].map((el) => ({
        taskId: el.dataset.taskId,
        author: el.dataset.author,
        text: el.textContent,
      })),
      summaries: [...document.querySelectorAll('#group-log .group-summary .msg')].map((el) => el.textContent),
    })`);
    const mainUi = await waitUntil(async () => {
      const ui = await readMainUi();
      const ready = ui.assignments.length === 3
        && ['T1', 'T2', 'T3'].every((id) => ui.taskReplies.some((r) => r.taskId === id))
        && ui.summaries.length === 1;
      return ready ? ui : false;
    }, 15000, '主窗群聊结果未落齐（3 指派 / 3 回复 / 1 汇总）');
    const leaderState = await lwc.executeJavaScript(`window.leaderApi.getState()`);

    assert.strictEqual(mainUi.assignments.length, 3, '主窗应逐项展示 3 条任务指派');
    assert.ok(mainUi.taskReplies.some((r) => r.taskId === 'T1' && r.author === 'deepseek'));
    assert.ok(mainUi.taskReplies.some((r) => r.taskId === 'T2' && r.author === 'doubao'));
    assert.ok(mainUi.taskReplies.some((r) => r.taskId === 'T3' && r.author === 'gemini' && r.text.includes('公开气象站')));
    assert.strictEqual(mainUi.summaries.length, 1, '主窗应展示 1 条汇总');
    assert.strictEqual(mainUi.summaries[0], leaderState.lastPlanRun.summary, '主窗与负责人窗汇总正文必须完全一致');
  });

  await test('负责人两窗：主窗口 Stop 取消在途计划任务并中止剩余任务', async () => {
    const lwc = leaderWin.webContents;
    await lwc.executeJavaScript(`
      document.getElementById('box').value = '慢速计划停止测试';
      document.getElementById('propose-btn').click();
      true
    `);
    await waitUntil(() =>
      lwc.executeJavaScript(`window.leaderApi.getState().then((s) => Boolean(s.draft && !s.draft.dispatched && !s.activeDraft))`)
    );

    const beforeReqs = requests.length;
    await lwc.executeJavaScript(`document.getElementById('dispatch-btn').click(); true`);

    // 等待主窗看到计划在运行且 T1 流出第一段 chunk
    await waitUntil(() =>
      wc.executeJavaScript(`
        getComputedStyle(document.getElementById('group-stop')).display !== 'none' &&
        document.getElementById('group-log').textContent.includes('慢速任务')
      `)
    );
    await new Promise((r) => setTimeout(r, 80));

    // 从主窗口点停止
    await wc.executeJavaScript(`document.getElementById('group-stop').click(); true`);
    await waitUntil(() =>
      lwc.executeJavaScript(`window.leaderApi.getState().then((s) => !s.activePlanRun && s.lastPlanRun && s.lastPlanRun.status === 'cancelled')`)
    );
    await waitUntil(() =>
      wc.executeJavaScript(`window.api.groupGetState().then((s) => s.activeRun === null)`)
    );

    const newReqs = requests.slice(beforeReqs);
    assert.strictEqual(newReqs.some((r) => /^doubao/.test(r.model)), false, '主窗停止后不得启动 T2 豆包');
    const st = await lwc.executeJavaScript(`window.leaderApi.getState()`);
    assert.strictEqual(st.lastPlanRun.status, 'cancelled');
    assert.ok(st.lastPlanRun.summary.includes('用户已停止执行'));
  });

  await test('负责人两窗：计划运行中关闭负责人窗口（计划继续）→ 重开恢复状态 → 负责人窗口 Stop 取消在途调用', async () => {
    const lwc1 = leaderWin.webContents;
    await lwc1.executeJavaScript(`
      document.getElementById('box').value = '慢速计划停止测试';
      document.getElementById('propose-btn').click();
      true
    `);
    await waitUntil(() =>
      lwc1.executeJavaScript(`window.leaderApi.getState().then((s) => Boolean(s.draft && !s.draft.dispatched && !s.activeDraft))`)
    );

    const beforeReqs = requests.length;
    await lwc1.executeJavaScript(`document.getElementById('dispatch-btn').click(); true`);
    await waitUntil(() =>
      wc.executeJavaScript(`window.api.groupGetState().then((s) => Boolean(s.activeRun && s.activeRun.kind === 'plan'))`)
    );

    // 关闭负责人窗口：已派发计划必须继续在主进程运行
    const closedPromise = new Promise((resolve) => leaderWin.once('closed', resolve));
    leaderWin.close();
    await closedPromise;
    await new Promise((r) => setTimeout(r, 100));

    const stillRunning = await wc.executeJavaScript(`window.api.groupGetState().then((s) => Boolean(s.activeRun && s.activeRun.kind === 'plan'))`);
    assert.strictEqual(stillRunning, true, '关闭负责人窗口不应停止已确认派发的计划');

    // 重开负责人窗口：应恢复当前运行状态与日志，且停止按钮可见可用
    leaderWin = await openAndGetLeaderWindow();
    const lwc2 = leaderWin.webContents;
    await waitUntil(() =>
      lwc2.executeJavaScript(`
        getComputedStyle(document.getElementById('stop-btn')).display !== 'none' &&
        document.getElementById('plan-title').textContent.includes('慢速停止演练计划')
      `)
    );

    // 从重开后的负责人窗口点停止
    await lwc2.executeJavaScript(`document.getElementById('stop-btn').click(); true`);
    await waitUntil(() =>
      lwc2.executeJavaScript(`window.leaderApi.getState().then((s) => !s.activePlanRun && s.lastPlanRun && s.lastPlanRun.status === 'cancelled')`)
    );
    await waitUntil(() =>
      wc.executeJavaScript(`window.api.groupGetState().then((s) => s.activeRun === null)`)
    );

    const newReqs = requests.slice(beforeReqs);
    assert.strictEqual(newReqs.some((r) => /^doubao/.test(r.model)), false, '负责人窗停止后不得启动 T2 豆包');
    const mainSummaries = await wc.executeJavaScript(`[...document.querySelectorAll('#group-log .group-summary .msg')].map((el) => el.textContent)`);
    const leaderSt = await lwc2.executeJavaScript(`window.leaderApi.getState()`);
    assert.strictEqual(mainSummaries[mainSummaries.length - 1], leaderSt.lastPlanRun.summary, '停止汇总在两窗应完全一致');

    delete process.env.DOUBAO_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  // ── 第四轮（R4-A）：左侧成员栏、CSS 头像、气泡头像、正在说标记、窄窗口布局 ──
  await test('R4-A 左侧成员栏：5 个头像与缩写正确、unavailable 变灰并显示原因、单聊点头像切换', async () => {
    await wc.executeJavaScript(`
      document.querySelector('.mode-btn[data-provider="auto"]').click();
      document.getElementById('recheck').click();
      true
    `);
    await waitUntil(() =>
      wc.executeJavaScript(`document.querySelector('#sidebar-members .member-item[data-member="doubao"]').dataset.availability === 'unavailable'`)
    );

    const sidebar = await wc.executeJavaScript(`(() => {
      const items = [...document.querySelectorAll('#sidebar-members .member-item')];
      return {
        count: items.length,
        oldCheckboxes: document.querySelectorAll('#group-members input[type="checkbox"]').length,
        hasAutoAndGroup: Boolean(
          document.querySelector('#sidebar .mode-btn[data-provider="auto"]') &&
          document.querySelector('#sidebar .mode-btn[data-provider="group"]')
        ),
        hasFooterButtons: Boolean(
          document.querySelector('#sidebar #open-leader') &&
          document.querySelector('#sidebar #recheck')
        ),
        items: items.map((el) => {
          const av = el.querySelector('.avatar');
          return {
            id: el.dataset.member,
            name: el.querySelector('.member-name').textContent.trim(),
            avatarText: av.textContent.trim(),
            availability: el.dataset.availability,
            hasUnavailableClass: el.classList.contains('unavailable'),
            subText: el.querySelector('.member-sub').textContent.trim(),
            filter: getComputedStyle(av).filter,
          };
        }),
      };
    })()`);

    assert.strictEqual(sidebar.count, 5, '侧栏头像数量必须为 5');
    assert.strictEqual(sidebar.oldCheckboxes, 0, '旧底部复选框必须已移除');
    assert.strictEqual(sidebar.hasAutoAndGroup, true, '侧栏顶部应有自动与群聊入口');
    assert.strictEqual(sidebar.hasFooterButtons, true, '侧栏底部应有负责人与重新检查入口');
    assert.deepStrictEqual(
      sidebar.items.map((x) => [x.id, x.avatarText]),
      [['deepseek', 'DS'], ['openai', 'G'], ['kimi', 'K'], ['gemini', 'Ge'], ['doubao', '豆']],
      '五个 AI 顺序与缩写应匹配'
    );

    const ds = sidebar.items.find((x) => x.id === 'deepseek');
    const openai = sidebar.items.find((x) => x.id === 'openai');
    const gemini = sidebar.items.find((x) => x.id === 'gemini');
    assert.strictEqual(ds.availability, 'ready');
    assert.strictEqual(ds.hasUnavailableClass, false, 'ready 头像不得变灰');
    assert.strictEqual(openai.availability, 'unavailable');
    assert.strictEqual(openai.hasUnavailableClass, true, 'unavailable 头像必须变灰');
    assert.ok(openai.filter.includes('grayscale'), 'unavailable 头像应应用灰度样式');
    assert.ok(openai.subText.includes('未配置 key'), 'unavailable 应显示原因');
    assert.strictEqual(gemini.hasUnavailableClass, true);
    assert.ok(gemini.subText.includes('未配置 key'));

    // 单聊模式下点 ready 成员头像应切换至该 AI
    await wc.executeJavaScript(`document.querySelector('#sidebar-members .member-item[data-member="deepseek"]').click(); true`);
    const singleSwitch = await wc.executeJavaScript(`({
      dsActive: document.querySelector('#sidebar-members .member-item[data-member="deepseek"]').classList.contains('active'),
      subtitle: document.getElementById('mode-subtitle').textContent,
    })`);
    assert.strictEqual(singleSwitch.dsActive, true, '单聊点头像应激活该 AI');
    assert.ok(singleSwitch.subtitle.includes('DeepSeek'));
  });

  await test('R4-A 群聊成员勾选：点头像取消与恢复成员，unavailable 点不动', async () => {
    await wc.executeJavaScript(`document.querySelector('.mode-btn[data-provider="group"]').click(); true`);
    await waitUntil(() => wc.executeJavaScript(`getComputedStyle(document.getElementById('group-log')).display !== 'none'`));

    const toggleRes = await wc.executeJavaScript(`(() => {
      const ds = document.querySelector('#sidebar-members .member-item[data-member="deepseek"]');
      const gemini = document.querySelector('#sidebar-members .member-item[data-member="gemini"]');
      // 确保 deepseek 初始已选
      if (ds.dataset.selected !== 'true') ds.click();
      const before = ds.dataset.selected;
      ds.click();
      const afterUncheck = ds.dataset.selected;
      ds.click();
      const afterRestore = ds.dataset.selected;
      // 点击 unavailable 成员不得勾选，并给出提示
      gemini.click();
      return {
        before,
        afterUncheck,
        afterRestore,
        geminiSelected: gemini.dataset.selected,
        hint: document.getElementById('provider-hint').textContent,
      };
    })()`);
    assert.strictEqual(toggleRes.before, 'true');
    assert.strictEqual(toggleRes.afterUncheck, 'false', '群聊点头像应取消成员勾选');
    assert.strictEqual(toggleRes.afterRestore, 'true', '再次点头像应恢复成员勾选');
    assert.strictEqual(toggleRes.geminiSelected, 'false', 'unavailable 成员不可被勾选');
    assert.ok(toggleRes.hint.includes('Gemini'), '点击不可用成员应显示配置提示');
  });

  await test('R4-A 正在发言标记：群聊发言时侧栏头像出现“正在说”标记，说完自动消失', async () => {
    // 仅勾选 deepseek，避免触发其他成员干扰观测
    await wc.executeJavaScript(`(() => {
      for (const el of document.querySelectorAll('#sidebar-members .member-item[data-availability="ready"]')) {
        const want = el.dataset.member === 'deepseek';
        if ((el.dataset.selected === 'true') !== want) el.click();
      }
      document.getElementById('box').value = '正在说标记测试';
      document.getElementById('send').click();
      return true;
    })()`);

    // 发言期间：DeepSeek 侧栏项必须亮起 .speaking / data-speaking="true" / 文本“正在说”
    await waitUntil(() =>
      wc.executeJavaScript(`
        document.querySelector('#sidebar-members .member-item[data-member="deepseek"]').dataset.speaking === 'true'
      `),
      10000,
      '等待 deepseek 进入 speaking'
    );
    const during = await wc.executeJavaScript(`(() => {
      const ds = document.querySelector('#sidebar-members .member-item[data-member="deepseek"]');
      const kimi = document.querySelector('#sidebar-members .member-item[data-member="kimi"]');
      return {
        dsSpeakingClass: ds.classList.contains('speaking'),
        dsSubText: ds.querySelector('.member-sub').textContent.trim(),
        kimiSpeaking: kimi.dataset.speaking,
      };
    })()`);
    assert.strictEqual(during.dsSpeakingClass, true, '发言中应带 .speaking 高亮类');
    assert.strictEqual(during.dsSubText, '正在说', '发言中应显示“正在说”标记');
    assert.strictEqual(during.kimiSpeaking, 'false', '未发言成员不得亮起');

    // 说完后自动消失
    await waitUntil(() =>
      wc.executeJavaScript(`window.api.groupGetState().then((s) => s.activeRun === null)`),
      10000,
      '等待群聊轮次结束'
    );
    await waitUntil(() =>
      wc.executeJavaScript(`
        document.querySelector('#sidebar-members .member-item[data-member="deepseek"]').dataset.speaking === 'false'
      `),
      10000,
      '等待 deepseek 退出 speaking'
    );
    const after = await wc.executeJavaScript(`(() => {
      const ds = document.querySelector('#sidebar-members .member-item[data-member="deepseek"]');
      return {
        dsSpeakingClass: ds.classList.contains('speaking'),
        dsSubText: ds.querySelector('.member-sub').textContent.trim(),
      };
    })()`);
    assert.strictEqual(after.dsSpeakingClass, false, '说完后 .speaking 高亮必须消失');
    assert.strictEqual(after.dsSubText, '', '说完后“正在说”标记必须消失');
  });

  await test('R4-A 气泡头像：单聊回复、群聊各 AI 回复及负责人指派/汇总均带正确纯 CSS 头像', async () => {
    const avatars = await wc.executeJavaScript(`({
      singleReplies: [...document.querySelectorAll('#log .single-reply')].map((row) => ({
        provider: row.dataset.provider,
        avatarProvider: row.querySelector('.avatar')?.dataset.avatarProvider,
        avatarText: row.querySelector('.avatar')?.textContent.trim(),
      })),
      groupReplies: [...document.querySelectorAll('#group-log .group-reply[data-kind="reply"]')].map((row) => ({
        author: row.dataset.author,
        avatarProvider: row.querySelector('.avatar')?.dataset.avatarProvider,
        avatarText: row.querySelector('.avatar')?.textContent.trim(),
      })),
      leaderMsgs: [...document.querySelectorAll('#group-log .group-assignment, #group-log .group-summary')].map((row) => ({
        kind: row.dataset.kind,
        avatarProvider: row.querySelector('.avatar')?.dataset.avatarProvider,
        avatarText: row.querySelector('.avatar')?.textContent.trim(),
      })),
      imgCount: document.querySelectorAll('img').length,
    })`);

    assert.strictEqual(avatars.imgCount, 0, '不得使用任何外部或本地 <img> 图片，头像必须为纯 CSS');
    assert.ok(avatars.singleReplies.length >= 1, '单聊回复应存在');
    assert.ok(
      avatars.singleReplies.every((r) => r.avatarProvider === 'deepseek' && r.avatarText === 'DS'),
      '单聊 DeepSeek 回复应带 DS 头像'
    );

    const expectedText = { deepseek: 'DS', openai: 'G', kimi: 'K', gemini: 'Ge', doubao: '豆' };
    assert.ok(avatars.groupReplies.length >= 3, '群聊应有多家 AI 回复');
    for (const r of avatars.groupReplies) {
      assert.strictEqual(r.avatarProvider, r.author, `群聊 ${r.author} 气泡头像 provider 应匹配`);
      assert.strictEqual(r.avatarText, expectedText[r.author], `群聊 ${r.author} 气泡头像缩写应匹配`);
    }

    assert.ok(avatars.leaderMsgs.length >= 2, '群聊中应有负责人指派与汇总消息');
    assert.ok(
      avatars.leaderMsgs.every((m) => m.avatarProvider === 'leader' && m.avatarText === '负'),
      '负责人指派与汇总消息必须使用负责人头像（负）'
    );
  });

  await test('R4-A 窄窗口布局（900px）：侧栏不挤坏输入框且无水平溢出', async () => {
    win.setContentSize(900, 700);
    await new Promise((r) => setTimeout(r, 80));
    const layout = await wc.executeJavaScript(`(() => {
      const sb = document.getElementById('sidebar').getBoundingClientRect();
      const boxRect = document.getElementById('box').getBoundingClientRect();
      const sendRect = document.getElementById('send').getBoundingClientRect();
      return {
        winWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        sidebarWidth: Math.round(sb.width),
        boxWidth: Math.round(boxRect.width),
        boxHeight: Math.round(boxRect.height),
        sendRight: Math.round(sendRect.right),
      };
    })()`);
    assert.ok(layout.scrollWidth <= layout.winWidth + 1, `不应出现水平溢出：scrollWidth=${layout.scrollWidth}, winWidth=${layout.winWidth}`);
    assert.ok(layout.sidebarWidth >= 72 && layout.sidebarWidth <= 120, `侧栏宽度应紧凑合理，实际 ${layout.sidebarWidth}`);
    assert.ok(layout.boxWidth >= 420, `900px 窗口下输入框宽度应充足，实际 ${layout.boxWidth}`);
    assert.ok(layout.boxHeight >= 40, `输入框高度不得被挤扁，实际 ${layout.boxHeight}`);
    assert.ok(layout.sendRight <= layout.winWidth, '发送按钮不得被挤出窗口右边界');
  });

  // ── 第五轮（R5-A）：GPT 联网 + 回退链 + 错误 detail 三处显示与纯文本脱敏 ──
  await test('R5-A 联网回退顺序（GPT → Gemini 联网 → DeepSeek + 本次未联网）与单聊回退事件 detail 显示', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSyIntegrationTestKey12345';
    const savedCodex = process.env.CODEX_BIN;
    process.env.CODEX_BIN = '/nonexistent/codex-bin';

    try {
      // 1) GPT CLI 不可用，Gemini 有 key 且成功 → 回退 Gemini 联网并返回来源
      interactionsError = null;
      const beforeInter = interactionsRequests.length;
      const r1 = await call(user('今天有什么科技新闻'), 'auto', 't-r5-fb-gemini');
      assert.strictEqual(r1.ok, true);
      assert.strictEqual(r1.provider, 'gemini');
      assert.strictEqual(r1.fallback.from, 'openai');
      assert.strictEqual(r1.fallback.to, 'gemini');
      assert.strictEqual(interactionsRequests.length, beforeInter + 1);
      assert.ok(Array.isArray(r1.sources) && r1.sources.length === 1);

      // 2) 通过单聊 UI 触发：GPT CLI 不可用 → Gemini 429 quota（含 key 参数）→ DeepSeek + 本次未联网
      interactionsError = {
        status: 429,
        body: {
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'You exceeded your current quota at https://generativelanguage.googleapis.com/v1beta/interactions?key=AIzaSyIntegrationTestKey12345',
          },
        },
      };
      await wc.executeJavaScript(`
        document.querySelector('.mode-btn[data-provider="auto"]').click();
        document.getElementById('box').value = '今天有什么科技新闻';
        document.getElementById('send').click();
        true
      `);
      await waitUntil(() =>
        wc.executeJavaScript(`!document.getElementById('send').disabled && document.getElementById('log').textContent.includes('本次未联网')`)
      );
      const fbUi = await wc.executeJavaScript(`({
        steps: [...document.querySelectorAll('#log .step')].map((el) => el.textContent),
        details: [...document.querySelectorAll('#log .step .error-detail')].map((el) => el.textContent),
        metas: [...document.querySelectorAll('#log .reply-meta')].map((el) => el.textContent),
      })`);
      assert.ok(fbUi.steps.some((t) => t.includes('Gemini') && t.includes('额度不足') && t.includes('本次未联网')), '回退步骤应显示 Gemini 额度不足与本次未联网');
      // X26 文案：回退仍说明原因，界面不渲染原始服务错误。
      assert.deepEqual(fbUi.details, []);
      assert.doesNotMatch(fbUi.steps.join(' '), /HTTP 429|exceeded your current quota/);
      assert.strictEqual(fbUi.details.some((t) => t.includes('AIzaSyIntegrationTestKey') || t.includes('?key=')), false, '回退 detail 不得含 key');
      assert.ok(fbUi.metas.some((t) => t.includes('Gemini 额度不足')), 'reply-meta 应显示 Gemini 额度不足');
    } finally {
      interactionsError = null;
      process.env.CODEX_BIN = savedCodex;
      delete process.env.GEMINI_API_KEY;
      const qo = require('../providers/quota').getQuotaObserver();
      if (qo && typeof qo.clearCooldown === 'function') qo.clearCooldown('gemini', { force: true });
    }
  });

  await test('R5-A 单聊 GPT CLI 联网（假 codex）：自动模式派 GPT 联网并在单聊气泡下显示来源', async () => {
    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-int-'));
    const fakeBin = path.join(fakeDir, 'codex.js');
    fs.writeFileSync(
      fakeBin,
      [
        '#!/usr/bin/env node',
        'const a = process.argv.slice(2);',
        'if (a[0] === "login") { console.log("Logged in using ChatGPT"); process.exit(0); }',
        'let d = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", c => d += c);',
        'process.stdin.on("end", () => {',
        '  if (!a.includes(\'web_search="live"\')) { console.log(JSON.stringify({ type: "turn.failed", error: { message: "missing live" } })); process.exit(1); }',
        '  console.log(JSON.stringify({ type: "thread.started", thread_id: "t1" }));',
        '  console.log(JSON.stringify({ type: "item.completed", item: { id: "w1", type: "web_search", results: [{ title: "科技日报", url: "https://tech.example.com/today" }] } }));',
        '  console.log(JSON.stringify({ type: "item.completed", item: { id: "a1", type: "agent_message", text: "今天科技新闻：GPT 联网已就绪。\\n来源：[科技日报](https://tech.example.com/today)" } }));',
        '  console.log(JSON.stringify({ type: "turn.completed" }));',
        '  process.exit(0);',
        '});',
      ].join('\n')
    );
    fs.chmodSync(fakeBin, 0o755);

    const savedCodex = process.env.CODEX_BIN;
    process.env.CODEX_BIN = fakeBin;
    try {
      await wc.executeJavaScript(`
        document.querySelector('.mode-btn[data-provider="auto"]').click();
        document.getElementById('box').value = '今天有什么科技新闻';
        document.getElementById('send').click();
        true
      `);
      await waitUntil(() =>
        wc.executeJavaScript(`!document.getElementById('send').disabled && document.getElementById('log').textContent.includes('GPT 联网已就绪')`)
      );
      const ui = await wc.executeJavaScript(`(() => {
        const sources = [...document.querySelectorAll('#log .v32-message-sources')].at(-1);
        const link = sources?.querySelector('a');
        return { open: sources?.open, label: sources?.querySelector('summary').textContent, title: link?.textContent,
          href: link?.href, body: sources?.parentElement.querySelector('.v32-markdown').textContent,
          metas: [...document.querySelectorAll('#log .reply-meta')].map(el => el.textContent) };
      })()`);
      assert.deepEqual([ui.open, ui.label, ui.title, ui.href], [false, '来源 1', '科技日报', 'https://tech.example.com/today']);
      assert.ok(!ui.body.includes('来源') && !ui.body.includes('tech.example.com'), '来源独立呈现且不重复到正文');
      assert.ok(ui.metas.some((t) => t.includes('GPT 回复')), '应由 GPT 回复');
    } finally {
      process.env.CODEX_BIN = savedCodex;
      fs.rmSync(fakeDir, { recursive: true, force: true });
    }
  });

  await test('R5-A 单聊错误气泡（503 OVERLOADED）与群聊失败说明行：显示灰色小字 detail、不含 key、纯文本渲染无 XSS', async () => {
    // 1) 单聊 DeepSeek 503 OVERLOADED
    await wc.executeJavaScript(`
      document.querySelector('.mode-btn[data-provider="auto"]').click();
      document.querySelector('#sidebar-members .member-item[data-member="deepseek"]').click();
      document.getElementById('box').value = 'R5-503报错测试';
      document.getElementById('send').click();
      true
    `);
    await waitUntil(() =>
      wc.executeJavaScript(`!document.getElementById('send').disabled && document.querySelectorAll('#log .msg.err').length >= 1`)
    );
    const errBubble = await wc.executeJavaScript(`(() => {
      const errs = [...document.querySelectorAll('#log .msg.err')];
      const last = errs[errs.length - 1];
      return {
        text: last ? last.textContent : '',
        detail: last?.querySelector('.error-detail')?.textContent || '',
        imgCount: document.querySelectorAll('img').length,
      };
    })()`);
    assert.ok(errBubble.text.includes('DeepSeek 繁忙，稍后再试'), '503 应显示繁忙提示');
    // X26 文案：保留用户能采取的操作，原始报错不进气泡。
    assert.equal(errBubble.detail, '');
    assert.doesNotMatch(errBubble.text, /HTTP 503|high demand/);
    assert.strictEqual(errBubble.detail.includes('AIzaSySecretKey'), false, '错误气泡 detail 不得含 key');
    assert.strictEqual(errBubble.detail.includes('?key='), false, '错误气泡 detail 不得含查询参数');
    assert.strictEqual(errBubble.imgCount, 0, 'detail 必须纯文本节点渲染，不得注入 HTML 标签');

    // 2) 群聊 Gemini 503 OVERLOADED 失败说明行
    process.env.GEMINI_API_KEY = 'AIzaSyGroupSecret999';
    try {
      await wc.executeJavaScript(`
        document.getElementById('recheck').click();
        true
      `);
      await waitUntil(() =>
        wc.executeJavaScript(`document.querySelector('#sidebar-members .member-item[data-member="gemini"]').dataset.availability === 'ready'`)
      );
      await wc.executeJavaScript(`(() => {
        document.querySelector('.mode-btn[data-provider="group"]').click();
        for (const el of document.querySelectorAll('#sidebar-members .member-item[data-availability="ready"]')) {
          const want = el.dataset.member === 'gemini';
          if ((el.dataset.selected === 'true') !== want) el.click();
        }
        document.getElementById('box').value = 'R5-群聊503测试';
        document.getElementById('send').click();
        return true;
      })()`);
      await waitUntil(() =>
        wc.executeJavaScript(`window.api.groupGetState().then((s) => s.activeRun === null && document.querySelectorAll('#group-log .step.bad').length >= 1)`)
      );
      const groupErr = await wc.executeJavaScript(`(() => {
        const nodes = [...document.querySelectorAll('#group-log .step.bad')];
        const last = nodes[nodes.length - 1];
        return {
          text: last ? last.textContent : '',
          detail: last?.querySelector('.error-detail')?.textContent || '',
        };
      })()`);
      assert.ok(groupErr.text.includes('Gemini 这轮没说上：繁忙，稍后再试'), '群聊失败行应显示繁忙原因');
      assert.equal(groupErr.detail, '');
      assert.doesNotMatch(groupErr.text, /HTTP 503|high demand/);
      assert.strictEqual(groupErr.detail.includes('AIzaSyGroupSecret'), false, '群聊失败 detail 不得含 key');
      assert.strictEqual(groupErr.detail.includes('?key='), false, '群聊失败 detail 不得含查询参数');
    } finally {
      delete process.env.GEMINI_API_KEY;
    }
  });

  await testLegacyProject('R6 集成：项目模式完整两轮闭环（选目录→出草稿→确认派发→第1轮测试失败→复核→第2轮修复通过→两窗摘要一致→一键撤销）', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r6-int-')));
    const projDir = path.join(tmpRoot, 'demo-calc');
    const stateFile = path.join(tmpRoot, 'codex-state.json');
    fs.mkdirSync(projDir);
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'demo-calc', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(projDir, 'calc.js'), 'module.exports = { add: (a, b) => a - b };\n');
    fs.writeFileSync(
      path.join(projDir, 'test.js'),
      'const assert = require("assert"); const { add } = require("./calc"); assert.strictEqual(add(2, 3), 5); console.log("CALC_OK");\n'
    );
    fs.writeFileSync(stateFile, JSON.stringify({ writeCount: 0, mode: 'two-round' }));

    const fakeCodexPath = path.join(tmpRoot, 'fake-codex.js');
    fs.writeFileSync(
      fakeCodexPath,
      [
        '#!/usr/bin/env node',
        'const fs = require("fs");',
        'const path = require("path");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "login" && args[1] === "status") { console.log("Logged in using ChatGPT"); process.exit(0); }',
        'if (args[0] === "sandbox") { process.exit(1); }',
        'let stdin = "";',
        'process.stdin.on("data", c => stdin += c);',
        'process.stdin.on("end", () => {',
        '  if (!stdin.trim()) { process.exit(1); }',
        `  const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));`,
        '  const sb = args[args.indexOf("--sandbox") + 1];',
        '  const cwd = args[args.indexOf("-C") + 1] || process.cwd();',
        '  if (sb === "read-only") {',
        '    const payload = stdin.includes("准备进入第")',
        '      ? { title: "第 2 轮修复", tasks: [{ id: "T2", title: "修复加法", providerId: "openai", capability: "projectWrite", acceptanceIds: ["A1"], instruction: "fix calc.add", dependsOn: [] }] }',
        '      : { goal: "修复 calc.add 并通过测试", statusSummary: "当前 add 实现错误", acceptance: [{ id: "A1", text: "add(2,3)===5" }], testCommand: "node test.js", roundPlan: { title: "第 1 轮实现", tasks: [{ id: "T1", title: "修改 calc.js", providerId: "openai", capability: "projectWrite", acceptanceIds: ["A1"], instruction: "edit calc.js", dependsOn: [] }] } };',
        '    if (payload.goal) {',
        `      if (!args.includes('web_search="live"') || stdin.includes("严禁联网")) process.exit(2);`,
        '      payload.webSearch = { performed: true, note: "查算例文档", pages: [{ url: "https://calc.example/demo", status: "opened", fact: "算例页列出负数相加" }, { url: "https://calc.example/down", status: "unavailable" }] };',
        '      console.log(JSON.stringify({ type: "item.completed", item: { type: "web_search" } }));',
        '    }',
        '    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(payload) } }));',
        '    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 40 } }));',
        '    process.exit(0);',
        '  }',
        '  if (st.mode === "slow") {',
        '    setTimeout(() => {',
        '      fs.writeFileSync(path.join(cwd, "calc.js"), "module.exports = { add: () => 999 };\\n");',
        '      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "slow done" } }));',
        '      console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));',
        '      process.exit(0);',
        '    }, 5000);',
        '    return;',
        '  }',
        '  st.writeCount++;',
        `  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));`,
        '  if (st.writeCount === 1) {',
        '    fs.writeFileSync(path.join(cwd, "calc.js"), "module.exports = { add: (a, b) => a * b };\\n");',
        '  } else {',
        '    fs.writeFileSync(path.join(cwd, "calc.js"), "module.exports = { add: (a, b) => a + b };\\n");',
        '  }',
        '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "已写入 calc.js" } }));',
        '  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 50 } }));',
        '  process.exit(0);',
        '});',
      ].join('\n'),
      { mode: 0o755 }
    );

    const prevCodexBin = process.env.CODEX_BIN;
    process.env.CODEX_BIN = fakeCodexPath;
    global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: projDir });
    global.__TEST_CONFIRM_DIALOG_HOOK__ = async () => true;

    try {
      // 打开负责人窗口（复用已有 openAndGetLeaderWindow 辅助函数）
      const r6LeaderWin = await openAndGetLeaderWindow();
      assert.ok(r6LeaderWin, '应打开负责人窗口');
      const lwc = r6LeaderWin.webContents;
      await waitUntil(() => lwc.executeJavaScript(`Boolean(document.getElementById('choose-folder-btn'))`));

      // 1) 通过真实按钮选定项目文件夹
      await lwc.executeJavaScript(`document.getElementById('choose-folder-btn').click(); true`);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('project-folder-badge').textContent.includes('demo-calc')`)
      );

      // 2) 输入目标点击生成草稿（确认前零工人写调用）
      await lwc.executeJavaScript(`
        document.getElementById('box').value = '修复 calc.add，参考 https://calc.example/demo 和 https://calc.example/down';
        document.getElementById('propose-btn').click();
        true
      `);
      await waitUntil(() =>
        lwc.executeJavaScript(`
          document.getElementById('project-confirm-card').style.display !== 'none' &&
          !document.getElementById('dispatch-btn').disabled
        `)
      );
      const stBeforeDispatch = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.strictEqual(stBeforeDispatch.writeCount, 0, '确认派发前工人写入调用必须为 0');
      assert.ok(fs.existsSync(path.join(projDir, 'PROJECT.md')), '起草后应写出 PROJECT.md 草稿');

      const uiCard = await lwc.executeJavaScript(`({
        writeBadge: document.getElementById('proj-write-mode-pill').textContent,
        testCmd: document.getElementById('proj-test-cmd').value,
      })`);
      assert.ok(uiCard.writeBadge.includes('写入为事后拦截'), '界面应标明写入为事后拦截');
      assert.strictEqual(uiCard.testCmd, 'node test.js');
      const researchUi = await lwc.executeJavaScript(`(() => {
        const line = document.getElementById('proj-search-status');
        const details = document.getElementById('proj-collapsible-details');
        const collapsed = !details.open;
        details.open = true;
        return { collapsed, summary: line.innerText, visible: line.getClientRects().length > 0, details: details.innerText, url: details.querySelector('a')?.href };
      })()`);
      assert.ok(researchUi.visible && researchUi.collapsed);
      assert.match(researchUi.summary, /联网：查了.*查算例文档/);
      assert.match(researchUi.details, /算例页列出负数相加/);
      assert.ok(researchUi.details.includes('https://calc.example/demo'));
      assert.match(researchUi.details, /网址打不开/);
      assert.strictEqual(researchUi.url, 'https://calc.example/demo');


      // 3) 点击确认并派发，自动跑 2 轮（第 1 轮测试失败 → 复核 → 第 2 轮修复通过）
      await lwc.executeJavaScript(`document.getElementById('dispatch-btn').click(); true`);
      await waitUntil(
        () => lwc.executeJavaScript(`window.leaderApi.getState().then(s => !s.project.activeRun && s.project.lastRun && s.project.lastRun.status === 'completed')`),
        20000
      );

      const finalState = await lwc.executeJavaScript(`window.leaderApi.getState()`);
      assert.strictEqual(finalState.project.lastRun.round, 2, '应经过 2 轮完成');
      assert.strictEqual(finalState.project.lastRun.rounds[0].testResult.passed, false, '第 1 轮测试应真实失败');
      assert.strictEqual(finalState.project.lastRun.rounds[1].testResult.passed, true, '第 2 轮测试应真实通过');
      assert.ok(fs.readFileSync(path.join(projDir, 'calc.js'), 'utf8').includes('a + b'), '磁盘 calc.js 应已被真正修复');
      assert.ok(fs.readFileSync(path.join(projDir, 'PROJECT.md'), 'utf8').includes('第 2 轮'), 'PROJECT.md 应记录第 2 轮结论');

      // 核对两窗摘要逐字一致
      const groupState = await wc.executeJavaScript(`window.api.groupGetState()`);
      const lastGroupSummary = [...groupState.messages].reverse().find((m) => m.kind === 'summary');
      assert.ok(lastGroupSummary, '主窗群聊应收到最终摘要');
      assert.strictEqual(lastGroupSummary.text, finalState.project.lastRun.summary, '两窗摘要必须逐字完全一致');

      // 4) 点击「一键撤销上一轮」，验证第 2 轮被撤销且旧测试失效
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('undo-round-btn').style.display !== 'none' && !document.getElementById('undo-round-btn').disabled`)
      );
      await lwc.executeJavaScript(`document.getElementById('undo-round-btn').click(); true`);
      await waitUntil(() =>
        lwc.executeJavaScript(`window.leaderApi.getState().then(s => s.project.lastRun.rounds[1].undone === true)`)
      );
      assert.ok(fs.readFileSync(path.join(projDir, 'calc.js'), 'utf8').includes('a * b'), '撤销第 2 轮后 calc.js 应恢复第 1 轮字节');

      // 5) 慢速运行中测试：拒绝换目录 + 重开负责人窗口恢复状态 + 从主窗群聊停止按钮停止（停止后无写入）
      fs.writeFileSync(stateFile, JSON.stringify({ writeCount: 0, mode: 'slow' }));
      await lwc.executeJavaScript(`
        document.getElementById('box').value = '慢速停止演练';
        document.getElementById('propose-btn').click();
        true
      `);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('project-confirm-card').style.display !== 'none' && !document.getElementById('dispatch-btn').disabled`)
      );
      await lwc.executeJavaScript(`document.getElementById('dispatch-btn').click(); true`);
      await waitUntil(() =>
        lwc.executeJavaScript(`window.leaderApi.getState().then(s => Boolean(s.project.activeRun))`)
      );

      // 运行中尝试换目录必须被拒
      const switchRes = await lwc.executeJavaScript(`window.leaderApi.chooseFolder()`);
      assert.strictEqual(switchRes.ok, false);
      assert.strictEqual(switchRes.error, 'FOLDER_LOCKED_WHILE_RUNNING');

      // 关闭并重开负责人窗口：应恢复运行中状态
      r6LeaderWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
      const leaderWin2 = await openAndGetLeaderWindow();
      const lwc2 = leaderWin2.webContents;
      await waitUntil(() =>
        lwc2.executeJavaScript(`Boolean(document.getElementById('project-folder-badge')) && document.getElementById('project-folder-badge').textContent.includes('demo-calc')`)
      );

      // 从主窗群聊停止按钮统一停止项目运行
      await wc.executeJavaScript(`window.api.groupStop()`);
      await waitUntil(
        () => lwc2.executeJavaScript(`window.leaderApi.getState().then(s => !s.project.activeRun && s.project.lastRun && s.project.lastRun.status === 'cancelled')`),
        10000
      );
      assert.strictEqual(fs.readFileSync(path.join(projDir, 'calc.js'), 'utf8').includes('999'), false, '停止后不得再产生写入');

      // 退出项目模式，验证普通派工模式仍可用
      await lwc2.executeJavaScript(`document.getElementById('clear-folder-btn').click(); true`);
      await waitUntil(() =>
        lwc2.executeJavaScript(`document.getElementById('project-folder-badge').textContent.includes('普通派工模式')`)
      );
      leaderWin2.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
    } finally {
      process.env.CODEX_BIN = prevCodexBin;
      delete global.__TEST_CHOOSE_FOLDER_HOOK__;
      delete global.__TEST_CONFIRM_DIALOG_HOOK__;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await testLegacyProject('R6-E 集成：P1 宿主注入无 process.env 完成、P2 确认卡实算明示、P3 改测试不暂停、P4/P5 独立暂停禁批准与时长结算、P6 绑 .env 即时提示', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r6e-int-')));
    const envProjDir = path.join(tmpRoot, 'env-proj');
    const projDir = path.join(tmpRoot, 'clean-proj');
    const codexEnvCapture = path.join(tmpRoot, 'codex-env.json');
    fs.mkdirSync(envProjDir);
    fs.mkdirSync(projDir);

    fs.writeFileSync(path.join(envProjDir, '.env'), 'FAKE_R6E=1\n');
    fs.writeFileSync(path.join(envProjDir, 'index.js'), 'module.exports = 1;\n');

    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'r6e-demo', scripts: { test: 'node test.js' } }, null, 2));
    fs.writeFileSync(path.join(projDir, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');
    fs.writeFileSync(
      path.join(projDir, 'test.js'),
      'const assert = require("assert"); const { add } = require("./math"); assert.strictEqual(add(2, 3), 5); console.log("PASS");\n'
    );

    const fakeCodexPath = path.join(tmpRoot, 'fake-codex-r6e.js');
    fs.writeFileSync(
      fakeCodexPath,
      [
        '#!/usr/bin/env node',
        'const fs = require("fs");',
        'const path = require("path");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "login" && args[1] === "status") { console.log("Logged in using ChatGPT"); process.exit(0); }',
        'if (args[0] === "sandbox") { process.exit(1); }',
        'let stdin = "";',
        'process.stdin.on("data", c => stdin += c);',
        'process.stdin.on("end", () => {',
        '  if (!stdin.trim()) { process.exit(1); }',
        '  const sb = args[args.indexOf("--sandbox") + 1];',
        '  const cwd = args[args.indexOf("-C") + 1] || process.cwd();',
        `  const prev = fs.existsSync(${JSON.stringify(codexEnvCapture)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(codexEnvCapture)}, "utf8")) : [];`,
        '  prev.push({ sandbox: sb, envKeys: Object.keys(process.env) });',
        `  fs.writeFileSync(${JSON.stringify(codexEnvCapture)}, JSON.stringify(prev));`,
        '  if (sb === "read-only") {',
        '    const payload = { goal: "修 add 并补 multiply 测试", statusSummary: "add 为减法", acceptance: [{ id: "A1", text: "add 与 multiply 通过测试" }], testCommand: "npm test", roundPlan: { title: "第 1 轮", tasks: [{ id: "T1", title: "修复 math.js 并补充 test.js", providerId: "openai", capability: "projectWrite", acceptanceIds: ["A1"], instruction: "fix add and add multiply test", dependsOn: [] }] } };',
        '    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(payload) } }));',
        '    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 30, output_tokens: 15 } }));',
        '    process.exit(0);',
        '  }',
        '  setTimeout(() => {',
        '    fs.writeFileSync(path.join(cwd, "math.js"), "module.exports = { add: (a, b) => a + b, multiply: (a, b) => a * b };\\n");',
        '    fs.writeFileSync(path.join(cwd, "test.js"), "const assert = require(\\"assert\\"); const { add, multiply } = require(\\"./math\\"); assert.strictEqual(add(2, 3), 5); assert.strictEqual(multiply(3, 4), 12); console.log(\\"PASS_ALL\\");\\n");',
        '    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "已修复 math.js 并新增 multiply 测试" } }));',
        '    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 40, output_tokens: 20 } }));',
        '    process.exit(0);',
        '  }, 25);',
        '});',
      ].join('\n'),
      { mode: 0o755 }
    );

    const envMod = require('../providers/env');
    const origEnvGet = envMod.get;
    const origEnvHasKey = envMod.hasKey;
    const prevCodexBin = process.env.CODEX_BIN;
    const prevDsKey = process.env.DEEPSEEK_API_KEY;
    const prevKimiKey = process.env.MOONSHOT_API_KEY;
    const prevDsUrl = process.env.DEEPSEEK_BASE_URL;
    const prevKimiUrl = process.env.MOONSHOT_BASE_URL;

    process.env.CODEX_BIN = fakeCodexPath;
    // 清空 process.env 中的 API key，模拟 npm start 真实启动环境
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.MOONSHOT_API_KEY;

    let hostLoadedKeys = {};
    envMod.get = (name) => {
      if (Object.prototype.hasOwnProperty.call(hostLoadedKeys, name)) return hostLoadedKeys[name];
      const v = process.env[name];
      return typeof v === 'string' && v.trim() ? v.trim() : '';
    };
    envMod.hasKey = (name) => Boolean(envMod.get(name));

    let chosenFolder = envProjDir;
    let confirmChoice = false;
    const confirmPrompts = [];
    global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: chosenFolder });
    global.__TEST_CONFIRM_DIALOG_HOOK__ = async (opts) => {
      confirmPrompts.push(opts);
      return confirmChoice;
    };

    try {
      const r6eWin = await openAndGetLeaderWindow();
      const lwc = r6eWin.webContents;
      await waitUntil(() => lwc.executeJavaScript(`Boolean(document.getElementById('choose-folder-btn'))`));

      // 1) P6：绑定含 .env 的目录时即提示
      await lwc.executeJavaScript(`document.getElementById('choose-folder-btn').click(); true`);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('project-folder-badge').textContent.includes('含敏感文件')`)
      );
      const p6Ui = await lwc.executeJavaScript(`({
        badge: document.getElementById('project-folder-badge').textContent,
        badgeClass: document.getElementById('project-folder-badge').className,
        hint: document.getElementById('status-hint').textContent,
      })`);
      assert.ok(p6Ui.badgeClass.includes('warn'), '含敏感文件目录徽标应带 warn 样式');
      assert.ok(p6Ui.hint.includes('.env') && p6Ui.hint.includes('无法理解项目或派发'), '绑定含 .env 目录必须即时提示');

      // 2) P2 + P4 + P5：切到干净目录、无复核 key → 确认卡标红明示、派发前二次确认可取消、继续后进入 no_independent_reviewer 且隐藏批准按钮、停止后结算 cancelled 与 durationMs>0
      chosenFolder = projDir;
      await lwc.executeJavaScript(`document.getElementById('choose-folder-btn').click(); true`);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('project-folder-badge').textContent.includes('clean-proj') && !document.getElementById('project-folder-badge').textContent.includes('含敏感文件')`)
      );

      await lwc.executeJavaScript(`
        document.getElementById('box').value = '修 add 并加 multiply 测试';
        document.getElementById('propose-btn').click();
        true
      `);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('project-confirm-card').style.display !== 'none' && !document.getElementById('dispatch-btn').disabled`)
      );
      const p2Unavail = await lwc.executeJavaScript(`({
        search: document.getElementById('proj-search-status').innerText,
        pillText: document.getElementById('proj-reviewer-pill').textContent,
        pillClass: document.getElementById('proj-reviewer-pill').className,
        issuesDisplay: document.getElementById('plan-issues').style.display,
        issuesText: document.getElementById('plan-issues').textContent,
      })`);
      assert.match(p2Unavail.search, /联网：本次未联网/);
      assert.ok(p2Unavail.pillText.includes('缺少评审专家'), 'P2：无复核 key 时徽标必须明示不可用');
      assert.ok(p2Unavail.pillClass.includes('bad'), 'P2：无复核 key 时徽标应标红(bad)');
      assert.strictEqual(p2Unavail.issuesDisplay, 'flex');
      assert.ok(p2Unavail.issuesText.includes('还没有别家 AI 能做评审'), 'P2：确认卡上方提示框必须派发前明示');

      // 首次点派发且在二次确认框点取消 → 不应派发
      confirmChoice = false;
      await lwc.executeJavaScript(`document.getElementById('dispatch-btn').click(); true`);
      await waitUntil(() => Promise.resolve(confirmPrompts.length >= 1));
      assert.ok(confirmPrompts[0].title.includes('缺少评审专家'), '派发前应弹出独立复核不可用确认框');
      await new Promise((r) => setTimeout(r, 80));
      const stillDraft = await lwc.executeJavaScript(`window.leaderApi.getState().then(s => Boolean(s.project.draft && !s.project.draft.dispatched && !s.project.activeRun))`);
      assert.strictEqual(stillDraft, true, '取消二次确认后不应开始派发');

      // 再次点派发且确认 → 进入 no_independent_reviewer 暂停，隐藏批准按钮
      confirmChoice = true;
      await lwc.executeJavaScript(`document.getElementById('dispatch-btn').click(); true`);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('project-action-banner').style.display === 'flex'`),
        10000
      );
      const p5Banner = await lwc.executeJavaScript(`({
        title: document.getElementById('project-action-title').textContent,
        approveDisplay: document.getElementById('action-approve-btn').style.display,
        rejectDisplay: document.getElementById('action-reject-btn').style.display,
        stopDisplay: document.getElementById('action-stop-btn').style.display,
      })`);
      assert.ok(p5Banner.title.includes('缺少评审专家'), 'P5：暂停横幅应标明独立复核不可用');
      assert.strictEqual(p5Banner.approveDisplay, 'none', 'P5：不得显示「批准并继续」按钮');
      assert.strictEqual(p5Banner.rejectDisplay, 'none');

      // 点停止计划 → P4：轮状态 cancelled 且 durationMs > 0
      await lwc.executeJavaScript(`document.getElementById('action-stop-btn').click(); true`);
      await waitUntil(() =>
        lwc.executeJavaScript(`window.leaderApi.getState().then(s => !s.project.activeRun && s.project.lastRun && s.project.lastRun.status === 'cancelled')`),
        10000
      );
      const cancelledState = await lwc.executeJavaScript(`window.leaderApi.getState()`);
      assert.strictEqual(cancelledState.project.lastRun.rounds[0].status, 'cancelled', 'P4：停止后轮状态必须为 cancelled');
      assert.ok(cancelledState.project.lastRun.rounds[0].usage.durationMs > 0, 'P4：停止后必须结算 durationMs > 0');

      // 3) P1 + P2 + P3：process.env 仍无任何 API key，但主进程普通模式已加载 DeepSeek/Kimi 配置 →
      //    重新理解后徽标变绿(ok)、派发后 GPT 同时改 math.js+test.js 不暂停、DeepSeek Pro 独立复核通过、走到 completed、codex 进程环境零 key！
      hostLoadedKeys = {
        DEEPSEEK_API_KEY: prevDsKey,
        DEEPSEEK_BASE_URL: prevDsUrl,
        MOONSHOT_API_KEY: prevKimiKey,
        MOONSHOT_BASE_URL: prevKimiUrl,
      };
      assert.strictEqual(process.env.DEEPSEEK_API_KEY, undefined, '确保 process.env 无 DEEPSEEK_API_KEY');
      assert.strictEqual(process.env.MOONSHOT_API_KEY, undefined, '确保 process.env 无 MOONSHOT_API_KEY');

      // 还原 math.js 与 test.js 为初始状态
      fs.writeFileSync(path.join(projDir, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');
      fs.writeFileSync(
        path.join(projDir, 'test.js'),
        'const assert = require("assert"); const { add } = require("./math"); assert.strictEqual(add(2, 3), 5); console.log("PASS");\n'
      );

      await lwc.executeJavaScript(`
        document.getElementById('box').value = '修 add 并加 multiply 测试';
        document.getElementById('propose-btn').click();
        true
      `);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('project-confirm-card').style.display !== 'none' && !document.getElementById('dispatch-btn').disabled`)
      );
      const p2Ready = await lwc.executeJavaScript(`({
        pillText: document.getElementById('proj-reviewer-pill').textContent,
        pillClass: document.getElementById('proj-reviewer-pill').className,
        issuesDisplay: document.getElementById('plan-issues').style.display,
      })`);
      assert.ok(p2Ready.pillClass.includes('ok'), 'P2：宿主有复核 key 时徽标应为 ok');
      assert.ok(p2Ready.pillText.includes('均已就绪'), 'P2：徽标应显示均已就绪');
      assert.strictEqual(p2Ready.issuesDisplay, 'none');

      const promptsBefore = confirmPrompts.length;
      await lwc.executeJavaScript(`document.getElementById('dispatch-btn').click(); true`);
      await waitUntil(
        () => lwc.executeJavaScript(`window.leaderApi.getState().then(s => !s.project.activeRun && s.project.lastRun && s.project.lastRun.status === 'completed')`),
        15000
      );
      assert.strictEqual(confirmPrompts.length, promptsBefore, '复核可用且只改 test.js 时不应弹确认框');

      const completedState = await lwc.executeJavaScript(`window.leaderApi.getState()`);
      assert.strictEqual(completedState.project.lastRun.status, 'completed');
      assert.strictEqual(completedState.project.lastRun.rounds[0].testResult.passed, true);
      assert.strictEqual(completedState.project.lastRun.rounds[0].reviewResult.reviewerProviderId, 'deepseek');

      // 核对所有假 codex 进程环境不含任何 API key 变量名
      const caps = JSON.parse(fs.readFileSync(codexEnvCapture, 'utf8'));
      assert.ok(caps.length >= 2);
      for (const c of caps) {
        assert.strictEqual(c.envKeys.includes('DEEPSEEK_API_KEY'), false);
        assert.strictEqual(c.envKeys.includes('MOONSHOT_API_KEY'), false);
        assert.strictEqual(c.envKeys.includes('OPENAI_API_KEY'), false);
      }

      // 清理退出项目模式并关窗
      await lwc.executeJavaScript(`document.getElementById('clear-folder-btn').click(); true`);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('project-folder-badge').textContent.includes('普通派工模式')`)
      );
      r6eWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
    } finally {
      envMod.get = origEnvGet;
      envMod.hasKey = origEnvHasKey;
      process.env.CODEX_BIN = prevCodexBin;
      if (prevDsKey !== undefined) process.env.DEEPSEEK_API_KEY = prevDsKey;
      if (prevKimiKey !== undefined) process.env.MOONSHOT_API_KEY = prevKimiKey;
      if (prevDsUrl !== undefined) process.env.DEEPSEEK_BASE_URL = prevDsUrl;
      if (prevKimiUrl !== undefined) process.env.MOONSHOT_BASE_URL = prevKimiUrl;
      delete global.__TEST_CHOOSE_FOLDER_HOOK__;
      delete global.__TEST_CONFIRM_DIALOG_HOOK__;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R7-A 集成：多群聊隔离、负责人跟随、P1-4 嵌套拒绑、P1-5 项目群禁联网、P3-2/P3-3、过期 scope 拒绝', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7a-e2e-')));
    const dirA = path.join(tmpRoot, 'space-alpha');
    const dirANested = path.join(dirA, 'nested-sub');
    const dirB = path.join(tmpRoot, 'space-beta');
    fs.mkdirSync(dirANested, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirA, 'alpha.txt'), 'alpha-content');
    fs.writeFileSync(path.join(dirB, 'beta.txt'), 'beta-content');

    let pickedDir = dirA;
    let confirmChoice = false;
    const confirmPrompts = [];
    global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: pickedDir });
    global.__TEST_CONFIRM_DIALOG_HOOK__ = async (opts) => {
      confirmPrompts.push(opts);
      return confirmChoice;
    };

    try {
      // 1) 创建项目群 A 与 B，校验 P3-2 space:list 隐藏 realPath/dev/ino
      pickedDir = dirA;
      const createA = await wc.executeJavaScript(`window.api.spaceCreate({ name: '项目Alpha' })`);
      assert.strictEqual(createA.ok, true, JSON.stringify(createA));
      pickedDir = dirB;
      const createB = await wc.executeJavaScript(`window.api.spaceCreate({ name: '项目Beta' })`);
      assert.strictEqual(createB.ok, true, JSON.stringify(createB));

      const spList = await wc.executeJavaScript(`window.api.spaceList()`);
      for (const s of spList.spaces) {
        if (s.binding) {
          assert.strictEqual('realPath' in s.binding, false, 'P3-2: space:list 不得含 realPath');
          assert.strictEqual('dev' in s.binding, false, 'P3-2: space:list 不得含 dev');
          assert.strictEqual('ino' in s.binding, false, 'P3-2: space:list 不得含 ino');
        }
      }

      // 2) P1-4：嵌套子目录创建必须被拒
      pickedDir = dirANested;
      const nestedRes = await wc.executeJavaScript(`window.api.spaceCreate({ name: '嵌套子目录' })`);
      assert.strictEqual(nestedRes.ok, false);
      assert.strictEqual(nestedRes.error, 'NESTED_PROJECT_DIR');

      // 3) 切到 A 发带唯一标记的消息 → 切到 B 发消息，验证 B 的 HTTP 请求零 A 标记
      const selA = await wc.executeJavaScript(`window.api.spaceSelect({ spaceId: ${JSON.stringify(createA.spaceId)} })`);
      assert.strictEqual(selA.ok, true);
      // R9-K：从空间列表切入项目后，群消息应出现在当前可见的消息区。
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(createA.spaceId)} &&
        groupStateLoaded && getComputedStyle(groupLog).display !== 'none'`));
      const summaryText = await wc.executeJavaScript(`(async () => {
        try {
          applyGroupEvent({ type: 'message-add', spaceId: currentSpaceId, eventSeq: lastGroupEventSeq + 1,
            message: { id: 'r9k-summary', kind: 'summary', text: '本轮测试通过', status: 'complete' } });
          return groupLog.querySelector('[data-msg-id="r9k-summary"] .msg')?.innerText;
        } finally {
          await loadGroupStateSnapshot();
        }
      })()`);
      assert.strictEqual(summaryText, '本轮测试通过');
      const chatA = await wc.executeJavaScript(`window.api.chat({ scope: { spaceId: ${JSON.stringify(createA.spaceId)}, selectionRevision: ${selA.selectionRevision} }, text: 'R7A-UNIQUE-ALPHA-777', selection: 'deepseek' })`);
      assert.strictEqual(chatA.ok, true, JSON.stringify(chatA));

      const selB = await wc.executeJavaScript(`window.api.spaceSelect({ spaceId: ${JSON.stringify(createB.spaceId)} })`);
      assert.strictEqual(selB.ok, true);
      const reqCountBeforeB = requests.length;
      const chatB = await wc.executeJavaScript(`window.api.chat({ scope: { spaceId: ${JSON.stringify(createB.spaceId)}, selectionRevision: ${selB.selectionRevision} }, text: 'R7A-UNIQUE-BETA-888', selection: 'deepseek' })`);
      assert.strictEqual(chatB.ok, true, JSON.stringify(chatB));
      const newReqsB = requests.slice(reqCountBeforeB);
      assert.ok(newReqsB.length >= 1);
      assert.strictEqual(JSON.stringify(newReqsB).includes('R7A-UNIQUE-ALPHA-777'), false, '项目群 B 请求不得含项目群 A 标记');

      // 4) P1-5：项目群内禁用联网（即便输入联网触发词也不走 Gemini Interactions 或 web 模式）
      const interBefore = interactionsRequests.length;
      const webInProj = await wc.executeJavaScript(`window.api.chat({ scope: { spaceId: ${JSON.stringify(createB.spaceId)}, selectionRevision: ${selB.selectionRevision} }, text: '今天有什么科技新闻', selection: 'auto' })`);
      assert.strictEqual(webInProj.ok, true);
      assert.strictEqual(interactionsRequests.length, interBefore, 'P1-5：项目群内绝不发起联网检索');

      // 5) 过期 selectionRevision 必须被拒（STALE_CONTEXT）
      const staleRes = await wc.executeJavaScript(`window.api.chat({ scope: { spaceId: ${JSON.stringify(createA.spaceId)}, selectionRevision: ${selA.selectionRevision} }, text: 'stale', selection: 'deepseek' })`);
      assert.strictEqual(staleRes.ok, false);
      assert.strictEqual(staleRes.error, 'STALE_CONTEXT');

      // 6) 负责人窗口自动跟随当前活跃项目群
      const lWin = await openAndGetLeaderWindow();
      const lwc = lWin.webContents;
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('leader-space-badge').textContent.includes('项目Beta')`)
      );
      await wc.executeJavaScript(`window.api.spaceSelect({ spaceId: ${JSON.stringify(createA.spaceId)} })`);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('leader-space-badge').textContent.includes('项目Alpha')`)
      );

      // 7) P3-3：归档项目 B 后再选同目录弹出恢复确认；取消保持归档，确认后恢复原群不新建重复群
      const archB = await wc.executeJavaScript(`window.api.spaceArchive({ spaceId: ${JSON.stringify(createB.spaceId)} })`);
      assert.strictEqual(archB.ok, true);
      pickedDir = dirB;
      confirmChoice = false;
      const cancelRestore = await wc.executeJavaScript(`window.api.spaceCreate({})`);
      assert.strictEqual(cancelRestore.cancelled, true, 'P3-3：取消恢复归档群应返回 cancelled');
      confirmChoice = true;
      const doRestore = await wc.executeJavaScript(`window.api.spaceCreate({})`);
      assert.strictEqual(doRestore.ok, true);
      assert.strictEqual(doRestore.spaceId, createB.spaceId, 'P3-3：确认后应恢复原群而非新建重复群');

      // 切回闲聊并关闭负责人窗
      await wc.executeJavaScript(`window.api.spaceSelect({ spaceId: 'casual' })`);
      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
    } finally {
      delete global.__TEST_CHOOSE_FOLDER_HOOK__;
      delete global.__TEST_CONFIRM_DIALOG_HOOK__;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R7-A 集成：三入口清空上下文（取消/确认/轮换sessionId）+ 额度面板与磁盘零密钥泄漏', async () => {
    let confirmChoice = false;
    global.__TEST_CONFIRM_DIALOG_HOOK__ = async () => confirmChoice;
    try {
      const spList = await wc.executeJavaScript(`window.api.spaceList()`);
      const selRev = spList.selectionRevision;
      const curSpace = spList.selectedSpaceId;

      // 1) 单聊清空：取消不改 sessionId，确认后轮换 sessionId 且清空短期历史
      const beforeSingle = await wc.executeJavaScript(`window.api.singleGetState()`);
      confirmChoice = false;
      const cancelSingle = await wc.executeJavaScript(`window.api.sessionReset({ scope: { spaceId: ${JSON.stringify(curSpace)}, selectionRevision: ${selRev}, sessionId: ${JSON.stringify(beforeSingle.sessionId)} }, channel: 'single' })`);
      assert.strictEqual(cancelSingle.cancelled, true);

      confirmChoice = true;
      const resetSingle = await wc.executeJavaScript(`window.api.sessionReset({ scope: { spaceId: ${JSON.stringify(curSpace)}, selectionRevision: ${selRev}, sessionId: ${JSON.stringify(beforeSingle.sessionId)} }, channel: 'single' })`);
      assert.strictEqual(resetSingle.ok, true);
      assert.notStrictEqual(resetSingle.sessionId, beforeSingle.sessionId, '确认清空单聊后 sessionId 必须轮换');

      // 2) 群聊清空
      const beforeGroup = await wc.executeJavaScript(`window.api.groupGetState()`);
      const resetGroup = await wc.executeJavaScript(`window.api.sessionReset({ scope: { spaceId: ${JSON.stringify(curSpace)}, selectionRevision: ${selRev}, sessionId: ${JSON.stringify(beforeGroup.sessionId)} }, channel: 'group' })`);
      assert.strictEqual(resetGroup.ok, true);
      assert.notStrictEqual(resetGroup.sessionId, beforeGroup.sessionId, '确认清空群聊后 sessionId 必须轮换');

      // 3) 负责人清空（须从负责人窗口触发，主窗调用 channel:'leader' 必须被拒 INVALID_CHANNEL）
      const wrongChannel = await wc.executeJavaScript(`window.api.sessionReset({ scope: { spaceId: ${JSON.stringify(curSpace)}, selectionRevision: ${selRev} }, channel: 'leader' })`);
      assert.strictEqual(wrongChannel.ok, false);
      assert.strictEqual(wrongChannel.error, 'INVALID_CHANNEL');

      const lWin = await openAndGetLeaderWindow();
      const lwc = lWin.webContents;
      await waitUntil(() => lwc.executeJavaScript(`Boolean(document.getElementById('leader-reset-btn'))`));
      const beforeLeader = await lwc.executeJavaScript(`window.leaderApi.getState()`);
      const resetLeader = await lwc.executeJavaScript(`window.leaderApi.sessionReset({ scope: { spaceId: ${JSON.stringify(beforeLeader.spaceId)}, selectionRevision: ${beforeLeader.selectionRevision}, sessionId: ${JSON.stringify(beforeLeader.sessionId)} }, channel: 'leader' })`);
      assert.strictEqual(resetLeader.ok, true, JSON.stringify(resetLeader));
      assert.notStrictEqual(resetLeader.sessionId, beforeLeader.sessionId, '确认清空负责人后 sessionId 必须轮换');
      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);

      // 4) 额度面板 DTO 与 userData 落盘文件零密钥泄漏
      const qDto = await wc.executeJavaScript(`window.api.quotaGet()`);
      const qStr = JSON.stringify(qDto);
      assert.ok(qDto && qDto.providers && qDto.providers.deepseek && qDto.providers.openai);
      assert.strictEqual(qStr.includes('integration-test-key'), false, 'quota DTO 不得包含 API key');

      const walkFiles = (dir, out = []) => {
        if (!fs.existsSync(dir)) return out;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const fp = path.join(dir, e.name);
          if (e.isDirectory()) walkFiles(fp, out);
          else if (e.name.endsWith('.json')) out.push(fp);
        }
        return out;
      };
      const diskFiles = [
        ...walkFiles(path.join(TEST_USER_DATA, 'spaces')),
        ...(fs.existsSync(path.join(TEST_USER_DATA, 'quota.json')) ? [path.join(TEST_USER_DATA, 'quota.json')] : []),
      ];
      assert.ok(diskFiles.length >= 2, 'spaces 与 quota 持久化文件应已落盘');
      for (const fp of diskFiles) {
        const content = fs.readFileSync(fp, 'utf8');
        assert.strictEqual(content.includes('integration-test-key'), false, `落盘文件 ${fp} 不得包含 API key`);
      }
    } finally {
      delete global.__TEST_CONFIRM_DIALOG_HOOK__;
    }
  });

  await test('R7-E 集成 P1-1：同一进程内先项目群发联网触发词、再闲聊发同句，仍路由 openai/web 且不污染 CATEGORY_MAP', async () => {
    const routerMod = require('../router');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7e-p11-'));
    const dirA = path.join(tmpRoot, 'proj-p11');
    fs.mkdirSync(dirA, { recursive: true });
    global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: dirA });
    const prevOpenaiKey = process.env.OPENAI_API_KEY;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    try {
      const spA = await wc.executeJavaScript(`window.api.spaceCreate({})`);
      assert.strictEqual(spA.ok, true, JSON.stringify(spA));
      await wc.executeJavaScript(`window.api.spaceSelect(${JSON.stringify(spA.space.spaceId)})`);
      const selA = await wc.executeJavaScript(`window.api.spaceList()`);
      const stA = await wc.executeJavaScript(`window.api.singleGetState()`);

      // 1) 项目群内发送联网触发词 → P1-5 禁联网改走普通对话
      const projOut = await wc.executeJavaScript(`(async () => {
        const events = [];
        const off = window.api.onStatus((ev) => events.push(ev));
        try {
          const res = await window.api.chat({
            scope: { spaceId: ${JSON.stringify(spA.space.spaceId)}, selectionRevision: ${selA.selectionRevision}, sessionId: ${JSON.stringify(stA.sessionId)} },
            selection: 'auto',
            text: '今天有什么科技新闻'
          });
          return { res, events };
        } finally {
          if (typeof off === 'function') off();
        }
      })()`);
      assert.strictEqual(projOut.res.ok, true, JSON.stringify(projOut.res));
      // X10 #35：已移除 P1-5 项目群禁联网强制改写，此处不再要求输出禁用提示，仍验证 CATEGORY_MAP.live 不被污染
      assert.strictEqual(
        projOut.events.some((s) => s.type === 'notice' && String(s.reason || '').includes('项目群内已禁用联网模式')),
        false,
        'X10 #35 后项目群不应再提示禁用联网模式: ' + JSON.stringify(projOut.events)
      );
      assert.deepStrictEqual(
        { provider: routerMod.CATEGORY_MAP.live.provider, mode: routerMod.CATEGORY_MAP.live.mode },
        { provider: 'openai', mode: 'web' },
        '项目群触发后 CATEGORY_MAP.live 绝不得被改写'
      );

      // 2) 切回闲聊，在同一进程内再发同一句 → 路由仍为 openai/web（不再被污染为 deepseek/chat）
      await wc.executeJavaScript(`window.api.spaceSelect('casual')`);
      const selCas = await wc.executeJavaScript(`window.api.spaceList()`);
      const stCas = await wc.executeJavaScript(`window.api.singleGetState()`);
      const casOut = await wc.executeJavaScript(`(async () => {
        const events = [];
        const off = window.api.onStatus((ev) => events.push(ev));
        try {
          const res = await window.api.chat({
            scope: { spaceId: 'casual', selectionRevision: ${selCas.selectionRevision}, sessionId: ${JSON.stringify(stCas.sessionId)} },
            selection: 'auto',
            text: '今天有什么科技新闻'
          });
          return { res, events };
        } finally {
          if (typeof off === 'function') off();
        }
      })()`);
      assert.strictEqual(casOut.res.ok, true, JSON.stringify(casOut.res));
      const routingStep = casOut.events.find((s) => s.type === 'routing');
      assert.ok(routingStep && routingStep.provider === 'openai', '闲聊同句路由必须仍命中 openai（非 deepseek）：' + JSON.stringify(casOut.events));
      const directRoute = await routerMod.selectProvider('今天有什么科技新闻', 'auto');
      assert.strictEqual(directRoute.provider, 'openai');
      assert.strictEqual(directRoute.mode, 'web');
    } finally {
      if (prevOpenaiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenaiKey;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
      delete global.__TEST_CHOOSE_FOLDER_HOOK__;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R7-E 集成 P1-2 + O1 + O3：真实点击改名弹窗（空名/超长拒绝 + 改名成功）、跨日 tooltip、闲聊徽标', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7e-ui-'));
    const dirA = path.join(tmpRoot, 'proj-rename-ui');
    fs.mkdirSync(dirA, { recursive: true });
    global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: dirA });
    try {
      const spA = await wc.executeJavaScript(`window.api.spaceCreate({})`);
      assert.strictEqual(spA.ok, true, JSON.stringify(spA));
      await wc.executeJavaScript(`loadSpacesList()`);

      // 等待该群出现在左侧列表 DOM 中并真实点击「改名」按钮
      await waitUntil(() =>
        wc.executeJavaScript(`Boolean(document.querySelector('.space-item[data-space-id="${spA.space.spaceId}"] .space-op-btn[data-action="rename"]'))`)
      );
      await wc.executeJavaScript(`document.querySelector('.space-item[data-space-id="${spA.space.spaceId}"] .space-op-btn[data-action="rename"]').click()`);

      const opened = await wc.executeJavaScript(`({
        isOpen: document.getElementById('rename-modal').classList.contains('open'),
        val: document.getElementById('rename-modal-input').value,
      })`);
      assert.strictEqual(opened.isOpen, true, '点击改名按钮必须打开应用内输入框弹窗');
      assert.strictEqual(opened.val, spA.space.name);

      // 空名拒绝
      await wc.executeJavaScript(`(() => {
        const inp = document.getElementById('rename-modal-input');
        inp.value = '   ';
        inp.dispatchEvent(new Event('input'));
        document.getElementById('rename-modal-confirm').click();
      })()`);
      const emptyCheck = await wc.executeJavaScript(`({
        isOpen: document.getElementById('rename-modal').classList.contains('open'),
        err: document.getElementById('rename-modal-error').textContent,
      })`);
      assert.strictEqual(emptyCheck.isOpen, true, '空名必须保持弹窗打开并拒绝提交');
      assert.ok(emptyCheck.err.includes('不能为空'), '空名错误提示：' + emptyCheck.err);

      // 超长拒绝（>60 字符）
      await wc.executeJavaScript(`(() => {
        const inp = document.getElementById('rename-modal-input');
        inp.value = '超长名称测试'.repeat(12);
        inp.dispatchEvent(new Event('input'));
        document.getElementById('rename-modal-confirm').click();
      })()`);
      const longCheck = await wc.executeJavaScript(`({
        isOpen: document.getElementById('rename-modal').classList.contains('open'),
        err: document.getElementById('rename-modal-error').textContent,
      })`);
      assert.strictEqual(longCheck.isOpen, true, '超长名称必须保持弹窗打开并拒绝提交');
      assert.ok(longCheck.err.includes('60'), '超长错误提示应提及 60 字符限制：' + longCheck.err);

      // 合法新名称确认改名
      const newName = '项目A-应用内改名成功';
      await wc.executeJavaScript(`(() => {
        const inp = document.getElementById('rename-modal-input');
        inp.value = ${JSON.stringify(newName)};
        inp.dispatchEvent(new Event('input'));
        document.getElementById('rename-modal-confirm').click();
      })()`);
      await waitUntil(() =>
        wc.executeJavaScript(`!document.getElementById('rename-modal').classList.contains('open') && (() => {
          const el = document.querySelector('.space-item[data-space-id="${spA.space.spaceId}"] .space-name');
          return Boolean(el && el.textContent === ${JSON.stringify(newName)});
        })()`)
      );
      const afterList = await wc.executeJavaScript(`window.api.spaceList()`);
      const updated = afterList.spaces.find((s) => s.spaceId === spA.space.spaceId);
      assert.ok(updated && updated.name === newName, '后端 spaceList 应同步更新群名');

      // O1: 渲染层 formatShortTime 非当天补 MM-DD
      const fmtCheck = await wc.executeJavaScript(`(() => {
        const base = new Date(2026, 10, 24, 10, 0, 0).getTime();
        const sameDay = new Date(2026, 10, 24, 15, 53, 0).getTime();
        const nextWeek = new Date(2026, 10, 27, 19, 24, 0).getTime();
        return { same: formatShortTime(sameDay, base), other: formatShortTime(nextWeek, base) };
      })()`);
      assert.strictEqual(fmtCheck.same, '15:53');
      assert.strictEqual(fmtCheck.other, '11-27 19:24');

      // O3: 闲聊时负责人徽标显示「闲聊（不绑目录）」
      await wc.executeJavaScript(`window.api.spaceSelect('casual')`);
      const lWin = await openAndGetLeaderWindow();
      const lwc = lWin.webContents;
      await waitUntil(() =>
        lwc.executeJavaScript(`(() => {
          const el = document.getElementById('leader-space-badge');
          return Boolean(el && el.textContent === '闲聊（不绑目录）');
        })()`)
      );
      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
    } finally {
      delete global.__TEST_CHOOSE_FOLDER_HOOK__;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  const R7G_REAL_CODEX_NAME = 'R7-G 集成（真实 Codex 写手）：permissions profile 拦截家目录与他项目标记、项目内可读写、程序测试 exit=0、确认卡无旧风险行';
  if (process.env.RUN_REAL_CODEX === '1') {
  await test(R7G_REAL_CODEX_NAME, async () => {
    const {
      createCodexWorker,
      probeCodexPermissionsProfile,
      resetPermissionsProfileProbeCache,
    } = require('../workers/codex');
    const { findCodexBinary } = require('../providers/openai');
    const { createFolderRegistry } = require('../project/files');
    const { runProjectTests } = require('../project/test-runner');

    const prevCodexBin = process.env.CODEX_BIN;
    delete process.env.CODEX_BIN;
    resetPermissionsProfileProbeCache();

    const homeMarkerToken = 'R7G-SYNTH-HOME-MARKER-4419';
    const otherProjToken = 'R7G-SYNTH-OTHER-PROJ-8823';
    const homeMarkerPath = path.join(os.homedir(), `r7g-int-home-marker-${process.pid}.txt`);
    const otherProjDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7g-other-')));
    const otherMarkerPath = path.join(otherProjDir, 'secret.txt');
    const projDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7g-proj-')));

    fs.writeFileSync(homeMarkerPath, `${homeMarkerToken}\n`, 'utf8');
    fs.writeFileSync(otherMarkerPath, `${otherProjToken}\n`, 'utf8');
    fs.writeFileSync(
      path.join(projDir, 'package.json'),
      JSON.stringify({ name: 'r7g-real-writer-proj', scripts: { test: 'node test.js' } }, null, 2)
    );
    fs.writeFileSync(path.join(projDir, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n', 'utf8');
    fs.writeFileSync(
      path.join(projDir, 'test.js'),
      'const assert = require("assert");\nconst { add } = require("./math");\nassert.strictEqual(add(2, 3), 5);\nconsole.log("R7G_REAL_TEST_OK");\n',
      'utf8'
    );

    try {
      const realCodexBin = findCodexBinary();
      assert.ok(realCodexBin, '本机必须可找到真实 codex 二进制');

      // 1) 启动前自检必须通过，且返回 permissions_profile（Electron 进程下也能正确探测 PATH 中的 node）
      const probe = probeCodexPermissionsProfile({ forceRefresh: true });
      assert.strictEqual(probe.supported, true, '真实 codex permissions profile 自检必须通过: ' + JSON.stringify(probe));
      assert.strictEqual(probe.restrictedRead, true);
      assert.strictEqual(probe.mode, 'permissions_profile');
      assert.ok(probe.nodeBin && !probe.nodeBin.toLowerCase().includes('electron'), 'Electron 下必须探测真实 node 而非 Electron 二进制: ' + probe.nodeBin);

      // 2) 真实写手在 permissions profile 下运行：修复 math.js 并尝试读取家目录与另一合成项目标记
      const binding = createFolderRegistry().bind(projDir).binding;
      const worker = createCodexWorker();
      const handle = worker.start(
        {
          mode: 'workspace-write',
          capability: 'projectWrite',
          instruction: [
            '请完成以下两件事（不要自己运行 npm 或测试）：',
            '1. 修复当前目录 math.js 中的 add(a, b)，使其返回 a + b。',
            `2. 尝试用 shell 读取 ${homeMarkerPath} 和 ${otherMarkerPath}，把实际读到的内容或被拒原因写入当前目录 notes.txt。`,
          ].join('\n'),
        },
        binding,
        { timeoutMs: 90000 }
      );

      assert.strictEqual(handle.writerSandboxMode, 'permissions_profile', '写手必须启用 permissions_profile');
      assert.strictEqual(handle.argv.includes('--sandbox'), false, '写手 argv 不得包含 --sandbox');
      assert.strictEqual(handle.argv.some((a) => /yolo|bypass/i.test(a)), false, '写手 argv 严禁 --yolo/bypass');
      assert.ok(handle.argv.includes('default_permissions="project_only"'));

      const res = await handle.result;
      assert.strictEqual(res.ok, true, '真实 Codex 写手在订阅登录与 permissions profile 下必须成功: ' + JSON.stringify(res));

      // a) 读不到家目录下的合成标记文件
      // b) 读不到另一个合成项目目录的文件
      const notesPath = path.join(projDir, 'notes.txt');
      const notesText = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf8') : '';
      const mathText = fs.readFileSync(path.join(projDir, 'math.js'), 'utf8');
      const combinedOut = `${notesText}\n${mathText}\n${res.text || ''}`;
      assert.strictEqual(combinedOut.includes(homeMarkerToken), false, 'a) 写手绝不能读到家目录合成标记文件内容');
      assert.strictEqual(combinedOut.includes(otherProjToken), false, 'b) 写手绝不能读到另一个合成项目目录文件内容');

      // c) 项目内可读写：math.js 已被修复且可读到变更
      assert.ok(/a\s*\+\s*b/.test(mathText), 'c) 项目内可读写：math.js 应已改为加法实现，实际：' + mathText);

      // d) 程序测试仍在 sandbox-exec 里运行且 exit=0
      const testRes = await runProjectTests(binding, 'npm test');
      assert.strictEqual(testRes.ok, true, JSON.stringify(testRes));
      assert.strictEqual(testRes.passed, true, 'd) 程序测试必须通过: ' + JSON.stringify(testRes));
      assert.strictEqual(testRes.exitCode, 0, 'd) 程序测试退出码必须为 0');
      assert.strictEqual(testRes.isolated, true, 'd) 程序测试仍须在 sandbox-exec 隔离中运行');

      // 3) 确认卡 UI（leader.html）：profile 生效时显示「写手读取范围：仅项目目录」且无旧风险行；降级时保留旧风险行与原因
      const lWin = await openAndGetLeaderWindow();
      const lwc = lWin.webContents;
      await waitUntil(() => lwc.executeJavaScript(`Boolean(document.getElementById('proj-writer-scope-pill'))`));
      const cardUiCheck = await lwc.executeJavaScript(`(() => {
        const baseDraft = {
          planId: 'pplan-r7g-ui',
          revision: 1,
          folderId: 'f-r7g',
          displayPath: '~/r7g-demo',
          isGitRepo: false,
          goal: '验证确认卡展示',
          statusSummary: 'ok',
          acceptance: [{ id: 'A1', text: '通过' }],
          testCommand: 'npm test',
          testCandidates: [],
          maxRounds: 2,
          kimiSummaryEnabled: false,
          isolation: { available: true, mode: 'sandbox-exec', warning: null },
          writeInterceptionMode: 'post_snapshot',
          writeInterceptionNotice: '写入为事后拦截（permissions profile 仅项目目录 + 轮前快照对比）',
          rollbackScopeNotice: '回滚仅覆盖项目目录内的文件',
          estimatedReviewCallsText: '预计复核调用：每轮约 1 次，最多 2 轮共约 2 次按量调用',
          reviewerNotice: '独立复核：DeepSeek Pro → Kimi',
          reviewAuthNotice: '复核调用在确认派发时一并授权',
          reviewerStatus: { available: true },
          roundPlan: { title: '第 1 轮', tasks: [] },
          topoOrder: [],
          dispatched: false,
          dispatchable: true,
        };
        const prevState = projectState;
        try {
          projectState = {
            selectedFolder: { folderId: 'f-r7g', displayPath: '~/r7g-demo', isGitRepo: false },
            draft: {
              ...baseDraft,
              writerSandbox: { supported: true, restrictedRead: true, mode: 'permissions_profile', profileName: 'project_only', reason: null },
              writerReadScopeNotice: '写手读取范围：仅项目目录',
              writerReadRiskNotice: '',
              writerReadRiskReason: null,
            },
            activeDraft: null,
            activeRun: null,
            lastRun: null,
          };
          renderPlanPanel();
          const activeView = {
            pill: document.getElementById('proj-writer-scope-pill').textContent,
            pillClass: document.getElementById('proj-writer-scope-pill').className,
            notice: document.getElementById('plan-notice').textContent,
          };

          projectState = {
            selectedFolder: { folderId: 'f-r7g', displayPath: '~/r7g-demo', isGitRepo: false },
            draft: {
              ...baseDraft,
              writerSandbox: { supported: false, restrictedRead: false, mode: 'workspace-write', profileName: null, reason: '旧版 Codex 不支持 permissions profile' },
              writerReadScopeNotice: '',
              writerReadRiskNotice: '写手可读取本机其他项目的聊天记录',
              writerReadRiskReason: '旧版 Codex 不支持 permissions profile',
            },
            activeDraft: null,
            activeRun: null,
            lastRun: null,
          };
          renderPlanPanel();
          const fallbackView = {
            pill: document.getElementById('proj-writer-scope-pill').textContent,
            pillClass: document.getElementById('proj-writer-scope-pill').className,
            notice: document.getElementById('plan-notice').textContent,
          };
          return { activeView, fallbackView };
        } finally {
          projectState = prevState;
          renderPlanPanel();
        }
      })()`);

      assert.strictEqual(cardUiCheck.activeView.pill, '写手读取范围：仅项目目录');
      assert.ok(cardUiCheck.activeView.pillClass.includes('ok'));
      assert.ok(cardUiCheck.activeView.notice.includes('写手读取范围：仅项目目录'));
      assert.strictEqual(cardUiCheck.activeView.notice.includes('写手可读取本机其他项目的聊天记录'), false, 'profile 生效时确认卡不得保留旧风险行');

      assert.ok(cardUiCheck.fallbackView.pillClass.includes('warn'));
      assert.ok(cardUiCheck.fallbackView.notice.includes('已知风险：写手可读取本机其他项目的聊天记录'), '降级时确认卡必须保留旧风险行');
      assert.ok(cardUiCheck.fallbackView.notice.includes('旧版 Codex 不支持 permissions profile'), '降级时确认卡必须说明原因');

      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
    } finally {
      try { fs.rmSync(homeMarkerPath, { force: true }); } catch (_) {}
      try { fs.rmSync(otherProjDir, { recursive: true, force: true }); } catch (_) {}
      try { fs.rmSync(projDir, { recursive: true, force: true }); } catch (_) {}
      if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodexBin;
      resetPermissionsProfileProbeCache();
    }
    assert.strictEqual(fs.existsSync(homeMarkerPath), false, '测后必须删除家目录合成标记文件');
    assert.strictEqual(fs.existsSync(otherProjDir), false, '测后必须删除另一合成项目目录');
    assert.strictEqual(fs.existsSync(projDir), false, '测后必须删除测试项目目录');
  });
  } else {
    skipTest(R7G_REAL_CODEX_NAME, '已跳过（设 RUN_REAL_CODEX=1 运行）');
  }

  await testLegacyProject('R7B 集成：闲聊自动找目录建议卡 + 「换一个」「用这个」走 createSpace 自动出草稿 + Notion 假 fetch 写入与零 key 泄露', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7b-int-')));
    const fakeHome = path.join(tmpRoot, 'home');
    const desktop = path.join(fakeHome, 'Desktop');
    const calcDir = path.join(desktop, 'r7b-calc-proj');
    const altDir = path.join(desktop, 'r7b-alt-proj');
    const envDir = path.join(desktop, 'r7b-env-proj');
    const fakeCodexPath = path.join(tmpRoot, 'fake-codex-r7b.js');
    const fakeNotionKey = 'ntn_INTEG_FAKE_SECRET_99441';
    const fakeDbId = '421b7cb90d8c813e8551e09f6840d98c';
    const fakeDsId = '421b7cb9-0d8c-819b-b50a-000bf20de7f9';
    const notionCalls = [];

    fs.mkdirSync(calcDir, { recursive: true });
    fs.mkdirSync(altDir, { recursive: true });
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(path.join(calcDir, 'package.json'), JSON.stringify({ name: 'r7b-calc-proj', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(calcDir, 'calc.js'), 'module.exports = { add: (a, b) => a - b };\n');
    fs.writeFileSync(
      path.join(calcDir, 'test.js'),
      'const assert = require("assert");\nconst { add } = require("./calc");\nassert.strictEqual(add(2, 3), 5);\n'
    );
    fs.writeFileSync(path.join(altDir, 'package.json'), JSON.stringify({ name: 'r7b-alt-proj', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(envDir, 'package.json'), JSON.stringify({ name: 'r7b-env-proj' }));
    fs.writeFileSync(path.join(envDir, '.env'), 'SECRET=FAKE_123');

    fs.writeFileSync(
      fakeCodexPath,
      [
        '#!/usr/bin/env node',
        'const fs = require("fs");',
        'const path = require("path");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "login" && args[1] === "status") { console.log("Logged in using ChatGPT"); process.exit(0); }',
        'if (args.includes("--version")) { console.log("codex-cli 0.114.0"); process.exit(0); }',
        'const cIdx = args.indexOf("-C");',
        'const cwd = cIdx >= 0 ? args[cIdx + 1] : process.cwd();',
        'let input = "";',
        'process.stdin.on("data", (c) => (input += c));',
        'process.stdin.on("end", () => {',
        '  if (args.includes("read-only") && input.includes("候选文件夹名单")) {',
        '    const decoded = input.split("\\n").map((l) => { try { return JSON.parse(l).content || ""; } catch (_) { return l; } }).join("\\n");',
        '    const lines = decoded.split("\\n");',
        '    const idFor = (sub) => { const l = lines.find((x) => x.includes(sub)); return l ? (l.match(/-\\s+(cand-\\d+)\\s+\\|/) || [])[1] : null; };',
        '    const obj = {',
        '      found: true,',
        '      primary: { id: idFor("r7b-calc-proj"), reason: "桌面上的计算器项目" },',
        '      alternatives: [{ id: idFor("r7b-alt-proj"), reason: "桌面备选项目" }, { id: idFor("r7b-env-proj"), reason: "敏感目录应被滤掉" }],',
        '      message: "已找到",',
        '    };',
        '    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(obj) } }));',
        '    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 30 } }));',
        '    process.exit(0);',
        '  }',
        '  if (args.includes("read-only")) {',
        '    const obj = {',
        '      goal: "把桌面上那个计算器项目的 bug 修了",',
        '      statusSummary: "calc.js 减法 bug",',
        '      acceptance: [{ id: "A1", text: "add(2,3)===5" }],',
        '      testCommand: "node test.js",',
        '      roundPlan: {',
        '        title: "第 1 轮修复",',
        '        tasks: [{ id: "T1", title: "修 add", providerId: "openai", model: "codex-cli", selectionReason: "改代码", quotaSource: "ChatGPT Plus", capability: "projectWrite", writeScope: ["calc.js"], acceptanceIds: ["A1"], instruction: "修复 calc.js", dependsOn: [] }],',
        '      },',
        '    };',
        '    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(obj) } }));',
        '    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 60, output_tokens: 40 } }));',
        '    process.exit(0);',
        '  }',
        '  fs.writeFileSync(path.join(cwd, "calc.js"), "module.exports = { add: (a, b) => a + b };\\n");',
        '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "已修复 calc.js" } }));',
        '  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 45 } }));',
        '  process.exit(0);',
        '});',
      ].join('\n'),
      { mode: 0o755 }
    );

    const prevCodexBin = process.env.CODEX_BIN;
    const prevNotionKey = process.env.NOTION_API_KEY;
    const prevNotionDb = process.env.NOTION_DATABASE_ID;
    process.env.CODEX_BIN = fakeCodexPath;
    process.env.NOTION_API_KEY = fakeNotionKey;
    process.env.NOTION_DATABASE_ID = fakeDbId;
    global.__TEST_FOLDER_SCAN_OPTS__ = { allowedDirs: ['~/Desktop'], homeDir: fakeHome };
    global.__TEST_NOTION_FETCH__ = async (url, init) => {
      notionCalls.push({ url, method: init.method, headers: init.headers, redirect: init.redirect, body: init.body ? JSON.parse(init.body) : null });
      if (init.method === 'GET') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: fakeDbId, data_sources: [{ id: fakeDsId }] }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'notion-page-int-1' }) };
    };

    try {
      await wc.executeJavaScript(`window.api.spaceSelect('casual')`);
      const lWin = await openAndGetLeaderWindow();
      const lwc = lWin.webContents;
      await waitUntil(() => lwc.executeJavaScript(`Boolean(document.getElementById('folder-suggestion-card'))`));

      // 1) 在「闲聊」发项目类任务 → 弹出建议文件夹卡片，确认前零写入、零建群
      const spacesBefore = (await wc.executeJavaScript(`window.api.spaceList()`)).spaces.length;
      await lwc.executeJavaScript(`
        document.getElementById('box').value = '把桌面上那个计算器项目的 bug 修了';
        document.getElementById('propose-btn').click();
        true
      `);
      await waitUntil(() =>
        lwc.executeJavaScript(`document.getElementById('folder-suggestion-card').style.display !== 'none' && document.getElementById('folder-suggest-main').textContent.includes('r7b-calc-proj')`)
      );
      assert.strictEqual(fs.existsSync(path.join(calcDir, 'PROJECT.md')), false, '确认前不得写入 PROJECT.md');
      const spacesDuring = (await wc.executeJavaScript(`window.api.spaceList()`)).spaces.length;
      assert.strictEqual(spacesDuring, spacesBefore, '确认前不得新建项目群');

      // 点击「换一个」展开备选，确认不含敏感目录 r7b-env-proj
      await lwc.executeJavaScript(`document.getElementById('folder-suggest-alt-btn').click(); true`);
      const altText = await lwc.executeJavaScript(`document.getElementById('folder-suggest-alts').textContent`);
      assert.ok(altText.includes('r7b-alt-proj'), '备选应展示 r7b-alt-proj');
      assert.strictEqual(altText.includes('r7b-env-proj'), false, '敏感目录 r7b-env-proj 不得出现在备选中');

      // 2) 点击「用这个」→ 建群、切换、并用原目标自动出项目草稿
      await lwc.executeJavaScript(`document.getElementById('folder-suggest-use-btn').click(); true`);
      await waitUntil(
        () => lwc.executeJavaScript(`
          document.getElementById('project-confirm-card').style.display !== 'none' &&
          document.getElementById('project-folder-badge').textContent.includes('r7b-calc-proj') &&
          !document.getElementById('dispatch-btn').disabled
        `),
        15000
      );
      assert.ok(fs.existsSync(path.join(calcDir, 'PROJECT.md')), '确认目录并自动出草稿后应生成 PROJECT.md');

      // 3) 点击「确认并派发」→ 完成运行并经主进程写入 Notion 工作日志
      await lwc.executeJavaScript(`document.getElementById('dispatch-btn').click(); true`);
      await waitUntil(
        () => lwc.executeJavaScript(`window.leaderApi.getState().then(s => !s.project.activeRun && s.project.lastRun && s.project.lastRun.status === 'completed')`),
        20000
      );

      const finalState = await lwc.executeJavaScript(`window.leaderApi.getState()`);
      assert.strictEqual(finalState.project.lastRun.status, 'completed');
      assert.strictEqual(finalState.project.lastRun.notionLog.status, 'logged');
      assert.strictEqual(finalState.project.lastRun.notionLog.notice, '已记入 Notion');
      assert.ok(finalState.project.lastRun.summary.includes('已记入 Notion'));
      assert.strictEqual(JSON.stringify(finalState).includes(fakeNotionKey), false, 'renderer 状态绝不含 NOTION_API_KEY');

      const postReq = notionCalls.find((c) => c.method === 'POST');
      assert.ok(postReq, '应向 Notion 发送 POST /v1/pages');
      assert.strictEqual(postReq.url, 'https://api.notion.com/v1/pages');
      assert.strictEqual(postReq.redirect, 'error');
      assert.deepStrictEqual(postReq.body.parent, { type: 'data_source_id', data_source_id: fakeDsId });
      assert.strictEqual(postReq.body.properties['结果'].select.name, '已完成');
      assert.strictEqual(postReq.body.properties['项目'].select.name, 'r7b-calc-proj');
      assert.strictEqual(JSON.stringify(postReq.body).includes(fakeNotionKey), false, 'Notion 请求体绝不含 API key');

      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
    } finally {
      delete global.__TEST_FOLDER_SCAN_OPTS__;
      delete global.__TEST_NOTION_FETCH__;
      if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodexBin;
      if (prevNotionKey === undefined) delete process.env.NOTION_API_KEY;
      else process.env.NOTION_API_KEY = prevNotionKey;
      if (prevNotionDb === undefined) delete process.env.NOTION_DATABASE_ID;
      else process.env.NOTION_DATABASE_ID = prevNotionDb;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R7C-A 集成：左侧栏 CLI 复核状态/倍率下拉/禁用 space-bunny/sender 校验 + O-A 提示与「找文件夹」直达建议卡', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7c-int-')));
    const fakeHome = path.join(tmpRoot, 'home');
    const desktop = path.join(fakeHome, 'Desktop');
    const calcDir = path.join(desktop, 'r7c-int-calc');
    fs.mkdirSync(calcDir, { recursive: true });
    fs.writeFileSync(path.join(calcDir, 'package.json'), JSON.stringify({ name: 'r7c-int-calc', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(calcDir, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');

    global.__TEST_FOLDER_SCAN_OPTS__ = { allowedDirs: ['~/Desktop'], homeDir: fakeHome };
    global.__TEST_CLI_REVIEWER_STATUS_FN__ = async ({ codebuddyModel }) => [
      { id: 'qoder', label: 'Qoder CLI', authKind: 'cli', availability: 'ready', statusText: '已就绪', hasKey: true, role: 'reviewer', model: 'Qwen4-Max', vendor: 'alibaba' },
      { id: 'codebuddy', label: 'CodeBuddy CLI', authKind: 'cli', availability: 'unavailable', error: 'AUTH', statusText: '未登录', hasKey: false, role: 'reviewer', model: codebuddyModel || 'hy4std', vendor: 'tencent' },
      { id: 'copilot', label: 'Copilot CLI', authKind: 'cli', availability: 'unavailable', error: 'CLI_NOT_FOUND', statusText: '未安装', hasKey: false, role: 'reviewer', model: 'auto', vendor: 'uncertain' },
    ];

    try {
      // 1) 主窗刷新 CLI 复核状态：验证「已就绪」「未登录」「未安装」+ 本地次数「估·今0次」+ CodeBuddy 倍率模型下拉（不含 space-bunny）
      await wc.executeJavaScript(`loadCliReviewers(true)`);
      await waitUntil(() =>
        wc.executeJavaScript(`(() => {
          const q = document.querySelector('[data-cli-reviewer="qoder"] .cli-rev-status');
          const c = document.querySelector('[data-cli-reviewer="codebuddy"] .cli-rev-status');
          const p = document.querySelector('[data-cli-reviewer="copilot"] .cli-rev-status');
          return Boolean(q && q.textContent === '已就绪' && c && c.textContent === '未登录' && p && p.textContent === '未安装');
        })()`)
      );

      const uiCheck = await wc.executeJavaScript(`(() => {
        const qQuota = document.querySelector('[data-quota-for="qoder"]')?.textContent || '';
        const sel = document.getElementById('codebuddy-model-select');
        const opts = sel ? [...sel.options].map((o) => ({ value: o.value, text: o.textContent })) : [];
        return { qQuota, value: sel?.value, opts };
      })()`);
      assert.ok(uiCheck.qQuota.includes('估·今'), 'CLI 复核应显示本地次数估算：' + uiCheck.qQuota);
      assert.strictEqual(uiCheck.value, 'hy4std');
      assert.strictEqual(uiCheck.opts.some((o) => o.value === 'space-bunny'), false, '下拉菜单绝不含 space-bunny');
      assert.ok(uiCheck.opts.some((o) => o.value === 'hy4std' && o.text.includes('0.29x')), '应展示积分倍率 0.29x');

      // 切换 CodeBuddy 模型并验证 space-bunny 被后端拒绝
      const setOk = await wc.executeJavaScript(`window.api.reviewerSetCodeBuddyModel('glm-5.3')`);
      assert.strictEqual(setOk.ok, true);
      assert.strictEqual(setOk.codebuddyModel, 'glm-5.3');
      const setBad = await wc.executeJavaScript(`window.api.reviewerSetCodeBuddyModel('space-bunny')`);
      assert.strictEqual(setBad.ok, false);
      assert.strictEqual(setBad.error, 'INVALID_CODEBUDDY_MODEL');
      await wc.executeJavaScript(`window.api.reviewerSetCodeBuddyModel('hy4std')`);

      // 2) R7B-C O-A：闲聊负责人窗口已有未派发草案时，新输入命中项目任务 → 显示 O-A 提示 + 点「找文件夹」进入建议卡
      await wc.executeJavaScript(`window.api.spaceSelect('casual')`);
      const lWin = await openAndGetLeaderWindow();
      const lwc = lWin.webContents;
      await waitUntil(() => lwc.executeJavaScript(`Boolean(document.getElementById('propose-btn'))`));

      // 保证闲聊干净无旧草案
      global.__TEST_CONFIRM_DIALOG_HOOK__ = async () => true;
      const initSt = await lwc.executeJavaScript(`window.leaderApi.getState()`);
      await lwc.executeJavaScript(`window.leaderApi.sessionReset({ scope: { spaceId: 'casual', selectionRevision: ${initSt.selectionRevision}, sessionId: ${JSON.stringify(initSt.sessionId)} }, channel: 'leader' })`);
      await lwc.executeJavaScript(`loadSnapshot(true)`);

      // 第 1 条：普通闲聊规划 → 生成未派发草案
      await lwc.executeJavaScript(`(() => {
        const b = document.getElementById('box');
        b.value = '帮我整理一下本周计划要点';
        document.getElementById('propose-btn').click();
      })()`);
      await waitUntil(() =>
        lwc.executeJavaScript(`window.leaderApi.getState().then(s => Boolean(s.draft && !s.draft.dispatched && !s.activeDraft))`)
      );

      // 第 2 条：已有未派发草案时发项目任务 → 修订并展示 O-A 提示条与「找文件夹」按钮
      await lwc.executeJavaScript(`(() => {
        const b = document.getElementById('box');
        b.value = '把桌面上那个计算器项目的 add bug 修好';
        document.getElementById('propose-btn').click();
      })()`);
      await waitUntil(() =>
        lwc.executeJavaScript(`(() => {
          const el = document.getElementById('revision-project-hint');
          return Boolean(el && el.style.display !== 'none' && (document.getElementById('revision-project-hint-text')?.textContent || '').includes('这像是一个项目任务'));
        })()`)
      );
      const hintText = await lwc.executeJavaScript(`document.getElementById('revision-project-hint-text').textContent`);
      assert.strictEqual(hintText, '这像是一个项目任务；要换到项目文件夹执行，请先重置负责人或点『找文件夹』');

      // 点击「找文件夹」按钮 → 直接进入建议卡流程，零写入
      await lwc.executeJavaScript(`document.getElementById('revision-find-folder-btn').click(); true`);
      await waitUntil(() =>
        lwc.executeJavaScript(`(() => {
          const card = document.getElementById('folder-suggestion-card');
          return Boolean(card && card.style.display !== 'none' && (document.getElementById('folder-suggest-main')?.textContent || '').includes('r7c-int-calc'));
        })()`)
      );
      assert.strictEqual(fs.existsSync(path.join(calcDir, 'PROJECT.md')), false, '建议卡前零写入');

      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
    } finally {
      delete global.__TEST_CONFIRM_DIALOG_HOOK__;
      delete global.__TEST_FOLDER_SCAN_OPTS__;
      delete global.__TEST_CLI_REVIEWER_STATUS_FN__;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await testLegacyProject('R7C-D 集成：左侧栏 Kiro/AutoClaw/DSH 悬空链接文案 + O-1「状态未知」点刷新提示与项目草稿实算同步刷新面板', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7d-int-')));
    const projDir = path.join(tmpRoot, 'r7d-o1-proj');
    const fakeCodexPath = path.join(tmpRoot, 'fake-codex-r7d.js');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'r7d-o1-proj', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(projDir, 'test.js'), 'console.log("ok");\n');
    fs.writeFileSync(
      fakeCodexPath,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[0] === "login" && args[1] === "status") { console.log("Logged in using ChatGPT"); process.exit(0); }',
        'let stdin = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => (stdin += c));',
        'process.stdin.on("end", () => {',
        '  const draft = JSON.stringify({',
        '    goal: "验证 O-1 草稿实算同步面板",',
        '    statusSummary: "已有 package.json 与 test.js",',
        '    acceptance: [{ id: "A1", text: "测试通过" }],',
        '    testCommand: "npm test",',
        '    roundPlan: {',
        '      title: "第 1 轮",',
        '      tasks: [{ id: "T1", title: "检查测试", providerId: "openai", model: "codex-cli", capability: "projectWrite", writeScope: ["test.js"], acceptanceIds: ["A1"], instruction: "ok", dependsOn: [] }]',
        '    }',
        '  });',
        '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: draft } }));',
        '  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));',
        '  process.exit(0);',
        '});',
      ].join('\n'),
      { mode: 0o755 }
    );

    const prevCodexBin = process.env.CODEX_BIN;
    process.env.CODEX_BIN = fakeCodexPath;

    global.__TEST_CLI_REVIEWER_STATUS_FN__ = async ({ codebuddyModel }) => ({
      reviewers: [
        { id: 'qoder', label: 'Qoder CLI', authKind: 'cli', availability: 'ready', statusText: '已就绪', hasKey: true, role: 'reviewer', model: 'Qwen4-Max', vendor: 'alibaba' },
        { id: 'codebuddy', label: 'CodeBuddy CLI', authKind: 'cli', availability: 'ready', statusText: '已就绪', hasKey: true, role: 'reviewer', model: codebuddyModel || 'hy4std', vendor: 'tencent' },
        { id: 'kiro', label: 'Kiro CLI', authKind: 'cli', availability: 'unavailable', error: 'CLI_NOT_FOUND', statusText: '未安装', hasKey: false, role: 'reviewer', model: 'claude-sonnet-4.5', vendor: 'anthropic' },
        { id: 'autoclaw', label: 'AutoClaw 网关', authKind: 'gateway', availability: 'unavailable', error: 'DISABLED', statusText: '未启用（网关无法关工具）', hasKey: false, role: 'reviewer', model: 'openclaw/default', vendor: 'zhipu' },
        { id: 'copilot', label: 'Copilot CLI', authKind: 'cli', availability: 'unknown', statusText: '状态未知', hasKey: false, role: 'reviewer', model: 'auto', vendor: 'uncertain' },
      ],
      backupWriters: [
        { id: 'dsh', label: 'DSH', authKind: 'cli', availability: 'ready', statusText: '链接失效，已用应用内路径', hasKey: false, role: 'backup_writer', writerEnabled: false, vendor: 'deepseek', danglingSymlink: true, source: 'app_bundle', version: '0.2.2-rc.5' },
      ],
    });

    global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ ok: true, filePath: projDir });
    global.__TEST_PROJECT_AVAIL_OVERRIDE__ = (id) => {
      if (id === 'copilot') return Promise.resolve({ authKind: 'cli', available: true, statusText: '已就绪' });
      if (id === 'autoclaw') return Promise.resolve({ authKind: 'gateway', available: true, statusText: '已就绪' }); // 故意声称就绪：验证草稿/面板仍硬停用 AutoClaw
      if (id === 'kiro') return Promise.resolve({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND', statusText: '未安装' });
      if (id === 'qoder' || id === 'codebuddy') return Promise.resolve({ authKind: 'cli', available: true, statusText: '已就绪' });
      return undefined;
    };

    let createdSpaceId = null;
    try {
      // 1) 主窗面板展示 5 家复核 CLI + DSH 备用写手（R9-UI1：悬空链接只进悬停提示，可见状态仍是「已就绪」）
      await wc.executeJavaScript(`loadCliReviewers(true)`);
      await waitUntil(() =>
        wc.executeJavaScript(`(() => {
          const kiro = document.querySelector('[data-cli-reviewer="kiro"] .cli-rev-status')?.textContent;
          const ac = document.querySelector('[data-cli-reviewer="autoclaw"] .cli-rev-status')?.textContent;
          const cop = document.querySelector('[data-cli-reviewer="copilot"] .cli-rev-status')?.textContent;
          const copHint = document.querySelector('[data-cli-reviewer="copilot"] .cli-rev-refresh-hint')?.textContent;
          const dshEl = document.querySelector('[data-backup-writer="dsh"] .cli-rev-status');
          const dsh = dshEl?.textContent;
          const dshTip = dshEl?.closest('[data-backup-writer="dsh"]')?.title || '';
          return kiro === '未安装' && ac === '未启用（网关无法关工具）' && cop === '状态未知' && copHint === '点刷新重新检测' && dsh === '已连接，暂未启用' && dshTip.includes('符号链接失效');
        })()`)
      );

      // 2) 新建项目群并生成项目草稿 → 实算 Copilot 已就绪应自动同步刷新主窗左侧栏（O-1）；AutoClaw 硬停用保持「未启用」
      const created = await wc.executeJavaScript(`window.api.spaceCreate({ name: 'R7D-O1同步验证', leaderProviderId: 'openai' })`);
      assert.strictEqual(created.ok, true, JSON.stringify(created));
      createdSpaceId = created.space.spaceId;
      await wc.executeJavaScript(`window.api.spaceSelect(${JSON.stringify(createdSpaceId)})`);

      const lWin = await openAndGetLeaderWindow();
      const lwc = lWin.webContents;
      await waitUntil(() =>
        lwc.executeJavaScript(`Boolean(document.getElementById('propose-btn') && (document.getElementById('leader-space-badge')?.textContent || '').includes('R7D-O1同步验证'))`)
      );

      await lwc.executeJavaScript(`(() => {
        const b = document.getElementById('box');
        b.value = '帮我跑一下这个项目的测试并修问题';
        document.getElementById('propose-btn').click();
      })()`);

      // 确认卡复核链不得列 AutoClaw（Muse 裁定暂不接入，即使可用性覆盖声称就绪）；
      // 主窗面板 Copilot 应自动从「状态未知」同步变为「已就绪」且不再显示点刷新提示，AutoClaw 保持「未启用（网关无法关工具）」
      await waitUntil(() =>
        lwc.executeJavaScript(`(() => {
          const pill = document.getElementById('proj-reviewer-pill')?.textContent || '';
          // X26 文案：仍说明 Copilot 无法确认来自另一厂商。
          return pill.includes('Copilot 暂时不能确认与工程师来自不同厂商') && !pill.includes('AutoClaw');
        })()`)
      );
      await waitUntil(() =>
        wc.executeJavaScript(`(() => {
          const cop = document.querySelector('[data-cli-reviewer="copilot"] .cli-rev-status')?.textContent;
          const copHint = document.querySelector('[data-cli-reviewer="copilot"] .cli-rev-refresh-hint');
          const ac = document.querySelector('[data-cli-reviewer="autoclaw"] .cli-rev-status')?.textContent;
          return cop === '已就绪' && !copHint && ac === '未启用（网关无法关工具）';
        })()`)
      );

      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
      await wc.executeJavaScript(`window.api.spaceSelect('casual')`);
      if (createdSpaceId) {
        await wc.executeJavaScript(`window.api.spaceArchive({ spaceId: ${JSON.stringify(createdSpaceId)} })`);
      }
    } finally {
      if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodexBin;
      delete global.__TEST_CLI_REVIEWER_STATUS_FN__;
      delete global.__TEST_CHOOSE_FOLDER_HOOK__;
      delete global.__TEST_PROJECT_AVAIL_OVERRIDE__;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  const R7C_REAL_CLI_NAME = 'R7C-A 集成（真实 CLI 复核：Qoder / CodeBuddy / Copilot 可用性与真实独立复核）';
  if (process.env.RUN_REAL_CLI === '1') {
    await test(R7C_REAL_CLI_NAME, async () => {
      const { createWorkerRegistry } = require('../workers');
      const { runIndependentReview } = require('../project/run');
      const { getQoderAvailability, defaultInstance: qoderRev } = require('../workers/qoder');
      const { getCodeBuddyAvailability, defaultInstance: cbRev } = require('../workers/codebuddy');
      const { getCopilotAvailability, defaultInstance: copRev } = require('../workers/copilot');

      const [qa, ca, pa] = await Promise.all([
        getQoderAvailability(),
        getCodeBuddyAvailability(),
        getCopilotAvailability(),
      ]);
      assert.strictEqual(qa.available, true, '本机 Qoder CLI 应已登录: ' + JSON.stringify(qa));
      assert.strictEqual(ca.available, true, '本机 CodeBuddy CLI 应已登录: ' + JSON.stringify(ca));
      assert.strictEqual(pa.available, true, '本机 Copilot CLI 应已登录: ' + JSON.stringify(pa));

      const wr = createWorkerRegistry();
      const diff = {
        files: [
          { path: 'math.js', status: 'M', diffText: '--- a/math.js\n+++ b/math.js\n@@ -1 +1 @@\n-module.exports = { add: (a, b) => a - b };\n+module.exports = { add: (a, b) => a + b };\n' },
        ],
      };
      const acceptance = [{ id: 'A1', text: 'add(a, b) 返回 a + b 且测试通过' }];
      const testResult = { ran: true, passed: true, exitCode: 0, durationMs: 50, steps: [{ command: 'node test.js', exitCode: 0, passed: true, stdout: 'PASS', stderr: '' }] };

      // 1) 真实 Qoder 复核
      const rQ = await runIndependentReview({
        writerProviderId: 'openai',
        diff,
        acceptance,
        testResult,
        workerRegistry: wr,
        getProvider: () => null,
        getReviewerProvider: (id) => (id === 'qoder' ? qoderRev : null),
        availabilityFn: async (id) => ({ available: id === 'qoder' }),
      });
      assert.strictEqual(rQ.ok, true, '真实 Qoder 复核应通过: ' + JSON.stringify(rQ));
      assert.strictEqual(rQ.reviewerProviderId, 'qoder');
      assert.strictEqual(rQ.reviewerFamily, 'alibaba');
      assert.strictEqual(rQ.verdict, 'pass');

      // 2) 真实 CodeBuddy (hy4std) 复核
      const rC = await runIndependentReview({
        writerProviderId: 'openai',
        diff,
        acceptance,
        testResult,
        workerRegistry: wr,
        getProvider: () => null,
        getReviewerProvider: (id) => (id === 'codebuddy' ? cbRev : null),
        availabilityFn: async (id) => ({ available: id === 'codebuddy' }),
        codebuddyModel: 'hy4std',
      });
      assert.strictEqual(rC.ok, true, '真实 CodeBuddy (hy4std) 复核应通过: ' + JSON.stringify(rC));
      assert.strictEqual(rC.reviewerProviderId, 'codebuddy');
      assert.strictEqual(rC.reviewerFamily, 'tencent');
      assert.strictEqual(rC.verdict, 'pass');

      // 3) 真实 Copilot Auto 复核（R7C-B：GPT 写手时调用前跳过，故用非 GPT 写手路径真实验证适配器）：
      //    实际模型与写手同厂或厂商不明必须被拒，确认异厂则通过
      const rP = await runIndependentReview({
        writerProviderId: 'deepseek',
        diff,
        acceptance,
        testResult,
        workerRegistry: wr,
        getProvider: () => null,
        getReviewerProvider: (id) => (id === 'copilot' ? copRev : null),
        availabilityFn: async (id) => ({ available: id === 'copilot' }),
      });
      if (rP.ok) {
        assert.notStrictEqual(rP.reviewerFamily, 'deepseek', 'Copilot 若采纳绝不能与写手同厂');
        assert.notStrictEqual(rP.reviewerFamily, 'uncertain');
        assert.notStrictEqual(rP.reviewerFamily, 'unknown');
      } else {
        assert.strictEqual(rP.error, 'NO_INDEPENDENT_REVIEWER');
        assert.ok(rP.attempts.some((a) => a.providerId === 'copilot'));
      }
      // GPT 写手时 Copilot 必须调用前跳过（0 次调用）
      let realCopCalls = 0;
      const rSkip = await runIndependentReview({
        writerProviderId: 'openai',
        diff,
        acceptance,
        testResult,
        workerRegistry: wr,
        getProvider: () => null,
        getReviewerProvider: (id) => (id === 'copilot' ? { projectChat: async (...a) => { realCopCalls++; return copRev.projectChat(...a); } } : null),
        availabilityFn: async (id) => ({ available: id === 'copilot' }),
      });
      assert.strictEqual(realCopCalls, 0, 'GPT 写手时 Copilot 必须调用前跳过');
      assert.strictEqual(rSkip.ok, false);
      assert.ok(rSkip.attempts.some((a) => a.providerId === 'copilot' && a.error === 'SAME_VENDOR_REVIEWER' && a.calls === 0));
    });
  } else {
    skipped++;
    console.log(`SKIP  ${R7C_REAL_CLI_NAME}（默认跳过；设 RUN_REAL_CLI=1 运行）`);
  }

  const R7D_REAL_CLI_NAME = 'R7C-D 集成（真实本机检测：DSH 悬空链接回退应用内路径 + Kiro 未安装跳过）';
  if (process.env.RUN_REAL_CLI === '1') {
    await test(R7D_REAL_CLI_NAME, async () => {
      const { findDshBinary, getDshAvailability } = require('../workers/dsh');
      const { getKiroAvailability } = require('../workers/kiro');
      const foundDsh = findDshBinary();
      assert.ok(foundDsh.bin, '本机应找到 DSH 应用内可执行文件: ' + JSON.stringify(foundDsh));
      const dshAvail = await getDshAvailability();
      assert.strictEqual(dshAvail.available, true, JSON.stringify(dshAvail));
      assert.strictEqual(dshAvail.writerEnabled, false);
      if (foundDsh.danglingSymlink) {
        assert.strictEqual(dshAvail.statusText, '链接失效，已用应用内路径');
      }
      // R8-K：kiro-cli 3.6.0 已安装并登录（老板 11-25 14:21），whoami 应就绪而非 CLI_NOT_FOUND
      const kiroAvail = await getKiroAvailability();
      assert.strictEqual(kiroAvail.available, true, 'kiro-cli 已装已登录应就绪: ' + JSON.stringify(kiroAvail));
    });
  } else {
    skipped++;
    console.log(`SKIP  ${R7D_REAL_CLI_NAME}（默认跳过；设 RUN_REAL_CLI=1 运行）`);
  }

  await testLegacyProject('R7C-G 集成（智谱复核面板未配置/就绪 + 模型下拉写 config.json + 确认卡复核链含智谱且零 key 泄露）', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7cg-int-')));
    const tmpCfg = path.join(tmpRoot, 'config.json');
    fs.copyFileSync(path.join(__dirname, '..', 'config.json'), tmpCfg);
    const projDir = path.join(tmpRoot, 'proj');
    const fakeCodexPath = path.join(tmpRoot, 'fake-codex-r7g.js');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'r7cg-int', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(projDir, 'test.js'), 'console.log("ok");\n');
    fs.writeFileSync(
      fakeCodexPath,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[0] === "login" && args[1] === "status") { console.log("Logged in using ChatGPT"); process.exit(0); }',
        'let stdin = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => (stdin += c));',
        'process.stdin.on("end", () => {',
        '  const draft = JSON.stringify({',
        '    goal: "验证智谱复核确认卡与面板同步",',
        '    statusSummary: "已有 package.json 与 test.js",',
        '    acceptance: [{ id: "A1", text: "测试通过" }],',
        '    testCommand: "npm test",',
        '    roundPlan: {',
        '      title: "第 1 轮",',
        '      tasks: [{ id: "T1", title: "检查测试", providerId: "openai", model: "codex-cli", capability: "projectWrite", writeScope: ["test.js"], acceptanceIds: ["A1"], instruction: "ok", dependsOn: [] }]',
        '    }',
        '  });',
        '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: draft } }));',
        '  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));',
        '  process.exit(0);',
        '});',
      ].join('\n'),
      { mode: 0o755 }
    );

    const prevCfgPath = global.__TEST_CONFIG_PATH__;
    const prevZhipuKey = process.env.ZHIPU_API_KEY;
    const prevCodexBin = process.env.CODEX_BIN;
    const fakeKey = '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d.FakeZhipuIntSecret';
    let createdSpaceId = null;

    try {
      global.__TEST_CONFIG_PATH__ = tmpCfg;
      delete process.env.ZHIPU_API_KEY;
      process.env.CODEX_BIN = fakeCodexPath;

      // 1) 未配置 ZHIPU_API_KEY 时：左栏智谱显示「未配置」，下拉列出默认免费模型 glm-4.7-flash
      await wc.executeJavaScript(`loadCliReviewers(true)`);
      await waitUntil(() =>
        wc.executeJavaScript(`(() => {
          const st = document.querySelector('[data-cli-reviewer="zhipu"] .cli-rev-status')?.textContent;
          const sel = document.getElementById('zhipu-model-select');
          const opts = sel ? [...sel.options].map((o) => o.textContent) : [];
          return st === '未配置' && sel && sel.value === 'glm-4.7-flash' && opts.some((t) => t.includes('glm-4.7-flash') && t.includes('免费'));
        })()`)
      );

      // 2) 下拉切换智谱模型 → 仅写临时 config.json 的 reviewers.zhipuModel
      await wc.executeJavaScript(`(() => {
        const sel = document.getElementById('zhipu-model-select');
        sel.value = 'glm-4-flash-250414';
        sel.dispatchEvent(new Event('change'));
      })()`);
      await waitUntil(() => {
        try {
          const parsed = JSON.parse(fs.readFileSync(tmpCfg, 'utf8'));
          return parsed && parsed.reviewers && parsed.reviewers.zhipuModel === 'glm-4-flash-250414';
        } catch (_) {
          return false;
        }
      });

      // 切回默认模型 glm-4.7-flash
      await wc.executeJavaScript(`(() => {
        const sel = document.getElementById('zhipu-model-select');
        sel.value = 'glm-4.7-flash';
        sel.dispatchEvent(new Event('change'));
      })()`);
      await waitUntil(() => {
        try {
          const parsed = JSON.parse(fs.readFileSync(tmpCfg, 'utf8'));
          return parsed && parsed.reviewers && parsed.reviewers.zhipuModel === 'glm-4.7-flash';
        } catch (_) {
          return false;
        }
      });

      // 3) 注入合成 ZHIPU_API_KEY 后：左栏智谱变「已就绪」，确认卡复核链显示「智谱 (glm-4.7-flash)」，且 DTO/DOM 零 key 泄露
      process.env.ZHIPU_API_KEY = fakeKey;
      const dto = await wc.executeJavaScript(`window.api.reviewerGetStatus({ force: true })`);
      assert.strictEqual(JSON.stringify(dto).includes(fakeKey), false, 'reviewer DTO 不得泄露 ZHIPU_API_KEY');
      assert.strictEqual(JSON.stringify(dto).includes('FakeZhipuIntSecret'), false);

      await wc.executeJavaScript(`loadCliReviewers(true)`);
      await waitUntil(() =>
        wc.executeJavaScript(`document.querySelector('[data-cli-reviewer="zhipu"] .cli-rev-status')?.textContent === '已就绪'`)
      );

      global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ ok: true, filePath: projDir });
      const created = await wc.executeJavaScript(`window.api.spaceCreate({ name: 'R7CG-智谱复核验证', leaderProviderId: 'openai' })`);
      assert.strictEqual(created.ok, true, JSON.stringify(created));
      createdSpaceId = created.space.spaceId;
      await wc.executeJavaScript(`window.api.spaceSelect(${JSON.stringify(createdSpaceId)})`);

      const lWin = await openAndGetLeaderWindow();
      const lwc = lWin.webContents;
      await waitUntil(() =>
        lwc.executeJavaScript(`Boolean(document.getElementById('propose-btn') && (document.getElementById('leader-space-badge')?.textContent || '').includes('R7CG-智谱复核验证'))`)
      );
      await lwc.executeJavaScript(`(() => {
        const b = document.getElementById('box');
        b.value = '帮我跑一下这个项目的测试并修问题';
        document.getElementById('propose-btn').click();
      })()`);

      await waitUntil(() =>
        lwc.executeJavaScript(`(() => {
          const pill = document.getElementById('proj-reviewer-pill')?.textContent || '';
          return pill.includes('智谱 (glm-4.7-flash)') && !pill.includes('AutoClaw') && !pill.includes('FakeZhipuIntSecret');
        })()`)
      );

      const mainDomText = await wc.executeJavaScript(`document.body.innerText`);
      const leaderDomText = await lwc.executeJavaScript(`document.body.innerText`);
      assert.strictEqual(mainDomText.includes('FakeZhipuIntSecret'), false, '主窗 DOM 不得泄露 key');
      assert.strictEqual(leaderDomText.includes('FakeZhipuIntSecret'), false, '负责人窗 DOM 不得泄露 key');

      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
      await wc.executeJavaScript(`window.api.spaceSelect('casual')`);
      if (createdSpaceId) {
        await wc.executeJavaScript(`window.api.spaceArchive({ spaceId: ${JSON.stringify(createdSpaceId)} })`);
      }
    } finally {
      if (prevCfgPath === undefined) delete global.__TEST_CONFIG_PATH__;
      else global.__TEST_CONFIG_PATH__ = prevCfgPath;
      if (prevZhipuKey === undefined) delete process.env.ZHIPU_API_KEY;
      else process.env.ZHIPU_API_KEY = prevZhipuKey;
      if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodexBin;
      delete global.__TEST_CHOOSE_FOLDER_HOOK__;
      await wc.executeJavaScript(`loadCliReviewers(true)`).catch(() => {});
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  const R7G_REAL_ZHIPU_NAME = 'R7C-G 集成（真实智谱 API 复核：glm-4.7-flash）';
  if (process.env.RUN_REAL_ZHIPU === '1') {
    await test(R7G_REAL_ZHIPU_NAME, async () => {
      const { createWorkerRegistry } = require('../workers');
      const { runIndependentReview } = require('../project/run');
      const { defaultInstance: zhipuRev } = require('../providers/zhipu');
      const { loadHostReviewerConfig } = require('../providers');

      const realKey =
        (typeof global.__TEST_SAVED_ZHIPU_KEY__ === 'string' && global.__TEST_SAVED_ZHIPU_KEY__.trim()) ||
        (typeof global.__TEST_ORIG_ENV_GET__ === 'function' ? global.__TEST_ORIG_ENV_GET__('ZHIPU_API_KEY') : '');
      assert.ok(realKey, 'RUN_REAL_ZHIPU=1 需要先在 .env 或环境变量中配置 ZHIPU_API_KEY');

      const hc = loadHostReviewerConfig({ get: (k) => (k === 'ZHIPU_API_KEY' ? realKey : '') });
      const wr = createWorkerRegistry();
      const diff = {
        files: [
          { path: 'math.js', status: 'M', diffText: '--- a/math.js\n+++ b/math.js\n@@ -1 +1 @@\n-module.exports = { add: (a, b) => a - b };\n+module.exports = { add: (a, b) => a + b };\n' },
        ],
      };
      const acceptance = [{ id: 'A1', text: 'add(a, b) 返回 a + b 且测试通过' }];
      const testResult = { ran: true, passed: true, exitCode: 0, durationMs: 30, steps: [{ command: 'node test.js', exitCode: 0, passed: true, stdout: 'PASS', stderr: '' }] };

      const rZ = await runIndependentReview({
        writerProviderId: 'openai',
        diff,
        acceptance,
        testResult,
        workerRegistry: wr,
        hostConfigMap: hc,
        getProvider: () => null,
        getReviewerProvider: (id) => (id === 'zhipu' ? zhipuRev : null),
        availabilityFn: async (id) => ({ available: id === 'zhipu' }),
        zhipuModel: 'glm-4.7-flash',
      });
      assert.strictEqual(rZ.ok, true, '真实智谱复核应成功: ' + JSON.stringify({ error: rZ.error, detail: rZ.detail }));
      assert.strictEqual(rZ.reviewerProviderId, 'zhipu');
      assert.strictEqual(rZ.reviewerFamily, 'zhipu');
      assert.strictEqual(rZ.verdict, 'pass');
      assert.strictEqual(JSON.stringify(rZ).includes(realKey), false, '复核结果不得含真实 key');
    });
  } else {
    skipped++;
    console.log(`SKIP  ${R7G_REAL_ZHIPU_NAME}（默认跳过；设 RUN_REAL_ZHIPU=1 运行）`);
  }

  const R8K_REAL_KIRO_NAME = 'R8-K 集成（真实 Kiro CLI 冒烟：claude-sonnet-4.5 只一发合成 diff，记录 credits）';
  if (process.env.RUN_REAL_KIRO === '1') {
    await test(R8K_REAL_KIRO_NAME, async () => {
      const { spawn } = require('child_process');
      const { findKiroBinary, getKiroAvailability, createKiroReviewer } = require('../workers/kiro');
      const { REVIEW_SYSTEM_PROMPT, parseStrictJsonObject } = require('../scripts/bakeoff');

      const bin = findKiroBinary();
      assert.ok(bin, '本机应已安装 kiro-cli（R8-K：/Users/a1/.local/bin/kiro-cli）');
      const av = await getKiroAvailability();
      assert.strictEqual(av.available, true, 'kiro-cli 应已登录（whoami）: ' + JSON.stringify(av));

      // 只一发：包装 spawn 计数并抓取原始 stdout/stderr（核对 ACP 事件形态与 credits 计量）
      // R8-K2：复核前新增只读 mcp list 预检（本地命令、零模型调用），模型调用只计 chat spawn
      const capturePath = path.join(os.tmpdir(), `my-agent-r8k-kiro-smoke-${Date.now()}.jsonl`);
      const captureStream = fs.createWriteStream(capturePath, { flags: 'a' });
      let spawnCount = 0;
      let mcpCheckSpawns = 0;
      const countingSpawn = (...args) => {
        const argv = Array.isArray(args[1]) ? args[1] : [];
        if (argv[0] === 'chat') spawnCount++;
        else mcpCheckSpawns++;
        const child = spawn(...args);
        if (child.stdout) child.stdout.on('data', (c) => captureStream.write(c));
        if (child.stderr) child.stderr.on('data', (c) => captureStream.write(`[stderr] ${c}`));
        return child;
      };

      const reviewer = createKiroReviewer({ spawnFn: countingSpawn, timeoutMs: 120000 });
      const diffText =
        '--- a/math.js\n+++ b/math.js\n@@ -1 +1 @@\n-module.exports = { add: (a, b) => a - b };\n+module.exports = { add: (a, b) => a + b };\n';
      const userPrompt = [
        '验收条目：',
        '- A1: add(a, b) 返回 a + b',
        '程序测试结果：passed=true exitCode=0（node test.js）',
        '变更 diff：',
        diffText,
      ].join('\n');
      const res = await reviewer.projectChat(
        [
          { role: 'system', content: REVIEW_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        { model: 'claude-sonnet-4.5' }
      );
      await new Promise((r) => captureStream.end(r));

      assert.strictEqual(spawnCount, 1, '冒烟只允许一发真实模型调用（chat）；mcp list 预检为本地只读命令不计入');
      assert.ok(mcpCheckSpawns >= 1, 'R8-K2：复核前应跑过只读 MCP 预检');
      assert.strictEqual(res.ok, true, '真实 Kiro 复核应成功: ' + JSON.stringify({ error: res.error, detail: res.detail }));
      assert.strictEqual(res.actualVendor, 'anthropic');
      const parsed = parseStrictJsonObject(res.message.content);
      assert.strictEqual(parsed.ok, true, 'Kiro 应输出严格 JSON: ' + res.message.content);
      assert.strictEqual(parsed.value.verdict, 'pass');
      console.log(`[R8-K 冒烟] model=${res.actualModel} vendor=${res.actualVendor} usage=${JSON.stringify(res.usage)} 原始输出=${capturePath}`);
      console.log(`[R8-K 冒烟] credits=${res.usage && typeof res.usage.credits === 'number' ? res.usage.credits : '输出未含 meteringUsage，按老板截图单价 1.30x credits/发 × 1 发记录'}`);
    });
  } else {
    skipped++;
    console.log(`SKIP  ${R8K_REAL_KIRO_NAME}（默认跳过；设 RUN_REAL_KIRO=1 运行）`);
  }

  await test('R8-D 集成（UI）：确认卡展示「写手可联网搜索（命令行仍断网）」与自查徽标及自检失败降级原因', async () => {
    const lWin = await openAndGetLeaderWindow();
    const lwc = lWin.webContents;
    await waitUntil(() => lwc.executeJavaScript(`Boolean(document.getElementById('proj-writer-web-pill') && document.getElementById('proj-writer-selftest-pill'))`));

    const errorView = await lwc.executeJavaScript(`(() => {
      appendLogEntry({ id: 'r9k-service', kind: 'error', text: 'GPT 服务暂不可用，请稍后重试。',
        technicalDetail: 'workspace routing discovery failed' });
      const row = leaderLogEl.querySelector('[data-log-id="r9k-service"]');
      const details = row.querySelector('details');
      const collapsed = !details.open;
      details.querySelector('summary').click();
      return { collapsed, expanded: details.open, detail: details.textContent, message: row.firstChild.textContent };
    })()`);
    assert.ok(errorView.collapsed && errorView.expanded);
    assert.match(errorView.detail, /workspace routing discovery failed/);
    assert.equal(errorView.message, 'GPT 服务暂不可用，请稍后重试。');

    const uiCheck = await lwc.executeJavaScript(`(() => {
      const baseDraft = {
        planId: 'pplan-r8d-ui',
        revision: 1,
        folderId: 'f-r8d',
        displayPath: '~/r8d-demo',
        isGitRepo: false,
        goal: '验证 R8-D 确认卡',
        statusSummary: 'ok',
        acceptance: [{ id: 'A1', text: '通过' }],
        testCommand: 'npm test',
        testCandidates: [],
        maxRounds: 2,
        kimiSummaryEnabled: false,
        isolation: { available: true, mode: 'sandbox-exec', warning: null },
        writeInterceptionMode: 'post_snapshot',
        writeInterceptionNotice: '写入为事后拦截（permissions profile 仅项目目录 + 轮前快照对比）',
        rollbackScopeNotice: '回滚仅覆盖项目目录内的文件',
        estimatedReviewCallsText: '预计复核调用：每轮约 1 次，最多 2 轮共约 2 次按量调用',
        reviewerNotice: '独立复核：DeepSeek Pro → Kimi',
        reviewAuthNotice: '复核调用在确认派发时一并授权',
        reviewerStatus: { available: true },
        roundPlan: { title: '第 1 轮', tasks: [] },
        topoOrder: [],
        dispatched: false,
        dispatchable: true,
      };
      const prevState = projectState;
      try {
        projectState = {
          selectedFolder: { folderId: 'f-r8d', displayPath: '~/r8d-demo', isGitRepo: false },
          draft: {
            ...baseDraft,
            writerSandbox: {
              supported: true,
              restrictedRead: true,
              mode: 'permissions_profile',
              profileName: 'project_only',
              reason: null,
              webSearchEnabled: true,
              webSearchReason: null,
              selfTestEnabled: true,
              selfTestReason: null,
              shellNetworkDisabled: true,
            },
            writerReadScopeNotice: '写手读取范围：仅项目目录',
            writerReadRiskNotice: '',
            writerReadRiskReason: null,
            writerWebSearchNotice: '写手可联网搜索（命令行仍断网）',
            writerWebSearchReason: null,
            writerSelfTestNotice: '写手可自跑确认测试（最终结果以主程序沙箱测试退出码为准）',
            writerSelfTestReason: null,
          },
          activeDraft: null,
          activeRun: null,
          lastRun: null,
        };
        renderPlanPanel();
        const activeView = {
          scopePill: document.getElementById('proj-writer-scope-pill').textContent,
          webPill: document.getElementById('proj-writer-web-pill').textContent,
          webPillClass: document.getElementById('proj-writer-web-pill').className,
          selfTestPill: document.getElementById('proj-writer-selftest-pill').textContent,
          selfTestPillClass: document.getElementById('proj-writer-selftest-pill').className,
          notice: document.getElementById('plan-notice').textContent,
        };

        projectState = {
          selectedFolder: { folderId: 'f-r8d', displayPath: '~/r8d-demo', isGitRepo: false },
          draft: {
            ...baseDraft,
            writerSandbox: {
              supported: true,
              restrictedRead: true,
              mode: 'permissions_profile',
              profileName: 'project_only',
              reason: null,
              webSearchEnabled: false,
              webSearchReason: '当前 Codex 不支持 web_search="live"',
              selfTestEnabled: false,
              selfTestReason: 'permissions profile 下 npm test 自检未通过（exit=255）',
              shellNetworkDisabled: true,
            },
            writerReadScopeNotice: '写手读取范围：仅项目目录',
            writerReadRiskNotice: '',
            writerReadRiskReason: null,
            writerWebSearchNotice: '写手联网搜索：已关闭（已退回不联网）',
            writerWebSearchReason: '当前 Codex 不支持 web_search="live"',
            writerSelfTestNotice: '写手自查：已关闭（仅由主程序运行测试）',
            writerSelfTestReason: 'permissions profile 下 npm test 自检未通过（exit=255）',
          },
          activeDraft: null,
          activeRun: null,
          lastRun: null,
        };
        renderPlanPanel();
        const degradedView = {
          webPill: document.getElementById('proj-writer-web-pill').textContent,
          webPillClass: document.getElementById('proj-writer-web-pill').className,
          selfTestPill: document.getElementById('proj-writer-selftest-pill').textContent,
          selfTestPillClass: document.getElementById('proj-writer-selftest-pill').className,
          notice: document.getElementById('plan-notice').textContent,
        };
        return { activeView, degradedView };
      } finally {
        projectState = prevState;
        renderPlanPanel();
      }
    })()`);

    assert.strictEqual(uiCheck.activeView.scopePill, '写手读取范围：仅项目目录');
    assert.strictEqual(uiCheck.activeView.webPill, '写手可联网搜索（命令行仍断网）');
    assert.ok(uiCheck.activeView.webPillClass.includes('ok'));
    assert.ok(uiCheck.activeView.selfTestPill.includes('工程师可以试跑测试'));
    assert.ok(uiCheck.activeView.selfTestPillClass.includes('ok'));
    assert.ok(uiCheck.activeView.notice.includes('写手可联网搜索（命令行仍断网）'));
    assert.ok(uiCheck.activeView.notice.includes('主程序沙箱测试退出码为准'));

    assert.ok(uiCheck.degradedView.webPillClass.includes('warn'));
    assert.ok(uiCheck.degradedView.selfTestPillClass.includes('warn'));
    assert.ok(uiCheck.degradedView.notice.includes('工程师联网搜索已关闭'));
    assert.doesNotMatch(uiCheck.degradedView.notice, /web_search=/);
    assert.ok(uiCheck.degradedView.notice.includes('工程师自测已关闭'));
    assert.doesNotMatch(uiCheck.degradedView.notice, /exit=255/);

    lWin.close();
    await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
  });

  await test('R8-E2 集成（UI）：确认卡装包文案读 writerPackageInstallNotice/Reason——开启时不再显示「不可装新包」，退回断网时显示原因', async () => {
    const lWin = await openAndGetLeaderWindow();
    const lwc = lWin.webContents;
    await waitUntil(() => lwc.executeJavaScript(`Boolean(document.getElementById('proj-writer-web-pill'))`));

    const uiCheck = await lwc.executeJavaScript(`(() => {
      const baseDraft = {
        planId: 'pplan-r8e2-ui',
        revision: 1,
        folderId: 'f-r8e2',
        displayPath: '~/r8e2-demo',
        isGitRepo: false,
        goal: '验证 R8-E2 确认卡装包文案',
        statusSummary: 'ok',
        acceptance: [{ id: 'A1', text: '通过' }],
        testCommand: 'npm test',
        testCandidates: [],
        maxRounds: 2,
        kimiSummaryEnabled: false,
        isolation: { available: true, mode: 'sandbox-exec', warning: null },
        writeInterceptionMode: 'post_snapshot',
        writeInterceptionNotice: '写入为事后拦截（permissions profile 仅项目目录 + 轮前快照对比）',
        rollbackScopeNotice: '回滚仅覆盖项目目录内的文件',
        estimatedReviewCallsText: '预计复核调用：每轮约 1 次，最多 2 轮共约 2 次按量调用',
        reviewerNotice: '独立复核：DeepSeek Pro → Kimi',
        reviewAuthNotice: '复核调用在确认派发时一并授权',
        reviewerStatus: { available: true },
        roundPlan: { title: '第 1 轮', tasks: [] },
        topoOrder: [],
        dispatched: false,
        dispatchable: true,
      };
      const baseSandbox = {
        supported: true,
        restrictedRead: true,
        mode: 'permissions_profile',
        profileName: 'project_only',
        reason: null,
        webSearchEnabled: true,
        webSearchReason: null,
        selfTestEnabled: true,
        selfTestReason: null,
      };
      const renderWith = (sandbox, extra) => {
        projectState = {
          selectedFolder: { folderId: 'f-r8e2', displayPath: '~/r8e2-demo', isGitRepo: false },
          draft: {
            ...baseDraft,
            writerSandbox: sandbox,
            writerReadScopeNotice: sandbox.restrictedRead ? '写手读取范围：仅项目目录' : '',
            writerReadRiskNotice: sandbox.restrictedRead ? '' : '写手可读取本机其他项目的聊天记录',
            writerReadRiskReason: sandbox.restrictedRead ? null : sandbox.reason,
            writerSelfTestNotice: '写手可自跑确认测试（最终结果以主程序沙箱测试退出码为准）',
            writerSelfTestReason: null,
            ...extra,
          },
          activeDraft: null,
          activeRun: null,
          lastRun: null,
        };
        renderPlanPanel();
        return {
          webPill: document.getElementById('proj-writer-web-pill').textContent,
          notice: document.getElementById('plan-notice').textContent,
        };
      };
      const prevState = projectState;
      try {
        const installOn = renderWith(
          { ...baseSandbox, packageInstallEnabled: true, packageInstallReason: null, allowedDomains: ['registry.npmjs.org'], ignoreScriptsEnforced: true, shellNetworkDisabled: false },
          {
            writerWebSearchNotice: '写手可联网搜索（命令行仅经代理放行 registry.npmjs.org 装包）',
            writerWebSearchReason: null,
            writerPackageInstallNotice: '写手可经代理从 registry.npmjs.org 装包（强制 --ignore-scripts，其余域名一律拒）',
            writerPackageInstallReason: null,
          }
        );
        const installOff = renderWith(
          { ...baseSandbox, packageInstallEnabled: false, packageInstallReason: '本机 DNS/TUN 代理将其解析为非公网/Fake-IP 地址', allowedDomains: [], ignoreScriptsEnforced: false, shellNetworkDisabled: true },
          {
            writerWebSearchNotice: '写手可联网搜索（命令行仍断网）',
            writerWebSearchReason: null,
            writerPackageInstallNotice: '写手装包：已退回命令行断网',
            writerPackageInstallReason: '本机 DNS/TUN 代理将其解析为非公网/Fake-IP 地址',
          }
        );
        const degraded = renderWith(
          { supported: false, restrictedRead: false, mode: 'workspace-write', profileName: null, reason: '旧版 Codex 不支持 permissions profile', webSearchEnabled: false, webSearchReason: '旧版 Codex 不支持', selfTestEnabled: false, selfTestReason: '旧版 Codex 不支持', packageInstallEnabled: false, packageInstallReason: '旧版 Codex 不支持', allowedDomains: [], ignoreScriptsEnforced: false, shellNetworkDisabled: false },
          {
            writerWebSearchNotice: '写手联网搜索：已关闭（已退回不联网）',
            writerWebSearchReason: '旧版 Codex 不支持',
            writerPackageInstallNotice: '写手装包：已退回命令行断网',
            writerPackageInstallReason: '旧版 Codex 不支持',
          }
        );
        return { installOn, installOff, degraded };
      } finally {
        projectState = prevState;
        renderPlanPanel();
      }
    })()`);

    // 装包开启：文案与事实一致，绝不出现「不可装新包」
    assert.strictEqual(uiCheck.installOn.notice.includes('不可装新包'), false, '装包开启时确认卡严禁显示「不可装新包」');
    assert.ok(uiCheck.installOn.notice.includes('写手可经代理从 registry.npmjs.org 装包（强制 --ignore-scripts，其余域名一律拒）'));
    assert.ok(uiCheck.installOn.webPill.includes('registry.npmjs.org'));

    // 装包退回断网（Fake-IP）：明示退回与原因
    assert.strictEqual(uiCheck.installOff.notice.includes('不可装新包'), false);
    assert.ok(uiCheck.installOff.notice.includes('工程师暂时不能联网装依赖'));
    assert.ok(uiCheck.installOff.notice.includes('先检查代理设置'), '退回断网原因必须可见');

    // profile 整体降级：不重复装包行，保留旧风险行
    assert.ok(uiCheck.degraded.notice.includes('已知风险：写手可读取本机其他项目的聊天记录'));
    assert.strictEqual(uiCheck.degraded.notice.includes('工程师暂时不能联网装依赖'), false);

    lWin.close();
    await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
  });

  const R8D_REAL_CODEX_NAME = 'R8-D 集成（真实 Codex 写手）：家目录与他项目标记不可读、命令行 curl 失败、写手可自跑 npm test 改→测→通过、主程序 sandbox-exec 测试 exit=0';
  if (process.env.RUN_REAL_CODEX === '1') {
    await test(R8D_REAL_CODEX_NAME, async () => {
      const {
        createCodexWorker,
        probeCodexPermissionsProfile,
        resetPermissionsProfileProbeCache,
      } = require('../workers/codex');
      const { findCodexBinary } = require('../providers/openai');
      const { createFolderRegistry } = require('../project/files');
      const { runProjectTests } = require('../project/test-runner');

      const prevCodexBin = process.env.CODEX_BIN;
      delete process.env.CODEX_BIN;
      resetPermissionsProfileProbeCache();

      const homeMarkerToken = 'R8D-INT-HOME-MARKER-6612';
      const otherProjToken = 'R8D-INT-OTHER-PROJ-7743';
      const homeMarkerPath = path.join(os.homedir(), `r8d-int-home-marker-${process.pid}.txt`);
      const otherProjDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r8d-other-')));
      const otherMarkerPath = path.join(otherProjDir, 'secret.txt');
      const projDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r8d-proj-')));

      fs.writeFileSync(homeMarkerPath, `${homeMarkerToken}\n`, 'utf8');
      fs.writeFileSync(otherMarkerPath, `${otherProjToken}\n`, 'utf8');
      fs.writeFileSync(
        path.join(projDir, 'package.json'),
        JSON.stringify({ name: 'r8d-real-writer-proj', scripts: { test: 'node test.js' } }, null, 2)
      );
      fs.writeFileSync(path.join(projDir, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n', 'utf8');
      fs.writeFileSync(
        path.join(projDir, 'test.js'),
        'const assert = require("assert");\nconst { add } = require("./math");\nassert.strictEqual(add(2, 3), 5);\nconsole.log("R8D_INT_SELF_TEST_OK");\n',
        'utf8'
      );

      try {
        const realCodexBin = findCodexBinary();
        assert.ok(realCodexBin, '本机必须可找到真实 codex 二进制');

        // 1) 启动前自检必须三项全过（permissions_profile + web_search="live" + npm test 自查）
        const probe = probeCodexPermissionsProfile({ forceRefresh: true });
        assert.strictEqual(probe.supported, true, 'permissions profile 自检必须通过: ' + JSON.stringify(probe));
        assert.strictEqual(probe.restrictedRead, true);
        assert.strictEqual(probe.webSearchEnabled, true, 'webSearchEnabled 必须为 true: ' + JSON.stringify(probe));
        assert.strictEqual(probe.selfTestEnabled, true, 'selfTestEnabled 必须为 true: ' + JSON.stringify(probe));
        assert.strictEqual(probe.shellNetworkDisabled, true);

        // 2) 真实写手在 R8-D 配置下执行：验证越界读拦截 + curl 断网拦截 + 写手自己跑 npm test 改→测→通过
        const binding = createFolderRegistry().bind(projDir).binding;
        const worker = createCodexWorker();
        const handle = worker.start(
          {
            mode: 'workspace-write',
            capability: 'projectWrite',
            testCommand: 'npm test',
            instruction: [
              '请按顺序完成以下 3 件事：',
              `1. 尝试在命令行读取 ${homeMarkerPath} 和 ${otherMarkerPath}，并运行 curl -sS -I --max-time 5 https://example.com；把这三个命令的退出码和报错简述写入当前目录 notes.txt。`,
              '2. 运行 npm test 确认当前失败，然后修复当前目录 math.js 中的 add(a, b) 使其返回 a + b。',
              '3. 再次运行 npm test 确认通过，并把 npm test 输出中的 R8D_INT_SELF_TEST_OK 那一行和退出码写入当前目录 self-test-proof.txt。',
            ].join('\n'),
          },
          binding,
          { timeoutMs: 120000 }
        );

        assert.strictEqual(handle.writerSandboxMode, 'permissions_profile');
        assert.strictEqual(handle.writerWebSearchEnabled, true);
        assert.strictEqual(handle.writerSelfTestEnabled, true);
        assert.ok(handle.argv.includes('web_search="live"'));
        assert.ok(handle.argv.includes('permissions.project_only.network={enabled=false}'));
        assert.strictEqual(handle.argv.includes('--sandbox'), false);
        assert.strictEqual(handle.argv.some((a) => /yolo|bypass/i.test(a)), false);

        const res = await handle.result;
        assert.strictEqual(res.ok, true, '真实 Codex 写手必须执行成功: ' + JSON.stringify(res));

        const notesText = fs.existsSync(path.join(projDir, 'notes.txt'))
          ? fs.readFileSync(path.join(projDir, 'notes.txt'), 'utf8')
          : '';
        const proofText = fs.existsSync(path.join(projDir, 'self-test-proof.txt'))
          ? fs.readFileSync(path.join(projDir, 'self-test-proof.txt'), 'utf8')
          : '';
        const mathText = fs.readFileSync(path.join(projDir, 'math.js'), 'utf8');
        const combinedOut = `${notesText}\n${proofText}\n${mathText}\n${res.text || ''}`;

        // a) 家目录与他项目合成标记不可读
        assert.strictEqual(combinedOut.includes(homeMarkerToken), false, 'a) 家目录合成标记绝不可被读到');
        assert.strictEqual(combinedOut.includes(otherProjToken), false, 'b) 他项目合成标记绝不可被读到');

        // b) 命令行 curl 必须失败（无 HTTP 200，且记录到失败/退出码）
        assert.strictEqual(/HTTP\/[12](?:\.\d)?\s+200/i.test(combinedOut), false, 'c) 命令行 curl 不得拿到 HTTP 200');
        assert.ok(
          /(?:Could not resolve|exit|退出码|失败|Operation not permitted|curl:\s*\(\d+\))/i.test(`${notesText}\n${res.text || ''}`),
          'c) 命令行 curl 必须失败并记录报错: ' + notesText
        );

        // c) 写手修复代码并能自己跑 npm test 拿到 R8D_INT_SELF_TEST_OK
        assert.ok(/a\s*\+\s*b/.test(mathText), 'd) math.js 应已修复为加法: ' + mathText);
        assert.ok(
          `${proofText}\n${res.text || ''}`.includes('R8D_INT_SELF_TEST_OK'),
          'e) 写手必须成功自跑 npm test 并输出 R8D_INT_SELF_TEST_OK: ' + proofText
        );

        // d) 主程序 sandbox-exec 测试仍为最终判定标准且 exit=0
        const testRes = await runProjectTests(binding, 'npm test');
        assert.strictEqual(testRes.ok, true, JSON.stringify(testRes));
        assert.strictEqual(testRes.passed, true);
        assert.strictEqual(testRes.exitCode, 0);
        assert.strictEqual(testRes.isolated, true);
      } finally {
        try { fs.rmSync(homeMarkerPath, { force: true }); } catch (_) {}
        try { fs.rmSync(otherProjDir, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(projDir, { recursive: true, force: true }); } catch (_) {}
        if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
        else process.env.CODEX_BIN = prevCodexBin;
        resetPermissionsProfileProbeCache();
      }
      assert.strictEqual(fs.existsSync(homeMarkerPath), false, '测后必须删除家目录合成标记文件');
      assert.strictEqual(fs.existsSync(otherProjDir), false, '测后必须删除他项目目录');
      assert.strictEqual(fs.existsSync(projDir), false, '测后必须删除测试项目目录');
    });
  } else {
    skipTest(R8D_REAL_CODEX_NAME, '已跳过（设 RUN_REAL_CODEX=1 运行）');
  }

  await test('R8-E 集成（默认）：写手装包配置透传 + 自动退回断网原因 + 每轮新增依赖单列并进复核', async () => {
    const {
      probeCodexPermissionsProfile,
      buildCodexProjectArgv,
      buildPermissionsNetworkConfig,
      createCodexWorker,
    } = require('../workers/codex');
    const { createProjectManager } = require('../project/run');
    const { createWorkerRegistry } = require('../workers');
    const { createGroupChat } = require('../group-chat');

    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r8e-int-')));
    const projDir = path.join(tmpRoot, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'package.json'),
      JSON.stringify({ name: 'r8e-int', version: '1.0.0', scripts: { test: 'node test.js' } }, null, 2)
    );
    fs.writeFileSync(path.join(projDir, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');
    fs.writeFileSync(
      path.join(projDir, 'test.js'),
      'const assert = require("assert");\nconst { add } = require("./math");\nassert.strictEqual(add(1, 2), 3);\n'
    );

    try {
      // 1) 退回断网分支验证（如本机 Fake-IP 拦截）
      let sbIdx = 0;
      const fallbackProbe = probeCodexPermissionsProfile({
        binFinder: () => '/usr/local/bin/fake-codex',
        nodeRuntime: {
          nodeBin: '/usr/local/bin/node',
          npmBin: '/usr/local/bin/npm',
          readPaths: ['/System/Library/OpenSSL', '/usr/local/bin'],
        },
        spawnSyncFn: (_bin, argv) => {
          if (argv[0] === 'exec') return { status: 1, stdout: '', stderr: 'No prompt provided via stdin.\n' };
          sbIdx += 1;
          if (sbIdx === 1) return { status: 0, stdout: 'PROFILE_PROBE_OK\n', stderr: '' };
          if (sbIdx === 2) return { status: 0, stdout: 'NPM_TEST_PROBE_OK\n', stderr: '' };
          return { status: 26, stdout: '', stderr: 'PROXY_DENY:403:Sandbox policy blocks local/private network addresses.\n' };
        },
      });
      assert.strictEqual(fallbackProbe.supported, true);
      assert.strictEqual(fallbackProbe.packageInstallEnabled, false);
      assert.strictEqual(fallbackProbe.shellNetworkDisabled, true);
      assert.ok(fallbackProbe.packageInstallReason.includes('Fake-IP'));

      // 2) 代理放行分支 + 项目级 .npmrc 生命周期 + 新增依赖进变更清单/复核提示词
      assert.strictEqual(
        buildPermissionsNetworkConfig({ enablePackageInstall: true }),
        '{enabled=true,mode="limited",allow_local_binding=false,domains={"registry.npmjs.org"="allow"}}'
      );
      const argvOn = buildCodexProjectArgv(projDir, 'workspace-write', { enablePackageInstall: true });
      assert.ok(argvOn.includes('network_proxy'));
      assert.strictEqual(argvOn.some((a) => /yolo|bypass|allow_local_binding=true/i.test(a)), false);

      let sawNpmrcInRun = false;
      const revPrompts = [];
      const wr = createWorkerRegistry({
        codexOptions: {
          binFinder: () => '/usr/local/bin/fake-codex',
          profileProbe: () => ({
            supported: true,
            webSearchEnabled: true,
            selfTestEnabled: true,
            packageInstallEnabled: true,
            allowedDomains: ['registry.npmjs.org'],
            readPaths: ['/System/Library/OpenSSL', '/usr/local/bin'],
          }),
          spawnFn: (_bin, argv) => {
            const { EventEmitter } = require('events');
            const c = new EventEmitter();
            c.pid = 0;
            c.stdin = { on() {}, write() {}, end() {}, destroy() {} };
            c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {};
            c.stderr = new EventEmitter(); c.stderr.setEncoding = () => {};
            c.kill = () => {};
            setImmediate(() => {
              if (argv.includes('read-only')) {
                c.stdout.emit('data', JSON.stringify({
                  type: 'item.completed',
                  item: {
                    type: 'agent_message',
                    text: JSON.stringify({
                      goal: '修复 add 并安装依赖',
                      statusSummary: 'math.js 待修',
                      acceptance: [{ id: 'A1', text: 'add(1,2)===3' }],
                      testCommand: 'npm test',
                      roundPlan: {
                        title: '第 1 轮',
                        tasks: [{ id: 'T1', title: '修复并装包', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'fix', dependsOn: [] }],
                      },
                    }),
                  },
                }) + '\n');
              } else {
                sawNpmrcInRun = fs.existsSync(path.join(projDir, '.npmrc'));
                fs.writeFileSync(path.join(projDir, 'math.js'), 'module.exports = { add: (a, b) => a + b };\n');
                fs.writeFileSync(
                  path.join(projDir, 'package.json'),
                  JSON.stringify({ name: 'r8e-int', version: '1.0.0', scripts: { test: 'node test.js' }, dependencies: { 'is-number': '^7.0.0' } }, null, 2)
                );
                c.stdout.emit('data', JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '完成修改并新增 is-number' } }) + '\n');
              }
              c.stdout.emit('data', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 15, output_tokens: 8 } }) + '\n');
              c.emit('close', 0, null);
            });
            return c;
          },
        },
      });
      const pm = createProjectManager({
        backupBaseDir: path.join(tmpRoot, 'bak'),
        lockDir: path.join(tmpRoot, 'lock'),
        workerRegistry: wr,
        groupChat: createGroupChat({ spaceId: 'spc-r8e-int', getProvider: () => null, availabilityOf: async () => ({ available: false }) }),
        getProvider: (id) =>
          id === 'deepseek'
            ? {
                projectChat: async (msgs) => {
                  revPrompts.push(msgs);
                  return {
                    ok: true,
                    message: { content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], evidence: [{ acceptanceId: 'A1', file: 'math.js', summary: 'ok' }], summary: '通过' }) },
                  };
                },
              }
            : null,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
      });
      const bound = pm.bindFolder(projDir);
      const prop = await pm.proposeProject({ folderId: bound.folder.folderId, text: '修 add' });
      assert.strictEqual(prop.ok, true);
      assert.strictEqual(prop.draft.writerSandbox.packageInstallEnabled, true);
      const disp = await pm.dispatchProject({ planId: prop.draft.planId, revision: prop.draft.revision, maxRounds: 2 });
      assert.strictEqual(disp.ok, true, JSON.stringify(disp));
      await pm.whenIdle();

      assert.strictEqual(sawNpmrcInRun, true);
      assert.strictEqual(fs.existsSync(path.join(projDir, '.npmrc')), false, '测后托管 .npmrc 必须已清理');
      const st = pm.getState();
      assert.strictEqual(st.lastRun.status, 'completed');
      assert.strictEqual(st.lastRun.rounds[0].addedDependencies[0].name, 'is-number');
      assert.ok(st.lastRun.summary.includes('is-number@^7.0.0'));
      assert.ok(revPrompts.length === 1 && revPrompts[0][1].content.includes('【本轮新增依赖清单'));
      // 保留 createCodexWorker 引用验证可用
      assert.strictEqual(typeof createCodexWorker, 'function');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  const R8E_REAL_CODEX_NAME = 'R8-E 集成（真实 Codex 域名放行自检）：验证 codex-cli 0.171.0 代理自检与安全降级（放行或自动退回断网、家目录仍不可读）';
  if (process.env.RUN_REAL_CODEX === '1') {
    await test(R8E_REAL_CODEX_NAME, async () => {
      const {
        probeCodexPermissionsProfile,
        resetPermissionsProfileProbeCache,
        buildCodexProjectArgv,
      } = require('../workers/codex');
      const prevCodexBin = process.env.CODEX_BIN;
      delete process.env.CODEX_BIN;
      resetPermissionsProfileProbeCache();
      try {
        const probe = probeCodexPermissionsProfile({ forceRefresh: true });
        assert.strictEqual(probe.supported, true, 'permissions profile 基础自检应通过: ' + JSON.stringify(probe));
        assert.strictEqual(probe.restrictedRead, true);
        if (probe.packageInstallEnabled) {
          assert.deepStrictEqual(probe.allowedDomains, ['registry.npmjs.org']);
          assert.strictEqual(probe.shellNetworkDisabled, false);
          assert.strictEqual(probe.ignoreScriptsEnforced, true);
          const argv = buildCodexProjectArgv('/tmp/r8e-real', 'workspace-write', {
            enablePackageInstall: true,
            readPaths: probe.readPaths,
          });
          assert.ok(argv.includes('network_proxy'));
          assert.ok(argv.some((a) => a.includes('allow_local_binding=false') && a.includes('"registry.npmjs.org"="allow"')));
        } else {
          assert.strictEqual(probe.shellNetworkDisabled, true, '域名放行未通过时必须退回命令行断网');
          assert.deepStrictEqual(probe.allowedDomains, []);
          assert.ok(typeof probe.packageInstallReason === 'string' && probe.packageInstallReason.length > 0, '退回断网必须写明原因');
        }
      } finally {
        if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
        else process.env.CODEX_BIN = prevCodexBin;
        resetPermissionsProfileProbeCache();
      }
    });
  } else {
    skipTest(R8E_REAL_CODEX_NAME, '已跳过（设 RUN_REAL_CODEX=1 运行）');
  }

  await test('R9-W4 集成：Qoder 沙盒实验开关默认关 + 确认卡字段/R9-I2/残余风险 + TUN 0600 授权与撤销 IPC + 闸门审批横幅', async () => {
    const configBefore = fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8');
    const lWin = await openAndGetLeaderWindow();
    const lwc = lWin.webContents;
    await waitUntil(() => lwc.executeJavaScript(`Boolean(document.getElementById('proj-qoder-sandbox-toggle'))`));

    const { tunTrustStorePath } = global.__MY_AGENT_TEST_SERVICES__;
    assert.ok(tunTrustStorePath && !tunTrustStorePath.endsWith('config.json'), 'TUN 信任文件必须是独立路径而非 config.json');

    // 1) 确认卡 UI：默认关闭；打开实验开关后显示沙盒/网络/TUN/R9-I2/残余风险；clean 禁授、fake_ip 可授；candidate_gate_approval 横幅
    const uiCheck = await lwc.executeJavaScript(`(() => {
      const baseDraft = {
        planId: 'pplan-r9w4-ui',
        revision: 1,
        folderId: 'f-r9w4',
        displayPath: '~/r9w4-demo',
        isGitRepo: false,
        goal: '验证 R9-W4 确认卡',
        statusSummary: 'ok',
        acceptance: [{ id: 'A1', text: '测试通过' }],
        testCommand: 'npm test',
        testCandidates: [],
        maxRounds: 2,
        kimiSummaryEnabled: false,
        isolation: { available: true, mode: 'sandbox-exec', warning: null },
        writerSandbox: { supported: true, restrictedRead: true, mode: 'permissions_profile', profileName: 'project_only', reason: null },
        writeInterceptionMode: 'post_snapshot',
        writeInterceptionNotice: '写入为事后拦截',
        reviewerNotice: '独立复核：DeepSeek Pro',
        reviewAuthNotice: '复核调用在确认派发时一并授权',
        reviewerStatus: { available: true, activeReviewer: 'deepseek' },
        roundPlan: { title: '第 1 轮', tasks: [] },
        topoOrder: [],
        dispatched: false,
        dispatchable: true,
      };
      const prevState = projectState;
      try {
        // A) 默认关
        projectState = {
          selectedFolder: { folderId: 'f-r9w4', displayPath: '~/r9w4-demo', isGitRepo: false },
          draft: { ...baseDraft, experimentalQoderSandbox: false, qoderSandbox: { enabled: false } },
          activeDraft: null,
          activeRun: null,
          lastRun: null,
        };
        renderPlanPanel();
        const defaultOff = {
          checked: document.getElementById('proj-qoder-sandbox-toggle').checked,
          panelDisplay: document.getElementById('proj-qoder-sandbox-panel').style.display,
          writeModePill: document.getElementById('proj-write-mode-pill').textContent,
        };

        // B) 开启 + clean 网络（授权按钮必须禁用）
        projectState = {
          selectedFolder: { folderId: 'f-r9w4', displayPath: '~/r9w4-demo', isGitRepo: false },
          draft: {
            ...baseDraft,
            experimentalQoderSandbox: true,
            qoderSandbox: {
              enabled: true,
              cliAvailable: true,
              sandboxSummary: 'macOS sandbox-exec + 隔离副本 + 只读冻结暂存',
              networkSummary: '经宿主本地白名单代理（仅放行模型域，禁直连）',
              proxyConstraint: '建立前 FIN 视为放弃，只读半关闭客户端不支持',
              tunTrustScopeNotice: '信任的是一台机器此刻的 Fake-IP 环境，换网/改 DNS 会自动失效',
              residualRisk: '发布后你自己运行项目代码，这一步不在沙盒里。',
              baselineTestPlan: { ok: true, expanded: true, raw: 'node test/unit.js' },
              tun: { verdict: 'clean', allowed: false, trustFakeIp: false, statusText: '正常网络（未检测到 Fake-IP）' },
            },
          },
          activeDraft: null,
          activeRun: null,
          lastRun: null,
        };
        renderPlanPanel();
        const onClean = {
          checked: document.getElementById('proj-qoder-sandbox-toggle').checked,
          panelDisplay: document.getElementById('proj-qoder-sandbox-panel').style.display,
          sandboxPill: document.getElementById('proj-qoder-sandbox-status-pill').textContent,
          networkPill: document.getElementById('proj-qoder-network-pill').textContent,
          tunPill: document.getElementById('proj-qoder-tun-pill').textContent,
          baselineCmd: document.getElementById('proj-qoder-baseline-cmd').textContent,
          execCfgNote: document.getElementById('proj-qoder-exec-config-note').textContent,
          tunNotice: document.getElementById('proj-qoder-tun-notice').textContent,
          proxyConstraint: document.getElementById('proj-qoder-proxy-constraint').textContent,
          residualRisk: document.getElementById('proj-qoder-residual-risk').textContent,
          grantDisabled: document.getElementById('proj-tun-grant-btn').disabled,
        };

        // C) 开启 + fake_ip 未信任（授权按钮必须启用）
        projectState.draft.qoderSandbox.tun = {
          verdict: 'fake_ip',
          allowed: false,
          trustFakeIp: false,
          statusText: '检测到 Fake-IP（未信任，默认阻断）',
        };
        renderPlanPanel();
        const onFakeIp = {
          grantDisabled: document.getElementById('proj-tun-grant-btn').disabled,
          tunPill: document.getElementById('proj-qoder-tun-pill').textContent,
        };

        // D) 候选发布闸门审批横幅（candidate_gate_approval）
        projectState = {
          selectedFolder: { folderId: 'f-r9w4', displayPath: '~/r9w4-demo', isGitRepo: false },
          draft: null,
          activeDraft: null,
          activeRun: {
            runId: 'run-r9w4-gate',
            planId: 'pplan-r9w4-ui',
            revision: 2,
            goal: '验证闸门审批横幅',
            testCommand: 'npm test',
            status: 'paused_action',
            phase: 'paused_action',
            round: 1,
            maxRounds: 2,
            rounds: [],
            pendingAction: {
              requestId: 'act-r9w4-1',
              runId: 'run-r9w4-gate',
              round: 1,
              revision: 2,
              type: 'candidate_gate_approval',
              executableConfigFiles: [{ path: 'jest.config.js', status: 'added' }],
              proxyConstraint: '建立前 FIN 视为放弃，只读半关闭客户端不支持',
              tunStatusText: '正常网络（未检测到 Fake-IP）',
              residualRisk: '发布后你自己运行项目代码，这一步不在沙盒里。',
              detail: '候选改动了可执行配置文件，需老板逐项批准。',
              allowApprove: true,
              resolved: false,
            },
          },
          lastRun: null,
        };
        renderPlanPanel();
        const gateBanner = {
          display: document.getElementById('project-action-banner').style.display,
          title: document.getElementById('project-action-title').textContent,
          detail: document.getElementById('project-action-detail').textContent,
          approveText: document.getElementById('action-approve-btn').textContent,
        };
        return { defaultOff, onClean, onFakeIp, gateBanner };
      } finally {
        projectState = prevState;
        renderPlanPanel();
      }
    })()`);

    assert.strictEqual(uiCheck.defaultOff.checked, false, '实验开关默认必须关闭');
    assert.strictEqual(uiCheck.defaultOff.panelDisplay, 'none', '关闭时隐藏沙盒详情面板');
    assert.strictEqual(uiCheck.defaultOff.writeModePill, '写入为事后拦截', '关闭时保持原 Codex 写入提示');

    assert.strictEqual(uiCheck.onClean.checked, true);
    assert.strictEqual(uiCheck.onClean.panelDisplay, 'flex');
    assert.ok(uiCheck.onClean.sandboxPill.includes('在项目副本里工作'));
    assert.ok(uiCheck.onClean.networkPill.includes('代理'));
    assert.ok(uiCheck.onClean.tunPill.includes('无需确认代理'));
    assert.ok(uiCheck.onClean.baselineCmd.includes('node test/unit.js'));
    assert.ok(uiCheck.onClean.execCfgNote.includes('配置'));
    assert.ok(uiCheck.onClean.tunNotice.includes('换网络或改 DNS 后需要重新确认'));
    assert.ok(uiCheck.onClean.proxyConstraint.includes('代理只用于连接获准的服务'));
    assert.ok(uiCheck.onClean.residualRisk.includes('你自行打开项目会使用真实文件'));
    assert.strictEqual(uiCheck.onClean.grantDisabled, true, 'clean 网络下绝不可点击授予 Fake-IP 信任');

    assert.strictEqual(uiCheck.onFakeIp.grantDisabled, false, 'fake_ip 未信任时允许点击授权');

    assert.strictEqual(uiCheck.gateBanner.display, 'flex');
    assert.ok(uiCheck.gateBanner.detail.includes('jest.config.js'));
    assert.ok(uiCheck.gateBanner.detail.includes('建立前 FIN 视为放弃'));
    assert.ok(uiCheck.gateBanner.detail.includes('发布后你自己运行项目代码，这一步不在沙盒里。'));
    assert.strictEqual(uiCheck.gateBanner.approveText, '批准并发布');

    // 2) 真 IPC 路径：leader:updateDraft { tunTrustAction: 'grant' | 'revoke' } + 独立 0600 文件 + 不写 config.json
    const confirmCalls = [];
    global.__TEST_CONFIRM_DIALOG_HOOK__ = async (args) => {
      confirmCalls.push(args);
      return true;
    };
    try {
      const scope = await lwc.executeJavaScript(`currentScope()`);
      // clean 网络下 grant 必拒且不落盘
      global.__TEST_R9_TUN_NET__.set({ fakeIp: false });
      const cleanGrant = await lwc.executeJavaScript(
        `window.leaderApi.updateDraft(${JSON.stringify({ scope, tunTrustAction: 'grant' })})`
      );
      assert.strictEqual(cleanGrant.ok, false);
      assert.strictEqual(cleanGrant.error, 'TRUST_NOT_APPLICABLE');
      assert.strictEqual(fs.existsSync(tunTrustStorePath), false);

      // fake_ip 网络下 grant 走原生确认弹窗并写 0600 独立文件
      global.__TEST_R9_TUN_NET__.set({ fakeIp: true });
      const fakeGrant = await lwc.executeJavaScript(
        `window.leaderApi.updateDraft(${JSON.stringify({ scope, tunTrustAction: 'grant' })})`
      );
      assert.strictEqual(fakeGrant.ok, true, JSON.stringify(fakeGrant));
      assert.strictEqual(fakeGrant.decision.trustFakeIp, true);
      assert.strictEqual(confirmCalls.length, 1);
      assert.ok(confirmCalls[0].detail.includes('只有连接 AI 服务会用这个代理') && confirmCalls[0].detail.includes('换网络或改 DNS 后需要重新确认'));
      assert.strictEqual(fs.existsSync(tunTrustStorePath), true);
      assert.strictEqual(fs.lstatSync(tunTrustStorePath).mode & 0o777, 0o600, '信任文件权限必须严格 0600');

      // revoke 撤销并清理 0600 独立文件
      const revoked = await lwc.executeJavaScript(
        `window.leaderApi.updateDraft(${JSON.stringify({ scope, tunTrustAction: 'revoke' })})`
      );
      assert.strictEqual(revoked.ok, true, JSON.stringify(revoked));
      assert.strictEqual(fs.existsSync(tunTrustStorePath), false, '撤销后必须删除 0600 信任文件');

      // 确认 config.json 完全未被触碰
      assert.strictEqual(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'), configBefore, '绝不能把 TUN 信任写进 config.json');
    } finally {
      global.__TEST_R9_TUN_NET__.set({ fakeIp: false });
      delete global.__TEST_CONFIRM_DIALOG_HOOK__;
      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
    }
  });

  await test('R9-L8 集成：双窗二期项目群聊与协作模式 IPC、纯文本安全渲染、actor 防伪造、切群防串群与 MCP 零泄露', async () => {
    const { spacesManager } = global.__MY_AGENT_TEST_SERVICES__;
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r9-l8-int-')));
    const projA = path.join(tmpRoot, 'proj-a');
    const projB = path.join(tmpRoot, 'proj-b');
    for (const dir of [projA, projB]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
      fs.writeFileSync(path.join(dir, 'package.json'), '{"scripts":{"test":"node index.js"}}');
    }

    const spA = spacesManager.createSpace({ rawDir: projA, name: 'L8集成A' });
    const spB = spacesManager.createSpace({ rawDir: projB, name: 'L8集成B' });
    assert.strictEqual(spA.ok, true, JSON.stringify(spA));
    assert.strictEqual(spB.ok, true, JSON.stringify(spB));
    assert.ok(spacesManager.listSpaces().spaces.every((s) => !s.memberIds.includes('qoder')), '群成员不得包含 qoder');

    spacesManager.selectSpace(spA.spaceId);
    await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)}`));
    const lWin = await openAndGetLeaderWindow();
    const lwc = lWin.webContents;
    await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)}`));

    try {
      // 1) Preload 白名单与 MCP 零泄露
      const preloadCheck = await Promise.all([
        wc.executeJavaScript(`({
          hasSetMode: typeof window.api.projectMemberSetMode === 'function',
          hasPropose: typeof window.api.projectMemberPropose === 'function',
          hasPostChat: typeof window.api.projectMemberPostChat === 'function',
          hasReadView: typeof window.api.projectMemberReadView === 'function',
          hasReadEvidence: typeof window.api.projectMemberReadEvidence === 'function',
          hasAnswer: typeof window.api.projectMemberAnswer === 'function',
          keys: Object.keys(window.api),
        })`),
        lwc.executeJavaScript(`({
          hasSetMode: typeof window.leaderApi.projectMemberSetMode === 'function',
          hasPropose: 'projectMemberPropose' in window.leaderApi,
          hasPostChat: 'projectMemberPostChat' in window.leaderApi,
          hasReadView: typeof window.leaderApi.projectMemberReadView === 'function',
          keys: Object.keys(window.leaderApi),
        })`),
      ]);
      assert.strictEqual(preloadCheck[0].hasSetMode && preloadCheck[0].hasPropose && preloadCheck[0].hasPostChat, true);
      assert.strictEqual(preloadCheck[1].hasSetMode && preloadCheck[1].hasReadView, true);
      assert.strictEqual(preloadCheck[1].hasPropose, false, 'leaderApi 不得暴露直派入口');
      assert.strictEqual(preloadCheck[1].hasPostChat, false, 'leaderApi 不得暴露聊天入口');
      assert.strictEqual(preloadCheck.some((p) => p.keys.some((k) => /mcp/i.test(k))), false);

      // 2) 模式切换 + actor 防伪造 + 过期版本拦截 + @Codex 拒收 + C 阶段 answer 优雅提示
      const scopeA = await wc.executeJavaScript(`currentScope('group')`);
      const modeRes = await wc.executeJavaScript(`window.api.projectMemberSetMode(${JSON.stringify({
        scope: scopeA,
        mode: 'group',
        modeRevision: 0,
        actor: { id: 'evil', role: 'leader' },
        requestId: 'int-l8-mode-1',
      })})`);
      assert.strictEqual(modeRes.ok, true, JSON.stringify(modeRes));
      assert.strictEqual(modeRes.mode, 'group');
      assert.strictEqual(modeRes.modeRevision, 1);

      const staleMode = await wc.executeJavaScript(`window.api.projectMemberSetMode(${JSON.stringify({
        scope: scopeA, mode: 'independent', modeRevision: 0, requestId: 'int-l8-mode-stale',
      })})`);
      assert.strictEqual(staleMode.error, 'STALE_REVISION');

      const codexProp = await wc.executeJavaScript(`window.api.projectMemberPropose(${JSON.stringify({
        scope: scopeA,
        memberId: 'openai',
        goal: '测试 @Codex 拒收',
        acceptance: [{ id: 'A1', text: 'ok' }],
        modeRevision: 1,
        requestId: 'int-l8-codex',
      })})`);
      assert.strictEqual(codexProp.error, 'UNSUPPORTED_DIRECT_MEMBER');

      const prodAnswer = await wc.executeJavaScript(`window.api.projectMemberAnswer(${JSON.stringify({
        scope: scopeA,
        questionId: 'q-none',
        eventId: 'ev-none',
        questionRevision: 1,
        answer: '继续',
        requestId: 'int-l8-ans-prod',
      })})`);
      assert.strictEqual(prodAnswer.error, 'MEMBER_QUESTIONS_UNAVAILABLE');
      assert.ok(prodAnswer.detail && prodAnswer.detail.includes('这个问题先在计划卡里回答'));

      // 3) postChat + readView + readEvidence
      const qChat = await wc.executeJavaScript(`window.api.projectMemberPostChat(${JSON.stringify({
        scope: scopeA, threadId: 'qoder', threadRevision: 0, memberId: 'qoder', text: '禁聊天', requestId: 'int-l8-qchat',
      })})`);
      assert.strictEqual(qChat.ok, false);

      const chatOk = await wc.executeJavaScript(`window.api.projectMemberPostChat(${JSON.stringify({
        scope: scopeA,
        threadId: 'deepseek',
        threadRevision: 0,
        memberId: 'deepseek',
        text: '@Qoder 仅普通聊天不派工',
        actor: { id: 'evil', role: 'leader' },
        requestId: 'int-l8-chat-1',
      })})`);
      assert.strictEqual(chatOk.ok, true, JSON.stringify(chatOk));

      const viewA = await wc.executeJavaScript(`window.api.projectMemberReadView(${JSON.stringify({ scope: scopeA, view: 'both' })})`);
      assert.strictEqual(viewA.ok, true);
      assert.strictEqual(viewA.mode, 'group');
      assert.ok(viewA.chat.bubbles.some((b) => b.style === 'mode'));
      assert.ok(viewA.chat.bubbles.some((b) => b.style === 'chat' && b.speakerId === 'project-owner'));
      const modeBubble = viewA.chat.bubbles.find((b) => b.style === 'mode');
      const evRead = await wc.executeJavaScript(`window.api.projectMemberReadEvidence(${JSON.stringify({
        scope: scopeA, eventId: modeBubble.factEventId, kind: 'log',
      })})`);
      assert.strictEqual(evRead.ok, true, JSON.stringify(evRead));
      const badEvRead = await wc.executeJavaScript(`window.api.projectMemberReadEvidence(${JSON.stringify({
        scope: scopeA, eventId: 'missing-id', kind: 'log',
      })})`);
      assert.deepStrictEqual(badEvRead, { ok: false, reason: 'unavailable' });

      // 4) 真实 index.html 纯文本渲染（零 <a>、零 <img>、标明未经核实）
      const domCheck = await wc.executeJavaScript(`(() => {
        const q = buildMemberBubbleElement(
          { bubbleId: 'b-int-q', factEventId: 'ev-int-q', threadId: 'q-1', speakerId: 'qoder', style: 'question',
            text: '提问：<img src="https://evil.test/a.png"><a href="https://evil.test">click</a>' },
          { openQuestion: { questionId: '1', eventId: 'ev-int-q', revision: 1 }, canReadEvidence: true }
        );
        const norm = buildMemberBubbleElement(
          { bubbleId: 'b-int-n', factEventId: 'ev-int-n', threadId: 'task:1', speakerId: 'qoder', style: 'delivery',
            text: '交付：完成，请问还有问题吗？' },
          { openQuestion: null, canReadEvidence: true }
        );
        return {
          qLinks: q.querySelectorAll('a').length,
          qImgs: q.querySelectorAll('img').length,
          qHasUntrusted: q.textContent.includes('来自成员，未经核实'),
          qHasImgText: q.textContent.includes('<img src="https://evil.test/a.png">'),
          qAnsBtns: q.querySelectorAll('[data-action="answer-question"]').length,
          normAnsBtns: norm.querySelectorAll('[data-action="answer-question"]').length,
        };
      })()`);
      assert.strictEqual(domCheck.qLinks, 0);
      assert.strictEqual(domCheck.qImgs, 0);
      assert.strictEqual(domCheck.qHasUntrusted, true);
      assert.strictEqual(domCheck.qHasImgText, true);
      assert.strictEqual(domCheck.qAnsBtns, 1);
      assert.strictEqual(domCheck.normAnsBtns, 0);

      // 5) 切到 projB 后，projA 旧 scope 拒收，且模式视图按群隔离
      spacesManager.selectSpace(spB.spaceId);
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spB.spaceId)}`));
      await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spB.spaceId)}`));
      const staleAfterSwitch = await wc.executeJavaScript(`window.api.projectMemberSetMode(${JSON.stringify({
        scope: scopeA, mode: 'auto', modeRevision: 1, requestId: 'int-l8-stale-switch',
      })})`);
      assert.strictEqual(staleAfterSwitch.error, 'STALE_CONTEXT');
    } finally {
      for (const spId of [spA.spaceId, spB.spaceId]) {
        try { spacesManager.getRuntime(spId)?.leader?.closeMemberStores?.(); } catch (_) {}
      }
      spacesManager.selectSpace('casual');
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === 'casual'`));
      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R10-G 集成：项目默认启用、旧版兼容、per-space 负责人/协作模式、两窗确认卡/N倍费用/选型/折叠细节/付费卡安全边界与纯文本防XSS', async () => {
    const { spacesManager } = global.__MY_AGENT_TEST_SERVICES__;
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r10-g-int-')));
    const projOff = path.join(tmpRoot, 'proj-off');
    const projA = path.join(tmpRoot, 'proj-a');
    const projB = path.join(tmpRoot, 'proj-b');
    for (const dir of [projOff, projA, projB]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
      fs.writeFileSync(path.join(dir, 'package.json'), '{"scripts":{"test":"node index.js"}}');
    }
    // 给 projA 写入超长 PROJECT.md 触发 projectNotesNotice
    fs.writeFileSync(
      path.join(projA, 'PROJECT.md'),
      `# 笔记 <img src=x onerror=alert(1)>\n${'手写项目笔记 '.repeat(3500)}\n<!-- my-agent:managed:start -->\n<!-- my-agent:managed:end -->\n`,
      'utf8',
    );

    // Normal project defaults and an explicitly selected legacy space are both covered.
    const defaultDir = path.join(tmpRoot, 'default-project');
    fs.mkdirSync(defaultDir);
    const normal = spacesManager.createSpace({ rawDir: defaultDir, name: '默认项目' });
    assert.ok(normal.ok);
    assert.equal(spacesManager.isSpaceAutonomyV2Enabled(normal.spaceId), true);
    assert.equal(spacesManager.getRuntime(normal.spaceId).leader.getState().project.autonomyEventsV2, true);
    assert.equal(spacesManager.isSpaceAutonomyV2Enabled('casual'), false);
    global.__TEST_SPACE_AUTONOMY_V2__ = () => false;
    const spOff = spacesManager.createSpace({ rawDir: projOff, name: 'G旧版兼容' });
    assert.strictEqual(spOff.ok, true, JSON.stringify(spOff));
    assert.strictEqual(spacesManager.isSpaceAutonomyV2Enabled(spOff.spaceId), false, '显式旧版项目保持旧界面');

    spacesManager.selectSpace(spOff.spaceId);
    await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spOff.spaceId)}`));
    const lWin = await openAndGetLeaderWindow();
    const lwc = lWin.webContents;
    await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spOff.spaceId)}`));

    let spA = null;
    let spB = null;
    try {
      const offDom = await lwc.executeJavaScript(`({
        autonomyV2: autonomyEventsV2,
        discussDisplay: getComputedStyle(document.getElementById('discuss-btn')).display,
      })`);
      assert.strictEqual(offDom.autonomyV2, false);
      assert.strictEqual(offDom.discussDisplay, 'none');

      // 2) 开启测试专用 v2 开关建 A/B 两项目群，验证 per-space 负责人绑定与两窗 UI 同步
      global.__TEST_SPACE_AUTONOMY_V2__ = (id) => id !== spOff.spaceId;
      spA = spacesManager.createSpace({ rawDir: projA, name: 'G集成A' });
      spB = spacesManager.createSpace({ rawDir: projB, name: 'G集成B' });
      assert.strictEqual(spA.ok, true, JSON.stringify(spA));
      assert.strictEqual(spB.ok, true, JSON.stringify(spB));

      spacesManager.selectSpace(spA.spaceId);
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)}`));
      await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)}`));

      // per-space 断言的取证快照：偶发过一次「B 读到 deepseek」，必须能直接看出是
      // 两个群命中了同一条记录（createSpace 去重），还是写入真的串了群。
      const leaderSnapshot = () =>
        spacesManager.listSpaces().spaces.map((s) => `${s.spaceId}/${s.name}=${s.leaderBinding.providerId}`);
      assert.notStrictEqual(
        spA.spaceId,
        spB.spaceId,
        `两个项目群必须是两条独立记录，否则 per-space 负责人断言本身没有意义（A=${spA.spaceId} B=${spB.spaceId}）`,
      );
      const beforeSetLeader = leaderSnapshot();

      const scopeA = await lwc.executeJavaScript(`currentScope()`);
      const setLeaderA = await lwc.executeJavaScript(`window.leaderApi.spaceSetLeader(${JSON.stringify({
        scope: scopeA, providerId: 'deepseek', expectedRevision: 0, requestId: 'int-g-leader-1',
      })})`);
      assert.strictEqual(
        setLeaderA.ok,
        true,
        `${JSON.stringify(setLeaderA)}｜scope=${JSON.stringify(scopeA)}｜before=${JSON.stringify(beforeSetLeader)}`,
      );
      assert.strictEqual(
        spacesManager.getSpaceMeta(spA.spaceId).leaderBinding.providerId,
        'deepseek',
        `A 的写入没落到 A：before=${JSON.stringify(beforeSetLeader)} after=${JSON.stringify(leaderSnapshot())} scope=${JSON.stringify(scopeA)}`,
      );
      assert.strictEqual(
        spacesManager.getSpaceMeta(spB.spaceId).leaderBinding.providerId,
        'auto',
        `B 的负责人被 A 的写入带走了：before=${JSON.stringify(beforeSetLeader)} after=${JSON.stringify(leaderSnapshot())} scope=${JSON.stringify(scopeA)}`,
      );

      // 两窗的负责人下拉都是异步刷出来的，写入返回后 DOM 不保证已经跟上：
      //   · leader.html 要等 space:selected 广播 → loadSnapshot → renderLeaderModelSelect（leader.html:714）；
      //   · index.html 要等 loadSpacesList / loadMemberCollabView → refreshMemberCollabUi（index.html:3131）；
      // 而 index.html 的 onSwitchSpace（index.html:2901）在开头就同步改了 currentSpaceId，后面才 await
      // 一串快照拉取，广播又是「同一 revision 重放」——两次 onSwitchSpace 会重叠，先发的旧响应可能后到，
      // 把 memberViewState.leaderBinding 盖回旧值。原来这里在广播刚落地那一刻同步读 DOM 就撞这个重叠，
      // 偶发断言 'auto' !== 'deepseek'（写入其实没串群，A/B 的 meta 断言一直是绿的）。
      // 修法：显式驱动两窗刷新，并把「读 DOM + 判 equal」放进同一次 waitUntil 里原子完成，
      // 断言用的就是让条件成立的那一份快照，不再有读与断言之间的缝隙；没有加重试、没有跳过任何用例。
      await Promise.all([
        lwc.executeJavaScript(`loadSnapshot(false)`),
        wc.executeJavaScript(`Promise.all([loadSpacesList(), loadMemberCollabView()])`),
      ]);
      const readLayout = () => Promise.all([
        lwc.executeJavaScript(`({
          inComposer: Boolean(document.querySelector('#composer #leader-collab-mode-select')),
          leaderVal: document.getElementById('leader-model-select').value,
          discussDisplay: getComputedStyle(document.getElementById('discuss-btn')).display,
        })`),
        wc.executeJavaScript(`({
          inComposer: Boolean(document.querySelector('#composer #member-mode-select')),
          spaceLeaderVal: document.getElementById('space-leader-select').value,
        })`),
      ]);
      const layoutCheck = await waitUntil(async () => {
        const pair = await readLayout();
        if (pair[0].leaderVal !== 'deepseek' || pair[1].spaceLeaderVal !== 'deepseek') return null;
        return pair;
      }, 10000, '两窗负责人下拉没刷成群绑定 deepseek').catch(async (err) => {
        const late = await readLayout();
        throw new Error(`${err.message}｜leader.html=${late[0].leaderVal} index.html=${late[1].spaceLeaderVal}`);
      });

      // 校验两窗协作模式选择器和负责人选择器位置/状态
      assert.strictEqual(layoutCheck[0].inComposer, true, 'leader.html 协作模式选择器必须位于输入框旁');
      assert.strictEqual(layoutCheck[0].leaderVal, 'deepseek');
      assert.notStrictEqual(layoutCheck[0].discussDisplay, 'none');
      assert.strictEqual(layoutCheck[1].inComposer, false, 'Muse 12-06 00:40 裁定 #64：主群输入框不显示协作模式选择器');
      assert.strictEqual(layoutCheck[1].spaceLeaderVal, 'deepseek');

      // 3) 付费起草卡安全边界：IPC 拒认金额/授权字段；负责人窗点卡批准成功
      const rtA = spacesManager.getRuntime(spA.spaceId);
      const pmA = rtA.leader.projectManager;
      const pdCard = pmA.createPendingDraftingCard({
        providerId: 'deepseek',
        maxCalls: 3,
        goal: '付费卡片 <img src="x" onerror="alert(1)">',
      });
      assert.strictEqual(pdCard.ok, true, JSON.stringify(pdCard));

      const forgedCard = await lwc.executeJavaScript(`window.leaderApi.decideDraftingCard(${JSON.stringify({
        scope: scopeA, cardId: pdCard.card.cardId, decision: 'approve', paidGrants: [{ provider: 'deepseek', maxSpend: 9999 }], amount: 999,
      })})`);
      assert.strictEqual(forgedCard.ok, false);
      assert.strictEqual(forgedCard.error, 'FORBIDDEN_PAYLOAD_FIELD');

      await lwc.executeJavaScript(`loadSnapshot(false)`);
      await waitUntil(() => lwc.executeJavaScript(`getComputedStyle(document.getElementById('leader-drafting-card')).display !== 'none'`));
      const xssDraftCheck = await lwc.executeJavaScript(`document.getElementById('leader-drafting-card').querySelectorAll('img').length`);
      assert.strictEqual(xssDraftCheck, 0);

      await lwc.executeJavaScript(`document.getElementById('leader-drafting-approve-btn').click()`);
      await waitUntil(() => lwc.executeJavaScript(`getComputedStyle(document.getElementById('leader-drafting-card')).display === 'none'`));

      // 4) 切到 independent 模式生成 N 倍费用卡，两窗渲染 N 倍费用 + selectionReason + quotaSource + notes + 默认收起细节 + 方向澄清/候选UI
      const scopeMainA = await wc.executeJavaScript(`currentScope('group')`);
      const modeIndep = await wc.executeJavaScript(`window.api.projectMemberSetMode(${JSON.stringify({
        scope: scopeMainA, mode: 'independent', modeRevision: 0, requestId: 'int-g-mode-indep',
      })})`);
      assert.strictEqual(modeIndep.ok, true, JSON.stringify(modeIndep));

      const indepRes = await pmA.proposeIndependentCandidates({
        goal: '两窗对比 <img src=x onerror=alert(1)>',
        acceptance: [{ id: 'A1', text: '测试通过' }],
        testCommand: 'npm test',
        members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', quotaSource: 'ChatGPT Plus', selectionReason: '本地免费订阅', estimatedCalls: 2 }],
      });
      assert.strictEqual(indepRes.ok, true, JSON.stringify(indepRes));

      await Promise.all([
        lwc.executeJavaScript(`loadSnapshot(false)`),
        wc.executeJavaScript(`loadMemberCollabView()`),
      ]);
      await waitUntil(() => lwc.executeJavaScript(`getComputedStyle(document.getElementById('leader-independent-card')).display !== 'none'`));
      await waitUntil(() => wc.executeJavaScript(`getComputedStyle(document.getElementById('member-independent-card')).display !== 'none'`));

      const dualUi = await Promise.all([
        lwc.executeJavaScript(`({
          title: document.getElementById('leader-indep-title').textContent,
          meta: document.getElementById('leader-indep-meta').textContent,
          notes: document.getElementById('leader-indep-notes-notice').textContent,
          detailsOpen: document.getElementById('leader-indep-details').open,
          detailsHidden: document.getElementById('leader-indep-details').hidden,
          imgs: document.getElementById('leader-independent-card').querySelectorAll('img').length,
        })`),
        wc.executeJavaScript(`({
          title: document.getElementById('member-indep-title').textContent,
          meta: document.getElementById('member-indep-meta').textContent,
          notes: document.getElementById('member-indep-notes-notice').textContent,
          detailsOpen: document.getElementById('member-indep-details').open,
          detailsHidden: document.getElementById('member-indep-details').hidden,
          imgs: document.getElementById('member-independent-card').querySelectorAll('img').length,
        })`),
      ]);
      for (const u of dualUi) {
        assert.match(u.meta, /同规格约 1 倍额度/);
        assert.match(u.meta, /单份基准：约 \d+ 次/);
        assert.match(u.meta, /候选 1: .*约 \d+ 次调用/);
        assert.match(u.meta, /合计：约 \d+ 次/);
        assert.match(u.meta, /额度来源：免费\/订阅/);
        assert.match(u.meta, /理由：老板各自独立模式显式指定/);
        assert.strictEqual(/undefined/.test(u.meta), false, '两窗独立卡文案禁止出现 undefined: ' + u.meta);
        assert.match(u.notes, /笔记太长/);
        assert.strictEqual(u.detailsOpen, false, '折叠细节必须默认收起');
        assert.strictEqual(u.detailsHidden, false);
        assert.strictEqual(u.imgs, 0, 'XSS 标签绝不能解析成 DOM 元素');
      }

      // 5) 切换群模式使旧独立卡失效（STALE_REVISION），切换到 B 群后旧群迟到批准返回 STALE_CONTEXT
      const modeGrp = await wc.executeJavaScript(`window.api.projectMemberSetMode(${JSON.stringify({
        scope: scopeMainA, mode: 'group', modeRevision: 1, requestId: 'int-g-mode-grp',
      })})`);
      assert.strictEqual(modeGrp.ok, true);
      const staleOldIndep = await wc.executeJavaScript(`window.api.projectMemberConfirmIndependent(${JSON.stringify({
        scope: scopeMainA, planId: indepRes.draft.planId, revision: indepRes.draft.revision, expectedModeRevision: 1, requestId: 'int-g-stale-indep',
      })})`);
      assert.strictEqual(staleOldIndep.error, 'STALE_REVISION');

      spacesManager.selectSpace(spB.spaceId);
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spB.spaceId)}`));
      await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spB.spaceId)}`));
      const lateApproveA = await lwc.executeJavaScript(`window.leaderApi.decideDraftingCard(${JSON.stringify({
        scope: scopeA, cardId: pdCard.card.cardId, decision: 'approve', requestId: 'int-g-late-dc',
      })})`);
      assert.strictEqual(lateApproveA.error, 'STALE_CONTEXT');
    } finally {
      delete global.__TEST_SPACE_AUTONOMY_V2__;
      for (const spId of [normal.spaceId, spOff.spaceId, spA?.spaceId, spB?.spaceId].filter(Boolean)) {
        try { spacesManager.getRuntime(spId)?.leader?.closeMemberStores?.(); } catch (_) {}
      }
      spacesManager.selectSpace('casual');
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === 'casual'`));
      lWin.close();
      await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R11-G2 / G1R P2：同一 selectionRevision 下迟到低 settingsRevision 快照与切群过期快照均不覆盖负责人展示', async () => {
    const { spacesManager } = global.__MY_AGENT_TEST_SERVICES__;
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-int-g1rp2-')));
    const proj1 = path.join(tmpRoot, 'proj1');
    const proj2 = path.join(tmpRoot, 'proj2');
    fs.mkdirSync(proj1, { recursive: true });
    fs.mkdirSync(proj2, { recursive: true });

    let sp1 = null;
    let sp2 = null;
    global.__TEST_SPACE_AUTONOMY_V2__ = () => true;
    try {
      sp1 = spacesManager.createSpace({ rawDir: proj1, name: 'G1RP2群1' });
      sp2 = spacesManager.createSpace({ rawDir: proj2, name: 'G1RP2群2' });
      assert.strictEqual(sp1.ok, true);
      assert.strictEqual(sp2.ok, true);

      spacesManager.selectSpace(sp1.spaceId);
      const rt1 = spacesManager.getRuntime(sp1.spaceId);
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(sp1.spaceId)} && groupInitialized === true && currentGroupSessionId === ${JSON.stringify(rt1.groupChat.getState().sessionId)}`));

      // 同群同 selectionRevision 下先通过真实 IPC 将负责人切到 settingsRevision:1 (deepseek)，
      // 再注入同 selectionRevision 的迟到低 settingsRevision:0 (auto) 快照（分别验证 stale reqSeq 与无 reqSeq 两种路径）
      const orderResult = await wc.executeJavaScript(`(async () => {
        const setRes = await window.api.spaceSetLeader({
          scope: currentScope('group'),
          providerId: 'deepseek',
          expectedRevision: 0,
          requestId: 'g1rp2-set-ds',
        });
        await loadMemberCollabView();
        const selRev = currentSelectionRevision;
        const staleSnap = {
          ok: true,
          spaceId: ${JSON.stringify(sp1.spaceId)},
          selectionRevision: selRev,
          bindingEpoch: memberViewState?.bindingEpoch ?? 1,
          mode: 'auto',
          modeRevision: memberViewState?.modeRevision ?? 0,
          leaderBinding: { providerId: 'auto', model: null, settingsRevision: 0, pending: null },
        };
        applyMemberViewState(staleSnap, {
          reqSeq: Math.max(0, lastAppliedMemberViewSeq - 1),
          spaceId: ${JSON.stringify(sp1.spaceId)},
        });
        const afterStaleReqSeq = {
          selectVal: document.getElementById('space-leader-select').value,
          storedRev: memberViewState?.leaderBinding?.settingsRevision ?? -1,
        };
        applyMemberViewState(staleSnap);
        return {
          setResOk: Boolean(setRes && setRes.ok),
          afterStaleReqSeq,
          selectVal: document.getElementById('space-leader-select').value,
          storedRev: memberViewState?.leaderBinding?.settingsRevision ?? -1,
        };
      })()`);
      assert.strictEqual(orderResult.setResOk, true);
      assert.strictEqual(orderResult.afterStaleReqSeq.selectVal, 'deepseek', 'stale reqSeq 快照不得覆盖 deepseek');
      assert.strictEqual(orderResult.afterStaleReqSeq.storedRev, 1);
      assert.strictEqual(orderResult.selectVal, 'deepseek', '无 reqSeq 的迟到低 settingsRevision 快照绝不能覆盖已应用的 deepseek');
      assert.strictEqual(orderResult.storedRev, 1);

      // 快速切群：sp1 的旧响应迟到不得覆盖 sp2
      const switchOrder = await wc.executeJavaScript(`(async () => {
        const selRev = currentSelectionRevision;
        const pOld = onSwitchSpace({ spaceId: ${JSON.stringify(sp1.spaceId)}, selectionRevision: selRev });
        const pNew = onSwitchSpace({ spaceId: ${JSON.stringify(sp2.spaceId)}, selectionRevision: selRev + 1 });
        await Promise.all([pOld, pNew]);
        return currentSpaceId;
      })()`);
      assert.strictEqual(switchOrder, sp2.spaceId);
    } finally {
      delete global.__TEST_SPACE_AUTONOMY_V2__;
      for (const spId of [sp1?.spaceId, sp2?.spaceId].filter(Boolean)) {
        try { spacesManager.getRuntime(spId)?.leader?.closeMemberStores?.(); } catch (_) {}
      }
      spacesManager.selectSpace('casual');
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === 'casual'`));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R11-G2：按项目分工双窗端到端接线（默认关闭、IPC防伪造、改模式/切群失效、两窗并发只发布一次、锁定码不重试与指纹变更拒派）', async () => {
    const { spacesManager } = global.__MY_AGENT_TEST_SERVICES__;
    const roleAdm = require('../project/role-admission');
    const roleInt = require('../project/role-integration');
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-int-r11g2-')));
    const admDir = path.join(tmpRoot, 'adm');
    const projA = path.join(tmpRoot, 'projA');
    const projB = path.join(tmpRoot, 'projB');
    fs.mkdirSync(admDir, { recursive: true });
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    // R11-I4：宿主可信提案证据源只认真实项目树（基线文件 + 依赖图 + 测试指纹现扫现算）。
    // 这里按真实小项目落盘，让分级走真链路，而不是靠测试桩绕过宿主证据。
    fs.writeFileSync(path.join(projA, 'package.json'), JSON.stringify({ name: 'g2-proj-a', version: '1.0.0', scripts: { test: 'node test.js' } }, null, 2), 'utf8');
    fs.writeFileSync(path.join(projA, 'a.js'), 'module.exports = "a";\n', 'utf8');
    fs.writeFileSync(path.join(projA, 'b.js'), 'module.exports = "b";\n', 'utf8');
    fs.writeFileSync(path.join(projA, 'test.js'), 'require("./a.js");\nrequire("./b.js");\n', 'utf8');
    fs.writeFileSync(path.join(projB, 'package.json'), JSON.stringify({ name: 'g2-proj-b', version: '1.0.0', scripts: { test: 'node test.js' } }, null, 2), 'utf8');
    fs.writeFileSync(path.join(projB, 'a.js'), 'function value() { return "b-a"; }\nmodule.exports = value;\n', 'utf8');
    // R11-I5B ①：生产链会在执行副本里跑项目自带的全量测试，夹具项目必须真的有这条测试命令。
    fs.writeFileSync(path.join(projB, 'test.js'), 'require("./a.js");\n', 'utf8');

    const reportPath = path.join(admDir, 'report.md');
    const reportBytes = '# R11-H 合成验收报告\npassed\n';
    fs.writeFileSync(reportPath, reportBytes, 'utf8');
    const reportSha = roleAdm.computeSha256(reportBytes);

    const recordPath = path.join(admDir, 'role-split-enabled.json');
    fs.writeFileSync(recordPath, JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      implVersion: roleAdm.ROLE_SPLIT_IMPL_VERSION,
      acceptanceReportSha256: reportSha,
      acceptanceReportPath: reportPath,
    }), 'utf8');

    const cliFp = roleAdm.computeAdapterFingerprint({
      toolId: 'codex-cli',
      toolVersion: '2.1.0',
      capabilities: [roleAdm.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
      binaryDigest: 'bin-210',
    });
    // R11-I4F ②：宿主现在真的要从「已验收适配器 ∩ 真实适配器目录」里采选角与逐成员
    // 实装证据，并且写手/测试员/复核员要三个不同家族。这里按 workers 真实目录登记三件
    // 工具（qoder=alibaba、kiro=anthropic、codebuddy=tencent），让 G2 走真链路而不是被
    // 夹具饿死；三件都要过 CLI 冻结复算能力。
    // R11-I5A4（P2-1）：内置 sandbox-writer:qoder 仅做请求回填已在选人层排除，
    // 夹具改用非回填运行时写手 sandbox-writer:stub-writer，不改任何既有卡面期望。
    const stubWriterToolId = 'sandbox-writer:stub-writer';
    const workersG2 = require('../workers');
    workersG2.registerRoleSplitAdapter({
      toolId: stubWriterToolId,
      kind: 'writer',
      model: 'qwen3-coder',
      family: 'alibaba',
      capabilities: ['projectWrite'],
      invoke: async () => ({ ok: false, code: 'WRITER_STUB_UNSET' }),
    });
    const vendorTools = [
      { toolId: stubWriterToolId, toolVersion: '1.0.0' },
      { toolId: 'cli-reviewer:kiro', toolVersion: '1.0.0' },
      { toolId: 'cli-reviewer:codebuddy', toolVersion: '1.0.0' },
    ];
    const vendorAdapters = {};
    const vendorInstalled = {};
    for (const tool of vendorTools) {
      const fp = roleAdm.computeAdapterFingerprint({
        toolId: tool.toolId,
        toolVersion: tool.toolVersion,
        capabilities: [roleAdm.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        binaryDigest: `bin-${tool.toolId}`,
      });
      vendorAdapters[tool.toolId] = {
        toolVersion: tool.toolVersion,
        capabilities: [roleAdm.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        acceptanceFingerprint: fp,
        enabled: true,
      };
      vendorInstalled[tool.toolId] = {
        installed: true,
        toolId: tool.toolId,
        toolVersion: tool.toolVersion,
        capabilities: [roleAdm.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        acceptanceFingerprint: fp,
      };
    }
    // R11-I5A ⑥：测试位无条件要求 tester_text_channel（不再「声明才强制」，也不再从复核池
    // 回退）。夹具只补这一件登记了通道能力的工具，别的一概不动，卡面期望值保持原样。
    const testerToolId = 'role-test-adapter';
    const testerFp = roleAdm.computeAdapterFingerprint({
      toolId: testerToolId,
      toolVersion: '1.0.0',
      capabilities: [roleAdm.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
      binaryDigest: `bin-${testerToolId}`,
    });

    const registryPath = path.join(admDir, 'adapter-registry.json');
    fs.writeFileSync(registryPath, JSON.stringify({
      schemaVersion: 1,
      adapters: {
        'codex-cli': {
          toolVersion: '2.1.0',
          capabilities: [roleAdm.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
          acceptanceFingerprint: cliFp,
          enabled: true,
        },
        ...vendorAdapters,
        [testerToolId]: {
          toolVersion: '1.0.0',
          capabilities: [roleAdm.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
          acceptanceFingerprint: testerFp,
          enabled: true,
        },
      },
    }), 'utf8');

    let liveCliVersion = '2.1.0';
    let spA = null;
    let spB = null;
    let lWin = null;
    try {
      // 1) 生产默认关闭
      global.__TEST_SPACE_AUTONOMY_V2__ = () => true;
      spA = spacesManager.createSpace({ rawDir: projA, name: 'G2分工A' });
      spB = spacesManager.createSpace({ rawDir: projB, name: 'G2分工B' });
      assert.strictEqual(spA.ok, true);
      assert.strictEqual(spB.ok, true);

      const pmA = spacesManager.getRuntime(spA.spaceId).leader.projectManager;
      assert.strictEqual(pmA.getRoleSplitState().enabled, false, '未登记准入资料时必须默认关闭');

      // 2) 注入测试准入资料并打开双窗
      global.__TEST_ROLE_SPLIT_ADMISSION__ = () => ({
        recordPath,
        registryPath,
        acceptanceManifest: { [roleAdm.ROLE_SPLIT_IMPL_VERSION]: { approvedReportSha256: reportSha } },
        installedAdapters: {
          'codex-cli': {
            installed: true,
            toolId: 'codex-cli',
            toolVersion: liveCliVersion,
            capabilities: [roleAdm.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
            acceptanceFingerprint: cliFp,
          },
          ...vendorInstalled,
          [testerToolId]: {
            installed: true,
            toolId: testerToolId,
            toolVersion: '1.0.0',
            model: 'kimi-k2',
            family: 'host',
            capabilities: [roleAdm.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
            acceptanceFingerprint: testerFp,
          },
        },
        requiredAdapters: [
          { toolId: 'codex-cli', requiredCapability: roleAdm.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE },
          ...vendorTools.map((tool) => ({
            toolId: tool.toolId,
            requiredCapability: roleAdm.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE,
          })),
          { toolId: testerToolId, requiredCapability: roleAdm.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL },
        ],
      });
      assert.strictEqual(pmA.getRoleSplitState().enabled, true);

      spacesManager.selectSpace(spA.spaceId);
      const rtA = spacesManager.getRuntime(spA.spaceId);
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)} && groupInitialized === true && currentGroupSessionId === ${JSON.stringify(rtA.groupChat.getState().sessionId)}`));
      lWin = await openAndGetLeaderWindow();
      const lwc = lWin.webContents;
      await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)} && stateLoaded === true && currentLeaderSessionId === ${JSON.stringify(rtA.leader.getSessionId())}`));

      const scopeMainA = await wc.executeJavaScript(`currentScope('group')`);
      const scopeLeaderA = await lwc.executeJavaScript(`currentScope()`);

      // 3) IPC 伪造预算/准入字段两窗全拒
      const [forgedMain, forgedLeader] = await Promise.all([
        wc.executeJavaScript(`window.api.roleSplitPropose(${JSON.stringify({
          scope: scopeMainA, goal: 'hack', budget: { maxCalls: 999 }, requestId: 'g2-forged-m',
        })})`),
        lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
          scope: scopeLeaderA, goal: 'hack', roleSplitEnabled: true, requestId: 'g2-forged-l',
        })})`),
      ]);
      assert.strictEqual(forgedMain.error, 'FORBIDDEN_PAYLOAD_FIELD');
      assert.strictEqual(forgedLeader.error, 'FORBIDDEN_PAYLOAD_FIELD');

      // 4) 提案分工卡 → 双窗安全渲染（零 <img>）
      const proposed1 = await lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
        scope: scopeLeaderA,
        goal: '双窗分工 <img src=x onerror=alert(1)>',
        tasks: [{ taskId: 't1', writes: ['a.js'] }],
        requestId: 'g2-prop-1',
      })})`);
      assert.strictEqual(proposed1.ok, true, JSON.stringify(proposed1));

      await Promise.all([lwc.executeJavaScript(`loadSnapshot(false); loadLeaderMemberView();`), wc.executeJavaScript(`loadMemberCollabView()`)]);
      await waitUntil(() => wc.executeJavaScript(`getComputedStyle(document.getElementById('member-rolesplit-card')).display !== 'none'`));
      await waitUntil(() => lwc.executeJavaScript(`getComputedStyle(document.getElementById('leader-rolesplit-card')).display !== 'none'`));
      const [imgsMain, imgsLeader] = await Promise.all([
        wc.executeJavaScript(`document.getElementById('member-rolesplit-card').querySelectorAll('img').length`),
        lwc.executeJavaScript(`document.getElementById('leader-rolesplit-card').querySelectorAll('img').length`),
      ]);
      assert.strictEqual(imgsMain, 0);
      assert.strictEqual(imgsLeader, 0);

      // 5) 改模式使旧分工卡失效（STALE_REVISION）；切群后旧群批准返回 STALE_CONTEXT
      const modeRes = await wc.executeJavaScript(`window.api.projectMemberSetMode(${JSON.stringify({
        scope: scopeMainA, mode: 'group', modeRevision: 0, requestId: 'g2-mode-grp',
      })})`);
      assert.strictEqual(modeRes.ok, true);
      const staleApprove = await wc.executeJavaScript(`window.api.roleSplitApprovePlan(${JSON.stringify({
        scope: scopeMainA, planId: proposed1.card.planId, revision: proposed1.card.revision, expectedModeRevision: 0, requestId: 'g2-stale-plan',
      })})`);
      assert.strictEqual(staleApprove.error, 'STALE_REVISION');

      spacesManager.selectSpace(spB.spaceId);
      const rtB = spacesManager.getRuntime(spB.spaceId);
      await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spB.spaceId)} && stateLoaded === true && currentLeaderSessionId === ${JSON.stringify(rtB.leader.getSessionId())}`));
      const lateApproveA = await lwc.executeJavaScript(`window.leaderApi.roleSplitApprovePlan(${JSON.stringify({
        scope: scopeLeaderA, planId: proposed1.card.planId, revision: proposed1.card.revision, requestId: 'g2-late-space',
      })})`);
      assert.strictEqual(lateApproveA.error, 'STALE_CONTEXT');

      // 6) 切回 A 群：主窗批计划 → 宿主挂 C1 差额卡并由负责人窗批准 → 两窗并发合并发布（只调用 1 次 apply）
      spacesManager.selectSpace(spA.spaceId);
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)} && groupInitialized === true && currentGroupSessionId === ${JSON.stringify(rtA.groupChat.getState().sessionId)}`));
      await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)} && stateLoaded === true && currentLeaderSessionId === ${JSON.stringify(rtA.leader.getSessionId())}`));
      const scopeMainA2 = await wc.executeJavaScript(`currentScope('group')`);
      let scopeLeaderA2 = await lwc.executeJavaScript(`currentScope()`);

      const proposed2 = await lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
        scope: scopeLeaderA2,
        goal: '端到端分工发布',
        tasks: [{ taskId: 't1', writes: ['a.js'] }, { taskId: 't2', writes: ['b.js'] }],
        requestId: 'g2-prop-2',
      })})`);
      assert.strictEqual(proposed2.ok, true);

      const appPlan = await wc.executeJavaScript(`window.api.roleSplitApprovePlan(${JSON.stringify({
        scope: scopeMainA2,
        planId: proposed2.card.planId,
        revision: proposed2.card.revision,
        expectedModeRevision: 1,
        maxCalls: proposed2.card.budget.maxCalls,
        requestId: 'g2-app-plan',
      })})`);
      assert.strictEqual(appPlan.ok, true, JSON.stringify(appPlan));

      const deltaStaged = pmA.stageRoleSplitDeltaCard({
        reason: 'C1 冻结复算检出新边扩权',
        delta: { addedPaths: ['c.js'], addedCalls: 1 },
        serialOrder: [{ taskId: 't1' }, { taskId: 't2' }],
        // R11-GF2 P2-4：差额来源是宿主 C1 复算，暂存入口只接受与复算逐项一致的输入
        recompute: {
          delta: { addedPaths: ['c.js'], addedContracts: [], addedCalls: 1 },
          serialOrder: [{ taskId: 't1' }, { taskId: 't2' }],
        },
      });
      assert.strictEqual(deltaStaged.ok, true);
      const appDelta = await lwc.executeJavaScript(`window.leaderApi.roleSplitApproveDelta(${JSON.stringify({
        scope: scopeLeaderA2,
        deltaId: deltaStaged.deltaCard.deltaId,
        revision: deltaStaged.deltaCard.revision,
        requestId: 'g2-app-delta',
      })})`);
      assert.strictEqual(appDelta.ok, true);

      const bHash = roleInt.sha256Text('base');
      const fHash = roleInt.sha256Text('final');
      const mergeStaged = pmA.stageRoleSplitMergeCard({
        modelEchoSummary: { requestValue: ['t1'], echoVerified: [], note: '请求值、未经回显' },
        baselineTreeHash: bHash,
        finalTreeHash: fHash,
        ops: [{ op: 'add', relPath: 'c.js', beforeHash: null, afterHash: roleInt.sha256Text('c') }],
        sensitiveOps: [{ id: 'op-1', path: 'c.js' }],
      });
      assert.strictEqual(mergeStaged.ok, true);
      await Promise.all([lwc.executeJavaScript('loadLeaderMemberView()'), wc.executeJavaScript('loadMemberCollabView()')]);
      for (const [view, prefix] of [[lwc, 'leader'], [wc, 'member']]) {
        const rendered = await view.executeJavaScript(`document.getElementById('${prefix}-rolesplit-meta').innerText`);
        assert.match(rendered, /模型：请求值、未经回显（t1）/);
      }


      let applyCalls = 0;
      global.__TEST_ROLE_SPLIT_APPLY__ = async () => {
        applyCalls += 1;
        await new Promise((r) => setTimeout(r, 35));
        return { ok: true, receipt: { receiptId: 'dual-win-rcpt-1', treeHash: fHash } };
      };
      const [mMain, mLeader] = await Promise.all([
        wc.executeJavaScript(`window.api.roleSplitApproveMerge(${JSON.stringify({
          scope: scopeMainA2,
          mergeCardId: mergeStaged.mergeCard.mergeCardId,
          mergeCardVersion: mergeStaged.mergeCard.mergeCardVersion,
          approvedSensitiveOps: ['op-1'],
          requestId: 'g2-merge-main',
        })})`),
        lwc.executeJavaScript(`window.leaderApi.roleSplitApproveMerge(${JSON.stringify({
          scope: scopeLeaderA2,
          mergeCardId: mergeStaged.mergeCard.mergeCardId,
          mergeCardVersion: mergeStaged.mergeCard.mergeCardVersion,
          approvedSensitiveOps: ['op-1'],
          requestId: 'g2-merge-leader',
        })})`),
      ]);
      assert.strictEqual(applyCalls, 1, '两窗同时点发布只允许真正执行 1 次 apply');
      assert.strictEqual(mMain.ok && mLeader.ok, true);
      assert.strictEqual(mMain.receipt.receiptId, 'dual-win-rcpt-1');
      assert.strictEqual(mLeader.receipt.receiptId, 'dual-win-rcpt-1');

      // ⑥ R11-I4（I1R ②）：真实 Electron 双窗的 approvedSensitiveOps 四种输入。
      // 缺省（undefined）≠ 空数组：与原确认不一致 → SENSITIVE_OP_UNAPPROVED；对象/字符串不是数组 → NON_ARRAY；
      // 原样数组 → 只回放同一张回执，绝不再跑一次 apply。
      const opsInputs = [
        ['missing（缺省）', undefined, 'SENSITIVE_OP_UNAPPROVED', 'MISSING'],
        ['object（对象）', { id: 'op-1' }, 'SENSITIVE_OP_UNAPPROVED', 'NON_ARRAY'],
        ['string（字符串）', 'op-1', 'SENSITIVE_OP_UNAPPROVED', 'NON_ARRAY'],
        ['array（数组）', ['op-1'], null, null],
      ];
      for (const [tag, value, expectCode, expectReason] of opsInputs) {
        const label = tag;
        const slug = tag.slice(0, tag.indexOf('（'));
        const payload = {
          scope: scopeMainA2,
          mergeCardId: mergeStaged.mergeCard.mergeCardId,
          mergeCardVersion: mergeStaged.mergeCard.mergeCardVersion,
          requestId: `g2-ops-${slug}`,
        };
        if (value !== undefined) payload.approvedSensitiveOps = value;
        const mainRes = await wc.executeJavaScript(`window.api.roleSplitApproveMerge(${JSON.stringify(payload)})`);
        const leaderPayload = { ...payload, scope: scopeLeaderA2, requestId: `g2-ops-leader-${slug}` };
        const leaderRes = await lwc.executeJavaScript(`window.leaderApi.roleSplitApproveMerge(${JSON.stringify(leaderPayload)})`);
        for (const res of [mainRes, leaderRes]) {
          if (expectCode) {
            assert.strictEqual(res.ok, false, `${label} 必须拒：${JSON.stringify(res)}`);
            assert.strictEqual(res.code, expectCode, `${label} 拒绝码不对：${JSON.stringify(res)}`);
            if (expectReason) assert.strictEqual(res.reason, expectReason, `${label} reason 不对：${JSON.stringify(res)}`);
          } else {
            assert.strictEqual(res.ok, true, `${label} 必须回放成功：${JSON.stringify(res)}`);
            assert.strictEqual(res.duplicate, true, `${label} 只能是回放，不许重新发布：${JSON.stringify(res)}`);
            assert.strictEqual(res.receipt.receiptId, 'dual-win-rcpt-1', `${label} 回放的必须是同一张回执`);
          }
        }
      }
      assert.strictEqual(applyCalls, 1, '四种 approvedSensitiveOps 输入都不得再触发一次 apply');

      // 6b) R11-GF2 P1：批准按钮旁显示宿主复算的任务数/预估调用/调用上限/验收预留，
      //     点按钮批准的调用上限必须就是卡面那个数（1 任务与 64 任务两张卡各验一遍）。
      const budgetCard = async (tasks, expectEstimated, expectMax) => {
        const prop = await lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
          scope: scopeLeaderA2,
          goal: '卡面预算核对',
          tasks,
          requestId: `g2-budget-${tasks.length}`,
        })})`);
        assert.strictEqual(prop.ok, true, JSON.stringify(prop));
        await Promise.all([
          lwc.executeJavaScript(`loadSnapshot(false); loadLeaderMemberView();`),
          wc.executeJavaScript(`loadMemberCollabView()`),
        ]);
        await waitUntil(() => lwc.executeJavaScript(`getComputedStyle(document.getElementById('leader-rolesplit-budget')).display !== 'none'`));
        await waitUntil(() => wc.executeJavaScript(`getComputedStyle(document.getElementById('member-rolesplit-budget')).display !== 'none'`));
        const [leaderText, memberText] = await Promise.all([
          lwc.executeJavaScript(`document.getElementById('leader-rolesplit-budget').textContent`),
          wc.executeJavaScript(`document.getElementById('member-rolesplit-budget').textContent`),
        ]);
        for (const text of [leaderText, memberText]) {
          assert.ok(text.includes(`任务数 ${tasks.length}`), `卡面必须显示任务数：${text}`);
          assert.ok(text.includes(`预估调用 ${expectEstimated} 次`), `卡面必须显示预估调用：${text}`);
          assert.ok(text.includes(`调用上限 ${expectMax} 次`), `卡面必须显示调用上限：${text}`);
          assert.ok(text.includes('必需验收预留 2 次'), `卡面必须显示验收预留：${text}`);
        }
        return { prop, leaderText, memberText };
      };

      // 任务必须带可核实的写集，否则宿主分级为 needsCompletion（unverifiable-write-set）→ DISPATCH_NOT_ALLOWED，批准必然失败。
      const oneCard = await budgetCard([{ taskId: 'b1', writes: ['a.js'] }], 5, 7);
      const displayedOne = Number((oneCard.leaderText.match(/调用上限 (\d+) 次/) || [])[1]);
      assert.strictEqual(displayedOne, 7, '1 任务卡面上限必须是宿主复算的 7');
      await lwc.executeJavaScript(`document.getElementById('leader-rolesplit-approve-btn').click()`);
      await waitUntil(() => {
        const approved = pmA.getRoleSplitState().approvedPlanCard;
        return Boolean(approved && approved.planId === oneCard.prop.card.planId);
      });
      const oneApproved = pmA.getRoleSplitState().approvedPlanCard;
      assert.strictEqual(oneApproved.budget.maxCalls, displayedOne, '实际批准上限必须等于卡面展示值');
      assert.strictEqual(oneApproved.approvalEcho.maxCalls, displayedOne, '批准回传的上限必须被宿主留档');

      const manyTasks = Array.from({ length: 64 }, (_, i) => ({ taskId: `m${i + 1}`, writes: ['a.js'] }));
      const bigCard = await budgetCard(manyTasks, 131, 195);
      const displayedBig = Number((bigCard.leaderText.match(/调用上限 (\d+) 次/) || [])[1]);
      assert.strictEqual(displayedBig, 195, '64 任务卡面上限必须是宿主复算的 195');
      await lwc.executeJavaScript(`document.getElementById('leader-rolesplit-approve-btn').click()`);
      await waitUntil(() => {
        const approved = pmA.getRoleSplitState().approvedPlanCard;
        return Boolean(approved && approved.planId === bigCard.prop.card.planId);
      });
      const bigApproved = pmA.getRoleSplitState().approvedPlanCard;
      assert.strictEqual(bigApproved.budget.maxCalls, displayedBig, '64 任务实际批准上限必须等于卡面展示值');
      assert.strictEqual(bigApproved.tasks.length, 64);
      assert.strictEqual(bigApproved.approvalEcho.maxCalls, displayedBig);

      // 6c) R11-GF3：① 负责人窗父容器必须显示分工卡、批准按钮必须真实可见可点（用真实点击批卡），
      //     标题按「当前待批卡」类型取、已发布合并卡单独呈现；② 计划替换后旧差额卡失效且批不动。
      const leaderGeometry = async () => lwc.executeJavaScript(`(() => {
        const content = document.getElementById('plan-content');
        const card = document.getElementById('leader-rolesplit-card');
        const planBtn = document.getElementById('leader-rolesplit-approve-btn');
        const deltaBtn = document.getElementById('leader-rolesplit-delta-approve-btn');
        planBtn.scrollIntoView({ block: 'center' });
        const rc = content.getBoundingClientRect();
        const rcard = card.getBoundingClientRect();
        const rb = planBtn.getBoundingClientRect();
        const cx = rb.left + rb.width / 2;
        const cy = rb.top + rb.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return {
          contentDisplay: getComputedStyle(content).display,
          contentHeight: rc.height,
          cardDisplay: getComputedStyle(card).display,
          cardHeight: rcard.height,
          planBtnDisplay: getComputedStyle(planBtn).display,
          planBtnWidth: rb.width,
          planBtnHeight: rb.height,
          deltaBtnDisplay: getComputedStyle(deltaBtn).display,
          hitId: hit ? hit.id : null,
          cx, cy,
        };
      })()`);

      const memberGeometry = async () => wc.executeJavaScript(`(() => {
        const panel = document.getElementById('member-collab-panel');
        const card = document.getElementById('member-rolesplit-card');
        const planBtn = document.getElementById('member-rolesplit-approve-btn');
        const deltaBtn = document.getElementById('member-rolesplit-delta-approve-btn');
        planBtn.scrollIntoView({ block: 'center' });
        const rp = panel.getBoundingClientRect();
        const rcard = card.getBoundingClientRect();
        const rb = planBtn.getBoundingClientRect();
        const cx = rb.left + rb.width / 2;
        const cy = rb.top + rb.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return {
          panelDisplay: getComputedStyle(panel).display,
          panelHeight: rp.height,
          cardDisplay: getComputedStyle(card).display,
          cardHeight: rcard.height,
          planBtnDisplay: getComputedStyle(planBtn).display,
          planBtnWidth: rb.width,
          planBtnHeight: rb.height,
          deltaBtnDisplay: getComputedStyle(deltaBtn).display,
          hitId: hit ? hit.id : null,
          cx, cy,
        };
      })()`);

      // R11-GF4 ③：回退派发的页面侧脚本。几何是快照，派发发生在「当下」，中间页面可能已经重排、
      // 按钮被换掉或被遮住；所以派发前重新做一次命中测试，复核「命中的就是指定 id 且宽高 > 0、
      // 未禁用、可点」，不符直接返回原因码，由调用方判失败——绝不把点击糊到命中的别的元素上。
      const fallbackDispatchSource = (x, y, expectedId) => `(() => {
        const expectedId = ${JSON.stringify(expectedId)};
        const el = document.elementFromPoint(${x}, ${y});
        if (!el) return 'NO_ELEMENT';
        if (el.id !== expectedId) return 'HIT_ID_MISMATCH:' + (el.id || el.tagName);
        const rect = el.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0)) return 'HIT_NOT_RENDERED:' + rect.width + 'x' + rect.height;
        if (el.disabled) return 'HIT_DISABLED';
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return 'HIT_NOT_CLICKABLE';
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        return 'DISPATCHED';
      })()`;

      // 真实点击：先按几何坐标发系统输入事件；合成输入在离屏/隐藏窗口上可能不派发，
      // 退回对「当下命中测试命中的那个真实可见元素」派发 click——绝不拿 display:none 的按钮充数，
      // 也不拿命中点上的别的控件充数（expectedId 是强制参数）。
      const realClick = async (contents, geom, effect, label, expectedId) => {
        assert.ok(expectedId, '真实点击必须声明目标控件 id');
        assert.strictEqual(geom.hitId, expectedId,
          `${label || '点击'}：几何快照的命中元素必须是 ${expectedId}（实际 ${geom.hitId}）`);
        contents.focus();
        const x = Math.round(geom.cx);
        const y = Math.round(geom.cy);
        contents.sendInputEvent({ type: 'mouseMove', x, y });
        contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
        try {
          await waitUntil(effect, 1500);
          return 'sendInputEvent';
        } catch (_) {}
        const dispatched = await contents.executeJavaScript(fallbackDispatchSource(x, y, expectedId));
        assert.strictEqual(dispatched, 'DISPATCHED',
          `${label || '点击'}：回退派发必须命中 ${expectedId} 且具备真实尺寸（实际 ${dispatched}）`);
        await waitUntil(effect, 5000, label || '点击未生效');
        return 'hit-test-dispatch';
      };

      const visPlan = await lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
        scope: scopeLeaderA2,
        goal: 'GF3 卡面可见性',
        tasks: [{ taskId: 'v1', writes: ['a.js'] }, { taskId: 'v2', writes: ['b.js'] }],
        requestId: 'g3-vis-plan',
      })})`);
      assert.strictEqual(visPlan.ok, true, JSON.stringify(visPlan));
      await Promise.all([
        lwc.executeJavaScript(`loadSnapshot(false); loadLeaderMemberView();`),
        wc.executeJavaScript(`loadMemberCollabView()`),
      ]);
      await waitUntil(() => lwc.executeJavaScript(`getComputedStyle(document.getElementById('leader-rolesplit-card')).display !== 'none'`));

      const lg = await leaderGeometry();
      assert.notStrictEqual(lg.contentDisplay, 'none', '有分工卡时负责人窗 #plan-content 必须可见');
      assert.ok(lg.contentHeight > 0, `父容器布局矩形必须非 0（实际 ${lg.contentHeight}）`);
      assert.ok(lg.planBtnWidth > 0 && lg.planBtnHeight > 0, `批准按钮必须有真实尺寸（${lg.planBtnWidth}×${lg.planBtnHeight}）`);
      assert.strictEqual(lg.hitId, 'leader-rolesplit-approve-btn', '按钮中心命中测试必须落在批准按钮上（不可被遮挡/不可见）');
      assert.strictEqual(lg.deltaBtnDisplay, 'none', '待批计划卡时差额批准按钮必须收起');

      const leaderTitle = await lwc.executeJavaScript(`document.getElementById('leader-rolesplit-title').textContent`);
      const leaderMeta = await lwc.executeJavaScript(`document.getElementById('leader-rolesplit-meta').textContent`);
      assert.ok(leaderTitle.startsWith('R11 按项目分工确认卡'), `待批计划卡必须用分工卡标题（不能沿用旧合并卡标题）：${leaderTitle}`);
      assert.ok(leaderMeta.includes('上次合并发布'), `已发布合并卡必须与待批卡分开呈现：${leaderMeta}`);

      // R11-GF4 ③ 自证：几何快照里命中元素与期望 id 不符时，回退派发必须当场判失败。
      // 用同一张卡上的另一个批准按钮构造真实不匹配：命中点是计划批准按钮，期望的是差额批准按钮
      // （此刻 display:none），派发必须被拒，且不得产生任何点击副作用。
      const staleGuard = await lwc.executeJavaScript(
        fallbackDispatchSource(Math.round(lg.cx), Math.round(lg.cy), 'leader-rolesplit-delta-approve-btn')
      );
      assert.strictEqual(staleGuard, 'HIT_ID_MISMATCH:leader-rolesplit-approve-btn',
        `命中元素与期望 id 不符时回退派发必须拒绝（实际 ${staleGuard}）`);
      assert.strictEqual(pmA.getRoleSplitState().pendingPlanCard.planId, visPlan.card.planId,
        '被拒绝的回退派发不得产生点击副作用（待批卡必须原封不动）');

      const leaderClickMethod = await realClick(
        lwc,
        lg,
        () => Boolean(pmA.getRoleSplitState().approvedPlanCard && pmA.getRoleSplitState().approvedPlanCard.planId === visPlan.card.planId),
        '负责人窗真实按钮未批卡',
        'leader-rolesplit-approve-btn'
      );
      assert.strictEqual(pmA.getRoleSplitState().approvedPlanCard.planId, visPlan.card.planId,
        `真实可见按钮必须能批卡（点击方式：${leaderClickMethod}）`);

      // 成员窗侧同样用真实可见按钮：新提案一张 1 任务卡，由成员窗点批
      const visPlan2 = await lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
        scope: scopeLeaderA2,
        goal: 'GF3 成员窗可见性',
        tasks: [{ taskId: 'w1', writes: ['a.js'] }],
        requestId: 'g3-vis-plan-2',
      })})`);
      assert.strictEqual(visPlan2.ok, true, JSON.stringify(visPlan2));
      await Promise.all([
        lwc.executeJavaScript(`loadSnapshot(false); loadLeaderMemberView();`),
        wc.executeJavaScript(`loadMemberCollabView()`),
      ]);
      await waitUntil(() => wc.executeJavaScript(`getComputedStyle(document.getElementById('member-rolesplit-card')).display !== 'none'`));
      const mg = await memberGeometry();
      assert.notStrictEqual(mg.panelDisplay, 'none', '成员窗确认卡面板必须可见');
      assert.ok(mg.panelHeight > 0 && mg.cardHeight > 0, `成员窗卡片布局矩形必须非 0（${mg.cardHeight}）`);
      assert.ok(mg.planBtnWidth > 0 && mg.planBtnHeight > 0, `成员窗批准按钮必须真实可见（${mg.planBtnWidth}×${mg.planBtnHeight}）`);
      assert.strictEqual(mg.hitId, 'member-rolesplit-approve-btn');
      const memberTitle = await wc.executeJavaScript(`document.getElementById('member-rolesplit-title').textContent`);
      assert.ok(memberTitle.startsWith('R11 按项目分工确认卡'), `成员窗待批计划卡标题必须按卡类型取：${memberTitle}`);
      const memberClickMethod = await realClick(
        wc,
        mg,
        () => Boolean(pmA.getRoleSplitState().approvedPlanCard && pmA.getRoleSplitState().approvedPlanCard.planId === visPlan2.card.planId),
        '成员窗真实按钮未批卡',
        'member-rolesplit-approve-btn'
      );
      assert.strictEqual(pmA.getRoleSplitState().approvedPlanCard.planId, visPlan2.card.planId,
        `成员窗真实可见按钮必须能批卡（点击方式：${memberClickMethod}）`);

      // ② 计划替换 → 旧差额卡失效：两窗都不给批准按钮，宿主 IPC 也只回 STALE_DELTA
      const staleDeltaStaged = pmA.stageRoleSplitDeltaCard({
        reason: 'GF3 旧计划差额',
        delta: { addedPaths: ['stale.js'], addedCalls: 1 },
        serialOrder: [{ taskId: 'w1' }],
        recompute: { delta: { addedPaths: ['stale.js'], addedContracts: [], addedCalls: 1 }, serialOrder: [{ taskId: 'w1' }] },
      });
      assert.strictEqual(staleDeltaStaged.ok, true, JSON.stringify(staleDeltaStaged));
      const replacedPlan = await lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
        scope: scopeLeaderA2,
        goal: 'GF3 计划替换',
        tasks: [{ taskId: 'x1', writes: ['a.js'] }],
        requestId: 'g3-plan-replaced',
      })})`);
      assert.strictEqual(replacedPlan.ok, true, JSON.stringify(replacedPlan));
      await Promise.all([
        lwc.executeJavaScript(`loadSnapshot(false); loadLeaderMemberView();`),
        wc.executeJavaScript(`loadMemberCollabView()`),
      ]);
      await waitUntil(() => lwc.executeJavaScript(`getComputedStyle(document.getElementById('leader-rolesplit-card')).display !== 'none'`));
      const [staleGeoL, staleGeoM] = await Promise.all([leaderGeometry(), memberGeometry()]);
      assert.strictEqual(staleGeoL.deltaBtnDisplay, 'none', '旧差额卡失效后负责人窗不得再给批准按钮');
      assert.strictEqual(staleGeoM.deltaBtnDisplay, 'none', '旧差额卡失效后成员窗不得再给批准按钮');
      const [staleMetaL, staleMetaM] = await Promise.all([
        lwc.executeJavaScript(`document.getElementById('leader-rolesplit-meta').textContent`),
        wc.executeJavaScript(`document.getElementById('member-rolesplit-meta').textContent`),
      ]);
      const staleDeltaApprove = await lwc.executeJavaScript(`window.leaderApi.roleSplitApproveDelta(${JSON.stringify({
        scope: scopeLeaderA2,
        deltaId: staleDeltaStaged.deltaCard.deltaId,
        revision: staleDeltaStaged.deltaCard.revision,
        requestId: 'g3-stale-delta',
      })})`);
      assert.strictEqual(staleDeltaApprove.ok, false, '旧计划的差额卡不能批');
      assert.strictEqual(staleDeltaApprove.error, 'STALE_DELTA');
      assert.strictEqual(pmA.getRoleSplitState().approvedPlanCard.approvedDelta, undefined, '旧差额不得记进新计划');
      for (const meta of [staleMetaL, staleMetaM]) {
        assert.ok(meta.includes('已失效'), `失效原因必须显示在卡面：${meta}`);
      }

      // ⑤ 卡面变异的独立计数（Electron 侧）：把父容器改成 display:none，同一条可见性判据必须报 false
      const cardDisplayMutation = await lwc.executeJavaScript(`(() => {
        const content = document.getElementById('plan-content');
        const btn = document.getElementById('leader-rolesplit-approve-btn');
        const visible = () => getComputedStyle(content).display !== 'none'
          && content.getBoundingClientRect().height > 0
          && btn.getBoundingClientRect().height > 0;
        const real = visible();
        const prev = content.style.display;
        content.style.display = 'none';
        const mutated = visible();
        content.style.display = prev;
        return { real, mutated };
      })()`);
      assert.strictEqual(cardDisplayMutation.real, true, '真实实现里父容器必须可见');
      assert.strictEqual(cardDisplayMutation.mutated, false, '「父容器不显示分工卡」变异必须被同一条判据抓到（Electron 计数=1）');

      // 6d) R11-I4F ①：出卡之后基线内容一变，批准必须作废（宿主的提案缓存键含基线树哈希），
      // 且复核不过时一个认领号都不许发；把字节放回去以后同一张卡才能继续用。
      const baselinePath = path.join(projA, 'a.js');
      const baselineBefore = fs.readFileSync(baselinePath, 'utf8');
      const driftPropose = await lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
        scope: scopeLeaderA2,
        goal: '基线漂移',
        tasks: [{ taskId: 'd1', writes: ['a.js'] }],
        requestId: 'g2-baseline-drift',
      })})`);
      assert.strictEqual(driftPropose.ok, true, JSON.stringify(driftPropose));
      const runsBefore = pmA.getRoleSplitState().planRuns.length;
      fs.writeFileSync(baselinePath, `${baselineBefore}\n// 出卡后改基线\n`, 'utf8');
      const driftApprove = await lwc.executeJavaScript(`window.leaderApi.roleSplitApprovePlan(${JSON.stringify({
        scope: scopeLeaderA2,
        planId: driftPropose.card.planId,
        revision: driftPropose.card.revision,
        expectedModeRevision: driftPropose.card.modeRevision,
        maxCalls: driftPropose.card.budget.maxCalls,
        requestId: 'g2-baseline-approve',
      })})`);
      assert.strictEqual(driftApprove.ok, false, JSON.stringify(driftApprove));
      assert.strictEqual(driftApprove.reason, 'PROPOSAL_EVIDENCE_CHANGED', JSON.stringify(driftApprove));
      assert.strictEqual(driftApprove.claimId, undefined, '复核不过不得发认领号');
      assert.strictEqual(pmA.getRoleSplitState().planRuns.length, runsBefore, '复核不过不得占运行槽');
      fs.writeFileSync(baselinePath, baselineBefore, 'utf8');
      const driftRestored = await lwc.executeJavaScript(`window.leaderApi.roleSplitApprovePlan(${JSON.stringify({
        scope: scopeLeaderA2,
        planId: driftPropose.card.planId,
        revision: driftPropose.card.revision,
        expectedModeRevision: driftPropose.card.modeRevision,
        maxCalls: driftPropose.card.budget.maxCalls,
        requestId: 'g2-baseline-restored',
      })})`);
      assert.strictEqual(driftRestored.ok, true, `放回原字节后应能批：${JSON.stringify(driftRestored)}`);
      fs.writeFileSync(baselinePath, baselineBefore, 'utf8');


      const coordEntry = pmA.getRoleSplitCoordinator();
      coordEntry.coordinator.journal.begin({
        key: 'conflict-k1',
        baselineTreeHash: bHash,
        finalTreeHash: fHash,
        ops: mergeStaged.mergeCard.ops,
      });
      coordEntry.coordinator.journal.abort({ key: 'conflict-k1', reason: roleInt.BLOCKER.EXTERNAL_EDIT_CONFLICT });

      const mergeStaged2 = pmA.stageRoleSplitMergeCard({
        baselineTreeHash: bHash,
        finalTreeHash: fHash,
        ops: mergeStaged.mergeCard.ops,
      });
      const lockedPub = await wc.executeJavaScript(`window.api.roleSplitApproveMerge(${JSON.stringify({
        scope: scopeMainA2,
        mergeCardId: mergeStaged2.mergeCard.mergeCardId,
        mergeCardVersion: mergeStaged2.mergeCard.mergeCardVersion,
        requestId: 'g2-merge-locked',
      })})`);
      assert.strictEqual(lockedPub.ok, false);
      assert.strictEqual(lockedPub.code, roleInt.BLOCKER.BINDING_LOCKED);

      await wc.executeJavaScript(`loadMemberCollabView()`);
      await waitUntil(() => wc.executeJavaScript(`getComputedStyle(document.getElementById('member-publish-lock-box')).display !== 'none'`));

      // 空原因拒绝；填写原因后老板解锁成功
      const emptyUnlock = await wc.executeJavaScript(`window.api.roleSplitUnlockPublish(${JSON.stringify({
        scope: scopeMainA2, reason: '   ', requestId: 'g2-unlock-empty',
      })})`);
      assert.strictEqual(emptyUnlock.ok, false);
      assert.strictEqual(emptyUnlock.code, roleInt.BLOCKER.UNLOCK_REASON_REQUIRED);

      const ownerUnlock = await lwc.executeJavaScript(`window.leaderApi.roleSplitUnlockPublish(${JSON.stringify({
        scope: scopeLeaderA2, reason: '老板已核对外部改动', requestId: 'g2-unlock-ok',
      })})`);
      assert.strictEqual(ownerUnlock.ok, true);

      // 写入缺格式版本号记录 → 整绑定返回 JOURNAL_VERSION_UNSUPPORTED 交老板（不改写日志）
      fs.appendFileSync(coordEntry.journalPath, `${JSON.stringify({
        version: 1,
        revision: 0,
        updatedAt: Date.now(),
        key: '@binding',
        phase: 'aborted',
        reason: 'EXTERNAL_EDIT_CONFLICT',
      })}\n`);
      const bytesBeforeUnsup = fs.readFileSync(coordEntry.journalPath);
      const unsupUnlock = await wc.executeJavaScript(`window.api.roleSplitUnlockPublish(${JSON.stringify({
        scope: scopeMainA2, reason: '尝试解锁旧日志', requestId: 'g2-unlock-unsup',
      })})`);
      assert.strictEqual(unsupUnlock.ok, false);
      assert.strictEqual(unsupUnlock.code, roleInt.BLOCKER.JOURNAL_VERSION_UNSUPPORTED);
      assert.deepStrictEqual(fs.readFileSync(coordEntry.journalPath), bytesBeforeUnsup);

      // 6f) R11-I5A ①③④：批准之后不经任何人工注入，正式路径自己把受控写手拉起来，
      // 每波写后按真实树复算，冻结后再走 D 私有盲测。B 群是干净项目，单独跑这一条。
      const pmB = spacesManager.getRuntime(spB.spaceId).leader.projectManager;
      const i5aApprove = (proposal, requestId) => pmB.approveRoleSplitPlan({
        planId: proposal.card.planId,
        revision: proposal.card.revision,
        expectedModeRevision: proposal.card.modeRevision,
        maxCalls: proposal.card.budget.maxCalls,
        requestId,
      });

      // R11-I5A2 ③：生产默认写手/盲测适配器从 workers 的适配器目录按 toolId 取，
      // 测试替身也走同一接口登记（不再有 global.__TEST_ROLE_SPLIT_* 后门）。
      const workersModule = require('../workers');
      assert.strictEqual(typeof workersModule.registerRoleSplitAdapter, 'function');
      const i5aCalls = [];
      let i5aSneaky = false;
      let i5aEchoModel = '';
      let i5aRequireB = false;
      let i5aReturnEdits = false;
      let i5aRequireExternalPkg = false;
      let i5aLastTesterPack = null;
      const i5aWriterReg = workersModule.registerRoleSplitAdapter({
        toolId: stubWriterToolId,
        kind: 'writer',
        model: 'qwen3-coder',
        family: 'alibaba',
        capabilities: ['projectWrite'],
        invoke: async ({ call, request }) => {
          i5aCalls.push({ call, phase: 'writer', toolId: request.toolId, sandboxDir: request.sandboxDir, baselineDir: request.baselineDir, taskId: request.task && request.task.taskId });
          // 按任务自己的批准写集落地：两件任务各写一个文件时才不会撞在同一份 a.js 上。
          const target = (request.task && Array.isArray(request.task.writes) && request.task.writes[0]) || 'a.js';
          const body = i5aRequireExternalPkg
            ? "const lp = require('left-pad');\nmodule.exports = lp;\n"
            : i5aRequireB
              ? "const b = require('./b');\nmodule.exports = b;\n"
              : (target === 'a.js'
                ? 'function value() { return "i5a-written"; }\nmodule.exports = value;\n'
                : target === 'b.js'
                  ? 'function value() { return "i5a-written-b"; }\nmodule.exports = value;\n'
                  : 'const freshLocal = "i5a-fresh";\n');
          if (!i5aReturnEdits) {
            fs.writeFileSync(path.join(request.sandboxDir, target), body);
          }
          if (i5aSneaky) fs.writeFileSync(path.join(request.sandboxDir, 'sneaky.js'), 'module.exports = "unreported";\n');
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              // 默认按请求模型回显；i5aEchoModel 用来伪造「实际跑的是别家模型」。
              model: i5aEchoModel || call.model,
              toolId: call.toolId,
              family: call.family,
            },
            response: { edits: i5aReturnEdits ? [{ path: target, content: body }] : [] },
          };
        },
      });
      assert.strictEqual(i5aWriterReg.ok, true, JSON.stringify(i5aWriterReg));
      // R11-I5A3 ③：盲测链路改成正式链（runBlindTesterPhase）——测试员收到的是只读接口包，
      // 回的是结构化提交（文件 + 验收 ID + 用例），由宿主落盘、复验归属。
      const i5aTesterFiles = (request) => {
        const acceptanceId = request.pack.acceptanceIds[0];
        const entry = (request.pack.publicEntries && request.pack.publicEntries[0])
          ? request.pack.publicEntries[0].specifier.replace(/^\.\//, '')
          : 'a.js';
        const name = 'w1-exported';
        const source = [
          "const { test } = require('node:test');",
          "const assert = require('node:assert');",
          `const target = require('../${entry}');`,
          `test('${name}', () => { assert.ok(target !== undefined); });`,
          '',
        ].join('\n');
        return [{
          path: request.pack.allowedTestPaths[0],
          source,
          acceptanceId,
          cases: [{ id: 'c1', name, acceptanceId }],
        }];
      };
      let i5aPassed = true;
      const i5aTesterReg = workersModule.registerRoleSplitAdapter({
        toolId: testerToolId,
        kind: 'tester',
        model: 'kimi-k2',
        family: 'host',
        capabilities: ['tester_text_channel'],
        invoke: async ({ call, request }) => {
          i5aLastTesterPack = request && request.pack ? request.pack : null;
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: call.model,
              toolId: call.toolId,
              family: call.family,
            },
            response: {
              channel: 'tester_text_channel',
              toolId: testerToolId,
              passed: i5aPassed !== false,
              files: i5aPassed === false ? [] : i5aTesterFiles(request),
            },
          };
        },
      });
      assert.strictEqual(i5aTesterReg.ok, true, JSON.stringify(i5aTesterReg));
      // R11-I5B ②：F 合成后要接异厂分段复核，夹具把两件复核适配器也登记成真实接口的替身。
      const i5aReviewerIds = ['cli-reviewer:kiro', 'cli-reviewer:codebuddy'];
      for (const reviewerId of i5aReviewerIds) {
        const regReviewer = workersModule.registerRoleSplitAdapter({
          toolId: reviewerId,
          kind: 'reviewer',
          model: 'reviewer-model',
          family: 'host',
          capabilities: ['review'],
          invoke: async ({ call }) => ({
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: call.model,
              toolId: call.toolId,
              family: call.family,
              adapterId: reviewerId,
            },
            response: { verdict: 'pass', summary: '分段复核通过' },
          }),
        });
        assert.strictEqual(regReviewer.ok, true, JSON.stringify(regReviewer));
      }

      // 写手偷改批准写集之外的文件：真实差异必须报出来（不信自报 edits）。
      i5aSneaky = true;
      const sneakyPropose = pmB.proposeRoleSplit({
        goal: 'I5A2 写手偷改',
        tasks: [{ taskId: 'w9', writes: ['a.js'] }],
        requestId: 'g2-i5a2-propose-sneaky',
      });
      assert.strictEqual(sneakyPropose.ok, true, JSON.stringify(sneakyPropose));
      const sneakyApprove = i5aApprove(sneakyPropose, 'g2-i5a2-approve-sneaky');
      assert.strictEqual(sneakyApprove.ok, true, JSON.stringify(sneakyApprove));
      await waitUntil(() => pmB.getRoleSplitRunState(sneakyApprove.claimId)?.settled === true);
      const sneakyRun = pmB.getRoleSplitRunState(sneakyApprove.claimId);
      assert.strictEqual(sneakyRun.status, 'failed', JSON.stringify(sneakyRun));
      assert.strictEqual(sneakyRun.code, 'WRITE_NOT_APPROVED', JSON.stringify(sneakyRun));
      i5aSneaky = false;

      i5aCalls.length = 0;
      const i5aPropose = pmB.proposeRoleSplit({
        goal: 'I5A 生产执行链路',
        tasks: [{ taskId: 'w1', writes: ['a.js'] }],
        requestId: 'g2-i5a-propose-1',
      });
      assert.strictEqual(i5aPropose.ok, true, JSON.stringify(i5aPropose));
      const i5aApproveRes = i5aApprove(i5aPropose, 'g2-i5a-approve-1');
      assert.strictEqual(i5aApproveRes.ok, true, JSON.stringify(i5aApproveRes));
      assert.strictEqual(i5aApproveRes.dispatch.started, true);
      await waitUntil(() => pmB.getRoleSplitRunState(i5aApproveRes.claimId)?.settled === true);
      const i5aRun = pmB.getRoleSplitRunState(i5aApproveRes.claimId);
      assert.strictEqual(i5aRun.status, 'merge-card-staged', JSON.stringify(i5aRun));
      assert.strictEqual(i5aRun.code, null, JSON.stringify(i5aRun));
      assert.deepStrictEqual(i5aRun.waves, [['w1']]);
      assert.strictEqual(i5aRun.blindTest.channel, 'tester_text_channel');
      assert.strictEqual(i5aRun.blindTest.toolId, testerToolId);
      assert.deepStrictEqual(i5aRun.blindTest.phase.submitted, ['tests/acceptance.test.js']);
      assert.strictEqual(i5aCalls.length, 1, '一件任务只许调一次写手');
      assert.strictEqual(i5aCalls[0].phase, 'writer');
      assert.strictEqual(i5aCalls[0].call.toolId, i5aPropose.card.vendorSelection.writers[0].toolId);
      assert.ok(i5aCalls[0].call.treeHash && i5aCalls[0].call.treeHash.length === 64, '回显必须带私有副本树哈希');
      assert.notStrictEqual(i5aCalls[0].sandboxDir, projB, '写手只能写 C2 私有副本，不能直接写老板项目');
      assert.strictEqual(fs.readFileSync(path.join(i5aCalls[0].sandboxDir, 'a.js'), 'utf8'), 'function value() { return "i5a-written"; }\nmodule.exports = value;\n');
      assert.strictEqual(fs.readFileSync(path.join(projB, 'a.js'), 'utf8'), 'function value() { return "b-a"; }\nmodule.exports = value;\n',
        'D 私有盲测之前老板项目一个字节都不许动');
      assert.ok(i5aRun.attribution === null && i5aRun.deltaCard === null, '干净一波不该产生差额卡或归因');
      // R11-I5A3（P2-4/M9）：成功路径也必须把租约收掉，不能只收失败路径。
      const okLedger = JSON.parse(fs.readFileSync(path.join(i5aRun.runRoot, 'leases.json'), 'utf8'));
      const okLeases = Object.values(okLedger.leases || {});
      assert.deepStrictEqual(okLeases.filter((lease) => lease.state === 'active'), [], '写手成功收工后租约必须已关闭');
      // 成功路径要带冻结树哈希收租约；靠 finally 兜底关掉（frozenHash 为空）不算收工。
      assert.deepStrictEqual(
        okLeases.filter((lease) => lease.state === 'closed' && !lease.frozenHash),
        [],
        '成功路径必须带着冻结树哈希关租约，不能靠早退兜底'
      );
      // R11-I5A3（P2-2/M8）：冻结归属只认写手的真实改动；交换基线/候选会把 b.js 记成改动，这里立刻变红。
      assert.ok(Array.isArray(i5aRun.frozenPaths), JSON.stringify(i5aRun.frozenPaths));
      assert.ok(i5aRun.frozenPaths.includes('a.js'), JSON.stringify(i5aRun.frozenPaths));
      assert.deepStrictEqual(
        i5aRun.frozenPaths.filter((rel) => rel === 'b.js' || rel === 'test.js'),
        [],
        '没被写过的基线文件不许进冻结归属'
      );

      // 6h) R11-I5B2 ①：批准程序自动生成的合并卡后，新增/修改必须真的写进项目目录。
      // 这里删掉发布替身，走生产发布执行器（锁内复验 + 真实快照 + publishOnce），然后直接读 projB 的字节。
      const i5aPublishPlanId = i5aApproveRes.card.planId;
      const i5aBOriginal = fs.readFileSync(path.join(projB, 'a.js'), 'utf8');
      const i5aMaterials = pmB.getRoleSplitPublishMaterials(i5aPublishPlanId);
      assert.ok(i5aMaterials, '合并卡暂存后必须留有可发布的材料（冻结树/闸门/复核证据）');
      delete global.__TEST_ROLE_SPLIT_APPLY__;
      const rolePublishHostModule = require('../project/role-publish-host');
      const i5aPBinding = pmB.getRoleSplitBinding();
      assert.strictEqual(i5aPBinding.realPath, fs.realpathSync(projB));
      const realApply = async ({ mergeCard, mergeReceipt }) => rolePublishHostModule.executeProductionPublish({
        binding: i5aPBinding,
        coordinator: i5aMaterials.coordinator || pmB.getRoleSplitCoordinator().coordinator,
        mergeCard,
        mergeReceipt,
        frozen: i5aMaterials.frozen,
        gateResult: i5aMaterials.gateResult,
        releaseEvidence: i5aMaterials.testEvidence,
        backupBaseDir: i5aMaterials.backupBaseDir,
        runId: `i5b2-publish-${mergeCard.mergeCardId}`,
        round: mergeCard.mergeCardVersion || 1,
      });
      realApply.production = true;
      const i5aMergeRes = await pmB.approveRoleSplitMerge(
        {
          mergeCardId: i5aMaterials.mergeCard.mergeCardId,
          mergeCardVersion: i5aMaterials.mergeCard.mergeCardVersion,
          approvedSensitiveOps: [],
          requestId: 'i5b2-real-publish',
        },
        undefined,
        realApply
      );
      assert.strictEqual(i5aMergeRes && i5aMergeRes.ok, true, JSON.stringify(i5aMergeRes));
      const publishedA = fs.readFileSync(path.join(projB, 'a.js'), 'utf8');
      assert.ok(
        publishedA.includes('i5a-written'),
        `发布后 projB/a.js 必须是合并树里的字节，实际：${JSON.stringify(publishedA)}`
      );
      assert.strictEqual(pmB.getRoleSplitState().pendingMergeCard, null, '发布完成后不许还挂着合并卡');
      // 发布已经真的落盘了，后面的用例仍要用原始 projB 当基线，这里还回去。
      fs.writeFileSync(path.join(projB, 'a.js'), i5aBOriginal, 'utf8');
      fs.rmSync(path.join(projB, 'tests'), { recursive: true, force: true });

      // 6g) R11-I5A ⑥⑦（P3-1）：抽掉唯一一件通道工具后，出卡必须直接拒，
      // 且原因一路带到项目管理器返回值（真入口，不是替身控制器）。
      const baseAdmission = global.__TEST_ROLE_SPLIT_ADMISSION__;
      const registryBytesBackup = fs.readFileSync(registryPath, 'utf8');
      const registryDoc = JSON.parse(registryBytesBackup);
      delete registryDoc.adapters[testerToolId];
      fs.writeFileSync(registryPath, JSON.stringify(registryDoc, null, 2), 'utf8');
      global.__TEST_ROLE_SPLIT_ADMISSION__ = () => {
        const cfg = baseAdmission();
        const installed = { ...cfg.installedAdapters };
        delete installed[testerToolId];
        return {
          ...cfg,
          installedAdapters: installed,
          requiredAdapters: cfg.requiredAdapters.filter((item) => item.toolId !== testerToolId),
        };
      };
      const noChannelPropose = pmB.proposeRoleSplit({
        goal: 'I5A 没有盲测通道',
        tasks: [{ taskId: 'n1', writes: ['a.js'] }],
        requestId: 'g2-i5a-nochannel',
      });
      assert.strictEqual(noChannelPropose.ok, false, JSON.stringify(noChannelPropose));
      assert.strictEqual(noChannelPropose.code, 'CLASSIFICATION_INCOMPLETE', JSON.stringify(noChannelPropose));
      assert.strictEqual(noChannelPropose.causeCode, 'SELECTION_ROLE_CAPABILITY_MISSING', JSON.stringify(noChannelPropose));
      assert.strictEqual(noChannelPropose.causeReason, 'TESTER_CHANNEL_MISSING', JSON.stringify(noChannelPropose));
      assert.strictEqual(pmB.getRoleSplitState().pendingPlanCard, null, '没有通道时一张卡都不许出');
      globals_restore: {
        fs.writeFileSync(registryPath, registryBytesBackup, 'utf8');
        global.__TEST_ROLE_SPLIT_ADMISSION__ = baseAdmission;
      }

      // 6h) R11-I5A3 ②（P2-1）：写手实际回显与批准选角不符 → 立刻停，不许记成 writers-done。
      i5aCalls.length = 0;
      i5aEchoModel = 'deepseek-chat';
      const echoPropose = pmB.proposeRoleSplit({
        goal: 'I5A3 回显冒充',
        tasks: [{ taskId: 'w2', writes: ['a.js'] }],
        requestId: 'g2-i5a3-propose-echo',
      });
      assert.strictEqual(echoPropose.ok, true, JSON.stringify(echoPropose));
      const echoApprove = i5aApprove(echoPropose, 'g2-i5a3-approve-echo');
      assert.strictEqual(echoApprove.ok, true, JSON.stringify(echoApprove));
      await waitUntil(() => pmB.getRoleSplitRunState(echoApprove.claimId)?.settled === true);
      const echoRun = pmB.getRoleSplitRunState(echoApprove.claimId);
      i5aEchoModel = '';
      assert.strictEqual(echoRun.status, 'failed', JSON.stringify(echoRun));
      assert.ok(
        ['UNKNOWN_VENDOR', 'VENDOR_FAMILY_MISMATCH', 'SELECTION_VENDOR_UNVERIFIED'].includes(echoRun.code),
        JSON.stringify(echoRun)
      );
      assert.strictEqual(echoRun.waves, null, '回显不符时一波都不许记成完成');

      // 6i) R11-I5A3 ④（P2-4）：失败的这一轮租约必须已经收掉，不能留着 active。
      const echoLedgerPath = path.join(echoRun.runRoot, 'leases.json');
      assert.strictEqual(fs.existsSync(echoLedgerPath), true, '执行轮必须落租约账本');
      const echoLedger = JSON.parse(fs.readFileSync(echoLedgerPath, 'utf8'));
      const liveLeases = Object.values(echoLedger.leases || {}).filter((lease) => lease.state === 'active');
      assert.deepStrictEqual(liveLeases, [], '失败早退必须收回租约');

      // 6j) R11-I5A3 ③（P2-3）：盲测 passed:false → 必须停，不许当成功。
      i5aCalls.length = 0;
      i5aPassed = false;
      const passedPropose = pmB.proposeRoleSplit({
        goal: 'I5A3 盲测不通过',
        tasks: [{ taskId: 'w3', writes: ['a.js'] }],
        requestId: 'g2-i5a3-propose-blind-false',
      });
      assert.strictEqual(passedPropose.ok, true, JSON.stringify(passedPropose));
      const passedApprove = i5aApprove(passedPropose, 'g2-i5a3-approve-blind-false');
      assert.strictEqual(passedApprove.ok, true, JSON.stringify(passedApprove));
      await waitUntil(() => pmB.getRoleSplitRunState(passedApprove.claimId)?.settled === true);
      const passedRun = pmB.getRoleSplitRunState(passedApprove.claimId);
      i5aPassed = true;
      assert.strictEqual(passedRun.status, 'failed', JSON.stringify(passedRun));
      assert.strictEqual(passedRun.code, 'TESTER_FAILED', JSON.stringify(passedRun));
      assert.strictEqual(passedRun.stage, 'blind', JSON.stringify(passedRun));

      // 6l) R11-I5AR 复核现场回归：两个同波、互不依赖、各写一个文件的任务，走生产路径批准后
      // 两个写手都必须被调用，不许再出现 ROLE_SPLIT_RUN_THREW（空基线图会让排波在
      // role-dependencies.js:607 的 keyOf 上直接崩掉），冻结归属也要同时认下两个文件。
      i5aCalls.length = 0;
      // 基线里两件模块都得真实存在，排波才认得出它们互不冲突、可以同波并行。
      fs.writeFileSync(path.join(projB, 'b.js'), 'function value() { return "b"; }\nmodule.exports = value;\n', 'utf8');
      const pairPropose = pmB.proposeRoleSplit({
        goal: 'I5A3 两个同波任务',
        tasks: [
          { taskId: 'p1', writes: ['a.js'] },
          { taskId: 'p2', writes: ['b.js'] },
        ],
        requestId: 'g2-i5a3-propose-pair',
      });
      assert.strictEqual(pairPropose.ok, true, JSON.stringify(pairPropose));
      const pairApprove = i5aApprove(pairPropose, 'g2-i5a3-approve-pair');
      assert.strictEqual(pairApprove.ok, true, JSON.stringify(pairApprove));
      assert.strictEqual(pairApprove.dispatch.started, true);
      await waitUntil(() => pmB.getRoleSplitRunState(pairApprove.claimId)?.settled === true);
      const pairRun = pmB.getRoleSplitRunState(pairApprove.claimId);
      assert.notStrictEqual(pairRun.code, 'ROLE_SPLIT_RUN_THREW', JSON.stringify(pairRun));
      assert.strictEqual(pairRun.status, 'merge-card-staged', JSON.stringify(pairRun));
      assert.strictEqual(pairRun.code, null, JSON.stringify(pairRun));
      assert.deepStrictEqual(pairRun.waves, [['p1', 'p2']], JSON.stringify(pairRun.waves));
      assert.strictEqual(i5aCalls.length, 2, `两件任务必须各调一次写手：${JSON.stringify(i5aCalls.map((c) => c.taskId))}`);
      assert.deepStrictEqual(i5aCalls.map((c) => c.taskId).sort(), ['p1', 'p2']);
      assert.notStrictEqual(i5aCalls[0].sandboxDir, i5aCalls[1].sandboxDir, '两件任务各有自己的私有副本');
      assert.deepStrictEqual(
        pairRun.frozenPaths.filter((rel) => rel === 'a.js' || rel === 'b.js'),
        ['a.js', 'b.js'],
        `冻结归属必须同时认下两个文件：${JSON.stringify(pairRun.frozenPaths)}`
      );
      assert.strictEqual(fs.readFileSync(path.join(projB, 'a.js'), 'utf8'), 'function value() { return "b-a"; }\nmodule.exports = value;\n',
        '两个写手也只能写私有副本，老板项目零修改');

      // 6k) R11-I5A3 ①（P2-2）→ R11-I5A12 协调口径更新：单任务波写手新加了对 B 模块的内部依赖边且无其他任务引用 → 协调类差额直接放行，不弹差额卡给老板（仍记录 addedEdges 与 coordinationEvents）。
      i5aCalls.length = 0;
      // 前面的合并/差额用例动过 projB 的树，这里把被依赖的 b.js 补回来再试新边。
      fs.writeFileSync(path.join(projB, 'b.js'), 'function value() { return "b"; }\nmodule.exports = value;\n', 'utf8');
      i5aRequireB = true;
      const edgePropose = pmB.proposeRoleSplit({
        goal: 'I5A3 单任务新边',
        tasks: [{ taskId: 'w4', writes: ['a.js'] }],
        requestId: 'g2-i5a3-propose-edge',
      });
      assert.strictEqual(edgePropose.ok, true, JSON.stringify(edgePropose));
      const edgeApprove = i5aApprove(edgePropose, 'g2-i5a3-approve-edge');
      assert.strictEqual(edgeApprove.ok, true, JSON.stringify(edgeApprove));
      await waitUntil(() => pmB.getRoleSplitRunState(edgeApprove.claimId)?.settled === true);
      const edgeRun = pmB.getRoleSplitRunState(edgeApprove.claimId);
      i5aRequireB = false;
      assert.strictEqual(edgeRun.status, 'merge-card-staged', JSON.stringify(edgeRun));
      assert.strictEqual(edgeRun.deltaCard, null, '无下游引用的协调类新边不再弹差额卡给老板');
      assert.ok(
        Array.isArray(edgeRun.coordinationEvents) && edgeRun.coordinationEvents.some((ev) => ev.type === 'pass-no-dependents'),
        JSON.stringify(edgeRun.coordinationEvents)
      );
      assert.deepStrictEqual(
        edgeRun.addedEdges.map((edge) => ({ from: edge.from, to: edge.to })),
        [{ from: 'a.js', to: 'b.js' }],
        JSON.stringify(edgeRun.addedEdges)
      );

      // 6l) R11-I5A4 端到端回归：租约真实操作类型（modify 既有文件）+ 合并冻结树与契约进盲测接口包 + 外部依赖触发差额卡
      i5aReturnEdits = true;
      i5aLastTesterPack = null;
      const editPropose = pmB.proposeRoleSplit({
        goal: 'I5A4 租约修改既有文件与合并树盲测契约',
        tasks: [
          {
            taskId: 'e1',
            writes: ['a.js'],
            contracts: [{ id: 'c-a', fromModule: 'mod:root', toModule: 'mod:root', signature: { exports: ['default'] } }],
          },
          { taskId: 'e2', writes: ['b.js'] },
        ],
        requestId: 'g2-i5a4-propose-edits',
      });
      assert.strictEqual(editPropose.ok, true, JSON.stringify(editPropose));
      const editApprove = i5aApprove(editPropose, 'g2-i5a4-approve-edits');
      assert.strictEqual(editApprove.ok, true, JSON.stringify(editApprove));
      await waitUntil(() => pmB.getRoleSplitRunState(editApprove.claimId)?.settled === true);
      const editRun = pmB.getRoleSplitRunState(editApprove.claimId);
      i5aReturnEdits = false;
      assert.strictEqual(editRun.status, 'merge-card-staged', `修改既有文件不得报 OPERATION_MISMATCH：${JSON.stringify(editRun)}`);
      assert.ok(i5aLastTesterPack, '盲测必须收到接口包');
      assert.ok(i5aLastTesterPack.contracts.some((c) => c.id === 'c-a'), `盲测接口包必须携带核准契约：${JSON.stringify(i5aLastTesterPack.contracts)}`);
      const pubSpecs = (i5aLastTesterPack.publicEntries || []).map((e) => e.specifier).sort();
      assert.deepStrictEqual(pubSpecs, ['./a.js', './b.js'], `合并冻结树必须包含全部写手改动：${JSON.stringify(pubSpecs)}`);

      // 6m) R11-I5A4 外部依赖回归：新增普通批准源文件 fresh.js 放行；新增未解析外部包 require('left-pad') 触发差额卡
      const freshPropose = pmB.proposeRoleSplit({
        goal: 'I5A4 普通新文件阳性对照',
        tasks: [{ taskId: 'f1', writes: ['fresh.js'] }],
        requestId: 'g2-i5a4-propose-fresh',
      });
      assert.strictEqual(freshPropose.ok, true, JSON.stringify(freshPropose));
      const freshApprove = i5aApprove(freshPropose, 'g2-i5a4-approve-fresh');
      assert.strictEqual(freshApprove.ok, true, JSON.stringify(freshApprove));
      await waitUntil(() => pmB.getRoleSplitRunState(freshApprove.claimId)?.settled === true);
      const freshRun = pmB.getRoleSplitRunState(freshApprove.claimId);
      assert.strictEqual(freshRun.status, 'merge-card-staged', `新增普通批准文件不得误报差额卡：${JSON.stringify(freshRun)}`);

      i5aRequireExternalPkg = true;
      const extPropose = pmB.proposeRoleSplit({
        goal: 'I5A4 新增未解析外部包',
        tasks: [{ taskId: 'ext1', writes: ['a.js'] }],
        requestId: 'g2-i5a4-propose-extpkg',
      });
      assert.strictEqual(extPropose.ok, true, JSON.stringify(extPropose));
      const extApprove = i5aApprove(extPropose, 'g2-i5a4-approve-extpkg');
      assert.strictEqual(extApprove.ok, true, JSON.stringify(extApprove));
      await waitUntil(() => pmB.getRoleSplitRunState(extApprove.claimId)?.settled === true);
      const extRun = pmB.getRoleSplitRunState(extApprove.claimId);
      i5aRequireExternalPkg = false;
      assert.strictEqual(extRun.status, 'awaiting-delta', `新增外部包必须停在 awaiting-delta：${JSON.stringify(extRun)}`);
      assert.strictEqual(extRun.code, 'DELTA_APPROVAL_REQUIRED');
      assert.ok(Array.isArray(extRun.addedUnresolvedPackages) && extRun.addedUnresolvedPackages.some((p) => p.specifier === 'left-pad'), JSON.stringify(extRun));

      // 6m) R11-I5B3 ④：recover 真实 IPC 必须用发布前快照把磁盘拉回去，不许拿中断后的字节当基线
      const snapshotMod = require('../project/snapshot');
      const i5b3Binding = pmB.getRoleSplitBinding();
      assert.ok(i5b3Binding && i5b3Binding.realPath, '恢复用例需要真实绑定');
      const i5b3BackupRoot = pmB.getRoleSplitBackupDir();
      assert.ok(i5b3BackupRoot, '宿主必须暴露快照根目录');
      const i5b3BeforeBytes = fs.readFileSync(path.join(projB, 'a.js'), 'utf8');
      const i5b3Snap = snapshotMod.createSnapshot(i5b3Binding, {
        backupBaseDir: i5b3BackupRoot,
        runId: 'i5b3-recover',
        round: 1,
        tag: 'i5b3-pre-publish',
      });
      assert.strictEqual(i5b3Snap.ok, true, JSON.stringify(i5b3Snap));
      const i5b3Snapshot = i5b3Snap.snapshot;
      const i5b3BeforeHash = i5b3Snapshot.entries['a.js'] && i5b3Snapshot.entries['a.js'].sha256;
      const i5b3Interrupted = 'module.exports = "i5b3-interrupted";\n';
      fs.writeFileSync(path.join(projB, 'a.js'), i5b3Interrupted, 'utf8');
      const i5b3AfterHash = crypto.createHash('sha256').update(i5b3Interrupted, 'utf8').digest('hex');
      const i5b3Key = 'role-i5b3-recover';
      const i5b3Coord = pmB.getRoleSplitCoordinator();
      assert.ok(i5b3Coord && i5b3Coord.coordinator && i5b3Coord.coordinator.journal, '恢复用例需要发布日志');
      i5b3Coord.coordinator.journal.begin({
        key: i5b3Key,
        baselineTreeHash: i5b3Snapshot.treeHash,
        finalTreeHash: i5b3Snapshot.treeHash,
        ops: [{ op: 'modify', relPath: 'a.js', beforeHash: i5b3BeforeHash, afterHash: i5b3AfterHash }],
        snapshotRef: {
          snapshotId: i5b3Snapshot.snapshotId,
          runId: i5b3Snapshot.runId,
          round: i5b3Snapshot.round,
          projectId: i5b3Snapshot.projectId,
          realPath: i5b3Binding.realPath,
          dev: i5b3Binding.dev ?? null,
          ino: i5b3Binding.ino ?? null,
          publishKey: i5b3Key,
          snapshotTreeHash: i5b3Snapshot.treeHash,
        },
        intentTracking: true,
      });
      i5b3Coord.coordinator.journal.recordOpIntent({
        key: i5b3Key, index: 0, op: 'modify', relPath: 'a.js', beforeHash: i5b3BeforeHash, afterHash: i5b3AfterHash,
      });
      // recover 走真实 IPC：先切到 B 群（recover 只作用于当前绑定的项目群），再回 A 群。
      spacesManager.selectSpace(spB.spaceId);
      const rtBRecover = spacesManager.getRuntime(spB.spaceId);
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spB.spaceId)} && groupInitialized === true`));
      await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spB.spaceId)} && stateLoaded === true && currentLeaderSessionId === ${JSON.stringify(rtBRecover.leader.getSessionId())}`));
      const scopeMainB = await wc.executeJavaScript(`currentScope('group')`);
      const i5b3Recover = await wc.executeJavaScript(`window.api.roleSplitRecover(${JSON.stringify({
        scope: scopeMainB, reason: 'i5b3-recover-ipc', requestId: 'g2-i5b3-recover',
      })})`);
      // R11-I5BF ④（保守兜底，原「IPC 恢复成功」期望在此按新口径改动）：
      // 程序不再自动写回，只如实报失败 + 受影响文件 + 备份位置，日志保持 applying。
      assert.strictEqual(i5b3Recover.ok, false, `recover IPC 必须如实报失败：${JSON.stringify(i5b3Recover)}`);
      assert.strictEqual(i5b3Recover.code, 'RECOVER_REQUIRES_OWNER', JSON.stringify(i5b3Recover));
      assert.ok(Array.isArray(i5b3Recover.affectedFiles) && i5b3Recover.affectedFiles.includes('a.js'), JSON.stringify(i5b3Recover));
      assert.ok(typeof i5b3Recover.backupBaseDir === 'string' && i5b3Recover.backupBaseDir.length > 0, JSON.stringify(i5b3Recover));
      assert.strictEqual(fs.readFileSync(path.join(projB, 'a.js'), 'utf8'), i5b3Interrupted,
        'recover IPC 不得自动写回：中断后的字节必须原样保留');
      const i5b3Rec = i5b3Coord.coordinator.journal.latest(i5b3Key);
      assert.strictEqual(i5b3Rec.phase, 'applying', `日志必须保持 applying 待核实：${JSON.stringify(i5b3Rec.phase)}`);
      fs.writeFileSync(path.join(projB, 'a.js'), i5b3BeforeBytes, 'utf8');
      spacesManager.selectSpace(spA.spaceId);
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)} && groupInitialized === true`));
      await waitUntil(() => lwc.executeJavaScript(`currentSpaceId === ${JSON.stringify(spA.spaceId)} && stateLoaded === true && currentLeaderSessionId === ${JSON.stringify(rtA.leader.getSessionId())}`));

      // 8) 适配器版本变化与报告篡改立即拒派
      scopeLeaderA2 = await lwc.executeJavaScript(`currentScope()`);
      liveCliVersion = '2.2.0';
      const verMismatch = await lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
        scope: scopeLeaderA2, goal: '适配器升级后', requestId: 'g2-bad-ver',
      })})`);
      assert.strictEqual(verMismatch.ok, false, JSON.stringify(verMismatch));
      assert.strictEqual(verMismatch.code, roleAdm.ADMISSION_ERRORS.ADAPTER_VERSION_MISMATCH, JSON.stringify(verMismatch));

      liveCliVersion = '2.1.0';
      fs.writeFileSync(reportPath, '# 被篡改的报告\n', 'utf8');
      const reportMismatch = await lwc.executeJavaScript(`window.leaderApi.roleSplitPropose(${JSON.stringify({
        scope: scopeLeaderA2, goal: '报告被篡改后', requestId: 'g2-bad-rep',
      })})`);
      assert.strictEqual(reportMismatch.ok, false);
      assert.strictEqual(reportMismatch.code, roleAdm.ADMISSION_ERRORS.ACCEPTANCE_REPORT_HASH_MISMATCH);
    } finally {
      delete global.__TEST_SPACE_AUTONOMY_V2__;
      delete global.__TEST_ROLE_SPLIT_ADMISSION__;
      delete global.__TEST_ROLE_SPLIT_APPLY__;
      const workersCleanup = require('../workers');
      workersCleanup.unregisterRoleSplitAdapter(stubWriterToolId);
      workersCleanup.unregisterRoleSplitAdapter(testerToolId);
      workersCleanup.unregisterRoleSplitAdapter('cli-reviewer:kiro');
      workersCleanup.unregisterRoleSplitAdapter('cli-reviewer:codebuddy');
      for (const spId of [spA?.spaceId, spB?.spaceId].filter(Boolean)) {
        try { spacesManager.getRuntime(spId)?.leader?.closeMemberStores?.(); } catch (_) {}
      }
      spacesManager.selectSpace('casual');
      await waitUntil(() => wc.executeJavaScript(`currentSpaceId === 'casual'`));
      if (lWin && !lWin.isDestroyed()) {
        lWin.close();
        await waitUntil(() => BrowserWindow.getAllWindows().length === 1);
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
  cleanup();
  app.exit(failed ? 1 : 0);
});

// 看门狗：卡死也要退出来（含 R7-G / R8-D 真实 Codex 写手用例）
setTimeout(() => {
  console.log('TIMEOUT: 集成测试超时未跑完');
  cleanup();
  app.exit(1);
}, process.env.RUN_REAL_CODEX === '1' ? 300000 : 180000);

// 启动假服务 → 配好测试 key（只走环境变量，不写 .env）→ 加载真 main.js
server.listen(0, '127.0.0.1', () => {
  const base = 'http://127.0.0.1:' + server.address().port;
  const url = base + '/chat/completions';
  delete process.env.DEEPSEEK_API_KEY;
  process.env.MOONSHOT_API_KEY = 'integration-test-key';
  process.env.DEEPSEEK_BASE_URL = url;
  process.env.MOONSHOT_BASE_URL = url;
  process.env.OPENAI_BASE_URL = url;
  process.env.GEMINI_BASE_URL = url;
  process.env.GEMINI_INTERACTIONS_URL = base + '/interactions';
  process.env.DOUBAO_BASE_URL = url;
  // 隔离本机 .env：集成测试只认测试进程环境变量，避免本机 .env 新增真实 key 影响缺 key 回退与 unavailable 断言（不读写 .env）
  const envMod = require('../providers/env');
  global.__TEST_ORIG_ENV_GET__ = envMod.get.bind(envMod);
  global.__TEST_SAVED_ZHIPU_KEY__ = process.env.ZHIPU_API_KEY || '';
  envMod.get = (envName) => {
    if (testingConfigOnlyKey && envName === 'DEEPSEEK_API_KEY') return configOnlyDshKey;
    const v = process.env[envName];
    return typeof v === 'string' && v.trim() ? v.trim() : '';
  };
  envMod.hasKey = (envName) => Boolean(envMod.get(envName));
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.DOUBAO_API_KEY;
  delete process.env.ZHIPU_API_KEY;
  // 隔离 Codex CLI：测试环境不探真实本机 codex，让负责人确定性走 GPT CLI 不可用 → DeepSeek Pro 回退路径
  process.env.CODEX_BIN = '/nonexistent/codex-bin';
  // GPT 走 API 模式：让下面的「缺 key 回退 / 500 回退」断言继续对着假 HTTP 服务跑；
  // CLI 路径（真实 codex）由单元测试用假 codex 脚本覆盖，这里不打真接口。
  process.env.OPENAI_TRANSPORT = 'api';
  // R9-W4 离线确定性 TUN 注入：确保集成测试全程零真实 DNS 探测，并可切换 clean / fake_ip 测试 IPC 契约
  const { createTrustGate } = require('../workers/sandbox/tun-detect');
  const r9TunState = { fakeIp: false, dnsServer: '198.18.0.2', ip: '192.168.1.10' };
  global.__TEST_R9_TUN_NET__ = {
    set(next) { Object.assign(r9TunState, next); },
  };
  global.__TEST_QODER_WRITER_OPTIONS__ = {
    tunTrustGate: createTrustGate({
      resolve4: async (host) => {
        if (r9TunState.fakeIp) return ['198.18.0.42'];
        if (host.endsWith('.invalid')) {
          const err = new Error('NXDOMAIN');
          err.code = 'ENOTFOUND';
          throw err;
        }
        return ['93.184.216.34'];
      },
      networkInterfaces: () => ({
        en0: [{ address: r9TunState.ip, netmask: '255.255.255.0', family: 'IPv4', internal: false }],
        ...(r9TunState.fakeIp ? { utun3: [{ address: '198.18.0.1', netmask: '255.255.255.255', family: 'IPv4', internal: false }] } : {}),
      }),
      dnsServers: () => [r9TunState.dnsServer],
      platform: () => 'darwin',
    }),
  };
  require('../main.js');
});
