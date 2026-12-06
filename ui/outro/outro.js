// C3：交付结尾动画 v3 生产脚本（照 docs/ui-mockups/outro-v3.html 落成，接入真实交付数据与门控回调）
(function () {
  'use strict';

  function createEmbeddedOutroApi() {
    let seq = 0;
    const pending = new Map();
    window.addEventListener('message', (ev) => {
      const d = ev && ev.data;
      if (!d || typeof d !== 'object') return;
      if (d.__outroRes && d.id && pending.has(d.id)) {
        const resolve = pending.get(d.id);
        pending.delete(d.id);
        resolve(d.result);
      }
    });
    const call = (method, ...args) => new Promise((resolve) => {
      const id = `outro_${++seq}_${Date.now()}`;
      pending.set(id, resolve);
      try {
        window.parent.postMessage({ __outroRpc: true, id, method, args }, '*');
      } catch (_) {
        pending.delete(id);
        resolve({ ok: false });
      }
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          resolve({ ok: false, error: 'TIMEOUT' });
        }
      }, 8000);
    });
    return {
      getState: () => call('getState'),
      shouldPlay: (delivery) => call('shouldPlay', delivery),
      markPlayed: (meta) => call('markPlayed', meta),
      setEnabled: (enabled) => call('setEnabled', Boolean(enabled)),
      close: (payload) => call('close', payload),
      triggerAction: (action, payload) => call('triggerAction', action, payload),
      onPayload: (cb) => {
        const handler = (ev) => {
          const d = ev && ev.data;
          if (d && d.__outroPayload && d.payload) cb(d.payload);
        };
        window.addEventListener('message', handler);
        return () => window.removeEventListener('message', handler);
      },
    };
  }

  const api = window.outroApi || ((window.parent && window.parent !== window) ? createEmbeddedOutroApi() : null);
  const LogosRaw = (window.UiLogos && window.UiLogos.LOGOS) || {};
  const LOGO_MAP = {
    gpt: LogosRaw.openai ? LogosRaw.openai.svg : '',
    openai: LogosRaw.openai ? LogosRaw.openai.svg : '',
    gemini: LogosRaw.gemini ? LogosRaw.gemini.svg : '',
    deepseek: LogosRaw.deepseek ? LogosRaw.deepseek.svg : '',
    zhipu: LogosRaw.zhipu ? LogosRaw.zhipu.svg : '',
    kimi: LogosRaw.kimi ? LogosRaw.kimi.svg : '',
    claude: LogosRaw.claude ? LogosRaw.claude.svg : '',
    doubao: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#d97706"/><text x="12" y="16" text-anchor="middle" font-size="11" font-weight="700" fill="#fff">豆</text></svg>',
    qwen: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#7c3aed"/><text x="12" y="16" text-anchor="middle" font-size="11" font-weight="700" fill="#fff">千</text></svg>',
  };

  function $(id) { return document.getElementById(id); }

  const Q = new URLSearchParams(window.location.search);
  const KIND = Q.get('kind') === 'files' ? 'files' : 'page';
  let SPEED = Q.get('speed') === '2' ? 2 : 1;
  if (Q.get('demo') === '1') {
    $('ctl').classList.add('demo');
  }
  (KIND === 'files' ? $('kfiles') : $('kpage')).classList.add('on');

  const W = 900;
  const H = 540;
  const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const lerp = (a, b, p) => a + (b - a) * p;
  const eo = (p) => 1 - Math.pow(1 - p, 3);
  const eio = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
  const sm = (p) => p * p * (3 - 2 * p);
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

  const deliveryMeta = {
    appVersion: Q.get('v') || '1.0.0',
    projectName: KIND === 'files' ? '成绩统计' : '资料站',
    roundLabel: 'R3',
    title: KIND === 'files' ? '成绩导出脚本' : '资料站按课程搜索',
    summary: KIND === 'files'
      ? '读成绩、算平均分和最高分，空列表不再除零。'
      : '电脑版和手机版都改好了，搜课程名就能找到往年试卷。',
    documentWork: false,
    filesCount: 4,
    testsCount: 12,
    costText: '¥0.86',
    durationMinutes: 18,
    tierLabel: '均衡档',
    markedPlayed: false,
    spaceId: null,
    deliverables: [],
    primaryFile: '',
    leaderProviderId: 'openai',
    leaderName: 'GPT',
    crew: null,
  };

  async function showFilePreview(file, runId) {
    const thumb = $('thumb');
    const icon = $('file-icon');
    const preview = $('file-preview');
    const ext = file.match(/\.([a-z\d]{1,8})$/i)?.[1]?.toUpperCase();
    $('file-ext').textContent = ext || '';
    icon.setAttribute('aria-label', ext ? `${ext} 文件` : '文件');
    icon.hidden = false;
    preview.hidden = true;
    thumb.dataset.preview = 'file';
    if (!runId || !api?.triggerAction) return;

    thumb.dataset.preview = 'pending';
    try {
      const result = await api.triggerAction('thumbnail', { runId });
      if (result?.ok && result.dataUrl?.startsWith('data:image/png;base64,')) {
        preview.alt = `${file} 缩略图`;
        preview.src = result.dataUrl;
        await preview.decode();
        preview.hidden = false;
        icon.hidden = true;
      }
    } finally {
      thumb.dataset.preview = preview.hidden ? 'file' : 'thumbnail';
    }
  }

  function applyDeliveryPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.appVersion) deliveryMeta.appVersion = String(payload.appVersion);
    if (payload.projectName) deliveryMeta.projectName = String(payload.projectName);
    if (payload.roundLabel) deliveryMeta.roundLabel = String(payload.roundLabel);
    if (payload.title) deliveryMeta.title = String(payload.title);
    if (payload.summary) deliveryMeta.summary = String(payload.summary);
    deliveryMeta.documentWork = Boolean(payload.documentWork);
    if (Number.isFinite(payload.filesCount)) deliveryMeta.filesCount = payload.filesCount;
    if (Number.isFinite(payload.testsCount)) deliveryMeta.testsCount = payload.testsCount;
    if (payload.costText) deliveryMeta.costText = String(payload.costText);
    if (Number.isFinite(payload.durationMinutes)) deliveryMeta.durationMinutes = payload.durationMinutes;
    if (payload.tierLabel) deliveryMeta.tierLabel = String(payload.tierLabel);
    if (payload.spaceId) deliveryMeta.spaceId = String(payload.spaceId);
    if (Array.isArray(payload.deliverables)) deliveryMeta.deliverables = payload.deliverables.filter(Boolean);
    if (payload.primaryFile) deliveryMeta.primaryFile = String(payload.primaryFile);
    else if (deliveryMeta.deliverables.length) deliveryMeta.primaryFile = deliveryMeta.deliverables[0];
    if (payload.leaderProviderId) deliveryMeta.leaderProviderId = String(payload.leaderProviderId);
    if (payload.leaderName) deliveryMeta.leaderName = String(payload.leaderName);
    if (Array.isArray(payload.crew) && payload.crew.length) deliveryMeta.crew = payload.crew;

    $('pname').textContent = deliveryMeta.projectName;
    $('pmeta').textContent = `${deliveryMeta.tierLabel} · 本轮 ${deliveryMeta.costText}`;
    $('cprog').textContent = `${deliveryMeta.roundLabel} · 已交付`;
    $('chd').textContent = `已交付 · ${deliveryMeta.roundLabel}`;
    const checkPassed = deliveryMeta.documentWork ? '文件检查通过' : `测试 ${deliveryMeta.testsCount} 个全过`;
    $('chipok').textContent = `${checkPassed} · 评审通过`;
    $('lead').hidden = deliveryMeta.documentWork;
    $('lead-tests').textContent = checkPassed;
    $('check-label').textContent = deliveryMeta.documentWork ? '文件检查' : '测试';
    $('ctitle').textContent = deliveryMeta.title;
    $('csub').textContent = deliveryMeta.summary;
    $('ask').textContent = typeof payload.prompt === 'string' ? payload.prompt : '';
    $('ask').hidden = !$('ask').textContent;
    $('btitle').textContent = `${deliveryMeta.projectName} ${deliveryMeta.roundLabel}`;
    $('bsub').textContent = `${deliveryMeta.title} 整轮交付`;
    $('fg-files').textContent = `${deliveryMeta.filesCount} 个文件`;
    $('fg-cost').textContent = deliveryMeta.costText;
    $('fg-time').textContent = `${deliveryMeta.durationMinutes} 分钟`;
    if ($('leader-name')) $('leader-name').textContent = deliveryMeta.leaderName;
    const leadAv = document.querySelector('#ctx .m .av');
    if (leadAv && LOGO_MAP[deliveryMeta.leaderProviderId]) {
      leadAv.innerHTML = LOGO_MAP[deliveryMeta.leaderProviderId];
    }
    if (deliveryMeta.crew && $('crew')) {
      $('crew').innerHTML = deliveryMeta.crew
        .map(([k, n, r, bad]) => `<span><span class="lg">${LOGO_MAP[k] || ''}</span><b style="font-weight:500">${esc(n)}</b><small class="${bad ? 'bad' : ''}">${esc(r)}</small></span>`)
        .join('');
    }
    if (deliveryMeta.deliverables.length) {
      $('bopen').textContent = '打开文件';
      $('bdiff').textContent = '在访达中显示';
      showFilePreview(deliveryMeta.primaryFile, payload.runId).catch(() => {});
    }
    layout();
  }

  /* ---------- members (= cursors) ---------- */
  const CUR = {
    gpt: { nm: 'GPT', role: '项目经理', lg: 'openai', col: '#ececf1', ink: '#000', arc: 1, seed: 0.3 },
    gem: { nm: 'Gemini', role: '工程师', lg: 'gemini', col: '#8b9cff', ink: '#000', arc: -1, seed: 1.7 },
    ds: { nm: 'DeepSeek', role: '工程师', lg: 'deepseek', col: '#4d6bfe', ink: '#fff', arc: 1, seed: 2.9 },
    glm: { nm: '智谱 GLM', role: '评审专家', lg: 'zhipu', col: '#c38cff', ink: '#000', arc: -1, seed: 4.1, follow: 'gem' },
  };

  const E = {};
  const A = [];
  function el(id, cls, x, y, w, h, o = {}) { E[id] = Object.assign({ id, cls, x, y, w, h }, o); }
  function act(c, k, o) { A.push(Object.assign({ c, k }, o)); }
  let T_MQ0;
  let T_MQ1;
  let T_FLY;

  let CREW = [
    ['openai', 'GPT', '拆分'],
    ['gemini', 'Gemini', '电脑版'],
    ['deepseek', 'DeepSeek', '手机版'],
    ['zhipu', '智谱 GLM', '退回 1 次', 1],
  ];

  if (KIND === 'page') {
    el('win', 'win', 20, 40, 640, 440);
    el('tl', 'hl1', 20, 74, 640, 1);
    [40, 56, 72].forEach((x, i) => el('d' + i, 'dot', x - 4.5, 52.5, 9, 9));
    el('logo', 'logo', 48, 96, 22, 22, { pre: '资' });
    el('title', 'bar', 80, 98, 150, 22);
    el('nav0', 'nav', 466, 98, 44, 20);
    el('nav1', 'nav', 516, 98, 44, 20);
    el('nav2', 'nav', 566, 98, 44, 20);
    el('h1', 'h1', 48, 136, 330, 30);
    el('srch', 'srch', 48, 180, 584, 44, { pre: '<i class="mag"></i>' });
    [['全部', 48, 56], ['数学', 112, 56], ['计算机', 176, 70], ['外语', 254, 56]].forEach(([, x, w], i) => el('c' + i, 'chip' + (i ? '' : ' on'), x, 240, w, 26));
    const M = ['PDF · 8 页', 'PDF · 14 页', '图片 · 6 张', 'PDF · 22 页'];
    [0, 1, 2, 3].forEach((i) => el('r' + i, 'rw', 48, 284 + i * 46, 584, 38, { pre: `<span class="ic">${i === 2 ? 'IMG' : 'PDF'}</span>`, meta: M[i] }));
    el('ph', 'phone', 690, 70, 190, 410);
    el('notch', 'notch', 760, 82, 50, 12);
    el('home', 'home', 755, 464, 60, 4);
    el('psrch', 'srch s', 704, 108, 162, 32, { pre: '<i class="mag"></i>' });
    [['全部', 704, 44], ['数学', 754, 44], ['计算机', 804, 56]].forEach(([, x, w], i) => el('pc' + i, 'chip s' + (i ? '' : ' on'), x, 150, w, 20));
    [0, 1, 2, 3].forEach((i) => el('pr' + i, 'rw s', 704, 182 + i * 46, 162, 38, { pre: '<span class="ic"></span>' }));
    el('tag', 'tag', 604, 488, 56, 20, { pre: '已验' });

    act('gpt', 'at', { t: 0, x: -40, y: 260 });
    act('gpt', 'guide', { t0: 260, t1: 600, axis: 'v', at: 48, y: 300 });
    act('gpt', 'guide', { t0: 700, t1: 1020, axis: 'v', at: 632, y: 300 });
    act('gpt', 'drag', { el: 'win', t0: 1100, t1: 1580 });
    ['tl', 'd0', 'd1', 'd2'].forEach((e, i) => act('gpt', 'appear', { el: e, t0: 1560 + i * 40 }));
    act('gpt', 'drag', { el: 'nav0', t0: 1640, t1: 1720 });
    act('gpt', 'type', { el: 'nav0', t0: 1730, t1: 1800, text: '上传' });
    act('gpt', 'dup', { el: 'nav1', src: 'nav0', t0: 1840, t1: 1980, from: '上传', text: '排行' });
    act('gpt', 'dup', { el: 'nav2', src: 'nav1', t0: 2020, t1: 2160, from: '排行', text: '关于' });
    act('gpt', 'at', { t: 2700, x: 612, y: 16 });

    act('gem', 'at', { t: 420, x: -40, y: 120 });
    act('gem', 'drag', { el: 'logo', t0: 1620, t1: 1780 });
    act('gem', 'type', { el: 'title', t0: 1830, t1: 2130, text: '湖科大资料站' });
    act('gem', 'drag', { el: 'h1', t0: 2180, t1: 2330 });
    act('gem', 'type', { el: 'h1', t0: 2340, t1: 2700, text: '找往年试卷，按课程搜' });
    act('gem', 'drag', { el: 'srch', t0: 2760, t1: 3040 });
    act('gem', 'type', { el: 'srch', t0: 3060, t1: 3460, text: '按课程搜索，比如「高等代数」' });
    act('gem', 'drag', { el: 'c0', t0: 3510, t1: 3640 });
    act('gem', 'type', { el: 'c0', t0: 3650, t1: 3720, text: '全部' });
    act('gem', 'dup', { el: 'c1', src: 'c0', t0: 3750, t1: 3880, from: '全部', text: '数学' });
    act('gem', 'dup', { el: 'c2', src: 'c1', t0: 3900, t1: 4030, from: '数学', text: '计算机' });
    act('gem', 'dup', { el: 'c3', src: 'c2', t0: 4050, t1: 4180, from: '计算机', text: '外语' });
    act('gem', 'drag', { el: 'r0', t0: 4230, t1: 4440 });
    act('gem', 'type', { el: 'r0', t0: 4460, t1: 4760, text: '高等代数 · 2025 期末' });
    act('gem', 'dup', { el: 'r1', src: 'r0', t0: 4790, t1: 4930, from: '高等代数 · 2025 期末', text: '数学分析 · 复习题纲' });
    act('gem', 'dup', { el: 'r2', src: 'r1', t0: 4950, t1: 5090, from: '数学分析 · 复习题纲', text: '解析几何 · 2024 期中' });
    act('gem', 'dup', { el: 'r3', src: 'r2', t0: 5110, t1: 5250, from: '解析几何 · 2024 期中', text: '大学英语 · 四级真题' });
    act('gem', 'retype', { el: 'r1', t0: 5500, t1: 5760, old: '数学分析 · 复习题纲', keep: 9, text: '数学分析 · 复习提纲' });

    act('ds', 'at', { t: 800, x: 960, y: 140 });
    act('ds', 'drag', { el: 'ph', t0: 1240, t1: 1680 });
    ['notch', 'home'].forEach((e, i) => act('ds', 'appear', { el: e, t0: 1660 + i * 40 }));
    act('ds', 'drag', { el: 'psrch', t0: 1740, t1: 1940 });
    act('ds', 'type', { el: 'psrch', t0: 1960, t1: 2220, text: '按课程搜索' });
    act('ds', 'drag', { el: 'pc0', t0: 2290, t1: 2400 });
    act('ds', 'type', { el: 'pc0', t0: 2410, t1: 2470, text: '全部' });
    act('ds', 'dup', { el: 'pc1', src: 'pc0', t0: 2500, t1: 2620, from: '全部', text: '数学' });
    act('ds', 'dup', { el: 'pc2', src: 'pc1', t0: 2640, t1: 2760, from: '数学', text: '计算机' });
    act('ds', 'drag', { el: 'pr0', t0: 2830, t1: 3000 });
    act('ds', 'type', { el: 'pr0', t0: 3020, t1: 3280, text: '高等代数 · 2025' });
    act('ds', 'dup', { el: 'pr1', src: 'pr0', t0: 3310, t1: 3440, from: '高等代数 · 2025', text: '数学分析 · 提纲' });
    act('ds', 'dup', { el: 'pr2', src: 'pr1', t0: 3460, t1: 3590, from: '数学分析 · 提纲', text: '解析几何 · 2024' });
    act('ds', 'dup', { el: 'pr3', src: 'pr2', t0: 3610, t1: 3740, from: '解析几何 · 2024', text: '大学英语 · 四级' });
    act('ds', 'at', { t: 4500, x: 896, y: 24 });

    act('glm', 'at', { t: 1300, x: 420, y: 600 });
    act('glm', 'check', { t0: 2420, x: 170, y: 101 });
    act('glm', 'check', { t0: 3720, x: 626, y: 178 });
    act('glm', 'check', { t0: 4060, x: 862, y: 178 });
    act('glm', 'check', { t0: 4400, x: 316, y: 236 });
    act('glm', 'flag', { el: 'r1', t0: 5330, until: 5760, label: '退回 · 错字' });
    act('glm', 'check', { t0: 5880, x: 626, y: 326 });

    T_MQ0 = 6040;
    T_MQ1 = 6420;
    T_FLY = 6700;
    act('gpt', 'mq', { t0: T_MQ0, t1: T_MQ1, x0: 8, y0: 28, x1: 892, y1: 500 });
    act('gpt', 'appear', { el: 'tag', t0: T_MQ1 - 60 });
    act('gpt', 'at', { t: T_FLY - 40, x: 960, y: 420 });
    act('gem', 'at', { t: T_FLY - 60, x: -60, y: 380 });
    act('ds', 'at', { t: T_FLY - 80, x: 980, y: 120 });
    act('glm', 'at', { t: T_FLY - 50, x: 420, y: 620 });
  } else {
    $('bopen').textContent = '打开文件夹';
    CREW = [
      ['openai', 'GPT', '拆分 · 跑测试'],
      ['gemini', 'Gemini', '建文件'],
      ['deepseek', 'DeepSeek', '写代码'],
      ['zhipu', '智谱 GLM', '退回 1 次', 1],
    ];
    el('win', 'win', 20, 40, 860, 440);
    el('tl', 'hl1', 20, 74, 860, 1);
    [40, 56, 72].forEach((x, i) => el('d' + i, 'dot', x - 4.5, 52.5, 9, 9));
    el('wt', 'wt', 380, 48, 140, 20);
    el('vl', 'vl', 250, 75, 1, 404);
    const DIR = '<svg class="fi" viewBox="0 0 24 24" fill="none" stroke="#a1a1a6" stroke-width="1.8" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
    const FIL = '<svg class="fi" viewBox="0 0 24 24" fill="none" stroke="#6e6e73" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5"/></svg>';
    const T = [['src/', 0, 1], ['read_scores.py', 1, 0, '+64'], ['stats.py', 1, 0, '+88'], ['test/', 0, 1], ['test_stats.py', 1, 0, '+71'], ['README.md', 0, 0, '+30']];
    T.forEach(([, d, dir, m], i) => el('f' + i, 'fr' + (dir ? ' dir' : ''), 36 + d * 18, 92 + i * 32, 196 - d * 18, 24, { pre: dir ? DIR : FIL, meta: m ? m + ' 行' : 0 }));
    el('tab', 'tab', 272, 84, 96, 26);
    const GY = (i) => 122 + i * 26;
    for (let i = 0; i < 6; i++) el('g' + i, 'gn', 266, GY(i), 24, 22, { pre: String(i + 1) });
    el('l1', 'cl', 304, GY(0), 540, 22);
    el('lx', 'cl', 304, GY(1), 540, 22);
    el('l2', 'cl', 304, GY(1), 540, 22);
    el('l4', 'cl', 304, GY(3), 540, 22);
    el('l5', 'cl', 304, GY(4), 540, 22);
    el('term', 'term', 272, 330, 584, 124);
    el('tout', 'tout', 290, 384, 540, 22, { pre: '12 passed<span>· 0 failed · 0.42s</span>' });
    el('tag', 'tag', 808, 488, 56, 20, { pre: '已验' });

    act('gpt', 'at', { t: 0, x: -40, y: 260 });
    act('gpt', 'guide', { t0: 260, t1: 600, axis: 'v', at: 250, y: 300 });
    act('gpt', 'guide', { t0: 680, t1: 1000, axis: 'h', at: 316, x: 560 });
    act('gpt', 'drag', { el: 'win', t0: 1080, t1: 1560 });
    ['tl', 'd0', 'd1', 'd2', 'vl'].forEach((e, i) => act('gpt', 'appear', { el: e, t0: 1540 + i * 40 }));
    act('gpt', 'type', { el: 'wt', t0: 1640, t1: 1900, text: 'my-project' });

    act('gem', 'at', { t: 420, x: -40, y: 140 });
    let t = 1680;
    T.forEach(([n], i) => {
      const d = Math.max(90, n.length * 26);
      act('gem', 'type', { el: 'f' + i, t0: t, t1: t + d, text: n });
      t += d + 170;
    });

    act('ds', 'at', { t: 800, x: 960, y: 160 });
    act('ds', 'drag', { el: 'tab', t0: 1640, t1: 1780 });
    act('ds', 'type', { el: 'tab', t0: 1790, t1: 1960, text: 'stats.py' });
    const L = [['l1', 'def mean(xs):', 0], ['l2', '    return sum(xs) / len(xs)', 1], ['l4', 'def top(scores):', 3], ['l5', '    return max(scores, key=scores.get)', 4]];
    t = 2020;
    L.forEach(([id, s, g], i) => {
      act('ds', 'appear', { el: 'g' + g, t0: t - 20 });
      if (i === 2) act('ds', 'appear', { el: 'g2', t0: t - 60 });
      const d = s.length * 21;
      act('ds', 'type', { el: id, t0: t, t1: t + d, text: s, cx: true });
      t += d + 120;
    });

    act('glm', 'at', { t: 1300, x: 420, y: 600 });
    act('glm', 'check', { t0: 3980, x: 222, y: 96 });
    act('glm', 'flag', { el: 'l2', t0: 4240, until: 4980, label: '空列表会除零' });
    ['l2', 'l4', 'l5'].forEach((id) => act('ds', 'shift', { el: id, t0: 4440, t1: 4640, dy: 26 }));
    act('ds', 'appear', { el: 'g5', t0: 4520 });
    act('ds', 'type', { el: 'lx', t0: 4660, t1: 5140, text: '    if not xs: return 0', cx: true });
    act('glm', 'check', { t0: 5300, x: 592, y: 146 });
    act('gpt', 'drag', { el: 'term', t0: 4380, t1: 4620 });
    act('gpt', 'type', { el: 'term', t0: 4650, t1: 4850, text: '$ pytest' });
    act('gpt', 'appear', { el: 'tout', t0: 5440 });
    act('glm', 'check', { t0: 5640, x: 850, y: 332 });

    T_MQ0 = 5860;
    T_MQ1 = 6240;
    T_FLY = 6520;
    act('gpt', 'mq', { t0: T_MQ0, t1: T_MQ1, x0: 8, y0: 28, x1: 892, y1: 500 });
    act('gpt', 'appear', { el: 'tag', t0: T_MQ1 - 60 });
    act('gpt', 'at', { t: T_FLY - 40, x: 960, y: 420 });
    act('gem', 'at', { t: T_FLY - 60, x: -60, y: 380 });
    act('ds', 'at', { t: T_FLY - 80, x: 980, y: 120 });
    act('glm', 'at', { t: T_FLY - 50, x: 420, y: 620 });
  }

  const PH = KIND === 'page' ? [0, 1560, 5330, 5880, T_MQ1] : [0, 1640, 4240, 5300, 5640];
  const T_FLAG = A.find((a) => a.k === 'flag').t0;
  const T_FIXED = A.filter((a) => a.c === 'glm' && a.k === 'check').pop().t0;
  const T_PASS = PH[4];
  const FLY = 720;
  const T_CARD = T_FLY + FLY - 140;
  const END = T_CARD + 640;

  A.forEach((a) => {
    if (a.t0 == null) a.t0 = a.t;
    if (a.t1 == null) a.t1 = a.t0;
  });
  A.sort((a, b) => a.t0 - b.t0);

  const LG = (k) => `<span class="lg">${LOGO_MAP[k] || ''}</span>`;
  document.querySelectorAll('[data-l]').forEach((e) => { e.innerHTML = LOGO_MAP[e.dataset.l] || ''; });
  $('crew').innerHTML = CREW.map(([k, n, r, bad]) => `<span>${LG(k)}<b style="font-weight:500">${n}</b><small class="${bad ? 'bad' : ''}">${r}</small></span>`).join('');
  $('bcrew').innerHTML = Object.keys(CUR).map((c) => `<span class="mc" id="mc_${c}">${LG(CUR[c].lg)}${CUR[c].nm}<i class="sd"></i></span>`).join('');

  const cvs = document.createElement('canvas').getContext('2d');
  function tw(id, s) {
    const cs = getComputedStyle(E[id].dom);
    cvs.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    return cvs.measureText(s).width;
  }
  function textOrigin(id) {
    const e = E[id];
    const cs = getComputedStyle(e.dom);
    const pl = parseFloat(cs.paddingLeft) || 0;
    if (cs.justifyContent === 'center') return null;
    return { x: e.x + pl, y: e.y + e.h / 2 };
  }

  function mk(host) {
    const m = {};
    for (const id in E) {
      const e = E[id];
      const d = document.createElement('div');
      d.className = e.cls;
      Object.assign(d.style, { left: e.x + 'px', top: e.y + 'px', width: e.w + 'px', height: e.h + 'px', opacity: 0 });
      host.appendChild(d);
      m[id] = d;
    }
    return m;
  }

  const D = mk($('real'));
  for (const id in E) E[id].dom = D[id];

  const CD = {};
  for (const c in CUR) {
    const u = CUR[c];
    const d = document.createElement('div');
    d.className = 'cur';
    d.innerHTML = `<i class="rp" style="border-color:${u.col}"></i><svg width="18" height="22" viewBox="0 0 18 22"><path d="M2 2 L2 17.2 L6.1 13.4 L8.9 19.6 L11.7 18.4 L9 12.3 L14.6 12.3 Z" fill="${u.col}" stroke="rgba(0,0,0,.55)" stroke-width="1" stroke-linejoin="round"/></svg><span class="nm"><span class="lg">${LOGO_MAP[u.lg] || ''}</span>${u.nm}<em>${u.role}</em><i class="cb" style="background:${u.col}"></i></span>`;
    $('curs').appendChild(d);
    CD[c] = d;

    const s = document.createElement('div');
    s.className = 'sel';
    s.style.borderColor = u.col;
    s.innerHTML = '<i></i><i></i><i></i><i></i>';
    s.style.opacity = 0;
    $('ovl').appendChild(s);
    u.sel = s;

    const dm = document.createElement('div');
    dm.className = 'dim';
    dm.style.cssText = `background:${u.col};color:${u.ink};opacity:0`;
    $('ovl').appendChild(dm);
    u.dim = dm;

    const al = document.createElement('div');
    al.className = 'alt';
    al.textContent = '⌥ 复制';
    al.style.opacity = 0;
    $('ovl').appendChild(al);
    u.alt = al;
  }

  const G = A.filter((a) => a.k === 'guide').map((a) => {
    const d = document.createElement('div');
    d.className = 'guide';
    d.style.background = CUR[a.c].col;
    if (a.axis === 'v') Object.assign(d.style, { top: '0px', height: H + 'px', width: '1px' });
    else Object.assign(d.style, { left: '0px', width: W + 'px', height: '1px' });
    $('guides').appendChild(d);
    return { a, d };
  });

  const CK = A.filter((a) => a.k === 'check').map((a) => {
    const d = document.createElement('div');
    d.className = 'ck';
    d.style.left = a.x + 'px';
    d.style.top = a.y + 'px';
    d.style.opacity = 0;
    d.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    $('ovl').appendChild(d);
    return { a, d };
  });

  const FL = A.filter((a) => a.k === 'flag').map((a) => {
    const d = document.createElement('div');
    d.className = 'flag' + (E[a.el].cls === 'cl' ? ' code' : '');
    d.innerHTML = `<b>${a.label}</b>`;
    d.style.opacity = 0;
    $('ovl').appendChild(d);
    return { a, d };
  });

  const MQ = document.createElement('div');
  MQ.className = 'mq';
  MQ.style.opacity = 0;
  $('ovl').appendChild(MQ);

  function buildAnchors() {
    for (const c in CUR) { CUR[c].an = []; CUR[c].clicks = []; }
    for (const a of A) {
      const u = CUR[a.c];
      const an = u.an;
      const e = E[a.el];
      switch (a.k) {
        case 'at': an.push({ t: a.t0, x: a.x, y: a.y }); break;
        case 'guide':
          if (a.axis === 'v') { an.push({ t: a.t0, x: -8, y: a.y, press: 1 }); an.push({ t: a.t1, x: a.at, y: a.y, act: 1, press: 1 }); }
          else { an.push({ t: a.t0, x: a.x, y: -8, press: 1 }); an.push({ t: a.t1, x: a.x, y: a.at, act: 1, press: 1 }); }
          u.clicks.push(a.t0);
          break;
        case 'drag': an.push({ t: a.t0, x: e.x, y: e.y, press: 1 }); an.push({ t: a.t1, x: e.x + e.w, y: e.y + e.h, act: 1, press: 1 }); u.clicks.push(a.t0); break;
        case 'mq': an.push({ t: a.t0, x: a.x0, y: a.y0, press: 1 }); an.push({ t: a.t1, x: a.x1, y: a.y1, act: 1, press: 1 }); u.clicks.push(a.t0); break;
        case 'dup': {
          const s = E[a.src];
          an.push({ t: a.t0, x: s.x + s.w * 0.62, y: s.y + s.h * 0.62, press: 1 });
          an.push({ t: a.t1, x: e.x + e.w * 0.62, y: e.y + e.h * 0.62, act: 1, press: 1 });
          u.clicks.push(a.t0);
          break;
        }
        case 'type':
        case 'retype': {
          const o = textOrigin(a.el);
          if (!o) {
            an.push({ t: a.t0, x: e.x + e.w / 2 + 10, y: e.y + e.h + 4 });
            an.push({ t: a.t1, x: e.x + e.w / 2 + 10, y: e.y + e.h + 4, act: 1, lin: 1 });
            break;
          }
          const w0 = a.k === 'retype' ? tw(a.el, a.text.slice(0, a.keep)) : 0;
          const w1 = tw(a.el, a.text);
          const last = an[an.length - 1];
          const fresh = !(last && last.t >= a.t0 - 40);
          an.push({ t: a.t0, x: o.x + w0 + 6, y: o.y + 12 });
          an.push({ t: a.t1, x: o.x + w1 + 6, y: o.y + 12, act: 1, lin: 1 });
          if (fresh || a.k === 'retype') u.clicks.push(a.t0);
          break;
        }
        case 'check': an.push({ t: a.t0 - 60, x: a.x + 3, y: a.y + 3 }); an.push({ t: a.t0 + 200, x: a.x + 3, y: a.y + 3, act: 1 }); u.clicks.push(a.t0); break;
        case 'flag': {
          const x = e.x + e.w - (e.cls === 'cl' ? 270 : 150);
          const y = e.y + e.h / 2;
          an.push({ t: a.t0 - 60, x, y });
          an.push({ t: a.t0 + 260, x, y, act: 1 });
          u.clicks.push(a.t0);
          break;
        }
        case 'shift':
          if (a === A.find((b) => b.k === 'shift' && b.c === a.c && b.t0 === a.t0)) {
            const l = E.lx;
            an.push({ t: a.t0, x: l.x + 6, y: l.y + 12 });
            an.push({ t: a.t1, x: l.x + 6, y: l.y + 12, act: 1 });
          }
          break;
      }
    }
    for (const c in CUR) CUR[c].an.sort((a, b) => a.t - b.t);
  }

  function posRaw(c, t) {
    const u = CUR[c];
    const an = u.an;
    if (t <= an[0].t) return { x: an[0].x, y: an[0].y, press: 0, hold: 1 };
    for (let i = 0; i < an.length - 1; i++) {
      const a0 = an[i];
      const a1 = an[i + 1];
      if (t > a1.t) continue;
      if (a1.act) {
        const p = clamp((t - a0.t) / Math.max(1, a1.t - a0.t));
        const e = a1.lin ? p : eio(p);
        return { x: lerp(a0.x, a1.x, e), y: lerp(a0.y, a1.y, e), press: a1.press };
      }
      const dist = Math.hypot(a1.x - a0.x, a1.y - a0.y);
      const gap = a1.t - a0.t;
      const Dd = Math.min(gap, Math.max(240, Math.min(720, dist * 0.8 + 200)));
      const ts = a1.t - Dd;
      let sx = a0.x;
      let sy = a0.y;
      const fol = u.follow && (ts - a0.t) > 900;
      const F = (tt) => { const g = posRaw(u.follow, tt - 420); return { x: g.x - 70, y: g.y + 74 }; };
      if (t < ts) {
        if (!fol) return { x: a0.x, y: a0.y, hold: 1 };
        const w = sm(clamp((t - a0.t) / 500));
        const f = F(t);
        return { x: lerp(a0.x, f.x, w), y: lerp(a0.y, f.y, w), hold: 1 };
      }
      if (fol) { const f = F(ts); sx = f.x; sy = f.y; }
      const p = eio(clamp((t - ts) / Dd));
      const dx = a1.x - sx;
      const dy = a1.y - sy;
      const len = Math.hypot(dx, dy) || 1;
      const off = Math.sin(Math.PI * p) * Math.min(38, len * 0.14) * u.arc;
      return { x: lerp(sx, a1.x, p) + (-dy / len) * off, y: lerp(sy, a1.y, p) + (dx / len) * off };
    }
    const l = an[an.length - 1];
    return { x: l.x, y: l.y, hold: 1 };
  }

  function pos(c, t) {
    const u = CUR[c];
    const p = posRaw(c, t);
    const k = p.hold ? 2.2 : 0.8;
    const s = u.seed;
    p.x += (Math.sin(t * 0.0021 + s) * 1.2 + Math.sin(t * 0.0057 + s * 2) * 0.7) * k;
    p.y += (Math.cos(t * 0.0018 + s * 1.3) * 1.1 + Math.sin(t * 0.0049 + s) * 0.6) * k;
    return p;
  }

  function stateAt(t) {
    const S = {};
    for (const id in E) {
      const e = E[id];
      S[id] = { show: 0, op: 1, clip: 1, x: e.x, y: e.y, text: '', pre: 0, meta: 0, caret: null, hl: null, dy: 0 };
    }
    for (const a of A) {
      if (t < a.t0) continue;
      const s = S[a.el];
      if (!s) continue;
      const p = clamp((t - a.t0) / Math.max(1, a.t1 - a.t0));
      switch (a.k) {
        case 'drag': s.show = 1; s.clip = eio(p); s.pre = clamp((t - a.t1) / 160); break;
        case 'appear': s.show = 1; s.op = eo(clamp((t - a.t0) / 260)); s.pre = 1; break;
        case 'type': {
          s.show = 1; s.pre = 1; s.clip = 1;
          const n = Math.round(a.text.length * p);
          s.text = a.text.slice(0, n);
          if (t < a.t1 + 260) s.caret = a.c;
          s.meta = clamp((t - a.t1 - 60) / 220);
          break;
        }
        case 'dup': {
          s.show = 1; s.pre = 1;
          const e = eio(p);
          const sr = E[a.src];
          s.x = lerp(sr.x, E[a.el].x, e);
          s.y = lerp(sr.y, E[a.el].y, e);
          s.text = t < a.t1 + 90 ? a.from : a.text;
          s.meta = t < a.t1 + 90 ? 0 : clamp((t - a.t1 - 90) / 200);
          s.op = t < a.t1 ? 0.9 : 1;
          break;
        }
        case 'retype': {
          const sel = 170;
          if (t < a.t0 + sel) {
            s.text = a.old;
            s.hl = [a.keep, a.old.length, a.c, clamp((t - a.t0) / sel)];
          } else {
            const p2 = clamp((t - a.t0 - sel) / (a.t1 - a.t0 - sel));
            const k = a.keep + Math.round((a.text.length - a.keep) * p2);
            s.text = a.text.slice(0, k);
            if (t < a.t1 + 260) s.caret = a.c;
          }
          break;
        }
        case 'shift': s.dy = a.dy * eio(p); break;
      }
    }
    for (const id in S) S[id].y += S[id].dy;
    return S;
  }

  function codeFmt(s) {
    return esc(s).replace(/\b(def|return|if|not)\b/g, '<span class="kw">$1</span>');
  }

  function paint(map, S) {
    for (const id in E) {
      const e = E[id];
      const s = S[id];
      const d = map[id];
      d.style.opacity = s.show ? s.op : 0;
      if (!s.show) continue;
      d.style.transform = `translate(${s.x - e.x}px,${s.y - e.y}px)`;
      d.style.clipPath = s.clip < 1 ? `inset(0 ${(1 - s.clip) * 100}% ${(1 - s.clip) * 100}% 0 round 4px)` : 'none';
      const tx = s.text;
      let body;
      if (s.hl) {
        const [a, b, c, q] = s.hl;
        body = esc(tx.slice(0, a)) + `<span class="hl" style="background:${CUR[c].col}${q > 0.5 ? '55' : '22'}">${esc(tx.slice(a, b))}</span>`;
      } else {
        body = e.cls === 'cl' ? codeFmt(tx) : esc(tx);
      }
      const caret = s.caret ? `<i class="ca" style="background:${CUR[s.caret].col}"></i>` : '';
      const pre = e.pre && s.pre > 0 ? (s.pre < 1 ? `<span style="opacity:${s.pre.toFixed(2)};display:contents">${e.pre}</span>` : e.pre) : '';
      const meta = e.meta && s.meta > 0 ? `<small style="opacity:${s.meta.toFixed(2)}">${e.meta}</small>` : '';
      const html = pre + (tx || caret ? `<span class="tx">${body}${caret}</span>` : '') + meta;
      if (d._h !== html) { d.innerHTML = html; d._h = html; }
    }
  }

  function overlays(S, t) {
    const gf = 1 - clamp((t - T_MQ0 - 120) / 300);
    G.forEach(({ a, d }) => {
      if (t < a.t0) { d.style.opacity = 0; return; }
      const p = eio(clamp((t - a.t0) / (a.t1 - a.t0)));
      const v = lerp(-8, a.at, p);
      if (a.axis === 'v') d.style.left = v + 'px'; else d.style.top = v + 'px';
      d.style.opacity = (t < a.t1 + 200 ? 0.75 : lerp(0.75, 0.3, clamp((t - a.t1 - 200) / 400))) * gf;
    });
    const cf = 1 - clamp((t - T_MQ0 - 60) / 300);
    CK.forEach(({ a, d }) => {
      const p = clamp((t - a.t0) / 260);
      if (p <= 0) { d.style.opacity = 0; return; }
      const sc = p < 1 ? (1 - Math.exp(-6 * p) * Math.cos(9 * p)) : 1;
      d.style.opacity = Math.min(1, p * 3) * cf;
      d.style.transform = `scale(${Math.max(0.2, sc)})`;
    });
    FL.forEach(({ a, d }) => {
      const e = E[a.el];
      const s = S[a.el];
      const on = t >= a.t0 && t < a.until + 180;
      const o = on ? Math.min(clamp((t - a.t0) / 160), 1 - clamp((t - a.until) / 180)) : 0;
      d.style.opacity = o;
      if (o > 0) Object.assign(d.style, { left: (s.x - 3) + 'px', top: (s.y - 3) + 'px', width: (e.w + 6) + 'px', height: (e.h + 6) + 'px' });
    });
    for (const c in CUR) {
      const u = CUR[c];
      let cur = null;
      for (const a of A) {
        if (a.c !== c || !['drag', 'type', 'dup', 'retype', 'shift'].includes(a.k)) continue;
        if (t >= a.t0 && t <= a.t1 + 280) cur = a;
      }
      if (cur && cur.k === 'shift') { u.sel.style.opacity = 0; u.dim.style.opacity = 0; u.alt.style.opacity = 0; continue; }
      if (cur) {
        const e = E[cur.el];
        const s = S[cur.el];
        const w = e.w * s.clip;
        const h = e.h * s.clip;
        const fade = t > cur.t1 ? 1 - clamp((t - cur.t1) / 280) : 1;
        Object.assign(u.sel.style, { left: (s.x - 2) + 'px', top: (s.y - 2) + 'px', width: (w + 4) + 'px', height: (h + 4) + 'px', opacity: fade });
        const big = e.w > 60 && e.h > 20;
        u.sel.querySelectorAll('i').forEach((i) => { i.style.display = big ? 'block' : 'none'; });
        if (cur.k === 'drag' && t <= cur.t1 + 120 && e.w > 40) {
          u.dim.textContent = `${Math.round(w)} × ${Math.round(h)}`;
          Object.assign(u.dim.style, { left: (s.x + w / 2) + 'px', top: (s.y + h + 8) + 'px', opacity: fade });
        } else {
          u.dim.style.opacity = 0;
        }
        if (cur.k === 'dup' && t <= cur.t1) {
          const p = pos(c, t);
          Object.assign(u.alt.style, { left: (p.x + 16) + 'px', top: (p.y - 16) + 'px', opacity: 1 });
        } else {
          u.alt.style.opacity = 0;
        }
      } else {
        u.sel.style.opacity = 0; u.dim.style.opacity = 0; u.alt.style.opacity = 0;
      }
    }
    const m = A.find((a) => a.k === 'mq');
    if (t >= m.t0) {
      const p = eio(clamp((t - m.t0) / (m.t1 - m.t0)));
      const x1 = lerp(m.x0, m.x1, p);
      const y1 = lerp(m.y0, m.y1, p);
      Object.assign(MQ.style, { left: m.x0 + 'px', top: m.y0 + 'px', width: (x1 - m.x0) + 'px', height: (y1 - m.y0) + 'px' });
      MQ.style.background = t > m.t1 ? 'transparent' : 'rgba(255,255,255,.035)';
      MQ.style.opacity = t < T_FLY ? 1 : 1 - clamp((t - T_FLY) / 160);
    } else {
      MQ.style.opacity = 0;
    }
    for (const c in CUR) {
      const u = CUR[c];
      const d = CD[c];
      const p = pos(c, t);
      const first = u.an[0].t;
      const last = u.an[u.an.length - 1].t;
      const op = t < first ? 0 : Math.min(clamp((t - first) / 200), 1 - clamp((t - (last - 260)) / 260));
      d.style.opacity = op;
      d.style.transform = `translate(${Math.round(p.x * 2) / 2}px,${Math.round(p.y * 2) / 2}px)`;
      d.querySelector('svg').style.transform = p.press ? 'scale(.9)' : 'none';
      d.classList.toggle('flip', p.x > 770);
      const lc = u.clicks.filter((k) => k <= t).pop();
      const rp = d.querySelector('.rp');
      if (lc != null && t - lc < 380) {
        const q = (t - lc) / 380;
        rp.style.opacity = 0.6 * (1 - q);
        rp.style.transform = `scale(${0.3 + q * 0.9})`;
      } else {
        rp.style.opacity = 0;
      }
    }
  }

  const sp0 = (p) => 1 - Math.exp(-6 * p) * (Math.cos(5 * p) + 1.2 * Math.sin(5 * p));
  const SP1 = sp0(1);
  const spring = (p) => (p >= 1 ? 1 : sp0(p) / SP1);
  const cins = Array.from(document.querySelectorAll('.cin'));
  let base;
  let target;
  const BH = 60;
  const BF = 52;
  const BP = 22;

  function layout() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const k = Math.min(1, (vw - 140) / W, (vh - BH - BF - 130) / H);
    base = { x: (vw - W * k) / 2, y: (vh - H * k) / 2 + (BH - BF) / 2, s: k };
    Object.assign($('bench').style, {
      left: (base.x - BP) + 'px',
      top: (base.y - BH - 14) + 'px',
      width: (W * k + BP * 2) + 'px',
      height: (H * k + BH + BF + 28) + 'px',
    });
    const r = $('thumb').getBoundingClientRect();
    target = { x: r.left, y: r.top, s: r.width / W };
  }

  const NAMES = ['拆分', '编写', '复核', '测试'];
  const busy = (c, t) => A.some((a) => a.c === c && a.k !== 'at' && t >= a.t0 - 60 && t <= a.t1 + (a.k === 'check' ? 320 : a.k === 'flag' ? a.until - a.t0 : 220));
  function setTxt(elem, txt, cls) {
    if (elem._t !== txt) { elem.textContent = txt; elem._t = txt; }
    elem.className = cls || '';
  }

  function updateBench(t) {
    const ein = 1 - Math.pow(2, -10 * clamp(t / 320));
    const eout = clamp((t - T_FLY) / 240);
    const bench = $('bench');
    bench.style.opacity = (ein * (1 - eout)).toFixed(3);
    bench.style.transform = t >= 320 ? 'none' : `scale(${(0.97 + 0.03 * ein).toFixed(4)})`;
    bench.style.willChange = t >= 320 ? 'auto' : 'opacity,transform';
    bench.style.transformOrigin = '50% 50%';

    let ph = 0;
    for (let i = 0; i < 4; i++) if (t >= PH[i]) ph = i;
    const done = t >= T_PASS;
    document.querySelectorAll('#bsegs u').forEach((u, i) => {
      const f = i < ph ? 1 : i > ph ? 0 : clamp((t - PH[i]) / (PH[i + 1] - PH[i]));
      u.style.transform = `scaleX(${done ? 1 : f})`;
      u.style.background = done ? 'var(--ok)' : '#fff';
    });
    const phaseName = deliveryMeta.documentWork && ph === 3 ? '文件检查' : NAMES[ph];
    setTxt($('bstep'), done ? '全部通过 · 4/4' : `${phaseName} · ${ph + 1}/4`, done ? 'okt' : '');
    $('bstep').style.color = done ? 'var(--ok)' : '#fff';

    const fp = clamp((t - PH[1]) / (PH[2] - PH[1]));
    setTxt($('r_files'), `${Math.round(deliveryMeta.filesCount * fp)} 个文件`, fp > 0 ? '' : 'mu');
    if (deliveryMeta.documentWork) setTxt($('r_test'), done ? '通过' : t < PH[3] ? '待检查' : '检查中', done ? 'ok' : 'mu');
    else if (t < PH[3]) setTxt($('r_test'), '待运行', 'mu');
    else if (!done) setTxt($('r_test'), `运行中 ${Math.min(deliveryMeta.testsCount, Math.floor(deliveryMeta.testsCount * clamp((t - PH[3]) / (T_PASS - PH[3]))))}/${deliveryMeta.testsCount}`, '');
    else setTxt($('r_test'), `${deliveryMeta.testsCount} 通过 · 0 失败`, 'ok');

    if (t < T_FLAG) setTxt($('r_rev'), t < PH[1] + 600 ? '等待' : '跟进中', 'mu');
    else if (t < T_FIXED + 200) setTxt($('r_rev'), '退回 1 处', 'bad');
    else setTxt($('r_rev'), '通过', 'ok');

    setTxt($('r_time'), `${Math.round(deliveryMeta.durationMinutes * clamp(t / T_PASS))} 分钟`, '');

    for (const c in CUR) {
      const d = $('mc_' + c);
      const sd = d.querySelector('.sd');
      if (done) { sd.style.background = 'var(--ok)'; sd.style.opacity = 1; d.style.color = '#fff'; }
      else if (busy(c, t)) { sd.style.background = '#fff'; sd.style.opacity = (0.55 + 0.45 * Math.sin(t / 170)).toFixed(2); d.style.color = '#fff'; }
      else { sd.style.background = '#48484a'; sd.style.opacity = 1; d.style.color = 'var(--mut)'; }
    }
  }

  function render(t) {
    const S = stateAt(t);
    paint(D, S);
    overlays(S, t);

    const fp = clamp((t - T_FLY) / FLY);
    const s = spring(fp);
    const x = lerp(base.x, target.x, s);
    const y = lerp(base.y, target.y, s);
    const sc = lerp(base.s, target.s, s);
    const build = $('build');
    build.style.transform = fp <= 0
      ? (Math.abs(sc - 1) < 1e-6 ? `translate(${Math.round(x)}px,${Math.round(y)}px)` : `translate(${Math.round(x)}px,${Math.round(y)}px) scale(${sc})`)
      : `translate(${x}px,${y}px) scale(${sc})`;
    build.style.willChange = fp > 0 && fp < 1 ? 'transform' : 'auto';
    build.querySelector('.bg').style.opacity = clamp(fp * 2.2);
    build.style.borderRadius = (10 / Math.max(sc, 0.01)) * clamp(fp * 1.5) + 'px';
    build.style.overflow = fp > 0 ? 'hidden' : 'visible';
    $('card').style.opacity = 0.25 + 0.75 * eo(clamp((fp - 0.35) / 0.5));
    $('ctx').style.opacity = eo(clamp((t - (T_FLY - 80)) / 560));
    build.style.opacity = 1 - eo(clamp((fp - 0.2) / 0.5));
    $('thumb').style.visibility = fp >= 0.7 ? 'visible' : 'hidden';

    cins.forEach((e, i) => {
      const q = eo(clamp((t - T_CARD - i * 70) / 360));
      e.style.opacity = q;
      e.style.transform = `translateY(${(1 - q) * 6}px)`;
    });
    updateBench(t);
    const ce = eo(clamp((t - T_CARD - 120) / 420));
    $('cedge').style.transform = `scaleY(${ce})`;
    document.querySelectorAll('#csegs i').forEach((i) => { i.style.background = t > T_CARD ? 'var(--ok)' : '#fff'; });

    $('outro-bar').hidden = t >= END - 200;
  }

  function notifyPlayedOnce(skipped) {
    if (deliveryMeta.markedPlayed) return;
    deliveryMeta.markedPlayed = true;
    if (api && typeof api.markPlayed === 'function') {
      api.markPlayed({ appVersion: deliveryMeta.appVersion, skipped: Boolean(skipped) }).catch(() => {});
    }
  }

  let start = 0;
  let raf = 0;
  let playing = false;
  function now() { return (performance.now() - start) * SPEED; }

  function play() {
    layout();
    start = performance.now();
    playing = true;
    cancelAnimationFrame(raf);
    const step = () => {
      const t = now();
      render(t);
      if (t < END + 60) {
        raf = requestAnimationFrame(step);
      } else {
        playing = false;
        notifyPlayedOnce(false);
      }
    };
    raf = requestAnimationFrame(step);
  }

  function jumpEnd(skipped) {
    cancelAnimationFrame(raf);
    playing = false;
    render(END + 100);
    notifyPlayedOnce(skipped !== false);
  }

  window.addEventListener('resize', () => {
    layout();
    if (!playing) render(END + 100);
  });

  $('skip').addEventListener('click', (e) => {
    e.stopPropagation();
    jumpEnd(true);
  });

  $('disable-btn').addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = $('disable-btn');
    btn.disabled = true;
    if (api && typeof api.setEnabled === 'function') {
      try { await api.setEnabled(false); } catch (_) {}
    } else {
      try { localStorage.setItem('ma.outro.enabled', '0'); } catch (_) {}
    }
    btn.textContent = '已关闭自动播放';
    jumpEnd(true);
  });

  ['bopen', 'bdiff', 'brevert'].forEach((id) => {
    $(id).addEventListener('click', (e) => {
      e.stopPropagation();
      const hasFiles = deliveryMeta.deliverables.length > 0;
      if (id === 'brevert') {
        if (api && typeof api.close === 'function') {
          api.close({ appVersion: deliveryMeta.appVersion }).catch(() => {});
        } else if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'outro:closed' }, '*');
        }
        return;
      }
      const action = hasFiles ? (id === 'bopen' ? 'open' : 'reveal') : id;
      if (api && typeof api.triggerAction === 'function') {
        api.triggerAction(action, {
          spaceId: deliveryMeta.spaceId,
          file: deliveryMeta.primaryFile,
          projectName: deliveryMeta.projectName,
          roundLabel: deliveryMeta.roundLabel,
        }).catch(() => {});
      }
    });
  });

  document.addEventListener('click', (e) => {
    if (e.target.closest('#ctl') || e.target.closest('.outro-bar') || e.target.closest('#card')) return;
    if (playing) jumpEnd(true);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (playing) jumpEnd(true);
      else if (api && typeof api.close === 'function') api.close().catch(() => {});
    }
  });

  $('replay').addEventListener('click', (e) => { e.stopPropagation(); play(); });
  $('spd').textContent = SPEED + 'x';
  if (SPEED === 2) $('spd').classList.add('on');
  $('spd').addEventListener('click', (e) => {
    e.stopPropagation();
    const t = playing ? now() : null;
    SPEED = SPEED === 1 ? 2 : 1;
    $('spd').textContent = SPEED + 'x';
    $('spd').classList.toggle('on', SPEED === 2);
    if (t != null) start = performance.now() - t / SPEED;
  });

  applyDeliveryPayload(deliveryMeta);
  if (api && typeof api.onPayload === 'function') {
    api.onPayload((payload) => applyDeliveryPayload(payload));
  }
  if (window.__OUTRO_PAYLOAD__) {
    applyDeliveryPayload(window.__OUTRO_PAYLOAD__);
  }

  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const startFlow = () => {
    buildAnchors();
    layout();
    if (Q.has('t')) render(Number(Q.get('t')));
    else if (reduce) jumpEnd(true);
    else setTimeout(play, 250);
  };

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(startFlow);
  } else {
    startFlow();
  }
})();
