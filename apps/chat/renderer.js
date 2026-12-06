'use strict';
// B5 独立聊天 App 前端交互：多家模型切换、AI 账户密钥管理、实时流式渲染、停止生成、本机历史管理与安全 Markdown 渲染。

(function initChatApp() {
  const api = window.chatApi;
  if (!api) return;

  const state = {
    models: [],
    keys: [],
    conversations: [],
    currentConv: null,
    activeProviderId: 'deepseek',
    searchQuery: '',
    streaming: false,
    activeStreamId: null,
    streamBuffer: '',
    streamConvId: null,
    settings: { defaultProviderId: 'deepseek', systemPrompt: '' },
    activeSettingsTab: 'accounts',
  };

  const els = {
    btnToggleSide: document.getElementById('btnToggleSide'),
    btnNewChat: document.getElementById('btnNewChat'),
    searchInput: document.getElementById('searchInput'),
    convCount: document.getElementById('convCount'),
    convList: document.getElementById('convList'),
    readyCount: document.getElementById('readyCount'),
    btnSettings: document.getElementById('btnSettings'),
    chatTitle: document.getElementById('chatTitle'),
    chatSub: document.getElementById('chatSub'),
    modelBar: document.getElementById('modelBar'),
    msgsScroll: document.getElementById('msgsScroll'),
    msgCol: document.getElementById('msgCol'),
    errBanner: document.getElementById('errBanner'),
    errText: document.getElementById('errText'),
    errOpenAccounts: document.getElementById('errOpenAccounts'),
    errClose: document.getElementById('errClose'),
    msgInput: document.getElementById('msgInput'),
    activeModelHint: document.getElementById('activeModelHint'),
    btnSend: document.getElementById('btnSend'),
    settingsModal: document.getElementById('settingsModal'),
    tabAccounts: document.getElementById('tabAccounts'),
    tabGeneral: document.getElementById('tabGeneral'),
    paneAccounts: document.getElementById('paneAccounts'),
    paneGeneral: document.getElementById('paneGeneral'),
    acctFeedback: document.getElementById('acctFeedback'),
    acctList: document.getElementById('acctList'),
    sysPromptInput: document.getElementById('sysPromptInput'),
    btnCloseSettings: document.getElementById('btnCloseSettings'),
    btnCancelSettings: document.getElementById('btnCancelSettings'),
    btnSaveSettings: document.getElementById('btnSaveSettings'),
  };

  function escapeHtml(raw) {
    return String(raw == null ? '' : raw)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatInline(text) {
    let out = escapeHtml(text);
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return out;
  }

  function renderMarkdownSafe(raw) {
    const src = String(raw == null ? '' : raw).replace(/\r\n/g, '\n');
    const segments = [];
    const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    let last = 0;
    let m;
    while ((m = fenceRe.exec(src)) !== null) {
      if (m.index > last) segments.push({ type: 'text', value: src.slice(last, m.index) });
      segments.push({ type: 'code', lang: m[1] || 'text', value: m[2] });
      last = fenceRe.lastIndex;
    }
    if (last < src.length) segments.push({ type: 'text', value: src.slice(last) });

    return segments.map((seg) => {
      if (seg.type === 'code') {
        const encoded = encodeURIComponent(seg.value);
        return `<pre><div class="code-head"><span>${escapeHtml(seg.lang)}</span><button type="button" class="code-copy" data-copy="${encoded}">复制</button></div><code>${escapeHtml(seg.value)}</code></pre>`;
      }
      const lines = seg.value.split('\n');
      const html = [];
      let inUl = false;
      let inOl = false;
      const closeLists = () => {
        if (inUl) { html.push('</ul>'); inUl = false; }
        if (inOl) { html.push('</ol>'); inOl = false; }
      };
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          closeLists();
          continue;
        }
        if (/^[-*•]\s+/.test(trimmed)) {
          if (inOl) { html.push('</ol>'); inOl = false; }
          if (!inUl) { html.push('<ul>'); inUl = true; }
          html.push(`<li>${formatInline(trimmed.replace(/^[-*•]\s+/, ''))}</li>`);
          continue;
        }
        if (/^\d+\.\s+/.test(trimmed)) {
          if (inUl) { html.push('</ul>'); inUl = false; }
          if (!inOl) { html.push('<ol>'); inOl = true; }
          html.push(`<li>${formatInline(trimmed.replace(/^\d+\.\s+/, ''))}</li>`);
          continue;
        }
        closeLists();
        html.push(`<p>${formatInline(trimmed)}</p>`);
      }
      closeLists();
      return html.join('');
    }).join('');
  }

  function getModelMeta(providerId) {
    return state.models.find((m) => m.id === providerId) || {
      id: providerId || 'deepseek',
      label: providerId || 'DeepSeek',
      color: '#4d6bfe',
      ready: false,
      defaultModel: '',
    };
  }

  function formatTime(ts) {
    const d = new Date(ts || Date.now());
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function showError(msg) {
    if (!msg) {
      els.errBanner.classList.remove('show');
      els.errText.textContent = '';
      return;
    }
    els.errText.textContent = msg;
    els.errBanner.classList.add('show');
  }

  function setAcctFeedback(msg, kind = '') {
    if (!els.acctFeedback) return;
    els.acctFeedback.className = 'acct-feedback' + (kind ? ` ${kind}` : '');
    els.acctFeedback.textContent = msg || '';
  }

  function scrollToBottom() {
    els.msgsScroll.scrollTop = els.msgsScroll.scrollHeight;
    // C8F：新消息贴底时不受橡皮筋偏移干扰
    if (window.UiRubberScroll && typeof window.UiRubberScroll.reset === 'function') {
      try { window.UiRubberScroll.reset(els.msgsScroll); } catch (_) { /* 弹性效果只是手感，不影响聊天 */ }
    }
  }

  function renderModels() {
    const readyList = state.models.filter((m) => m.ready);
    els.readyCount.textContent = `${readyList.length} / ${state.models.length} 个模型可用`;
    els.modelBar.innerHTML = '';

    for (const m of state.models) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.providerId = m.id;
      btn.className = 'model-pill' +
        (m.id === state.activeProviderId ? ' active' : '') +
        (!m.ready ? ' unavail' : '');
      btn.style.setProperty('--c', m.color || '#888');
      btn.title = m.ready
        ? `${m.label}${m.defaultModel ? ` ${m.defaultModel}` : ''}`
        : `${m.label} 未配置密钥，在设置里添加`;
      btn.innerHTML = `<i class="dot"></i><span>${escapeHtml(m.label)}</span>${m.ready ? '<i class="st-ok"></i>' : ''}`;
      btn.addEventListener('click', () => selectProvider(m.id));
      els.modelBar.appendChild(btn);
    }

    const active = getModelMeta(state.activeProviderId);
    const statusText = active.ready ? '已就绪' : '未配置密钥';
    els.activeModelHint.textContent = `${active.label}${active.defaultModel ? ` ${active.defaultModel}` : ''}${active.ready ? '' : ` ${statusText}`}`;
  }

  async function refreshModels() {
    const models = await api.listModels();
    state.models = Array.isArray(models) ? models : [];
    renderModels();
  }

  function formatKeySourceLabel(item) {
    if (!item || !item.configured) return '未配置';
    if (item.source === 'safeStorage') return '已加密保存';
    if (item.source === 'stored') return '已保存';
    if (item.source === 'env') return '来自环境变量/.env';
    return '已配置';
  }

  function renderAccountsList() {
    if (!els.acctList) return;
    els.acctList.innerHTML = '';
    for (const item of state.keys) {
      const row = document.createElement('div');
      row.className = 'acct-row';
      row.dataset.providerId = item.id;

      const statusText = formatKeySourceLabel(item);
      const maskHtml = item.configured && item.masked
        ? `<span class="acct-mask">${escapeHtml(item.masked)}</span>`
        : '';

      row.innerHTML = `
        <div class="acct-row-top">
          <span class="acct-name">${escapeHtml(item.label || item.id)}</span>
          <span class="acct-status${item.configured ? ' ready' : ''}">
            <span>${escapeHtml(statusText)}</span>
            ${maskHtml}
          </span>
        </div>
        <div class="acct-form">
          <input type="password" class="acct-input" autocomplete="off" spellcheck="false" placeholder="粘贴 ${escapeHtml(item.label || item.id)} API Key…">
          <button type="button" class="btn-mini pri" data-action="save">保存</button>
          ${item.canDelete ? '<button type="button" class="btn-mini danger" data-action="delete">清除</button>' : ''}
        </div>
      `;

      const input = row.querySelector('.acct-input');
      const saveBtn = row.querySelector('[data-action="save"]');
      const delBtn = row.querySelector('[data-action="delete"]');

      const doSave = async () => {
        const rawKey = (input.value || '').trim();
        if (!rawKey) {
          setAcctFeedback(`请先粘贴 ${item.label || item.id} 的 API Key。`, 'err');
          input.focus();
          return;
        }
        saveBtn.disabled = true;
        try {
          const res = await api.setKey({ providerId: item.id, apiKey: rawKey });
          input.value = '';
          if (!res || !res.ok) {
            setAcctFeedback((res && res.detail) || '保存 API Key 失败。', 'err');
            return;
          }
          if (res.list && Array.isArray(res.list.providers)) {
            state.keys = res.list.providers;
          } else {
            await refreshKeys();
          }
          await refreshModels();
          renderAccountsList();
          if (!state.currentConv) renderMessages();
          setAcctFeedback(`已保存 ${item.label || item.id} 密钥（${res.provider && res.provider.masked ? res.provider.masked : '仅显示末 4 位'}）。`, 'ok');
        } finally {
          saveBtn.disabled = false;
        }
      };

      saveBtn.addEventListener('click', doSave);
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          doSave();
        }
      });

      if (delBtn) {
        delBtn.addEventListener('click', async () => {
          delBtn.disabled = true;
          try {
            const res = await api.deleteKey(item.id);
            if (!res || !res.ok) {
              setAcctFeedback((res && res.detail) || '清除 API Key 失败。', 'err');
              return;
            }
            if (res.list && Array.isArray(res.list.providers)) {
              state.keys = res.list.providers;
            } else {
              await refreshKeys();
            }
            await refreshModels();
            renderAccountsList();
            setAcctFeedback(`已清除 ${item.label || item.id} 在安全存储中的密钥。`, 'ok');
          } finally {
            delBtn.disabled = false;
          }
        });
      }

      els.acctList.appendChild(row);
    }
  }

  async function refreshKeys() {
    if (typeof api.listKeys !== 'function') return;
    const res = await api.listKeys();
    state.keys = res && Array.isArray(res.providers) ? res.providers : [];
    renderAccountsList();
  }

  // P1-4：切换厂商时同一步重置 model 为新厂商默认模型，避免旧厂商模型名串用到新厂商
  async function selectProvider(providerId) {
    if (state.streaming) return;
    const nextMeta = getModelMeta(providerId);
    const nextModel = nextMeta && typeof nextMeta.defaultModel === 'string' ? nextMeta.defaultModel : '';
    state.activeProviderId = providerId;
    await api.saveSettings({ defaultProviderId: providerId });
    if (state.currentConv) {
      const updated = await api.updateConversation(state.currentConv.id, {
        providerId,
        model: nextModel,
      });
      if (updated) state.currentConv = updated;
      await refreshConversations();
    }
    renderModels();
  }

  function renderConversationList() {
    const q = state.searchQuery.trim().toLowerCase();
    const list = q
      ? state.conversations.filter((c) =>
        (c.title || '').toLowerCase().includes(q) || (c.preview || '').toLowerCase().includes(q)
      )
      : state.conversations;

    els.convCount.textContent = `${list.length} 条`;
    els.convList.innerHTML = '';

    if (list.length === 0) {
      els.convList.innerHTML = `<div class="conv-empty">${q ? '没有匹配的对话' : '还没有对话'}</div>`;
      return;
    }

    for (const c of list) {
      const meta = getModelMeta(c.providerId);
      const item = document.createElement('div');
      item.className = 'conv-item' + (state.currentConv && state.currentConv.id === c.id ? ' active' : '');
      item.setAttribute('role', 'listitem');
      item.innerHTML = `
        <i class="conv-dot" style="--c:${escapeHtml(meta.color)}"></i>
        <div class="conv-meta">
          <div class="conv-title">${escapeHtml(c.title || '新对话')}</div>
          <div class="conv-sub">${escapeHtml(meta.label)} ${c.messageCount || 0} 条</div>
        </div>
        <button type="button" class="conv-del" title="删除对话" aria-label="删除对话">✕</button>
      `;
      item.addEventListener('click', (ev) => {
        if (ev.target.closest('.conv-del')) return;
        openConversation(c.id);
      });
      item.querySelector('.conv-del').addEventListener('click', async (ev) => {
        ev.stopPropagation();
        await api.deleteConversation(c.id);
        if (state.currentConv && state.currentConv.id === c.id) {
          state.currentConv = null;
        }
        await refreshConversations();
        renderMessages();
      });
      els.convList.appendChild(item);
    }
  }

  function renderMessages() {
    const conv = state.currentConv;
    els.chatTitle.textContent = conv ? (conv.title || '新对话') : '新对话';
    const active = getModelMeta(state.activeProviderId);
    els.chatSub.textContent = conv ? `${active.label}` : '';

    if (!conv || conv.messages.length === 0) {
      const anyReady = state.models.some((m) => m.ready);
      const acctHintHtml = !anyReady
        ? `<div class="welcome-acct-hint"><button type="button" class="btn-pill pri" id="btnWelcomeOpenAccounts">去设置添加 API Key</button></div>`
        : '';
      els.msgCol.innerHTML = `
        <div class="welcome">
          <h1>想聊什么？</h1>
          ${acctHintHtml}
          <div class="quick-prompts">
            <button type="button" class="quick-chip">帮我把一段课程笔记整理成复习大纲</button>
            <button type="button" class="quick-chip">用通俗的例子解释特征值和特征向量</button>
            <button type="button" class="quick-chip">写一个简洁的 Node.js 脚本读取 JSON 文件</button>
          </div>
        </div>
      `;
      const openAcctBtn = els.msgCol.querySelector('#btnWelcomeOpenAccounts');
      if (openAcctBtn) {
        openAcctBtn.addEventListener('click', () => openSettings('accounts'));
      }
      els.msgCol.querySelectorAll('.quick-chip').forEach((btn) => {
        btn.addEventListener('click', () => {
          els.msgInput.value = btn.textContent;
          els.msgInput.focus();
          sendCurrentInput();
        });
      });
      return;
    }

    const parts = [`<div class="day-sep">${escapeHtml(new Date(conv.createdAt || Date.now()).toLocaleDateString('zh-CN'))}</div>`];
    for (const m of conv.messages) {
      if (m.role === 'user') {
        parts.push(`<div class="msg user"><div class="bubble">${escapeHtml(m.content)}</div><span class="me-av">CH</span></div>`);
      } else if (m.role === 'assistant') {
        const meta = getModelMeta(m.providerId || conv.providerId);
        const initial = escapeHtml((meta.label || 'A').slice(0, 1).toUpperCase());
        const cancelledInfo = m.cancelled ? '<span class="cancelled">已停止</span>' : '';
        const encodedCopy = encodeURIComponent(m.content || '');
        parts.push(`
          <div class="msg assistant" style="--c:${escapeHtml(meta.color)}">
            <div class="who">
              <i class="vdot">${initial}</i>
              <b>${escapeHtml(meta.label)}</b>
            </div>
            <div class="body">${renderMarkdownSafe(m.content)}</div>
            <div class="msg-actions">
              <button type="button" class="msg-act-btn code-copy" data-copy="${encodedCopy}">复制</button>
            </div>
            ${cancelledInfo ? `<div class="msg-meta">${cancelledInfo}</div>` : ''}
          </div>
        `);
      }
    }

    if (state.streaming && state.streamConvId === conv.id) {
      const meta = getModelMeta(state.activeProviderId);
      parts.push(`
        <div class="msg assistant" id="streamingMsg" style="--c:${escapeHtml(meta.color)}">
          <div class="who">
            <i class="vdot"></i>
            <b>${escapeHtml(meta.label)}</b>
            <span>生成中</span>
          </div>
          <div class="body" id="streamingBody">${renderMarkdownSafe(state.streamBuffer)}<span class="stream-caret"></span></div>
        </div>
      `);
    }

    els.msgCol.innerHTML = parts.join('');
    scrollToBottom();
  }

  function updateStreamingDom() {
    const bodyEl = document.getElementById('streamingBody');
    if (bodyEl) {
      bodyEl.innerHTML = `${renderMarkdownSafe(state.streamBuffer)}<span class="stream-caret"></span>`;
      scrollToBottom();
    } else {
      renderMessages();
    }
  }

  function updateSendButton() {
    if (state.streaming) {
      els.btnSend.textContent = '■';
      els.btnSend.title = '停止生成';
      els.btnSend.classList.add('stop');
      els.btnSend.disabled = false;
    } else {
      els.btnSend.textContent = '↑';
      els.btnSend.title = '发送';
      els.btnSend.classList.remove('stop');
      els.btnSend.disabled = false;
    }
  }

  async function refreshConversations() {
    state.conversations = await api.listConversations();
    renderConversationList();
  }

  async function openConversation(id) {
    if (state.streaming) return;
    showError('');
    const conv = await api.getConversation(id);
    if (!conv) return;
    state.currentConv = conv;
    if (conv.providerId) {
      state.activeProviderId = conv.providerId;
      renderModels();
    }
    renderConversationList();
    renderMessages();
  }

  async function startNewChat() {
    if (state.streaming) return;
    showError('');
    state.currentConv = null;
    renderConversationList();
    renderMessages();
    els.msgInput.focus();
  }

  async function sendCurrentInput() {
    if (state.streaming) {
      if (state.activeStreamId) {
        await api.cancelStream(state.activeStreamId);
      }
      return;
    }
    const text = els.msgInput.value.trim();
    if (!text) return;
    showError('');

    const activeMeta = getModelMeta(state.activeProviderId);
    if (!state.currentConv) {
      state.currentConv = await api.createConversation({
        providerId: state.activeProviderId,
        model: (activeMeta && activeMeta.defaultModel) || '',
      });
    }

    const convId = state.currentConv.id;
    const streamId = `ui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    state.streaming = true;
    state.activeStreamId = streamId;
    state.streamConvId = convId;
    state.streamBuffer = '';

    // 乐观展示用户消息，立即进入流式态
    state.currentConv.messages.push({
      id: `tmp_${Date.now()}`,
      role: 'user',
      content: text,
      timestamp: Date.now(),
      providerId: state.activeProviderId,
    });
    els.msgInput.value = '';
    autoResizeTextarea();
    updateSendButton();
    renderMessages();

    const res = await api.sendMessage({
      conversationId: convId,
      content: text,
      providerId: state.activeProviderId,
      streamId,
    });

    state.streaming = false;
    state.activeStreamId = null;
    state.streamConvId = null;
    state.streamBuffer = '';
    updateSendButton();

    if (res && res.conversation) {
      state.currentConv = res.conversation;
    } else if (convId) {
      const fresh = await api.getConversation(convId);
      if (fresh) state.currentConv = fresh;
    }

    if (!res || !res.ok) {
      if (!res || !res.cancelled) {
        showError((res && res.detail) || '请求失败，请检查密钥和网络。');
      }
    }

    await refreshConversations();
    renderMessages();
  }

  function autoResizeTextarea() {
    els.msgInput.style.height = 'auto';
    els.msgInput.style.height = `${Math.min(180, Math.max(26, els.msgInput.scrollHeight))}px`;
  }

  function switchSettingsTab(tab) {
    state.activeSettingsTab = tab === 'general' ? 'general' : 'accounts';
    if (els.tabAccounts && els.tabGeneral && els.paneAccounts && els.paneGeneral) {
      const isAcct = state.activeSettingsTab === 'accounts';
      els.tabAccounts.classList.toggle('active', isAcct);
      els.tabAccounts.setAttribute('aria-selected', String(isAcct));
      els.tabGeneral.classList.toggle('active', !isAcct);
      els.tabGeneral.setAttribute('aria-selected', String(!isAcct));
      els.paneAccounts.classList.toggle('active', isAcct);
      els.paneGeneral.classList.toggle('active', !isAcct);
    }
  }

  async function openSettings(tab = 'accounts') {
    setAcctFeedback('', '');
    els.sysPromptInput.value = state.settings.systemPrompt || '';
    switchSettingsTab(tab);
    els.settingsModal.classList.add('show');
    if (state.activeSettingsTab === 'accounts') {
      await refreshKeys();
    } else {
      els.sysPromptInput.focus();
    }
  }

  function closeSettings() {
    els.settingsModal.classList.remove('show');
  }

  // 事件绑定
  els.btnToggleSide.addEventListener('click', () => {
    document.body.classList.toggle('side-collapsed');
  });
  els.btnNewChat.addEventListener('click', startNewChat);
  els.searchInput.addEventListener('input', () => {
    state.searchQuery = els.searchInput.value;
    renderConversationList();
  });
  els.errClose.addEventListener('click', () => showError(''));
  if (els.errOpenAccounts) {
    els.errOpenAccounts.addEventListener('click', () => openSettings('accounts'));
  }
  els.btnSend.addEventListener('click', sendCurrentInput);
  els.msgInput.addEventListener('input', autoResizeTextarea);
  els.msgInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      sendCurrentInput();
    }
  });

  // 代码块复制委托
  els.msgCol.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.code-copy[data-copy]');
    if (!btn) return;
    const raw = decodeURIComponent(btn.dataset.copy || '');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(raw).then(() => {
        const old = btn.textContent;
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = old; }, 1200);
      }).catch(() => {});
    }
  });

  // 设置弹窗
  els.btnSettings.addEventListener('click', () => openSettings('accounts'));
  if (els.tabAccounts) {
    els.tabAccounts.addEventListener('click', async () => {
      switchSettingsTab('accounts');
      await refreshKeys();
    });
  }
  if (els.tabGeneral) {
    els.tabGeneral.addEventListener('click', () => {
      switchSettingsTab('general');
      els.sysPromptInput.focus();
    });
  }
  els.btnCloseSettings.addEventListener('click', closeSettings);
  els.btnCancelSettings.addEventListener('click', closeSettings);
  els.settingsModal.addEventListener('mousedown', (ev) => {
    if (ev.target === els.settingsModal) closeSettings();
  });
  els.btnSaveSettings.addEventListener('click', async () => {
    state.settings = await api.saveSettings({ systemPrompt: els.sysPromptInput.value });
    closeSettings();
  });

  // 订阅主进程流式事件
  api.onDelta((payload) => {
    if (!payload || payload.streamId !== state.activeStreamId) return;
    state.streamBuffer += payload.delta || '';
    updateStreamingDom();
  });

  // C8F 弹性滚动（与主窗口同一份 ui/rubber-scroll.js；监听 passive，不拦截原生滚动与惯性）
  if (window.UiRubberScroll && typeof window.UiRubberScroll.attachAll === 'function') {
    try { window.UiRubberScroll.attachAll(document); } catch (_) { /* 同上 */ }
  }

  // 初始化加载
  async function boot() {
    const [models, settings, convs] = await Promise.all([
      api.listModels(),
      api.getSettings(),
      api.listConversations(),
    ]);
    state.models = Array.isArray(models) ? models : [];
    state.settings = settings || state.settings;
    state.conversations = Array.isArray(convs) ? convs : [];

    const firstReady = state.models.find((m) => m.ready);
    const saved = state.models.find((m) => m.id === state.settings.defaultProviderId);
    if (saved && saved.ready) state.activeProviderId = saved.id;
    else if (firstReady) state.activeProviderId = firstReady.id;
    else if (saved) state.activeProviderId = saved.id;

    renderModels();
    renderConversationList();
    renderMessages();
  }

  // 仅供测试钩子检查与驱动（无 Node 依赖，不影响浏览器与 Electron 沙盒）
  window.__chatAppTestHook = {
    getState: () => state,
    selectProvider,
    sendCurrentInput,
    openSettings,
    refreshModels,
    refreshKeys,
    boot,
  };

  boot();
})();
