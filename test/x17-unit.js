'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isDocumentPath,
  requestedDocument,
  requestedPageCount,
  verifyDocuments,
} = require('../project/document-delivery');
const { captureChanges } = require('../project/feature-lines');
const {
  buildToolsForRun,
  createSandboxToolExecutor,
  runApiWriterLoop,
} = require('../workers/api-writer');
const { createProjectManager } = require('../project/run');
const { createWorkerRegistry } = require('../workers');
const { buildPptxBuffer } = require('../toolbox/pptx');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function runX17Tests(test) {
  console.log('— X17：项目真跑慢/失败/成员群里说话/临时脚本隔离/未配 key 隐藏 —');

  await test('X17 #56：document-delivery 识别文档需求、页数并校验真 PPTX/损坏文件/页数不足', async () => {
    const pptSpec = requestedDocument('帮我做一份 6 页的团队介绍 PPT');
    assert.ok(pptSpec);
    assert.equal(pptSpec.kind, 'presentation');
    assert.equal(pptSpec.pages, 6);
    assert.equal(isDocumentPath(pptSpec, 'team-intro.pptx'), true);
    assert.equal(isDocumentPath(pptSpec, 'verify-slides.js'), false);

    assert.equal(requestedPageCount('制作两页入学说明会 PPT'), 2);
    assert.equal(requestedPageCount('做一份 10 页汇报'), 10);
    assert.equal(requestedDocument('帮我写一个 Node.js Express 后端服务'), null);

    const dir = makeTempDir('my-agent-x17-doc-');
    try {
      const okPpt = path.join(dir, 'team-intro.pptx');
      const okRes = buildPptxBuffer({
        title: '团队介绍',
        slides: Array.from({ length: 6 }, (_, i) => ({
          title: `第 ${i + 1} 页`,
          bullets: [`核心亮点 ${i + 1}`, `团队分工 ${i + 1}`],
        })),
      });
      fs.writeFileSync(okPpt, Buffer.isBuffer(okRes) ? okRes : okRes.buffer);
      const passRes = verifyDocuments({ realPath: dir }, ['team-intro.pptx'], pptSpec);
      assert.equal(passRes.ran, true);
      assert.equal(passRes.passed, true);
      assert.equal(passRes.exitCode, 0);

      // 页数不够 → 失败
      const shortPpt = path.join(dir, 'short.pptx');
      const shortResObj = buildPptxBuffer({
        title: '两页版',
        slides: [
          { title: '第一页', bullets: ['内容 A'] },
          { title: '第二页', bullets: ['内容 B'] },
        ],
      });
      fs.writeFileSync(shortPpt, Buffer.isBuffer(shortResObj) ? shortResObj : shortResObj.buffer);
      const shortRes = verifyDocuments({ realPath: dir }, ['short.pptx'], pptSpec);
      assert.equal(shortRes.passed, false);
      assert.match(shortRes.steps[0].stderr, /6 页/);

      // 非 PK 损坏文件 → 失败
      fs.writeFileSync(path.join(dir, 'broken.pptx'), 'not-a-zip-file');
      const brokenRes = verifyDocuments({ realPath: dir }, ['broken.pptx'], pptSpec);
      assert.equal(brokenRes.passed, false);
      assert.match(brokenRes.steps[0].stderr, /文件格式不正确/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('X17 #56：文档交付模式在 runApiWriterLoop 剔除 run_command/todo_write，并拒绝幻觉调用 run_command', async () => {
    const dir = makeTempDir('my-agent-x17-doc-exec-');
    try {
      let seenTools = null;
      const stubProvider = {
        id: 'deepseek',
        DEFAULT_MODEL: 'deepseek-v4-pro',
        supportsToolCalls: true,
        projectChat: async (_messages, opts) => {
          seenTools = (opts.tools || []).map(t => t.function.name);
          return {
            ok: true,
            observedModel: 'deepseek-v4-pro',
            message: { content: '文档已生成。' },
            usage: { inputTokens: 40, outputTokens: 10 },
          };
        },
      };
      const loopRes = await runApiWriterLoop({
        providerId: 'deepseek',
        provider: stubProvider,
        hostConfig: { apiKey: 'stub-ds-key', model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        allowedPaths: ['team-intro.pptx'],
        documentDelivery: true,
        task: { title: '做 PPT', instruction: '生成 team-intro.pptx' },
      });
      assert.equal(loopRes.ok, true, JSON.stringify(loopRes));
      assert.ok(Array.isArray(seenTools));
      assert.equal(seenTools.includes('run_command'), false, '文档模式不应暴露 run_command');
      assert.equal(seenTools.includes('todo_write'), false, '文档模式不应暴露 todo_write');
      assert.equal(seenTools.includes('read_file'), true);

      const exec = createSandboxToolExecutor({
        sandboxRealPath: dir,
        allowedPaths: ['team-intro.pptx'],
        documentDelivery: true,
        forceUnsandboxed: true,
      });
      const blocked = await exec.executeTool('run_command', { command: 'node -e "console.log(1)"' });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error, 'DOCUMENT_HOST_CHECK');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('X17 #56：代码模式下同一 run_command 连续失败 3 次给换做法提示，第 4 次停机 WRITER_SPIN_DETECTED', async () => {
    const dir = makeTempDir('my-agent-x17-spin-');
    try {
      const exec = createSandboxToolExecutor({
        sandboxRealPath: dir,
        allowedPaths: ['.'],
        documentDelivery: false,
        forceUnsandboxed: true,
        spawnFn: () => {
          const EventEmitter = require('node:events');
          const proc = new EventEmitter();
          proc.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
          proc.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
          proc.kill = () => {};
          process.nextTick(() => {
            proc.stderr.emit('data', 'synthetic failure\n');
            proc.emit('close', 1, null);
          });
          return proc;
        },
      });

      const r1 = await exec.executeTool('run_command', { command: 'node nonexistent.js' });
      assert.equal(r1.ok, false);
      assert.equal(r1.hint, undefined);

      const r2 = await exec.executeTool('run_command', { command: 'node nonexistent.js' });
      assert.equal(r2.ok, false);
      assert.equal(r2.hint, undefined);

      const r3 = await exec.executeTool('run_command', { command: 'node nonexistent.js' });
      assert.equal(r3.ok, false);
      assert.match(String(r3.hint || ''), /连续失败 3 次/);

      const r4 = await exec.executeTool('run_command', { command: 'node nonexistent.js' });
      assert.equal(r4.ok, false);
      assert.equal(r4.error, 'REPEATED_COMMAND_FAILURE');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('X17 #60：captureChanges 带 publishOnly 时过滤工程师私写测试脚本，只交付目标文档', async () => {
    const before = makeTempDir('my-agent-x17-before-');
    const after = makeTempDir('my-agent-x17-after-');
    try {
      fs.writeFileSync(path.join(before, 'notes.txt'), '团队简介素材\n');
      fs.writeFileSync(path.join(after, 'notes.txt'), '团队简介素材\n');
      fs.writeFileSync(path.join(after, 'team-intro.pptx'), 'PK-fake-pptx-bytes');
      fs.writeFileSync(path.join(after, 'verify-slides.js'), 'console.log("temp test");\n');
      fs.writeFileSync(path.join(after, 'tmp-check.py'), 'print("temp")\n');

      const published = captureChanges(before, after, ['team-intro.pptx'], { publishOnly: ['team-intro.pptx'] });
      assert.deepEqual(published.map(c => c.path), ['team-intro.pptx']);
    } finally {
      fs.rmSync(before, { recursive: true, force: true });
      fs.rmSync(after, { recursive: true, force: true });
    }
  });

  await test('X17 #57 + #59 + #60 + Tail ①：默认选内置 API 工程师、排除美元计费 Gemini、群聊气泡与进度合并、Codex 超时由人民币内置工程师接手', async () => {
    const tmp = makeTempDir('my-agent-x17-pm-');
    const projectDir = path.join(tmp, '团队介绍项目');
    const dataDir = path.join(tmp, 'autonomy-data');
    const backupDir = path.join(tmp, 'backups');
    const lockDir = path.join(tmp, 'locks');
    for (const d of [projectDir, dataDir, backupDir, lockDir]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(projectDir, '团队资料.txt'), '我们是一支 5 人的全栈与 AI 工程团队。\n');

    const logs = [];
    const replaced = [];
    const appendLog = (entry) => {
      const rec = { id: 'log-' + (logs.length + 1), ...entry };
      logs.push(rec);
      return rec;
    };
    const replaceLog = (id, patch) => {
      const found = logs.find(e => e.id === id);
      assert.ok(found, 'replaceLog target must exist: ' + id);
      Object.assign(found, patch);
      replaced.push({ id, patch });
      return found;
    };

    const modelReply = (model, content, extra = {}) => ({
      ok: true,
      observedModel: model,
      message: { content, ...extra },
      usage: { inputTokens: 120, outputTokens: 40 },
    });

    let geminiCalls = 0;
    let dsWriterTurns = 0;
    const stubDeepseek = {
      id: 'deepseek',
      DEFAULT_MODEL: 'deepseek-v4-pro',
      supportsToolCalls: true,
      getProjectConfig: () => ({ key: 'stub-ds-key', model: 'deepseek-v4-pro' }),
      projectChat: async (messages, options) => {
        if (options.leaderMode) {
          return modelReply(options.model || 'deepseek-v4-pro', JSON.stringify({
            goal: '制作 6 页团队介绍 PPT',
            statusSummary: '已有团队资料。',
            acceptance: [{ id: 'A1', text: '交付 6 页 team-intro.pptx' }],
            testCommand: 'node --test dummy.test.js',
            roundPlan: {
              title: '团队介绍 PPT',
              tasks: [{
                id: 'T1',
                title: '制作 6 页团队介绍 PPT',
                // 故意让计划原始指派 openai（Codex CLI），验证 normalizeDesktopPlan 默认切回内置 API 工程师（Tail ①）
                providerId: 'openai',
                model: 'codex-cli',
                strength: 'default',
                selectionReason: '制作演示文稿',
                capability: 'projectWrite',
                writeScope: ['team-intro.pptx', 'verify-slides.js'],
                acceptanceIds: ['A1'],
                instruction: '根据团队资料制作 6 页 team-intro.pptx',
              }],
            },
          }));
        }
        // 内置工程师工具循环
        dsWriterTurns++;
        const toolNames = (options.tools || []).map(t => t.function.name);
        assert.equal(toolNames.includes('run_command'), false, '文档交付任务不得给工程师 run_command');
        if (dsWriterTurns === 1) {
          return modelReply(options.model || 'deepseek-v4-pro', '', {
            tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '团队资料.txt' }) } }],
          });
        }
        if (dsWriterTurns === 2) {
          return modelReply(options.model || 'deepseek-v4-pro', '', {
            tool_calls: [{
              id: 'tc-2',
              type: 'function',
              function: {
                name: 'create_pptx',
                arguments: JSON.stringify({
                  path: 'team-intro.pptx',
                  title: '团队介绍',
                  slides: Array.from({ length: 6 }, (_, i) => ({
                    title: `第 ${i + 1} 页`,
                    bullets: [`内容 ${i + 1}`],
                  })),
                }),
              },
            }],
          });
        }
        return modelReply(options.model || 'deepseek-v4-pro', '6 页团队介绍 PPT 已完成。');
      },
    };
    stubDeepseek.chat = stubDeepseek.projectChat;

    const stubDoubao = {
      id: 'doubao',
      DEFAULT_MODEL: 'doubao-seed-2-1-pro-260915',
      supportsToolCalls: true,
      getProjectConfig: () => ({ key: 'stub-doubao-key', model: 'doubao-seed-2-1-pro-260915' }),
      projectChat: async (messages, options) => {
        if (/审查整个功能/.test(messages[0].content)) {
          return modelReply(options.model, JSON.stringify({ findings: [], checked: ['A1'] }));
        }
        return modelReply(options.model, JSON.stringify({ verdict: 'approve', findings: [], reason: '6 页 PPT 结构完整' }));
      },
    };
    stubDoubao.chat = stubDoubao.projectChat;

    // 美元计费的 Gemini（usd_cent）：应被桌面项目预算准入排除，绝不进 rosterOptions 或替补队列
    const stubGemini = {
      id: 'gemini',
      DEFAULT_MODEL: 'gemini-3.8-flash',
      supportsToolCalls: true,
      getProjectConfig: () => ({ key: 'stub-gemini-key', model: 'gemini-3.8-flash' }),
      projectChat: async () => {
        geminiCalls++;
        return modelReply('gemini-3.8-flash', 'should-never-be-called');
      },
    };
    stubGemini.chat = stubGemini.projectChat;

    const providers = { deepseek: stubDeepseek, doubao: stubDoubao, gemini: stubGemini };
    const workerRegistry = createWorkerRegistry({});
    let codexStarts = 0;
    workerRegistry.getExecutor('openai').start = () => ({
      result: (async () => {
        codexStarts++;
        return { ok: false, error: 'TIMEOUT', detail: 'Codex 执行超时（>120 秒）' };
      })(),
    });

    const pm = createProjectManager({
      spaceId: 'spc-x17-test',
      groupChat: {
        acquireExternalRun: () => ({ ok: true, runId: 'run-x17-1', signal: new AbortController().signal, release: () => {} }),
        releaseExternalRun: () => {},
        isExternalRunActive: () => true,
        appendSystemMessage: () => {},
        postSystemNote: () => {},
      },
      autonomyEventsV2: true,
      desktopProjectWorkflow: true,
      autonomyDataDir: dataDir,
      memberDataDir: dataDir,
      backupBaseDir: backupDir,
      lockDir,
      workerRegistry,
      getProvider: id => providers[id] || null,
      getReviewerProvider: id => providers[id] || null,
      getHostConfigMap: () => ({
        deepseek: { apiKey: 'stub-ds-key', model: 'deepseek-v4-pro' },
        doubao: { apiKey: 'stub-doubao-key', model: 'doubao-seed-2-1-pro-260915' },
        gemini: { apiKey: 'stub-gemini-key', model: 'gemini-3.8-flash' },
      }),
      projectAvailabilityOf: async (id) => ({
        available: ['deepseek', 'doubao', 'gemini', 'openai'].includes(id),
      }),
      getProjectProviderStatus: async () => [
        { id: 'deepseek', availability: 'ready' },
        { id: 'doubao', availability: 'ready' },
        { id: 'gemini', availability: 'ready' },
        { id: 'openai', availability: 'ready' },
      ],
      getSpaceLeaderBinding: () => ({ providerId: 'deepseek' }),
      getConversationLog: () => logs,
      appendLog,
      replaceLog,
      onEvent: () => {},
    });

    try {
      const bound = pm.bindFolder(projectDir);
      assert.equal(bound.ok, true, JSON.stringify(bound));

      // 1) 出计划（文档需求「帮我做一份 6 页的团队介绍 PPT」）
      const drafted = await pm.proposeProject({
        text: '帮我做一份 6 页的团队介绍 PPT',
        ownerWords: '帮我做一份 6 页的团队介绍 PPT',
      });
      assert.equal(drafted.ok, true, JSON.stringify(drafted));
      const d = drafted.draft;
      assert.equal(d.documentWork, true, '应识别为文档类交付');
      assert.equal(d.testCommand, '', '文档类交付不应使用工程测试命令');
      assert.deepEqual(d.roundPlan.tasks[0].writeScope, ['team-intro.pptx'], '非文档脚本路径应被过滤');
      // Tail ①：默认不再指派 openai（Codex CLI），而是切到内置 API 工程师
      assert.notEqual(d.roundPlan.tasks[0].providerId, 'openai', '默认计划不得选用外部软件 Codex CLI');
      assert.notEqual(d.roundPlan.tasks[0].providerId, 'gemini', '美元计费 Gemini 不得被选为写手');
      // #57：rosterOptions 不含美元计费 Gemini，但包含可供老板显式选择的 openai
      const rosterIds = d.rosterOptions?.T1 || [];
      assert.equal(rosterIds.includes('gemini'), false, '美元计费 Gemini 不得进入可选阵容');
      assert.equal(rosterIds.includes('openai'), true, '外部 CLI 可由老板在计划卡手动选择');

      // 2) 老板显式在计划卡选 openai，测试 Codex 超时后由人民币内置工程师接手（不碰 Gemini）
      const dispatched = await pm.dispatchProject({
        planId: d.planId,
        revision: d.revision,
        rosterChanges: [{ taskId: 'T1', providerId: 'openai' }],
      });
      assert.equal(dispatched.ok, true, JSON.stringify(dispatched));

      // 等到合并审批卡出现
      for (let i = 0; i < 200; i++) {
        const st = pm.getState();
        if (st.activeRun?.pendingAction?.type === 'candidate_gate_approval' || st.lastRun?.status === 'failed') break;
        await new Promise(r => setTimeout(r, 25));
      }
      const beforeMerge = pm.getState();
      assert.equal(beforeMerge.activeRun?.pendingAction?.type, 'candidate_gate_approval', JSON.stringify(beforeMerge.lastRun || beforeMerge.activeRun));
      assert.equal(codexStarts, 1, '老板手动选的 Codex 应被启动一次');
      assert.equal(geminiCalls, 0, '美元计费 Gemini 绝不能被选作替补');

      // 批准合并
      const act = beforeMerge.activeRun.pendingAction;
      const resolved = await pm.resolveAction({
        requestId: act.requestId,
        runId: act.runId,
        round: act.round,
        revision: act.revision,
        decision: 'approve',
      });
      assert.equal(resolved.ok, true, JSON.stringify(resolved));
      for (let i = 0; i < 200; i++) {
        if (!pm.getState().activeRun && pm.getState().lastRun?.status === 'completed') break;
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(pm.getState().lastRun?.status, 'completed');

      // #60：老板文件夹里只多了 team-intro.pptx（加原有团队资料.txt），没有测试脚本
      const filesAfter = fs.readdirSync(projectDir).filter(f => f !== 'PROJECT.md').sort();
      assert.deepEqual(filesAfter, ['team-intro.pptx', '团队资料.txt']);

      // #59：群里有经理 @、接手、开工、完工、复核结论的 work_message 气泡
      const speeches = logs.filter(e => e.kind === 'work_message');
      assert.ok(speeches.some(e => /请负责/.test(e.text)), '经理应在群里 @ 派活');
      // X20 #70：项目经理自己接手时，群里只发工程师的接手回复。
      assert.ok(!speeches.some(e => /@DeepSeek，请接手|^我来接手/.test(e.text)), '经理自己接手时不再发第二句');
      const takeover = speeches.filter(e => /收到，我来接着做/.test(e.text));
      assert.deepEqual(takeover.map(e => [e.providerId, e.workRole]), [['deepseek', 'engineer']], '替补只回复一次');
      assert.ok(speeches.some(e => /已完成/.test(e.text)), '工程师完成后应在群里汇报');
      assert.ok(speeches.some(e => /我检查了/.test(e.text)), '复核员应在群里发复核结论');
    } finally {
      pm.closeMemberStores('spc-x17-test');
      try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch (_) {}
    }
  });

  await test('X17 #58 + #59 + Tail ②：前端过滤未配 key 成员、合并重复状态行 ×N、复核气泡不顶到首条消息上方', async () => {
    const shellSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'shell.js'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const inlineSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'leader-inline.js'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

    // #58：左侧列表、私聊行、更多弹窗、@ 弹窗、选项目经理下拉都过滤未配 key 成员
    assert.match(shellSrc, /function orderedGlobalEntries\([\s\S]*?\['ready', 'unknown'\]\.includes\(entry\.availability\)/);
    assert.match(shellSrc, /function renderMemberDmRows\([\s\S]*?providerAvailable\(leaderId\)[\s\S]*?av !== 'ready' && av !== 'unknown'/);
    assert.match(shellSrc, /function openAtMentionPopover\([\s\S]*?orderedGlobalEntries\(\)/);
    assert.match(htmlSrc, /function buildLeaderPickerOptions\([\s\S]*?return items\.filter\(item => item\.ready\)/);

    // #59：重复进度渲染 ×N + 主进程只拉实际参与成员进群
    assert.match(inlineSrc, /repeatCount > 1 \? ' ×' \+ entry\.repeatCount : ''/);
    assert.match(mainSrc, /const admitted = result\.admittedMemberIds \|\| \[\.\.\.\(actualPlan\?\.tasks \|\| \[\]\)\.map\(task => task\.providerId\)/);

    // Tail ②：v32-c4-bubbles 插到 delivery 之前或末尾，而不是 slot.firstChild 上方
    assert.match(inlineSrc, /slot\.insertBefore\(bWrap, delivery \|\| null\)/);
    assert.equal(inlineSrc.includes('slot.insertBefore(bWrap, slot.firstChild)'), false);
  });
}

module.exports = { runX17Tests };

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    await runX17Tests(async (name, fn) => {
      try {
        await fn();
        passed++;
        console.log('  ok  ' + name);
      } catch (err) {
        failed++;
        console.error('FAIL  ' + name + '\n      ' + (err && err.stack || err));
      }
    });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  })();
}
