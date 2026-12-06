'use strict';

require('./_isolate-env');

const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const externalIpc = require('../ipc/external');
const providersIndex = require('../providers');
const qwenProvider = require('../providers/qwen');

function makeTempSettingsPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-b6-'));
  return path.join(dir, 'external-software.json');
}

function makeFakeIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(ch, fn) { handlers.set(ch, fn); },
    removeHandler(ch) { handlers.delete(ch); },
    async invoke(ch, ...args) {
      const fn = handlers.get(ch);
      if (!fn) throw new Error(`Missing handler: ${ch}`);
      return await fn({}, ...args);
    },
  };
}

function makeStubSpawn({ stdout = '{"result":"ok"}', stderr = '', exitCode = 0, onCall = null } = {}) {
  let calls = 0;
  const fn = (bin, args, opts) => {
    calls += 1;
    if (typeof onCall === 'function') onCall({ bin, args, opts, calls });
    const child = new EventEmitter();
    child.pid = 0;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.stdin = new EventEmitter();
    child.stdin.write = () => true;
    child.stdin.end = () => {};
    child.stdin.destroy = () => {};
    child.kill = () => true;

    setImmediate(() => {
      if (stdout) child.stdout.emit('data', stdout);
      if (stderr) child.stderr.emit('data', stderr);
      child.exitCode = exitCode;
      child.emit('close', exitCode, null);
    });
    return child;
  };
  fn.getCalls = () => calls;
  return fn;
}

