'use strict';
// C8F 专项与真窗口验收测试（弹性滚动惯性识别、轻量过冲 ≤12px、松手 ≤400ms 回弹）：
//   node test/c8f-rubber-scroll.js
//   npx electron test/c8f-rubber-scroll.js
require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}\n        ${err && err.stack ? err.stack : err}`);
  }
}

async function runUnitChecks() {
  await runCase('C8F-U1 参数符合 macOS 原生手感（最大拉伸 30–40px、回弹 200–250ms、惯性过冲 ≤ 12px）', async () => {
    const r = require('../ui/rubber-scroll');
    assert.ok(r.MAX_PULL_PX >= 30 && r.MAX_PULL_PX <= 40, `MAX_PULL_PX 应在 30–40，实际 ${r.MAX_PULL_PX}`);
    assert.ok(r.SNAP_BACK_MS >= 200 && r.SNAP_BACK_MS <= 250, `SNAP_BACK_MS 应在 200–250，实际 ${r.SNAP_BACK_MS}`);
    assert.ok(r.MOMENTUM_OVERSHOOT_MAX_PX > 0 && r.MOMENTUM_OVERSHOOT_MAX_PX <= 12, `过冲上限应 ≤ 12px，实际 ${r.MOMENTUM_OVERSHOOT_MAX_PX}`);
  });

  await runCase('C8F-U2 classifyWheelMomentum 准确区分主动拖动、松手衰减惯性、方向反转与重新放手加速', async () => {
    const r = require('../ui/rubber-scroll');
    const st = { lastWheelAt: 0, lastAbsDelta: 0, lastDir: 0, decayCount: 0, inMomentum: false, overshootFired: false };

    // 主动拖动递增阶段：不是惯性
    let t = 1000;
    for (const dy of [-12, -18, -26, -32]) {
      const res = r.classifyWheelMomentum(st, dy, t);
      assert.strictEqual(res.inMomentum, false, '主动加速拖动不应判为惯性');
      t += 16;
    }

    // 连续衰减 2 帧即判定松手进入惯性
    const d1 = r.classifyWheelMomentum(st, -28, t); t += 16;
    assert.strictEqual(d1.inMomentum, false, '单帧轻微变慢先观察');
    const d2 = r.classifyWheelMomentum(st, -23, t); t += 16;
    assert.strictEqual(d2.inMomentum, true, '连续衰减 2 帧即判定松手进入惯性');

    // 惯性尾流保持 inMomentum = true
    const d3 = r.classifyWheelMomentum(st, -18, t); t += 16;
    assert.strictEqual(d3.inMomentum, true);

    // 方向反转立即退出并标 reversed = true
    const rev = r.classifyWheelMomentum(st, 15, t); t += 16;
    assert.strictEqual(rev.reversed, true);
    assert.strictEqual(rev.inMomentum, false);

    // 再次进入惯性后，用户重新放上手指明显加速 → 退出惯性
    r.classifyWheelMomentum(st, 12, t); t += 16;
    r.classifyWheelMomentum(st, 9, t); t += 16;
    assert.strictEqual(st.inMomentum, true);
    const accel = r.classifyWheelMomentum(st, 35, t);
    assert.strictEqual(accel.inMomentum, false, '显著加速应退出惯性重新跟手');
  });

  await runCase('C8F-U3 computeMomentumOvershoot 在极端速度下严格限制 ≤ 12px 且方向正确', async () => {
    const r = require('../ui/rubber-scroll');
    const topHit = r.computeMomentumOvershoot(-500);
    const botHit = r.computeMomentumOvershoot(500);
    assert.ok(topHit > 0 && topHit <= 12, `撞顶过冲应在 (0, 12]，实际 ${topHit}`);
    assert.ok(botHit < 0 && Math.abs(botHit) <= 12, `撞底过冲应在 [-12, 0)，实际 ${botHit}`);
    assert.strictEqual(r.computeMomentumOvershoot(0), 0);
  });

  await runCase('C8F-U4 全 App 所有已接弹性滚动入口（主窗口/设置/HUD）均共用同一份 ui/rubber-scroll.js', async () => {
    for (const rel of ['index.html', 'ui/settings/index.html', 'ui/hud/index.html']) {
      const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(html.includes('rubber-scroll.js'), `${rel} 应复用公共 rubber-scroll.js`);
    }
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runElectronChecks() {
  const { app, BrowserWindow } = require('electron');
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-c8f-ud-'));
  app.setPath('userData', tmpUserData);
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_MODE__ = true;
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;
  global.__TEST_CODEX_MISSING__ = true;
  process.env.DEEPSEEK_API_KEY = 'sk-test-c8f-ds';

  require('../main.js');
  await app.whenReady();

  let win = null;
  for (let i = 0; i < 60; i++) {
    const wins = BrowserWindow.getAllWindows();
    if (wins.length > 0) { win = wins[0]; break; }
    await sleep(100);
  }
  assert.ok(win, '主窗口应已创建');
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code, true);

  for (let i = 0; i < 60; i++) {
    const ok = await js(`Boolean(window.UiRubberScroll && document.getElementById('log') && document.getElementById('v32-project-tree'))`).catch(() => false);
    if (ok) break;
    await sleep(100);
  }
  await sleep(250);

  await js(`(() => {
    const pane = document.querySelector('#log .single-thread.active') || document.getElementById('log');
    for (let i = 0; i < 36; i++) {
      const d = document.createElement('div');
      d.className = 'msg ai';
      d.style.minHeight = '44px';
      d.textContent = 'C8F 弹性测试消息 #' + i;
      pane.appendChild(d);
    }
    document.getElementById('log').scrollTop = 0;
  })()`);
  await sleep(80);

  // C8F-E1: 拖到边界松手后接 720ms 衰减惯性：松手到完全弹回 ≤ 400ms，惯性不再往外拉
  await runCase('C8F-E1（①③④）真窗口模拟 Mac 触控板松手 + 720ms 惯性流，松手到完全弹回 ≤ 400ms', async () => {
    const res = await js(`(async () => {
      const log = document.getElementById('log');
      const getY = () => {
        const tf = getComputedStyle(log).transform;
        if (!tf || tf === 'none') return 0;
        const m = tf.match(/matrix\\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\\s*([^)]+)\\)/);
        return m ? parseFloat(m[1]) : 0;
      };

      window.UiRubberScroll.reset(log);
      log.scrollTop = 0;
      for (const dy of [-10, -16, -24, -30, -34, -38, -36, -40]) {
        log.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 16));
      }
      const offsetAtRelease = getY();
      const releaseAt = performance.now();

      let maxAfterRelease = offsetAtRelease;
      let settledAt = null;
      let cur = -34;
      const momentumDone = (async () => {
        for (let i = 0; i < 45; i++) {
          cur *= 0.90;
          if (Math.abs(cur) < 0.5) break;
          log.dispatchEvent(new WheelEvent('wheel', { deltaY: cur, bubbles: true, cancelable: true }));
          await new Promise((r) => setTimeout(r, 16));
        }
      })();

      const deadline = performance.now() + 1200;
      while (performance.now() < deadline) {
        const y = getY();
        if (Math.abs(y) > Math.abs(maxAfterRelease)) maxAfterRelease = y;
        if (settledAt === null && performance.now() - releaseAt > 40 && Math.abs(y) < 0.25 && !log.getAttribute('data-rubber-active')) {
          settledAt = performance.now();
          break;
        }
        await new Promise((r) => setTimeout(r, 12));
      }
      await momentumDone;
      return {
        offsetAtRelease,
        maxAfterRelease,
        releaseToRestMs: settledAt ? Math.round(settledAt - releaseAt) : 1200,
      };
    })()`);

    assert.ok(res.offsetAtRelease > 8 && res.offsetAtRelease <= 36, `拖动时应有明显弹性拉伸（≤36px），实际 ${res.offsetAtRelease}`);
    assert.ok(res.maxAfterRelease - res.offsetAtRelease <= 4, `松手进入惯性后不应继续大幅外拉（释放 ${res.offsetAtRelease} → 最大 ${res.maxAfterRelease}）`);
    assert.ok(res.releaseToRestMs <= 400, `松手到完全弹回必须 ≤ 400ms，实际 ${res.releaseToRestMs}ms`);
  });

  // C8F-E2: 中段快甩惯性撞顶：只给 ≤ 12px 轻量过冲，≤ 400ms 完全回位
  await runCase('C8F-E2（②④）真窗口中段快甩惯性撞顶：过冲 ≤ 12px 且 ≤ 400ms 回位', async () => {
    const res = await js(`(async () => {
      const log = document.getElementById('log');
      const getY = () => {
        const tf = getComputedStyle(log).transform;
        if (!tf || tf === 'none') return 0;
        const m = tf.match(/matrix\\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\\s*([^)]+)\\)/);
        return m ? parseFloat(m[1]) : 0;
      };

      window.UiRubberScroll.reset(log);
      await new Promise((r) => setTimeout(r, 50));
      log.scrollTop = 360;
      let cur = -45;
      for (let i = 0; i < 6; i++) {
        log.scrollTop = Math.max(0, log.scrollTop + cur);
        log.dispatchEvent(new WheelEvent('wheel', { deltaY: cur, bubbles: true, cancelable: true }));
        cur *= 0.88;
        await new Promise((r) => setTimeout(r, 16));
      }
      log.scrollTop = 0;
      const hitAt = performance.now();
      let maxOvershootPx = 0;
      let settledAt = null;

      const tail = (async () => {
        for (let i = 0; i < 30; i++) {
          cur *= 0.88;
          if (Math.abs(cur) < 0.5) break;
          log.dispatchEvent(new WheelEvent('wheel', { deltaY: cur, bubbles: true, cancelable: true }));
          await new Promise((r) => setTimeout(r, 16));
        }
      })();

      const deadline = performance.now() + 1200;
      while (performance.now() < deadline) {
        const y = Math.abs(getY());
        if (y > maxOvershootPx) maxOvershootPx = y;
        if (settledAt === null && performance.now() - hitAt > 30 && y < 0.25 && !log.getAttribute('data-rubber-active')) {
          settledAt = performance.now();
          break;
        }
        await new Promise((r) => setTimeout(r, 12));
      }
      await tail;
      return {
        maxOvershootPx: Math.round(maxOvershootPx * 100) / 100,
        overshootReturnMs: settledAt ? Math.round(settledAt - hitAt) : 1200,
      };
    })()`);

    assert.ok(res.maxOvershootPx > 0 && res.maxOvershootPx <= 12, `惯性撞顶过冲应为 (0, 12]px，实际 ${res.maxOvershootPx}px`);
    assert.ok(res.overshootReturnMs <= 400, `惯性过冲回位应 ≤ 400ms，实际 ${res.overshootReturnMs}ms`);
  });

  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
}

if (require.main === module || (process.versions && process.versions.electron)) {
  (async () => {
    await runUnitChecks();
    if (process.versions && process.versions.electron) {
      await runElectronChecks();
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    if (process.versions && process.versions.electron) {
      require('electron').app.exit(failed ? 1 : 0);
    } else if (failed > 0) {
      process.exitCode = 1;
    }
  })().catch((err) => {
    console.error('C8F test fatal error:', err);
    if (process.versions && process.versions.electron) require('electron').app.exit(2);
    else process.exit(2);
  });
}
