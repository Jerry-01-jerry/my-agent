require('./_isolate-env');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createLeader } = require('../leader');
const { createGroupChat } = require('../group-chat');
const { createSpacesManager } = require('../project/spaces');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}:`, err && err.stack ? err.stack : err);
  }
}

function makeStubProviders(calledLog) {
  const mk = (id, label) => ({
    id,
    label,
    DEFAULT_MODEL: `${id}-stub`,
    async chat(messages) {
      calledLog.push(id);
      return {
        ok: true,
        message: {
          role: 'assistant',
          content: JSON.stringify({
            schemaVersion: 1,
            title: `${label} 计划`,
            tasks: [
              {
                id: 'T1',
                title: '示例任务',
                providerId: id === 'kimi' ? 'kimi' : 'deepseek',
                instruction: '执行示例',
                kind: 'code',
                capability: 'text',
                dependsOn: [],
              },
            ],
          }),
        },
      };
    },
    async projectChat(messages) {
      return this.chat(messages);
    },
  });
  return {
    deepseek: mk('deepseek', 'DeepSeek'),
    kimi: mk('kimi', 'Kimi'),
    doubao: mk('doubao', '豆包'),
    zhipu: mk('zhipu', '智谱 GLM'),
    qwen: mk('qwen', '千问'),
    gemini: mk('gemini', 'Gemini'),
    minimax: mk('minimax', 'MiniMax'),
    openai: {
      id: 'openai',
      label: 'GPT',
      getCliAvailability: async () => ({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' }),
      chat: async () => ({ ok: false, error: 'CLI_NOT_FOUND' }),
      chatCli: async () => ({ ok: false, error: 'CLI_NOT_FOUND' }),
    },
  };
}

async function main() {
  console.log('X9 项目经理随便选测试');

  await test('只配 DeepSeek 和 Kimi 时，默认 auto 选 DeepSeek，切到 Kimi 后下次由 Kimi 回复', async () => {
    const called = [];
    const provs = makeStubProviders(called);
    const readySet = new Set(['deepseek', 'kimi']);
    const gc = createGroupChat({
      providerIds: ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'],
      getProvider: (id) => provs[id] || null,
      availabilityOf: async (id) => ({ authKind: id === 'openai' ? 'cli' : 'apiKey', available: readySet.has(id) }),
      getProviderStatus: async () =>
        ['deepseek', 'kimi', 'doubao', 'gemini', 'openai'].map((id) => ({
          id,
          label: provs[id].label,
          authKind: id === 'openai' ? 'cli' : 'apiKey',
          availability: readySet.has(id) ? 'ready' : 'unavailable',
          hasKey: readySet.has(id),
        })),
    });

    const leader = createLeader({
      groupChat: gc,
      providerIds: ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'],
      getProvider: (id) => provs[id] || null,
      availabilityOf: async (id) => ({ authKind: id === 'openai' ? 'cli' : 'apiKey', available: readySet.has(id) }),
      getProviderStatus: async () =>
        ['deepseek', 'kimi', 'doubao', 'gemini', 'openai'].map((id) => ({
          id,
          label: provs[id].label,
          authKind: id === 'openai' ? 'cli' : 'apiKey',
          availability: readySet.has(id) ? 'ready' : 'unavailable',
          hasKey: readySet.has(id),
        })),
    });

    const r1 = await leader.propose({ text: '帮我写个计算器小工具', skipFolderSearch: true });
    assert.strictEqual(r1.ok, true, `首次起草应成功: ${r1.detail}`);
    assert.strictEqual(r1.leaderRuntime.providerId, 'deepseek', '默认应优先 DeepSeek');
    assert.strictEqual(called[0], 'deepseek');

    const sw = leader.setSelectedLeaderProvider('kimi');
    assert.strictEqual(sw.ok, true);

    const r2 = await leader.propose({ text: '加上键盘快捷键', skipFolderSearch: true });
    assert.strictEqual(r2.ok, true, `切到 Kimi 后起草应成功: ${r2.detail}`);
    assert.strictEqual(r2.leaderRuntime.providerId, 'kimi', '切换后应由 Kimi 回复');
    assert.strictEqual(called[1], 'kimi');
  });

  await test('getLeaderProviderStatus 把 API 放前面、Codex CLI 标外部软件放最后，且预览默认 DeepSeek', async () => {
    const called = [];
    const provs = makeStubProviders(called);
    const readySet = new Set(['deepseek', 'kimi']);
    const gc = createGroupChat({
      getProvider: (id) => provs[id] || null,
      availabilityOf: async (id) => ({ authKind: id === 'openai' ? 'cli' : 'apiKey', available: readySet.has(id) }),
    });
    const leader = createLeader({
      groupChat: gc,
      providerIds: ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'],
      getProvider: (id) => provs[id] || null,
      availabilityOf: async (id) => ({ authKind: id === 'openai' ? 'cli' : 'apiKey', available: readySet.has(id) }),
      getProviderStatus: async () =>
        ['deepseek', 'kimi', 'doubao', 'gemini', 'openai'].map((id) => ({
          id,
          label: provs[id].label,
          authKind: id === 'openai' ? 'cli' : 'apiKey',
          availability: readySet.has(id) ? 'ready' : 'unavailable',
          hasKey: readySet.has(id),
        })),
    });

    const st = await leader.getLeaderProviderStatus();
    assert.ok(Array.isArray(st.leaderProviders) && st.leaderProviders.length >= 2);
    const last = st.leaderProviders[st.leaderProviders.length - 1];
    assert.strictEqual(last.id, 'openai', 'Codex CLI 必须排在最后');
    assert.ok(last.label.includes('外部软件'), 'Codex CLI 必须标明外部软件');
    assert.strictEqual(st.leaderProviders[0].id, 'deepseek', 'DeepSeek 应排第一位');
    assert.strictEqual(st.defaultPreview.providerId, 'deepseek', 'defaultPreview 应为 DeepSeek');
  });

  await test('全局默认 defaultLeader=kimi 时，auto 模式默认走 Kimi', async () => {
    const called = [];
    const provs = makeStubProviders(called);
    const readySet = new Set(['deepseek', 'kimi']);
    const gc = createGroupChat({
      getProvider: (id) => provs[id] || null,
      availabilityOf: async (id) => ({ authKind: 'apiKey', available: readySet.has(id) }),
    });
    const leader = createLeader({
      groupChat: gc,
      getDefaultLeader: () => 'kimi',
      getProvider: (id) => provs[id] || null,
      availabilityOf: async (id) => ({ authKind: 'apiKey', available: readySet.has(id) }),
      getProviderStatus: async () =>
        ['deepseek', 'kimi'].map((id) => ({
          id,
          label: provs[id].label,
          authKind: 'apiKey',
          availability: 'ready',
          hasKey: true,
        })),
    });

    const r = await leader.propose({ text: '做个倒计时页面', skipFolderSearch: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.leaderRuntime.providerId, 'kimi');
    assert.strictEqual(called[0], 'kimi');
  });

  await test('spacesManager 支持将项目经理切换为智谱、千问和自定义服务 minimax', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x9-spaces-'));
    const projDir = path.join(tmpDir, 'demo-proj');
    fs.mkdirSync(projDir, { recursive: true });
    const provs = makeStubProviders([]);
    const sm = createSpacesManager({
      userDataDir: path.join(tmpDir, 'userdata'),
      providerIds: ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'],
      isValidLeaderProvider: (id) => id === 'auto' || Boolean(provs[id]),
      createGroupChat,
      createLeader,
      runtimeDeps: {
        getProvider: (id) => provs[id] || null,
        isValidLeaderProvider: (id) => id === 'auto' || Boolean(provs[id]),
        availabilityOf: async (id) => ({ authKind: 'apiKey', available: Boolean(provs[id]) }),
      },
    });
    const created = sm.createSpace({ rawDir: projDir, name: 'X9 Demo' });
    assert.strictEqual(created.ok, true, created.detail);
    for (const id of ['zhipu', 'qwen', 'minimax', 'kimi']) {
      const res = sm.setSpaceLeader({ spaceId: created.spaceId, providerId: id });
      assert.strictEqual(res.ok, true, `切换 ${id} 应成功: ${res.detail}`);
      assert.strictEqual(res.leaderBinding.providerId, id);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await test('前端包含动态项目经理选择器、主群点击切换弹层与设置页动态默认项', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const inlineJs = fs.readFileSync(path.join(__dirname, '..', 'ui', 'leader-inline.js'), 'utf8');
    const shellJs = fs.readFileSync(path.join(__dirname, '..', 'ui', 'shell.js'), 'utf8');
    const settingsJs = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings', 'settings.js'), 'utf8');

    assert.ok(html.includes('buildLeaderPickerOptions'), 'index.html 应包含 buildLeaderPickerOptions');
    assert.ok(html.includes('未配 key'), 'index.html 应标注未配 key');
    assert.ok(html.includes('外部软件'), 'index.html 应标注外部软件');
    assert.ok(inlineJs.includes('openLeaderPickerPopover'), 'leader-inline.js 应绑定点击头像/名字切换');
    assert.ok(shellJs.includes('openLeaderPickerPopover'), 'shell.js 应提供 openLeaderPickerPopover');
    assert.ok(settingsJs.includes('renderDefaultLeaderSelect'), 'settings.js 应动态渲染默认项目经理');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
