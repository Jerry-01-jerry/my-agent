// C3/C7/D3：引导页前端交互逻辑（入场动画约 3.5 秒 + 贴 Key → 选成员 → 建第一个项目 → 怎么提需求；支持主窗口内嵌 iframe）
(function () {
  'use strict';

  function installEmbeddedOnboardingBridge() {
    if (window.onboardingApi || window.parent === window) return window.onboardingApi || null;
    let seq = 0;
    const pending = new Map();
    const callParent = (method, args) => new Promise((resolve) => {
      const id = 'ob-' + (++seq) + '-' + Date.now().toString(36);
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: 'BRIDGE_TIMEOUT' });
      }, 15000);
      pending.set(id, (res) => { clearTimeout(timer); resolve(res); });
      try {
        window.parent.postMessage({ __onboardingRpc: true, id, method, args }, '*');
      } catch (_) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, error: 'BRIDGE_POST_FAILED' });
      }
    });
    window.addEventListener('message', (ev) => {
      const d = ev && ev.data;
      if (d && d.__onboardingRes && d.id && pending.has(d.id)) {
        const fn = pending.get(d.id);
        pending.delete(d.id);
        fn(d.result);
      }
    });
    const methods = [
      'getState', 'complete', 'skip', 'reset', 'pickFolder',
      'listKeys', 'setKey', 'testKey', 'getKeyGuides',
      'getChatGptStatus', 'signInChatGpt',
    ];
    const bridged = {};
    methods.forEach((m) => { bridged[m] = (...args) => callParent(m, args); });
    window.onboardingApi = bridged;
    return bridged;
  }

  const api = installEmbeddedOnboardingBridge();
  const IS_INTRO_ONLY = new URLSearchParams(window.location.search).get('introOnly') === '1';
  if (IS_INTRO_ONLY) {
    const wrap = document.querySelector('.wrap');
    if (wrap) wrap.style.display = 'none';
  }
  const Logos = (window.UiLogos && window.UiLogos.LOGOS) || {};

  const VENDORS = [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      color: '#4d6bfe',
      sub: '最省钱，工程师和项目经理都能当',
      placeholder: 'sk-...',
      guide: '前往 <strong>platform.deepseek.com</strong> 注册并创建 API Key，充值几元即可用很久。',
    },
    {
      id: 'openai',
      name: 'GPT · OpenAI',
      color: '#ececf1',
      sub: '支持 API Key 或 ChatGPT 套餐登录',
      placeholder: 'sk-...',
      supportsChatGptLogin: true,
      guide: '可直接点击「用 ChatGPT 登录」（仅支持 ChatGPT Plus / Pro 订阅账号；使用量计入你的 Codex 额度），或前往 <strong>platform.openai.com</strong> 创建 API Key。',
    },
    {
      id: 'gemini',
      name: 'Gemini',
      color: '#8b9cff',
      sub: '免费额度多 · Google AI Studio',
      placeholder: 'AIza...',
      guide: '前往 <strong>aistudio.google.com/apikey</strong> 一键免费创建 API Key。',
    },
    {
      id: 'kimi',
      name: 'Kimi',
      color: '#b9c3d3',
      sub: '中文好 · 月之暗面开放平台',
      placeholder: 'sk-...',
      guide: '前往 <strong>platform.moonshot.cn</strong> 创建 API Key（自带 25 秒调用间隔保护）。',
    },
    {
      id: 'doubao',
      name: '豆包',
      color: '#4ea1ff',
      sub: '火山方舟 Ark API Key',
      placeholder: '输入火山方舟 API Key',
      guide: '前往 <strong>console.volcengine.com/ark</strong> 开通模型并创建 API Key。',
    },
    {
      id: 'zhipu',
      name: '智谱 GLM',
      color: '#c38cff',
      sub: '有免费模型与草稿生图额度',
      placeholder: '输入智谱 BigModel API Key',
      guide: '前往 <strong>open.bigmodel.cn</strong> 注册并获取 API Key。',
    },
  ];

  const TIER_LABELS = { best: '最好', balanced: '均衡', budget: '省钱' };

  const TOTAL_MAX_STEP = 5;
  const HOWTO_CHANNELS = ['# 主群', '私聊 · 工程师', '# 主群'];
  const HOWTO_AUTO_MS = 4600;

  const state = {
    step: 0,
    howtoScene: 0,
    activeVendor: 'deepseek',
    configuredKeys: {}, // { [vendorId]: { masked, source } }
    chatGptSignedIn: false,
    leader: 'deepseek',
    members: ['deepseek', 'gemini'],
    tier: 'balanced',
    projectName: '我的第一个项目',
    folderPath: null,
    initialPrompt: '',
    guidesById: {},
  };
  let howtoTimer = null;

  function $(id) { return document.getElementById(id); }

  // ── 右侧漂浮群聊背景 ──────────────────────────────────────────
  function initBackdrop() {
    const lines = [
      ['项目经理', '#ececf1', '拆成 3 块，工程师写、测试工程师跑测、评审专家查'],
      ['工程师', '#8b9cff', '写好了，新测试 6/6 全绿'],
      ['评审专家', '#4d6bfe', '第 42 行没检查空值，补一下再交'],
      ['测试工程师', '#34c77b', '回归测试全部通过'],
      ['Kimi', '#b9c3d3', '已归档，本轮花费 ¥0.4'],
      ['智谱', '#c38cff', '额度 19:00 刷新'],
      ['项目经理', '#ececf1', '改动涉及删除文件，等老板点头'],
      ['工程师', '#8b9cff', '私聊的新想法已转告项目经理'],
      ['评审专家', '#4d6bfe', '这次没问题，通过'],
      ['测试工程师', '#34c77b', '集成测试全部通过'],
    ];
    const stage = $('stage');
    if (!stage) return;
    let html = '';
    for (let k = 0; k < 2; k++) {
      for (let r = 0; r < 3; r++) {
        lines.forEach((l, i) => {
          const hi = (i + r) % 7 === 0;
          const ml = (i * 37 + r * 90) % 220;
          html += `<div class="msg${hi ? ' hi' : ''}" style="margin-left:${ml}px"><span class="who" style="color:${l[1]}">${l[0]}</span><span class="txt">${l[2]}</span></div>`;
        });
      }
    }
    stage.innerHTML = html;
  }

  // ── 入场动画（定稿约 3.5 秒） ──────────────────────────────────
  const introTimers = [];
  function clearIntroTimers() {
    while (introTimers.length) clearTimeout(introTimers.pop());
  }

  function endIntro() {
    clearIntroTimers();
    const el = $('intro');
    if (!el || el.dataset.ended === '1') return;
    el.dataset.ended = '1';
    el.classList.add('fading');
    if (IS_INTRO_ONLY && window.parent && window.parent !== window) {
      setTimeout(() => {
        try { window.parent.postMessage({ type: 'onboarding:intro-ended' }, '*'); } catch (_) {}
      }, 650);
    }
    setTimeout(() => { if (el.parentNode) el.remove(); }, 850);
  }

  function playIntro() {
    const q = new URLSearchParams(window.location.search);
    const reduced = !IS_INTRO_ONLY && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!IS_INTRO_ONLY && (q.has('step') || q.get('skipIntro') === '1' || reduced)) {
      const el = $('intro');
      if (el) el.remove();
      if (q.has('step')) go(Number(q.get('step')) || 0);
      if (q.has('scene')) setHowtoScene(Number(q.get('scene')) || 0, { auto: false });
      return;
    }

    const line = $('line');
    const glow = $('glow');
    const hero = $('hero');
    const brand = $('brand');
    const prefix = 'Welcome to the Age of ';
    const accent = 'AGI';

    let html = '';
    let idx = 0;
    for (const ch of prefix) {
      html += `<span class="ch" style="animation-delay:${idx * 36}ms">${ch === ' ' ? '&nbsp;' : ch}</span>`;
      idx++;
    }
    const accentDelay = idx * 36 + 220; // ~1012ms
    html += `<span class="ch acc" style="animation-delay:${accentDelay}ms">${accent}</span>`;
    line.innerHTML = html;

    // 精确对齐定稿约 3.5 秒总时长：
    // 0–1.0s 逐字浮现 → 1.0s 光晕+AGI → 1.7s 品牌淡入 → 2.8s 上移淡出 → 3.5s 进入首页
    introTimers.push(setTimeout(() => glow.classList.add('on'), accentDelay));
    introTimers.push(setTimeout(() => brand.classList.add('on'), accentDelay + 580));
    if (!q.has('hold')) {
      introTimers.push(setTimeout(() => hero.classList.add('out'), 2800));
      introTimers.push(setTimeout(endIntro, 3500));
    }
  }

  // ── Step 4：怎么提需求 动画示意 ─────────────────────────────────
  function stopHowtoCycle() {
    if (howtoTimer) {
      clearTimeout(howtoTimer);
      howtoTimer = null;
    }
  }

  function setHowtoScene(idx, opts = {}) {
    const nextIdx = ((Number(idx) || 0) % 3 + 3) % 3;
    state.howtoScene = nextIdx;
    const auto = opts.auto !== false;
    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    document.querySelectorAll('#howto-list .howto-item').forEach((item) => {
      const isOn = Number(item.dataset.scene) === nextIdx;
      item.classList.toggle('sel', isOn);
      item.classList.remove('auto-playing');
      if (isOn && auto && !reduced) {
        void item.offsetWidth;
        item.classList.add('auto-playing');
      }
    });
    document.querySelectorAll('#howto-tabs .htab').forEach((tab) => {
      tab.classList.toggle('on', Number(tab.dataset.scene) === nextIdx);
    });
    const ch = $('howto-channel');
    if (ch) ch.textContent = HOWTO_CHANNELS[nextIdx] || '# 主群';

    document.querySelectorAll('#howto-demo .howto-scene').forEach((scene) => {
      const isOn = Number(scene.dataset.scene) === nextIdx;
      scene.classList.toggle('on', isOn);
      scene.classList.remove('playing');
      if (isOn) {
        void scene.offsetWidth;
        scene.classList.add('playing');
      }
    });

    stopHowtoCycle();
    if (auto && !reduced && state.step === 4) {
      howtoTimer = setTimeout(() => setHowtoScene(nextIdx + 1, { auto: true }), HOWTO_AUTO_MS);
    }
  }

  // ── 步骤切换 ────────────────────────────────────────────────────
  function go(nextStep) {
    const clamped = Math.max(0, Math.min(TOTAL_MAX_STEP, Number(nextStep) || 0));
    state.step = clamped;
    document.querySelectorAll('.step').forEach((s) => {
      s.classList.toggle('on', Number(s.dataset.step) === clamped);
    });
    const dotsHost = $('dots');
    const isSetupStep = clamped >= 1 && clamped <= 4;
    if (dotsHost) dotsHost.classList.toggle('hidden', !isSetupStep);
    document.querySelectorAll('#dots i').forEach((d, k) => {
      d.classList.toggle('on', isSetupStep && k === clamped - 1);
    });
    const preview = $('preview-card');
    if (preview) preview.classList.toggle('on', clamped >= 2 && clamped !== 4);
    const rightPane = $('right-pane');
    if (rightPane) rightPane.classList.toggle('howto-mode', clamped === 4);
    const howtoDemo = $('howto-demo');
    if (howtoDemo) howtoDemo.classList.toggle('on', clamped === 4);
    if (clamped === 2) renderMembers();
    if (clamped === 4) {
      setHowtoScene(state.howtoScene, { auto: true });
    } else {
      stopHowtoCycle();
    }
    if (clamped === 5) renderSummary();
  }

  // ── Step 1：厂商标签 & Key 保存测试 ─────────────────────────────
  function vendorById(id) {
    return VENDORS.find((v) => v.id === id) || VENDORS[0];
  }

  function logoHtml(id, name) {
    if (Logos[id] && Logos[id].svg) {
      return `<span class="logo-plate">${Logos[id].svg}</span>`;
    }
    return `<span class="logo-plate dark">${(name || id).slice(0, 1)}</span>`;
  }

  function renderVendorTabs() {
    const host = $('vendor-tabs');
    if (!host) return;
    host.innerHTML = '';
    VENDORS.forEach((v) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isConf = Boolean(state.configuredKeys[v.id]) || (v.id === 'openai' && state.chatGptSignedIn);
      btn.className = 'vtab' + (state.activeVendor === v.id ? ' on' : '') + (isConf ? ' configured' : '');
      btn.innerHTML = `<span class="vdot" style="background:${v.color}"></span><span>${v.name}</span><span class="vok">✓</span>`;
      btn.addEventListener('click', () => {
        state.activeVendor = v.id;
        renderVendorTabs();
        renderVendorPanel();
      });
      host.appendChild(btn);
    });
  }

  function renderVendorPanel() {
    const v = vendorById(state.activeVendor);
    $('key-label').textContent = `${v.name} API Key`;
    $('key-input').placeholder = v.placeholder;
    $('key-input').value = '';
    const conf = state.configuredKeys[v.id];
    const maskedEl = $('key-masked');
    if (v.id === 'openai' && state.chatGptSignedIn) {
      maskedEl.textContent = '已登录 ChatGPT 套餐';
    } else if (conf && conf.masked) {
      maskedEl.textContent = `已保存 ${conf.masked}`;
    } else {
      maskedEl.textContent = '';
    }

    const cgBtn = $('btn-chatgpt-login');
    cgBtn.style.display = v.supportsChatGptLogin ? 'inline-flex' : 'none';
    cgBtn.textContent = state.chatGptSignedIn ? '已登录 ChatGPT 套餐' : '用 ChatGPT 登录';

    const gbox = $('guide-box');
    const remoteGuide = state.guidesById[v.id];
    if (remoteGuide && remoteGuide.applyUrl) {
      gbox.innerHTML = `<strong>${v.name}</strong>：${remoteGuide.pricingTier || v.sub}<br>申请入口：${remoteGuide.applyUrl}`;
    } else {
      gbox.innerHTML = v.guide;
    }
    setKeyStatus('', '');
  }

  function setKeyStatus(text, cls) {
    const el = $('key-status');
    el.textContent = text;
    el.className = 'status-line' + (cls ? ' ' + cls : '');
  }

  async function saveAndTestKey() {
    const v = vendorById(state.activeVendor);
    const raw = ($('key-input').value || '').trim();
    if (raw.length < 6) {
      setKeyStatus('请先粘贴完整的 API Key（至少 6 位）。', 'warn');
      return;
    }
    const btn = $('btn-save-key');
    btn.disabled = true;
    setKeyStatus('正在保存并测试连接…', '');

    try {
      if (api && typeof api.setKey === 'function') {
        const saved = await api.setKey({ providerId: v.id, apiKey: raw });
        if (!saved || !saved.ok) {
          setKeyStatus((saved && saved.detail) || '保存失败，请检查 Key 格式。', 'bad');
          return;
        }
        const masked = (saved.provider && saved.provider.masked) || ('****' + raw.slice(-4));
        state.configuredKeys[v.id] = { masked, source: 'safeStorage' };
        if (!state.members.includes(v.id)) state.members.push(v.id);
        $('key-input').value = '';
        renderVendorTabs();
        $('key-masked').textContent = `已保存 ${masked}`;

        if (typeof api.testKey === 'function') {
          const tested = await api.testKey({ providerId: v.id });
          if (tested && tested.ok) {
            setKeyStatus(`已保存并连接成功（${tested.latencyMs || 0}ms）。`, 'ok');
          } else {
            setKeyStatus(`Key 已保存，但连接测试未通过：${(tested && tested.detail) || '请稍后在设置里重试'}`, 'warn');
          }
        } else {
          setKeyStatus(`已安全保存（${masked}）。`, 'ok');
        }
      } else {
        // 独立浏览器预览模式兜底（绝不落盘明文）
        const masked = '****' + raw.slice(-4);
        state.configuredKeys[v.id] = { masked, source: 'preview' };
        if (!state.members.includes(v.id)) state.members.push(v.id);
        $('key-input').value = '';
        renderVendorTabs();
        $('key-masked').textContent = `已记录 ${masked}`;
        setKeyStatus(`预览模式已记录 ${v.name}（${masked}），接入主程序后将存入系统钥匙串。`, 'ok');
      }
    } catch (err) {
      setKeyStatus('当前主进程尚未注册密钥接口，已留桩；稍后可在设置页完成配置。', 'warn');
    } finally {
      btn.disabled = false;
    }
  }

  async function signInChatGpt() {
    const btn = $('btn-chatgpt-login');
    btn.disabled = true;
    setKeyStatus('正在拉起浏览器登录 ChatGPT（仅支持 Plus / Pro，用量计入你的 Codex 额度）…', '');
    try {
      if (api && typeof api.signInChatGpt === 'function') {
        const res = await api.signInChatGpt();
        if (res && res.ok) {
          state.chatGptSignedIn = true;
          if (!state.members.includes('openai')) state.members.push('openai');
          renderVendorTabs();
          renderVendorPanel();
          setKeyStatus('ChatGPT 套餐登录成功（用量计入你的 Codex 额度）。', 'ok');
        } else {
          setKeyStatus((res && res.detail) || 'ChatGPT 登录未完成，请重试或改贴 API Key。', 'warn');
        }
      } else {
        setKeyStatus('请在主程序里点击登录（仅支持 Plus / Pro，用量计入 Codex 额度）。', 'warn');
      }
    } catch (_) {
      setKeyStatus('主进程尚未接入 ChatGPT 登录通道，可先贴 API Key 或稍后在设置里登录。', 'warn');
    } finally {
      btn.disabled = false;
    }
  }

  // ── Step 2：选成员与默认档位 ────────────────────────────────────
  function renderMembers() {
    const grid = $('member-grid');
    if (!grid) return;
    grid.innerHTML = '';
    VENDORS.forEach((v) => {
      const isSelected = state.members.includes(v.id);
      const isLeader = state.leader === v.id;
      const isReady = Boolean(state.configuredKeys[v.id]) || (v.id === 'openai' && state.chatGptSignedIn);
      const card = document.createElement('div');
      card.className = 'mchip' + (isSelected ? ' sel' : '') + (isLeader ? ' leader' : '');
      card.innerHTML = `
        ${logoHtml(v.id, v.name)}
        <div style="min-width:0">
          <div class="mn">${v.name}</div>
          <div class="ms">${isReady ? '已就绪' : '稍后补 key'}</div>
        </div>
        <span class="mtag">${isLeader ? '项目经理' : (isSelected ? '设为项目经理' : '未选')}</span>
      `;
      card.addEventListener('click', (e) => {
        if (e.target.classList.contains('mtag') && isSelected && !isLeader) {
          state.leader = v.id;
          renderMembers();
          return;
        }
        if (isSelected) {
          if (state.members.length <= 1) return;
          state.members = state.members.filter((m) => m !== v.id);
          if (state.leader === v.id) state.leader = state.members[0];
        } else {
          state.members.push(v.id);
        }
        renderMembers();
      });
      grid.appendChild(card);
    });

    const badge = $('cross-vendor-badge');
    if (state.members.length >= 2) {
      badge.className = 'badge-ok';
      badge.textContent = `已选 ${state.members.length} 家 · 满足异厂互查`;
    } else {
      badge.className = 'badge-warn';
      badge.textContent = '建议至少选 2 家不同厂商以启用异厂互查';
    }
  }

  // ── Step 4：摘要与完成 ──────────────────────────────────────────
  function renderSummary() {
    const readyNames = VENDORS
      .filter((v) => state.configuredKeys[v.id] || (v.id === 'openai' && state.chatGptSignedIn))
      .map((v) => v.name);
    $('sum-keys').textContent = readyNames.length ? readyNames.join('、') : '稍后在设置里配置';
    $('sum-leader').textContent = vendorById(state.leader).name;
    $('sum-members').textContent = state.members.map((id) => vendorById(id).name).join('、');
    $('sum-tier').textContent = TIER_LABELS[state.tier] || '均衡';
    const pname = ($('project-name').value || '').trim() || '我的第一个项目';
    state.projectName = pname;
    state.initialPrompt = ($('project-prompt').value || '').trim();
    $('sum-project').textContent = state.folderPath ? `${pname}（已绑目录）` : pname;
  }

  async function finishOnboarding() {
    renderSummary();
    const btn = $('btn-enter-app');
    btn.disabled = true;
    btn.textContent = '正在进入…';

    const payload = {
      leader: state.leader,
      members: state.members.slice(),
      tier: state.tier,
      firstProject: {
        name: state.projectName,
        folderPath: state.folderPath,
        initialPrompt: state.initialPrompt,
      },
    };

    try {
      if (api && typeof api.complete === 'function') {
        await api.complete(payload);
      } else {
        try { localStorage.setItem('ma.onboarding.completed', '1'); } catch (_) {}
      }
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'onboarding:completed', payload }, '*');
      }
      window.dispatchEvent(new CustomEvent('onboarding:completed', { detail: payload }));
    } finally {
      btn.disabled = false;
      btn.textContent = '进入 my-agent';
    }
  }

  async function skipAllOnboarding() {
    if (api && typeof api.skip === 'function') {
      try { await api.skip(); } catch (_) {}
    } else {
      try { localStorage.setItem('ma.onboarding.completed', '1'); } catch (_) {}
    }
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'onboarding:skipped' }, '*');
    }
    window.dispatchEvent(new CustomEvent('onboarding:skipped'));
  }

  async function hydrateFromHost() {
    if (!api) return;
    try {
      if (typeof api.listKeys === 'function') {
        const res = await api.listKeys();
        if (res && Array.isArray(res.providers)) {
          res.providers.forEach((p) => {
            if (p && p.configured) {
              state.configuredKeys[p.id] = { masked: p.masked || '已配置', source: p.source };
            }
          });
        }
      }
    } catch (_) {}
    try {
      if (typeof api.getKeyGuides === 'function') {
        const g = await api.getKeyGuides();
        if (g && g.ok && Array.isArray(g.guides)) {
          g.guides.forEach((item) => { if (item && item.id) state.guidesById[item.id] = item; });
        }
      }
    } catch (_) {}
    try {
      if (typeof api.getChatGptStatus === 'function') {
        const st = await api.getChatGptStatus();
        if (st && st.signedIn) state.chatGptSignedIn = true;
      }
    } catch (_) {}
    renderVendorTabs();
    renderVendorPanel();
  }

  function bindEvents() {
    $('intro-skip').addEventListener('click', endIntro);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') endIntro();
    });
    document.querySelectorAll('[data-go]').forEach((btn) => {
      btn.addEventListener('click', () => go(btn.dataset.go));
    });
    document.querySelectorAll('#howto-list .howto-item').forEach((item) => {
      const pick = () => setHowtoScene(Number(item.dataset.scene) || 0, { auto: false });
      item.addEventListener('click', pick);
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
      });
    });
    document.querySelectorAll('#howto-tabs .htab').forEach((tab) => {
      tab.addEventListener('click', () => setHowtoScene(Number(tab.dataset.scene) || 0, { auto: false }));
    });
    $('btn-skip-all').addEventListener('click', skipAllOnboarding);
    $('btn-save-key').addEventListener('click', saveAndTestKey);
    $('btn-chatgpt-login').addEventListener('click', signInChatGpt);
    $('btn-toggle-guide').addEventListener('click', () => {
      $('guide-box').classList.toggle('open');
    });
    document.querySelectorAll('#tier-row .tcard').forEach((card) => {
      card.addEventListener('click', () => {
        document.querySelectorAll('#tier-row .tcard').forEach((x) => x.classList.remove('sel'));
        card.classList.add('sel');
        state.tier = card.dataset.tier || 'balanced';
      });
    });
    $('btn-pick-folder').addEventListener('click', async () => {
      if (!api || typeof api.pickFolder !== 'function') {
        $('folder-path').textContent = '预览模式无法调起系统目录选择器（主程序可用）';
        return;
      }
      try {
        const res = await api.pickFolder();
        if (res && res.ok && res.folderPath) {
          state.folderPath = res.folderPath;
          $('folder-path').textContent = res.folderPath;
          $('btn-clear-folder').style.display = 'inline-block';
        }
      } catch (_) {}
    });
    $('btn-clear-folder').addEventListener('click', () => {
      state.folderPath = null;
      $('folder-path').textContent = '未绑定文件夹（可稍后绑定）';
      $('btn-clear-folder').style.display = 'none';
    });
    $('btn-enter-app').addEventListener('click', finishOnboarding);
  }

  function hydrateHowtoAvatars() {
    document.querySelectorAll('#howto-demo .demo-av[data-logo]').forEach((el) => {
      const id = el.dataset && el.dataset.logo;
      if (id && Logos[id] && Logos[id].svg) {
        el.innerHTML = Logos[id].svg;
      } else if (el.dataset && el.dataset.fallback) {
        el.textContent = el.dataset.fallback;
      }
    });
  }

  initBackdrop();
  hydrateHowtoAvatars();
  renderVendorTabs();
  renderVendorPanel();
  renderMembers();
  bindEvents();
  hydrateFromHost();
  playIntro();
})();
