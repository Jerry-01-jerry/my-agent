// C8 / C8F 公共轻量弹性滚动（橡皮筋效果，全 App 统一复用）：
// - 监听一律 passive，绝不拦截原生 overflow:auto 滚轮与触控板惯性；
// - 区分手指主动拖动与 Mac 触控板松手惯性（delta 连续衰减或方向反转即判定松手）：
//   * 手指拖动触顶/触底：跟手、越拉越重（最大拉伸 36px）；
//   * 松手进入惯性：不再累加拉伸、立刻以 220ms 弹性曲线回弹；
//   * 中途快甩惯性撞顶/撞底：只给轻量过冲（≤ 12px）后立刻弹回；
// - prefers-reduced-motion: reduce 时自动关闭；
// - 自动跳过 textarea / input / select / canvas / contenteditable / [data-no-rubber="true"]；
// - 提供 reset(el) 确保新消息贴底时不受弹性偏移干扰。
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.UiRubberScroll = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  const MAX_PULL_PX = 36;
  const MOMENTUM_OVERSHOOT_MAX_PX = 12;
  const STIFFNESS = 115;
  const SNAP_BACK_DELAY_MS = 50;
  const SNAP_BACK_MS = 220;
  const OVERSHOOT_HOLD_MS = 45;
  const GESTURE_GAP_MS = 140;
  const MOMENTUM_DECAY_RATIO = 0.985;
  const MOMENTUM_DECAY_STEPS = 2;
  const SNAP_BACK_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const OVERSHOOT_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)';
  const DEFAULT_SELECTORS = [
    '#log',
    '#group-log',
    '#leader-log',
    '#v32-project-tree',
    '#member-collab-panel',
    '#v32-popover',
    '.v32-plan-details',
    '.c4-role-card',
    '[data-rubber-scroll="true"]',
  ];

  const states = new WeakMap();

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  function isReducedMotion() {
    try {
      return Boolean(
        root &&
        typeof root.matchMedia === 'function' &&
        root.matchMedia('(prefers-reduced-motion: reduce)').matches
      );
    } catch (_) {
      return false;
    }
  }

  function isInsideExcludedControl(target, container) {
    let cur = target;
    while (cur && cur !== container) {
      if (cur.nodeType === 1) {
        const tag = cur.tagName;
        if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || tag === 'CANVAS') {
          return true;
        }
        if (cur.isContentEditable) return true;
        if (cur.getAttribute && cur.getAttribute('data-no-rubber') === 'true') return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  function computeDampedOffset(rawPull, maxPull = MAX_PULL_PX, stiffness = STIFFNESS) {
    if (!rawPull) return 0;
    const sign = rawPull > 0 ? 1 : -1;
    const mag = Math.abs(rawPull);
    const val = maxPull * (1 - Math.exp(-mag / stiffness));
    return Math.round(sign * val * 100) / 100;
  }

  function computeMomentumOvershoot(deltaY, maxOvershoot = MOMENTUM_OVERSHOOT_MAX_PX) {
    const mag = Math.abs(Number(deltaY) || 0);
    if (mag < 0.5) return 0;
    // deltaY < 0（向上惯性撞顶）→ 正向微过冲；deltaY > 0（向下惯性撞底）→ 负向微过冲
    const sign = deltaY < 0 ? 1 : -1;
    const val = Math.min(maxOvershoot, Math.max(3, mag * 0.34));
    return Math.round(sign * val * 100) / 100;
  }

  function resetGestureTracker(st) {
    st.lastWheelAt = 0;
    st.lastAbsDelta = 0;
    st.lastDir = 0;
    st.decayCount = 0;
    st.inMomentum = false;
    st.overshootFired = false;
  }

  function clearTransform(el, st) {
    if (!el || !st) return;
    st.rawPull = 0;
    st.offset = 0;
    st.snapping = false;
    if (st.snapTimer) { clearTimeout(st.snapTimer); st.snapTimer = null; }
    if (st.overshootTimer) { clearTimeout(st.overshootTimer); st.overshootTimer = null; }
    if (st.cleanTimer) { clearTimeout(st.cleanTimer); st.cleanTimer = null; }
    if (st.rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(st.rafId);
      st.rafId = null;
    }
    el.style.transition = '';
    el.style.transform = '';
    el.removeAttribute('data-rubber-active');
  }

  function snapBack(el, st) {
    if (!el || !st) return;
    if (st.snapTimer) { clearTimeout(st.snapTimer); st.snapTimer = null; }
    if (st.overshootTimer) { clearTimeout(st.overshootTimer); st.overshootTimer = null; }
    if (st.rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(st.rafId);
      st.rafId = null;
    }
    if (st.offset === 0 && st.rawPull === 0 && !el.getAttribute('data-rubber-active')) {
      clearTransform(el, st);
      return;
    }
    if (st.snapping) return;
    st.rawPull = 0;
    st.offset = 0;
    st.snapping = true;
    el.style.transition = `transform ${SNAP_BACK_MS}ms ${SNAP_BACK_EASING}`;
    el.style.transform = 'translate3d(0, 0, 0)';
    if (st.cleanTimer) clearTimeout(st.cleanTimer);
    st.cleanTimer = setTimeout(() => {
      if (st.rawPull === 0 && st.offset === 0) {
        clearTransform(el, st);
      }
    }, SNAP_BACK_MS + 16);
  }

  function triggerMomentumOvershoot(el, st, dy) {
    if (st.overshootFired || st.snapping) return;
    const overshoot = computeMomentumOvershoot(dy, MOMENTUM_OVERSHOOT_MAX_PX);
    if (!overshoot) return;
    st.overshootFired = true;
    st.rawPull = 0;
    st.offset = overshoot;
    if (st.cleanTimer) { clearTimeout(st.cleanTimer); st.cleanTimer = null; }
    if (st.snapTimer) { clearTimeout(st.snapTimer); st.snapTimer = null; }
    if (st.overshootTimer) { clearTimeout(st.overshootTimer); st.overshootTimer = null; }
    el.style.transition = `transform ${OVERSHOOT_HOLD_MS}ms ${OVERSHOOT_EASING}`;
    el.style.transform = `translate3d(0, ${overshoot}px, 0)`;
    el.setAttribute('data-rubber-active', '1');
    st.overshootTimer = setTimeout(() => {
      st.overshootTimer = null;
      snapBack(el, st);
    }, OVERSHOOT_HOLD_MS);
  }

  function applyOffset(el, st) {
    st.rafId = null;
    if (st.snapping) return;
    if (st.offset === 0) {
      clearTransform(el, st);
      return;
    }
    el.style.transition = 'none';
    el.style.transform = `translate3d(0, ${st.offset}px, 0)`;
    el.setAttribute('data-rubber-active', '1');
  }

  // 更新手指拖动 vs 松手惯性判定；返回 { inMomentum, reversed }
  function classifyWheelMomentum(st, dy, ts) {
    const absDy = Math.abs(dy);
    const dir = dy > 0 ? 1 : -1;
    const dt = st.lastWheelAt ? (ts - st.lastWheelAt) : 9999;
    let reversed = false;

    if (dt > GESTURE_GAP_MS) {
      // 间隔超过 140ms：新的一次手势
      st.decayCount = 0;
      st.inMomentum = false;
      st.overshootFired = false;
    } else if (st.lastDir !== 0 && dir !== st.lastDir) {
      // 方向反转：立刻结束旧拉伸并按新方向重新计数
      reversed = true;
      st.decayCount = 0;
      st.inMomentum = false;
      st.overshootFired = false;
    } else if (st.inMomentum) {
      // 已处于惯性阶段：只有显著加速（用户重新放上手指滑）才退出惯性
      if (absDy > st.lastAbsDelta * 1.35 + 4) {
        st.inMomentum = false;
        st.decayCount = 0;
        st.overshootFired = false;
      }
    } else if (dt <= 60 && st.lastAbsDelta > 0) {
      if (absDy < st.lastAbsDelta * MOMENTUM_DECAY_RATIO) {
        st.decayCount += 1;
        if (st.decayCount >= MOMENTUM_DECAY_STEPS) {
          st.inMomentum = true;
        }
      } else if (absDy > st.lastAbsDelta * 1.02) {
        st.decayCount = 0;
      }
    }

    st.lastWheelAt = ts;
    st.lastAbsDelta = absDy;
    st.lastDir = dir;
    return { inMomentum: st.inMomentum, reversed };
  }

  function attach(el, opts = {}) {
    if (!el || el.nodeType !== 1) return null;
    if (el.getAttribute && el.getAttribute('data-no-rubber') === 'true') return null;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return null;
    if (states.has(el)) return states.get(el).handle;

    const maxPull = Number(opts.maxPull) > 0 ? Number(opts.maxPull) : MAX_PULL_PX;
    const stiffness = Number(opts.stiffness) > 0 ? Number(opts.stiffness) : STIFFNESS;
    const st = {
      rawPull: 0,
      offset: 0,
      snapping: false,
      snapTimer: null,
      overshootTimer: null,
      cleanTimer: null,
      rafId: null,
      lastWheelAt: 0,
      lastAbsDelta: 0,
      lastDir: 0,
      decayCount: 0,
      inMomentum: false,
      overshootFired: false,
      handle: null,
    };

    const onWheel = (e) => {
      if (!e || isReducedMotion()) return;
      if (Math.abs(e.deltaY) < 0.5 || Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.4) return;
      if (isInsideExcludedControl(e.target, el)) return;

      const dy = e.deltaY;
      const { inMomentum, reversed } = classifyWheelMomentum(st, dy, nowMs());

      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const top = el.scrollTop;
      const atTop = top <= 0.5;
      const atBottom = top >= maxScroll - 0.5;

      // 向下拉（deltaY < 0 且触顶）→ 正向偏移；向上拉（deltaY > 0 且触底）→ 负向偏移
      const pullingTop = atTop && dy < 0;
      const pullingBottom = atBottom && dy > 0;

      if (pullingTop || pullingBottom) {
        // ① 已进入松手惯性阶段：
        //    - 若之前已经在边界被拉出（offset/rawPull != 0），不再增加拉伸，立刻回弹；
        //    - 若是中途甩动以惯性刚撞到边界（尚未拉伸过），只给 ≤ 12px 轻量过冲后立刻弹回。
        if (inMomentum) {
          if (st.snapping || st.overshootFired) return;
          if (st.offset !== 0 || st.rawPull !== 0) {
            st.overshootFired = true;
            snapBack(el, st);
          } else {
            triggerMomentumOvershoot(el, st, dy);
          }
          return;
        }

        // 手指主动拖动中（非惯性）
        if (st.cleanTimer) { clearTimeout(st.cleanTimer); st.cleanTimer = null; }
        if (st.overshootTimer) { clearTimeout(st.overshootTimer); st.overshootTimer = null; }
        st.snapping = false;
        const delta = Math.max(-50, Math.min(50, -dy * 0.42));
        if (reversed || (st.rawPull > 0 && delta < 0) || (st.rawPull < 0 && delta > 0)) {
          st.rawPull = 0;
        }
        st.rawPull = Math.max(-stiffness * 4, Math.min(stiffness * 4, st.rawPull + delta));
        st.offset = computeDampedOffset(st.rawPull, maxPull, stiffness);
        if (!st.rafId && typeof requestAnimationFrame === 'function') {
          st.rafId = requestAnimationFrame(() => applyOffset(el, st));
        } else if (typeof requestAnimationFrame !== 'function') {
          applyOffset(el, st);
        }
        if (st.snapTimer) clearTimeout(st.snapTimer);
        st.snapTimer = setTimeout(() => snapBack(el, st), SNAP_BACK_DELAY_MS);
      } else if (st.offset !== 0 || st.rawPull !== 0) {
        snapBack(el, st);
      }
    };

    const onScroll = () => {
      if (st.offset !== 0 && el.scrollTop > 1 && el.scrollTop < Math.max(0, el.scrollHeight - el.clientHeight) - 1) {
        clearTransform(el, st);
      }
    };

    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    el.dataset.rubberBound = '1';

    const handle = {
      reset: () => {
        resetGestureTracker(st);
        clearTransform(el, st);
      },
      getOffset: () => st.offset,
      detach: () => {
        resetGestureTracker(st);
        clearTransform(el, st);
        el.removeEventListener('wheel', onWheel);
        el.removeEventListener('scroll', onScroll);
        delete el.dataset.rubberBound;
        states.delete(el);
      },
    };
    st.handle = handle;
    states.set(el, st);
    return handle;
  }

  function reset(el) {
    const st = el && states.get(el);
    if (st) {
      resetGestureTracker(st);
      clearTransform(el, st);
    }
  }

  function detach(el) {
    const st = el && states.get(el);
    if (st && st.handle) st.handle.detach();
  }

  function attachAll(container, selectors) {
    const scope = container || (typeof document !== 'undefined' ? document : null);
    if (!scope || typeof scope.querySelectorAll !== 'function') return 0;
    const list = Array.isArray(selectors) && selectors.length ? selectors : DEFAULT_SELECTORS;
    let count = 0;
    for (const sel of list) {
      const nodes = scope.querySelectorAll(sel);
      for (const n of nodes) {
        if (attach(n)) count++;
      }
    }
    return count;
  }

  function observeDynamic(container) {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return null;
    const target = container || document.body;
    if (!target) return null;
    const obs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (!node || node.nodeType !== 1) continue;
          if (node.matches && (node.matches('.v32-plan-details') || node.matches('.c4-role-card') || node.matches('[data-rubber-scroll="true"]'))) {
            attach(node);
          }
          if (node.querySelectorAll) {
            node.querySelectorAll('.v32-plan-details, .c4-role-card, [data-rubber-scroll="true"]').forEach((child) => attach(child));
          }
        }
      }
    });
    obs.observe(target, { childList: true, subtree: true });
    return obs;
  }

  return {
    MAX_PULL_PX,
    MOMENTUM_OVERSHOOT_MAX_PX,
    STIFFNESS,
    SNAP_BACK_MS,
    SNAP_BACK_DELAY_MS,
    isReducedMotion,
    computeDampedOffset,
    computeMomentumOvershoot,
    classifyWheelMomentum,
    attach,
    attachAll,
    observeDynamic,
    reset,
    detach,
  };
});
