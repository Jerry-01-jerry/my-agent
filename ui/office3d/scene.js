// ui/office3d/scene.js — 3D 办公室 + 圆桌会议室渲染器（本地 Three.js r160，零 CDN）
import * as THREE from './vendor/three.module.min.js';
import { OrbitControls } from './vendor/OrbitControls.js';
import { GLTFLoader } from './vendor/GLTFLoader.js';

// C7：内嵌模式检测与父窗口 postMessage 桥（支持在主窗口 iframe 内复用主进程 IPC，不单开第二窗）
const IS_EMBEDDED = new URLSearchParams(location.search).get('embedded') === '1' || window.parent !== window;
if (IS_EMBEDDED) {
  document.body.classList.add('embedded');
}
let embedPaused = false;
const embedStateListeners = new Set();

function installEmbeddedBridge() {
  if (window.office3dApi || window.parent === window) return;
  let seq = 0;
  const pending = new Map();
  const callParent = (method, args) => new Promise((resolve) => {
    const id = 'o3d-' + (++seq) + '-' + Date.now().toString(36);
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: 'BRIDGE_TIMEOUT' });
    }, 8000);
    pending.set(id, (res) => { clearTimeout(timer); resolve(res); });
    try {
      window.parent.postMessage({ __office3dRpc: true, id, method, args }, '*');
    } catch (_) {
      clearTimeout(timer);
      pending.delete(id);
      resolve({ ok: false, error: 'BRIDGE_POST_FAILED' });
    }
  });

  window.addEventListener('message', (ev) => {
    const d = ev && ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.__office3dRes && d.id && pending.has(d.id)) {
      const fn = pending.get(d.id);
      pending.delete(d.id);
      fn(d.result);
    } else if (d.__office3dPush && d.state) {
      embedStateListeners.forEach((fn) => { try { fn(d.state); } catch (_) {} });
    } else if (d.__office3dControl) {
      embedPaused = Boolean(d.paused);
      if (window.__office3d && window.__office3d.setPaused) {
        window.__office3d.setPaused(embedPaused);
      }
    }
  });

  window.office3dApi = Object.freeze({
    getState: () => callParent('getState', []),
    setEnabled: (enabled) => callParent('setEnabled', [Boolean(enabled)]),
    sendAction: (payload) => callParent('sendAction', [payload]),
    readModel: (filename) => callParent('readModel', [String(filename || '')]),
    onState: (listener) => {
      if (typeof listener !== 'function') return () => {};
      embedStateListeners.add(listener);
      return () => embedStateListeners.delete(listener);
    },
  });
}
installEmbeddedBridge();

export const MODEL_FILES = {
  leader:   'gpt.glb',
  gemini:   'gemini.glb',
  deepseek: 'deepseek.glb',
  claude:   'claude.glb',
  kimi:     'kimi.glb',
  zhipu:    'zhipu.glb',
};

const TARGET_HEIGHT = 1.6;
const SEATED_HEIGHT = 1.55;
const SEAT_TOP = 0.66;
const MODEL_ROT_Y = { leader: 0, gemini: 0, deepseek: 0, claude: 0, kimi: 0, zhipu: 0 };
const HIP_FRAC = { leader: 0.3, gemini: 0.3, deepseek: 0.3, claude: 0.3, kimi: 0.3, zhipu: 0.3 };
const MOVE_DUR = 1.35;

const WORKING_STATES = new Set(['writing', 'testing', 'reviewing']);

const CODE_LINES = [
  ['k', 'export function', 'f', ' pickCandidate', 'p', '(run, id) {'],
  ['c', '  // 只有选中的一份进入最终测试'],
  ['k', '  const', 'p', ' tree = run.copies[id];'],
  ['k', '  if', 'p', ' (!tree) ', 'k', 'throw', 's', " 'NO_CANDIDATE'", 'p', ';'],
  ['k', '  if', 'p', ' (tree.hash !== card.hash)'],
  ['k', '    return', 's', " 'FROZEN_STAGING_TAMPERED'", 'p', ';'],
  ['p', '  discardOthers(run, id);'],
  ['k', '  await', 'f', ' runTests', 'p', '(tree);'],
  ['k', '  return', 'p', ' { ok: ', 'k', 'true', 'p', ', id };'],
  ['p', '}'],
  ['c', '// 删除/移动：确认前零写入'],
  ['k', 'function', 'f', ' needsOwner', 'p', '(diff) {'],
  ['k', '  return', 'p', ' diff.deleted.length > 0'],
  ['p', '      || diff.moved.length > 0;'],
  ['p', '}'],
];

const DIFF_LINES = [
  ['h', '@@ run.js  -5770,6 +5770,9 @@'],
  [' ', '  const sel = state.selection;'],
  ['-', '  if (sel) return publish(sel);'],
  ['+', '  if (sel && sel.id !== req.id)'],
  ['+', "    return err('REQUEST_CONFLICT');"],
  ['+', '  lock(state, req.id);'],
  [' ', '  verifyApproval(card);'],
  ['-', '  copies.forEach(keep);'],
  ['+', '  copies.filter(c => c.id !== id)'],
  ['+', '        .forEach(destroy);'],
  [' ', '  return publishTree(id);'],
];

const TEST_LINES = [
  ['ok', 'PASS  test/c5-office3d.js'],
  ['ok', '  ✓ 成员状态驱动：writing / testing / reviewing / idle'],
  ['ok', '  ✓ 圆桌事件进入会议室，结束后自动回位'],
  ['ok', '  ✓ 设置关闭时持久化并停止渲染'],
  ['run', 'RUNS  test/roundtable-protocol.js ...'],
  ['dim', '  assertions: 42 passed, 0 failed'],
];

const SYNTAX_COL = { k: '#c792ea', f: '#82aaff', p: '#d7f5e3', c: '#6f8f7d', s: '#ffcb6b', n: '#f78c6c' };

function statusToScreenKind(id, status) {
  if (status === 'writing') return id === 'deepseek' ? 'code-blue' : 'code';
  if (status === 'testing') return 'test';
  if (status === 'reviewing') return id === 'leader' ? 'summary' : 'diff';
  return 'off';
}

function easeInOut(p) {
  return p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
}

