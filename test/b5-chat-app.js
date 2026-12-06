'use strict';
// B5 独立聊天 App 专项测试：本机历史持久化、只用 providers/ 边界、多家模型切换、流式 onDelta、取消生成与 IPC 接线。
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createChatStore } = require('../apps/chat/store');
const { createChatService, VENDOR_META } = require('../apps/chat/service');
const { registerChatIpc } = require('../apps/chat/main');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-b5-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    });
}

// 构造符合 providers/chat-completions.js 的 SSE 流响应
function makeSseResponse(chunks, modelName = 'deepseek-v4.1-flash') {
  const encoder = new TextEncoder();
  const lines = chunks.map((delta, idx) =>
    `data: ${JSON.stringify({
      model: modelName,
      choices: [{ index: 0, delta: { content: delta }, finish_reason: idx === chunks.length - 1 ? 'stop' : null }],
    })}\n\n`
  );
  lines.push(`data: ${JSON.stringify({ model: modelName, choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`);
  lines.push('data: [DONE]\n\n');

  async function* bodyGen() {
    for (const line of lines) {
      yield encoder.encode(line);
    }
  }

  return {
    ok: true,
    status: 200,
    headers: new Map([['content-type', 'text/event-stream; charset=utf-8']]),
    body: bodyGen(),
  };
}

