'use strict';

(function () {
  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function httpUrl(value) {
    try {
      const url = new URL(value);
      return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url : null;
    } catch (_) {
      return null;
    }
  }

  const linkPattern = /\[([^\]\n]+)\]\([<`]?(https?:\/\/(?:[^\s<>`"()]|\([^\s()]*\))+)[>`]?\)|<?(https?:\/\/[^\s<>"'`\[\]()]+)>?/gi;
  const inlinePattern = new RegExp('(`[^`\\n]+`)|' + linkPattern.source, 'gi');
  const trailingUrlPunctuation = /[.,;!?：，。！？；）】》、]+$/u;

  function renderInlineStyle(text) {
    const pathRe = /\b((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+(?::\d+)?|[A-Za-z0-9._-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|html|css|md|py|sh|yml|yaml|dmg|glb|png|svg|env))\b/g;
    return escapeHtml(text).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(pathRe, '<code class="v32-code-chip">$1</code>');
  }

  function renderInlineTokens(rawLine) {
    let html = '';
    let end = 0;
    for (const match of rawLine.matchAll(inlinePattern)) {
      const [token, code, caption, destination, bare] = match;
      html += renderInlineStyle(rawLine.slice(end, match.index));
      end = match.index + token.length;
      if (code) {
        html += '<span class="v32-bt-hide">`</span><code class="v32-code-chip">' + escapeHtml(code.slice(1, -1)) + '</code><span class="v32-bt-hide">`</span>';
        continue;
      }
      const address = destination || bare.replace(trailingUrlPunctuation, '');
      const url = httpUrl(address);
      html += url ? `<a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(caption || address)}</a>` +
        escapeHtml(bare ? bare.slice(address.length) : '') : escapeHtml(token);
    }
    return html + renderInlineStyle(rawLine.slice(end));
  }

  function prepareSources(raw, sources) {
    const links = new Map();
    for (const item of Array.isArray(sources) ? sources : []) {
      const url = httpUrl(item?.url);
      if (!url || links.has(url.href)) continue;
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      links.set(url.href, title && !/https?:\/\//i.test(title) ? title : url.hostname);
    }
    if (links.size === 0) return { text: raw, links };

    let inCode = false;
    let lastCitationLine = -1;
    const lines = raw.split('\n').map((line, i) => {
      if (/^\s*\x60{3}/.test(line)) inCode = !inCode;
      if (inCode) return line;
      const cited = (destination, bare) => links.has(httpUrl(destination || bare?.replace(trailingUrlPunctuation, ''))?.href);
      let found = false;
      const remainder = line.replace(linkPattern, (match, _title, destination, bare) => {
        if (!cited(destination, bare)) return match;
        found = true;
        return '';
      }).replace(/^[\s#>*-]*(?:\d+[.)、]\s*)?(?:(?:参考资料|参考链接|参考来源|来源|Sources?|References?)(?:\s*[（(][^）)]*[）)])?[\s*]*[:：]?\s*)?/i, '');
      if (found && /^[\s|,，。；;、()（）:：*\x60]*$/.test(remainder)) {
        lastCitationLine = i;
        return null;
      }
      return line.replace(inlinePattern, (match, code, title, destination, bare) => {
        if (code || !cited(destination, bare)) return match;
        if (bare) return bare.match(trailingUrlPunctuation)?.[0] || '';
        return /^\d+$/.test(title) || httpUrl(title) ? '' : title;
      });
    });
    if (lastCitationLine >= 0 && lines.slice(lastCitationLine + 1).every(line => !line?.trim())) {
      let begin = lastCitationLine;
      while (begin > 0 && !lines[begin - 1]?.trim()) begin--;
      if (/^\s*(?:#{1,6}\s*)?\**(?:参考(?:来源|资料|链接)|来源|sources?|references?)(?:\s*[（(][^）)]*[）)])?\s*[:：]?\**\s*$/i.test(lines[begin - 1] || '')) {
        lines.splice(begin - 1);
      }
    }
    return { text: lines.filter(line => line !== null).join('\n').trimEnd(), links };
  }

  function renderSources(links) {
    const details = document.createElement('details');
    details.className = 'v32-message-sources';
    const summary = document.createElement('summary');
    summary.textContent = `来源 ${links.size}`;
    const list = document.createElement('ul');
    for (const [url, title] of links) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = title;
      item.appendChild(link);
      list.appendChild(item);
    }
    details.append(summary, list);
    return details;
  }

  function buildMarkdownBlock(text) {
    const container = document.createElement('div');
    container.className = 'v32-markdown';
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
        copyBtn.addEventListener('click', () => copyText(copyBtn, seg.value));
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

  function copyText(button, text) {
    navigator.clipboard?.writeText(text).catch(() => {});
    button.textContent = '已复制';
    setTimeout(() => { button.textContent = '复制'; }, 1200);
  }

  function addReplyActions(host, text, onRetry) {
    const actions = document.createElement('div');
    actions.className = 'v32-reply-actions';
    const addButton = (label, click) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'v32-reply-act-btn';
      button.title = label;
      button.textContent = label;
      button.addEventListener('click', click);
      actions.appendChild(button);
    };
    addButton('复制', event => copyText(event.currentTarget, text));
    if (onRetry) addButton('重试', onRetry);
    host.classList.add('v32-reply-actions-host');
    if (host.tabIndex < 0 && !host.closest('[tabindex="0"]')) host.tabIndex = 0;
    host.appendChild(actions);
  }

  function formatMessageBody(el, rawText, opts = {}) {
    if (!el) return;
    const host = opts.toggleHost || el.parentNode;
    host?.querySelector(':scope > .v32-reply-actions')?.remove();
    const { text, links } = prepareSources(String(rawText || ''), opts.sources);
    renderChatProgress(el, { ...opts, text, done: true });
    if (text.trim() && links.size) el.appendChild(renderSources(links));
    if (text && opts.actions !== false && host && host !== el) addReplyActions(host, text, opts.onRetry);
  }

  let thinkingTimer;
  function updateThinkingClocks() {
    const live = document.querySelectorAll('.v32-think-box[data-thinking]');
    for (const box of live) {
      const seconds = Math.max(0, Math.floor((Date.now() - Number(box.dataset.thinking)) / 1000));
      box.firstElementChild.textContent = `思考中… ${seconds} 秒`;
    }
    thinkingTimer = live.length ? setTimeout(updateThinkingClocks, 1000) : undefined;
  }

  function renderChatProgress(body, { text = '', reasoning = '', started = Date.now(), thoughtMs, done = false, planning = false } = {}) {
    const elapsed = Math.max(0, Math.floor((thoughtMs ?? (Date.now() - started)) / 1000));
    const wasOpen = body.querySelector('.v32-think-box:not([data-thinking])')?.open;
    body.replaceChildren();
    if (!done && (planning || (!reasoning && !text))) {
      const status = document.createElement('span');
      status.className = 'v32-chat-waiting';
      status.textContent = planning ? `正在出计划… ${elapsed} 秒` : '思考中…';
      const dots = document.createElement('span');
      dots.className = 'v32-typing-dots';
      dots.setAttribute('aria-hidden', 'true');
      dots.append(...Array.from({ length: 3 }, () => document.createElement('i')));
      status.prepend(dots);
      body.appendChild(status);
    }
    if (reasoning) {
      const thinking = !text && !done;
      const details = document.createElement(thinking ? 'div' : 'details');
      details.className = 'v32-think-box';
      if (thinking) details.dataset.thinking = started;
      else details.open = Boolean(wasOpen);
      const label = document.createElement(thinking ? 'div' : 'summary');
      label.textContent = thinking ? `思考中… ${elapsed} 秒` : `已思考 ${elapsed} 秒`;
      const thought = document.createElement('div');
      thought.className = 'v32-think-body';
      thought.textContent = reasoning;
      details.append(label, thought);
      body.appendChild(details);
      if (thinking) {
        thought.scrollTop = thought.scrollHeight;
        thinkingTimer ??= setTimeout(updateThinkingClocks, 1000);
      }
    }
    if (text) body.appendChild(buildMarkdownBlock(text));
  }

  window.UiChatMessage = { formatMessageBody, renderChatProgress };
})();