function createOfficeScene() {
  const stage = document.getElementById('stage');
  const overlay = document.getElementById('overlay');
  const W = () => stage.clientWidth || window.innerWidth;
  const H = () => stage.clientHeight || window.innerHeight;

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(W(), H());
  renderer.shadowMap.enabled = true;
  renderer.localClippingEnabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  stage.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf6f6f7);

  // ---------- 正交相机（沿用原型视角） ----------
  const VIEW = 13.8;
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 200);
  const CAM_TARGET = new THREE.Vector3(0.5, 0.6, 0.25);
  const CAM_DIST = 60;
  const CAM_POLAR = THREE.MathUtils.degToRad(40);
  camera.position.set(
    CAM_TARGET.x,
    CAM_TARGET.y + Math.cos(CAM_POLAR) * CAM_DIST,
    CAM_TARGET.z + Math.sin(CAM_POLAR) * CAM_DIST
  );

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(CAM_TARGET);
  controls.enableDamping = true;
  controls.enablePan = false;
  controls.minZoom = 0.7;
  controls.maxZoom = 2.2;
  controls.minPolarAngle = CAM_POLAR - THREE.MathUtils.degToRad(4);
  controls.maxPolarAngle = CAM_POLAR + THREE.MathUtils.degToRad(4);
  controls.minAzimuthAngle = -Math.PI / 12;
  controls.maxAzimuthAngle = Math.PI / 12;

  const applyFrustum = () => {
    const a = W() / Math.max(1, H());
    camera.left = (-VIEW * a) / 2;
    camera.right = (VIEW * a) / 2;
    camera.top = VIEW / 2;
    camera.bottom = -VIEW / 2;
    const hud = document.querySelector('.hud');
    const off = W() > 900 && hud ? Math.round(hud.offsetWidth / 2) : 0;
    camera.setViewOffset(W(), H(), off, 0, W(), H());
    camera.updateProjectionMatrix();
  };
  applyFrustum();
  controls.update();

  // ---------- 灯光 ----------
  scene.add(new THREE.HemisphereLight(0xffffff, 0xeceef2, 1.95));
  const sun = new THREE.DirectionalLight(0xffffff, 1.05);
  sun.position.set(9, 13, -8);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  const sc = sun.shadow.camera;
  sc.left = -14; sc.right = 14; sc.top = 14; sc.bottom = -14; sc.near = 1; sc.far = 60;
  sun.shadow.radius = 9;
  sun.shadow.blurSamples = 10;
  sun.shadow.bias = -0.0008;
  scene.add(sun);
  scene.add(sun.target);

  const fill = new THREE.DirectionalLight(0xffffff, 0.35);
  fill.position.set(-6, 8, 12);
  scene.add(fill);

  const mat = (c, o = {}) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.85, metalness: 0.0, ...o });
  const box = (w, h, d, m, x = 0, y = 0, z = 0, r = 0) => {
    const me = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
    me.position.set(x, y, z);
    me.rotation.y = r;
    me.castShadow = true;
    me.receiveShadow = true;
    return me;
  };
  const rbox = (w, h, d, rad, m) => {
    const s = new THREE.Shape();
    const x = -w / 2, y = -d / 2;
    s.moveTo(x + rad, y);
    s.lineTo(x + w - rad, y);
    s.quadraticCurveTo(x + w, y, x + w, y + rad);
    s.lineTo(x + w, y + d - rad);
    s.quadraticCurveTo(x + w, y + d, x + w - rad, y + d);
    s.lineTo(x + rad, y + d);
    s.quadraticCurveTo(x, y + d, x, y + d - rad);
    s.lineTo(x, y + rad);
    s.quadraticCurveTo(x, y, x + rad, y);
    const g = new THREE.ExtrudeGeometry(s, {
      depth: h, bevelEnabled: true, bevelThickness: 0.02, bevelSize: 0.02, bevelSegments: 2, curveSegments: 6,
    });
    g.rotateX(-Math.PI / 2);
    const me = new THREE.Mesh(g, m);
    me.castShadow = true;
    me.receiveShadow = true;
    return me;
  };

  const white = mat(0xffffff);
  const lgrey = mat(0xeceef1);
  const mgrey = mat(0xcfd2d8);
  const black = mat(0x1d1f24, { roughness: 0.4 });

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(80, 80),
    new THREE.ShadowMaterial({ color: 0x3a3f4a, opacity: 0.16 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const plant = (x, z, s = 1) => {
    const g = new THREE.Group();
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.22 * s, 0.17 * s, 0.4 * s, 20), white);
    pot.position.y = 0.2 * s; pot.castShadow = true; g.add(pot);
    const leafM = mat(0xbccbbd);
    [[0, 0.62, 0, 0.3], [0.15, 0.85, 0.05, 0.22], [-0.13, 0.8, -0.06, 0.2]].forEach(([a, b, c, r]) => {
      const l = new THREE.Mesh(new THREE.IcosahedronGeometry(r * s, 1), leafM);
      l.position.set(a * s, b * s, c * s); l.castShadow = true; g.add(l);
    });
    g.position.set(x, 0, z);
    scene.add(g);
    return g;
  };

  // ---------- 左侧三分区格（咖啡吧 / 圆桌会议室 / 休闲沙发角） ----------
  const lineM = new THREE.LineBasicMaterial({ color: 0xdedfe3 });
  function tile(x, z, w, d, tint = 0xf2f3f5) {
    const slab = rbox(w, 0.05, d, 0.08, mat(tint));
    slab.position.set(x, 0, z);
    slab.castShadow = false;
    scene.add(slab);
    const e = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(w + 0.02, 0.07, d + 0.02)), lineM);
    e.position.set(x, 0.035, z);
    scene.add(e);
    scene.add(box(w, 0.35, 0.08, mat(0xf0f1f3), x, 0.2, z - d / 2 + 0.04));
    return slab;
  }

  // ---------- 屏幕贴图（写代码 / 跑测试 / 复核 diff / 总结 / 熄屏） ----------
  function makeScreen(kind) {
    const cv = document.createElement('canvas');
    cv.width = 640; cv.height = 400;
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    const ctx = cv.getContext('2d');
    const scr = { cv, tex, ctx, kind, scroll: 0, title: '' };
    scr.draw = () => {
      const k = scr.kind;
      if (k === 'off') {
        const g = ctx.createLinearGradient(0, 0, 640, 400);
        g.addColorStop(0, '#2a2c31'); g.addColorStop(1, '#111215');
        ctx.fillStyle = g; ctx.fillRect(0, 0, 640, 400);
        ctx.fillStyle = 'rgba(255,255,255,0.05)';
        ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(260, 0); ctx.lineTo(90, 400); ctx.lineTo(0, 400); ctx.fill();
        tex.needsUpdate = true;
        return;
      }
      if (k === 'summary') {
        ctx.fillStyle = '#eef2fb'; ctx.fillRect(0, 0, 640, 400);
        ctx.fillStyle = '#dbe3f6'; ctx.fillRect(0, 0, 640, 40);
        ['#ff6b6b', '#ffd166', '#5be38f'].forEach((c, i) => {
          ctx.fillStyle = c; ctx.beginPath(); ctx.arc(22 + i * 22, 20, 7, 0, Math.PI * 2); ctx.fill();
        });
        ctx.font = '600 20px "Noto Sans CJK SC", sans-serif';
        ctx.fillStyle = '#4a5878';
        ctx.fillText(scr.title || '交付评审 项目经理', 96, 27);
        ctx.font = '700 28px "Noto Sans CJK SC", sans-serif';
        ctx.fillStyle = '#26324f';
        ctx.fillText('实时评审与交付汇总', 28, 92);
        ctx.font = '23px "Noto Sans CJK SC", sans-serif';
        [
          ['#1f9d5c', '✓ 测试通过'],
          ['#1f9d5c', '✓ 冻结文件未改动'],
          ['#b77a1f', '● 等待异厂评审'],
          ['#2b6cb0', '● 审阅变更清单'],
        ].forEach(([c, s], i) => {
          ctx.fillStyle = c; ctx.fillText(s, 34, 150 + i * 48);
        });
        tex.needsUpdate = true;
        return;
      }
      if (k === 'test') {
        ctx.fillStyle = '#0d1724'; ctx.fillRect(0, 0, 640, 400);
        ctx.fillStyle = '#172840'; ctx.fillRect(0, 0, 640, 40);
        ['#ff6b6b', '#ffd166', '#5be38f'].forEach((c, i) => {
          ctx.fillStyle = c; ctx.beginPath(); ctx.arc(22 + i * 22, 20, 7, 0, Math.PI * 2); ctx.fill();
        });
        ctx.font = '600 20px "Noto Sans Mono", monospace';
        ctx.fillStyle = '#a9c8f0';
        ctx.fillText(scr.title || '测试运行器', 96, 27);
        ctx.font = '21px "Noto Sans Mono", monospace';
        TEST_LINES.forEach(([lv, txt], i) => {
          ctx.fillStyle = lv === 'ok' ? '#6be69e' : lv === 'run' ? '#7eb6ff' : '#8fa6c2';
          ctx.fillText(txt, 22, 86 + i * 44);
        });
        const barW = 580 * (0.35 + 0.65 * Math.abs(Math.sin(scr.scroll * 0.4)));
        ctx.fillStyle = '#1e3554'; ctx.fillRect(28, 356, 580, 14);
        ctx.fillStyle = '#4ea1ff'; ctx.fillRect(28, 356, barW, 14);
        tex.needsUpdate = true;
        return;
      }
      const isDiff = k === 'diff';
      ctx.fillStyle = isDiff ? '#161b22' : (k === 'code-blue' ? '#0f1730' : '#0e1a14');
      ctx.fillRect(0, 0, 640, 400);
      ctx.fillStyle = isDiff ? '#262c36' : (k === 'code-blue' ? '#1b2850' : '#173025');
      ctx.fillRect(0, 0, 640, 40);
      ['#ff6b6b', '#ffd166', '#5be38f'].forEach((c, i) => {
        ctx.fillStyle = c; ctx.beginPath(); ctx.arc(22 + i * 22, 20, 7, 0, Math.PI * 2); ctx.fill();
      });
      ctx.font = '600 20px "Noto Sans Mono", monospace';
      ctx.fillStyle = '#c9d3cf';
      ctx.fillText(scr.title || (isDiff ? '评审 diff' : '编辑器'), 96, 27);
      ctx.font = '22px "Noto Sans Mono", monospace';
      const LH = 30, top = 52;
      if (isDiff) {
        DIFF_LINES.forEach((ln, i) => {
          const y = top + i * LH;
          const t = ln[0];
          if (t === '+') { ctx.fillStyle = 'rgba(46,160,67,0.35)'; ctx.fillRect(0, y - 2, 640, LH - 2); }
          if (t === '-') { ctx.fillStyle = 'rgba(248,81,73,0.35)'; ctx.fillRect(0, y - 2, 640, LH - 2); }
          ctx.fillStyle = t === '+' ? '#7ee787' : t === '-' ? '#ff9b94' : t === 'h' ? '#79c0ff' : '#c9d1d9';
          ctx.fillText((t === 'h' ? '' : t + ' ') + ln[1], 12, y + 21);
        });
      } else {
        const n = CODE_LINES.length;
        const off = scr.scroll % n;
        for (let i = 0; i < 12; i++) {
          const li = (Math.floor(off) + i) % n;
          const y = top + i * LH - (off % 1) * LH;
          ctx.fillStyle = '#4d6b5c';
          ctx.fillText(String(li + 1).padStart(2, ' '), 10, y + 21);
          let px = 52;
          const ln = CODE_LINES[li];
          for (let j = 0; j < ln.length; j += 2) {
            ctx.fillStyle = SYNTAX_COL[ln[j]] || '#d7f5e3';
            ctx.fillText(ln[j + 1], px, y + 21);
            px += ctx.measureText(ln[j + 1]).width;
          }
        }
        ctx.fillStyle = k === 'code-blue' ? '#1b2850' : '#173025';
        ctx.fillRect(0, 40, 640, 10);
        if (Math.floor(performance.now() / 500) % 2) {
          ctx.fillStyle = '#5be38f';
          ctx.fillRect(52 + 260, top + 7 * LH + 4, 12, 22);
        }
      }
      tex.needsUpdate = true;
    };
    scr.draw();
    return scr;
  }

  const GLOWC = {
    code: 0x5fe39a,
    'code-blue': 0x6f9cff,
    test: 0x4ea1ff,
    diff: 0x9fe6b0,
    summary: 0x9db8ff,
    off: 0x000000,
  };

  function workDesk(x, z, kind, extras = {}) {
    const g = new THREE.Group();
    const top = rbox(2.5, 0.07, 1.25, 0.05, white); top.position.y = 1.05; g.add(top);
    [[-1.18, -0.55], [-1.18, 0.55]].forEach(([a, b]) => g.add(box(0.05, 1.05, 0.05, mgrey, a, 0.525, b)));
    g.add(box(0.05, 1.05, 0.05, mgrey, 1.18, 0.525, -0.55));
    g.add(box(0.55, 0.95, 1.05, white, 0.88, 0.5, 0.0));
    g.add(box(0.5, 0.01, 0.01, mgrey, 0.88, 0.7, 0.53));
    g.add(box(0.5, 0.01, 0.01, mgrey, 0.88, 0.4, 0.53));
    const mon = new THREE.Group();
    mon.add(box(1.3, 0.8, 0.05, black, 0, 0, -0.01));
    const scr = makeScreen(kind);
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(1.22, 0.72),
      new THREE.MeshBasicMaterial({ map: scr.tex, toneMapped: false })
    );
    plane.position.z = 0.02; mon.add(plane);
    mon.position.set(0, 1.98, -0.4); mon.rotation.x = -0.3; g.add(mon);
    g.add(box(0.06, 0.55, 0.06, black, 0, 1.37, -0.44));
    g.add(box(0.36, 0.02, 0.22, black, 0, 1.1, -0.42));
    g.add(box(0.7, 0.02, 0.2, lgrey, 0, 1.1, 0.2));
    const glow = new THREE.PointLight(GLOWC[kind] || 0x5fe39a, kind === 'off' ? 0 : 0.9, 2.2);
    glow.position.set(0, 1.6, 0.4); g.add(glow);
    if (extras.papers) {
      g.add(box(0.36, 0.02, 0.48, white, -0.85, 1.1, -0.05, 0.15));
      g.add(box(0.34, 0.02, 0.46, mat(0xf5f1e6), -0.83, 1.12, -0.04, 0.1));
    }
    if (extras.cup) {
      const c = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.06, 0.16, 14), mat(0x8a5a3c));
      c.position.set(-0.85, 1.17, 0.05); c.castShadow = true; g.add(c);
    }
    if (extras.folder) {
      g.add(box(0.36, 0.03, 0.46, mat(0xf0d3a4), -0.82, 1.1, 0.0, 0.25));
    }
    const label = new THREE.Object3D(); label.position.set(0, 2.5, -0.42); g.add(label);
    const chair = new THREE.Group();
    const seatMesh = rbox(0.62, 0.1, 0.6, 0.12, white); seatMesh.position.y = 0.6; chair.add(seatMesh);
    const back = rbox(0.6, 0.38, 0.08, 0.06, white); back.position.set(0, 0.72, 0.3); chair.add(back);
    chair.add(box(0.06, 0.55, 0.06, mgrey, 0, 0.32, 0));
    for (let i = 0; i < 5; i++) {
      const a = (i * Math.PI * 2) / 5;
      chair.add(box(0.34, 0.03, 0.04, mgrey, Math.cos(a) * 0.17, 0.04, Math.sin(a) * 0.17, -a));
    }
    chair.position.set(-0.15, 0, 0.95); g.add(chair);
    g.position.set(x, 0, z);
    scene.add(g);
    return { g, scr, glow, label, seatWorld: new THREE.Vector3(x - 0.15, 0.68, z + 0.85) };
  }

  // ---------- Q 版角色占位（GLB 缺失时自动回退） ----------
  function makeMark(type, color, k = 1) {
    const s = new THREE.Shape();
    if (type === 'star') {
      const R = 0.2, r = 0.055;
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4 + Math.PI / 2;
        const rr = i % 2 ? r : R;
        const px = Math.cos(a) * rr, py = Math.sin(a) * rr;
        i ? s.lineTo(px, py) : s.moveTo(px, py);
      }
    } else if (type === 'wave') {
      s.moveTo(-0.2, -0.03); s.quadraticCurveTo(-0.1, 0.14, 0, -0.03); s.quadraticCurveTo(0.1, -0.2, 0.2, -0.03);
      s.lineTo(0.2, 0.05); s.quadraticCurveTo(0.1, -0.12, 0, 0.05); s.quadraticCurveTo(-0.1, 0.22, -0.2, 0.05); s.lineTo(-0.2, -0.03);
    } else if (type === 'burst') {
      for (let i = 0; i < 16; i++) {
        const a = (i * Math.PI) / 8;
        const rr = i % 2 ? 0.09 : 0.2;
        const px = Math.cos(a) * rr, py = Math.sin(a) * rr;
        i ? s.lineTo(px, py) : s.moveTo(px, py);
      }
    } else if (type === 'crescent') {
      s.absarc(0, 0, 0.18, 0, Math.PI * 2, false);
      const h = new THREE.Path(); h.absarc(0.08, 0.045, 0.15, 0, Math.PI * 2, true); s.holes.push(h);
    } else if (type === 'bar') {
      s.moveTo(-0.19, -0.1); s.lineTo(0.08, 0.19); s.lineTo(0.19, 0.19); s.lineTo(-0.08, -0.1); s.lineTo(-0.19, -0.1);
    } else if (type === 'ring') {
      s.absarc(0, 0, 0.18, 0, Math.PI * 2, false);
      const h = new THREE.Path(); h.absarc(0, 0, 0.1, 0, Math.PI * 2, true); s.holes.push(h);
    }
    const g = new THREE.ExtrudeGeometry(s, {
      depth: 0.03, bevelEnabled: true, bevelThickness: 0.01, bevelSize: 0.01, bevelSegments: 1, curveSegments: 16,
    });
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color, roughness: 0.4, emissive: color, emissiveIntensity: 0.2 }));
    m.scale.setScalar(k);
    return m;
  }

  function gradientMat(c1, c2) {
    const cv = document.createElement('canvas'); cv.width = 4; cv.height = 128;
    const x = cv.getContext('2d');
    const gr = x.createLinearGradient(0, 0, 0, 128); gr.addColorStop(0, c1); gr.addColorStop(1, c2);
    x.fillStyle = gr; x.fillRect(0, 0, 4, 128);
    const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace;
    return new THREE.MeshStandardMaterial({ map: t, roughness: 0.5 });
  }

  function chibi({ body, hair, skin = 0xfff1e6, mark, markColor = 0xffffff, acc }) {
    const g = new THREE.Group();
    const bodyM = body && body.isMaterial ? body : mat(body, { roughness: 0.5 });
    const hairM = hair === undefined ? bodyM : (hair && hair.isMaterial ? hair : mat(hair, { roughness: 0.45 }));
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.4, 0.3, 8, 24), bodyM);
    torso.position.y = 0.6; torso.scale.set(1, 1, 0.85); torso.castShadow = true; g.add(torso);
    const legs = [];
    [-0.18, 0.18].forEach(lx => {
      const l = new THREE.Mesh(new THREE.CapsuleGeometry(0.13, 0.28, 4, 12), bodyM);
      l.rotation.x = Math.PI / 2; l.position.set(lx, 0.3, 0.35); l.castShadow = true; g.add(l); legs.push(l);
    });
    const hd = new THREE.Group(); hd.position.y = 1.5; g.add(hd);
    const headM = new THREE.Mesh(new THREE.SphereGeometry(0.62, 40, 30), mat(skin, { roughness: 0.6 }));
    headM.scale.set(1.05, 0.95, 1); headM.castShadow = true; hd.add(headM);
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.66, 40, 20, 0, Math.PI * 2, 0, Math.PI * 0.4), hairM);
    cap.scale.set(1.05, 0.98, 1.02); cap.rotation.x = -0.32; cap.castShadow = true; hd.add(cap);
    const bh = new THREE.Mesh(new THREE.SphereGeometry(0.645, 32, 20, Math.PI, Math.PI, 0, Math.PI * 0.68), hairM);
    bh.position.z = -0.03; bh.scale.set(1.05, 0.98, 1.02); hd.add(bh);
    const eyeM = mat(0x262a35, { roughness: 0.25 });
    const hiM = new THREE.MeshBasicMaterial({ color: 0xffffff });
    [-0.21, 0.21].forEach(ex => {
      const e = new THREE.Mesh(new THREE.SphereGeometry(0.075, 16, 12), eyeM);
      e.scale.set(1, 1.4, 0.5); e.position.set(ex, -0.06, 0.575); hd.add(e);
      const h = new THREE.Mesh(new THREE.SphereGeometry(0.022, 8, 6), hiM);
      h.position.set(ex + 0.025, -0.02, 0.61); hd.add(h);
    });
    const blushM = mat(0xffb3a8, { roughness: 0.9, transparent: true, opacity: 0.75 });
    [-0.36, 0.36].forEach(ex => {
      const b = new THREE.Mesh(new THREE.CircleGeometry(0.075, 18), blushM);
      b.position.set(ex, -0.2, 0.53); b.rotation.y = ex > 0 ? 0.6 : -0.6; hd.add(b);
    });
    const mouth = new THREE.Mesh(new THREE.TorusGeometry(0.05, 0.012, 6, 12, Math.PI), eyeM);
    mouth.rotation.z = Math.PI; mouth.position.set(0, -0.2, 0.6); hd.add(mouth);
    const mk = makeMark(mark, markColor, 1.15); mk.position.set(0, 0.68, 0.33); g.add(mk);
    const mkB = makeMark(mark, markColor, 1.0); mkB.position.set(0, 0.62, -0.33); mkB.rotation.y = Math.PI; g.add(mkB);
    const arms = [];
    [-1, 1].forEach(sd => {
      const a = new THREE.Mesh(new THREE.CapsuleGeometry(0.11, 0.3, 4, 10), bodyM);
      a.position.set(sd * 0.47, 0.68, 0.05); a.rotation.z = sd * 0.35; a.castShadow = true; g.add(a); arms.push(a);
    });
    if (acc) acc(hd, g);
    g.userData = { hd, torso, arms, legs, mouth };
    return g;
  }

  const ACC = {
    gemini: (hd) => {
      const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.42, 8), mat(0xb9b4ff));
      stem.position.set(0.12, 0.78, -0.02); stem.rotation.z = -0.2; hd.add(stem);
      const st = makeMark('star', 0xffd76a, 1.2); st.position.set(0.17, 1.02, -0.03); hd.add(st);
      hd.userData.antenna = st;
    },
    deepseek: (hd, g) => {
      const s = new THREE.Shape();
      s.moveTo(0, 0); s.quadraticCurveTo(0.15, 0.5, -0.35, 0.75); s.quadraticCurveTo(-0.2, 0.35, -0.45, 0); s.lineTo(0, 0);
      const fin = new THREE.Mesh(
        new THREE.ExtrudeGeometry(s, { depth: 0.08, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2 }),
        mat(0x5d7fe0, { roughness: 0.45 })
      );
      fin.rotation.y = Math.PI / 2; fin.position.set(-0.04, 0.72, -0.18); fin.castShadow = true; g.add(fin);
      const tip = new THREE.Mesh(new THREE.SphereGeometry(0.62 * 1.08, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.16), mat(0xe8efff));
      tip.rotation.x = -0.32; hd.add(tip);
    },
    claude: (hd) => {
      const hood = new THREE.Mesh(
        new THREE.SphereGeometry(0.76, 40, 24, Math.PI * 0.9, Math.PI * 1.2, 0, Math.PI * 0.72),
        mat(0xe58a4e, { roughness: 0.6, side: THREE.DoubleSide })
      );
      hood.position.z = -0.06;
      const top = new THREE.Mesh(new THREE.SphereGeometry(0.75, 40, 16, 0, Math.PI * 2, 0, Math.PI * 0.3), mat(0xe58a4e, { roughness: 0.6 }));
      top.rotation.x = -0.35; hd.add(top);
      const rim = new THREE.Mesh(new THREE.TorusGeometry(0.7, 0.07, 10, 40, Math.PI * 1.1), mat(0xf6b78a));
      rim.rotation.z = -Math.PI * 0.05; rim.position.set(0, -0.02, 0.12); hd.add(rim);
      hood.castShadow = true; hd.add(hood);
      [-1, 1].forEach(sd => {
        const b = new THREE.Mesh(new THREE.SphereGeometry(0.17, 16, 12), mat(0xe58a4e));
        b.position.set(sd * 0.5, 0.55, -0.1); hd.add(b);
      });
    },
    kimi: (hd) => {
      const c = makeMark('crescent', 0xffd76a, 0.95);
      c.position.set(-0.5, 0.32, 0.36); c.rotation.y = -0.7; c.rotation.z = 0.3; hd.add(c);
      const bun = new THREE.Mesh(new THREE.SphereGeometry(0.22, 20, 14), mat(0xb7aee0));
      bun.position.set(0, 0.55, -0.42); hd.add(bun);
    },
    zhipu: (hd) => {
      const v = new THREE.Mesh(
        new THREE.CylinderGeometry(0.67, 0.67, 0.2, 40, 1, true, -Math.PI * 0.42, Math.PI * 0.84),
        new THREE.MeshStandardMaterial({
          color: 0x58d6ff, roughness: 0.1, metalness: 0.3, transparent: true, opacity: 0.75,
          emissive: 0x2aa8e0, emissiveIntensity: 0.35, side: THREE.DoubleSide,
        })
      );
      v.position.set(0, 0.02, 0); hd.add(v);
      const band = new THREE.Mesh(new THREE.TorusGeometry(0.665, 0.04, 8, 48), mat(0x1c2350));
      band.rotation.x = Math.PI / 2; band.position.y = 0.13; hd.add(band);
    },
    leader: (hd) => {
      const h = new THREE.Mesh(
        new THREE.TorusGeometry(0.42, 0.05, 12, 48),
        new THREE.MeshStandardMaterial({ color: 0x3fd08f, emissive: 0x27c07d, emissiveIntensity: 0.6, roughness: 0.3 })
      );
      h.rotation.x = Math.PI / 2 - 0.15; h.position.y = 0.95; hd.add(h); hd.userData.halo = h;
    },
  };

  // ---------- 场景布局：右侧 2×3 工位 + 左侧 3 功能格（咖啡吧 / 圆桌会议室 / 休息沙发角） ----------
  const FIG_SCALE = 0.66;
  const FIG_H = 2.12 * FIG_SCALE;
  const COLX = [1.2, 4.9];
  const ROWZ = [-4.5, 0.0, 4.5];

  const stations = {
    leader:   workDesk(COLX[0], ROWZ[0], 'off', { papers: true }),
    gemini:   workDesk(COLX[1], ROWZ[0], 'off'),
    claude:   workDesk(COLX[0], ROWZ[1], 'off', { folder: true }),
    deepseek: workDesk(COLX[1], ROWZ[1], 'off'),
    kimi:     workDesk(COLX[0], ROWZ[2], 'off'),
    zhipu:    workDesk(COLX[1], ROWZ[2], 'off', { cup: true }),
  };
  plant(6.9, -5.8, 1.0);
  plant(6.9, 5.9, 0.9);

  const ZX = -3.5, ZW = 4.2, ZD = 4.3;
  tile(ZX, ROWZ[0], ZW, ZD);            // 咖啡吧
  tile(ZX, ROWZ[1], ZW, ZD, 0xf1f0f8);  // 圆桌会议室
  tile(ZX, ROWZ[2], ZW, ZD);            // 休息沙发角
  scene.add(box(0.02, 0.02, 13.4, mat(0xdcdde1), -1.05, 0.01, 0.0));

  // 1) 咖啡吧（后格）
  const cz = ROWZ[0];
  const counter = rbox(3.8, 1.0, 0.75, 0.04, white);
  counter.position.set(ZX, 0.05, cz - 1.05); scene.add(counter);
  scene.add(box(3.8, 0.01, 0.01, mgrey, ZX, 0.55, cz - 0.67));
  const cupM = mat(0x9a6a48), cupW = mat(0xf2ede6);
  for (let i = 0; i < 7; i++) {
    const c = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.06, 0.17, 14), i % 3 ? cupM : cupW);
    c.position.set(ZX + (i % 4) * 0.24 + (i > 3 ? 0.14 : 0), 1.15, cz - 1.15 + (i > 3 ? 0.22 : 0));
    c.castShadow = true; scene.add(c);
  }
  const machine = new THREE.Group();
  machine.add(box(0.6, 0.55, 0.45, mat(0xd9dbe0, { roughness: 0.4, metalness: 0.4 }), 0, 0.28, 0));
  machine.add(box(0.5, 0.08, 0.2, black, 0, 0.35, 0.2));
  machine.position.set(ZX + 1.5, 1.05, cz - 1.12); scene.add(machine);
  const stool = (x, z) => {
    const g = new THREE.Group();
    const s = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.26, 0.07, 22), white);
    s.position.y = 0.72; s.castShadow = true; g.add(s);
    g.add(box(0.05, 0.7, 0.05, mgrey, 0, 0.36, 0));
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.03, 20), mgrey);
    b.position.y = 0.02; g.add(b);
    g.position.set(x, 0, z); scene.add(g);
  };
  stool(ZX - 0.6, cz + 0.05);
  stool(ZX + 0.6, cz + 0.05);

  // 2) 圆桌会议室（中格：圆形会议桌 + 中央状态光环 + 6 席环绕圆椅）
  const rtz = ROWZ[1];
  const rtGroup = new THREE.Group();
  rtGroup.position.set(ZX, 0.05, rtz);
  scene.add(rtGroup);

  const tableTop = new THREE.Mesh(new THREE.CylinderGeometry(1.02, 1.02, 0.08, 40), white);
  tableTop.position.y = 0.92; tableTop.castShadow = true; tableTop.receiveShadow = true;
  rtGroup.add(tableTop);
  const tableLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.28, 0.88, 24), lgrey);
  tableLeg.position.y = 0.44; tableLeg.castShadow = true;
  rtGroup.add(tableLeg);

  const rtRingMat = new THREE.MeshStandardMaterial({
    color: 0xd8d6e6,
    emissive: 0x6b4ce6,
    emissiveIntensity: 0.05,
    roughness: 0.35,
  });
  const rtRing = new THREE.Mesh(new THREE.TorusGeometry(0.46, 0.032, 12, 48), rtRingMat);
  rtRing.rotation.x = Math.PI / 2;
  rtRing.position.y = 0.975;
  rtGroup.add(rtRing);

  const rtLight = new THREE.PointLight(0x7c5cff, 0, 4.2);
  rtLight.position.set(0, 2.2, 0);
  rtGroup.add(rtLight);

  const rtLabelAnchor = new THREE.Object3D();
  rtLabelAnchor.position.set(0, 1.65, -1.65);
  rtGroup.add(rtLabelAnchor);

  const RT_SEATS = [];
  const SEAT_COUNT = 6;
  const SEAT_RADIUS = 1.48;
  for (let i = 0; i < SEAT_COUNT; i++) {
    const angle = (i * Math.PI * 2) / SEAT_COUNT - Math.PI / 2;
    const sx = Math.cos(angle) * SEAT_RADIUS;
    const sz = Math.sin(angle) * SEAT_RADIUS;
    const ch = new THREE.Group();
    const sMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.26, 0.08, 20), white);
    sMesh.position.y = 0.58; sMesh.castShadow = true; ch.add(sMesh);
    ch.add(box(0.05, 0.56, 0.05, mgrey, 0, 0.29, 0));
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.03, 18), mgrey);
    base.position.y = 0.02; ch.add(base);
    ch.position.set(sx, 0, sz);
    rtGroup.add(ch);
    // 面向圆桌中心（+Z 为角色正面，故 atan2(-sx, -sz)）
    RT_SEATS.push({
      p: [ZX + sx, 0.65, rtz + sz],
      r: Math.atan2(-sx, -sz),
    });
  }

  // 3) 休息沙发角（前格：沙发 + 懒人沙发 + 边桌）
  const lz = ROWZ[2];
  const lounge = new THREE.Group();
  const sofaM = mat(0xeceef1);
  lounge.add(rbox(2.3, 0.42, 0.95, 0.16, sofaM));
  const sback = rbox(2.3, 0.95, 0.26, 0.1, sofaM); sback.position.set(0, 0, -0.4); lounge.add(sback);
  [-1.05, 1.05].forEach(ax => {
    const a = rbox(0.22, 0.65, 0.95, 0.08, sofaM); a.position.set(ax, 0, 0); lounge.add(a);
  });
  lounge.position.set(ZX - 0.55, 0.05, lz - 0.85); scene.add(lounge);

  const bean = new THREE.Mesh(new THREE.SphereGeometry(0.56, 26, 18), mat(0xe4e6ea, { roughness: 1 }));
  bean.scale.set(1.12, 0.52, 1.04);
  bean.position.set(ZX + 1.08, 0.34, lz + 0.55);
  bean.castShadow = true; bean.receiveShadow = true;
  scene.add(bean);

  const st = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.05, 24), white);
  st.position.set(ZX + 1.25, 0.62, lz - 0.65); st.castShadow = true; scene.add(st);
  scene.add(box(0.04, 0.6, 0.04, mgrey, ZX + 1.25, 0.31, lz - 0.65));
  plant(ZX - 1.55, lz + 1.15, 0.78);

  // ---------- 成员构建 ----------
  const DEF = {
    leader:   { body: 0xf7f8f6, hair: 0x7fd6ac, mark: 'ring', markColor: 0x19a974 },
    gemini:   { body: gradientMat('#8b6cf0', '#4f86f7'), hair: gradientMat('#6c7cf7', '#9a74f2'), mark: 'star', markColor: 0xffffff },
    deepseek: { body: 0x2f57c8, hair: 0x2447a8, mark: 'wave', markColor: 0xd9e6ff },
    claude:   { body: 0xe9834a, hair: 0x8a4a2a, mark: 'burst', markColor: 0xfff1e4 },
    kimi:     { body: 0xd2cdee, hair: 0xb7aee0, mark: 'crescent', markColor: 0x5a4fa8 },
    zhipu:    { body: 0x23295a, hair: 0x151a3d, mark: 'bar', markColor: 0x7fd8ff },
  };

  const IDLE_SPOTS = {
    leader:   { p: [ZX + 1.55, 0, rtz - 1.35], r: -0.25 },
    gemini:   { p: [ZX + 0.95, 0.78, cz + 0.05], r: 0 },
    claude:   { p: [ZX - 1.05, 0, lz + 1.35], r: 0.2 },
    deepseek: { p: [ZX - 1.15, 0.78, cz + 0.05], r: 0 },
    kimi:     { p: [ZX + 1.25, 0.48, lz + 0.55], r: -0.2 },
    zhipu:    { p: [ZX - 0.85, 0.47, lz - 0.85], r: 0 },
  };

  const members = {};
  const figs = {};
  const seatInfo = {};
  const swapped = {};
  const mixers = [];

  function createMember(k, appearance, accessory, spot) {
    const mover = new THREE.Group();
    mover.visible = false;
    scene.add(mover);
    const holder = new THREE.Group();
    mover.add(holder);
    const f = chibi({ ...appearance, acc: accessory });
    f.scale.setScalar(FIG_SCALE);
    holder.add(f);
    figs[k] = f;
    mover.position.fromArray(spot.p);
    mover.rotation.y = spot.r;
    members[k] = {
      k,
      mover,
      holder,
      status: 'idle',
      taskText: '空闲',
      bubble: '',
      name: k,
      anim: null,
      seatIdx: -1,
    };
  }
  Object.keys(DEF).forEach(k => createMember(k, DEF[k], ACC[k], IDLE_SPOTS[k]));

  // DeepSeek 咖啡杯：空闲端在手里，工作放桌边
  const cup = new THREE.Group();
  const cupB = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.11, 0.26, 16), white);
  cupB.castShadow = true; cup.add(cupB);
  const coffee = new THREE.Mesh(new THREE.CircleGeometry(0.12, 16), mat(0x6b4a33));
  coffee.rotation.x = -Math.PI / 2; coffee.position.y = 0.13; cup.add(coffee);
  cup.position.set(0.42, 0.85, 0.35);
  figs.deepseek.add(cup);
  const deskCup = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.07, 0.18, 14), white);
  deskCup.position.set(-0.8, 1.18, 0.1); deskCup.castShadow = true; deskCup.visible = false;
  stations.deepseek.g.add(deskCup);

  function applySeatedClip(id, seated) {
    const si = seatInfo[id];
    if (!si) return;
    const m = members[id];
    if (seated) {
      const k = SEATED_HEIGHT / TARGET_HEIGHT;
      si.wrap.scale.setScalar(k);
      m.holder.position.y = SEAT_TOP - HIP_FRAC[id] * SEATED_HEIGHT - m.mover.position.y;
      m.holder.position.z = 0.14;
      si.plane.constant = -SEAT_TOP;
    } else {
      si.wrap.scale.setScalar(1);
      m.holder.position.y = 0;
      m.holder.position.z = 0;
      si.plane.constant = 1e4;
    }
  }

  // ---------- 本地 GLB 加载（优先走 preload readModel，其次 HTTP loadAsync） ----------
  function mountGltf(key, gltf) {
    const m = gltf.scene;
    m.traverse(o => {
      if (o.isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        const mt = o.material;
        if (mt && mt.isMeshStandardMaterial) {
          mt.metalness = 0;
          mt.metalnessMap = null;
          mt.needsUpdate = true;
        }
      }
    });
    const b = new THREE.Box3().setFromObject(m);
    const size = new THREE.Vector3();
    b.getSize(size);
    m.scale.setScalar(TARGET_HEIGHT / (size.y || 1));
    const b2 = new THREE.Box3().setFromObject(m);
    const c = new THREE.Vector3();
    b2.getCenter(c);
    m.position.set(-c.x, -b2.min.y, -c.z);
    const wrap = new THREE.Group();
    wrap.add(m);
    wrap.rotation.y = MODEL_ROT_Y[key] || 0;
    figs[key].visible = false;
    members[key].holder.add(wrap);
    swapped[key] = true;
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 1e4);
    m.traverse(o => {
      if (o.isMesh) {
        o.material.clippingPlanes = [plane];
        o.material.clipShadows = true;
        o.material.needsUpdate = true;
      }
    });
    seatInfo[key] = { wrap, plane };
    if ((WORKING_STATES.has(members[key].status) || members[key].status === 'roundtable') && !members[key].anim) {
      applySeatedClip(key, true);
    }
    if (gltf.animations && gltf.animations.length) {
      const mx = new THREE.AnimationMixer(m);
      mx.clipAction(gltf.animations[0]).play();
      mixers.push(mx);
    }
  }

  const loader = new GLTFLoader();
  Object.entries(MODEL_FILES).forEach(async ([key, filename]) => {
    try {
      if (window.office3dApi && typeof window.office3dApi.readModel === 'function') {
        const res = await window.office3dApi.readModel(filename);
        if (res && res.ok && res.data) {
          const bytes = res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data);
          const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          loader.parse(buf, '', gltf => mountGltf(key, gltf), () => {});
          return;
        }
      }
      if (location.protocol !== 'file:') {
        const gltf = await loader.loadAsync(`./models/${filename}`);
        mountGltf(key, gltf);
      }
    } catch {
      // 模型文件缺失时静默保留 Q 版占位
    }
  });

  // ---------- 浮标 DOM ----------
  const labelNodes = {};
  function createMemberLabel(k) {
    const el = document.createElement('div');
    el.className = 'lbl idle';
    el.hidden = true;
    const bubEl = document.createElement('div');
    bubEl.className = 'bub';
    bubEl.style.display = 'none';
    const pillEl = document.createElement('div');
    pillEl.className = 'lbl-pill';
    const nameEl = document.createElement('b');
    const subEl = document.createElement('span');
    pillEl.append(nameEl, subEl);
    el.append(bubEl, pillEl);
    overlay.appendChild(el);
    labelNodes[k] = { el, bubEl, pillEl, nameEl, subEl };
  }
  Object.keys(DEF).forEach(createMemberLabel);

  const roomTag = document.createElement('div');
  roomTag.className = 'room-tag';
  roomTag.textContent = '圆桌会议室';
  overlay.appendChild(roomTag);

  const zz = document.createElement('div');
  zz.className = 'zz';
  zz.textContent = 'z z';
  zz.style.display = 'none';
  overlay.appendChild(zz);

  const clock = new THREE.Clock();
  let roundtableActive = false;
  let currentSpeakerId = null;

  function targetPoseForMember(id, status, seatIdx) {
    if (status === 'roundtable') {
      const slot = RT_SEATS[(seatIdx >= 0 ? seatIdx : 0) % RT_SEATS.length];
      return { p: slot.p, r: slot.r, seated: true };
    }
    if (WORKING_STATES.has(status) && stations[id]) {
      return { p: stations[id].seatWorld.toArray(), r: Math.PI, seated: true };
    }
    return { p: IDLE_SPOTS[id].p, r: IDLE_SPOTS[id].r, seated: false };
  }

  function applyState(state) {
    if (!state) return;
    roundtableActive = Boolean(state.roundtable && state.roundtable.active);
    currentSpeakerId = (state.roundtable && state.roundtable.speakerId) || null;
    const rtParticipants = (state.roundtable && Array.isArray(state.roundtable.participants))
      ? state.roundtable.participants
      : [];

    // 更新圆桌会议室灯光与标签
    rtRingMat.emissiveIntensity = roundtableActive ? 0.7 : 0.05;
    rtRingMat.color.setHex(roundtableActive ? 0xb4a4ff : 0xd8d6e6);
    rtLight.intensity = roundtableActive ? 1.15 : 0;
    roomTag.className = 'room-tag' + (roundtableActive ? ' active' : '');
    roomTag.textContent = roundtableActive
      ? `圆桌会议室 ${state.roundtable.phaseLabel || '讨论中'}`
      : '圆桌会议室';

    const knownSlots = { openai: 'leader', leader: 'leader', gemini: 'gemini', deepseek: 'deepseek',
      claude: 'claude', kimi: 'kimi', zhipu: 'zhipu' };
    const bySlot = {};
    let extra = 0;
    for (const dto of Object.values(state.members || {})) {
      let slot = Object.hasOwn(knownSlots, dto.provider || dto.id) ? knownSlots[dto.provider || dto.id] : null;
      if (!slot || bySlot[slot]) {
        const index = extra++;
        slot = 'extra-' + index;
        if (!members[slot]) {
          const col = index % 4;
          IDLE_SPOTS[slot] = { p: [ZX - 2.4 + col * 1.6, 0, lz - 2 - Math.floor(index / 4) * 1.3], r: 0 };
          createMember(slot, { body: 0x666b90, hair: 0x4f4e69, mark: 'ring', markColor: 0xe9eaff }, undefined, IDLE_SPOTS[slot]);
          createMemberLabel(slot);
        }
      }
      bySlot[slot] = dto;
    }
    Object.keys(members).forEach(id => {
      const m = members[id];
      const dto = bySlot[id];
      const node = labelNodes[id];
      m.mover.visible = Boolean(dto);
      node.el.hidden = !dto;
      if (!dto) return;
      m.memberId = dto.id;
      node.el.dataset.memberId = dto.id;

      const nextStatus = dto.status || 'idle';
      const seatIdx = nextStatus === 'roundtable' ? Math.max(0, rtParticipants.indexOf(dto.id)) : -1;
      const moved = m.status !== nextStatus || m.seatIdx !== seatIdx;

      m.name = dto.name || m.name;
      m.taskText = dto.taskText || '';
      m.bubble = dto.bubble || '';
      m.status = nextStatus;
      m.seatIdx = seatIdx;

      if (moved) {
        const tgt = targetPoseForMember(id, nextStatus, seatIdx);
        if (!tgt.seated) applySeatedClip(id, false);
        m.anim = {
          from: m.mover.position.clone(),
          to: new THREE.Vector3().fromArray(tgt.p),
          rf: m.mover.rotation.y,
          rt: tgt.r,
          seated: tgt.seated,
          t0: clock.elapsedTime,
        };
      }

      // 更新工位屏幕与氛围光
      const st = stations[id];
      if (st) {
        const scrKind = statusToScreenKind(id, nextStatus);
        st.scr.kind = scrKind;
        st.scr.title = m.taskText || m.name;
        st.scr.draw();
        st.glow.color.setHex(GLOWC[scrKind] || 0x5fe39a);
        st.glow.intensity = scrKind === 'off' ? 0 : 0.9;
      }

      if (id === 'deepseek') {
        const atDesk = WORKING_STATES.has(nextStatus);
        cup.visible = nextStatus === 'idle';
        deskCup.visible = atDesk;
      }

      // 更新浮标文字
      node.nameEl.textContent = m.name;
      node.subEl.textContent = m.taskText || nextStatus;
      node.el.className = `lbl ${nextStatus}${currentSpeakerId === dto.id && roundtableActive ? ' speaking' : ''}`;
      if (m.bubble) {
        node.bubEl.textContent = m.bubble;
        node.bubEl.style.display = '';
      } else {
        node.bubEl.style.display = 'none';
      }
    });
  }

  const projVec = new THREE.Vector3();
  function project(obj, yOffset) {
    obj.getWorldPosition(projVec);
    projVec.y += yOffset;
    projVec.project(camera);
    return [(projVec.x * 0.5 + 0.5) * W(), (-projVec.y * 0.5 + 0.5) * H()];
  }

  let rafId = null;
  let running = false;
  let lastScr = 0;

  function tick() {
    if (!running) return;
    const dt = clock.getDelta();
    const t = clock.elapsedTime;
    mixers.forEach(mx => mx.update(dt));

    const visibleMembers = Object.values(members).filter(m => m.mover.visible);
    visibleMembers.forEach(m => {
      const a = m.anim;
      if (a) {
        const p = Math.min(1, (t - a.t0) / MOVE_DUR);
        const e = easeInOut(p);
        m.mover.position.lerpVectors(a.from, a.to, e);
        m.mover.position.y += Math.sin(p * Math.PI) * 0.32 + Math.abs(Math.sin(p * Math.PI * 5)) * 0.05;
        const dir = Math.atan2(a.to.x - a.from.x, a.to.z - a.from.z);
        m.mover.rotation.y = p < 0.5
          ? a.rf + (dir - a.rf) * easeInOut(p * 2)
          : dir + (a.rt - dir) * easeInOut((p - 0.5) * 2);
        if (p >= 1) {
          m.mover.position.copy(a.to);
          m.mover.rotation.y = a.rt;
          m.anim = null;
          applySeatedClip(m.k, a.seated);
        }
      }

      // 占位角色按真实状态做差异化动作
      if (!swapped[m.k]) {
        const u = figs[m.k].userData;
        const settled = !m.anim;
        if (settled && m.status === 'writing') {
          figs[m.k].rotation.x = 0;
          u.hd.rotation.set(0.08, 0, 0);
          u.arms[0].rotation.set(-1.15 + Math.sin(t * 14 + m.k.length) * 0.16, 0, -0.3);
          u.arms[0].position.set(-0.36, 0.72, 0.28);
          u.arms[1].rotation.set(-1.15 + Math.cos(t * 14 + m.k.length) * 0.16, 0, 0.3);
          u.arms[1].position.set(0.36, 0.72, 0.28);
        } else if (settled && m.status === 'testing') {
          figs[m.k].rotation.x = 0;
          u.hd.rotation.set(0.04 + Math.sin(t * 3.2) * 0.08, 0, 0);
          u.arms[0].rotation.set(-0.85, 0, -0.28);
          u.arms[0].position.set(-0.4, 0.7, 0.22);
          u.arms[1].rotation.set(-0.85, 0, 0.28);
          u.arms[1].position.set(0.4, 0.7, 0.22);
        } else if (settled && m.status === 'reviewing') {
          figs[m.k].rotation.x = 0;
          u.hd.rotation.set(0.05, Math.sin(t * 1.4 + m.k.length) * 0.18, 0);
          u.arms[0].rotation.set(-0.7, 0, -0.32);
          u.arms[0].position.set(-0.42, 0.68, 0.18);
          u.arms[1].rotation.set(-0.7, 0, 0.32);
          u.arms[1].position.set(0.42, 0.68, 0.18);
        } else if (settled && m.status === 'roundtable') {
          figs[m.k].rotation.x = 0;
          const isSpeaker = currentSpeakerId === m.memberId;
          const nod = isSpeaker ? Math.sin(t * 6.5) * 0.12 : Math.sin(t * 1.5 + m.k.length) * 0.04;
          u.hd.rotation.set(nod, Math.sin(t * 0.9 + m.k.length) * 0.1, 0);
          u.arms[0].rotation.set(isSpeaker ? -0.9 + Math.sin(t * 7) * 0.15 : -0.45, 0, -0.32);
          u.arms[0].position.set(-0.44, 0.68, 0.12);
          u.arms[1].rotation.set(isSpeaker ? -0.9 + Math.cos(t * 7) * 0.15 : -0.45, 0, 0.32);
          u.arms[1].position.set(0.44, 0.68, 0.12);
        } else if (settled && m.status === 'resting') {
          figs[m.k].rotation.x = m.k === 'kimi' ? -0.3 : 0;
          u.torso.scale.y = 1 + Math.sin(t * 1.6) * 0.025;
          u.hd.rotation.set(-0.08, 0, 0.28 + Math.sin(t * 0.7) * 0.05);
        } else {
          figs[m.k].rotation.x = 0;
          u.torso.scale.y = 1;
          if (m.k === 'deepseek' && settled) {
            const lift = Math.max(0, Math.sin(t * 0.8));
            cup.position.set(0.42 - lift * 0.2, 0.85 + lift * 0.45, 0.35 + lift * 0.15);
            u.arms[0].rotation.set(0, 0, -0.35); u.arms[0].position.set(-0.47, 0.68, 0.05);
            u.arms[1].rotation.set(-0.9 - lift * 0.8, 0, 0.3); u.arms[1].position.set(0.47, 0.68, 0.05);
            u.hd.rotation.set(-0.14 - lift * 0.1, 0, 0);
          } else {
            u.arms[0].rotation.set(0, 0, -0.35); u.arms[0].position.set(-0.47, 0.68, 0.05);
            u.arms[1].rotation.set(0, 0, 0.35); u.arms[1].position.set(0.47, 0.68, 0.05);
            u.hd.rotation.set(0, Math.sin(t * 0.7 + m.k.length) * 0.08, 0);
          }
        }
      }
    });

    if (!swapped.gemini && figs.gemini.userData.hd.userData.antenna) {
      figs.gemini.userData.hd.userData.antenna.rotation.y = t * 2;
    }
    if (!swapped.leader && figs.leader.userData.hd.userData.halo) {
      figs.leader.userData.hd.userData.halo.position.y = 0.95 + Math.sin(t * 2) * 0.04;
    }

    if (roundtableActive) {
      rtRingMat.emissiveIntensity = 0.55 + Math.sin(t * 3.0) * 0.25;
    }

    if (t - lastScr > 0.15) {
      lastScr = t;
      Object.values(stations).forEach(st => {
        if (st.scr.kind.startsWith('code') || st.scr.kind === 'test') {
          st.scr.scroll += 0.25;
          st.scr.draw();
        }
      });
    }

    controls.update();
    renderer.render(scene, camera);

    // C7：2D 屏幕空间防重叠与避开人物解算（避免相邻标签互叠、避免标签被人物遮挡）
    const stageW = W();
    const stageH = H();
    const hudEl = document.querySelector('.hud');
    const maxX = Math.max(220, stageW - (hudEl ? hudEl.offsetWidth : 0) - 14);
    const minY = IS_EMBEDDED ? 16 : 52;
    const maxY = Math.max(120, stageH - 12);

    const charBoxes = visibleMembers.map(m => {
      const topH = swapped[m.k] ? TARGET_HEIGHT : FIG_H;
      const [hx, hy] = project(m.mover, topH);
      const [fx, fy] = project(m.mover, 0.05);
      const cx = (hx + fx) * 0.5;
      return {
        k: m.k,
        l: cx - 28,
        r: cx + 28,
        t: Math.min(hy, fy) - 6,
        b: Math.max(hy, fy) + 4,
      };
    });

    const items = visibleMembers.map(m => {
      const node = labelNodes[m.k];
      const atDesk = WORKING_STATES.has(m.status) && stations[m.k] && !m.anim;
      const [ax, ay] = atDesk
        ? project(stations[m.k].label, 0.12)
        : project(m.mover, (swapped[m.k] ? TARGET_HEIGHT : FIG_H) + 0.36);
      const w = Math.max(78, node.el.offsetWidth || 96);
      const h = Math.max(32, node.el.offsetHeight || 38);
      return {
        k: m.k,
        node,
        x: Math.max(w * 0.5 + 10, Math.min(maxX - w * 0.5, ax)),
        y: Math.max(minY + h, Math.min(maxY, ay)),
        w,
        h,
      };
    });

    // 迭代分离：先避开其他人物轮廓，再两两标签防重叠
    for (let iter = 0; iter < 14; iter++) {
      let movedAny = false;
      for (const it of items) {
        const l = it.x - it.w * 0.5 - 4;
        const r = it.x + it.w * 0.5 + 4;
        const top = it.y - it.h - 4;
        const bot = it.y + 2;
        for (const cb of charBoxes) {
          if (cb.k === it.k) continue;
          if (l < cb.r && r > cb.l && top < cb.b && bot > cb.t) {
            const pushUp = bot - cb.t + 6;
            const pushLeft = r - cb.l + 6;
            const pushRight = cb.r - l + 6;
            if (it.y - pushUp >= minY + it.h) {
              it.y -= Math.min(pushUp, 14);
            } else if (pushLeft <= pushRight && it.x - pushLeft >= it.w * 0.5 + 10) {
              it.x -= Math.min(pushLeft, 16);
            } else {
              it.x += Math.min(pushRight, 16);
            }
            movedAny = true;
          }
        }
      }

      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i];
          const b = items[j];
          const padX = 8;
          const padY = 6;
          const overlapX = (a.w + b.w) * 0.5 + padX - Math.abs(a.x - b.x);
          const aCy = a.y - a.h * 0.5;
          const bCy = b.y - b.h * 0.5;
          const overlapY = (a.h + b.h) * 0.5 + padY - Math.abs(aCy - bCy);
          if (overlapX > 0 && overlapY > 0) {
            movedAny = true;
            if (overlapY <= overlapX * 0.85) {
              const dy = overlapY * 0.55;
              if (aCy <= bCy) { a.y -= dy; b.y += dy; }
              else { a.y += dy; b.y -= dy; }
            } else {
              const dx = overlapX * 0.55;
              if (a.x <= b.x) { a.x -= dx; b.x += dx; }
              else { a.x += dx; b.x -= dx; }
            }
          }
        }
      }

      for (const it of items) {
        it.x = Math.max(it.w * 0.5 + 10, Math.min(maxX - it.w * 0.5, it.x));
        it.y = Math.max(minY + it.h, Math.min(maxY, it.y));
      }
      if (!movedAny) break;
    }

    for (const it of items) {
      it.node.el.style.transform = `translate(${Math.round(it.x)}px, ${Math.round(it.y)}px) translate(-50%, -100%)`;
    }

    const [rx, ry] = project(rtLabelAnchor, 0);
    roomTag.style.transform = `translate(${rx}px, ${ry}px) translate(-50%, -50%)`;

    if (members.kimi.status === 'resting' && !members.kimi.anim) {
      const [zx, zy] = project(members.kimi.mover, FIG_H - 0.3);
      zz.style.display = '';
      zz.style.transform = `translate(${zx + 24}px, ${zy - ((t * 10) % 12)}px)`;
      zz.style.opacity = String(0.45 + 0.4 * Math.sin(t * 2));
    } else {
      zz.style.display = 'none';
    }

    rafId = requestAnimationFrame(tick);
  }

  function start() {
    if (running || embedPaused) return;
    running = true;
    clock.start();
    rafId = requestAnimationFrame(tick);
  }

  function stop() {
    running = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function resize() {
    const w = W();
    const h = H();
    if (w > 0 && h > 0) {
      renderer.setSize(w, h);
      applyFrustum();
    }
  }

  window.addEventListener('resize', resize);

  function getLabelRects() {
    const out = {};
    Object.values(labelNodes).forEach(node => {
      if (node.el.hidden) return;
      const r = node.el.getBoundingClientRect();
      out[node.el.dataset.memberId] = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    });
    return out;
  }

  return { applyState, start, stop, resize, getLabelRects, camera, controls, members };
}

