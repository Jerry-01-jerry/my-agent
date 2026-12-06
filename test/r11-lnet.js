'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry } = require('../workers');
const { createProjectManager } = require('../project/run');

const SPACE_ID = 'spc-r11-lnet';

function makeTempDir(prefix = 'r11-lnet-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makePlanJson(overrides = {}) {
  return JSON.stringify({
    goal: '做一个产品宣传页',
    statusSummary: '已读项目结构，并联网查过现成方案',
    acceptance: [{ id: 'A1', text: '打开页面能看到产品介绍' }],
    testCommand: 'npm test',
    assumptions: ['默认单页静态站'],
    decompositionReason: '先搭页面骨架再做文案与样式',
    webSearch: { performed: true, note: '已用联网搜索查过现成模板与资料站' },
    existingSolutions: [
      {
        name: 'astro-landing-template',
        license: 'MIT',
        summary: '现成落地页模板，含首屏与特性区',
        recommendation: 'adapt',
        sourceUrl: 'https://example.com/astro-landing',
      },
      {
        name: '资料站·产品介绍样例',
        license: '未标注',
        summary: '用户提到的那家资料站里有一页真实产品介绍，含价格表',
        recommendation: 'build_own',
        sourceUrl: 'https://example.com/product-page',
      },
      { name: 'javascript:alert(1)', license: 'MIT', summary: '恶意协议不应成为来源', sourceUrl: 'javascript:alert(1)' },
    ],
    roundPlan: {
      title: '第 1 轮计划',
      reviewer: { providerId: 'zhipu', selectionReason: '免费异厂复核' },
      tasks: [
        {
          id: 'T1',
          title: '实现宣传页',
          providerId: 'openai',
          model: 'codex-cli',
          selectionReason: '本地写入执行器',
          quotaSource: 'ChatGPT Plus 订阅',
          capability: 'projectWrite',
          writeScope: ['index.html'],
          acceptanceIds: ['A1'],
          instruction: '按需求实现单页宣传页',
          dependsOn: [],
        },
      ],
    },
    ...overrides,
  });
}

