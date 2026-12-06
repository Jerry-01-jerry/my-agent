// C9 ⑥：全 App 统一延迟图标提示（悬停约 0.5s 再出，避免鼠标划过时立刻乱跳；按下/离开/禁用立刻隐藏）
(function (root) {
  'use strict';

  const DELAY_MS = 500;
  const TIP_SELECTOR = [
    'button[title]',
    'button[data-tooltip]',
    '[role="button"][title]',
    '[role="button"][data-tooltip]',
    '.v32-ib[title]',
    '.v32-sb[title]',
    '.v32-icon-op[title]',
    '.v32-av-btn[title]',
    '.v32-pic[title]',
    '.btn.icon-btn[title]',
    '.dock-btn[title]',
    '.toggle-btn[title]',
  ].join(',');

  function isElementDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    if (el.classList && el.classList.contains('disabled')) return true;
    return false;
  }

  function computePosition(anchorRect, tipRect, viewportW, viewportH, gap) {
    const pad = 8;
    const g = typeof gap === 'number' ? gap : 8;
    let top = anchorRect.bottom + g;
    if (top + tipRect.height > viewportH - pad) {
      top = anchorRect.top - tipRect.height - g;
    }
    if (top < pad) top = pad;

    let left = anchorRect.left + (anchorRect.width - tipRect.width) / 2;
    if (left + tipRect.width > viewportW - pad) left = viewportW - tipRect.width - pad;
    if (left < pad) left = pad;

    return { left: Math.round(left), top: Math.round(top) };
  }

  let tipEl = null;
  let timerId = null;
  let activeTarget = null;
  let stashedTitleTarget = null;
  let stashedTitleText = '';
  let installed = false;

  function ensureTipEl() {
    if (typeof document === 'undefined') return null;
    if (tipEl && tipEl.isConnected) return tipEl;
    tipEl = document.createElement('div');
    tipEl.className = 'ma-tooltip';
    tipEl.id = 'ma-tooltip';
    tipEl.setAttribute('role', 'tooltip');
    tipEl.setAttribute('aria-hidden', 'true');
    document.body.appendChild(tipEl);
    return tipEl;
  }

  function restoreStashedTitle() {
    if (stashedTitleTarget && stashedTitleText) {
      try {
        if (!stashedTitleTarget.getAttribute('title')) {
          stashedTitleTarget.setAttribute('title', stashedTitleText);
        }
      } catch (_) {}
    }
    stashedTitleTarget = null;
    stashedTitleText = '';
  }

  function getTooltipText(el) {
    if (!el || !el.getAttribute) return '';
    const explicit = el.getAttribute('data-tooltip');
    if (explicit && explicit.trim()) return explicit.trim();
    if (el === stashedTitleTarget && stashedTitleText) return stashedTitleText;
    const nativeTitle = el.getAttribute('title');
    return nativeTitle ? nativeTitle.trim() : '';
  }

  function hide() {
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }
    activeTarget = null;
    restoreStashedTitle();
    if (tipEl) {
      tipEl.classList.remove('visible');
      tipEl.setAttribute('aria-hidden', 'true');
    }
  }

  function showNow(target) {
    if (typeof document === 'undefined' || !target || !target.isConnected) return false;
    if (isElementDisabled(target)) {
      hide();
      return false;
    }
    const text = getTooltipText(target);
    if (!text) return false;
    const el = ensureTipEl();
    if (!el) return false;
    el.textContent = text;
    el.style.left = '-9999px';
    el.style.top = '-9999px';
    el.classList.add('visible');
    el.setAttribute('aria-hidden', 'false');

    const aRect = target.getBoundingClientRect();
    const tRect = el.getBoundingClientRect();
    const pos = computePosition(
      aRect,
      tRect,
      window.innerWidth || document.documentElement.clientWidth || 1280,
      window.innerHeight || document.documentElement.clientHeight || 800
    );
    el.style.left = pos.left + 'px';
    el.style.top = pos.top + 'px';
    return true;
  }

  function scheduleFor(target, delayMs) {
    if (!target || isElementDisabled(target)) {
      hide();
      return;
    }
    const text = getTooltipText(target);
    if (!text) return;

    if (activeTarget !== target) {
      hide();
      activeTarget = target;
      // 悬停期间暂存原生 title 防止双提示，离开时立即原样还原
      const rawTitle = target.getAttribute('title');
      if (rawTitle && rawTitle.trim()) {
        stashedTitleTarget = target;
        stashedTitleText = rawTitle.trim();
        target.removeAttribute('title');
      }
    }

    if (timerId) clearTimeout(timerId);
    const wait = typeof delayMs === 'number' && delayMs >= 0 ? delayMs : DELAY_MS;
    timerId = setTimeout(() => {
      timerId = null;
      if (activeTarget === target && target.isConnected && !isElementDisabled(target)) {
        showNow(target);
      }
    }, wait);
  }

  function findTipTarget(node) {
    if (!node || typeof node.closest !== 'function') return null;
    const hit = node.closest(TIP_SELECTOR);
    if (!hit) return null;
    return hit;
  }

  function install(doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d || installed) return;
    installed = true;

    d.addEventListener('pointerover', (e) => {
      const target = findTipTarget(e.target);
      if (!target) {
        if (activeTarget && (!e.target || !activeTarget.contains(e.target))) hide();
        return;
      }
      if (target === activeTarget) return;
      scheduleFor(target, DELAY_MS);
    }, { passive: true });

    d.addEventListener('pointerout', (e) => {
      if (!activeTarget) return;
      const related = e.relatedTarget;
      if (related && activeTarget.contains(related)) return;
      hide();
    }, { passive: true });

    d.addEventListener('pointerdown', () => hide(), { passive: true });
    d.addEventListener('scroll', () => hide(), { passive: true, capture: true });
    d.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hide();
    }, { passive: true });

    // 键盘 Tab 聚焦（仅 focus-visible）也在 0.5s 后给出提示
    d.addEventListener('focusin', (e) => {
      const target = findTipTarget(e.target);
      if (!target) return;
      let isFocusVisible = false;
      try { isFocusVisible = target.matches(':focus-visible'); } catch (_) {}
      if (isFocusVisible) scheduleFor(target, DELAY_MS);
    }, { passive: true });

    d.addEventListener('focusout', () => hide(), { passive: true });
    window.addEventListener('blur', () => hide(), { passive: true });
  }

  const api = {
    DELAY_MS,
    TIP_SELECTOR,
    computePosition,
    install,
    scheduleFor,
    showNow,
    hide,
    getState: () => ({
      visible: Boolean(tipEl && tipEl.classList.contains('visible')),
      text: tipEl ? tipEl.textContent : '',
      pending: Boolean(timerId),
      delayMs: DELAY_MS,
    }),
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.UiTooltip = api;
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => install(document));
      } else {
        install(document);
      }
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
