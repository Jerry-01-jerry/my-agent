// 设置页交互与真配置绑定（C2/C7）：接 settings:* / keys:* / balance:* / auth:chatgpt:* / mcp:* / external:*
(function () {
  'use strict';

  // C7：内嵌主窗口居中浮层时，自动通过 postMessage 桥接父窗口的 window.api，全程仅单窗口
  function installEmbeddedSettingsBridge() {
    if (window.settingsApi || window.parent === window) return window.settingsApi;
    let seq = 0;
    const pending = new Map();
    const changeListeners = new Set();
    const callParent = (method, args) => new Promise((resolve) => {
      const id = 'set-' + (++seq) + '-' + Date.now().toString(36);
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: 'BRIDGE_TIMEOUT' });
      }, 15000);
      pending.set(id, (res) => { clearTimeout(timer); resolve(res); });
      try {
        window.parent.postMessage({ __settingsRpc: true, id, method, args }, '*');
      } catch (_) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, error: 'BRIDGE_POST_FAILED' });
      }
    });

    window.addEventListener('message', (ev) => {
      const d = ev && ev.data;
      if (!d || typeof d !== 'object') return;
      if (d.__settingsRes && d.id && pending.has(d.id)) {
        const fn = pending.get(d.id);
        pending.delete(d.id);
        fn(d.result);
      } else if (d.__settingsPush && d.settings) {
        changeListeners.forEach((fn) => { try { fn(d.settings); } catch (_) {} });
      } else if (d.__settingsNav && d.section) {
        const navItem = document.querySelector(`.ni[data-s="${CSS.escape(d.section)}"]`);
        if (navItem) navItem.click();
      } else if (d.__settingsRefresh) {
        try { window.dispatchEvent(new CustomEvent('settings:refresh-all')); } catch (_) {}
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const extModal = document.getElementById('ext-confirm-modal');
        if (extModal && extModal.classList.contains('open')) {
          const cancelBtn = document.getElementById('ext-modal-cancel');
          if (cancelBtn) cancelBtn.click();
          else extModal.classList.remove('open');
          return;
        }
        try { window.parent.postMessage({ __settingsClose: true }, '*'); } catch (_) {}
      }
    });

    const proxyMethods = [
      'getSettings', 'updateSettings', 'addMemory', 'removeMemory', 'openDataFolder',
      'keysList', 'keysSet', 'keysDelete', 'keysAddCustom', 'keysRemoveCustom', 'keysTest', 'keysGuide', 'keysPresets',
      'balanceGet', 'balanceResetEstimates',
      'chatgptStatus', 'chatgptSignIn', 'chatgptSignOut',
      'mcpList', 'mcpAdd', 'mcpRemove', 'mcpToggle', 'mcpTest',
      'externalList', 'externalDetect', 'externalToggle',
      'spaceList', 'spaceCreate', 'spaceUnarchive',
      'hudSetVisible', 'hudSetDock', 'office3dOpen', 'replayIntro',
    ];
    const bridged = {
      platform: 'darwin',
      onSettingsChanged: (cb) => {
        if (typeof cb !== 'function') return () => {};
        changeListeners.add(cb);
        return () => changeListeners.delete(cb);
      },
      closeModal: () => {
        try { window.parent.postMessage({ __settingsClose: true }, '*'); } catch (_) {}
      },
    };
    proxyMethods.forEach((m) => {
      bridged[m] = (...args) => callParent(m, args);
    });
    window.settingsApi = bridged;
    return bridged;
  }

  const api = installEmbeddedSettingsBridge();
  const Logos = window.UiLogos || { LOGOS: {} };

  const TIER_DESC = {
    best: '每一步使用最强模型，同时最多 5 位工程师，所有计划均由另一厂商评审专家交叉审核。费用最高。',
    balanced: '默认推荐：同时最多 3 位工程师，超过 5 步或涉及删除、付费时由另一厂商交叉审核。',
    budget: '优先使用免费与低价模型，同时 1 位工程师，不审计划但保留异厂评审与费用上限。',
  };
  const TRASH_SVG = '<svg viewBox="0 0 24 24"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M10 11v6M14 11v6"/></svg>';
  const PROXY_DESC = {
    system: '使用系统代理设置',
    manual: '手动填写代理地址和端口',
    none: '直接连接，不经过代理',
  };
  const PROVIDER_LABELS = {
    deepseek: 'DeepSeek',
    openai: 'OpenAI / GPT',
    gemini: 'Google Gemini',
    kimi: 'Kimi（月之暗面）',
    doubao: '豆包（火山方舟）',
    zhipu: '智谱 GLM',
    qwen: '通义千问（百炼）',
  };

  let curSettings = null;
  let keysData = { providers: [], customProviders: [], encryptionAvailable: false };
  let guidesMap = {};
  let customPresets = [];
  let balanceMap = {};
  let chatgptInfo = null;
  let mcpServers = [];
  let extItems = [];
  let pendingExtConfirm = null;

  const FALLBACK_HOST_VENDORS = {
    'api.minimaxi.com': 'minimax',
    'api.minimax.io': 'minimax',
    'api.minimax.chat': 'minimax',
    'dashscope.aliyuncs.com': 'alibaba',
    'dashscope-intl.aliyuncs.com': 'alibaba',
    'open.bigmodel.cn': 'zhipu',
    'api.z.ai': 'zhipu',
    'api.siliconflow.cn': 'siliconflow',
    'api.siliconflow.com': 'siliconflow',
    'openrouter.ai': 'openrouter',
    'api.deepseek.com': 'deepseek',
    'api.openai.com': 'openai',
    'api.moonshot.cn': 'kimi',
    'api.moonshot.ai': 'kimi',
    'ark.cn-beijing.volces.com': 'doubao',
    'ark.cn-beijing.volcengineapi.com': 'doubao',
    'generativelanguage.googleapis.com': 'gemini',
    'api.anthropic.com': 'anthropic',
    'api.hunyuan.cloud.tencent.com': 'tencent',
    'api.stepfun.com': 'stepfun',
  };

  function inferVendorFromUrl(rawUrl, presets) {
    const s = String(rawUrl || '').trim();
    if (!s) return '';
    let host = '';
    try {
      host = new URL(s).hostname.toLowerCase();
    } catch (_) {
      return '';
    }
    if (Array.isArray(presets)) {
      for (const p of presets) {
        if (!p || !Array.isArray(p.endpoints)) continue;
        for (const ep of p.endpoints) {
          if (!ep || !ep.baseUrl) continue;
          try {
            if (new URL(ep.baseUrl).hostname.toLowerCase() === host) {
              return p.declaredVendor || p.id || '';
            }
          } catch (_) {}
        }
      }
    }
    return FALLBACK_HOST_VENDORS[host] || '';
  }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $all = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function makeAvatar(id, off) {
    const d = document.createElement('div');
    const logo = Logos.LOGOS[id];
    const dark = id === 'kimi' || id === 'claude';
    d.className = 'av' + (dark ? ' dark' : '') + (off ? ' off' : '');
    if (logo) {
      d.innerHTML = logo.svg;
    } else {
      d.textContent = id === 'doubao' ? '豆' : id === 'qwen' ? '千' : String(id || 'AI').slice(0, 2).toUpperCase();
    }
    return d;
  }

  // ── 左侧导航滑块 + 搜索 ──────────────────────────────────────────
  function initNav() {
    const sl = $('#sl');
    const nis = $all('.ni');
    const main = $('#main');
    let lock = 0;

    function mark(n) {
      if (!n) return;
      nis.forEach((x) => x.classList.toggle('on', x === n));
      sl.style.top = n.offsetTop + 'px';
      sl.style.height = n.offsetHeight + 'px';
    }

    nis.forEach((n) => {
      if (!n.hasAttribute('tabindex')) n.setAttribute('tabindex', '0');
      if (!n.hasAttribute('role')) n.setAttribute('role', 'button');
      const activate = () => {
        mark(n);
        lock = Date.now();
        const target = document.getElementById(n.dataset.s);
        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (target) target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth' });
      };
      n.addEventListener('click', activate);
      n.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate();
        }
      });
    });

    let scrollRaf = null;
    main.addEventListener('scroll', () => {
      if (Date.now() - lock < 600 || scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = null;
        let cur = nis[0];
        for (const n of nis) {
          const s = document.getElementById(n.dataset.s);
          if (s && !s.classList.contains('hide') && s.getBoundingClientRect().top < 150) cur = n;
        }
        if (main.scrollTop + main.clientHeight >= main.scrollHeight - 4) cur = nis[nis.length - 1];
        if (cur && !cur.classList.contains('on')) mark(cur);
      });
    }, { passive: true });

    requestAnimationFrame(() => {
      const hashId = (location.hash || '').replace(/^#/, '');
      const initial = hashId ? nis.find((n) => n.dataset.s === hashId) : nis[0];
      mark(initial || nis[0]);
      if (hashId) {
        const target = document.getElementById(hashId);
        if (target) target.scrollIntoView();
      }
    });

    $('#q').addEventListener('input', (e) => {
      const v = e.target.value.trim().toLowerCase();
      let any = false;
      $all('.sec').forEach((s) => {
        if (!v) {
          s.classList.remove('hide');
          $all('.row, .grp', s).forEach((r) => r.classList.remove('hide'));
          any = true;
          return;
        }
        const head = ((s.querySelector('h2') ? s.querySelector('h2').textContent : '') + ' ' +
          (s.querySelector('.sd') ? s.querySelector('.sd').textContent : '')).toLowerCase().includes(v);
        let hit = head;
        $all('.grp', s).forEach((g) => {
          let gh = false;
          $all('.row', g).forEach((r) => {
            const m = head || r.textContent.toLowerCase().includes(v);
            r.classList.toggle('hide', !m);
            if (m) gh = true;
          });
          if (!$all('.row', g).length) gh = head || g.textContent.toLowerCase().includes(v);
          g.classList.toggle('hide', !gh);
          if (gh) hit = true;
        });
        s.classList.toggle('hide', !hit);
        if (hit) any = true;
      });
      $('#empty').style.display = any ? 'none' : 'block';
    });
  }

  // ── 分段按钮与开关同步 ───────────────────────────────────────────
  function renderSeg(segEl, value) {
    if (!segEl) return;
    const spans = $all('span', segEl);
    const bar = $('b', segEl);
    let active = spans.find((s) => String(s.dataset.v) === String(value)) || spans[0];
    spans.forEach((s) => s.classList.toggle('on', s === active));
    if (bar && active) {
      bar.style.left = active.offsetLeft + 'px';
      bar.style.width = active.offsetWidth + 'px';
    }
  }

  function applySettingsToDom(s) {
    if (!s) return;
    curSettings = s;
    $all('.tg[data-bool]').forEach((btn) => {
      const k = btn.dataset.bool;
      btn.classList.toggle('on', Boolean(s[k]));
    });
    renderSeg($('#seg-tier'), s.tier);
    $('#tierd').textContent = TIER_DESC[s.tier] || TIER_DESC.balanced;
    renderSeg($('#seg-rtr'), s.roundtableMaxRounds);
    renderSeg($('#seg-queue'), s.messageWhileWorking);
    $('#qd').textContent = s.messageWhileWorking === 'immediate' ? '立即发送，成员优先处理你的新消息' : '当前步骤完成后再处理';
    renderSeg($('#seg-err'), s.consecutiveFailPause);
    renderSeg($('#seg-office-mode'), s.officeSceneMode);
    renderSeg($('#seg-hud-dock'), s.hudDock);
    renderSeg($('#seg-proxy'), s.proxyMode);
    $('#pd').textContent = PROXY_DESC[s.proxyMode] || PROXY_DESC.system;

    const rIn = $('#in-budget-round');
    const mIn = $('#in-budget-month');
    if (rIn && document.activeElement !== rIn) rIn.value = Number(s.budgetPerRoundCny || 3).toFixed(2);
    if (mIn && document.activeElement !== mIn) mIn.value = Number(s.budgetMonthlyCny || 50).toFixed(2);
    renderDefaultLeaderSelect(s.defaultLeader || 'auto');
    if (s.storePath) $('#settings-path').textContent = s.storePath;

    renderMemories(s.memories || []);
    renderExcluded(s.lockedExcludedPatterns || [], s.excludedPatterns || []);
  }

  async function savePatch(patch) {
    if (!api || typeof api.updateSettings !== 'function') return;
    const res = await api.updateSettings(patch);
    if (res && res.ok && res.settings) applySettingsToDom(res.settings);
  }

  const DEFAULT_EXT_CONSENT_MSG =
    '这家官方没说允许别的程序调用，极少数情况可能影响你在这家的账号；确认了解后才开启。';

  function openExternalConsentModal(target) {
    if (!target || !target.id) return;
    pendingExtConfirm = {
      id: target.id,
      label: target.label || target.name || target.id,
      consentMessage: target.consentMessage || target.confirmationNotice || DEFAULT_EXT_CONSENT_MSG,
    };
    const titleEl = $('#ext-modal-title');
    const descEl = $('#ext-modal-desc');
    const modalEl = $('#ext-confirm-modal');
    if (titleEl) titleEl.textContent = `确认开启外部软件：${pendingExtConfirm.label}`;
    if (descEl) descEl.textContent = pendingExtConfirm.consentMessage;
    if (modalEl) modalEl.classList.add('open');
  }

  function closeExternalConsentModal() {
    pendingExtConfirm = null;
    const modalEl = $('#ext-confirm-modal');
    if (modalEl) modalEl.classList.remove('open');
  }

  function bindStaticControls() {
    $all('.tg[data-bool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.bool;
        const nextVal = !(curSettings && curSettings[k]);
        savePatch({ [k]: nextVal });
      });
    });

    $all('.seg[data-k]').forEach((seg) => {
      const key = seg.dataset.k;
      $all('span', seg).forEach((sp) => {
        sp.addEventListener('click', () => {
          const raw = sp.dataset.v;
          const val = key === 'roundtableMaxRounds' || key === 'consecutiveFailPause' ? Number(raw) : raw;
          savePatch({ [key]: val });
        });
      });
    });

    const rIn = $('#in-budget-round');
    const mIn = $('#in-budget-month');
    if (rIn) rIn.addEventListener('change', () => savePatch({ budgetPerRoundCny: Number(rIn.value) }));
    if (mIn) mIn.addEventListener('change', () => savePatch({ budgetMonthlyCny: Number(mIn.value) }));
    const lSel = $('#sel-default-leader');
    if (lSel) lSel.addEventListener('change', () => savePatch({ defaultLeader: lSel.value }));

    const openOff = $('#btn-open-office');
    if (openOff) openOff.addEventListener('click', () => {
      if (api && api.closeModal) api.closeModal();
      if (api && api.office3dOpen) api.office3dOpen();
    });
    const replayIntro = $('#btn-replay-intro');
    if (replayIntro) replayIntro.addEventListener('click', () => {
      if (api && api.closeModal) api.closeModal();
      if (api && api.replayIntro) api.replayIntro();
    });
    const openDir = $('#btn-open-folder');
    if (openDir) openDir.addEventListener('click', () => api && api.openDataFolder && api.openDataFolder());

    const exAdd = $('#excluded-add');
    const exIn = $('#excluded-input');
    const doAddEx = () => {
      const v = exIn.value.trim();
      if (!v || !curSettings) return;
      const next = (curSettings.excludedPatterns || []).concat(v);
      exIn.value = '';
      savePatch({ excludedPatterns: next });
    };
    if (exAdd) exAdd.addEventListener('click', doAddEx);
    if (exIn) exIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') doAddEx(); });

    $('#ext-modal-cancel').addEventListener('click', () => {
      closeExternalConsentModal();
    });
    $('#ext-modal-ok').addEventListener('click', async () => {
      const item = pendingExtConfirm;
      closeExternalConsentModal();
      if (!item || !api) return;
      const okBtn = $('#ext-modal-ok');
      if (okBtn) okBtn.disabled = true;
      try {
        const res = await api.externalToggle({ id: item.id, enabled: true, consentAccepted: true });
        if (res && res.needsConsent) {
          openExternalConsentModal({
            id: res.id || item.id,
            label: res.label || item.label || item.id,
            consentMessage: res.consentMessage || item.consentMessage,
          });
          return;
        }
        await loadExternal();
      } finally {
        if (okBtn) okBtn.disabled = false;
      }
    });
  }

  // ── 1. ChatGPT 登录（D1） + API Keys & 余额（B2） ────────────────
  function renderChatGptSection() {
    const grp = $('#chatgpt-group');
    grp.textContent = '';
    const row = document.createElement('div');
    row.className = 'row';
    const signedIn = Boolean(chatgptInfo && chatgptInfo.signedIn);
    row.appendChild(makeAvatar('openai', !signedIn));
    const tx = document.createElement('div');
    tx.className = 'tx';
    const copy = (chatgptInfo && chatgptInfo.uiCopy && chatgptInfo.uiCopy.notice) ||
      '仅支持 ChatGPT Plus / Pro 订阅账号；使用量计入你的 Codex 额度。';
    const acct = signedIn && chatgptInfo.activeAccount ? (chatgptInfo.activeAccount.email || chatgptInfo.activeAccount.accountId || '已登录') : '未登录';
    tx.innerHTML = `<div class="t">ChatGPT 套餐登录<span class="tag ${signedIn ? 'ok' : ''}">${signedIn ? '已登录' : '订阅账号'}</span></div>` +
      `<div class="d">${signedIn ? `当前账号：${acct}；` : ''}${copy}</div>`;
    const btns = document.createElement('div');
    btns.className = 'btns';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'btn-chatgpt-auth';
    btn.className = 'btn' + (signedIn ? '' : ' w');
    btn.textContent = signedIn ? '退出登录' : '用 ChatGPT 登录';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        if (signedIn) await api.chatgptSignOut();
        else await api.chatgptSignIn();
        await loadChatGpt();
      } finally {
        btn.disabled = false;
      }
    });
    btns.appendChild(btn);
    row.append(tx, btns);
    grp.appendChild(row);
  }

  function formatBalanceDisplay(bal, configured) {
    const isOfficial = Boolean(bal && (bal.source === 'official-api' || bal.source === 'official'));
    if (!bal || typeof bal !== 'object') {
      return {
        num: '—',
        sub: configured ? '本地估算' : '未配置',
        title: '',
        isOfficial: false,
      };
    }

    if (typeof bal.balance === 'number' && Number.isFinite(bal.balance)) {
      const sym = bal.currency === 'USD' ? '$' : '¥';
      return {
        num: sym + bal.balance.toFixed(2),
        sub: '官方余额',
        title: typeof bal.displayText === 'string' ? bal.displayText : '',
        isOfficial: true,
      };
    }

    const calls = typeof bal.calls === 'number' && Number.isFinite(bal.calls)
      ? Math.max(0, Math.floor(bal.calls))
      : null;

    if (typeof bal.estimatedSpendYuan === 'number' && Number.isFinite(bal.estimatedSpendYuan)) {
      const hasUsage = (calls !== null && calls > 0) || bal.estimatedSpendYuan > 0;
      const isConfigured = Boolean(configured || bal.configured || bal.status === 'estimated');
      if (bal.status === 'no_key' && !isConfigured && !hasUsage) {
        return {
          num: '—',
          sub: '未配置',
          title: typeof bal.displayText === 'string' ? bal.displayText : '未配置 key（本地估算）',
          isOfficial,
        };
      }
      const num = '本月约 ¥' + bal.estimatedSpendYuan.toFixed(2);
      const sub = calls !== null ? `（${calls} 次调用 · 本地估算）` : '（本地估算）';
      return {
        num,
        sub,
        title: typeof bal.displayText === 'string' && bal.displayText.trim()
          ? bal.displayText.trim()
          : (num + sub),
        isOfficial,
      };
    }

    if (bal.status === 'no_key' && !configured && !bal.configured) {
      return {
        num: '—',
        sub: '未配置',
        title: typeof bal.displayText === 'string' ? bal.displayText : '',
        isOfficial,
      };
    }

    if (typeof bal.displayText === 'string' && bal.displayText.trim()) {
      const text = bal.displayText.trim();
      if (bal.status === 'error') {
        return {
          num: '查询失败',
          sub: text,
          title: text,
          isOfficial,
        };
      }
      return {
        num: text,
        sub: isOfficial ? '官方余额' : '本地估算',
        title: text,
        isOfficial,
      };
    }

    if (typeof bal.estimatedCostCny === 'number' && Number.isFinite(bal.estimatedCostCny)) {
      const num = '本月约 ¥' + bal.estimatedCostCny.toFixed(2);
      const sub = calls !== null ? `（${calls} 次调用 · 本地估算）` : '（本地估算）';
      return { num, sub, title: num + sub, isOfficial };
    }

    if (typeof bal.display === 'string' && bal.display.trim()) {
      const text = bal.display.trim();
      return {
        num: text,
        sub: isOfficial ? '余额' : '本地估算',
        title: text,
        isOfficial,
      };
    }

    return {
      num: '—',
      sub: configured ? (isOfficial ? '官方余额' : '本地估算') : '未配置',
      title: '',
      isOfficial,
    };
  }

  function buildBalanceEl(bal, configured) {
    const info = formatBalanceDisplay(bal, configured);
    const q = document.createElement('div');
    q.className = 'q';
    if (info.title) q.title = info.title;
    const nEl = document.createElement('div');
    nEl.className = 'n';
    nEl.textContent = info.num;
    const sEl = document.createElement('div');
    sEl.className = 's';
    sEl.textContent = info.sub;
    q.append(nEl, sEl);
    return q;
  }

  function renderProviders() {
    const grp = $('#providers-group');
    grp.textContent = '';
    const list = keysData.providers || [];
    if (!list.length) {
      const r = document.createElement('div');
      r.className = 'row';
      r.innerHTML = '<div class="tx"><div class="t">加载模型列表失败或暂无接口</div></div>';
      grp.appendChild(r);
      return;
    }

    list.forEach((p) => {
      const bal = balanceMap[p.id] || null;
      const guide = guidesMap[p.id] || null;
      const row = document.createElement('div');
      row.className = 'row';
      row.dataset.providerRow = p.id;
      row.appendChild(makeAvatar(p.id, !p.configured));

      const tx = document.createElement('div');
      tx.className = 'tx';
      const title = document.createElement('div');
      title.className = 't';
      title.textContent = PROVIDER_LABELS[p.id] || p.label || p.id;
      const tag = document.createElement('span');
      tag.className = 'tag' + (p.configured ? ' ok' : '');
      tag.textContent = p.configured
        ? (p.source === 'env' ? `已配置（.env ${p.masked || '****'}）` : `已保存（${p.masked || '****'}）`)
        : '未接入';
      title.appendChild(tag);

      const balInfo = formatBalanceDisplay(bal, p.configured);
      const desc = document.createElement('div');
      desc.className = 'd';
      const priceNote = guide && guide.pricingTier ? `${guide.pricingTier}` : 'API Key 存系统钥匙串';
      const balSrc = bal ? (balInfo.isOfficial ? '官方余额接口' : '本机用量估算') : priceNote;
      desc.textContent = balSrc + (guide && guide.url ? `，官网：${guide.url}` : '');
      tx.append(title, desc);

      const q = buildBalanceEl(bal, p.configured);

      const btns = document.createElement('div');
      btns.className = 'btns';
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn' + (p.configured ? '' : ' w');
      editBtn.textContent = p.configured ? '更换 Key' : '添加 Key';

      const drawer = document.createElement('div');
      drawer.className = 'drawer';
      const form = document.createElement('div');
      form.className = 'form-row';
      const input = document.createElement('input');
      input.type = 'password';
      input.className = 'in mono';
      input.placeholder = `粘贴 ${PROVIDER_LABELS[p.id] || p.id} API Key（保存后只显末 4 位）`;
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn w';
      saveBtn.textContent = '保存';
      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'btn';
      testBtn.textContent = '测连通';
      const kd = document.createElement('div');
      kd.className = 'kd';
      kd.textContent = '';

      saveBtn.addEventListener('click', async () => {
        const val = input.value.trim();
        if (!val) { kd.textContent = '先贴上 API Key'; kd.className = 'kd bad'; return; }
        saveBtn.disabled = true;
        try {
          const res = await api.keysSet({ providerId: p.id, apiKey: val });
          if (res && res.ok) {
            input.value = '';
            kd.textContent = `已保存（${res.provider && res.provider.masked ? res.provider.masked : '****'}）`;
            kd.className = 'kd ok';
            await loadKeysAndBalance();
          } else {
            kd.textContent = (res && (res.detail || res.error)) || '保存失败';
            kd.className = 'kd bad';
          }
        } finally {
          saveBtn.disabled = false;
        }
      });

      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        kd.textContent = '正在测试连接…';
        kd.className = 'kd';
        try {
          const res = await api.keysTest({ providerId: p.id });
          if (res && res.ok) {
            kd.textContent = `连通正常（${res.latencyMs || 0} ms）`;
            kd.className = 'kd ok';
          } else {
            kd.textContent = (res && (res.detail || res.error)) || '连接测试失败';
            kd.className = 'kd bad';
          }
        } finally {
          testBtn.disabled = false;
        }
      });

      form.append(input, saveBtn, testBtn);
      if (p.configured && p.source !== 'env') {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn danger';
        delBtn.textContent = '移除';
        delBtn.addEventListener('click', async () => {
          await api.keysDelete(p.id);
          await loadKeysAndBalance();
        });
        form.appendChild(delBtn);
      }
      drawer.append(form, kd);

      editBtn.addEventListener('click', () => {
        drawer.classList.toggle('show');
        if (drawer.classList.contains('show')) input.focus();
      });
      btns.appendChild(editBtn);

      row.append(tx, q, btns);
      grp.append(row, drawer);
    });

    // 自定义 OpenAI 兼容接入（C10：接 D4 keys:presets 厂商预设，已保存项原样保留不改动）
    const cGrp = $('#custom-providers-group');
    cGrp.textContent = '';
    (keysData.customProviders || []).forEach((cp) => {
      const bal = balanceMap[cp.id] || null;
      const r = document.createElement('div');
      r.className = 'row';
      r.dataset.providerRow = cp.id;
      r.appendChild(makeAvatar(cp.declaredVendor || 'custom', false));
      const tx = document.createElement('div');
      tx.className = 'tx';
      const unverified = cp.vendorVerified === false || cp.verifiedVendor === false;
      const tEl = document.createElement('div');
      tEl.className = 't';
      tEl.append(cp.name || cp.id);
      const tag = document.createElement('span');
      tag.className = 'tag' + (unverified ? ' warn' : ' ok');
      tag.textContent = unverified
        ? '自定义（厂商未核实）'
        : (cp.badgeLabel || cp.declaredVendor || '自定义');
      tEl.appendChild(tag);
      const dEl = document.createElement('div');
      dEl.className = 'd';
      dEl.textContent = `${cp.baseUrl}，模型 ${cp.model}，Key ${cp.masked || '****'}`;
      tx.append(tEl, dEl);
      const q = buildBalanceEl(bal, true);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn danger';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        await api.keysRemoveCustom(cp.id);
        await loadKeysAndBalance();
      });
      r.append(tx, q, del);
      cGrp.appendChild(r);
    });

    const addRow = document.createElement('div');
    addRow.className = 'row add';
    addRow.id = 'cp-add-toggle';
    const addTx = document.createElement('div');
    addTx.className = 'tx';
    const addT = document.createElement('div');
    addT.className = 't';
    addT.textContent = '＋ 添加自定义服务';
    addTx.appendChild(addT);
    addRow.appendChild(addTx);

    const addDrawer = document.createElement('div');
    addDrawer.className = 'drawer';
    addDrawer.id = 'cp-add-drawer';

    // 1) 厂商选择 + 多端点切换（国内/海外）
    const vendorRow = document.createElement('div');
    vendorRow.className = 'form-row';

    const vendorWrap = document.createElement('div');
    vendorWrap.className = 'cp-field';
    const vendorLbl = document.createElement('span');
    vendorLbl.className = 'cp-field-lbl';
    vendorLbl.textContent = '厂商';
    const presetSel = document.createElement('select');
    presetSel.className = 'sel cp-select';
    presetSel.id = 'cp-preset';
    if (typeof presetSel.setAttribute === 'function') presetSel.setAttribute('aria-label', '选择厂商');

    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = '选择厂商…';
    presetSel.appendChild(emptyOpt);

    (customPresets || []).forEach((preset) => {
      const opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.name || preset.id;
      presetSel.appendChild(opt);
    });

    const otherOpt = document.createElement('option');
    otherOpt.value = 'other';
    otherOpt.textContent = '其他（手动填写）';
    presetSel.appendChild(otherOpt);

    vendorWrap.append(vendorLbl, presetSel);

    const epSwitch = document.createElement('div');
    epSwitch.className = 'cp-ep-switch';
    epSwitch.id = 'cp-endpoint-switch';
    epSwitch.style.display = 'none';

    vendorRow.append(vendorWrap, epSwitch);

    // 2) 预设模式区：自动填好的只读地址 + 模型下拉选择
    const presetFields = document.createElement('div');
    presetFields.className = 'cp-group-fields';
    presetFields.id = 'cp-preset-fields';
    presetFields.style.display = 'none';

    const urlAutoRow = document.createElement('div');
    urlAutoRow.className = 'form-row';
    const urlAutoLbl = document.createElement('span');
    urlAutoLbl.className = 'cp-field-lbl';
    urlAutoLbl.textContent = '接口地址';
    const urlAutoInput = document.createElement('input');
    urlAutoInput.className = 'in mono cp-readonly';
    urlAutoInput.id = 'cp-url-auto';
    urlAutoInput.readOnly = true;
    if (typeof urlAutoInput.setAttribute === 'function') {
      urlAutoInput.setAttribute('readonly', 'readonly');
      urlAutoInput.setAttribute('aria-label', '自动填入的接口地址');
    }
    urlAutoRow.append(urlAutoLbl, urlAutoInput);

    const modelSelRow = document.createElement('div');
    modelSelRow.className = 'form-row';
    const modelSelLbl = document.createElement('span');
    modelSelLbl.className = 'cp-field-lbl';
    modelSelLbl.textContent = '模型';
    const modelSel = document.createElement('select');
    modelSel.className = 'sel cp-select';
    modelSel.id = 'cp-model-select';
    if (typeof modelSel.setAttribute === 'function') modelSel.setAttribute('aria-label', '选择模型');
    modelSelRow.append(modelSelLbl, modelSel);

    presetFields.append(urlAutoRow, modelSelRow);

    // 3) 「其他」模式区：手填名称、接口地址、模型（不再让用户填声明厂商）
    const manualFields = document.createElement('div');
    manualFields.className = 'cp-group-fields';
    manualFields.id = 'cp-manual-fields';
    manualFields.style.display = 'none';

    const manualRow1 = document.createElement('div');
    manualRow1.className = 'form-row';
    const nameInput = document.createElement('input');
    nameInput.className = 'in';
    nameInput.id = 'cp-name';
    nameInput.placeholder = '名称（如 校内代理）';
    const urlInput = document.createElement('input');
    urlInput.className = 'in mono';
    urlInput.id = 'cp-url';
    urlInput.placeholder = '接口地址（https://api.example.com/v1）';
    manualRow1.append(nameInput, urlInput);

    const manualRow2 = document.createElement('div');
    manualRow2.className = 'form-row';
    const modelInput = document.createElement('input');
    modelInput.className = 'in mono';
    modelInput.id = 'cp-model';
    modelInput.placeholder = '模型名（如 gpt-4o-mini）';
    manualRow2.appendChild(modelInput);

    manualFields.append(manualRow1, manualRow2);

    // 4) API Key + 添加按钮
    const keyRow = document.createElement('div');
    keyRow.className = 'form-row';
    const keyInput = document.createElement('input');
    keyInput.className = 'in mono';
    keyInput.type = 'password';
    keyInput.id = 'cp-key';
    keyInput.placeholder = '粘贴 API Key';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn w';
    saveBtn.id = 'cp-save';
    saveBtn.textContent = '添加';
    keyRow.append(keyInput, saveBtn);

    // 5) 说明 / 报错区（直接展示 D4 人话文案）
    const msgEl = document.createElement('div');
    msgEl.className = 'kd';
    msgEl.id = 'cp-msg';
    msgEl.textContent = '选择常见厂商自动填接口地址和推荐模型；选「其他」可手填地址，仅支持 https。';

    addDrawer.append(vendorRow, presetFields, manualFields, keyRow, msgEl);
    addRow.addEventListener('click', () => addDrawer.classList.toggle('show'));
    cGrp.append(addRow, addDrawer);

    let selectedEndpointId = '';

    function findPresetById(id) {
      return (customPresets || []).find((p) => p && p.id === id) || null;
    }

    function applySelectedEndpoint(preset, epId) {
      if (!preset) return;
      const eps = Array.isArray(preset.endpoints) ? preset.endpoints : [];
      const ep = eps.find((e) => e.id === epId)
        || eps.find((e) => e.id === preset.defaultEndpointId)
        || eps.find((e) => e.default)
        || eps[0]
        || null;
      selectedEndpointId = ep ? ep.id : '';
      urlAutoInput.value = ep ? ep.baseUrl : (preset.defaultBaseUrl || '');
      $all('.cp-ep-btn', epSwitch).forEach((btn) => {
        btn.classList.toggle('on', btn.dataset.endpointId === selectedEndpointId);
      });
    }

    function syncCustomForm() {
      const val = presetSel.value;
      const preset = findPresetById(val);
      if (preset) {
        presetFields.style.display = 'flex';
        manualFields.style.display = 'none';

        const eps = Array.isArray(preset.endpoints) ? preset.endpoints : [];
        epSwitch.textContent = '';
        if (eps.length > 1) {
          epSwitch.style.display = 'inline-flex';
          eps.forEach((ep) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'cp-ep-btn';
            btn.dataset.endpointId = ep.id;
            btn.textContent = ep.label || ep.id;
            btn.addEventListener('click', () => {
              applySelectedEndpoint(preset, ep.id);
            });
            epSwitch.appendChild(btn);
          });
        } else {
          epSwitch.style.display = 'none';
        }
        applySelectedEndpoint(preset, preset.defaultEndpointId);

        modelSel.textContent = '';
        const models = Array.isArray(preset.models) ? preset.models : [];
        models.forEach((m) => {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.label || m.id;
          modelSel.appendChild(opt);
        });
        modelSel.value = preset.defaultModel || (models[0] ? models[0].id : '');
        keyInput.placeholder = preset.keyPlaceholder || `粘贴 ${preset.name || preset.id} API Key`;
        msgEl.className = 'kd';
        msgEl.textContent = preset.note || '已自动填入官方接口地址与推荐模型，只需粘贴 API Key。';
      } else if (val === 'other') {
        selectedEndpointId = '';
        presetFields.style.display = 'none';
        epSwitch.style.display = 'none';
        epSwitch.textContent = '';
        manualFields.style.display = 'flex';
        keyInput.placeholder = '粘贴 API Key';
        msgEl.className = 'kd';
        msgEl.textContent = '仅支持 https 接口地址；系统会自动识别常见厂商域名，非官方域名不计入异厂评审。';
      } else {
        selectedEndpointId = '';
        presetFields.style.display = 'none';
        epSwitch.style.display = 'none';
        epSwitch.textContent = '';
        manualFields.style.display = 'none';
        keyInput.placeholder = '粘贴 API Key';
        msgEl.className = 'kd';
        msgEl.textContent = '选择常见厂商自动填接口地址和推荐模型；选「其他」可手填地址，仅支持 https。';
      }
    }

    presetSel.addEventListener('change', syncCustomForm);
    syncCustomForm();

    saveBtn.addEventListener('click', async () => {
      const val = presetSel.value;
      const preset = findPresetById(val);
      const apiKey = keyInput.value.trim();
      let payload;
      if (preset) {
        payload = {
          presetId: preset.id,
          endpointId: selectedEndpointId || preset.defaultEndpointId,
          name: preset.name,
          baseUrl: urlAutoInput.value.trim(),
          model: modelSel.value || preset.defaultModel,
          declaredVendor: preset.declaredVendor,
          apiKey,
        };
      } else if (val === 'other') {
        const baseUrl = urlInput.value.trim();
        const inferred = inferVendorFromUrl(baseUrl, customPresets);
        payload = {
          name: nameInput.value.trim(),
          baseUrl,
          model: modelInput.value.trim(),
          declaredVendor: inferred || 'other',
          apiKey,
        };
      } else {
        payload = {
          name: '',
          baseUrl: '',
          model: '',
          apiKey,
        };
      }

      saveBtn.disabled = true;
      try {
        const res = await api.keysAddCustom(payload);
        if (res && res.ok) {
          keyInput.value = '';
          msgEl.textContent = '已添加自定义服务。';
          msgEl.className = 'kd ok';
          await loadKeysAndBalance();
        } else {
          msgEl.textContent = (res && (res.detail || res.error)) || '添加失败';
          msgEl.className = 'kd bad';
        }
      } finally {
        saveBtn.disabled = false;
      }
    });
  }

  // ── 2. MCP 服务器（B1） ──────────────────────────────────────────
  function renderMcp() {
    const grp = $('#mcp-group');
    grp.textContent = '';
    mcpServers.forEach((srv) => {
      const row = document.createElement('div');
      row.className = 'row';
      const tx = document.createElement('div');
      tx.className = 'tx';
      const endpoint = srv.transport === 'http'
        ? (srv.url || '')
        : ([srv.command].concat(srv.args || []).join(' '));
      tx.innerHTML = `<div class="t">${srv.name || srv.id}<span class="tag">${srv.transport || 'stdio'}</span></div>` +
        `<div class="d path">${endpoint}</div>`;
      const msg = document.createElement('span');
      msg.className = 'kd';
      msg.style.minWidth = '72px';
      msg.style.textAlign = 'right';

      const btns = document.createElement('div');
      btns.className = 'btns';
      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'btn';
      testBtn.textContent = '测试';
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        msg.textContent = '测试中…';
        try {
          const res = await api.mcpTest(srv.id);
          if (res && res.ok) {
            msg.textContent = `${res.toolCount || 0} 工具`;
            msg.className = 'kd ok';
          } else {
            msg.textContent = (res && (res.error || '失败')) || '失败';
            msg.className = 'kd bad';
          }
        } finally {
          testBtn.disabled = false;
        }
      });

      const tg = document.createElement('button');
      tg.type = 'button';
      tg.className = 'tg' + (srv.enabled !== false ? ' on' : '');
      tg.addEventListener('click', async () => {
        await api.mcpToggle(srv.id, srv.enabled === false);
        await loadMcp();
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn danger icon-btn';
      del.title = '删除服务器';
      del.setAttribute('aria-label', '删除服务器');
      del.innerHTML = TRASH_SVG;
      del.addEventListener('click', async () => {
        await api.mcpRemove(srv.id);
        await loadMcp();
      });
      btns.append(msg, testBtn, tg, del);
      row.append(tx, btns);
      grp.appendChild(row);
    });

    const addRow = document.createElement('div');
    addRow.className = 'row add';
    addRow.innerHTML = '<div class="tx"><div class="t">＋ 添加 MCP 服务器</div></div>';
    const drawer = document.createElement('div');
    drawer.className = 'drawer';
    drawer.innerHTML =
      '<div class="form-row">' +
      '<input class="in" id="mcp-name" placeholder="名称（如 filesystem）">' +
      '<select class="sel" id="mcp-transport"><option value="stdio">stdio（本地命令）</option><option value="http">http（远端地址）</option></select>' +
      '</div>' +
      '<div class="form-row">' +
      '<input class="in mono" id="mcp-target" placeholder="命令（如 npx -y @modelcontextprotocol/server-filesystem /tmp）或 https://...">' +
      '<button type="button" class="btn w" id="mcp-save">添加</button>' +
      '</div>' +
      '<div class="kd" id="mcp-msg">配置保存在用户主目录，不会写入项目文件夹。</div>';
    addRow.addEventListener('click', () => drawer.classList.toggle('show'));
    grp.append(addRow, drawer);

    $('#mcp-save', drawer).addEventListener('click', async () => {
      const name = $('#mcp-name', drawer).value.trim();
      const transport = $('#mcp-transport', drawer).value;
      const raw = $('#mcp-target', drawer).value.trim();
      const spec = transport === 'http'
        ? { name, transport: 'http', url: raw, enabled: true }
        : (() => {
            const parts = raw.split(/\s+/).filter(Boolean);
            return { name, transport: 'stdio', command: parts[0] || '', args: parts.slice(1), enabled: true };
          })();
      const res = await api.mcpAdd(spec);
      const msg = $('#mcp-msg', drawer);
      if (res && res.ok) {
        msg.textContent = '已添加 MCP 服务器。';
        msg.className = 'kd ok';
        await loadMcp();
      } else {
        msg.textContent = (res && (res.detail || res.error)) || '添加失败';
        msg.className = 'kd bad';
      }
    });
  }

  // ── 3. 外部软件（B6） ────────────────────────────────────────────
  function renderExternal() {
    const grp = $('#external-group');
    grp.textContent = '';
    const head = document.createElement('div');
    head.className = 'row';
    head.innerHTML = '<div class="tx"><div class="t">本机外部软件检测</div><div class="d">仅只读检测安装与登录态，不启动外部会话、不读对方凭据</div></div>';
    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'btn';
    scanBtn.textContent = '重新检测';
    scanBtn.addEventListener('click', async () => {
      scanBtn.disabled = true;
      scanBtn.textContent = '检测中…';
      try {
        await api.externalDetect({ force: true });
        await loadExternal();
      } finally {
        scanBtn.disabled = false;
        scanBtn.textContent = '重新检测';
      }
    });
    head.appendChild(scanBtn);
    grp.appendChild(head);

    extItems.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'row';
      row.dataset.externalId = item.id;
      const tx = document.createElement('div');
      tx.className = 'tx';
      const displayName = item.label || item.name || item.id;
      const stCls = item.status === 'supported' ? 'ok'
        : (item.status === 'caution' || item.status === 'optional_key' || item.status === 'unintegrated' || item.status === 'unconfirmed' || item.status === 'optional') ? 'warn'
        : 'bad';
      const installedTxt = !item.detected
        ? '未检测'
        : (item.detected.installed ? '已安装' : '未检测到');

      const titleEl = document.createElement('div');
      titleEl.className = 't';
      titleEl.append(displayName);
      const statusTag = document.createElement('span');
      statusTag.className = `tag ${stCls}`;
      statusTag.textContent = item.statusLabel || item.status || '';
      const installedTag = document.createElement('span');
      installedTag.className = 'tag';
      installedTag.textContent = installedTxt;
      titleEl.append(statusTag, installedTag);
      if (item.temporarilyUnavailable) {
        const unavailTag = document.createElement('span');
        unavailTag.className = 'tag bad';
        unavailTag.textContent = '暂不可用';
        titleEl.append(unavailTag);
      }

      const descEl = document.createElement('div');
      descEl.className = 'd';
      const descParts = [];
      if (item.reason) descParts.push(item.reason);
      if (item.hint) descParts.push(item.hint);
      if (item.temporarilyUnavailable && item.unavailableReason) descParts.push(item.unavailableReason);
      descEl.textContent = descParts.join('；');
      tx.append(titleEl, descEl);

      const tg = document.createElement('button');
      tg.type = 'button';
      tg.className = 'tg' + (item.enabled ? ' on' : '');
      const toggleable = typeof item.toggleable === 'boolean'
        ? item.toggleable
        : Boolean(item.canToggle);
      tg.disabled = !toggleable;
      if (typeof tg.setAttribute === 'function') {
        tg.setAttribute('aria-label', `${displayName} 开关`);
        tg.setAttribute('aria-pressed', String(Boolean(item.enabled)));
      }
      tg.addEventListener('click', async () => {
        if (!toggleable || tg.disabled) return;
        const next = !item.enabled;
        const needsLocalConsent = Boolean(item.requiresConsent) && !item.consented;
        if (next && needsLocalConsent) {
          openExternalConsentModal({
            id: item.id,
            label: displayName,
            consentMessage: item.consentMessage,
          });
          return;
        }
        tg.disabled = true;
        try {
          const res = await api.externalToggle({ id: item.id, enabled: next });
          if (res && res.needsConsent) {
            openExternalConsentModal({
              id: res.id || item.id,
              label: res.label || displayName,
              consentMessage: res.consentMessage || item.consentMessage,
            });
            return;
          }
          await loadExternal();
        } finally {
          tg.disabled = !toggleable;
        }
      });
      row.append(tx, tg);
      grp.appendChild(row);
    });
  }

  // ── 4. 记忆 & 排除文件 ───────────────────────────────────────────
  function renderMemories(list) {
    const grp = $('#mem-group');
    grp.textContent = '';
    list.forEach((m) => {
      const d = document.createElement('div');
      d.className = 'mem';
      const t = document.createElement('div');
      t.className = 't';
      t.textContent = m.text;
      const w = document.createElement('div');
      w.className = 'w';
      w.textContent = '手动添加 ' + new Date(m.createdAt || Date.now()).toLocaleDateString('zh-CN');
      t.appendChild(w);
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'x';
      x.title = '删除记忆';
      x.setAttribute('aria-label', '删除记忆');
      x.innerHTML = TRASH_SVG;
      x.addEventListener('click', async () => {
        const res = await api.removeMemory(m.id);
        if (res && res.settings) applySettingsToDom(res.settings);
      });
      d.append(t, x);
      grp.appendChild(d);
    });
    const memin = document.createElement('div');
    memin.className = 'memin';
    const inp = document.createElement('input');
    inp.className = 'in';
    inp.id = 'mem-input';
    inp.placeholder = '添加一条记忆（例如：先说结论，别客套）';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn w';
    addBtn.textContent = '添加';
    const submitMem = async () => {
      const v = inp.value.trim();
      if (!v) return;
      const res = await api.addMemory(v);
      if (res && res.ok && res.settings) {
        inp.value = '';
        applySettingsToDom(res.settings);
      }
    };
    addBtn.addEventListener('click', submitMem);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitMem(); });
    memin.append(inp, addBtn);
    grp.appendChild(memin);
  }

  function renderExcluded(locked, custom) {
    const box = $('#excluded-chips');
    box.textContent = '';
    const lockSvg = '<svg viewBox="0 0 24 24" style="width:11px;height:11px;stroke:currentColor;fill:none;stroke-width:2"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
    locked.forEach((p) => {
      const sp = document.createElement('span');
      sp.className = 'chip';
      sp.innerHTML = lockSvg + ' ' + p;
      box.appendChild(sp);
    });
    custom.forEach((p) => {
      const sp = document.createElement('span');
      sp.className = 'chip';
      sp.textContent = p;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'cx';
      x.textContent = '×';
      x.addEventListener('click', () => {
        savePatch({ excludedPatterns: (curSettings.excludedPatterns || []).filter((item) => item !== p) });
      });
      sp.appendChild(x);
      box.appendChild(sp);
    });
  }

  // ── 数据加载 ─────────────────────────────────────────────────────
  async function loadKeysAndBalance() {
    try {
      const [kRes, gRes, bRes, pRes] = await Promise.all([
        api.keysList(),
        api.keysGuide(),
        api.balanceGet(),
        typeof api.keysPresets === 'function' ? api.keysPresets() : Promise.resolve(null),
      ]);
      if (kRes && kRes.ok) keysData = kRes;
      if (gRes && gRes.ok && gRes.guides) {
        guidesMap = Array.isArray(gRes.guides)
          ? Object.fromEntries(gRes.guides.map((g) => [g.id || g.providerId, g]))
          : gRes.guides;
      }
      if (bRes && bRes.ok && Array.isArray(bRes.items)) {
        balanceMap = Object.fromEntries(bRes.items.map((it) => [it.providerId || it.id, it]));
      }
      if (pRes && pRes.ok && Array.isArray(pRes.presets)) {
        customPresets = pRes.presets;
      }
    } catch (_) {}
    renderProviders();
    renderDefaultLeaderSelect();
  }

  function renderDefaultLeaderSelect(explicitVal) {
    const lSel = $('#sel-default-leader');
    if (!lSel) return;
    const curVal = explicitVal !== undefined ? explicitVal : ((settings && settings.defaultLeader) || lSel.value || 'auto');
    const API_ORDER = ['deepseek', 'kimi', 'doubao', 'zhipu', 'qwen', 'gemini'];
    const LABELS = { deepseek: 'DeepSeek', kimi: 'Kimi', doubao: '豆包', zhipu: '智谱 GLM', qwen: '千问', gemini: 'Gemini' };
    const provList = (keysData && Array.isArray(keysData.providers)) ? keysData.providers : [];
    const customList = (keysData && Array.isArray(keysData.customProviders)) ? keysData.customProviders : [];
    const provMap = new Map(provList.map((p) => [p.id || p.providerId, p]));

    lSel.textContent = '';
    const addOpt = (val, text, disabled) => {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      opt.disabled = Boolean(disabled) && val !== curVal;
      lSel.appendChild(opt);
    };
    addOpt('auto', '默认（自动：DeepSeek → Kimi → …）', false);
    const seen = new Set(['auto', 'openai']);
    for (const id of API_ORDER) {
      seen.add(id);
      const info = provMap.get(id);
      const configured = Boolean(info && (info.configured || info.hasKey));
      const name = (info && (info.label || info.name)) || LABELS[id] || id;
      addOpt(id, configured ? name : `${name}（未配 key）`, !configured);
    }
    for (const cp of customList) {
      if (!cp || !cp.id || seen.has(cp.id)) continue;
      seen.add(cp.id);
      const configured = Boolean(cp.configured !== false && (cp.hasKey !== false));
      const name = cp.name || cp.label || cp.id;
      addOpt(cp.id, configured ? name : `${name}（未配 key）`, !configured);
    }
    const oaInfo = provMap.get('openai');
    const oaConfigured = Boolean(oaInfo && (oaInfo.configured || oaInfo.hasKey));
    addOpt('openai', oaConfigured ? 'GPT Codex CLI（外部软件）' : 'GPT Codex CLI（外部软件 · 未配置）', false);
    if (![...lSel.options].some((o) => o.value === curVal)) {
      addOpt(curVal, curVal, false);
    }
    lSel.value = curVal;
  }

  async function loadChatGpt() {
    try {
      if (api && typeof api.chatgptStatus === 'function') {
        chatgptInfo = await api.chatgptStatus();
      }
    } catch (_) {}
    renderChatGptSection();
  }

  async function loadMcp() {
    try {
      const res = await api.mcpList();
      if (res && res.ok && Array.isArray(res.servers)) mcpServers = res.servers;
    } catch (_) {}
    renderMcp();
  }

  async function loadExternal() {
    try {
      const res = await api.externalList();
      if (res && res.ok && Array.isArray(res.items)) extItems = res.items;
    } catch (_) {}
    renderExternal();
  }

  async function init() {
    initNav();
    bindStaticControls();
    if (window.UiRubberScroll) {
      window.UiRubberScroll.attachAll(document, ['#main', '#nav']);
    }
    if (!api) return;
    const sRes = await api.getSettings();
    if (sRes && sRes.ok && sRes.settings) {
      applySettingsToDom(sRes.settings);
    }
    if (typeof api.onSettingsChanged === 'function') {
      api.onSettingsChanged((next) => applySettingsToDom(next));
    }
    await Promise.all([loadChatGpt(), loadKeysAndBalance(), loadMcp(), loadExternal()]);
    window.addEventListener('settings:refresh-all', () => {
      loadChatGpt();
      loadKeysAndBalance();
      loadMcp();
      loadExternal();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
