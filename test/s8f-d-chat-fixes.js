'use strict';
// S8F-D 回归测试：
// 1. P1-2：无环境变量、仅 safeStorage 有 key 时可用性检测与发送（DeepSeek / OpenAI 桩模型）
// 2. P1-2：safeStorage 优先于环境变量/.env 兜底，删除 safeStorage 后自动回退环境变量
// 3. P1-2：与主应用共用 ~/.my-agent/secrets.enc.json（任一边保存，另一边立即读到）
// 4. P1-4：renderer → IPC → service 完整切厂商回归（DeepSeek → Kimi 后请求 model 不再是 deepseek-flash）
// 5. P1-4：service 侧跨厂商模型不兼容兜底（历史残留 providerId=kimi, model=deepseek-flash 时自动重置）
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createSecretStore } = require('../providers/secret-store');
const {
  createChatService,
  getSharedSecretsPath,
  isModelCompatibleWithProvider,
} = require('../apps/chat/service');
const { registerChatIpc } = require('../apps/chat/main');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-s8fd-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    });
}

// 模拟 Electron safeStorage：加前缀并按字节取反，确保磁盘上绝不出现明文 key
function createMockSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => {
      const raw = Buffer.from(`SAFE:${String(plain)}`, 'utf8');
      return Buffer.from(raw.map((b) => b ^ 0x5a));
    },
    decryptString: (buf) => {
      const decoded = Buffer.from(Buffer.from(buf).map((b) => b ^ 0x5a)).toString('utf8');
      if (!decoded.startsWith('SAFE:')) throw new Error('corrupt ciphertext');
      return decoded.slice(5);
    },
  };
}

function makeSseResponse(chunks, modelName) {
  const encoder = new TextEncoder();
  const lines = chunks.map((delta, idx) =>
    `data: ${JSON.stringify({
      model: modelName,
      choices: [{ index: 0, delta: { content: delta }, finish_reason: idx === chunks.length - 1 ? 'stop' : null }],
    })}\n\n`
  );
  lines.push(`data: ${JSON.stringify({ model: modelName, choices: [], usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } })}\n\n`);
  lines.push('data: [DONE]\n\n');

  async function* bodyGen() {
    for (const line of lines) yield encoder.encode(line);
  }

  return {
    ok: true,
    status: 200,
    headers: new Map([['content-type', 'text/event-stream; charset=utf-8']]),
    body: bodyGen(),
  };
}

// 构造最小 DOM 桩，用于在 vm 中真实执行 apps/chat/renderer.js
function createMiniDom() {
  const byId = new Map();
  function makeEl(tag = 'div', id = '') {
    const classes = new Set();
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      value: '',
      textContent: '',
      innerHTML: '',
      title: '',
      disabled: false,
      scrollTop: 0,
      scrollHeight: 0,
      dataset: {},
      children: [],
      style: {
        height: '',
        setProperty() {},
      },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => {
          if (force === undefined) {
            if (classes.has(n)) classes.delete(n);
            else classes.add(n);
          } else if (force) classes.add(n);
          else classes.delete(n);
        },
        contains: (n) => classes.has(n),
      },
      setAttribute() {},
      focus() {},
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, ev = {}) {
        const list = listeners.get(type) || [];
        for (const fn of list) fn(ev);
      },
      querySelector() { return makeEl('button'); },
      querySelectorAll() { return []; },
      closest() { return null; },
    };
    if (id) byId.set(id, el);
    return el;
  }

  const ids = [
    'btnToggleSide', 'btnNewChat', 'searchInput', 'convCount', 'convList',
    'readyCount', 'btnSettings', 'chatTitle', 'chatSub', 'modelBar',
    'msgsScroll', 'msgCol', 'errBanner', 'errText', 'errOpenAccounts', 'errClose',
    'msgInput', 'activeModelHint', 'btnSend', 'settingsModal',
    'tabAccounts', 'tabGeneral', 'paneAccounts', 'paneGeneral',
    'acctFeedback', 'acctList', 'sysPromptInput',
    'btnCloseSettings', 'btnCancelSettings', 'btnSaveSettings',
  ];
  for (const id of ids) makeEl('div', id);

  const document = {
    body: makeEl('body'),
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeEl(tag),
  };
  return { document, byId };
}