const tests = [
  {
    name: '1. 架构边界：apps/chat/ 只使用 providers/，不依赖 workers/ 或 project/',
    fn: async () => {
      const chatDir = path.join(__dirname, '..', 'apps', 'chat');
      for (const file of ['store.js', 'service.js', 'main.js', 'preload.js', 'renderer.js']) {
        const src = fs.readFileSync(path.join(chatDir, file), 'utf8');
        assert.equal(/require\([^)]*workers\//.test(src), false, `${file} 不应依赖 workers/`);
        assert.equal(/require\([^)]*project\//.test(src), false, `${file} 不应依赖 project/`);
      }
      assert.ok(fs.existsSync(path.join(chatDir, 'index.html')));
      assert.ok(fs.existsSync(path.join(chatDir, 'styles.css')));
      assert.ok(fs.existsSync(path.join(chatDir, 'package.json')));
    },
  },
  {
    name: '2. 本机历史存储：创建/追加/自动标题/重启重读/更新/删除与非法 ID 拦截',
    fn: async () => {
      await withTempDir(async (dir) => {
        const store1 = createChatStore({ dataDir: dir });
        const conv = store1.createConversation({ providerId: 'deepseek' });
        assert.equal(conv.title, '新对话');

        const afterUser = store1.appendMessage(conv.id, { role: 'user', content: '什么是特征值与特征向量？' });
        assert.equal(afterUser.conversation.title, '什么是特征值与特征向量？');

        store1.appendMessage(conv.id, {
          role: 'assistant',
          content: '矩阵作用在特征向量上只做缩放。',
          providerId: 'deepseek',
          observedModel: 'deepseek-v4.1-flash',
        });
        store1.saveSettings({ defaultProviderId: 'kimi', systemPrompt: '简洁回答' });

        // 模拟应用重启：新建 store 实例读取同一目录
        const store2 = createChatStore({ dataDir: dir });
        const list = store2.listConversations();
        assert.equal(list.length, 1);
        assert.equal(list[0].id, conv.id);
        assert.equal(list[0].messageCount, 2);

        const loaded = store2.getConversation(conv.id);
        assert.equal(loaded.messages.length, 2);
        assert.equal(loaded.messages[1].observedModel, 'deepseek-v4.1-flash');
        assert.equal(store2.getSettings().defaultProviderId, 'kimi');
        assert.equal(store2.getSettings().systemPrompt, '简洁回答');

        // 非法 ID 拦截（防路径穿越）
        assert.equal(store2.getConversation('../bad'), null);
        assert.equal(store2.deleteConversation('../bad').ok, false);

        const delRes = store2.deleteConversation(conv.id);
        assert.equal(delRes.ok, true);
        assert.equal(store2.listConversations().length, 0);
      });
    },
  },
  {
    name: '3. 多家模型切换与 SSE 流式回答（DeepSeek → 切 Kimi 同会话续聊）',
    fn: async () => {
      await withTempDir(async (dir) => {
        const service = createChatService({
          dataDir: dir,
          hostConfigMap: {
            deepseek: { apiKey: 'fake-ds-key-123456' },
            kimi: { apiKey: 'fake-kimi-key-654321' },
          },
        });

        const models = await service.listModels();
        assert.ok(models.length >= 6);
        assert.equal(models.find((m) => m.id === 'deepseek').ready, true);
        assert.equal(models.find((m) => m.id === 'kimi').ready, true);
        assert.equal(models.find((m) => m.id === 'deepseek').color, VENDOR_META.deepseek.color);

        // 第 1 轮：DeepSeek 流式回答
        const deltas1 = [];
        const r1 = await service.sendMessage({
          providerId: 'deepseek',
          content: '你好，介绍一下你自己',
          onDelta: (d) => deltas1.push(d),
          fetchFn: async () => makeSseResponse(['你好，', '我是 ', 'DeepSeek！'], 'deepseek-v4.1-flash'),
        });
        assert.equal(r1.ok, true, r1.detail);
        assert.deepEqual(deltas1, ['你好，', '我是 ', 'DeepSeek！']);
        assert.equal(r1.message.content, '你好，我是 DeepSeek！');
        assert.equal(r1.observedModel, 'deepseek-v4.1-flash');

        // 第 2 轮：同一会话切换到 Kimi 继续流式回答，验证历史上下文携带前两句
        const deltas2 = [];
        let capturedBody = null;
        const r2 = await service.sendMessage({
          conversationId: r1.conversationId,
          providerId: 'kimi',
          content: '接下来换你回答',
          onDelta: (d) => deltas2.push(d),
          fetchFn: async (_url, init) => {
            capturedBody = JSON.parse(init.body);
            return makeSseResponse(['收到，', '现在由 Kimi 接力。'], 'kimi-k2.5');
          },
        });
        assert.equal(r2.ok, true, r2.detail);
        assert.deepEqual(deltas2, ['收到，', '现在由 Kimi 接力。']);
        assert.equal(r2.observedModel, 'kimi-k2.5');
        assert.equal(capturedBody.messages.length, 3);
        assert.equal(capturedBody.messages[1].content, '你好，我是 DeepSeek！');

        const saved = service.getConversation(r1.conversationId);
        assert.equal(saved.messages.length, 4);
        assert.equal(saved.providerId, 'kimi');
      });
    },
  },
  {
    name: '4. 流式生成支持中途取消（cancelStream）并保留已生成片段',
    fn: async () => {
      await withTempDir(async (dir) => {
        const fakeProviders = {
          getProvider: () => ({
            id: 'deepseek',
            label: 'DeepSeek',
            DEFAULT_MODEL: 'deepseek-flash',
            chat: async (_msgs, opts) => {
              return await new Promise((resolve) => {
                const finishCancelled = () => resolve({ ok: false, error: 'CANCELLED' });
                if (opts.signal && opts.signal.aborted) {
                  finishCancelled();
                  return;
                }
                if (opts.signal) {
                  opts.signal.addEventListener('abort', finishCancelled, { once: true });
                }
                opts.onDelta('第一段内容，');
              });
            },
          }),
          availabilityOf: async () => ({ authKind: 'apiKey', available: true }),
          listCustomProviders: () => [],
        };

        const service = createChatService({ dataDir: dir, providersMod: fakeProviders });
        const streamId = 'cancel-test-stream';
        const seen = [];
        const p = service.sendMessage({
          providerId: 'deepseek',
          content: '写一篇长文',
          streamId,
          onDelta: (d) => {
            seen.push(d);
            service.cancelStream(streamId);
          },
        });

        const res = await p;
        assert.equal(res.ok, false);
        assert.equal(res.cancelled, true);
        assert.deepEqual(seen, ['第一段内容，']);
        assert.equal(res.message.content, '第一段内容，');
        assert.equal(res.message.cancelled, true);
      });
    },
  },
  {
    name: '5. Electron 主进程 IPC 接线（registerChatIpc）完整推流 chat:delta / chat:done 且报错脱敏',
    fn: async () => {
      await withTempDir(async (dir) => {
        const handlers = new Map();
        const mockIpcMain = {
          handle: (ch, fn) => handlers.set(ch, fn),
        };
        const fakeProviders = {
          getProvider: () => ({
            id: 'deepseek',
            label: 'DeepSeek',
            DEFAULT_MODEL: 'deepseek-flash',
            chat: async (_msgs, opts) => {
              if (_msgs[_msgs.length - 1].content === '触发报错') {
                return { ok: false, error: 'AUTH', detail: 'invalid key sk-secret1234567890abcdef' };
              }
              opts.onDelta('流式');
              opts.onDelta('成功');
              return { ok: true, message: { role: 'assistant', content: '流式成功' }, observedModel: 'deepseek-v4.1-flash' };
            },
          }),
          availabilityOf: async () => ({ authKind: 'apiKey', available: true }),
          listCustomProviders: () => [],
        };

        const service = createChatService({ dataDir: dir, providersMod: fakeProviders });
        registerChatIpc(mockIpcMain, service);

        for (const ch of [
          'chat:list-models',
          'chat:list-conversations',
          'chat:get-conversation',
          'chat:create-conversation',
          'chat:update-conversation',
          'chat:delete-conversation',
          'chat:get-settings',
          'chat:save-settings',
          'chat:send',
          'chat:cancel',
        ]) {
          assert.ok(handlers.has(ch), `缺少 IPC 通道：${ch}`);
        }

        const pushed = [];
        const mockEvent = {
          sender: {
            isDestroyed: () => false,
            send: (ch, payload) => pushed.push({ ch, payload }),
          },
        };

        const sendRes = await handlers.get('chat:send')(mockEvent, {
          providerId: 'deepseek',
          content: '你好',
          streamId: 'ipc-s1',
        });
        assert.equal(sendRes.ok, true);
        assert.equal(pushed.filter((e) => e.ch === 'chat:delta').map((e) => e.payload.delta).join(''), '流式成功');
        assert.equal(pushed.filter((e) => e.ch === 'chat:done').length, 1);

        // 报错脱敏检查
        const errRes = await handlers.get('chat:send')(mockEvent, {
          conversationId: sendRes.conversationId,
          providerId: 'deepseek',
          content: '触发报错',
          streamId: 'ipc-s2',
        });
        assert.equal(errRes.ok, false);
        assert.equal(errRes.detail.includes('secret1234567890abcdef'), false, '错误详情必须脱敏密钥');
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
