// 主窗口外壳脚本 v32（C1）：
// 照 docs/ui-mockups/main-v32.html 与 v32-open / v32-folded / v32-peek 三张定稿图，
// 接真实项目/成员/消息/额度/负责人计划卡/合并卡；不碰 index.html 业务核心，旧测试零回归。
(function () {
  'use strict';
  if (typeof document === 'undefined') return;

  const Logos = window.UiLogos || { LOGO_DEFS: '', LOGOS: {} };
  const PIN_KEY = 'ma.globalAi.pins';
  const TIER_KEY = 'ma.ui.tier';
  const WEB_KEY = 'ma.ui.webSearch';
  const GLOBAL_IDS = ['openai', 'gemini', 'deepseek', 'zhipu', 'kimi', 'doubao', 'qwen'];
  const TIER_LABELS = { best: '最好档', balanced: '均衡档', budget: '省钱档' };
  const ROLE_DISPLAY_MAP = {
    leader: '项目经理',
    writer: '工程师',
    tester: '测试工程师',
    reviewer: '评审专家',
    '负责人': '项目经理',
    '写手': '工程师',
    '测试员': '测试工程师',
    '复核员': '评审专家',
    '审查员': '评审专家',
    '复核': '评审专家',
  };
  function displayRoleLabel(raw, fallback = '工程师') {
    const s = String(raw || '').trim();
    if (!s) return fallback;
    return ROLE_DISPLAY_MAP[s] || s;
  }
  function formatYuanAmount(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return '¥0.00';
    if (n < 0.01) return '¥' + n.toFixed(4);
    return '¥' + n.toFixed(2);
  }

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.from((root || document).querySelectorAll(sel)); }
  function safe(fn) { try { return fn(); } catch (_) { return undefined; } }

  // ── SVG 图标（取自 docs/ui-mockups/main-v32.html） ──────────────
  const SVG = {
    fold: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3.5" y="5" width="17" height="14" rx="3"/><path d="M9 5v14"/></svg>',
    folderOpen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M3.5 17V7.5a2 2 0 012-2h4l2 2h6a2 2 0 012 2V10"/><path d="M3.5 17l2.3-6a1.5 1.5 0 011.4-1h13.3l-2.6 7.2a1.5 1.5 0 01-1.4 1H5a1.5 1.5 0 01-1.5-1.2z"/></svg>',
    folderClosed: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M3.5 7.5a2 2 0 012-2h4l2 2h7a2 2 0 012 2v7.5a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/></svg>',
    newChat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
    gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><circle cx="12" cy="12" r="2.8"/><path d="M10.3 3.5h3.4l.5 2.4 1.7 1 2.3-.8 1.7 2.9-1.8 1.6v2l1.8 1.6-1.7 2.9-2.3-.8-1.7 1-.5 2.4h-3.4l-.5-2.4-1.7-1-2.3.8-1.7-2.9 1.8-1.6v-2L3.9 9l1.7-2.9 2.3.8 1.7-1z"/></svg>',
    chevDown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M7 10l5 5 5-5"/></svg>',
    terminal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7l4 5-4 5M12 17h7"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    hash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M9 4L7 20M17 4l-2 16M4.5 9h16M3.5 15h16"/></svg>',
    roundtable: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="4"/><circle cx="12" cy="4" r="1.6"/><circle cx="12" cy="20" r="1.6"/><circle cx="4" cy="12" r="1.6"/><circle cx="20" cy="12" r="1.6"/></svg>',
    office: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M4 10h16M10 10v10"/></svg>',
    dots: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="6" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18" cy="12" r="1.6"/></svg>',
    globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.5 2.6 2.5 13.4 0 16M12 4c-2.5 2.6-2.5 13.4 0 16"/></svg>',
    mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0013 0M12 18v2.5"/></svg>',
    arrowUp: '<svg class="v32-send-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V6M6.5 11.5L12 6l5.5 5.5"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M16.5 3.5l4 4L8 20H4v-4L16.5 3.5z"/></svg>',
    archive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a2 2 0 002 2h10a2 2 0 002-2V8"/><path d="M10 12h4"/></svg>',
    restore: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    idCard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="9" cy="11" r="2"/><path d="M6.5 16c.6-1.4 1.6-2 2.5-2s1.9.6 2.5 2"/><path d="M14 10h4M14 14h3"/></svg>',
    history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.8 1.8"/></svg>',
  };

  function ic(svg) {
    const i = document.createElement('i');
    i.className = 'v32-ic';
    i.innerHTML = svg;
    return i;
  }

  function makeLogoAvatar(id, sizePx, dim) {
    const span = document.createElement('span');
    const logo = Logos.LOGOS[id];
    const dark = id === 'kimi' || id === 'claude';
    span.className = 'v32-av' + (dark ? ' dark-plate' : '') + (logo ? '' : ' text-av av-' + (id || 'default')) + (dim ? ' dim' : '');
    span.style.width = sizePx + 'px';
    span.style.height = sizePx + 'px';
    if (logo) {
      span.innerHTML = logo.svg;
    } else {
      const fallback = safe(() => avatarText(id)) || (id === 'doubao' ? '豆' : id === 'zhipu' ? '智' : 'AI');
      span.textContent = fallback;
    }
    return span;
  }

  // ── 状态 ────────────────────────────────────────────────────────
  let activeView = 'chat'; // 'chat' | 'leader' | 'office'
  let globalDrawerOpen = false;
  let quotaOpen = false;
  let archivedOpen = false;
  let settingsModalOpen = false;
  let onboardingOverlayOpen = false;
  let outroOverlayOpen = false;
  let pendingOutroPayload = null;
  let pendingGlobalDm = null;
  let pendingEnterLeaderDm = false;
  let peekTimer = null;
  let atMentions = []; // [{ id, label }]
  let activePopover = null;
  let currentTier = (function () {
    try { return localStorage.getItem(TIER_KEY) || 'balanced'; } catch (_) { return 'balanced'; }
  })();
  let webSearchOn = (function () {
    try { return localStorage.getItem(WEB_KEY) !== '0'; } catch (_) { return true; }
  })();
  let appSettings = {
    tier: currentTier,
    budgetMonthlyCny: 30,
    roundtableEnabled: true,
    officeEnabled: true,
    hudEnabled: true,
    hudDock: 'right',
  };

  // X5 ②：待发送图片队列（PNG / JPG / WebP，单张 ≤ 5MB，最多 4 张）
  const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  const MAX_IMAGES_PER_MESSAGE = 4;
  const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
  const NON_VISION_PROVIDERS = new Set(['deepseek', 'qwen', 'zhipu', 'minimax']);
  const CASUAL_HISTORY_KEY = 'ma.casual.history.v1';
  let pendingImages = []; // [{ id, name, mimeType, size, dataUrl }]
  let stagedImagesForNextSend = false;
  let activeCasualHistoryId = null;

  // DOM 缓存
  let elTbar, elFoldBtn, elStrip, elFb, elSide, elSideGrow, elAllAiBar, elGlobalDrawer;
  let elQuotaWrap, elQuotaCard, elQuotaHead, elQuotaBody;
  let elHd, elHdTtl, elHdSteps, elHdPill, elHdStop, elHdMore;
  let elCompHint, elImgTray, elImgFileInput, elAtChips, elPlusBtn, elWebBtn, elEscalateBtn, elPlanBtn, elModeBtn, elMicBtn;
  let elPopover;
  let elOfficePane, elOfficeFrame;
  let elRoundtablePane, elRoundtableList, elRoundtableInput, elRoundtableSend;
  const ROUNDTABLE_STORE_KEY = 'ma.roundtable.sessions.v1';
  const roundtablePending = new Set();
  const ROUNDTABLE_PHASE_LABELS = {
    blind_draft: '盲提方案',
    cross_critique: '交叉质疑',
    leader_decide: '项目经理拍板',
    reproduce: '独立验证',
  };
  let roundtableStore = (function () {
    try {
      const raw = JSON.parse(localStorage.getItem(ROUNDTABLE_STORE_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) {
      return {};
    }
  })();
  function saveRoundtableStore() {
    try { localStorage.setItem(ROUNDTABLE_STORE_KEY, JSON.stringify(roundtableStore)); } catch (_) {}
  }
  let elSettingsBackdrop, elSettingsModal, elSettingsFrame, elSettingsClose;
  let elOnboardingOverlay, elOnboardingFrame;
  let elOutroOverlay, elOutroFrame;

  function readCasualHistory() {
    try {
      const raw = JSON.parse(localStorage.getItem(CASUAL_HISTORY_KEY) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (_) {
      return [];
    }
  }
  function writeCasualHistory(list) {
    try {
      localStorage.setItem(CASUAL_HISTORY_KEY, JSON.stringify((list || []).slice(0, 20)));
    } catch (_) {}
  }
  function startNewCasualConversation() {
    const data = safe(() => spacesData) || [];
    const casual = data.find((s) => s.isCasual);
    // 将当前闲聊窗口内已有消息归档到本机历史，避免丢失旧对话
    const activeThread = $('#log .single-thread.active') || $('#log');
    if (activeThread) {
      const msgs = [];
      $all('.msg.me, .single-reply', activeThread).forEach((node) => {
        if (node.classList.contains('me')) {
          const txt = (node.textContent || '').trim();
          if (txt) msgs.push({ role: 'user', text: txt });
        } else {
          const body = node.querySelector('.msg.ai');
          const txt = body ? (body.textContent || '').trim() : '';
          if (txt) msgs.push({ role: 'assistant', provider: node.dataset.provider || 'deepseek', text: txt });
        }
      });
      if (msgs.length > 0 && !activeCasualHistoryId) {
        const firstUser = msgs.find((m) => m.role === 'user');
        const title = (firstUser ? firstUser.text : msgs[0].text).slice(0, 18) || '历史对话';
        const list = readCasualHistory();
        list.unshift({ id: 'ch_' + Date.now().toString(36), title, createdAt: Date.now(), messages: msgs });
        writeCasualHistory(list);
      }
    }
    activeCasualHistoryId = null;
    activeView = 'chat';
    if (casual && casual.spaceId !== safe(() => currentSpaceId)) {
      safe(() => window.api.spaceSelect({ spaceId: casual.spaceId }));
    }
    const host = $('#log .single-thread.active') || $('#log');
    if (host) {
      host.textContent = '';
      const w = document.createElement('div');
      w.className = 'msg ai';
      w.dataset.welcome = 'true';
      w.textContent = '直接说想聊什么。';
      host.appendChild(w);
    }
    const box = $('#box');
    if (box) {
      box.value = '';
      box.focus();
    }
    refreshAll();
  }
  function openCasualHistoryItem(id) {
    const item = readCasualHistory().find((c) => c.id === id);
    if (!item) return;
    activeCasualHistoryId = item.id;
    activeView = 'chat';
    const host = $('#log .single-thread.active') || $('#log');
    if (host) {
      host.textContent = '';
      (item.messages || []).forEach((m) => {
        if (m.role === 'user') {
          host.appendChild(makeOwnerMessage(m.text));
        } else {
          const row = document.createElement('div');
          row.className = 'single-reply';
          row.dataset.provider = m.provider || 'deepseek';
          const av = makeLogoAvatar(m.provider || 'deepseek', 28);
          av.classList.add('avatar-sm');
          const content = document.createElement('div');
          content.className = 'single-reply-content';
          const head = document.createElement('div');
          head.className = 'single-author';
          head.textContent = safe(() => label(m.provider)) || m.provider || 'AI';
          const body = document.createElement('div');
          body.className = 'msg ai';
          content.append(head, body);
          formatMessageBody(body, m.text, { toggleHost: content });
          row.append(av, content);
          host.appendChild(row);
        }
      });
    }
    refreshAll();
  }

  // ── X10 #29：完整 Markdown 渲染（标题、列表、粗体、行内代码、代码块复制、表格、无默认折叠、悬停操作） ──
  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderInlineTokens(rawLine) {
    const line = String(rawLine || '');
    const parts = line.split(/(`[^`\n]+`)/g);
    const pathRe = /\b((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+(?::\d+)?|[A-Za-z0-9._-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|html|css|md|py|sh|yml|yaml|dmg|glb|png|svg|env))\b/g;
    return parts.map((seg) => {
      if (seg.startsWith('`') && seg.endsWith('`') && seg.length >= 2) {
        return '<span class="v32-bt-hide">`</span><code class="v32-code-chip">' + escapeHtml(seg.slice(1, -1)) + '</code><span class="v32-bt-hide">`</span>';
      }
      let esc = escapeHtml(seg);
      esc = esc.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
      return esc.replace(pathRe, '<code class="v32-code-chip">$1</code>');
    }).join('');
  }

  function buildMarkdownBlock(text) {
    const container = document.createElement('div');
    container.className = 'v32-fold-content';
    const src = String(text || '').replace(/\r\n/g, '\n');
    const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    let last = 0;
    let m;
    const segments = [];
    while ((m = fenceRe.exec(src)) !== null) {
      if (m.index > last) segments.push({ type: 'text', value: src.slice(last, m.index) });
      segments.push({ type: 'code', lang: m[1] || 'code', value: m[2] });
      last = fenceRe.lastIndex;
    }
    if (last < src.length) segments.push({ type: 'text', value: src.slice(last) });

    segments.forEach((seg) => {
      if (seg.type === 'code') {
        const pre = document.createElement('pre');
        pre.className = 'v32-md-pre';
        const head = document.createElement('div');
        head.className = 'v32-md-code-head';
        const langSpan = document.createElement('span');
        langSpan.textContent = seg.lang;
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'v32-md-code-copy';
        copyBtn.textContent = '复制';
        copyBtn.addEventListener('click', () => {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(seg.value).catch(() => {});
          }
          copyBtn.textContent = '已复制';
          setTimeout(() => { copyBtn.textContent = '复制'; }, 1200);
        });
        head.append(langSpan, copyBtn);
        const codeEl = document.createElement('code');
        codeEl.textContent = seg.value;
        pre.append(head, codeEl);
        container.appendChild(pre);
        return;
      }
      const lines = seg.value.split('\n');
      let i = 0;
      while (i < lines.length) {
        // Markdown 表格识别
        if (i + 1 < lines.length && /\|/.test(lines[i]) && /^\s*\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1])) {
          const table = document.createElement('table');
          table.className = 'v32-md-table';
          const parseCells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
          const thead = document.createElement('thead');
          const hr = document.createElement('tr');
          parseCells(lines[i]).forEach((cell) => {
            const th = document.createElement('th');
            th.innerHTML = renderInlineTokens(cell);
            hr.appendChild(th);
          });
          thead.appendChild(hr);
          table.appendChild(thead);
          const tbody = document.createElement('tbody');
          i += 2;
          while (i < lines.length && /\|/.test(lines[i]) && lines[i].trim()) {
            const tr = document.createElement('tr');
            parseCells(lines[i]).forEach((cell) => {
              const td = document.createElement('td');
              td.innerHTML = renderInlineTokens(cell);
              tr.appendChild(td);
            });
            tbody.appendChild(tr);
            i += 1;
          }
          table.appendChild(tbody);
          container.appendChild(table);
          continue;
        }
        const line = lines[i];
        const span = document.createElement('span');
        const hMatch = line.match(/^(\s*#{1,4}\s+)(.+)$/);
        const liMatch = !hMatch && line.match(/^(\s*(?:[-*•]|\d+[.)、])\s+)(.+)$/);
        if (hMatch) {
          span.className = 'v32-msg-line v32-msg-h';
          span.innerHTML = '<span class="v32-bt-hide">' + escapeHtml(hMatch[1]) + '</span>' + renderInlineTokens(hMatch[2]);
        } else if (liMatch) {
          span.className = 'v32-msg-line v32-msg-li';
          span.innerHTML = '<span class="v32-li-mark">' + escapeHtml(liMatch[1]) + '</span>' + renderInlineTokens(liMatch[2]);
        } else {
          span.className = 'v32-msg-line';
          span.innerHTML = renderInlineTokens(line);
        }
        container.appendChild(span);
        if (i < lines.length - 1) container.appendChild(document.createTextNode('\n'));
        i += 1;
      }
    });
    return container;
  }

  function formatMessageBody(el, rawText, opts = {}) {
    if (!el) return;
    const text = String(rawText || '');
    if (!text) {
      el.textContent = '';
      return;
    }
    const lines = text.split('\n');
    // X10 #29：正常聊天回复不再折叠，仅圆桌等显式传 forceFold: true 时才折
    const shouldFold = opts.forceFold === true && (lines.length > 6 || text.length > 360);
    const container = buildMarkdownBlock(text);
    if (shouldFold) container.classList.add('collapsed');

    el.textContent = '';
    el.appendChild(container);

    const toggleHost = opts.toggleHost || el.parentNode;
    if (toggleHost) {
      const oldBtn = toggleHost.querySelector(':scope > .v32-fold-toggle');
      if (oldBtn) oldBtn.remove();
      const oldActs = toggleHost.querySelector(':scope > .v32-reply-actions');
      if (oldActs) oldActs.remove();
    }
    if (shouldFold) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'v32-fold-toggle';
      btn.textContent = '展开全部';
      btn.addEventListener('click', () => {
        const collapsed = container.classList.toggle('collapsed');
        btn.textContent = collapsed ? '展开全部' : '收起';
      });
      if (toggleHost && toggleHost !== el) {
        toggleHost.appendChild(btn);
      } else {
        el.appendChild(btn);
      }
    }
    // X10 #29：悬停在回复下方显示操作图标（复制、重新生成）
    if (opts.actions !== false && toggleHost && toggleHost !== el) {
      const acts = document.createElement('div');
      acts.className = 'v32-reply-actions';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'v32-reply-act-btn';
      copyBtn.title = '复制';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', () => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(() => {});
        }
        copyBtn.textContent = '已复制';
        copyBtn.blur();
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1200);
      });
      acts.appendChild(copyBtn);
      if (typeof opts.onRetry === 'function') {
        const regenBtn = document.createElement('button');
        regenBtn.type = 'button';
        regenBtn.className = 'v32-reply-act-btn';
        regenBtn.title = '重试';
        regenBtn.textContent = '重试';
        regenBtn.addEventListener('click', opts.onRetry);
        acts.appendChild(regenBtn);
      }
      toggleHost.appendChild(acts);
    }
  }

  function makeOwnerMessage(text, attachments) {
    const row = document.createElement('div');
    row.className = 'v32-me-row';
    const body = document.createElement('div');
    body.className = 'msg me' + (!String(text || '').trim() ? ' v32-img-only' : '');
    body.textContent = text || '';
    if (attachments?.length) body.appendChild(renderMessageThumbs(attachments));
    const avatar = document.createElement('span');
    avatar.className = 'v32-me-avatar';
    avatar.textContent = 'CH';
    row.append(body, avatar);
    return row;
  }

  function renderChatProgress(body, { text = '', reasoning = '', started = Date.now(), thoughtMs, done = false, planning = false } = {}) {
    const elapsed = Math.floor((thoughtMs ?? (Date.now() - started)) / 1000);
    body.replaceChildren();
    if (planning && !done) {
      const status = document.createElement('span');
      status.className = 'v32-chat-waiting';
      status.textContent = '正在出计划… ' + elapsed + ' 秒';
      const dots = document.createElement('span');
      dots.className = 'v32-typing-dots';
      dots.setAttribute('aria-hidden', 'true');
      dots.append(...Array.from({ length: 3 }, () => document.createElement('i')));
      status.prepend(dots);
      body.appendChild(status);
    }
    if (reasoning) {
      const details = document.createElement('details');
      details.className = 'v32-think-box';
      details.open = !text && !done;
      const summary = document.createElement('summary');
      summary.textContent = text || done ? `已思考 ${elapsed} 秒` : `思考中… ${elapsed} 秒`;
      const thought = document.createElement('div');
      thought.className = 'v32-think-body';
      thought.textContent = reasoning;
      details.append(summary, thought);
      body.appendChild(details);
      if (details.open) thought.scrollTop = thought.scrollHeight;
    }
    if (text) {
      body.appendChild(buildMarkdownBlock(text));
    } else if (!reasoning && !planning && !done) {
      const waiting = document.createElement('span');
      waiting.className = 'v32-chat-waiting';
      waiting.textContent = '思考中…';
      const dots = document.createElement('span');
      dots.className = 'v32-typing-dots';
      dots.setAttribute('aria-hidden', 'true');
      dots.append(...Array.from({ length: 3 }, () => document.createElement('i')));
      waiting.prepend(dots);
      body.appendChild(waiting);
    }
  }

  function openMemberRoleCard(memberId, roleOverride) {
    if (!window.UiC4Cards || typeof window.UiC4Cards.openRoleCardModal !== 'function') return null;
    const leaderSum = window.UiLeaderInline ? window.UiLeaderInline.getSummary() : null;
    const leaderId = (leaderSum && leaderSum.leaderProviderId) || 'openai';
    const assigned = leaderSum?.state?.project?.roleCards?.[memberId] || {};
    const role = (roleOverride && assigned[roleOverride] ? roleOverride : Object.keys(assigned)[0]) || roleOverride || (memberId === leaderId ? 'leader' : (memberId === 'zhipu' ? 'reviewer' : 'writer'));
    const curMeta = safe(() => currentSpaceMeta());
    const spaceName = (curMeta && curMeta.name) || (safe(() => currentSpaceId) === 'casual' ? '闲聊' : '当前项目');
    let currentTask = null;
    const st = leaderSum && leaderSum.state;
    const draftTasks = (st && st.project && st.project.draft && st.project.draft.plan && st.project.draft.plan.tasks)
      || (st && st.draft && st.draft.plan && st.draft.plan.tasks)
      || [];
    const matched = draftTasks.find((t) => t && (t.memberId === memberId || t.providerId === memberId));
    if (matched) {
      currentTask = {
        title: matched.title || matched.goal || matched.prompt || '',
        acceptance: matched.acceptance || matched.doneCriteria || '',
        styleNote: matched.style || '',
      };
    }
    return window.UiC4Cards.openRoleCardModal({
      memberId,
      memberName: safe(() => label(memberId)) || window.UiC4Cards.labelOf(memberId),
      role,
      a1Card: assigned[role],
      spaceName,
      currentTask,
    });
  }

  const dmRequests = new Map();
  const reporting = new Set();
  function dmKey() {
    const id = safe(() => currentSpaceId), member = safe(() => selection);
    return id && id !== 'casual' && activeView === 'chat' && member && !['group','auto'].includes(member)
      ? JSON.stringify([id, member]) : null;
  }

  function collectDmSend() {
    const key = dmKey(), words = $('#box')?.value.trim();
    if (!key || !words) return false;
    if (/^就这样[。！!]?$/u.test(words)) {
      triggerEscalateToLeader();
      return true;
    }
    if (!safe(() => isSending) && safe(() => providerAvailable(selection))) {
      const parts = dmRequests.get(key) || [];
      parts.push(words);
      dmRequests.set(key, parts);
    }
    return false;
  }

  function showEscalationReceipt(res) {
    const log = $('#log');
    if (!log || !window.UiC4Cards || dmKey() !== JSON.stringify([res.spaceId, res.memberId])) return;
    const bubble = window.UiC4Cards.renderEscalationReceiptBubble(res, {
      onResolveConflict: async (decision, receipt) => {
        const resolved = await triggerEscalateToLeader(decision, receipt);
        if (resolved?.ok && resolved.status !== 'conflict') bubble.remove();
      },
    });
    const targetHost = log.querySelector('.single-thread.active') || log;
    targetHost.appendChild(bubble);
    if (typeof window.__scrollChatToBottom === 'function') {
      window.__scrollChatToBottom(log, false);
    } else {
      log.scrollTop = log.scrollHeight;
    }
  }

  async function triggerEscalateToLeader(choice, prior) {
    const key = dmKey();
    if (!key || reporting.has(key)) return null;
    const [curId, sel] = JSON.parse(key);
    const typed = $('#box')?.value.trim() || '';
    const parts = [...(dmRequests.get(key) || [])];
    if (typed && !/^就这样[。！!]?$/u.test(typed)) parts.push(typed);
    const userWords = prior?.userWords || parts.join('\n');
    if (userWords.length > 4000) {
      if (elCompHint) elCompHint.textContent = '这次上报超过 4000 字，请缩短后再提交。';
      return null;
    }
    if (!userWords) {
      if (elCompHint) {
        elCompHint.textContent = '先写下要改什么，再点交给项目经理';
        setTimeout(updateComposerHint, 2800);
      }
      const box = $('#box');
      if (box) box.focus();
      return null;
    }
    const selRev = safe(() => currentSelectionRevision) || 1;
    reporting.add(key);
    try {
      let res;
      if (window.api && typeof window.api.projectMemberEscalateToLeader === 'function') {
        res = await window.api.projectMemberEscalateToLeader({
          scope: { spaceId: curId, selectionRevision: selRev, channel: 'single' },
          memberId: sel,
          userWords,
          summary: userWords, requestId: crypto.randomUUID(),
          ...(choice ? { resolution: choice, receiptId: prior.receiptId } : {}),
        });
      } else {
        res = {
          ok: true,
          reported: false,
          queued: true,
          status: 'queued_for_leader',
          receiptId: 'esc-local-' + Date.now().toString(36),
          spaceId: curId,
          memberId: sel,
          userWords,
          summary: userWords,
          message: '负责人还没接上，这条先记下了',
        };
      }
      if (res?.ok && !choice) dmRequests.delete(key);
      if (key !== dmKey()) return res;
      if (!res?.ok && elCompHint) elCompHint.textContent = res?.detail || res?.error || '上报失败，可重试';
      if (res && res.ok) {
        const box = $('#box');
        if (!choice && box && box.value.trim() === typed) box.value = '';
        showEscalationReceipt(res);
        if (window.UiLeaderInline && typeof window.UiLeaderInline.pushGroupEvent === 'function') {
          const evType = res.status === 'auto_approved'
            ? 'escalation_approved'
            : (res.status === 'conflict'
              ? 'escalation_conflict'
              : (res.reported === false || res.status === 'queued_for_leader'
                ? 'escalation_queued'
                : 'escalation_reported'));
          window.UiLeaderInline.pushGroupEvent({
            spaceId: curId,
            type: evType,
            actorId: sel,
            role: '写手',
            userWords,
            summary: res.summary || userWords,
          });
        }
      }
      return res;
    } catch (error) {
      if (key === dmKey() && elCompHint) elCompHint.textContent = '上报失败，可重试';
      return null;
    } finally { reporting.delete(key); }
  }

  // ── 官方 logo 注入（保留原有文字于 .sr-only，确保旧测试 R4-A 断言不破）──
  function injectDefs() {
    if (!Logos.LOGO_DEFS || $('#ui-logo-defs')) return;
    const holder = document.createElement('div');
    holder.id = 'ui-logo-defs';
    holder.setAttribute('aria-hidden', 'true');
    holder.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    holder.innerHTML = '<svg width="0" height="0">' + Logos.LOGO_DEFS + '</svg>';
    document.body.appendChild(holder);
  }

  function applyLogo(el, id) {
    if (!el) return;
    const logo = Logos.LOGOS[id];
    const fallback = safe(() => avatarText(id)) || el.dataset.origText || el.textContent.trim();
    if (!el.dataset.origText && fallback) el.dataset.origText = fallback;
    if (!logo) {
      el.classList.remove('logo');
      return;
    }
    el.classList.add('logo');
    el.innerHTML = logo.svg + (fallback ? '<span class="sr-only">' + fallback + '</span>' : '');
  }

  function decorateStaticAvatars() {
    $all('[data-avatar-provider]').forEach((el) => applyLogo(el, el.dataset.avatarProvider));
  }

  function wrapSetAvatarProvider() {
    const orig = window.setAvatarProvider;
    if (typeof orig !== 'function' || orig.__shellWrapped) return;
    const wrapped = function (el, id) {
      orig.apply(this, arguments);
      applyLogo(el, id);
    };
    wrapped.__shellWrapped = true;
    window.setAvatarProvider = wrapped;
  }

  // ── 置顶与全部 AI 清单（含智谱 GLM、千问与设置里新增的自定义服务）──────────
  function getAllGlobalAiEntries() {
    const raw = (typeof window.getAllAiEntries === 'function' ? safe(() => window.getAllAiEntries()) : null)
      || safe(() => providerStatus)
      || [];
    const byId = new Map();
    for (const p of raw) {
      if (p && p.id) byId.set(p.id, p);
    }
    const entries = [];
    const seen = new Set();
    for (const id of GLOBAL_IDS) {
      seen.add(id);
      const st = byId.get(id);
      entries.push({
        id,
        label: (st && st.label) || safe(() => label(id)) || id,
        availability: st ? st.availability : 'unavailable',
        isCustom: false,
      });
    }
    for (const p of raw) {
      if (!p || !p.id || seen.has(p.id)) continue;
      seen.add(p.id);
      entries.push({
        id: p.id,
        label: p.label || safe(() => label(p.id)) || p.id,
        availability: p.availability || 'unavailable',
        isCustom: Boolean(p.isCustom),
        badgeLabel: p.badgeLabel || '',
      });
    }
    return entries;
  }

  function readPins() {
    try {
      const v = JSON.parse(localStorage.getItem(PIN_KEY) || '[]');
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : [];
    } catch (_) { return []; }
  }
  function writePins(pins) {
    try { localStorage.setItem(PIN_KEY, JSON.stringify(pins)); } catch (_) {}
  }
  function orderedGlobalEntries() {
    const entries = getAllGlobalAiEntries().filter(entry => ['ready', 'unknown'].includes(entry.availability));
    const pins = readPins();
    const pinned = [];
    for (const pid of pins) {
      const hit = entries.find((e) => e.id === pid);
      if (hit) pinned.push(hit);
    }
    const pinnedSet = new Set(pinned.map((e) => e.id));
    return [...pinned, ...entries.filter(entry => !pinnedSet.has(entry.id))];
  }

  function clickMember(id) {
    if (id !== '__legacy__' && !safe(() => providerAvailable(id))) {
      openSettingsModal('acc');
      return;
    }
    activeView = 'chat';
    if (safe(() => selection) === 'group') {
      const autoBtn = $('.mode-btn[data-provider="auto"]');
      if (autoBtn) autoBtn.click();
    }
    syncViewVisibility();
    if (typeof window.selectSingleMember === 'function') {
      window.selectSingleMember(id);
    } else {
      const btn = $('.member-item[data-member="' + id + '"]');
      if (btn) btn.click();
    }
    refreshAll();
  }

  function openGlobalDm(id) {
    if (id !== '__legacy__' && !safe(() => providerAvailable(id))) {
      openSettingsModal('acc');
      return;
    }
    const data = safe(() => spacesData) || [];
    const casual = data.find((s) => s.isCasual);
    if (!casual) return;
    activeView = 'chat';
    if (casual.spaceId !== safe(() => currentSpaceId)) {
      pendingGlobalDm = id;
      safe(() => window.api.spaceSelect({ spaceId: casual.spaceId }));
      return;
    }
    clickMember(id);
  }

  // ── 折叠 / 悬停揭开 ──────────────────────────────────────────────
  function syncFolderTooltip() {
    if (!elFb) return;
    const showTip = document.body.classList.contains('folded') && !document.body.classList.contains('peek');
    elFb.title = showTip ? '项目' : '';
  }

  function toggleFold(forceVal) {
    const next = typeof forceVal === 'boolean' ? forceVal : !document.body.classList.contains('folded');
    document.body.classList.toggle('folded', next);
    document.body.classList.remove('peek');
    syncFolderTooltip();
    closePopover();
  }

  function setPeek(on, immediate) {
    clearTimeout(peekTimer);
    if (!document.body.classList.contains('folded')) return;
    if (immediate) {
      document.body.classList.toggle('peek', Boolean(on));
      syncFolderTooltip();
      return;
    }
    peekTimer = setTimeout(() => {
      if (!document.body.classList.contains('folded')) return;
      document.body.classList.toggle('peek', Boolean(on));
      syncFolderTooltip();
    }, on ? 60 : 260);
  }

  // ── 浮层菜单 ─────────────────────────────────────────────────────
  function closePopover() {
    if (elPopover) {
      elPopover.classList.remove('open');
      elPopover.textContent = '';
    }
    activePopover = null;
  }

  function openPopover(anchorEl, kind, renderFn) {
    if (activePopover === kind) {
      closePopover();
      return;
    }
    closePopover();
    activePopover = kind;
    renderFn(elPopover);
    elPopover.classList.add('open');
    const r = anchorEl.getBoundingClientRect();
    const pw = elPopover.offsetWidth || 240;
    const ph = elPopover.offsetHeight || 200;
    let left = r.left;
    let top = r.bottom + 6;
    if (left + pw > window.innerWidth - 12) left = Math.max(12, r.right - pw);
    if (top + ph > window.innerHeight - 12) top = Math.max(12, r.top - ph - 6);
    elPopover.style.left = Math.round(left) + 'px';
    elPopover.style.top = Math.round(top) + 'px';
  }

  // ── 搭建 v32 壳层 DOM ────────────────────────────────────────────
  function buildShellChrome() {
    if ($('.v32-tbar')) return;
    if (window.api && window.api.platform && window.api.platform !== 'darwin') {
      document.body.classList.add('v32-no-vibrancy');
    }

    // 1. 顶部红黄绿 + 固定折叠键
    elTbar = document.createElement('div');
    elTbar.className = 'v32-tbar';
    const tlSpacer = document.createElement('div');
    tlSpacer.className = 'v32-tl-spacer';
    if (window.api?.platform === 'darwin') {
      for (const [action, label, icon] of [
        ['close', '关闭窗口', '×'],
        ['minimize', '最小化', '−'],
        ['zoom', '切换全屏', '+'],
      ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `v32-tl-button ${action}`;
        button.setAttribute('aria-label', label);
        button.title = label;
        const glyph = document.createElement('span');
        glyph.setAttribute('aria-hidden', 'true');
        glyph.textContent = icon;
        button.appendChild(glyph);
        button.addEventListener('click', (event) => window.api.controlMainWindow(action, event.altKey));
        tlSpacer.appendChild(button);
      }
    }
    elFoldBtn = document.createElement('button');
    elFoldBtn.type = 'button';
    elFoldBtn.id = 'v32-fold-btn';
    elFoldBtn.className = 'v32-ib v32-tg';
    elFoldBtn.title = '侧栏';
    elFoldBtn.setAttribute('aria-label', '侧栏');
    elFoldBtn.appendChild(ic(SVG.fold));
    elFoldBtn.addEventListener('click', () => toggleFold());
    elTbar.append(tlSpacer, elFoldBtn);
    document.body.appendChild(elTbar);

    // 2. 最左常驻细栏（52px）
    elStrip = document.createElement('nav');
    elStrip.className = 'v32-strip';
    elStrip.setAttribute('aria-label', '快捷导航');

    elFb = document.createElement('button');
    elFb.type = 'button';
    elFb.id = 'v32-fb';
    elFb.className = 'v32-sb';
    elFb.title = '';
    elFb.setAttribute('aria-label', '项目');
    elFb.appendChild(ic(SVG.folderOpen));
    elFb.addEventListener('click', () => {
      if (document.body.classList.contains('folded')) toggleFold(false);
    });

    const newChatBtn = document.createElement('button');
    newChatBtn.type = 'button';
    newChatBtn.id = 'v32-new-chat';
    newChatBtn.className = 'v32-sb';
    newChatBtn.title = '新对话';
    newChatBtn.setAttribute('aria-label', '新对话');
    newChatBtn.appendChild(ic(SVG.newChat));
    newChatBtn.addEventListener('click', () => startNewCasualConversation());
    document.addEventListener('keydown', (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey && String(ev.key || '').toLowerCase() === 'n') {
        ev.preventDefault();
        startNewCasualConversation();
      }
    });

    const sp = document.createElement('span');
    sp.className = 'v32-sp';

    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.id = 'v32-settings-btn';
    settingsBtn.className = 'v32-sb';
    settingsBtn.title = '设置';
    settingsBtn.setAttribute('aria-label', '设置');
    settingsBtn.appendChild(ic(SVG.gear));
    settingsBtn.addEventListener('click', () => {
      openSettingsModal('acc');
    });

    const userPic = document.createElement('div');
    userPic.id = 'v32-user-pic';
    userPic.className = 'v32-pic';
    userPic.title = '当前账号';
    userPic.textContent = 'CH';

    elStrip.append(elFb, newChatBtn, sp, settingsBtn, userPic);
    document.body.appendChild(elStrip);

    // 3. 项目面板（.v32-side）
    elSide = document.createElement('aside');
    elSide.className = 'v32-side';
    elSide.setAttribute('aria-label', '项目与成员面板');

    const brandBtn = document.createElement('button');
    brandBtn.type = 'button';
    brandBtn.className = 'v32-brand';
    brandBtn.id = 'v32-brand-btn';
    brandBtn.innerHTML = '<span>my-agent</span>';
    brandBtn.appendChild(ic(SVG.chevDown));
    const bsp = document.createElement('span');
    bsp.className = 'v32-sp';
    brandBtn.appendChild(bsp);
    brandBtn.addEventListener('click', () => openBrandPopover(brandBtn));
    elSide.appendChild(brandBtn);

    // 全部 AI 行
    const allAiRow = document.createElement('div');
    allAiRow.className = 'v32-row';
    allAiRow.id = 'v32-all-ai-row';
    allAiRow.setAttribute('role', 'button');
    allAiRow.tabIndex = 0;
    allAiRow.appendChild(ic(SVG.terminal));
    const allAiLbl = document.createElement('span');
    allAiLbl.className = 'v32-row-label';
    allAiLbl.textContent = '全部 AI';
    allAiRow.appendChild(allAiLbl);
    elAllAiBar = document.createElement('span');
    elAllAiBar.className = 'v32-ais';
    allAiRow.appendChild(elAllAiBar);
    allAiRow.addEventListener('click', (e) => {
      if (e.target.closest('.v32-av-btn')) return;
      globalDrawerOpen = !globalDrawerOpen;
      elGlobalDrawer.classList.toggle('open', globalDrawerOpen);
    });
    allAiRow.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        globalDrawerOpen = !globalDrawerOpen;
        elGlobalDrawer.classList.toggle('open', globalDrawerOpen);
      }
    });
    elSide.appendChild(allAiRow);

    elGlobalDrawer = document.createElement('div');
    elGlobalDrawer.className = 'v32-global-drawer';
    elGlobalDrawer.id = 'v32-global-drawer';
    elSide.appendChild(elGlobalDrawer);

    // 滚动项目树（C8 ⑪：passive 滚动标记，滚动中跳过行 hover 重绘，停滚 90ms 自动恢复）
    elSideGrow = document.createElement('div');
    elSideGrow.className = 'v32-grow';
    elSideGrow.id = 'v32-project-tree';
    let sideScrollTimer = null;
    elSideGrow.addEventListener('scroll', () => {
      if (!elSideGrow.classList.contains('v32-scrolling')) {
        elSideGrow.classList.add('v32-scrolling');
      }
      if (sideScrollTimer) clearTimeout(sideScrollTimer);
      sideScrollTimer = setTimeout(() => {
        sideScrollTimer = null;
        elSideGrow.classList.remove('v32-scrolling');
      }, 90);
    }, { passive: true });
    elSide.appendChild(elSideGrow);

    // 底部额度卡（不放设置）
    elQuotaWrap = document.createElement('div');
    elQuotaWrap.className = 'v32-quota-wrap';
    elQuotaCard = document.createElement('div');
    elQuotaCard.className = 'v32-quota';
    elQuotaCard.id = 'v32-quota';
    elQuotaHead = document.createElement('button');
    elQuotaHead.type = 'button';
    elQuotaHead.className = 'v32-qh';
    elQuotaHead.addEventListener('click', () => {
      quotaOpen = !quotaOpen;
      elQuotaCard.classList.toggle('open', quotaOpen);
    });
    elQuotaBody = document.createElement('div');
    elQuotaBody.className = 'v32-qb';
    elQuotaCard.append(elQuotaHead, elQuotaBody);
    elQuotaWrap.appendChild(elQuotaCard);
    elSide.appendChild(elQuotaWrap);

    document.body.appendChild(elSide);

    // 收起后悬停文件夹揭开
    [elFb, elSide].forEach((node) => {
      node.addEventListener('mouseenter', () => setPeek(true));
      node.addEventListener('mouseleave', () => setPeek(false));
    });

    // 4. 右侧极简顶栏（.v32-hd）
    const mainPane = $('#main-pane');
    if (mainPane) {
      elHd = document.createElement('div');
      elHd.className = 'v32-hd';
      elHd.id = 'v32-hd';

      elHdTtl = document.createElement('span');
      elHdTtl.className = 'v32-ttl';
      elHdTtl.id = 'v32-hd-title';

      const hdSp = document.createElement('span');
      hdSp.className = 'v32-sp';

      elHdStop = document.createElement('button');
      elHdStop.type = 'button';
      elHdStop.className = 'v32-stop-pill';
      elHdStop.id = 'v32-hd-stop';
      elHdStop.textContent = '停止';
      elHdStop.addEventListener('click', () => {
        if (window.UiLeaderInline && window.UiLeaderInline.getSummary().running) {
          window.UiLeaderInline.stopLeader();
        }
        const gs = $('#group-stop');
        if (gs && !gs.disabled) gs.click();
      });

      elHdSteps = document.createElement('span');
      elHdSteps.className = 'v32-steps';
      elHdSteps.id = 'v32-hd-steps';

      elHdPill = document.createElement('button');
      elHdPill.type = 'button';
      elHdPill.className = 'v32-pill';
      elHdPill.id = 'v32-hd-step-pill';
      elHdPill.title = '查看项目进度与计划';
      elHdPill.addEventListener('click', () => {
        if (safe(() => currentSpaceId) !== 'casual') enterMainGroup();
      });

      elHdMore = document.createElement('button');
      elHdMore.type = 'button';
      elHdMore.className = 'v32-ib';
      elHdMore.id = 'v32-more-btn';
      elHdMore.title = '档位和成员';
      elHdMore.setAttribute('aria-label', '更多选项');
      elHdMore.appendChild(ic(SVG.dots));
      elHdMore.addEventListener('click', () => openMorePopover(elHdMore));

      elHd.append(elHdTtl, hdSp, elHdStop, elHdSteps, elHdPill, elHdMore);
      mainPane.insertBefore(elHd, mainPane.firstChild);

      // C7（bug #1/#7）：主窗口内嵌 3D 办公室容器（与主群/私聊同级切换，不单开第二窗）
      elOfficePane = document.createElement('div');
      elOfficePane.className = 'v32-office-pane';
      elOfficePane.id = 'v32-office-pane';
      elOfficeFrame = document.createElement('iframe');
      elOfficeFrame.className = 'v32-office-frame';
      elOfficeFrame.id = 'v32-office-frame';
      elOfficeFrame.title = '3D 办公室';
      elOfficePane.appendChild(elOfficeFrame);
      mainPane.appendChild(elOfficePane);

      // X11 #27：右侧圆桌会话页（按时间列每场圆桌 + 四阶段气泡 + 底部 A2F 输入框）
      elRoundtablePane = document.createElement('div');
      elRoundtablePane.className = 'v32-rt-pane';
      elRoundtablePane.id = 'v32-roundtable-pane';
      elRoundtableList = document.createElement('div');
      elRoundtableList.className = 'v32-rt-list';
      elRoundtableList.id = 'v32-rt-list';
      const rtComp = document.createElement('div');
      rtComp.className = 'v32-rt-composer';
      rtComp.id = 'v32-rt-composer';
      const rtCompBox = document.createElement('div');
      rtCompBox.className = 'v32-rt-comp-box';
      elRoundtableInput = document.createElement('input');
      elRoundtableInput.type = 'text';
      elRoundtableInput.id = 'v32-rt-input';
      elRoundtableInput.className = 'v32-rt-input';
      elRoundtableInput.placeholder = '输入议题发起圆桌';
      elRoundtableSend = document.createElement('button');
      elRoundtableSend.type = 'button';
      elRoundtableSend.id = 'v32-rt-send';
      elRoundtableSend.className = 'v32-rt-send';
      elRoundtableSend.textContent = '召集圆桌';
      elRoundtableSend.addEventListener('click', () => submitRoundtableQuestion());
      elRoundtableInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          submitRoundtableQuestion();
        }
      });
      rtCompBox.append(elRoundtableInput, elRoundtableSend);
      rtComp.appendChild(rtCompBox);
      elRoundtablePane.append(elRoundtableList, rtComp);
      mainPane.appendChild(elRoundtablePane);
    }

    // 5. 改造底部输入框为 v32 大圆角卡（保留原 #composer / #box / #send）
    upgradeComposer();

    // 6. 公共浮层容器
    elPopover = document.createElement('div');
    elPopover.className = 'v32-popover';
    elPopover.id = 'v32-popover';
    document.body.appendChild(elPopover);

    // 7. C7（bug #14）：设置居中浮层卡片（Muse 桌面版风格，全程单窗口）
    elSettingsBackdrop = document.createElement('div');
    elSettingsBackdrop.className = 'v32-settings-backdrop';
    elSettingsBackdrop.id = 'v32-settings-backdrop';
    elSettingsBackdrop.setAttribute('role', 'dialog');
    elSettingsBackdrop.setAttribute('aria-modal', 'true');
    elSettingsBackdrop.setAttribute('aria-label', '设置');

    elSettingsModal = document.createElement('div');
    elSettingsModal.className = 'v32-settings-modal';
    elSettingsModal.id = 'v32-settings-modal';

    elSettingsClose = document.createElement('button');
    elSettingsClose.type = 'button';
    elSettingsClose.className = 'v32-settings-close';
    elSettingsClose.id = 'v32-settings-close';
    elSettingsClose.setAttribute('aria-label', '关闭设置');
    elSettingsClose.textContent = '×';
    elSettingsClose.addEventListener('click', () => closeSettingsModal());

    elSettingsFrame = document.createElement('iframe');
    elSettingsFrame.className = 'v32-settings-frame';
    elSettingsFrame.id = 'v32-settings-frame';
    elSettingsFrame.title = '设置';

    elSettingsModal.append(elSettingsClose, elSettingsFrame);
    elSettingsBackdrop.appendChild(elSettingsModal);
    elSettingsBackdrop.addEventListener('click', (e) => {
      if (e.target === elSettingsBackdrop) closeSettingsModal();
    });
    document.body.appendChild(elSettingsBackdrop);

    // 8. C7（bug #13）：入场动画 / 首次引导主窗口内嵌浮层
    elOnboardingOverlay = document.createElement('div');
    elOnboardingOverlay.className = 'v32-onboarding-overlay';
    elOnboardingOverlay.id = 'v32-onboarding-overlay';
    elOnboardingFrame = document.createElement('iframe');
    elOnboardingFrame.className = 'v32-onboarding-frame';
    elOnboardingFrame.id = 'v32-onboarding-frame';
    elOnboardingFrame.title = '首次设置与入场动画';
    elOnboardingOverlay.appendChild(elOnboardingFrame);
    document.body.appendChild(elOnboardingOverlay);

    // 9. X19 (#68)：真实交付完成动画 outro v3b 主窗口内嵌浮层
    elOutroOverlay = document.createElement('div');
    elOutroOverlay.className = 'v32-outro-overlay';
    elOutroOverlay.id = 'v32-outro-overlay';
    elOutroFrame = document.createElement('iframe');
    elOutroFrame.className = 'v32-outro-frame';
    elOutroFrame.id = 'v32-outro-frame';
    elOutroFrame.title = '交付完成动画';
    elOutroFrame.addEventListener('load', () => {
      if (pendingOutroPayload && elOutroFrame.contentWindow) {
        try { elOutroFrame.contentWindow.postMessage({ __outroPayload: true, payload: pendingOutroPayload }, '*'); } catch (_) {}
      }
    });
    elOutroOverlay.appendChild(elOutroFrame);
    document.body.appendChild(elOutroOverlay);

    // 统一 iframe postMessage 桥（3D 办公室 / 设置浮层 / 入场动画 / 交付动画）
    installIframeMessageBridges();

    document.addEventListener('click', (e) => {
      if (activePopover && !e.target.closest('#v32-popover') && !e.target.closest('button') && !e.target.closest('.v32-row')) {
        closePopover();
      }
      if (quotaOpen && !e.target.closest('#v32-quota')) {
        quotaOpen = false;
        elQuotaCard.classList.remove('open');
      }
    });
    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'l') {
        e.preventDefault();
        enterLeaderDm();
        return;
      }
      if (e.key === 'Escape') {
        if (settingsModalOpen) {
          closeSettingsModal();
          return;
        }
        closePopover();
        if (window.UiC4Cards && typeof window.UiC4Cards.closeRoleCardModal === 'function') {
          window.UiC4Cards.closeRoleCardModal();
        }
        if (quotaOpen) {
          quotaOpen = false;
          elQuotaCard.classList.remove('open');
        }
      }
    });
  }

  function installIframeMessageBridges() {
    window.addEventListener('message', async (ev) => {
      const d = ev && ev.data;
      if (!d || typeof d !== 'object') return;

      // 1) 3D 办公室 iframe RPC
      if (d.__office3dRpc && d.id && elOfficeFrame && ev.source === elOfficeFrame.contentWindow) {
        const reply = (result) => {
          try { ev.source.postMessage({ __office3dRes: true, id: d.id, result }, '*'); } catch (_) {}
        };
        const api = window.api || {};
        try {
          if (d.method === 'getState' && api.office3dGetState) return reply(await api.office3dGetState());
          if (d.method === 'setEnabled' && api.office3dSetEnabled) {
            return reply(await api.office3dSetEnabled(Boolean(d.args && d.args[0])));
          }
          if (d.method === 'sendAction' && api.office3dSendAction) return reply(await api.office3dSendAction(d.args && d.args[0]));
          if (d.method === 'readModel' && api.office3dReadModel) return reply(await api.office3dReadModel(d.args && d.args[0]));
          reply({ ok: false, error: 'UNSUPPORTED_METHOD' });
        } catch (err) {
          reply({ ok: false, error: String(err && err.message ? err.message : err) });
        }
        return;
      }

      // 2) 设置居中浮层 iframe RPC
      if (d.__settingsClose) {
        closeSettingsModal();
        return;
      }
      if (d.__settingsRpc && d.id && elSettingsFrame && ev.source === elSettingsFrame.contentWindow) {
        const reply = (result) => {
          try { ev.source.postMessage({ __settingsRes: true, id: d.id, result }, '*'); } catch (_) {}
        };
        const api = window.api || {};
        const sb = window.settingsBridge || api;
        const a = Array.isArray(d.args) ? d.args : [];
        const map = {
          getSettings: () => api.settingsGet && api.settingsGet(),
          updateSettings: () => api.settingsUpdate && api.settingsUpdate(a[0]),
          addMemory: () => sb.settingsAddMemory && sb.settingsAddMemory(a[0]),
          removeMemory: () => sb.settingsRemoveMemory && sb.settingsRemoveMemory(a[0]),
          openDataFolder: () => sb.settingsOpenDataFolder && sb.settingsOpenDataFolder(),
          keysList: () => sb.keysList && sb.keysList(),
          keysSet: async () => {
            const r = sb.keysSet ? await sb.keysSet(a[0]) : { ok: false };
            if (r && r.ok && typeof window.checkProviders === 'function') window.checkProviders();
            return r;
          },
          keysDelete: async () => {
            const r = sb.keysDelete ? await sb.keysDelete(a[0]) : { ok: false };
            if (r && r.ok && typeof window.checkProviders === 'function') window.checkProviders();
            return r;
          },
          keysAddCustom: async () => {
            const r = sb.keysAddCustom ? await sb.keysAddCustom(a[0]) : { ok: false };
            if (r && r.ok && typeof window.checkProviders === 'function') window.checkProviders();
            return r;
          },
          keysRemoveCustom: async () => {
            const r = sb.keysRemoveCustom ? await sb.keysRemoveCustom(a[0]) : { ok: false };
            if (r && r.ok && typeof window.checkProviders === 'function') window.checkProviders();
            return r;
          },
          keysTest: () => sb.keysTest && sb.keysTest(a[0]),
          keysGuide: () => sb.keysGuide && sb.keysGuide(),
          keysPresets: () => sb.keysPresets && sb.keysPresets(),
          balanceGet: () => sb.balanceGet && sb.balanceGet(a[0]),
          balanceResetEstimates: () => sb.balanceResetEstimates && sb.balanceResetEstimates(a[0]),
          chatgptStatus: () => sb.chatgptStatus && sb.chatgptStatus(),
          chatgptSignIn: () => sb.chatgptSignIn && sb.chatgptSignIn(),
          chatgptSignOut: () => sb.chatgptSignOut && sb.chatgptSignOut(),
          mcpList: () => sb.mcpList && sb.mcpList(),
          mcpAdd: () => sb.mcpAdd && sb.mcpAdd(a[0]),
          mcpRemove: () => sb.mcpRemove && sb.mcpRemove(a[0]),
          mcpToggle: () => sb.mcpToggle && sb.mcpToggle(a[0], a[1]),
          mcpTest: () => sb.mcpTest && sb.mcpTest(a[0]),
          externalList: () => sb.externalList && sb.externalList(),
          externalDetect: () => sb.externalDetect && sb.externalDetect(a[0]),
          externalToggle: () => sb.externalToggle && sb.externalToggle(a[0]),
          spaceList: () => api.spaceList && api.spaceList(),
          spaceCreate: () => api.spaceCreate && api.spaceCreate(a[0]),
          spaceUnarchive: () => api.spaceUnarchive && api.spaceUnarchive(a[0]),
          hudSetVisible: () => api.hudSetVisible && api.hudSetVisible(a[0]),
          hudSetDock: () => api.hudSetDock && api.hudSetDock(a[0]),
          office3dOpen: () => { enterOfficeView(); return { ok: true, inline: true }; },
          replayIntro: () => { openOnboardingOverlay('intro-only'); return { ok: true, inline: true }; },
        };
        try {
          const fn = map[d.method];
          if (!fn) return reply({ ok: false, error: 'UNSUPPORTED_METHOD' });
          reply(await fn());
        } catch (err) {
          reply({ ok: false, error: String(err && err.message ? err.message : err) });
        }
        return;
      }

      // 3) 入场动画 / 首次引导 iframe RPC 与结束事件
      if (d.type === 'onboarding:completed' || d.type === 'onboarding:skipped' || d.type === 'onboarding:intro-ended') {
        closeOnboardingOverlay();
        if (typeof window.checkProviders === 'function') window.checkProviders();
        return;
      }
      if (d.__onboardingRpc && d.id && elOnboardingFrame && ev.source === elOnboardingFrame.contentWindow) {
        const reply = (result) => {
          try { ev.source.postMessage({ __onboardingRes: true, id: d.id, result }, '*'); } catch (_) {}
        };
        const api = window.api || {};
        const sb = window.settingsBridge || api;
        const a = Array.isArray(d.args) ? d.args : [];
        const map = {
          getState: () => api.onboardingGetState && api.onboardingGetState(),
          complete: () => sb.onboardingComplete && sb.onboardingComplete(a[0]),
          skip: () => sb.onboardingSkip && sb.onboardingSkip(),
          reset: () => sb.onboardingReset && sb.onboardingReset(),
          pickFolder: () => sb.onboardingPickFolder && sb.onboardingPickFolder(),
          listKeys: () => sb.keysList && sb.keysList(),
          setKey: () => sb.keysSet && sb.keysSet(a[0]),
          testKey: () => sb.keysTest && sb.keysTest(a[0]),
          getKeyGuides: () => sb.keysGuide && sb.keysGuide(),
          getChatGptStatus: () => sb.chatgptStatus && sb.chatgptStatus(),
          signInChatGpt: () => sb.chatgptSignIn && sb.chatgptSignIn(),
        };
        try {
          const fn = map[d.method];
          if (!fn) return reply({ ok: false, error: 'UNSUPPORTED_METHOD' });
          reply(await fn());
        } catch (err) {
          reply({ ok: false, error: String(err && err.message ? err.message : err) });
        }
        return;
      }

      // 4) X19 (#68)：交付完成动画 outro v3b iframe RPC 与关闭事件
      if (d.type === 'outro:closed') {
        closeOutroOverlay();
        return;
      }
      if (d.__outroRpc && d.id && elOutroFrame && ev.source === elOutroFrame.contentWindow) {
        const reply = (result) => {
          try { ev.source.postMessage({ __outroRes: true, id: d.id, result }, '*'); } catch (_) {}
        };
        const api = window.api || {};
        const sb = window.settingsBridge || api;
        const a = Array.isArray(d.args) ? d.args : [];
        const map = {
          getState: () => api.outroGetState && api.outroGetState(),
          shouldPlay: () => sb.outroShouldPlay && sb.outroShouldPlay(a[0]),
          markPlayed: () => sb.outroMarkPlayed && sb.outroMarkPlayed(a[0]),
          setEnabled: () => sb.outroSetEnabled && sb.outroSetEnabled(a[0]),
          close: async () => {
            const res = sb.outroClose ? await sb.outroClose(a[0]) : { ok: true };
            closeOutroOverlay();
            return res;
          },
          triggerAction: () => sb.outroAction && sb.outroAction(a[0], a[1]),
        };
        try {
          const fn = map[d.method];
          if (!fn) return reply({ ok: false, error: 'UNSUPPORTED_METHOD' });
          reply(await fn());
        } catch (err) {
          reply({ ok: false, error: String(err && err.message ? err.message : err) });
        }
      }
    });
  }

  function openSettingsModal(section) {
    if (!elSettingsBackdrop || !elSettingsFrame) return;
    closePopover();
    const sec = String(section || 'acc').replace(/[^a-z0-9_-]/gi, '') || 'acc';
    if (!elSettingsFrame.dataset.loaded) {
      elSettingsFrame.src = './ui/settings/index.html?embedded=1#' + sec;
      elSettingsFrame.dataset.loaded = '1';
    } else if (elSettingsFrame.contentWindow) {
      try {
        elSettingsFrame.contentWindow.postMessage({ __settingsNav: true, section: sec }, '*');
        elSettingsFrame.contentWindow.postMessage({ __settingsRefresh: true }, '*');
      } catch (_) {}
    }
    settingsModalOpen = true;
    elSettingsBackdrop.classList.add('open');
  }

  function closeSettingsModal() {
    if (!elSettingsBackdrop) return;
    settingsModalOpen = false;
    elSettingsBackdrop.classList.remove('open');
    if (typeof window.checkProviders === 'function') {
      try { window.checkProviders(); } catch (_) {}
    }
  }

  function openOnboardingOverlay(mode) {
    if (!elOnboardingOverlay || !elOnboardingFrame) return;
    closeSettingsModal();
    closePopover();
    const qs = mode === 'intro-only' ? '?embedded=1&introOnly=1' : '?embedded=1';
    elOnboardingFrame.src = './ui/onboarding/index.html' + qs;
    onboardingOverlayOpen = true;
    elOnboardingOverlay.classList.add('open');
  }

  function closeOnboardingOverlay() {
    if (!elOnboardingOverlay || !elOnboardingFrame) return;
    onboardingOverlayOpen = false;
    elOnboardingOverlay.classList.remove('open');
    setTimeout(() => {
      if (!onboardingOverlayOpen && elOnboardingFrame) {
        elOnboardingFrame.removeAttribute('src');
      }
    }, 320);
  }

  function openOutroOverlay(payload) {
    if (!elOutroOverlay || !elOutroFrame) return;
    closeSettingsModal();
    closePopover();
    pendingOutroPayload = payload && typeof payload === 'object' ? payload : {};
    const kind = pendingOutroPayload.kind === 'page' ? 'page' : 'files';
    elOutroFrame.src = `./ui/outro/index.html?embedded=1&kind=${kind}`;
    outroOverlayOpen = true;
    elOutroOverlay.classList.add('open');
  }

  function closeOutroOverlay() {
    if (!elOutroOverlay || !elOutroFrame) return;
    outroOverlayOpen = false;
    elOutroOverlay.classList.remove('open');
    setTimeout(() => {
      if (!outroOverlayOpen && elOutroFrame) {
        elOutroFrame.removeAttribute('src');
      }
    }, 320);
  }

  // ── X5 ②：输入框传图（粘贴 / 拖进 / + 选图，PNG/JPG/WebP，单张 ≤ 5MB，最多 4 张）──
  function inferImageMime(file) {
    if (!file) return '';
    const raw = String(file.type || '').toLowerCase();
    if (raw === 'image/jpg') return 'image/jpeg';
    if (ALLOWED_IMAGE_TYPES.has(raw)) return raw;
    const name = String(file.name || '').toLowerCase();
    if (name.endsWith('.png')) return 'image/png';
    if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
    if (name.endsWith('.webp')) return 'image/webp';
    return '';
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
  }

  function addPendingImages(items) {
    const list = Array.isArray(items) ? items : [];
    const rejected = [];
    let added = 0;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (pendingImages.length >= MAX_IMAGES_PER_MESSAGE) {
        rejected.push(`每次最多附 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
        break;
      }
      const rawMime = String(item.mimeType || item.type || '').toLowerCase();
      const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
      const dataUrl = typeof item.dataUrl === 'string' ? item.dataUrl : '';
      const size = Number(item.size) || 0;
      if (!ALLOWED_IMAGE_TYPES.has(mime) || !dataUrl.startsWith('data:image/')) {
        rejected.push('只支持 PNG / JPG / WebP 图片');
        continue;
      }
      if (size > MAX_IMAGE_BYTES) {
        rejected.push(`「${item.name || '图片'}」超过 5MB 限制`);
        continue;
      }
      pendingImages.push({
        id: 'pimg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
        name: String(item.name || 'image.png').slice(0, 120),
        mimeType: mime,
        size,
        dataUrl,
      });
      added += 1;
    }
    if (rejected.length > 0) {
      flashComposerHint(rejected[0], 3000);
    }
    if (added > 0) {
      renderImageTray();
      updateSendDisabled();
    }
    return { ok: rejected.length === 0, added, rejected, count: pendingImages.length };
  }

  async function validateAndAddImageFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return { ok: true, added: 0, rejected: [], count: pendingImages.length };
    const prepared = [];
    const rejected = [];
    for (const f of files) {
      if (pendingImages.length + prepared.length >= MAX_IMAGES_PER_MESSAGE) {
        rejected.push(`每次最多附 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
        break;
      }
      const mime = inferImageMime(f);
      if (!mime) {
        rejected.push('只支持 PNG / JPG / WebP 图片');
        continue;
      }
      if (Number(f.size) > MAX_IMAGE_BYTES) {
        rejected.push(`「${f.name || '图片'}」超过 5MB 限制`);
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(f);
        prepared.push({
          name: f.name || ('image.' + (mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1])),
          mimeType: mime,
          size: Number(f.size) || 0,
          dataUrl,
        });
      } catch (_) {
        rejected.push(`读取「${f.name || '图片'}」失败`);
      }
    }
    const res = addPendingImages(prepared);
    if (rejected.length > 0) {
      flashComposerHint(rejected[0], 3000);
    }
    return { ...res, rejected: [...rejected, ...(res.rejected || [])] };
  }

  function clearPendingImages() {
    pendingImages = [];
    renderImageTray();
    updateSendDisabled();
  }

  function renderImageTray() {
    if (!elImgTray) return;
    elImgTray.textContent = '';
    updateNonVisionImageHint();
    if (!pendingImages.length) {
      elImgTray.classList.remove('has-items');
      return;
    }
    elImgTray.classList.add('has-items');
    pendingImages.forEach((img, idx) => {
      const wrap = document.createElement('div');
      wrap.className = 'v32-img-thumb';
      wrap.dataset.imgId = img.id;
      const im = document.createElement('img');
      im.src = img.dataUrl;
      im.alt = img.name || '已选图片';
      im.title = img.name || '已选图片';
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'v32-img-thumb-rm';
      rm.setAttribute('aria-label', '移除图片');
      rm.textContent = '×';
      rm.addEventListener('click', (e) => {
        e.stopPropagation();
        pendingImages.splice(idx, 1);
        renderImageTray();
        updateSendDisabled();
      });
      wrap.append(im, rm);
      elImgTray.appendChild(wrap);
    });
    const cnt = document.createElement('span');
    cnt.className = 'v32-img-count';
    cnt.textContent = `${pendingImages.length}/${MAX_IMAGES_PER_MESSAGE}`;
    elImgTray.appendChild(cnt);
  }

  function renderMessageThumbs(attachments) {
    const list = Array.isArray(attachments) ? attachments : [];
    const wrap = document.createElement('div');
    wrap.className = 'v32-msg-thumbs';
    list.forEach((att) => {
      if (!att || typeof att !== 'object') return;
      const im = document.createElement('img');
      im.className = 'v32-msg-thumb';
      im.src = (typeof att.dataUrl === 'string' && att.dataUrl.startsWith('data:image/'))
        ? att.dataUrl
        : (att.path ? 'file://' + encodeURI(att.path) : '');
      im.alt = att.name || '附图';
      im.title = att.relPath || att.path || att.name || '附图';
      if (att.path) im.dataset.imagePath = att.path;
      wrap.appendChild(im);
    });
    return wrap;
  }

  async function pickImagesViaDialog() {
    const remain = MAX_IMAGES_PER_MESSAGE - pendingImages.length;
    if (remain <= 0) {
      flashComposerHint(`每次最多附 ${MAX_IMAGES_PER_MESSAGE} 张图片`, 2600);
      return { ok: false, error: 'TOO_MANY_IMAGES' };
    }
    if (window.api && typeof window.api.attachmentsPickImages === 'function') {
      try {
        const res = await window.api.attachmentsPickImages({ maxCount: remain });
        if (res && res.ok && !res.cancelled) {
          if (Array.isArray(res.images) && res.images.length) {
            addPendingImages(res.images);
          }
          if (Array.isArray(res.rejected) && res.rejected.length) {
            flashComposerHint(res.rejected[0].detail || '部分图片不符合要求', 3000);
          }
        }
        return res;
      } catch (_) {}
    }
    if (elImgFileInput) {
      elImgFileInput.value = '';
      elImgFileInput.click();
    }
    return { ok: true, fallbackInput: true };
  }

  async function flushPendingImagesToDisk() {
    if (!pendingImages.length) return { ok: true, paths: [], attachments: [] };
    if (!window.api || typeof window.api.attachmentsSaveImages !== 'function') {
      flashComposerHint('图片保存通道未就绪', 2600);
      return { ok: false, error: 'SAVE_UNAVAILABLE' };
    }
    const spaceId = safe(() => currentSpaceId) || 'casual';
    const selectionRevision = safe(() => currentSelectionRevision) || 1;
    const res = await window.api.attachmentsSaveImages({
      scope: { spaceId, selectionRevision },
      images: pendingImages.map((img) => ({ name: img.name, mimeType: img.mimeType, size: img.size, dataUrl: img.dataUrl })),
    });
    if (!res || !res.ok) {
      flashComposerHint((res && (res.detail || res.error)) || '保存图片失败', 3000);
      return { ok: false, error: (res && res.error) || 'SAVE_FAILED' };
    }
    clearPendingImages();
    return { ok: true, paths: res.paths || [], attachments: res.attachments || [] };
  }

  function attachThumbsToLatestUserBubble(isGroup, attachments) {
    if (!Array.isArray(attachments) || !attachments.length) return;
    const attach = () => {
      const host = isGroup
        ? $('#group-log')
        : ($('#log .single-thread.active') || $('#log'));
      if (!host) return false;
      const bubbles = $all('.msg.me', host);
      if (!bubbles.length) return false;
      const last = bubbles[bubbles.length - 1];
      if (last.querySelector('.v32-msg-thumbs')) return true;
      last.appendChild(renderMessageThumbs(attachments));
      return true;
    };
    if (!attach()) {
      setTimeout(attach, 30);
      setTimeout(attach, 120);
    }
  }

  function updateNonVisionImageHint() {
    if (!elCompHint) return;
    if (!pendingImages.length) {
      if (elCompHint.dataset.kind === 'non-vision') {
        elCompHint.textContent = '';
        delete elCompHint.dataset.kind;
      }
      return;
    }
    const sel = safe(() => selection) || 'auto';
    if (NON_VISION_PROVIDERS.has(sel)) {
      const nm = safe(() => label(sel)) || sel;
      elCompHint.textContent = `${nm} 看不了图，可以发给 Kimi/豆包/GPT`;
      elCompHint.dataset.kind = 'non-vision';
    } else if (elCompHint.dataset.kind === 'non-vision') {
      elCompHint.textContent = '';
      delete elCompHint.dataset.kind;
    }
  }

  async function sendWithImagesViaNativeFlow(triggerNativeFn) {
    const saved = await flushPendingImagesToDisk();
    if (!saved.ok) return;
    stagedImagesForNextSend = saved.paths.length > 0;
    if (saved.paths.length > 0 && window.api && typeof window.api.attachmentsStageNextSend === 'function') {
      window.api.attachmentsStageNextSend({ images: saved.paths, attachments: saved.attachments });
    }
    const isGroup = safe(() => selection) === 'group';
    applyAtMentionsToBox();
    let r;
    try {
      r = triggerNativeFn();
    } finally {
      stagedImagesForNextSend = false;
      updateNonVisionImageHint();
    }
    if (saved.attachments.length > 0) {
      setTimeout(() => attachThumbsToLatestUserBubble(isGroup, saved.attachments), 0);
    }
    return r;
  }

  function upgradeComposer() {
    const composer = $('#composer');
    const box = $('#box');
    const sendBtn = $('#send');
    if (!composer || !box || !sendBtn || $('.v32-comp-hint', composer)) return;

    elCompHint = document.createElement('div');
    elCompHint.className = 'v32-comp-hint';
    elCompHint.id = 'v32-comp-hint';

    elImgTray = document.createElement('div');
    elImgTray.className = 'v32-img-tray';
    elImgTray.id = 'v32-img-tray';

    elImgFileInput = document.createElement('input');
    elImgFileInput.type = 'file';
    elImgFileInput.id = 'v32-img-file-input';
    elImgFileInput.accept = 'image/png,image/jpeg,image/webp';
    elImgFileInput.multiple = true;
    elImgFileInput.style.display = 'none';
    elImgFileInput.addEventListener('change', () => {
      if (elImgFileInput.files && elImgFileInput.files.length) {
        validateAndAddImageFiles(elImgFileInput.files);
      }
      elImgFileInput.value = '';
    });

    const inpRow = document.createElement('div');
    inpRow.className = 'v32-comp-inp';
    elAtChips = document.createElement('div');
    elAtChips.className = 'v32-at-chips';
    elAtChips.id = 'v32-at-chips';
    inpRow.append(elAtChips, box);

    const cb = document.createElement('div');
    cb.className = 'v32-cb';

    elPlusBtn = document.createElement('button');
    elPlusBtn.type = 'button';
    elPlusBtn.id = 'v32-plus-btn';
    elPlusBtn.className = 'v32-ib';
    elPlusBtn.title = '更多';
    elPlusBtn.appendChild(ic(SVG.plus));
    elPlusBtn.addEventListener('click', () => openPlusPopover(elPlusBtn));

    elWebBtn = document.createElement('button');
    elWebBtn.type = 'button';
    elWebBtn.id = 'v32-web-btn';
    elWebBtn.className = 'v32-tog' + (webSearchOn ? ' on' : '');
    elWebBtn.appendChild(ic(SVG.globe));
    elWebBtn.appendChild(document.createTextNode('联网'));
    elWebBtn.title = '联网';
    elWebBtn.addEventListener('click', () => {
      webSearchOn = !webSearchOn;
      try { localStorage.setItem(WEB_KEY, webSearchOn ? '1' : '0'); } catch (_) {}
      elWebBtn.classList.toggle('on', webSearchOn);
    });

    const cbSp = document.createElement('span');
    cbSp.className = 'v32-sp';

    elEscalateBtn = document.createElement('button');
    elEscalateBtn.type = 'button';
    elEscalateBtn.id = 'v32-escalate-btn';
    elEscalateBtn.className = 'v32-escalate-btn';
    elEscalateBtn.textContent = '交给项目经理';
    elEscalateBtn.title = '交给项目经理';
    elEscalateBtn.addEventListener('click', () => { triggerEscalateToLeader(); });

    elPlanBtn = document.createElement('button');
    elPlanBtn.type = 'button';
    elPlanBtn.id = 'v32-plan-btn';
    elPlanBtn.className = 'v32-plan-btn';
    elPlanBtn.textContent = '出计划';
    elPlanBtn.title = '出计划';
    elPlanBtn.addEventListener('click', async () => {
      let txt = getComposedText().trim();
      const isProj = safe(() => currentSpaceId) !== 'casual';
      const inLeaderDm = activeView === 'leader';
      // X12 #34：输入框为空点「出计划」时自动汇总当前群/私聊已聊需求，不再要求重打一遍
      if (!isProj && !txt && pendingImages.length === 0) {
        const scopeRoot = inLeaderDm ? $('#leader-log') : (safe(() => selection) === 'group' ? $('#group-log') : $('#log'));
        const collected = [];
        if (scopeRoot) {
          $all('.msg.me, .v32-lmsg-me, .msg.ai, .v32-lmsg-bubble', scopeRoot).slice(-8).forEach((n) => {
            const s = (n.textContent || '').trim();
            if (s && s !== '直接说想聊什么。') collected.push(s.slice(0, 220));
          });
        }
        if (collected.length > 0) {
          txt = '按我们刚才讨论的需求出计划：\n' + collected.join('\n');
        } else {
          if (isProj && !inLeaderDm) enterMainGroup();
          else enterLeaderDm();
          box.placeholder = '说点什么';
          box.focus();
          return;
        }
      }
      const saved = await flushPendingImagesToDisk();
      if (!saved.ok) return;
      clearAtChips();
      box.value = '';
      box.style.height = '40px';
      const sendOpts = {
        ...(saved.paths.length > 0 ? { images: saved.paths, attachments: saved.attachments } : {}),
      };
      if (inLeaderDm) {
        if (window.UiLeaderInline) {
          await window.UiLeaderInline.sendToLeader(txt, 'plan', { ...sendOpts, sourceView: 'leader' });
        }
      } else if (isProj) {
        enterMainGroup();
        if (window.UiLeaderInline) {
          await window.UiLeaderInline.sendToLeader(txt, 'plan', { ...sendOpts, sourceView: 'main' });
        }
      } else {
        enterLeaderDm();
        if (window.UiLeaderInline) {
          await window.UiLeaderInline.sendToLeader(txt, 'plan', { ...sendOpts, sourceView: 'leader' });
        }
      }
      refreshAll();
    });

    elModeBtn = document.createElement('button');
    elModeBtn.type = 'button';
    elModeBtn.id = 'v32-mode-btn';
    elModeBtn.className = 'v32-model-btn';
    elModeBtn.title = '切换闲聊模式';
    elModeBtn.addEventListener('click', () => openModePopover(elModeBtn));

    elMicBtn = document.createElement('button');
    elMicBtn.type = 'button';
    elMicBtn.id = 'v32-mic-btn';
    elMicBtn.className = 'v32-ib';
    elMicBtn.title = '语音输入暂未开放';
    elMicBtn.appendChild(ic(SVG.mic));
    elMicBtn.addEventListener('click', () => {
      flashComposerHint('暂不支持语音输入，直接打字即可', 2400);
    });

    // 美化真实 #send，同时保留「发送」可访问文字供旧测试检查
    sendBtn.innerHTML = SVG.arrowUp + '<span class="sr-only">发送</span>';
    sendBtn.setAttribute('aria-label', '发送');

    cb.append(elPlusBtn, elWebBtn, cbSp, elEscalateBtn, elPlanBtn, elModeBtn, elMicBtn, sendBtn);
    composer.insertBefore(elCompHint, composer.firstChild);
    composer.append(elImgTray, elImgFileInput, inpRow, cb);

    // X5 ②：支持粘贴图片（剪贴板）
    composer.addEventListener('paste', (e) => {
      const cd = e.clipboardData;
      if (!cd) return;
      const imgFiles = [];
      if (cd.items && cd.items.length) {
        for (const it of Array.from(cd.items)) {
          if (it && it.kind === 'file' && String(it.type || '').startsWith('image/')) {
            const f = it.getAsFile();
            if (f) imgFiles.push(f);
          }
        }
      } else if (cd.files && cd.files.length) {
        for (const f of Array.from(cd.files)) {
          if (f && (String(f.type || '').startsWith('image/') || inferImageMime(f))) {
            imgFiles.push(f);
          }
        }
      }
      if (imgFiles.length > 0) {
        e.preventDefault();
        validateAndAddImageFiles(imgFiles);
      }
    });

    // X5 ②：支持把图片拖进输入框/聊天区
    let dragDepth = 0;
    const dropTarget = $('#main-pane') || composer;
    dropTarget.addEventListener('dragenter', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
        dragDepth += 1;
        composer.classList.add('v32-drop-active');
      }
    });
    dropTarget.addEventListener('dragover', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        composer.classList.add('v32-drop-active');
      }
    });
    dropTarget.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) composer.classList.remove('v32-drop-active');
    });
    dropTarget.addEventListener('drop', (e) => {
      dragDepth = 0;
      composer.classList.remove('v32-drop-active');
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length > 0) {
        e.preventDefault();
        validateAndAddImageFiles(files);
      }
    });

    // 监听 @ 输入与退格删胶囊
    box.addEventListener('input', () => {
      box.style.height = '40px';
      box.style.height = Math.min(140, Math.max(40, box.scrollHeight)) + 'px';
      if (box.value.endsWith('@') && (box.value.length === 1 || /\s@$/.test(box.value))) {
        openAtMentionPopover(box);
      }
      updateSendDisabled();
    });
    const origOnclick = sendBtn.onclick;
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && box.value === '' && atMentions.length > 0) {
        atMentions.pop();
        renderAtChips();
      }
      // 拦截 Enter：项目经理私聊走私聊；项目主群无 @成员 时默认由项目经理接话并出卡在主群；@成员 / 成员私聊带图时先落盘再发
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        if (collectDmSend()) { e.preventDefault(); e.stopImmediatePropagation(); return; }
        if (activeView === 'leader') {
          e.preventDefault();
          e.stopImmediatePropagation();
          submitInLeaderDm();
          return;
        }
        if (shouldRouteMainGroupToLeader()) {
          e.preventDefault();
          e.stopImmediatePropagation();
          submitInMainGroupToLeader();
          return;
        }
        if (pendingImages.length > 0) {
          e.preventDefault();
          e.stopImmediatePropagation();
          sendWithImagesViaNativeFlow(() => {
            if (typeof origOnclick === 'function') return origOnclick.call(sendBtn);
          });
          return;
        }
        applyAtMentionsToBox();
      }
    }, true);

    // 包装 send.onclick：支持项目经理私聊、主群需求默认给项目经理、@成员 / 成员私聊带图落盘发送
    sendBtn.onclick = function (e) {
      if (collectDmSend()) return;
      if (activeView === 'leader') {
        if (e) e.preventDefault();
        submitInLeaderDm();
        return;
      }
      if (shouldRouteMainGroupToLeader()) {
        if (e) e.preventDefault();
        submitInMainGroupToLeader();
        return;
      }
      if (pendingImages.length > 0) {
        if (e) e.preventDefault();
        const args = arguments;
        return sendWithImagesViaNativeFlow(() => {
          if (typeof origOnclick === 'function') return origOnclick.apply(sendBtn, args);
        });
      }
      applyAtMentionsToBox();
      if (typeof origOnclick === 'function') return origOnclick.apply(this, arguments);
    };
  }

  function hasExplicitAtMention(rawText) {
    if (atMentions.length > 0) return true;
    return /(?:^|[^a-z0-9._%+-])@[a-z0-9_\u4e00-\u9fff-]/i.test(String(rawText || ''));
  }

  function shouldRouteMainGroupToLeader() {
    const isProj = safe(() => currentSpaceId) !== 'casual';
    const isGroupSel = safe(() => selection) === 'group';
    if (!isProj || activeView !== 'chat' || !isGroupSel) return false;
    const box = $('#box');
    const raw = box ? box.value : '';
    if (!raw.trim() && pendingImages.length === 0) return false;
    return !hasExplicitAtMention(raw);
  }

  async function submitInMainGroupToLeader() {
    const box = $('#box');
    const txt = getComposedText().trim();
    if (!txt && pendingImages.length === 0) return;
    const saved = await flushPendingImagesToDisk();
    if (!saved.ok) return;
    clearAtChips();
    if (box) {
      box.value = '';
      box.style.height = '40px';
    }
    if (window.UiLeaderInline) {
      await window.UiLeaderInline.sendToLeader(txt, 'discuss', {
        sourceView: 'main',
        ...(saved.paths.length > 0 ? { images: saved.paths, attachments: saved.attachments } : {}),
      });
    }
    refreshAll();
  }

  function addAtMention(id, displayLabel) {
    if (id && safe(() => currentSpaceId) !== 'casual') {
      window.api?.spaceAdmitMembers?.({ spaceId: safe(() => currentSpaceId), memberIds: [id] })?.catch(() => {});
    }
    if (atMentions.some((m) => m.id === id)) return;
    atMentions.push({ id, label: displayLabel || safe(() => label(id)) || id });
    renderAtChips();
    updateComposerHint();
  }

  function clearAtChips() {
    atMentions = [];
    renderAtChips();
  }

  function renderAtChips() {
    if (!elAtChips) return;
    elAtChips.textContent = '';
    atMentions.forEach((m, idx) => {
      const chip = document.createElement('span');
      chip.className = 'v32-at-pill';
      chip.dataset.atId = m.id;
      chip.textContent = '@' + m.label;
      const x = document.createElement('span');
      x.className = 'v32-at-x';
      x.textContent = '×';
      chip.appendChild(x);
      chip.title = '点击移除 @' + m.label;
      chip.addEventListener('click', () => {
        atMentions.splice(idx, 1);
        renderAtChips();
        updateComposerHint();
      });
      elAtChips.appendChild(chip);
    });
  }

  function getComposedText() {
    const box = $('#box');
    const raw = box ? box.value : '';
    if (!atMentions.length) return raw;
    const prefix = atMentions.map((m) => '@' + m.label).join(' ') + ' ';
    return prefix + raw;
  }

  function applyAtMentionsToBox() {
    if (!atMentions.length) return;
    const box = $('#box');
    if (!box) return;
    const prefix = atMentions.map((m) => '@' + m.label).join(' ') + ' ';
    if (!box.value.startsWith(prefix)) {
      box.value = prefix + box.value;
    }
    clearAtChips();
  }

  async function submitInLeaderDm() {
    const box = $('#box');
    const txt = getComposedText().trim();
    if (!txt && pendingImages.length === 0) return;
    const saved = await flushPendingImagesToDisk();
    if (!saved.ok) return;
    clearAtChips();
    if (box) {
      box.value = '';
      box.style.height = '40px';
    }
    if (window.UiLeaderInline) {
      await window.UiLeaderInline.sendToLeader(txt, 'discuss', {
        sourceView: 'leader',
        ...(saved.paths.length > 0 ? { images: saved.paths, attachments: saved.attachments } : {}),
      });
    }
    refreshAll();
  }

  // ── 视图切换（主群 / 单聊 / 负责人私聊 / 内嵌 3D 办公室） ──────────
  function getRoundtableSessions(spaceIdOverride) {
    const sid = spaceIdOverride || safe(() => currentSpaceId) || 'casual';
    if (!Array.isArray(roundtableStore[sid])) roundtableStore[sid] = [];
    const leaderSum = window.UiLeaderInline ? window.UiLeaderInline.getSummary() : null;
    const state = leaderSum?.state?.spaceId === sid ? leaderSum.state : null;
    const savedMeeting = state?.project?.roundtable || state?.clarifyState?.roundtable;
    if (savedMeeting && savedMeeting.topic && !roundtableStore[sid].some((s) => s.topic === savedMeeting.topic)) {
      const entries = [];
      if (savedMeeting.conclusion) {
        entries.push({
          phase: 'leader_decide',
          speakerId: leaderSum?.leaderProviderId || 'deepseek',
          text: `${savedMeeting.conclusion}${savedMeeting.reason ? '\n\n' + savedMeeting.reason : ''}`,
        });
      }
      if (savedMeeting.checker && savedMeeting.check && savedMeeting.check.reason) {
        entries.push({
          phase: 'reproduce',
          speakerId: savedMeeting.checker,
          text: `${savedMeeting.check.answer || ''}\n${savedMeeting.check.reason}`.trim(),
        });
      }
      roundtableStore[sid].push({
        id: 'rt_saved_' + Date.now().toString(36),
        topic: savedMeeting.topic,
        participants: [],
        status: 'verified',
        createdAt: Date.now(),
        entries,
      });
      saveRoundtableStore();
    }
    return roundtableStore[sid];
  }

  function handleRoundtableEvent(ev) {
    if (!ev || typeof ev.type !== 'string' || !ev.type.startsWith('roundtable:')) return;
    const sid = ev.spaceId || safe(() => currentSpaceId) || 'casual';
    if (!Array.isArray(roundtableStore[sid])) roundtableStore[sid] = [];
    const list = roundtableStore[sid];
    const rtId = ev.roundtableId || 'rt_live';
    let session = list.find((s) => s.id === rtId);
    if (ev.type === 'roundtable:start') {
      if (!session) {
        session = {
          id: rtId,
          topic: ev.topic || '圆桌讨论',
          participants: Array.isArray(ev.participants) ? ev.participants : [],
          status: 'running',
          currentPhase: 'blind_draft',
          createdAt: Date.now(),
          entries: [],
        };
        list.push(session);
      }
      session.participants = Array.isArray(ev.participants) ? ev.participants : [];
    } else if (ev.type === 'roundtable:phase') {
      if (!session) {
        session = { id: rtId, topic: '圆桌讨论', participants: [], status: 'running', currentPhase: ev.phase || 'blind_draft', createdAt: Date.now(), entries: [] };
        list.push(session);
      }
      session.currentPhase = ev.phase || session.currentPhase;
    } else if (ev.type === 'roundtable:speak') {
      if (!session) {
        session = { id: rtId, topic: '圆桌讨论', participants: [], status: 'running', currentPhase: 'blind_draft', createdAt: Date.now(), entries: [] };
        list.push(session);
      }
      session.entries.push({
        phase: ev.standalone ? null : session.currentPhase || 'blind_draft',
        speakerId: ev.speakerId || 'deepseek',
        text: ev.summary || ev.text || '',
        createdAt: Date.now(),
      });
    } else if (ev.type === 'roundtable:end') {
      if (session) session.status = ev.status || 'done';
    }
    saveRoundtableStore();
    if (activeView === 'roundtable' && sid === safe(() => currentSpaceId)) renderRoundtableView();
  }

  function renderRoundtableView() {
    if (!elRoundtableList) return;
    const sessions = getRoundtableSessions();
    elRoundtableList.textContent = '';
    if (!sessions.length) {
      const empty = document.createElement('div');
      empty.className = 'v32-rt-empty';
      empty.textContent = '遇到拿不准的事，几家 AI 在这商量。';
      elRoundtableList.appendChild(empty);
      return;
    }
    const leaderSum = window.UiLeaderInline ? window.UiLeaderInline.getSummary() : null;
    const leaderId = (leaderSum && leaderSum.leaderProviderId) || 'deepseek';

    sessions.forEach((sess) => {
      const sec = document.createElement('section');
      sec.className = 'v32-rt-session';
      sec.dataset.roundtableId = sess.id;

      const head = document.createElement('div');
      head.className = 'v32-rt-topic';
      const title = document.createElement('div');
      title.className = 'v32-rt-topic-title';
      title.textContent = sess.topic || '圆桌讨论';
      const st = document.createElement('span');
      st.className = 'v32-rt-status';
      st.textContent = ({ verified: '已验证', running: '进行中', failed: '未完成' })[sess.status] || '已结束';
      head.append(title, st);
      sec.appendChild(head);

      let lastPhase = null;
      (sess.entries || []).forEach((ent) => {
        if (ent.phase && ent.phase !== lastPhase) {
          lastPhase = ent.phase;
          const stg = document.createElement('div');
          stg.className = 'v32-rt-stage';
          stg.textContent = ROUNDTABLE_PHASE_LABELS[ent.phase] || ent.phase;
          sec.appendChild(stg);
        }
        const row = document.createElement('div');
        row.className = 'v32-rt-bubble';
        const av = makeLogoAvatar(ent.speakerId || 'deepseek', 28);
        av.classList.add('avatar-sm');
        if (ent.speakerId === 'user') av.textContent = '你';
        if (ent.speakerId === 'system') av.textContent = '系';
        const content = document.createElement('div');
        content.className = 'v32-rt-bubble-content';
        const who = document.createElement('div');
        who.className = 'single-author';
        const nm = document.createElement('span');
        nm.textContent = ({ user: '你', system: '系统' })[ent.speakerId] || safe(() => label(ent.speakerId)) || ent.speakerId || 'AI';
        who.appendChild(nm);
        if (ent.speakerId === leaderId) {
          const role = document.createElement('span');
          role.className = 'group-badge';
          role.textContent = '项目经理';
          who.appendChild(role);
        }
        const body = document.createElement('div');
        body.className = ent.speakerId === 'user' ? 'msg user' : 'msg ai';
        content.append(who, body);
        formatMessageBody(body, ent.text || '', { toggleHost: content, forceFold: true });
        row.append(av, content);
        sec.appendChild(row);
      });
      elRoundtableList.appendChild(sec);
    });
    elRoundtableList.scrollTop = elRoundtableList.scrollHeight;
  }

  async function submitRoundtableQuestion(overrideText) {
    const q = String(overrideText != null ? overrideText : (elRoundtableInput ? elRoundtableInput.value : '')).trim();
    const spaceId = safe(() => currentSpaceId);
    if (!q || !spaceId || spaceId === 'casual' || roundtablePending.has(spaceId)) return false;
    if (elRoundtableInput && overrideText == null) elRoundtableInput.value = '';
    const roundtableId = window.crypto.randomUUID();
    getRoundtableSessions(spaceId).push({
      id: roundtableId,
      topic: '圆桌讨论',
      status: 'running',
      createdAt: Date.now(),
      entries: [{ speakerId: 'user', text: q }],
    });
    saveRoundtableStore();
    roundtablePending.add(spaceId);
    renderRoundtableView();
    try {
      const selectionRevision = safe(() => currentSelectionRevision);
      const result = await window.api.roundtableSend({ scope: { spaceId, selectionRevision }, text: q, roundtableId });
      if (!result?.ok) throw new Error(result?.detail || '圆桌暂时无法发起，请稍后再试。');
      return true;
    } catch (error) {
      const event = { spaceId, roundtableId, standalone: true };
      handleRoundtableEvent({ ...event, type: 'roundtable:speak', speakerId: 'system', text: error.message });
      handleRoundtableEvent({ ...event, type: 'roundtable:end', status: 'failed' });
      return false;
    } finally {
      roundtablePending.delete(spaceId);
      if (activeView === 'roundtable') renderRoundtableView();
    }
  }

  function enterRoundtableView() {
    closePopover();
    activeView = 'roundtable';
    syncViewVisibility();
    renderRoundtableView();
    refreshAll();
    if (elRoundtableInput) elRoundtableInput.focus();
  }

  function syncViewVisibility() {
    const log = $('#log');
    const groupLog = $('#group-log');
    const leaderLog = $('#leader-log');
    const collabPanel = $('#member-collab-panel');
    const isOffice = activeView === 'office';
    const isRoundtable = activeView === 'roundtable';
    document.body.classList.toggle('v32-office-active', isOffice);
    document.body.classList.toggle('v32-roundtable-active', isRoundtable);
    if (elOfficePane) {
      elOfficePane.classList.toggle('active', isOffice);
    }
    if (elRoundtablePane) {
      elRoundtablePane.classList.toggle('active', isRoundtable);
    }
    if (elOfficeFrame && elOfficeFrame.contentWindow) {
      try {
        elOfficeFrame.contentWindow.postMessage({ __office3dControl: true, paused: !isOffice }, '*');
      } catch (_) {}
    }

    if (isOffice || isRoundtable) {
      if (log) log.style.display = 'none';
      if (groupLog) groupLog.style.display = 'none';
      if (leaderLog) leaderLog.style.display = 'none';
      if (collabPanel) collabPanel.classList.add('v32-panel-empty');
    } else if (activeView === 'leader') {
      if (log) log.style.display = 'none';
      if (groupLog) groupLog.style.display = 'none';
      if (leaderLog) leaderLog.style.display = 'flex';
      if (collabPanel) collabPanel.classList.add('v32-panel-empty');
    } else {
      if (leaderLog) leaderLog.style.display = 'none';
      const isGroup = safe(() => selection) === 'group';
      if (log) log.style.display = isGroup ? 'none' : 'flex';
      if (groupLog) groupLog.style.display = isGroup ? 'flex' : 'none';
      syncCollabPanelEmptyState();
    }
  }

  function enterOfficeView() {
    if (appSettings.officeEnabled === false) {
      flashComposerHint('3D 办公室已关闭，可在设置 → 外观与边栏开启', 2800);
      return;
    }
    closePopover();
    activeView = 'office';
    if (elOfficeFrame && !elOfficeFrame.dataset.loaded) {
      elOfficeFrame.src = './ui/office3d/index.html?embedded=1';
      elOfficeFrame.dataset.loaded = '1';
    }
    syncViewVisibility();
    refreshAll();
  }

  function syncCollabPanelEmptyState() {
    const panel = $('#member-collab-panel');
    if (!panel) return;
    const isProjGroup = safe(() => currentSpaceId) !== 'casual' && safe(() => selection) === 'group' && activeView !== 'leader';
    if (!isProjGroup) {
      panel.classList.add('v32-panel-empty');
      return;
    }
    const cardIds = [
      'member-independent-card',
      'member-rolesplit-card', 'member-publish-lock-box', 'member-confirm-card',
      'member-candidate-select-box', 'member-answer-box', 'member-evidence-box',
    ];
    const hasVisibleCard = cardIds.some((id) => {
      const el = document.getElementById(id);
      return el && el.style.display !== 'none' && getComputedStyle(el).display !== 'none';
    });
    const bubbles = $('#member-bubbles-list');
    const hasBubbles = bubbles && bubbles.childElementCount > 0;
    const status = $('#member-collab-status');
    const hasStatus = status && status.textContent.trim().length > 0;
    panel.classList.toggle('v32-panel-empty', !(hasVisibleCard || hasBubbles || hasStatus));
  }

  function enterLeaderDm() {
    activeView = 'leader';
    closePopover();
    syncViewVisibility();
    if (window.UiLeaderInline) window.UiLeaderInline.loadLeaderState();
    refreshAll();
    const box = $('#box');
    if (box && typeof box.focus === 'function') {
      try { box.focus(); } catch (_) {}
    }
  }

  function enterMainGroup() {
    activeView = 'chat';
    const isCasual = safe(() => currentSpaceId) === 'casual';
    const btn = $('.mode-btn[data-provider="' + (isCasual ? 'auto' : 'group') + '"]');
    if (btn) btn.click();
    syncViewVisibility();
    refreshAll();
  }

  function renderAllAiRow() {
    if (!elAllAiBar || !elGlobalDrawer) return;
    const entries = orderedGlobalEntries();
    const pins = readPins();
    const inCasual = safe(() => currentSpaceId) === 'casual';
    const sel = safe(() => selection);
    elAllAiBar.textContent = '';
    for (const entry of entries.slice(0, 5)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'v32-av-btn';
      btn.dataset.gai = entry.id;
      btn.title = entry.label + ' 私聊';
      btn.appendChild(makeLogoAvatar(entry.id, 20));
      btn.addEventListener('click', event => {
        event.stopPropagation();
        openGlobalDm(entry.id);
      });
      elAllAiBar.appendChild(btn);
    }

    elGlobalDrawer.textContent = '';
    for (const { id, availability, isCustom, label: displayLabel } of entries) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'v32-row' + (inCasual && activeView === 'chat' && sel === id ? ' on' : '');
      row.dataset.gai = id;
      row.dataset.availability = availability;
      if (isCustom) row.dataset.customAi = 'true';
      row.title = '进入私聊（右键' + (pins.includes(id) ? '取消置顶' : '置顶') + '）';
      row.appendChild(makeLogoAvatar(id, 20));
      const name = document.createElement('span');
      name.className = 'v32-row-label';
      name.textContent = displayLabel;
      row.appendChild(name);
      if (pins.includes(id) || isCustom) {
        const tag = document.createElement('span');
        tag.className = 'v32-tag';
        tag.textContent = pins.includes(id) ? '置顶' : '自定义';
        row.appendChild(tag);
      }
      const dot = document.createElement('span');
      dot.className = 'v32-status-dot ' + availability;
      row.appendChild(dot);
      row.addEventListener('click', () => openGlobalDm(id));
      row.addEventListener('contextmenu', event => {
        event.preventDefault();
        const cur = readPins();
        writePins(cur.includes(id) ? cur.filter(x => x !== id) : cur.concat(id));
        renderAllAiRow();
      });
      elGlobalDrawer.appendChild(row);
    }

    // C8 ①：若存在无法归属到具体 AI 的旧共用记录，单独展示「旧记录」入口，不丢任何一条消息
    if (safe(() => window.hasLegacySingleMessages)) {
      const sep = document.createElement('div');
      sep.className = 'v32-global-sep';
      elGlobalDrawer.appendChild(sep);

      const legacyRow = document.createElement('button');
      legacyRow.type = 'button';
      legacyRow.className = 'v32-row v32-legacy-row' + (inCasual && activeView === 'chat' && sel === '__legacy__' ? ' on' : '');
      legacyRow.dataset.gai = '__legacy__';
      legacyRow.title = '查看旧共用对话中无法识别发言人的历史消息';
      legacyRow.appendChild(ic(SVG.history));
      const lnm = document.createElement('span');
      lnm.className = 'v32-row-label';
      lnm.textContent = '旧记录';
      legacyRow.appendChild(lnm);
      const ltag = document.createElement('span');
      ltag.className = 'v32-meta';
      ltag.textContent = '只读';
      legacyRow.appendChild(ltag);
      legacyRow.addEventListener('click', () => openGlobalDm('__legacy__'));
      elGlobalDrawer.appendChild(legacyRow);
    }
  }

  // ── 渲染项目树（项目 → 主群 / 圆桌 / 办公室 / 私聊） ──────────────
  function formatTodaySpend() {
    const q = safe(() => quotaSnapshot);
    if (q && typeof q.todaySpendCny === 'number') return formatYuanAmount(q.todaySpendCny);
    if (q && typeof q.todayCost === 'number') return formatYuanAmount(q.todayCost);
    return '¥0.00';
  }

  function activeSpaceOp(spaceId, idx) {
    const item = $('#spaces-list .space-item[data-space-id="' + spaceId + '"]');
    if (!item) return null;
    const btns = $all('.space-op-btn', item);
    return btns[idx] || null;
  }

  function chooseNewProjectLeader(options) {
    if (document.getElementById('v32-new-project-leader')?.open) return Promise.resolve(null);
    const dialog = document.createElement('dialog');
    dialog.id = 'v32-new-project-leader';
    dialog.className = 'v32-project-dialog';
    dialog.setAttribute('aria-labelledby', 'v32-new-project-title');
    const form = document.createElement('form');
    form.method = 'dialog';
    const title = document.createElement('h2');
    title.id = 'v32-new-project-title';
    title.textContent = '选择项目经理';
    const select = document.createElement('select');
    select.setAttribute('aria-label', '项目经理');
    for (const option of options.filter(item => item.value !== 'auto' && !item.disabled)) {
      select.add(new Option(option.label, option.value));
    }
    if (Array.from(select.options).some(option => option.value === 'deepseek')) select.value = 'deepseek';
    const actions = document.createElement('div');
    actions.className = 'v32-pa';
    for (const [value, label] of [['cancel', '取消'], ['continue', '选择文件夹']]) {
      const button = document.createElement('button');
      button.className = value === 'continue' ? 'v32-btn pri' : 'v32-btn';
      button.value = value;
      button.textContent = label;
      if (value === 'continue' && !select.options.length) {
        button.type = 'button';
        button.textContent = '去设置';
        button.addEventListener('click', () => {
          dialog.close('cancel');
          openSettingsModal('acc');
        });
      }
      actions.appendChild(button);
    }
    form.append(title);
    if (select.options.length) form.appendChild(select);
    form.appendChild(actions);
    dialog.appendChild(form);
    document.body.appendChild(dialog);
    return new Promise(resolve => {
      dialog.addEventListener('close', () => {
        resolve(dialog.returnValue === 'continue' ? select.value : null);
        dialog.remove();
      }, { once: true });
      dialog.showModal();
    });
  }

  function renderProjectTree() {
    if (!elSideGrow) return;
    const spaces = safe(() => spacesData) || [];
    const curId = safe(() => currentSpaceId) || 'casual';
    const sel = safe(() => selection) || 'auto';
    const status = safe(() => providerStatus) || [];
    const leaderSum = window.UiLeaderInline ? window.UiLeaderInline.getSummary() : { leaderProviderId: 'openai', pendingCount: 0, latestPreview: '' };
    const tierShort = (TIER_LABELS[currentTier] || '均衡档').replace('档', '');

    elSideGrow.textContent = '';

    // 区块头：项目 +
    const sec = document.createElement('div');
    sec.className = 'v32-sec';
    sec.textContent = '项目';
    const sp = document.createElement('span');
    sp.className = 'v32-sp';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.id = 'v32-add-project';
    addBtn.className = 'v32-ib';
    addBtn.style.width = '22px';
    addBtn.style.height = '22px';
    addBtn.title = '新建项目';
    addBtn.setAttribute('aria-label', '新建项目');
    addBtn.appendChild(ic(SVG.plus));
    addBtn.addEventListener('click', () => {
      const orig = $('#space-create-btn');
      if (orig) orig.click();
    });
    sec.append(sp, addBtn);
    elSideGrow.appendChild(sec);

    // X10 #37：左栏展示闲聊历史对话，点按可回到旧对话
    const casualHist = readCasualHistory();
    if (casualHist.length > 0) {
      const hSec = document.createElement('div');
      hSec.className = 'v32-sub';
      hSec.textContent = '历史对话';
      elSideGrow.appendChild(hSec);
      casualHist.slice(0, 6).forEach((item) => {
        const hRow = document.createElement('button');
        hRow.type = 'button';
        hRow.className = 'v32-row' + (activeCasualHistoryId === item.id ? ' on' : '');
        hRow.dataset.casualHistoryId = item.id;
        const lbl = document.createElement('span');
        lbl.className = 'v32-row-label';
        lbl.textContent = item.title || '历史对话';
        hRow.appendChild(lbl);
        hRow.addEventListener('click', () => openCasualHistoryItem(item.id));
        elSideGrow.appendChild(hRow);
      });
    }

    const projectSpaces = spaces.filter((s) => !s.isCasual);
    const casualSpace = spaces.find((s) => s.isCasual);

    // 若没有任何项目，给出轻量引导项；若在闲聊空间也允许点进闲聊
    if (!projectSpaces.length && casualSpace) {
      const cRow = document.createElement('button');
      cRow.type = 'button';
      cRow.className = 'v32-row' + (curId === casualSpace.spaceId && activeView === 'chat' ? ' on' : '');
      cRow.dataset.spaceId = casualSpace.spaceId;
      cRow.appendChild(ic(SVG.hash));
      const lbl = document.createElement('span');
      lbl.className = 'v32-row-label';
      lbl.textContent = '闲聊';
      cRow.appendChild(lbl);
      cRow.addEventListener('click', () => enterMainGroup());
      elSideGrow.appendChild(cRow);

      // 闲聊下也直接展示成员私聊，方便一步点开
      const sub = document.createElement('div');
      sub.className = 'v32-sub';
      sub.textContent = '私聊';
      elSideGrow.appendChild(sub);
      renderMemberDmRows(elSideGrow, status, sel, null, true);
    }

    // 渲染所有真实项目
    projectSpaces.forEach((space, idx) => {
      const isCur = space.spaceId === curId;
      const pRow = document.createElement('div');
      pRow.className = 'v32-row v32-proj-row';
      pRow.dataset.spaceId = space.spaceId;
      if (idx > 0 && projectSpaces[idx - 1].spaceId === curId) pRow.style.marginTop = '6px';
      pRow.appendChild(ic(isCur ? SVG.folderOpen : SVG.folderClosed));

      const lbl = document.createElement('span');
      lbl.className = 'v32-row-label';
      lbl.textContent = space.name || '未命名项目';
      lbl.title = (space.binding && space.binding.displayPath) || space.name || '';
      pRow.appendChild(lbl);

      // X10 #32：花费只在左下角卡片显示，项目行不再重复

      // C8 ⑦：项目行改名 / 归档改为线性 SVG 图标，悬停显示文字提示
      const ops = document.createElement('span');
      ops.className = 'v32-proj-ops';
      const renBtn = document.createElement('button');
      renBtn.type = 'button';
      renBtn.className = 'v32-proj-op v32-icon-op';
      renBtn.title = '改名';
      renBtn.setAttribute('aria-label', '改名');
      renBtn.appendChild(ic(SVG.pencil));
      renBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const b = activeSpaceOp(space.spaceId, 0);
        if (b) b.click();
      });
      const arcBtn = document.createElement('button');
      arcBtn.type = 'button';
      arcBtn.className = 'v32-proj-op v32-icon-op';
      arcBtn.title = '归档';
      arcBtn.setAttribute('aria-label', '归档');
      arcBtn.appendChild(ic(SVG.archive));
      arcBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const b = activeSpaceOp(space.spaceId, 1);
        if (b) b.click();
      });
      ops.append(renBtn, arcBtn);
      pRow.appendChild(ops);

      pRow.addEventListener('click', () => {
        if (isCur) {
          enterMainGroup();
        } else {
          activeView = 'chat';
          safe(() => window.api.spaceSelect({ spaceId: space.spaceId }));
        }
      });
      elSideGrow.appendChild(pRow);

      // 当前项目展开子频道 + 私聊
      if (isCur) {
        // # 主群
        const mainCh = document.createElement('button');
        mainCh.type = 'button';
        mainCh.className = 'v32-row v32-kid' + (activeView === 'chat' && (sel === 'group' || sel === 'auto') ? ' on' : '');
        mainCh.id = 'v32-ch-main';
        mainCh.appendChild(ic(SVG.hash));
        const mLbl = document.createElement('span');
        mLbl.className = 'v32-row-label';
        mLbl.textContent = '主群';
        mainCh.appendChild(mLbl);
        if (leaderSum.pendingCount > 0) {
          const badge = document.createElement('span');
          badge.className = 'v32-badge';
          badge.textContent = leaderSum.pendingCount + ' 待批';
          mainCh.appendChild(badge);
        }
        mainCh.addEventListener('click', () => enterMainGroup());
        elSideGrow.appendChild(mainCh);

        // 圆桌（可由设置页 roundtableEnabled 开关控制显隐）
        if (appSettings.roundtableEnabled !== false) {
          const rtCh = document.createElement('button');
          rtCh.type = 'button';
          rtCh.className = 'v32-row v32-kid' + (activeView === 'roundtable' ? ' on' : '');
          rtCh.id = 'v32-ch-roundtable';
          rtCh.appendChild(ic(SVG.roundtable));
          const rtLbl = document.createElement('span');
          rtLbl.className = 'v32-row-label';
          rtLbl.textContent = '圆桌';
          rtCh.appendChild(rtLbl);
          rtCh.addEventListener('click', () => enterRoundtableView());
          elSideGrow.appendChild(rtCh);
        }

        // 办公室（C5/C7：内嵌主窗口右侧打开，左栏随时切回主群）
        if (appSettings.officeEnabled !== false) {
          const offCh = document.createElement('button');
          offCh.type = 'button';
          offCh.className = 'v32-row v32-kid' + (activeView === 'office' ? ' on' : '');
          offCh.id = 'v32-ch-office';
          offCh.appendChild(ic(SVG.office));
          const offLbl = document.createElement('span');
          offLbl.className = 'v32-row-label';
          offLbl.textContent = '办公室';
          offCh.appendChild(offLbl);
          offCh.addEventListener('click', () => {
            enterOfficeView();
          });
          elSideGrow.appendChild(offCh);
        }

        // 私聊子标题 + 成员列表（首位为内嵌负责人）
        const sub = document.createElement('div');
        sub.className = 'v32-sub';
        sub.textContent = '私聊';
        elSideGrow.appendChild(sub);

        renderMemberDmRows(elSideGrow, status, sel, leaderSum, false);
      }
    });

    // 已归档项目（有归档时才出现）
    const origArchived = $('#spaces-archived-list');
    const origWrap = $('#spaces-archived-wrap');
    if (origWrap && origWrap.style.display !== 'none' && origArchived && origArchived.childElementCount > 0) {
      const arcBlock = document.createElement('div');
      arcBlock.className = 'v32-archived-block';
      const tog = document.createElement('button');
      tog.type = 'button';
      tog.className = 'v32-archived-toggle';
      tog.textContent = (archivedOpen ? '▾ ' : '▸ ') + ($('#spaces-archived-toggle') ? $('#spaces-archived-toggle').textContent : '已归档');
      tog.addEventListener('click', () => {
        archivedOpen = !archivedOpen;
        renderProjectTree();
      });
      arcBlock.appendChild(tog);
      if (archivedOpen) {
        $all('.archived-item', origArchived).forEach((item) => {
          const r = document.createElement('div');
          r.className = 'v32-row';
          r.style.fontSize = '12.5px';
          r.style.color = 'var(--v32-t3)';
          const nm = document.createElement('span');
          nm.className = 'v32-row-label';
          nm.textContent = (item.querySelector('span') && item.querySelector('span').textContent) || '已归档项目';
          const restore = document.createElement('button');
          restore.type = 'button';
          restore.className = 'v32-proj-op v32-icon-op';
          restore.style.marginLeft = 'auto';
          restore.title = '恢复项目';
          restore.setAttribute('aria-label', '恢复项目');
          restore.appendChild(ic(SVG.restore));
          restore.addEventListener('click', (e) => {
            e.stopPropagation();
            const origBtn = item.querySelector('button');
            if (origBtn) origBtn.click();
          });
          r.append(nm, restore);
          arcBlock.appendChild(r);
        });
      }
      elSideGrow.appendChild(arcBlock);
    }
  }

  function renderMemberDmRows(container, status, sel, leaderSum, isCasualOnly) {
    // 1. 项目模式首位：负责人私聊（点开即进内嵌负责人私聊，不再开第二窗口）
    const leaderId = leaderSum ? leaderSum.leaderProviderId : null;
    if (!isCasualOnly && leaderSum && safe(() => providerAvailable(leaderId))) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'v32-row v32-kid2 v32-dm' + (activeView === 'leader' ? ' on' : '');
      row.id = 'v32-dm-leader';
      row.appendChild(makeLogoAvatar(leaderId, 24, false));
      const nm = document.createElement('span');
      nm.className = 'v32-nm';
      const top = document.createElement('span');
      top.className = 'v32-nm-top';
      top.textContent = safe(() => label(leaderId)) || 'GPT';
      const tag = document.createElement('span');
      tag.className = 'v32-tag';
      tag.textContent = '项目经理';
      top.appendChild(tag);
      const info = document.createElement('span');
      info.className = 'v32-dm-card-info v32-icon-op';
      info.dataset.roleCard = leaderId;
      info.title = '查看角色身份卡';
      info.setAttribute('aria-label', '查看角色身份卡');
      info.appendChild(ic(SVG.idCard));
      info.addEventListener('click', (e) => {
        e.stopPropagation();
        openMemberRoleCard(leaderId, 'leader');
      });
      top.appendChild(info);
      const sm = document.createElement('small');
      const preview = leaderSum.latestPreview || '';
      sm.textContent = preview === '谈需求、出计划、看进度' || preview === '谈需求、出计划' ? '' : preview;
      if (sm.textContent) nm.append(top, sm);
      else nm.append(top);
      row.appendChild(nm);
      row.addEventListener('click', () => enterLeaderDm());
      container.appendChild(row);
    }

    // 2. 其他成员私聊（按项目隔离）
    const speakingIds = safe(() => getSpeakingProviderIds()) || new Set();
    const assignments = leaderSum?.state?.project?.roleCards || {};
    const meta = safe(() => currentSpaceMeta());
    const order = isCasualOnly
      ? [...new Set(['gemini', 'deepseek', 'openai', 'kimi', 'doubao', ...Object.keys(assignments)])]
      : meta?.memberIds || [];
    order.forEach((id) => {
      if (!isCasualOnly && (id === leaderId || id === 'zhipu')) return;
      const memberRole = ['writer', 'tester', 'reviewer'].find(role => assignments[id]?.[role]);
      const st = status.find((p) => p.id === id);
      const av = st ? st.availability : 'unavailable';
      if (av !== 'ready' && av !== 'unknown') return;
      const isSpeaking = speakingIds.has(id);
      const isSelected = activeView === 'chat' && sel === id;

      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'v32-row v32-kid2 v32-dm' + (isSelected ? ' on' : '') + (isSpeaking ? ' speaking' : '');
      row.dataset.dmMember = id;
      row.appendChild(makeLogoAvatar(id, 24));

      const nm = document.createElement('span');
      nm.className = 'v32-nm';
      const top = document.createElement('span');
      top.className = 'v32-nm-top';
      top.textContent = safe(() => label(id)) || id;
      const info = document.createElement('span');
      info.className = 'v32-dm-card-info v32-icon-op';
      info.dataset.roleCard = id;
      info.title = '查看角色身份卡';
      info.setAttribute('aria-label', '查看角色身份卡');
      info.appendChild(ic(SVG.idCard));
      info.addEventListener('click', (e) => {
        e.stopPropagation();
        openMemberRoleCard(id, memberRole || 'writer');
      });
      top.appendChild(info);
      const subText = isSpeaking ? '发言中…' : '';
      if (subText) {
        const sm = document.createElement('small');
        sm.textContent = subText;
        nm.append(top, sm);
      } else {
        nm.append(top);
      }
      row.appendChild(nm);

      row.addEventListener('click', () => clickMember(id));
      container.appendChild(row);
    });

    // 3. 若有就绪的智谱复核，显示复核成员行（点它即在输入框填入 @智谱 GLM）
    const revs = safe(() => cliReviewerStatus) || [];
    const zhipu = revs.find((r) => r.id === 'zhipu');
    if (!isCasualOnly && zhipu?.availability === 'ready' && leaderId !== 'zhipu' && order.includes('zhipu')) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'v32-row v32-kid2 v32-dm';
      row.dataset.dmMember = 'zhipu';
      row.appendChild(makeLogoAvatar('zhipu', 24));
      const nm = document.createElement('span');
      nm.className = 'v32-nm';
      const top = document.createElement('span');
      top.className = 'v32-nm-top';
      top.textContent = '智谱 GLM';
      nm.append(top);
      row.appendChild(nm);
      row.addEventListener('click', () => {
        enterMainGroup();
        addAtMention('zhipu', '智谱 GLM');
        const box = $('#box');
        if (box) box.focus();
      });
      container.appendChild(row);
    }
  }

  // ── 渲染底部额度卡 ───────────────────────────────────────────────
  function renderQuotaCard() {
    if (!elQuotaHead || !elQuotaBody) return;
    const q = safe(() => quotaSnapshot) || {};
    const spend = formatTodaySpend();
    const tierName = TIER_LABELS[currentTier] || '均衡档';

    elQuotaHead.innerHTML = `<span>今天花了 <b>${spend}</b></span><span class="v32-muted">${tierName}</span><span class="v32-sp"></span>`;
    elQuotaHead.appendChild(ic(SVG.chevDown));

    const providers = (q && q.providers) || {};
    const ds = providers.deepseek || {};
    const codex = providers.openai || providers.codex || {};
    const dsBal = ds.balanceText || (typeof ds.balanceCny === 'number' ? '¥' + ds.balanceCny.toFixed(2) : (ds.summary || '待查询'));
    const c5h = typeof codex.fiveHourRemainingPct === 'number' ? codex.fiveHourRemainingPct : null;
    const cWk = typeof codex.weeklyRemainingPct === 'number' ? codex.weeklyRemainingPct : null;
    const monthUsed = typeof q.monthSpendCny === 'number' ? q.monthSpendCny : 0;
    const monthUsedText = formatYuanAmount(monthUsed);
    const monthCap = typeof q.monthLimitCny === 'number'
      ? q.monthLimitCny
      : (Number.isFinite(appSettings.budgetMonthlyCny) ? appSettings.budgetMonthlyCny : 30);
    const monthPct = Math.min(100, Math.round((monthUsed / Math.max(1, monthCap)) * 100));

    elQuotaBody.innerHTML =
      `<div class="v32-qr"><span>本月上限 ¥${monthCap}</span><b>已用 ${monthUsedText}</b></div>` +
      `<div class="v32-bar"><i style="width:${monthPct}%"></i></div>` +
      `<div class="v32-qr" style="margin-top:6px"><span>DeepSeek 余额</span><b>${dsBal}</b></div>` +
      (c5h !== null
        ? `<div class="v32-qr"><span>Codex 5 小时</span><b>剩 ${c5h}%</b></div><div class="v32-bar"><i style="width:${c5h}%"></i></div>`
        : `<div class="v32-qr"><span>Codex 额度</span><b>${codex.summary || '本地检测'}</b></div>`) +
      (cWk !== null
        ? `<div class="v32-qr" style="margin-top:4px"><span>Codex 每周</span><b>剩 ${cWk}%</b></div><div class="v32-bar"><i style="width:${cWk}%"></i></div>`
        : '') +
      `<div class="v32-qr" style="margin-top:4px"><span>Kimi / 豆包 / 智谱</span><b class="v32-muted" style="font-weight:400">本地估算</b></div>`;

    const actRow = document.createElement('div');
    actRow.className = 'v32-q-actions';
    const recheckBtn = document.createElement('button');
    recheckBtn.type = 'button';
    recheckBtn.className = 'v32-q-btn';
    recheckBtn.textContent = '刷新额度';
    recheckBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const orig = $('#recheck');
      if (orig) orig.click();
    });
    actRow.appendChild(recheckBtn);
    elQuotaBody.appendChild(actRow);
  }

  // ── 渲染极简顶栏 ─────────────────────────────────────────────────
  function renderHeader() {
    if (!elHdTtl) return;
    const curId = safe(() => currentSpaceId) || 'casual';
    const sel = safe(() => selection) || 'auto';
    const leaderSum = window.UiLeaderInline ? window.UiLeaderInline.getSummary() : { leaderProviderId: 'openai', progress: null, running: false };

    elHdTtl.textContent = '';
    if (activeView === 'office' || activeView === 'roundtable') {
      const isOffice = activeView === 'office';
      elHdTtl.appendChild(ic(isOffice ? SVG.office : SVG.roundtable));
      const nm = document.createElement('span');
      nm.textContent = isOffice ? '办公室' : '圆桌';
      elHdTtl.appendChild(nm);
    } else if (activeView === 'leader') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'v32-ttl-card-btn';
      btn.id = 'v32-hd-member-card-btn';
      btn.title = '查看项目经理的角色身份卡';
      btn.appendChild(makeLogoAvatar(leaderSum.leaderProviderId, 20, false));
      const nm = document.createElement('span');
      nm.textContent = safe(() => label(leaderSum.leaderProviderId)) || 'GPT';
      const tag = document.createElement('span');
      tag.className = 'v32-tag';
      tag.textContent = '项目经理';
      btn.append(nm, tag);
      btn.addEventListener('click', () => openMemberRoleCard(leaderSum.leaderProviderId, 'leader'));
      elHdTtl.appendChild(btn);
    } else if (sel === '__legacy__') {
      elHdTtl.appendChild(ic(SVG.history));
      const nm = document.createElement('span');
      nm.textContent = '旧记录';
      elHdTtl.appendChild(nm);
    } else if (sel !== 'group' && sel !== 'auto') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'v32-ttl-card-btn';
      btn.id = 'v32-hd-member-card-btn';
      btn.title = '点击查看该成员的角色身份卡';
      btn.appendChild(makeLogoAvatar(sel, 20, false));
      const nm = document.createElement('span');
      nm.textContent = safe(() => label(sel)) || sel;
      btn.appendChild(nm);
      btn.addEventListener('click', () => openMemberRoleCard(sel));
      elHdTtl.appendChild(btn);
    } else {
      elHdTtl.appendChild(ic(SVG.hash));
      const nm = document.createElement('span');
      nm.textContent = curId === 'casual' ? '闲聊' : '主群';
      elHdTtl.appendChild(nm);
    }

    const memberDm = curId !== 'casual' && activeView === 'chat' && sel !== 'group' && sel !== 'auto';
    if (elEscalateBtn) elEscalateBtn.classList.toggle('show', memberDm);
    if (elPlanBtn) elPlanBtn.hidden = memberDm || (activeView !== 'leader' && sel !== 'group');

    // 步骤点 + 第 x/y 步
    const prog = leaderSum.progress;
    elHdSteps.textContent = '';
    if (prog && curId !== 'casual') {
      const bars = Math.min(6, Math.max(2, prog.total));
      const filled = Math.min(bars, Math.max(0, prog.done));
      for (let i = 0; i < bars; i++) {
        const dot = document.createElement('i');
        if (i < filled) dot.className = 'd';
        elHdSteps.appendChild(dot);
      }
      elHdSteps.style.display = 'flex';
      elHdPill.textContent = prog.label;
      elHdPill.style.display = 'inline-block';
    } else {
      elHdSteps.style.display = 'none';
      elHdPill.style.display = 'none';
    }

    // 停止按钮仅在运行中出现
    const running = Boolean(leaderSum.running || safe(() => groupActiveRun) || safe(() => isSending));
    if (elHdStop) elHdStop.classList.toggle('visible', running);
  }

  let hintFlashTimer = null;

  function flashComposerHint(text, durationMs = 2600) {
    if (!elCompHint) return;
    if (hintFlashTimer) { clearTimeout(hintFlashTimer); hintFlashTimer = null; }
    elCompHint.classList.remove('hidden', 'warn');
    setComposerHintWithAction(text, false);
    hintFlashTimer = setTimeout(() => {
      hintFlashTimer = null;
      updateComposerHint();
    }, durationMs);
  }

  function setComposerHintWithAction(text, showSettingsBtn) {
    if (!elCompHint) return;
    elCompHint.textContent = '';
    if (!text) {
      elCompHint.classList.add('hidden');
      return;
    }
    elCompHint.classList.remove('hidden');
    const span = document.createElement('span');
    span.className = 'v32-hint-text';
    span.textContent = text;
    elCompHint.appendChild(span);
    if (showSettingsBtn) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'v32-hint-btn';
      btn.textContent = '去设置';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openSettingsModal('acc');
      });
      elCompHint.appendChild(btn);
    }
  }

  // ── 渲染输入框提示行与模式按钮（C8 #20：去掉多余「由 X 回答，从 X 额度扣」，仅保留警告/临时提示）──
  function updateComposerHint() {
    if (!elCompHint) return;
    if (hintFlashTimer) return;
    const origHint = $('#provider-hint');
    const warnText = origHint ? origHint.textContent.trim() : '';
    const sel = safe(() => selection) || 'auto';
    const anyAvail = safe(() => anyProviderAvailable());

    elCompHint.classList.toggle('warn', Boolean((warnText || anyAvail === false) && activeView !== 'leader'));
    if (warnText) {
      const needsKey = /key|未配置|设置|Codex|账户|可用/i.test(warnText);
      const shortWarn = warnText.includes('.env') || warnText.includes('codex login')
        ? '去设置 → AI 账户贴 key'
        : warnText;
      setComposerHintWithAction(shortWarn, needsKey);
    } else if (anyAvail === false && activeView !== 'leader') {
      setComposerHintWithAction('去设置 → AI 账户贴 key', true);
    } else if (sel === 'group' && activeView !== 'leader') {
      const members = safe(() => getSelectedGroupMembers()) || [];
      if (!members.length) {
        setComposerHintWithAction('去设置 → AI 账户贴 key', true);
      } else {
        setComposerHintWithAction('', false);
      }
    } else {
      setComposerHintWithAction('', false);
    }
  }

  function updateModeButton() {
    const isProj = safe(() => currentSpaceId) !== 'casual';
    const sel = safe(() => selection) || 'auto';
    const isDmView = activeView === 'leader' || (sel !== 'group' && sel !== 'auto');
    // X12 #33：项目经理私聊与成员私聊里隐藏群聊专属选项（选人下拉、档位/协作模式/成员）
    if (elModeBtn) {
      elModeBtn.style.display = isProj || isDmView ? 'none' : '';
    }
    if (elHdMore) {
      elHdMore.style.display = isDmView ? 'none' : '';
    }
    if (!elModeBtn || isProj || isDmView) return;
    const text = sel === 'group' ? '群聊' : '自动';
    elModeBtn.textContent = '';
    elModeBtn.appendChild(document.createTextNode(text));
    elModeBtn.appendChild(ic(SVG.chevDown));
  }

  function updateSendDisabled() {
    const sendBtn = $('#send');
    const box = $('#box');
    if (!sendBtn || !box) return;
    if (activeView === 'leader') {
      const busy = window.UiLeaderInline && window.UiLeaderInline.getSummary().running;
      sendBtn.disabled = Boolean(busy) || (!box.value.trim() && !atMentions.length && !pendingImages.length);
      return;
    }
    if (pendingImages.length > 0 && !safe(() => isSending) && !safe(() => groupActiveRun)) {
      sendBtn.disabled = false;
    }
  }

  // ── 各处浮层菜单（⋯ / + / 自动▾ / 品牌▾ / 设置 / @提及） ─────────
  function openMorePopover(anchor) {
    openPopover(anchor, 'more', (pop) => {
      const curId = safe(() => currentSpaceId) || 'casual';
      const isProj = curId !== 'casual';

      // 档位
      const s1 = document.createElement('div');
      s1.className = 'v32-pop-sec';
      s1.textContent = '质量档位';
      pop.appendChild(s1);
      ['best', 'balanced', 'budget'].forEach((t) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'v32-pop-item' + (currentTier === t ? ' active' : '');
        b.textContent = TIER_LABELS[t];
        const m = document.createElement('span');
        m.className = 'v32-meta';
        m.textContent = t === 'best' ? '5 工程师 全审' : t === 'balanced' ? '3 工程师 推荐' : '1 工程师 省费';
        b.appendChild(m);
        b.addEventListener('click', () => {
          currentTier = t;
          appSettings.tier = t;
          try { localStorage.setItem(TIER_KEY, t); } catch (_) {}
          if (window.api && typeof window.api.settingsUpdate === 'function') {
            window.api.settingsUpdate({ tier: t }).catch(() => {});
          }
          closePopover();
          refreshAll();
        });
        pop.appendChild(b);
      });

      // 协作模式 + 负责人选择（项目群）
      if (isProj) {
        const sep = document.createElement('div');
        sep.className = 'v32-pop-sep';
        pop.appendChild(sep);

        const s2 = document.createElement('div');
        s2.className = 'v32-pop-sec';
        s2.textContent = '项目经理';
        pop.appendChild(s2);

        const leaderOrig = $('#space-leader-select');
        if (leaderOrig) {
          const row = document.createElement('div');
          row.className = 'v32-pop-row';
          const sel = document.createElement('select');
          sel.className = 'v32-pop-select';
          $all('option', leaderOrig).forEach((o) => {
            const opt = document.createElement('option');
            opt.value = o.value;
            opt.textContent = '项目经理：' + o.textContent;
            opt.disabled = Boolean(o.disabled);
            opt.selected = o.value === leaderOrig.value;
            sel.appendChild(opt);
          });
          sel.addEventListener('change', () => {
            leaderOrig.value = sel.value;
            leaderOrig.dispatchEvent(new Event('change', { bubbles: true }));
            refreshAll();
          });
          row.appendChild(sel);
          pop.appendChild(row);
        }

      }

      // 群聊成员勾选
      const sepM = document.createElement('div');
      sepM.className = 'v32-pop-sep';
      pop.appendChild(sepM);
      const s3 = document.createElement('div');
      s3.className = 'v32-pop-sec';
      s3.textContent = '群聊成员（点击增减）';
      pop.appendChild(s3);
      $all('#sidebar-members .member-item').forEach((origItem) => {
        const id = origItem.dataset.member;
        const avail = origItem.dataset.availability === 'ready' || origItem.dataset.availability === 'unknown';
        if (!avail) return;
        const isSel = origItem.dataset.selected === 'true';
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'v32-pop-item' + (isSel ? ' active' : '');
        b.appendChild(makeLogoAvatar(id, 18));
        const sp = document.createElement('span');
        sp.textContent = safe(() => label(id)) || id;
        const mt = document.createElement('span');
        mt.className = 'v32-meta';
        mt.textContent = isSel ? '已选 ✓' : '加入';
        b.append(sp, mt);
        b.addEventListener('click', () => {
          if (safe(() => selection) !== 'group') {
            const gBtn = $('.mode-btn[data-provider="group"]');
            if (gBtn) gBtn.click();
          }
          origItem.click();
          closePopover();
          refreshAll();
        });
        pop.appendChild(b);
      });

      // 工具与动作
      const sepA = document.createElement('div');
      sepA.className = 'v32-pop-sep';
      pop.appendChild(sepA);

      const addAct = (text, fn, disabled) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'v32-pop-item';
        b.textContent = text;
        b.disabled = Boolean(disabled);
        b.addEventListener('click', () => { closePopover(); fn(); });
        pop.appendChild(b);
      };
      if (isProj) {
        addAct('打开项目经理私聊', () => enterLeaderDm());
        const expOrig = $('#member-expand-toggle');
        if (expOrig) addAct(expOrig.textContent || '展开过程', () => expOrig.click());
        addAct('@成员派任务…', () => { const b = $('#member-direct-open-btn'); if (b) b.click(); });
      }
      addAct('查看成员角色身份卡…', () => {
        const leaderSum = window.UiLeaderInline ? window.UiLeaderInline.getSummary() : null;
        const sel = safe(() => selection) || 'auto';
        const targetId = activeView === 'leader'
          ? ((leaderSum && leaderSum.leaderProviderId) || 'openai')
          : (sel !== 'group' && sel !== 'auto' ? sel : ((leaderSum && leaderSum.leaderProviderId) || 'openai'));
        openMemberRoleCard(targetId);
      });
      addAct('成员口吻身份卡…', () => { const b = $('#identity-btn'); if (b) b.click(); });
      addAct(appSettings.hudEnabled ? '隐藏悬浮 HUD 小条' : '显示悬浮 HUD 小条', () => {
        const next = !appSettings.hudEnabled;
        appSettings.hudEnabled = next;
        if (window.api && typeof window.api.settingsUpdate === 'function') {
          window.api.settingsUpdate({ hudEnabled: next }).catch(() => {});
        } else if (window.api && typeof window.api.hudSetVisible === 'function') {
          window.api.hudSetVisible(next).catch(() => {});
        }
      });
      addAct('设置', () => {
        openSettingsModal('acc');
      });
      if (!isProj) addAct('清空当前上下文', () => { const b = $('#reset-session-btn'); if (b) b.click(); });
      addAct('重新检查', () => { const b = $('#recheck'); if (b) b.click(); });
      if (isProj) {
        addAct('重命名当前项目', () => { const b = activeSpaceOp(curId, 0); if (b) b.click(); });
        addAct('归档当前项目', () => { const b = activeSpaceOp(curId, 1); if (b) b.click(); });
      }
    });
  }

  function openPlusPopover(anchor) {
    openPopover(anchor, 'plus', (pop) => {
      const isProj = safe(() => currentSpaceId) !== 'casual';
      const addItem = (text, meta, fn, disabled) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'v32-pop-item';
        b.textContent = text;
        b.disabled = Boolean(disabled);
        if (meta) {
          const m = document.createElement('span');
          m.className = 'v32-meta';
          m.textContent = meta;
          b.appendChild(m);
        }
        b.addEventListener('click', () => { closePopover(); fn(); });
        pop.appendChild(b);
      };
      addItem('上传图片…', `PNG/JPG/WebP，最多 ${MAX_IMAGES_PER_MESSAGE} 张`, () => pickImagesViaDialog(), pendingImages.length >= MAX_IMAGES_PER_MESSAGE);
      addItem('@提及某位 AI', '插入胶囊', () => openAtMentionPopover(anchor));
      if (isProj) {
        addItem('@成员派任务…', '出确认卡', () => { const b = $('#member-direct-open-btn'); if (b) b.click(); });
      }
      const contBtn = $('#group-continue');
      addItem('让大家互相回应', contBtn && !contBtn.disabled ? '下一轮' : '首轮后可用', () => {
        if (contBtn && !contBtn.disabled) contBtn.click();
      }, !contBtn || contBtn.disabled);
      addItem('新建 / 绑定项目文件夹…', '选目录', () => { const b = $('#space-create-btn'); if (b) b.click(); });
    });
  }

  function openModePopover(anchor) {
    openPopover(anchor, 'mode', (pop) => {
      const addOpt = (title, sub, active, fn) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'v32-pop-item' + (active ? ' active' : '');
        b.textContent = title;
        const m = document.createElement('span');
        m.className = 'v32-meta';
        m.textContent = sub;
        b.appendChild(m);
        b.addEventListener('click', () => { closePopover(); fn(); });
        pop.appendChild(b);
      };

      const sel = safe(() => selection) || 'auto';
      addOpt('自动', '自动分配', activeView === 'chat' && sel === 'auto', () => {
        activeView = 'chat';
        $('.mode-btn[data-provider="auto"]')?.click();
        refreshAll();
      });
      addOpt('群聊', '多人同答', activeView === 'chat' && sel === 'group', () => {
        activeView = 'chat';
        $('.mode-btn[data-provider="group"]')?.click();
        refreshAll();
      });
    });
  }

  function openBrandPopover(anchor) {
    openPopover(anchor, 'brand', (pop) => {
      const addItem = (text, fn) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'v32-pop-item';
        b.textContent = text;
        b.addEventListener('click', () => { closePopover(); fn(); });
        pop.appendChild(b);
      };
      addItem('新建项目（选文件夹）…', () => { const b = $('#space-create-btn'); if (b) b.click(); });
      addItem('切换到闲聊（不绑目录）', () => {
        const casual = (safe(() => spacesData) || []).find((s) => s.isCasual);
        if (casual) safe(() => window.api.spaceSelect({ spaceId: casual.spaceId }));
      });
      addItem('重新检查全部 AI 状态', () => { const b = $('#recheck'); if (b) b.click(); });
    });
  }

  function openSettingsPopover(anchor) {
    openPopover(anchor, 'settings', (pop) => {
      const s1 = document.createElement('div');
      s1.className = 'v32-pop-sec';
      s1.textContent = '复核模型与设置（完整设置页将在 C2 接入）';
      pop.appendChild(s1);

      // 同步 CodeBuddy / 智谱模型选择
      [
        ['#codebuddy-model-select', 'CodeBuddy 复核模型'],
        ['#zhipu-model-select', '智谱复核模型'],
      ].forEach(([selId, lbl]) => {
        const orig = $(selId);
        if (!orig || !orig.options.length) return;
        const row = document.createElement('div');
        row.className = 'v32-pop-row';
        const l = document.createElement('span');
        l.style.fontSize = '11.5px';
        l.style.color = 'var(--v32-t3)';
        l.textContent = lbl;
        const sel = document.createElement('select');
        sel.className = 'v32-pop-select';
        Array.from(orig.options).forEach((o) => {
          const opt = document.createElement('option');
          opt.value = o.value;
          opt.textContent = o.textContent;
          opt.selected = o.selected;
          sel.appendChild(opt);
        });
        sel.addEventListener('change', () => {
          orig.value = sel.value;
          orig.dispatchEvent(new Event('change', { bubbles: true }));
        });
        row.append(l, sel);
        pop.appendChild(row);
      });

      const sep = document.createElement('div');
      sep.className = 'v32-pop-sep';
      pop.appendChild(sep);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'v32-pop-item';
      b.textContent = '重新检查全部 AI 与复核 CLI';
      b.addEventListener('click', () => {
        closePopover();
        const r = $('#recheck');
        if (r) r.click();
      });
      pop.appendChild(b);
    });
  }

  function openAtMentionPopover(anchor) {
    openPopover(anchor, 'at', (pop) => {
      const s = document.createElement('div');
      s.className = 'v32-pop-sec';
      s.textContent = '选择要 @ 的成员';
      pop.appendChild(s);
      const candidates = orderedGlobalEntries();
      if (!candidates.length) {
        const empty = document.createElement('div');
        empty.className = 'v32-pop-sec';
        empty.textContent = '暂无已配好的 AI，请先在设置中配置';
        pop.appendChild(empty);
        return;
      }
      candidates.forEach((c) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'v32-pop-item';
        b.appendChild(makeLogoAvatar(c.id, 18, false));
        const sp = document.createElement('span');
        sp.textContent = c.label;
        b.appendChild(sp);
        b.addEventListener('click', () => {
          const box = $('#box');
          if (box && box.value.endsWith('@')) box.value = box.value.slice(0, -1);
          addAtMention(c.id, c.label);
          closePopover();
          if (box) box.focus();
        });
        pop.appendChild(b);
      });
    });
  }

  // ── 统一刷新 ─────────────────────────────────────────────────────
  function refreshAll() {
    updateNonVisionImageHint();
    decorateStaticAvatars();
    renderAllAiRow();
    renderProjectTree();
    renderQuotaCard();
    renderHeader();
    syncViewVisibility();
    updateComposerHint();
    updateModeButton();
    updateSendDisabled();
  }

  function wrap(name, after) {
    const orig = window[name];
    if (typeof orig !== 'function' || orig.__shellWrapped) return;
    const wrapped = function () {
      const r = orig.apply(this, arguments);
      if (r && typeof r.then === 'function') return r.then((v) => { after(); return v; });
      after();
      return r;
    };
    wrapped.__shellWrapped = true;
    window[name] = wrapped;
  }

  function init() {
    window.api?.onEscalationReceipt?.(receipt => { if (receipt.fromBacklog) showEscalationReceipt(receipt); });
    injectDefs();
    wrapSetAvatarProvider();
    buildShellChrome();

    if (window.UiLeaderInline) {
      window.UiLeaderInline.init({
        onChange: () => refreshAll(),
      });
    }

    if (window.UiRubberScroll) {
      window.UiRubberScroll.attachAll(document);
      window.UiRubberScroll.observeDynamic(document.body);
    }

    wrap('renderSpacesList', refreshAll);
    wrap('refreshComposer', refreshAll);
    wrap('refreshProviders', refreshAll);
    wrap('refreshQuotaBadges', refreshAll);
    wrap('renderCliReviewers', refreshAll);
    wrap('refreshMemberCollabUi', () => {
      syncCollabPanelEmptyState();
      refreshAll();
    });
    wrap('onSwitchSpace', () => {
      if (pendingEnterLeaderDm) {
        pendingEnterLeaderDm = false;
        enterLeaderDm();
        return;
      }
      activeView = 'chat';
      if (window.UiLeaderInline) window.UiLeaderInline.loadLeaderState();
      refreshAll();
      if (pendingGlobalDm) {
        const id = pendingGlobalDm;
        pendingGlobalDm = null;
        clickMember(id);
      }
    });

    if (window.api && typeof window.api.onLeaderOpenInline === 'function') {
      window.api.onLeaderOpenInline((payload) => {
        const targetSpace = payload && payload.spaceId;
        if (targetSpace && targetSpace !== safe(() => currentSpaceId)) {
          pendingEnterLeaderDm = true;
          return;
        }
        enterLeaderDm();
      });
    }
    if (window.api && typeof window.api.onLeaderEvent === 'function') {
      window.api.onLeaderEvent((ev) => handleRoundtableEvent(ev));
    }
    window.api?.onRoundtableEvent?.(handleRoundtableEvent);
    if (window.api && typeof window.api.onOffice3dOpenInline === 'function') {
      window.api.onOffice3dOpenInline(() => enterOfficeView());
    }
    if (window.api && typeof window.api.onOffice3dState === 'function') {
      window.api.onOffice3dState((state) => {
        if (elOfficeFrame && elOfficeFrame.contentWindow) {
          try { elOfficeFrame.contentWindow.postMessage({ __office3dPush: true, state }, '*'); } catch (_) {}
        }
      });
    }
    if (window.api && typeof window.api.onSettingsOpenInline === 'function') {
      window.api.onSettingsOpenInline((payload) => {
        openSettingsModal((payload && payload.section) || 'acc');
      });
    }
    if (window.api && typeof window.api.onOnboardingOpenInline === 'function') {
      window.api.onOnboardingOpenInline((payload) => {
        openOnboardingOverlay((payload && payload.mode) || 'full');
      });
    }
    if (window.api && typeof window.api.onOutroOpenInline === 'function') {
      window.api.onOutroOpenInline((payload) => {
        openOutroOverlay(payload || {});
      });
    }

    // 暴露给 C1/C2/C4/C5/C7 测试与跨模块调用
    window.V32Shell = {
      fold: () => toggleFold(true),
      unfold: () => toggleFold(false),
      toggleFold,
      setPeek: (on) => setPeek(on, true),
      enterLeaderDm,
      enterMainGroup,
      enterOfficeView,
      enterRoundtableView,
      handleRoundtableEvent,
      getRoundtableSessions,
      submitRoundtableQuestion,
      openSettingsModal,
      closeSettingsModal,
      openOnboardingOverlay,
      closeOnboardingOverlay,
      openOutroOverlay,
      closeOutroOverlay,
      openMemberRoleCard,
      triggerEscalateToLeader,
      formatMessageBody,
      makeOwnerMessage,
      renderChatProgress,
      addAtMention,
      clearAtChips,
      addPendingImages,
      getPendingImages: () => pendingImages.slice(),
      hasStagedImages: () => stagedImagesForNextSend,
      getWebSearchOn: () => webSearchOn,
      updateNonVisionImageHint,
      startNewCasualConversation,
      listCasualHistory: readCasualHistory,
      openCasualHistoryItem,
      clearPendingImages,
      pickImagesViaDialog,
      renderMessageThumbs,
      refresh: refreshAll,
      refreshAll,
      chooseNewProjectLeader,
      openLeaderPickerPopover: (anchor) => {
        const leaderOrig = $('#space-leader-select');
        if (!leaderOrig || !anchor) return;
        const items = typeof window.buildLeaderPickerOptions === 'function'
          ? window.buildLeaderPickerOptions()
          : $all('option', leaderOrig).map((o) => ({ value: o.value, label: o.textContent, disabled: o.disabled }));
        // Muse 12-05：补上缺的 kind 参数（原来少传一个，点项目经理名字就报 renderFn is not a function）
        openPopover(anchor, 'leader-picker', (pop) => {
          const sec = document.createElement('div');
          sec.className = 'v32-pop-sec';
          sec.textContent = '切换项目经理';
          pop.appendChild(sec);
          items.forEach((it) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'v32-pop-item' + (leaderOrig.value === it.value ? ' active' : '');
            b.textContent = it.label;
            if (it.disabled && leaderOrig.value !== it.value) {
              b.disabled = true;
              b.style.opacity = '0.45';
              b.style.cursor = 'not-allowed';
            }
            b.addEventListener('click', () => {
              if (b.disabled) return;
              leaderOrig.value = it.value;
              leaderOrig.dispatchEvent(new Event('change', { bubbles: true }));
              closePopover();
              refreshAll();
            });
            pop.appendChild(b);
          });
        });
      },
      getState: () => ({
        folded: document.body.classList.contains('folded'),
        peek: document.body.classList.contains('peek'),
        activeView,
        settingsModalOpen,
        onboardingOverlayOpen,
        tier: currentTier,
        webSearchOn,
        atMentions: atMentions.slice(),
        appSettings: { ...appSettings },
      }),
    };

    function applySettingsSnapshot(s) {
      if (!s || typeof s !== 'object') return;
      appSettings = { ...appSettings, ...s };
      if (s.tier && TIER_LABELS[s.tier]) {
        currentTier = s.tier;
        try { localStorage.setItem(TIER_KEY, s.tier); } catch (_) {}
      }
      if (appSettings.officeEnabled === false && activeView === 'office') {
        enterMainGroup();
      }
      if (elSettingsFrame && elSettingsFrame.contentWindow) {
        try { elSettingsFrame.contentWindow.postMessage({ __settingsPush: true, settings: appSettings }, '*'); } catch (_) {}
      }
      refreshAll();
    }

    if (window.api && typeof window.api.settingsGet === 'function') {
      window.api.settingsGet().then((res) => {
        if (res && res.ok && res.settings) applySettingsSnapshot(res.settings);
      }).catch(() => {});
    }
    if (window.api && typeof window.api.onSettingsChanged === 'function') {
      window.api.onSettingsChanged((next) => applySettingsSnapshot(next));
    }

    refreshAll();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