const tests = [
  {
    name: '1. P1-2：无环境变量、仅 safeStorage 有 key 时，可用性就绪且桩模型发送成功（DeepSeek & OpenAI）',
    fn: async () => {
      await withTempDir(async (dir) => {
        assert.equal(process.env.DEEPSEEK_API_KEY, undefined);
        assert.equal(process.env.OPENAI_API_KEY, undefined);

        const secretsFile = path.join(dir, 'secrets.enc.json');
        const safeStorage = createMockSafeStorage();
        const secretStore = createSecretStore({ storePath: secretsFile, safeStorageImpl: safeStorage });
        const service = createChatService({ dataDir: path.join(dir, 'chat'), secretStore });

        // 保存前全部不可用
        const beforeModels = await service.listModels();
        assert.equal(beforeModels.find((m) => m.id === 'deepseek').ready, false);

        // 贴入 DeepSeek 与 OpenAI 密钥到 safeStorage
        const dsKey = 'sk-deepseek-safestorage-9876';
        const oaKey = 'sk-proj-openai-safestorage-4321';
        const setDs = service.setKey({ providerId: 'deepseek', apiKey: dsKey });
        const setOa = service.setKey({ providerId: 'openai', apiKey: oaKey });
        assert.equal(setDs.ok, true);
        assert.equal(setDs.provider.masked, '••••9876');
        assert.equal(setDs.provider.encrypted, true);
        assert.equal(setOa.ok, true);
        assert.equal(setOa.provider.masked, '••••4321');

        // 磁盘文件密文不可包含明文 key，listKeys 绝不透出明文 key
        const rawDisk = fs.readFileSync(secretsFile, 'utf8');
        assert.equal(rawDisk.includes(dsKey), false, '磁盘密文不应包含明文 DeepSeek key');
        assert.equal(rawDisk.includes(oaKey), false, '磁盘密文不应包含明文 OpenAI key');
        const listed = service.listKeys();
        assert.equal(JSON.stringify(listed).includes(dsKey), false, 'listKeys 绝不可透出明文 key');
        assert.equal(listed.providers.find((p) => p.id === 'deepseek').masked, '••••9876');

        // 可用性检测应与发送口径一致
        const afterModels = await service.listModels();
        assert.equal(afterModels.find((m) => m.id === 'deepseek').ready, true);
        assert.equal(afterModels.find((m) => m.id === 'deepseek').keySource, 'safeStorage');
        assert.equal(afterModels.find((m) => m.id === 'openai').ready, true);
        assert.equal(afterModels.find((m) => m.id === 'kimi').ready, false);

        // DeepSeek 发送验证
        let capturedAuth = '';
        let capturedBody = null;
        const r1 = await service.sendMessage({
          providerId: 'deepseek',
          content: '无环境变量测试',
          fetchFn: async (_url, init) => {
            capturedAuth = init.headers.Authorization;
            capturedBody = JSON.parse(init.body);
            return makeSseResponse(['safeStorage ', '发送成功'], 'deepseek-v4.1-flash');
          },
        });
        assert.equal(r1.ok, true, r1.detail);
        assert.equal(capturedAuth, `Bearer ${dsKey}`);
        assert.equal(capturedBody.model, 'deepseek-flash');
        assert.equal(r1.message.content, 'safeStorage 发送成功');

        // OpenAI 直连 API 发送验证（无 OPENAI_API_KEY 环境变量、仅 safeStorage 有 key）
        let capturedOaAuth = '';
        let capturedOaUrl = '';
        const r2 = await service.sendMessage({
          providerId: 'openai',
          content: 'OpenAI safeStorage 测试',
          fetchFn: async (url, init) => {
            capturedOaUrl = url;
            capturedOaAuth = init.headers.Authorization;
            return makeSseResponse(['GPT ', 'OK'], 'gpt-5-mini');
          },
        });
        assert.equal(r2.ok, true, r2.detail);
        assert.equal(capturedOaUrl, 'https://api.openai.com/v1/chat/completions');
        assert.equal(capturedOaAuth, `Bearer ${oaKey}`);
        assert.equal(r2.message.content, 'GPT OK');
      });
    },
  },
  {
    name: '2. P1-2：safeStorage 优先于环境变量兜底，清除后自动回退环境变量',
    fn: async () => {
      await withTempDir(async (dir) => {
        const secretsFile = path.join(dir, 'secrets.enc.json');
        const safeStorage = createMockSafeStorage();
        const secretStore = createSecretStore({ storePath: secretsFile, safeStorageImpl: safeStorage });
        const service = createChatService({ dataDir: path.join(dir, 'chat'), secretStore });

        const envKey = 'sk-env-fallback-1111';
        const safeKey = 'sk-safe-priority-2222';
        process.env.DEEPSEEK_API_KEY = envKey;
        try {
          // 仅环境变量时：可用且使用 envKey
          let seenAuth = '';
          const rEnv = await service.sendMessage({
            providerId: 'deepseek',
            content: 'env 兜底',
            fetchFn: async (_u, init) => {
              seenAuth = init.headers.Authorization;
              return makeSseResponse(['env-ok'], 'deepseek-v4.1-flash');
            },
          });
          assert.equal(rEnv.ok, true);
          assert.equal(seenAuth, `Bearer ${envKey}`);

          // 写入 safeStorage 后：safeStorage 优先
          service.setKey({ providerId: 'deepseek', apiKey: safeKey });
          const rSafe = await service.sendMessage({
            providerId: 'deepseek',
            content: 'safeStorage 优先',
            fetchFn: async (_u, init) => {
              seenAuth = init.headers.Authorization;
              return makeSseResponse(['safe-ok'], 'deepseek-v4.1-flash');
            },
          });
          assert.equal(rSafe.ok, true);
          assert.equal(seenAuth, `Bearer ${safeKey}`);

          // 清除 safeStorage 后：自动回退到环境变量
          const del = service.deleteKey('deepseek');
          assert.equal(del.ok, true);
          assert.equal(del.source, 'env');
          const rBack = await service.sendMessage({
            providerId: 'deepseek',
            content: '回退 env',
            fetchFn: async (_u, init) => {
              seenAuth = init.headers.Authorization;
              return makeSseResponse(['back-ok'], 'deepseek-v4.1-flash');
            },
          });
          assert.equal(rBack.ok, true);
          assert.equal(seenAuth, `Bearer ${envKey}`);
        } finally {
          delete process.env.DEEPSEEK_API_KEY;
        }
      });
    },
  },
  {
    name: '3. P1-2：与主应用共用 ~/.my-agent/secrets.enc.json（任一边贴 key 两边都能用）',
    fn: async () => {
      const prevEnv = process.env.MY_AGENT_SECRETS_PATH;
      delete process.env.MY_AGENT_SECRETS_PATH;
      try {
        assert.equal(
          getSharedSecretsPath(),
          path.join(os.homedir(), '.my-agent', 'secrets.enc.json'),
          '默认共享密钥路径必须为 ~/.my-agent/secrets.enc.json'
        );
      } finally {
        if (prevEnv !== undefined) process.env.MY_AGENT_SECRETS_PATH = prevEnv;
      }

      await withTempDir(async (dir) => {
        const sharedFile = path.join(dir, '.my-agent', 'secrets.enc.json');
        const safeStorage = createMockSafeStorage();

        // 模拟主应用（B2）保存 Kimi 密钥
        const mainAppStore = createSecretStore({ storePath: sharedFile, safeStorageImpl: safeStorage });
        mainAppStore.setProviderKey({ providerId: 'kimi', apiKey: 'sk-kimi-from-main-5566' });

        // 聊天 App 指向同一份密钥文件，立即识别 Kimi 已就绪并能发送
        const chatStore = createSecretStore({ storePath: sharedFile, safeStorageImpl: safeStorage });
        const chatService = createChatService({ dataDir: path.join(dir, 'chat'), secretStore: chatStore });
        const models = await chatService.listModels();
        assert.equal(models.find((m) => m.id === 'kimi').ready, true);

        let kimiAuth = '';
        const res = await chatService.sendMessage({
          providerId: 'kimi',
          content: '主应用贴的 key 聊天直接用',
          fetchFn: async (_u, init) => {
            kimiAuth = init.headers.Authorization;
            return makeSseResponse(['互通成功'], 'kimi-k3.1-pro');
          },
        });
        assert.equal(res.ok, true, res.detail);
        assert.equal(kimiAuth, 'Bearer sk-kimi-from-main-5566');

        // 反向：聊天 App 贴 DeepSeek 密钥，主应用立即可读
        chatService.setKey({ providerId: 'deepseek', apiKey: 'sk-ds-from-chat-7788' });
        const mainRead = mainAppStore.getProviderCredential('deepseek');
        assert.ok(mainRead);
        assert.equal(mainRead.apiKey, 'sk-ds-from-chat-7788');
      });
    },
  },
  {
    name: '4. P1-4：走 renderer → IPC → service 切厂商回归测试（DeepSeek → Kimi 后 model 不再是 deepseek-flash）',
    fn: async () => {
      await withTempDir(async (dir) => {
        const secretsFile = path.join(dir, 'secrets.enc.json');
        const safeStorage = createMockSafeStorage();
        const secretStore = createSecretStore({ storePath: secretsFile, safeStorageImpl: safeStorage });
        secretStore.setProviderKey({ providerId: 'deepseek', apiKey: 'sk-ds-switch-1234' });
        secretStore.setProviderKey({ providerId: 'kimi', apiKey: 'sk-kimi-switch-5678' });

        const capturedCalls = [];
        const origFetch = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
          const body = JSON.parse(init.body);
          capturedCalls.push({ url, model: body.model, auth: init.headers.Authorization });
          const echoModel = String(url).includes('moonshot') ? 'kimi-k3.1-pro' : 'deepseek-v4.1-flash';
          return makeSseResponse(['收到'], echoModel);
        };

        try {
          const service = createChatService({ dataDir: path.join(dir, 'chat'), secretStore });
          const ipcHandlers = new Map();
          const ipcListeners = new Map();
          const mockIpcMain = { handle: (ch, fn) => ipcHandlers.set(ch, fn) };
          registerChatIpc(mockIpcMain, service);

          const mockEvent = {
            sender: {
              isDestroyed: () => false,
              send: (ch, payload) => {
                for (const fn of ipcListeners.get(ch) || []) fn(payload);
              },
            },
          };

          const chatApi = {
            listModels: () => ipcHandlers.get('chat:list-models')(mockEvent),
            listKeys: () => ipcHandlers.get('chat:list-keys')(mockEvent),
            setKey: (p) => ipcHandlers.get('chat:set-key')(mockEvent, p),
            deleteKey: (id) => ipcHandlers.get('chat:delete-key')(mockEvent, { providerId: id }),
            getKeyGuide: () => ipcHandlers.get('chat:get-key-guide')(mockEvent),
            listConversations: () => ipcHandlers.get('chat:list-conversations')(mockEvent),
            getConversation: (id) => ipcHandlers.get('chat:get-conversation')(mockEvent, id),
            createConversation: (opts) => ipcHandlers.get('chat:create-conversation')(mockEvent, opts),
            updateConversation: (id, patch) => ipcHandlers.get('chat:update-conversation')(mockEvent, { id, patch }),
            deleteConversation: (id) => ipcHandlers.get('chat:delete-conversation')(mockEvent, id),
            getSettings: () => ipcHandlers.get('chat:get-settings')(mockEvent),
            saveSettings: (p) => ipcHandlers.get('chat:save-settings')(mockEvent, p),
            sendMessage: (p) => ipcHandlers.get('chat:send')(mockEvent, p),
            cancelStream: (sid) => ipcHandlers.get('chat:cancel')(mockEvent, sid),
            onDelta: (fn) => {
              if (!ipcListeners.has('chat:delta')) ipcListeners.set('chat:delta', []);
              ipcListeners.get('chat:delta').push(fn);
              return () => {};
            },
            onDone: () => () => {},
            onError: () => () => {},
          };

          const { document, byId } = createMiniDom();
          const windowObj = { chatApi };
          const sandbox = {
            window: windowObj,
            document,
            navigator: {},
            Date,
            Math,
            Array,
            Object,
            String,
            Number,
            Boolean,
            Promise,
            JSON,
            encodeURIComponent,
            decodeURIComponent,
            setTimeout,
            clearTimeout,
            console,
          };
          const sharedMessageSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'chat-message.js'), 'utf8');
          vm.runInNewContext(sharedMessageSrc, sandbox, { filename: 'ui/chat-message.js' });
          const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'apps', 'chat', 'renderer.js'), 'utf8');
          vm.runInNewContext(rendererSrc, sandbox, { filename: 'apps/chat/renderer.js' });

          const hook = windowObj.__chatAppTestHook;
          assert.ok(hook, 'renderer.js 应暴露测试钩子');
          await hook.boot();

          // 第 1 轮：DeepSeek 发送
          byId.get('msgInput').value = '第一轮 DeepSeek 提问';
          await hook.sendCurrentInput();
          assert.equal(capturedCalls.length, 1);
          assert.equal(capturedCalls[0].model, 'deepseek-flash');
          assert.equal(hook.getState().currentConv.providerId, 'deepseek');
          assert.equal(hook.getState().currentConv.model, 'deepseek-flash');

          // 第 2 步：在界面点击切换到 Kimi（完整走 renderer.selectProvider → IPC chat:update-conversation → service）
          await hook.selectProvider('kimi');
          const afterSwitch = hook.getState().currentConv;
          assert.equal(afterSwitch.providerId, 'kimi');
          assert.equal(afterSwitch.model, 'kimi-k3.1-pro', '切厂商时必须同一步将 model 重置为新厂商默认模型');

          // 第 3 步：继续在同一会话发送，验证发往 Kimi 的 model 不再是 deepseek-flash
          byId.get('msgInput').value = '第二轮 Kimi 提问';
          await hook.sendCurrentInput();
          assert.equal(capturedCalls.length, 2);
          assert.notEqual(capturedCalls[1].model, 'deepseek-flash', '切换到 Kimi 后绝不可再请求 deepseek-flash');
          assert.equal(capturedCalls[1].model, 'kimi-k3.1-pro');
        } finally {
          globalThis.fetch = origFetch;
        }
      });
    },
  },
  {
    name: '5. P1-4：service 侧兜底（历史残留 providerId=kimi + model=deepseek-flash 及不传 model 的 updateConversation）',
    fn: async () => {
      assert.equal(isModelCompatibleWithProvider('kimi', 'deepseek-flash'), false);
      assert.equal(isModelCompatibleWithProvider('kimi', 'kimi-k3.1-pro'), true);
      assert.equal(isModelCompatibleWithProvider('deepseek', 'kimi-k3.1-pro'), false);
      assert.equal(isModelCompatibleWithProvider('deepseek', 'deepseek-flash'), true);

      await withTempDir(async (dir) => {
        const secretsFile = path.join(dir, 'secrets.enc.json');
        const secretStore = createSecretStore({ storePath: secretsFile, safeStorageImpl: createMockSafeStorage() });
        secretStore.setProviderKey({ providerId: 'kimi', apiKey: 'sk-kimi-guard-9999' });

        const service = createChatService({ dataDir: path.join(dir, 'chat'), secretStore });

        // 场景 A：updateConversation 只改 providerId 不传 model
        const convA = service.createConversation({ providerId: 'deepseek', model: 'deepseek-flash' });
        const updatedA = service.updateConversation(convA.id, { providerId: 'kimi' });
        assert.equal(updatedA.providerId, 'kimi');
        assert.equal(updatedA.model, 'kimi-k3.1-pro');

        // 场景 B：模拟升级前磁盘上已残留的错配会话（providerId=kimi, model=deepseek-flash）
        const convB = service.createConversation({ providerId: 'kimi', model: 'deepseek-flash' });
        let capturedModel = null;
        const res = await service.sendMessage({
          conversationId: convB.id,
          content: '检查 service 兜底',
          fetchFn: async (_u, init) => {
            capturedModel = JSON.parse(init.body).model;
            return makeSseResponse(['兜底正常'], 'kimi-k3.1-pro');
          },
        });
        assert.equal(res.ok, true, res.detail);
        assert.equal(capturedModel, 'kimi-k3.1-pro', 'service 侧必须拒绝复用不属于新厂商的旧模型');
        assert.equal(service.getConversation(convB.id).model, 'kimi-k3.1-pro');
      });
    },
  },
];

async function runAll() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL: ${t.name}`);
      console.error(err && err.stack ? err.stack : err);
    }
  }
  console.log(`${passed} passed, ${failed} failed`);
  return { passed, failed };
}

if (require.main === module) {
  runAll().then(({ failed }) => {
    process.exitCode = failed > 0 ? 1 : 0;
  });
}

module.exports = { runAll };