const tests = [
  {
    name: '状态表数据文件完整覆盖全部外部软件、套餐与桌面 App，且含原因、条款出处与四角色说明',
    async fn() {
      const catalog = externalIpc.loadCatalog();
      const map = new Map(catalog.items.map((it) => [it.id, it]));
      const expectedIds = [
        'codex', 'copilot', 'qwen-code', 'qoder', 'codebuddy', 'dsh',
        'claude-code', 'kiro', 'kimi-code', 'glm-coding-plan',
        'tencent-coding-plan', 'bailian-coding-plan', 'gemini-cli',
        'doubao-desktop', 'qwen-desktop', 'qingyan-desktop',
      ];
      for (const id of expectedIds) {
        const it = map.get(id);
        assert.ok(it, `missing catalog item: ${id}`);
        assert.ok(it.statusLabel && it.reason && it.termsReference, `incomplete metadata: ${id}`);
        for (const role of externalIpc.ROLES) {
          assert.ok(it.roles && it.roles[role] && typeof it.roles[role].supported === 'boolean', `missing role ${role} on ${id}`);
          assert.ok(typeof it.roles[role].reason === 'string' && it.roles[role].reason.length > 0, `missing role reason ${role} on ${id}`);
        }
      }
      assert.strictEqual(map.get('codex').status, 'supported');
      assert.strictEqual(map.get('copilot').status, 'supported');
      assert.strictEqual(map.get('qwen-code').status, 'supported');
      assert.strictEqual(map.get('qoder').status, 'caution');
      assert.strictEqual(map.get('codebuddy').status, 'caution');
      assert.strictEqual(map.get('qoder').requiresConsent, true);
      assert.strictEqual(map.get('codebuddy').requiresConsent, true);
      assert.strictEqual(map.get('claude-code').status, 'unintegrated');
      assert.strictEqual(map.get('dsh').status, 'optional_key');
      assert.strictEqual(map.get('kiro').status, 'unsupported');
      assert.strictEqual(map.get('doubao-desktop').status, 'unsupported');
      assert.strictEqual(map.get('qwen-desktop').status, 'unsupported');
      assert.strictEqual(map.get('qingyan-desktop').status, 'unsupported');
    },
  },
  {
    name: '开关默认关闭、官方不支持项拒绝开启、Qoder/CodeBuddy 首次开启需一次确认卡并持久化 0o600',
    async fn() {
      const settingsPath = makeTempSettingsPath();
      const mgr = externalIpc.createExternalSoftwareManager({ settingsPath });

      // 默认全关
      const initial = mgr.listItems();
      assert.ok(initial.items.every((it) => it.enabled === false));
      assert.strictEqual(mgr.listUnifiedExternalMembers().length, 0);

      // 官方不支持与暂未接入不可开启
      const badKiro = mgr.toggleSoftware({ id: 'kiro', enabled: true });
      assert.strictEqual(badKiro.ok, false);
      assert.strictEqual(badKiro.error, 'NOT_TOGGLEABLE');

      const badClaude = mgr.toggleSoftware({ id: 'claude-code', enabled: true });
      assert.strictEqual(badClaude.ok, false);
      assert.strictEqual(badClaude.error, 'NOT_TOGGLEABLE');

      // Qoder 首次开启须弹一次确认卡
      const needConsent = mgr.toggleSoftware({ id: 'qoder', enabled: true });
      assert.strictEqual(needConsent.ok, false);
      assert.strictEqual(needConsent.needsConsent, true);
      assert.ok(needConsent.consentMessage.includes('云端建索引'));

      // 用户同意后开启并持久化
      const accepted = mgr.toggleSoftware({ id: 'qoder', enabled: true, consentAccepted: true });
      assert.strictEqual(accepted.ok, true);
      assert.strictEqual(accepted.item.enabled, true);
      assert.strictEqual(fs.statSync(settingsPath).mode & 0o777, 0o600);

      // 重启恢复后，qoder 仍保持开启且已有同意记录
      const mgr2 = externalIpc.createExternalSoftwareManager({ settingsPath });
      const qoderItem = mgr2.listItems().items.find((it) => it.id === 'qoder');
      assert.strictEqual(qoderItem.enabled, true);
      assert.strictEqual(qoderItem.consented, true);
    },
  },
  {
    name: '外部成员与 API 成员一视同仁：每家支持的角色均可通过桩跑自证，不支持角色如实拒绝',
    async fn() {
      const settingsPath = makeTempSettingsPath();
      const mgr = externalIpc.createExternalSoftwareManager({ settingsPath });

      for (const id of ['codex', 'copilot', 'qwen-code', 'qoder', 'codebuddy', 'dsh']) {
        const res = mgr.toggleSoftware({ id, enabled: true, consentAccepted: true });
        assert.strictEqual(res.ok, true, `toggle failed for ${id}`);
      }

      const members = mgr.listUnifiedExternalMembers();
      assert.strictEqual(members.length, 6);
      for (const m of members) {
        assert.strictEqual(m.source, 'external');
        assert.strictEqual(m.badge, '外部');
        assert.strictEqual(typeof m.runRole, 'function');

        for (const role of externalIpc.ROLES) {
          const stubSpawn = makeStubSpawn({ stdout: JSON.stringify({ result: `${m.id}:${role}:ok` }) });
          const r = await m.runRole(role, { prompt: 'hello' }, { bin: '/usr/bin/true', spawnFn: stubSpawn });
          if (m.roles[role].supported) {
            assert.strictEqual(r.ok, true, `${m.id}:${role} should succeed`);
            assert.strictEqual(r.content, `${m.id}:${role}:ok`);
            assert.strictEqual(stubSpawn.getCalls(), 1);
          } else {
            assert.strictEqual(r.ok, false);
            assert.strictEqual(r.error, 'ROLE_UNSUPPORTED');
            assert.strictEqual(stubSpawn.getCalls(), 0);
          }
        }
      }
    },
  },
  {
    name: '不为外部软件调试：运行时报错/额度尽立即标「暂不可用」并换回内置写手，不重试',
    async fn() {
      const mgr = externalIpc.createExternalSoftwareManager({ settingsPath: makeTempSettingsPath() });
      mgr.toggleSoftware({ id: 'copilot', enabled: true });

      const failingSpawn = makeStubSpawn({
        stdout: '',
        stderr: 'Error 402: usage limit quota exceeded',
        exitCode: 1,
      });

      const r = await mgr.runExternalMemberRole(
        'copilot',
        'writer',
        { prompt: 'write file' },
        { bin: '/usr/bin/false', spawnFn: failingSpawn }
      );
      assert.strictEqual(failingSpawn.getCalls(), 1, 'must not retry external failure');
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.markedUnavailable, true);
      assert.strictEqual(r.fallbackToBuiltinWriter, true);
      assert.ok(r.reason.includes('换回内置写手'));

      // 已被自动移出可用外部成员名单
      assert.strictEqual(mgr.listUnifiedExternalMembers().some((m) => m.id === 'copilot'), false);

      // 重置暂不可用后恢复
      mgr.resetUnavailable('copilot');
      assert.strictEqual(mgr.listUnifiedExternalMembers().some((m) => m.id === 'copilot'), true);
    },
  },
  {
    name: 'providers/qwen.js 注册、工具调用与模型回显、百炼 Coding Plan 拒绝及余额估算',
    async fn() {
      assert.strictEqual(providersIndex.getProvider('qwen'), qwenProvider);
      assert.strictEqual(providersIndex.getApiWriterProvider('qwen'), qwenProvider);
      assert.strictEqual(qwenProvider.supportsToolCalls, true);
      assert.ok(qwenProvider.ONBOARDING_GUIDE.applyUrl.startsWith('https://'));
      assert.ok(qwenProvider.estimateFenFromTokens(500000, 250000) > 0);

      // 拒绝百炼 Coding Plan key 与端点
      const rejKey = qwenProvider.getProjectAvailability({ apiKey: 'sk-sp-coding-plan-demo' });
      assert.strictEqual(rejKey.available, false);
      assert.strictEqual(rejKey.error, 'CODING_PLAN_UNSUPPORTED');

      const rejUrl = await qwenProvider.projectChat([{ role: 'user', content: 'hi' }], {
        hostConfig: { apiKey: 'sk-normal-123456', baseUrl: 'https://coding.dashscope.aliyuncs.com/v1/chat/completions' },
      });
      assert.strictEqual(rejUrl.ok, false);
      assert.strictEqual(rejUrl.error, 'CODING_PLAN_UNSUPPORTED');

      // 桩拦截 globalThis.fetch 返回标准 SSE 流，自证工具调用与模型回显（无需绑定本机端口）
      const origFetch = globalThis.fetch;
      let capturedUrl = '';
      globalThis.fetch = async (url, init) => {
        capturedUrl = String(url);
        const parsed = JSON.parse(init.body);
        const modelName = parsed.model || 'qwen3-coder-plus';
        const sseChunks = [
          `data: ${JSON.stringify({
            id: 'chatcmpl-qwen-test',
            model: modelName,
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{
                  index: 0,
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'read_file', arguments: '{"path":"index.html"}' },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl-qwen-test',
            model: modelName,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 120, completion_tokens: 35, total_tokens: 155 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ];
        const encoder = new TextEncoder();
        const bodyStream = new ReadableStream({
          start(controller) {
            for (const c of sseChunks) controller.enqueue(encoder.encode(c));
            controller.close();
          },
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          body: bodyStream,
          text: async () => sseChunks.join(''),
        };
      };
      try {
        const resp = await qwenProvider.projectChat(
          [{ role: 'user', content: '请读 index.html' }],
          {
            hostConfig: {
              apiKey: 'sk-normal-bailian-test-key',
              model: 'qwen3-coder-plus',
            },
            tools: [{
              type: 'function',
              function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
            }],
          }
        );
        assert.strictEqual(resp.ok, true, `qwen projectChat failed: ${resp.error} ${resp.detail || ''}`);
        assert.strictEqual(capturedUrl, qwenProvider.DEFAULT_URL);
        assert.strictEqual(resp.observedModel, 'qwen3-coder-plus');
        assert.strictEqual(resp.usage.totalTokens, 155);
        assert.ok(Array.isArray(resp.message.tool_calls) && resp.message.tool_calls.length === 1);
        assert.strictEqual(resp.message.tool_calls[0].function.name, 'read_file');
      } finally {
        globalThis.fetch = origFetch;
      }
    },
  },
  {
    name: 'ipc/external.js 注册全部 5 个 IPC 通道并支持只读探测与成员查询',
    async fn() {
      const ipc = makeFakeIpcMain();
      const { channels } = externalIpc.register(ipc, {
        settingsPath: makeTempSettingsPath(),
        detectors: {
          codex: async () => ({ installed: true, binaryPath: '/usr/local/bin/codex', loggedIn: true, availability: 'ready', detail: '已登录' }),
          copilot: async () => ({ installed: false, binaryPath: null, loggedIn: false, availability: 'not_installed', detail: '未安装' }),
        },
      });
      assert.strictEqual(channels.length, 5);

      const det = await ipc.invoke(externalIpc.CHANNELS.DETECT, { probeLogin: false });
      assert.strictEqual(det.ok, true);
      const codex = det.items.find((i) => i.id === 'codex');
      assert.strictEqual(codex.detected.installed, true);
      assert.strictEqual(codex.detected.availability, 'ready');

      const t = await ipc.invoke(externalIpc.CHANNELS.TOGGLE, { id: 'codex', enabled: true });
      assert.strictEqual(t.ok, true);
      assert.strictEqual(t.item.enabled, true);

      const mem = await ipc.invoke(externalIpc.CHANNELS.MEMBERS);
      assert.strictEqual(mem.ok, true);
      assert.strictEqual(mem.members.length, 1);
      assert.strictEqual(mem.members[0].id, 'codex');
      assert.strictEqual(mem.members[0].badge, '外部');
    },
  },
];

async function run() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL: ${t.name}\n`, err && err.stack ? err.stack : err);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) {
  run();
}

module.exports = { run };