// ---------- HUD 渲染与主进程状态桥接 ----------
function renderHud(state) {
  const titleEl = document.getElementById('office-title');
  const idleHintEl = document.getElementById('idle-hint');
  const rtBanner = document.getElementById('rt-banner');
  const rtPhase = document.getElementById('rt-phase');
  const rtTopic = document.getElementById('rt-topic');
  const quotasEl = document.getElementById('hud-quotas');
  const approvalsEl = document.getElementById('hud-approvals');
  const emptyEl = document.getElementById('hud-empty');
  const toggleBtn = document.getElementById('btn-toggle-3d');
  const disabledMask = document.getElementById('disabled-mask');

  if (titleEl && state.projectTitle) {
    titleEl.textContent = state.projectTitle;
  }

  const rt = state.roundtable || {};
  if (rtBanner) {
    rtBanner.hidden = !rt.active;
    if (rt.active) {
      rtPhase.textContent = `圆桌 ${rt.phaseLabel || '讨论中'}`;
      rtTopic.textContent = rt.topic || '多成员联合评审';
    }
  }

  const enabled = state.enabled !== false;
  if (idleHintEl) {
    const mVals = Object.values(state.members || {});
    const anyoneBusy = Boolean(rt.active) || mVals.some(
      (m) => m && ['writing', 'testing', 'reviewing', 'roundtable'].includes(m.status)
    );
    idleHintEl.hidden = !enabled || anyoneBusy;
  }

  if (quotasEl) {
    quotasEl.innerHTML = '';
    const list = Array.isArray(state.quotas) && state.quotas.length ? state.quotas : [
      { label: 'Codex 额度', value: '暂无数据', unit: '', percent: 0 },
      { label: 'Gemini 额度', value: '暂无数据', unit: '', percent: 0 },
    ];
    for (const q of list) {
      const card = document.createElement('div');
      card.className = 'q';
      const l = document.createElement('div'); l.className = 'l'; l.textContent = q.label || '';
      const rawVal = q.value === undefined || q.value === null || q.value === '' || q.value === '--'
        ? '暂无数据'
        : String(q.value);
      const n = document.createElement('div');
      n.className = 'n' + (rawVal === '暂无数据' ? ' empty-val' : '');
      n.textContent = rawVal;
      if (q.unit && rawVal !== '暂无数据') {
        const sm = document.createElement('small'); sm.textContent = q.unit; n.appendChild(sm);
      }
      const bar = document.createElement('div'); bar.className = 'bar';
      const fill = document.createElement('i'); fill.style.width = `${Math.max(0, Math.min(100, Number(q.percent) || 0))}%`;
      bar.appendChild(fill);
      card.append(l, n, bar);
      quotasEl.appendChild(card);
    }
  }

  if (approvalsEl && emptyEl) {
    approvalsEl.innerHTML = '';
    const items = Array.isArray(state.pendingApprovals) ? state.pendingApprovals : [];
    emptyEl.hidden = items.length > 0;
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'task';
      const r1 = document.createElement('div'); r1.className = 'r1';
      const titleSpan = document.createElement('span'); titleSpan.textContent = item.title || '待确认项';
      const stSpan = document.createElement('span'); stSpan.className = 'st'; stSpan.textContent = item.statusText || '待确认 ›';
      r1.append(titleSpan, stSpan);
      const r2 = document.createElement('div'); r2.className = 'r2';
      const subSpan = document.createElement('span'); subSpan.textContent = item.subtitle || '';
      const timeSpan = document.createElement('span'); timeSpan.textContent = item.time || '';
      r2.append(subSpan, timeSpan);
      btn.append(r1, r2);
      btn.addEventListener('click', () => {
        if (window.office3dApi && typeof window.office3dApi.sendAction === 'function') {
          window.office3dApi.sendAction({ type: 'open-approval', id: item.id });
        }
      });
      approvalsEl.appendChild(btn);
    }
  }

  if (toggleBtn) toggleBtn.textContent = enabled ? '关闭' : '开启';
  if (disabledMask) disabledMask.hidden = enabled;
}

