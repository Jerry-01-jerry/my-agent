'use strict';

require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const office3d = require('../ui/office3d');

const ROOT = path.resolve(__dirname, '..');
const OFFICE_DIR = path.join(ROOT, 'ui', 'office3d');

function makeTempPrefsPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c5-'));
  return path.join(dir, 'ui-office3d.json');
}

function makeFakeIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
    async invoke(channel, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing IPC handler: ${channel}`);
      return await fn({}, ...args);
    },
  };
}

const tests = [
  {
    name: '本地 Three.js 依赖与 GLB 资产完整且零外部 CDN 引用',
    async fn() {
      const requiredFiles = [
        'vendor/three.module.min.js',
        'vendor/OrbitControls.js',
        'vendor/BufferGeometryUtils.js',
        'vendor/GLTFLoader.js',
        'models/gpt.glb',
        'index.html',
        'office3d.css',
        'scene.js',
        'state.js',
        'preload.js',
        'index.js',
      ];
      for (const rel of requiredFiles) {
        const full = path.join(OFFICE_DIR, rel);
        assert.ok(fs.existsSync(full), `missing file: ${rel}`);
        assert.ok(fs.statSync(full).size > 0, `empty file: ${rel}`);
      }

      const cdnPattern = /https?:\/\/(?:cdn\.|unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com)/i;
      for (const rel of ['index.html', 'office3d.css', 'scene.js', 'vendor/OrbitControls.js', 'vendor/GLTFLoader.js']) {
        const text = fs.readFileSync(path.join(OFFICE_DIR, rel), 'utf8');
        assert.ok(!cdnPattern.test(text), `found external CDN URL in ${rel}`);
      }

      const sceneText = fs.readFileSync(path.join(OFFICE_DIR, 'scene.js'), 'utf8');
      assert.ok(sceneText.includes("'./vendor/three.module.min.js'"), 'scene.js should import local three.module.min.js');
      assert.ok(sceneText.includes("'./vendor/OrbitControls.js'"), 'scene.js should import local OrbitControls.js');
      assert.ok(sceneText.includes("'./vendor/GLTFLoader.js'"), 'scene.js should import local GLTFLoader.js');
    },
  },
  {
    name: '成员真实状态归一化与事件驱动（写/测/审/空闲/休息）',
    async fn() {
      const store = office3d.createOffice3dStore({ prefsPath: makeTempPrefsPath() });
      const init = store.getState();
      assert.strictEqual(init.enabled, true);
      // 不伪造工作状态：初始默认均为 idle
      for (const id of Object.keys(init.members)) {
        assert.strictEqual(init.members[id].status, office3d.MEMBER_STATES.IDLE);
      }

      assert.strictEqual(office3d.normalizeMemberStatus('coding'), 'writing');
      assert.strictEqual(office3d.normalizeMemberStatus('verifying'), 'testing');
      assert.strictEqual(office3d.normalizeMemberStatus('diff'), 'reviewing');
      assert.strictEqual(office3d.normalizeMemberStatus('rate_limited'), 'resting');

      store.applyMemberEvent({ memberId: 'gemini', status: 'writing', taskText: '正在写 C5 渲染器' });
      store.applyMemberEvent({ memberId: 'deepseek', status: 'testing', taskText: '正在跑单测' });
      store.applyMemberEvent({ memberId: 'claude', status: 'reviewing', taskText: '正在复核 diff' });
      store.applyMemberEvent({ memberId: 'kimi', status: 'rate_limited', taskText: '被限流 · 休息中' });

      const s = store.getState();
      assert.strictEqual(s.members.gemini.status, 'writing');
      assert.strictEqual(s.members.gemini.taskText, '正在写 C5 渲染器');
      assert.strictEqual(s.members.deepseek.status, 'testing');
      assert.strictEqual(s.members.claude.status, 'reviewing');
      assert.strictEqual(s.members.kimi.status, 'resting');
    },
  },
  {
    name: '圆桌事件（←A2）驱动进会议室、切阶段/发言、结束后平滑恢复原状态',
    async fn() {
      const store = office3d.createOffice3dStore({ prefsPath: makeTempPrefsPath() });
      store.applyMemberEvent({ memberId: 'gemini', status: 'writing', taskText: '写代码' });
      store.applyMemberEvent({ memberId: 'claude', status: 'reviewing', taskText: '审 diff' });

      const started = store.applyRoundtableEvent({
        type: 'roundtable:start',
        roundtableId: 'rt-101',
        topic: '多模型架构分歧仲裁',
        phase: 'blind_draft',
        participants: ['leader', 'gemini', 'claude'],
      });
      assert.strictEqual(started.roundtable.active, true);
      assert.strictEqual(started.roundtable.phase, 'blind_draft');
      assert.deepStrictEqual(started.roundtable.participants, ['leader', 'gemini', 'claude']);
      assert.strictEqual(started.members.leader.status, 'roundtable');
      assert.strictEqual(started.members.gemini.status, 'roundtable');
      assert.strictEqual(started.members.claude.status, 'roundtable');
      assert.strictEqual(started.members.deepseek.status, 'idle');

      // 会议期间外部更新 gemini 状态为 testing：会议中仍留在圆桌，结束后再切到 testing
      store.applyMemberEvent({ memberId: 'gemini', status: 'testing', taskText: '准备跑测试' });
      assert.strictEqual(store.getState().members.gemini.status, 'roundtable');

      const phased = store.applyRoundtableEvent({
        type: 'roundtable:phase',
        phase: 'cross_critique',
      });
      assert.strictEqual(phased.roundtable.phaseLabel, '互批讨论');

      const spoken = store.applyRoundtableEvent({
        type: 'roundtable:speak',
        speakerId: 'claude',
        summary: '建议先收敛 IPC 协议',
      });
      assert.strictEqual(spoken.roundtable.speakerId, 'claude');
      assert.strictEqual(spoken.members.claude.bubble, '建议先收敛 IPC 协议');

      const ended = store.applyRoundtableEvent({ type: 'roundtable:end' });
      assert.strictEqual(ended.roundtable.active, false);
      assert.strictEqual(ended.members.leader.status, 'idle');
      assert.strictEqual(ended.members.gemini.status, 'testing');
      assert.strictEqual(ended.members.claude.status, 'reviewing');
      assert.strictEqual(ended.members.claude.bubble, '');
    },
  },
  {
    name: '设置开关持久化与关闭态门禁',
    async fn() {
      const prefsPath = makeTempPrefsPath();
      const store1 = office3d.createOffice3dStore({ prefsPath });
      assert.strictEqual(store1.isEnabled(), true);

      store1.setEnabled(false);
      assert.strictEqual(store1.isEnabled(), false);
      assert.ok(fs.existsSync(prefsPath), 'prefs file should exist');

      // 校验权限为 0o600（仅用户可读写）
      const mode = fs.statSync(prefsPath).mode & 0o777;
      assert.strictEqual(mode, 0o600);

      // 重启恢复
      const store2 = office3d.createOffice3dStore({ prefsPath });
      assert.strictEqual(store2.isEnabled(), false);

      // 关闭态下 openOffice3dWindow 默认不建窗
      let constructed = 0;
      class FakeBrowserWindow {
        constructor() { constructed += 1; }
        loadFile() {}
      }
      const blocked = office3d.openOffice3dWindow(FakeBrowserWindow, { store: store2 });
      assert.strictEqual(blocked.ok, false);
      assert.strictEqual(blocked.disabled, true);
      assert.strictEqual(constructed, 0);

      // force: true 允许强开
      const forced = office3d.openOffice3dWindow(FakeBrowserWindow, { store: store2, force: true });
      assert.strictEqual(forced.ok, true);
      assert.strictEqual(constructed, 1);
    },
  },
  {
    name: 'IPC 注册、状态推送广播与 GLB 模型白名单安全读取',
    async fn() {
      const ipc = makeFakeIpcMain();
      const pushed = [];
      const fakeWebContents = {
        isDestroyed: () => false,
        send(ch, payload) {
          pushed.push({ ch, payload });
        },
      };

      const runtime = office3d.register(ipc, {
        prefsPath: makeTempPrefsPath(),
        getTargets: () => [fakeWebContents],
      });

      const s0 = await ipc.invoke(office3d.OFFICE3D_CHANNELS.GET_STATE);
      assert.strictEqual(s0.ok, true);
      assert.strictEqual(s0.state.enabled, true);

      await ipc.invoke(office3d.OFFICE3D_CHANNELS.SET_ENABLED, { enabled: false });
      assert.ok(pushed.length >= 1);
      assert.strictEqual(pushed[pushed.length - 1].ch, office3d.OFFICE3D_CHANNELS.STATE_PUSH);
      assert.strictEqual(pushed[pushed.length - 1].payload.enabled, false);

      const goodModel = await ipc.invoke(office3d.OFFICE3D_CHANNELS.READ_MODEL, 'gpt.glb');
      assert.strictEqual(goodModel.ok, true);
      assert.ok(goodModel.data instanceof Uint8Array);
      assert.ok(goodModel.data.byteLength > 1000);

      // 拦截非白名单/路径穿越读取
      const badModel = await ipc.invoke(office3d.OFFICE3D_CHANNELS.READ_MODEL, '../../.env');
      assert.strictEqual(badModel.ok, false);
      assert.strictEqual(badModel.error, 'MODEL_NOT_ALLOWED');

      runtime.unsubscribe();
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
