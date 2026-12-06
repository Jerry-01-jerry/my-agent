'use strict';

(() => {
  const api = window.hudApi;
  const logos = window.MY_AGENT_LOGOS || {};
  const uiLogosMap = (window.UiLogos && window.UiLogos.LOGOS) || {};
  const hud = document.getElementById('hud');
  const strip = document.getElementById('strip');
  const panel = document.getElementById('panel');
  const toast = document.getElementById('toast');
  const toastDot = document.getElementById('toast-dot');
  const toastWho = document.getElementById('toast-who');
  const toastSay = document.getElementById('toast-say');
  const toastOk = document.getElementById('toast-ok');

  const CIRCUMFERENCE = 100.5;
  const RING_COLORS = {
    openai: '#ececf1',
    gpt: '#ececf1',
    codex: '#ececf1',
    gemini: 'url(#gemg)',
    gem: 'url(#gemg)',
    zhipu: 'url(#zpg)',
    glm: 'url(#zpg)',
    zp: 'url(#zpg)',
    deepseek: '#4d6bfe',
    ds: '#4d6bfe',
    kimi: 'url(#kimig)',
    doubao: '#68b5ff',
    qwen: '#7a5cff',
    claude: '#d97757',
  };

  const PLANE_SVG = '<svg viewBox="0 0 24 24"><path d="M2 11.5 22 3l-7.5 19-3.2-7.6L2 11.5Z" fill="#fff"/><path d="M11.3 14.4 22 3" stroke="#bbb" stroke-width="1.2"/></svg>';
  const FOLDER_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2.2h7.5A2.5 2.5 0 0 1 21 8.7v8.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5Z"/></svg>';

  const state = {
    dock: 'right',
    dockAnchor: null,
    projects: [],
    open: false,
  };

  let press = null;
  let hoverTimer = null;
  let toastTimer = null;
  let lastHitRegions = '';

  function publishHitRegions(hoverOpen) {
    if (!api) return;
    const rect = (el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, y, width, height };
    };
    const regions = { hud: rect(hud), toast: toast.classList.contains('show') ? rect(toast) : null };
    const encoded = JSON.stringify(regions);
    if (encoded === lastHitRegions && hoverOpen === undefined) return;
    lastHitRegions = encoded;
    api.setHitRegions({ ...regions, hoverOpen });
  }

  function normKey(id) {
    const k = String(id || '').toLowerCase();
    if (k === 'gpt' || k === 'codex') return 'openai';
    if (k === 'gem') return 'gemini';
    if (k === 'zp' || k === 'glm') return 'zhipu';
    if (k === 'ds') return 'deepseek';
    return k;
  }

  function createAvatarEl(projectId, member) {
    const wrap = document.createElement('div');
    wrap.className = 'av';
    wrap.dataset.k = `${projectId}-${member.id}`;

    const q = Math.max(0, Math.min(100, Number.isFinite(member.q) ? member.q : 100));
    const dash = ((CIRCUMFERENCE * q) / 100).toFixed(1);
    const ringColor = RING_COLORS[normKey(member.id)] || '#ececf1';

    const ring = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    ring.setAttribute('class', 'ring');
    ring.setAttribute('viewBox', '0 0 34 34');
    ring.innerHTML = `<circle cx="17" cy="17" r="16" stroke="rgba(255,255,255,.12)" stroke-width="2" fill="none"/><circle cx="17" cy="17" r="16" stroke="${ringColor}" stroke-width="2" fill="none" stroke-linecap="round" stroke-dasharray="${dash} ${CIRCUMFERENCE}"/>`;
    wrap.appendChild(ring);

    const pl = document.createElement('div');
    pl.className = 'pl';
    const nk = normKey(member.id);
    const svg = (typeof logos.getLogoSvg === 'function' ? logos.getLogoSvg(member.id) : '')
      || (uiLogosMap[nk] && uiLogosMap[nk].svg)
      || '';
    if (svg) {
      pl.innerHTML = svg;
    } else if (nk === 'doubao') {
      pl.classList.add('pl-doubao');
      pl.textContent = '豆';
    } else if (nk === 'qwen') {
      pl.classList.add('pl-qwen');
      pl.textContent = '千';
    } else {
      pl.textContent = String(member.name || member.id || '?').slice(0, 2).toUpperCase();
    }
    wrap.appendChild(pl);

    const st = document.createElement('span');
    const stClass = ['work', 'wait', 'pass'].includes(member.st) ? member.st : 'wait';
    st.className = `st ${stClass}`;
    wrap.appendChild(st);

    return wrap;
  }

  // X13 / X19 (#69)：细线条文件夹图标、与主窗口同色（非白底大方块），保留待批准角标
  function createProjectIconEl(project, opts = {}) {
    const el = document.createElement('div');
    el.className = 'picon' + (opts.idleGroup ? ' idle-group' : (project.idle ? ' is-idle' : ''));
    el.innerHTML = FOLDER_SVG;
    if (opts.idleGroup && opts.count > 1) {
      el.dataset.idleGroup = 'true';
      const cnt = document.createElement('span');
      cnt.className = 'count-badge';
      cnt.textContent = String(opts.count);
      el.appendChild(cnt);
    } else if (project.badge > 0) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = String(project.badge);
      el.appendChild(badge);
    }
    return el;
  }

  function layoutHud() {
    if (state.dock === 'top') {
      panel.style.width = `${Math.max(330, strip.offsetWidth || 330)}px`;
    } else {
      panel.style.width = '';
    }
    const target = state.open ? panel : strip;
    const w = Math.max(52, target.offsetWidth || 52);
    const h = Math.max(52, Math.min(520, target.offsetHeight || 52));
    hud.style.width = `${w}px`;
    hud.style.height = `${h}px`;

    const W = window.innerWidth;
    const H = window.innerHeight;
    let x;
    let y;
    if (state.dock === 'right') {
      x = Math.max(8, W - 10 - w);
      y = Math.max(8, Math.min(H - h - 8, (state.dockAnchor ?? H / 2) - h / 2));
    } else if (state.dock === 'left') {
      x = 10;
      y = Math.max(8, Math.min(H - h - 8, (state.dockAnchor ?? H / 2) - h / 2));
    } else {
      x = Math.max(8, Math.min(W - w - 8, (state.dockAnchor ?? W / 2) - w / 2));
      y = 10;
    }
    hud.style.left = `${x}px`;
    hud.style.top = `${y}px`;
    publishHitRegions();
  }

  function setOpen(next) {
    state.open = Boolean(next);
    hud.classList.toggle('open', state.open);
    if (state.open) toast.classList.remove('show');
    layoutHud();
  }

  function applyDockClass(dock) {
    state.dock = ['left', 'top', 'right'].includes(dock) ? dock : 'right';
    hud.className = `hud dock-${state.dock}${state.open ? ' open' : ''}${press?.moving ? ' drag' : ''}`;
    requestAnimationFrame(layoutHud);
  }

  function render() {
    const projects = Array.isArray(state.projects) && state.projects.length
      ? state.projects
      : [{
          id: 'default',
          icon: 'm',
          name: 'my-agent',
          step: '就绪',
          prog: 0,
          idle: true,
          badge: 0,
          members: [
            { id: 'deepseek', name: 'DeepSeek', role: '成员', q: 100, st: 'wait', line: '空闲' },
          ],
          card: null,
        }];

    const many = projects.length > 3;
    const activeProjects = projects.filter((p) => !p.idle);
    const idleProjects = projects.filter((p) => p.idle);
    const orderedProjects = [...activeProjects, ...idleProjects];

    // Collapsed strip：超过 3 个项目时，空闲项目合并为一个文件夹图标（#69）
    strip.innerHTML = '';
    const stripBlocks = [];
    if (many && idleProjects.length > 1) {
      activeProjects.forEach((p) => stripBlocks.push({ type: 'project', project: p }));
      stripBlocks.push({ type: 'idle-group', projects: idleProjects });
    } else {
      orderedProjects.forEach((p) => stripBlocks.push({ type: 'project', project: p }));
    }

    stripBlocks.forEach((block, idx) => {
      if (idx > 0) {
        const gap = document.createElement('div');
        gap.className = 'gap';
        strip.appendChild(gap);
      }
      if (block.type === 'idle-group') {
        const groupIcon = createProjectIconEl({ idle: true, badge: 0 }, { idleGroup: true, count: block.projects.length });
        groupIcon.title = `${block.projects.length} 个空闲项目`;
        strip.appendChild(groupIcon);
        return;
      }
      const p = block.project;
      const picon = createProjectIconEl(p);
      picon.title = p.name;
      strip.appendChild(picon);
      if (!(many && p.idle)) {
        (p.members || []).forEach((m) => {
          strip.appendChild(createAvatarEl(p.id, m));
        });
      }
    });

    // X13 / X19：照定稿 hud.html 删掉「左/上/右」切换按钮，直接按住拖动吸边
    panel.innerHTML = '';

    orderedProjects.forEach((p) => {
      const proj = document.createElement('div');
      proj.className = `proj${many && p.idle ? ' idle' : ''}`;

      const head = document.createElement('div');
      head.className = 'head';
      head.appendChild(createProjectIconEl(p));
      const htx = document.createElement('div');
      htx.className = 'tx';
      const hnm = document.createElement('div');
      hnm.className = 'nm';
      hnm.textContent = p.name || '未命名项目';
      const hsmall = document.createElement('small');
      hsmall.textContent = p.step || (p.idle ? '空闲' : '进行中');
      hnm.appendChild(hsmall);
      htx.appendChild(hnm);

      const prog = document.createElement('div');
      prog.className = 'prog';
      const fill = document.createElement('i');
      fill.style.width = `${Math.max(0, Math.min(100, Number(p.prog) || 0))}%`;
      prog.appendChild(fill);
      htx.appendChild(prog);
      head.appendChild(htx);
      head.addEventListener('click', () => {
        if (api && api.focusProject) api.focusProject(p.id);
      });
      proj.appendChild(head);

      if (!(many && p.idle)) {
        (p.members || []).forEach((m) => {
          const row = document.createElement('div');
          row.className = 'row';
          row.appendChild(createAvatarEl(p.id, m));
          const tx = document.createElement('div');
          tx.className = 'tx';
          const nm = document.createElement('div');
          nm.className = 'nm';
          nm.textContent = m.name || m.id;
          const sm = document.createElement('small');
          const roleText = ({ '负责人': '项目经理', '写手': '工程师', '测试员': '测试工程师', '复核员': '评审专家', '审查员': '评审专家' })[m.role] || m.role || '成员';
          sm.textContent = Number.isFinite(m.q) ? `${roleText} 剩 ${m.q}%` : roleText;
          nm.appendChild(sm);
          const ln = document.createElement('div');
          ln.className = `ln${m.say ? ' say' : ''}`;
          ln.dataset.l = `${p.id}-${m.id}`;
          ln.textContent = m.line || '空闲';
          tx.appendChild(nm);
          tx.appendChild(ln);
          row.appendChild(tx);
          proj.appendChild(row);
        });
      }

      if (p.card && p.card.title) {
        const card = document.createElement('div');
        card.className = 'card';
        const ct = document.createElement('div');
        ct.className = 't';
        ct.textContent = p.card.title;
        const cm = document.createElement('div');
        cm.className = 'm';
        cm.textContent = p.card.meta || '';
        const btns = document.createElement('div');
        btns.className = 'btns';

        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'btn w';
        okBtn.textContent = p.card.approveLabel || '批准';
        okBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (api && api.approvePending) {
            api.approvePending({ spaceId: p.id, actionId: p.card.actionId || null, kind: p.card.kind || 'plan' });
          }
        });

        const viewBtn = document.createElement('button');
        viewBtn.type = 'button';
        viewBtn.className = 'btn';
        viewBtn.textContent = '打开看看';
        viewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (api && api.focusProject) api.focusProject(p.id);
        });

        btns.appendChild(okBtn);
        btns.appendChild(viewBtn);
        card.appendChild(ct);
        card.appendChild(cm);
        card.appendChild(btns);
        proj.appendChild(card);
      }

      panel.appendChild(proj);
    });

    requestAnimationFrame(layoutHud);
  }

  function findVisibleAvatar(key) {
    const scope = state.open ? panel : strip;
    return scope.querySelector(`.av[data-k="${CSS.escape(key)}"]`);
  }

  function flyPaperPlane(fromKey, toKey) {
    const from = findVisibleAvatar(fromKey);
    const to = findVisibleAvatar(toKey);
    if (!from || !to) return;
    const a = from.getBoundingClientRect();
    const b = to.getBoundingClientRect();
    const p0 = [a.left + a.width / 2, a.top + a.height / 2];
    const p2 = [b.left + b.width / 2, b.top + b.height / 2];
    const mx = (p0[0] + p2[0]) / 2;
    const my = (p0[1] + p2[1]) / 2;
    let p1;
    if (state.dock === 'top') p1 = [mx, my + 70];
    else if (state.dock === 'left') p1 = [Math.max(p0[0], p2[0]) + (state.open ? 50 : 90), my - 16];
    else p1 = [Math.min(p0[0], p2[0]) - 90, my - 16];

    const pl = document.createElement('div');
    pl.className = 'plane';
    pl.innerHTML = PLANE_SVG;
    document.body.appendChild(pl);

    const T = 950;
    const st = performance.now();
    let lt = 0;
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

    function step(now) {
      const t = Math.min(1, (now - st) / T);
      const e = ease(t);
      const u = 1 - e;
      const x = u * u * p0[0] + 2 * u * e * p1[0] + e * e * p2[0];
      const y = u * u * p0[1] + 2 * u * e * p1[1] + e * e * p2[1];
      const dx = 2 * u * (p1[0] - p0[0]) + 2 * e * (p2[0] - p1[0]);
      const dy = 2 * u * (p1[1] - p0[1]) + 2 * e * (p2[1] - p1[1]);
      const sc = t < 0.15 ? t / 0.15 : (t > 0.9 ? 1 - ((t - 0.9) / 0.1) * 0.6 : 1);
      pl.style.left = `${x}px`;
      pl.style.top = `${y}px`;
      pl.style.transform = `rotate(${Math.atan2(dy, dx) * 180 / Math.PI + 22}deg) scale(${0.6 + 0.5 * sc})`;

      if (now - lt > 48 && t < 0.9) {
        lt = now;
        const d = document.createElement('div');
        d.className = 'trail';
        d.style.left = `${x}px`;
        d.style.top = `${y}px`;
        document.body.appendChild(d);
        requestAnimationFrame(() => {
          d.style.opacity = '0';
          d.style.transform = 'scale(.3)';
        });
        setTimeout(() => d.remove(), 650);
      }

      if (t < 1) {
        requestAnimationFrame(step);
      } else {
        pl.remove();
        const ring = document.createElement('div');
        ring.className = 'land';
        ring.style.left = `${p2[0]}px`;
        ring.style.top = `${p2[1]}px`;
        document.body.appendChild(ring);
        setTimeout(() => ring.remove(), 650);
        document.querySelectorAll(`.av[data-k="${CSS.escape(toKey)}"]`).forEach((v) => {
          v.classList.remove('got');
          void v.offsetWidth;
          v.classList.add('got');
        });
      }
    }
    requestAnimationFrame(step);
  }

  function showToast(payload = {}) {
    toastWho.textContent = payload.who || 'my-agent';
    toastDot.style.background = payload.color || '#c38cff';
    toastSay.textContent = payload.say || '这一步完成了。';
    toastOk.textContent = payload.ok || '';

    const r = hud.getBoundingClientRect();
    let x;
    let y;
    if (state.dock === 'right') {
      x = Math.max(8, r.left - 268);
      y = Math.max(12, r.top + r.height * 0.35);
    } else if (state.dock === 'left') {
      x = Math.min(window.innerWidth - 264, r.right + 12);
      y = Math.max(12, r.top + r.height * 0.35);
    } else {
      x = Math.max(8, Math.min(window.innerWidth - 264, r.left + r.width / 2 - 128));
      y = r.bottom + 12;
    }
    toast.style.left = `${x}px`;
    toast.style.top = `${y}px`;
    toast.classList.add('show');
    publishHitRegions();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
      publishHitRegions();
    }, 4200);
  }

  // Native hit testing still sees the cursor while the transparent window is click-through.
  function onHover(hovered) {
    clearTimeout(hoverTimer);
    if (press || hovered === state.open) return;
    hoverTimer = setTimeout(() => {
      setOpen(hovered);
      publishHitRegions(hovered);
    }, hovered ? 180 : 260);
  }

  // The main process tracks the cursor while the native panel is moving.
  hud.addEventListener('mousedown', (e) => {
    if (!api || press || e.button !== 0 || e.target.closest('button, .btn')) return;
    e.preventDefault();
    clearTimeout(hoverTimer);
    press = {
      head: e.target.closest('.head'),
      moving: false,
    };
    api.drag('press', state.open);
  });

  window.addEventListener('mouseup', (e) => {
    if (!press || e.button !== 0) return;
    press.releasedOnHead = press.head?.contains(document.elementFromPoint(e.clientX, e.clientY));
    api.drag('release');
  });

  function onDragState({ finished, moving }) {
    if (!press) return;
    if (!finished) {
      press.moving = moving;
      hud.classList.toggle('drag', moving);
      return;
    }
    const { head, releasedOnHead } = press;
    press = null;
    hud.classList.remove('drag');
    if (moving) setOpen(false);
    else if (!head) setOpen(!state.open);
    else if (releasedOnHead) head.click();
  }

  window.addEventListener('resize', layoutHud);
  hud.addEventListener('transitionend', () => publishHitRegions());
  new ResizeObserver(() => publishHitRegions()).observe(hud);

  if (window.UiRubberScroll && panel) {
    window.UiRubberScroll.attach(panel);
  }

  // Subscribe to real snapshots & events
  if (api) {
    api.onHover(onHover);
    api.onDragState(onDragState);
    if (api.onUpdate) {
      api.onUpdate((snap) => {
        if (!snap || typeof snap !== 'object') return;
        if (snap.visible === false) {
          clearTimeout(hoverTimer);
          press = null;
          setOpen(false);
        }
        if (snap.dock) state.dock = snap.dock;
        if (Number.isFinite(snap.dockAnchor)) state.dockAnchor = snap.dockAnchor;
        if (Array.isArray(snap.projects)) state.projects = snap.projects;
        applyDockClass(state.dock);
        render();
      });
    }
    if (api.onDispatchAnim) {
      api.onDispatchAnim((ev) => {
        if (ev && ev.fromKey && ev.toKey) flyPaperPlane(ev.fromKey, ev.toKey);
      });
    }
    if (api.onToast) {
      api.onToast((payload) => showToast(payload));
    }
    api.getSnapshot().then((snap) => {
      if (snap && snap.dock) state.dock = snap.dock;
      if (Number.isFinite(snap?.dockAnchor)) state.dockAnchor = snap.dockAnchor;
      if (snap && Array.isArray(snap.projects)) state.projects = snap.projects;
      applyDockClass(state.dock);
      render();
    }).catch(() => {
      render();
    });
  } else {
    render();
  }
})();