const office = createOfficeScene();
let currentEnabled = true;

function syncState(state) {
  if (!state) return;
  currentEnabled = state.enabled !== false;
  renderHud(state);
  office.applyState(state);
  if (currentEnabled && !embedPaused) {
    office.start();
  } else {
    office.stop();
  }
}

function setPaused(paused) {
  embedPaused = Boolean(paused);
  if (embedPaused) {
    office.stop();
  } else if (currentEnabled) {
    office.resize();
    office.start();
  }
}

async function setOfficeEnabled(next) {
  if (window.office3dApi && typeof window.office3dApi.setEnabled === 'function') {
    const res = await window.office3dApi.setEnabled(next);
    if (res && res.state) syncState(res.state);
  } else {
    syncState({ enabled: next, members: {}, roundtable: { active: false } });
  }
}

document.getElementById('btn-toggle-3d')?.addEventListener('click', () => setOfficeEnabled(!currentEnabled));
document.getElementById('btn-enable-3d')?.addEventListener('click', () => setOfficeEnabled(true));

(async function bootstrap() {
  if (window.office3dApi && typeof window.office3dApi.getState === 'function') {
    window.office3dApi.onState(syncState);
    const res = await window.office3dApi.getState();
    if (res && res.state) syncState(res.state);
    return;
  }
  // 无 Electron 桥接时（本地浏览器预览），按空闲默认态启动
  syncState({
    enabled: true,
    projectTitle: '办公室',
    members: {
      leader:   { id: 'leader', name: '项目经理 GPT', status: 'idle', taskText: '空闲' },
      gemini:   { id: 'gemini', name: '工程师 Gemini', status: 'idle', taskText: '空闲' },
      claude:   { id: 'claude', name: '评审专家 Claude', status: 'idle', taskText: '空闲' },
      deepseek: { id: 'deepseek', name: '工程师 DeepSeek', status: 'idle', taskText: '空闲' },
      kimi:     { id: 'kimi', name: '评审专家 Kimi', status: 'idle', taskText: '空闲' },
      zhipu:    { id: 'zhipu', name: '成员 智谱', status: 'idle', taskText: '空闲' },
    },
    roundtable: { active: false, participants: [] },
    quotas: [],
    pendingApprovals: [],
  });
})();

window.__office3d = { office, syncState, setPaused, getLabelRects: office.getLabelRects };