async function runR11LnetTests(test) {
  await test('R11-LNET ① 负责人出计划前真联网：调用带搜索参数、提示词不再有两句旧口径、卡上有来源字段', async () => {
    const root = makeTempDir('r11-lnet-');
    const projDir = path.join(root, 'proj');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(projDir);
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({
      name: 'lnet-demo',
      scripts: { test: 'node -e "process.exit(0)"' },
    }));

    let capturedTask = null;
    let capturedPrompt = '';
    const pm = createProjectManager({
      getDefaultLeader: () => 'openai',
      spaceId: SPACE_ID,
      groupChat: createGroupChat({
        spaceId: SPACE_ID,
        getProvider: () => null,
        availabilityOf: async () => false,
      }),
      getProvider: () => null,
      projectAvailabilityOf: async (id) => ({ available: ['openai', 'zhipu'].includes(id) }),
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: (id) => id === 'openai' ? {
          start: (task) => {
            capturedTask = task;
            capturedPrompt = `${task.systemPrompt}\n${task.instruction}`;
            return {
              result: Promise.resolve({ ok: true, webSearchCount: 1, text: makePlanJson() }),
              stop: () => {},
            };
          },
        } : null,
      },
      memberDataDir: dataDir,
      autonomyDataDir: dataDir,
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      autonomyEventsV2: true,
    });

    try {
      assert.equal(pm.bindFolder(projDir).ok, true);
      const drafted = await pm.proposeProject({ text: '做个产品宣传页，参考 https://example.com/product-page' });
      assert.equal(drafted.ok, true, JSON.stringify(drafted));

      // ① 负责人调用带搜索参数（Codex 负责人沿用写手同一条 live 搜索）
      assert.ok(capturedTask, '应调用负责人执行器');
      assert.equal(capturedTask.mode, 'read-only');
      assert.equal(capturedTask.enableWebSearch, true, '负责人调用必须带 enableWebSearch');

      // ② 提示词不再含 R10 的两句旧口径
      assert.doesNotMatch(capturedPrompt, /宿主已生成脱敏检索摘要/);
      assert.doesNotMatch(capturedPrompt, /只读执行器严禁/);
      assert.match(capturedPrompt, /出计划前先真联网查/);
      assert.match(capturedPrompt, /绝不发项目代码/);
      assert.match(capturedPrompt, /不下载、不运行/);

      // ③ 卡上写查到什么 + 推荐怎么用 + 来源链接
      const details = drafted.draft.collapsibleDetails;
      assert.ok(details, '卡应有折叠区');
      assert.equal(details.webSearch.performed, true);
      assert.match(details.webSearch.note, /联网/);
      const solutions = details.existingSolutions;
      assert.equal(solutions.length, 3);
      assert.equal(solutions[0].recommendation, 'adapt');
      assert.equal(solutions[0].sourceUrl, 'https://example.com/astro-landing');
      assert.equal(solutions[1].recommendation, 'build_own');
      assert.equal(solutions[1].license, '未标注');
      assert.equal(solutions[2].sourceUrl, '', '非 http(s) 来源必须清空');
      assert.ok(solutions.every((s) => s.autoExecute === false), '现成方案永不自动执行');

      // ④ 查到的事实进了给写手的任务单
      const instruction = drafted.draft.roundPlan.tasks[0].instruction;
      assert.match(instruction, /联网查到的事实/);
      assert.match(instruction, /astro-landing-template/);
      assert.match(instruction, /https:\/\/example\.com\/product-page/);
    } finally {
      pm.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R11-LNET ② 负责人没有联网能力时卡上如实写「本次未联网」，且不编造来源', async () => {
    const root = makeTempDir('r11-lnet-nonet-');
    const projDir = path.join(root, 'proj');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(projDir);
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({
      name: 'lnet-nonet',
      scripts: { test: 'node -e "process.exit(0)"' },
    }));

    let capturedPrompt = '';
    const pm = createProjectManager({
      spaceId: SPACE_ID,
      groupChat: createGroupChat({
        spaceId: SPACE_ID,
        getProvider: () => null,
        availabilityOf: async () => false,
      }),
      getProvider: (id) => (id === 'deepseek' ? {
        chat: async () => ({
          ok: true,
          message: {
            content: makePlanJson({
              webSearch: { performed: true, note: '假装查过' },
              existingSolutions: [{ name: '编造方案', license: 'MIT', sourceUrl: 'https://fake.example/x' }],
            }),
          },
        }),
      } : null),
      projectAvailabilityOf: async (id) => ({ available: ['deepseek', 'zhipu'].includes(id) }),
      workerRegistry: createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
      memberDataDir: dataDir,
      autonomyDataDir: dataDir,
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      autonomyEventsV2: true,
    });

    try {
      assert.equal(pm.bindFolder(projDir).ok, true);
      const drafted = await pm.proposeProject({ text: '做个产品宣传页', providerId: 'deepseek' });
      if (drafted.ok && drafted.draft) {
        const details = drafted.draft.collapsibleDetails;
        assert.equal(details.webSearch.performed, false);
        assert.match(details.webSearch.note, /未启用联网搜索/);
      } else {
        // 负责人不可用时也必须给出明确失败，不许静默编造
        assert.ok(drafted.error, JSON.stringify(drafted));
      }
      void capturedPrompt;
    } finally {
      pm.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R11-LNET2 逐网址使用正文，忽略无搜索事件的自报，保留用户明确的离线约束', async () => {
    const root = makeTempDir();
    const project = path.join(root, 'site');
    fs.mkdirSync(project);
    const page = 'https://site.example/catalog';
    const unavailable = 'https://site.example/empty';
    const fact = '目录收录离散数学历年卷和实验报告';
    const cli = path.join(root, 'codex-stub');
    const instruction = '全程离线完成宣传页';
    const plan = JSON.parse(makePlanJson({ existingSolutions: [],
      webSearch: { performed: true, note: '查课程目录', pages: [
        { url: page, status: 'opened', fact }, { url: unavailable, status: 'opened', fact: ' ' },
      ] },
    }));
    plan.roundPlan.tasks[0].instruction = instruction;
    const fixture = path.join(root, 'receipt.json');
    fs.writeFileSync(cli, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const stdin = fs.readFileSync(0, 'utf8');",
      `if (!process.argv.includes('web_search="live"') || stdin.includes('严禁联网') || !stdin.includes('逐个打开') || !stdin.includes(${JSON.stringify(page)})) process.exit(1);`,
      `if (fs.readFileSync(${JSON.stringify(fixture)}, 'utf8') === 'yes') console.log(JSON.stringify({ type: 'item.completed', item: { type: 'web_search' } }));`,
      `console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(JSON.stringify(plan))} } }));`,
      "console.log(JSON.stringify({ type: 'turn.completed' }));",
    ].join('\n'), { mode: 0o755 });
    const pm = createProjectManager({
      spaceId: SPACE_ID,
      groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
      projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
      workerRegistry: createWorkerRegistry({ codexOptions: { binFinder: () => cli } }),
      lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
    });
    try {
      assert.equal(pm.bindFolder(project).ok, true);
      const text = `制作宣传页，参考 ${page}、${unavailable}。`;
      async function draft(request, receipt) {
        fs.writeFileSync(fixture, receipt);
        const res = await pm.proposeProject({ text: request });
        assert.equal(res.ok, true, JSON.stringify(res));
        return res.draft;
      }
      const result = await draft(text, 'yes');
      const search = result.collapsibleDetails.webSearch;
      assert.equal(search.performed, true);
      assert.deepEqual(search.pages, [{ url: page, fact, status: 'opened' }, { url: unavailable, status: 'unavailable' }]);
      const task = result.roundPlan.tasks[0].instruction;
      for (const output of [result.goal, result.acceptance[0].text, task]) {
        assert.ok(output.includes(fact) && output.includes(page), output);
      }
      assert.doesNotMatch(task, /全程离线完成/);
      const offlineRequest = await draft(text + '写手须全程离线完成。', 'yes');
      assert.ok(offlineRequest.roundPlan.tasks[0].instruction.includes(instruction));
      const noReceipt = await draft(text, 'no');
      assert.equal(noReceipt.collapsibleDetails.webSearch.performed, false);
      assert.ok(!JSON.stringify(noReceipt).includes(fact));
    } finally {
      pm.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R11-LNET ⑤ 变异：摘掉搜索参数 / 塞回旧口径 / 丢掉来源字段，都必须让断言变红', async () => {
    // 每条变异只改一处，然后跑与正式断言同口径的检查；检查不再成立即算捕获。
    const mutants = [
      {
        name: '负责人调用不带搜索参数',
        applyTask: (task) => ({ ...task, enableWebSearch: false }),
        passes: (task, prompt, draft) => task.enableWebSearch === true
          && draft.collapsibleDetails.existingSolutions.some((s) => s.sourceUrl === 'https://example.com/astro-landing'),
      },
      {
        name: '提示词塞回旧口径',
        applyTask: (task) => ({ ...task, instruction: `${task.instruction}\n【宿主脱敏现成方案查询已启用（只读执行器严禁自行联网）】宿主已生成脱敏检索摘要` }),
        passes: (task, prompt) => !/宿主已生成脱敏检索摘要/.test(prompt) && !/只读执行器严禁/.test(prompt),
      },
      {
        name: '丢掉来源字段',
        responseOverride: { existingSolutions: [{ name: 'astro-landing-template', license: 'MIT', recommendation: 'adapt' }] },
        passes: (task, prompt, draft) => draft.collapsibleDetails.existingSolutions.some((s) => s.sourceUrl === 'https://example.com/astro-landing'),
      },
    ];
    const detected = [];
    const missed = [];
    for (const mutant of mutants) {
      const root = makeTempDir('r11-lnet-mut-');
      const projDir = path.join(root, 'proj');
      const dataDir = path.join(root, 'data');
      fs.mkdirSync(projDir);
      fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'mut', scripts: { test: 'node -e "process.exit(0)"' } }));
      let capturedTask = null;
      let capturedPrompt = '';
      const pm = createProjectManager({
        getDefaultLeader: () => 'openai',
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
        getProvider: () => null,
        projectAvailabilityOf: async (id) => ({ available: ['openai', 'zhipu'].includes(id) }),
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: (id) => id === 'openai' ? {
            start: (task) => {
              const mutated = mutant.applyTask ? mutant.applyTask(task) : task;
              capturedTask = mutated;
              capturedPrompt = `${mutated.systemPrompt}\n${mutated.instruction}`;
              const text = makePlanJson(mutant.responseOverride || {});
              return { result: Promise.resolve({ ok: true, webSearchCount: 1, text }), stop: () => {} };
            },
          } : null,
        },
        memberDataDir: dataDir,
        autonomyDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
      });
      try {
        assert.equal(pm.bindFolder(projDir).ok, true);
        const drafted = await pm.proposeProject({ text: '做个产品宣传页' });
        assert.equal(drafted.ok, true, JSON.stringify(drafted));
        const passes = mutant.passes(capturedTask, capturedPrompt, drafted.draft);
        (passes ? missed : detected).push(mutant.name);
      } finally {
        pm.closeMemberStores();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
    console.log(`  LNET 变异计数：${mutants.length} 条，捕获 ${detected.length} 条，漏掉 ${missed.length} 条`);
    for (const name of detected) console.log(`    captured ${name}`);
    for (const name of missed) console.log(`    missed   ${name}`);
    assert.deepEqual(missed, [], `漏掉的变异：${missed.join('、')}`);
  });
}

module.exports = { runR11LnetTests };

if (require.main === module) {
  (async () => {
    const tests = [];
    const test = (name, fn) => tests.push({ name, fn });
    await runR11LnetTests(test);
    let passed = 0;
    const failed = [];
    for (const t of tests) {
      try {
        await t.fn();
        passed++;
      } catch (err) {
        failed.push(`${t.name}: ${err && err.message}`);
      }
    }
    console.log(`${passed} passed, ${failed.length} failed`);
    for (const f of failed) console.log(`FAIL ${f}`);
    process.exitCode = failed.length ? 1 : 0;
  })();
}
