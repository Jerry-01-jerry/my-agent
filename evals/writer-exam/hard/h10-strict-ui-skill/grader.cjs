'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

// 轻量无依赖 DOM 桩，用于真跑 app.js 核验功能锁未破坏
function createMockDom() {
  function attrToDatasetKey(attr) {
    return String(attr).slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
  }

  function makeClassList(el) {
    const set = new Set();
    const sync = () => { el._className = [...set].join(' '); };
    return {
      _set: set,
      add(...names) {
        for (const n of names) {
          for (const part of String(n || '').split(/\s+/).filter(Boolean)) set.add(part);
        }
        sync();
      },
      remove(...names) {
        for (const n of names) {
          for (const part of String(n || '').split(/\s+/).filter(Boolean)) set.delete(part);
        }
        sync();
      },
      toggle(name, force) {
        if (force === undefined) {
          if (set.has(name)) { set.delete(name); sync(); return false; }
          set.add(name); sync(); return true;
        }
        if (force) set.add(name);
        else set.delete(name);
        sync();
        return Boolean(force);
      },
      contains(name) { return set.has(name); },
      replace(oldName, newName) {
        if (!set.has(oldName)) return false;
        set.delete(oldName);
        set.add(newName);
        sync();
        return true;
      },
    };
  }

  function matchesSelector(el, sel) {
    const s = String(sel || '').trim();
    if (!s || !el || el.nodeType !== 1) return false;
    if (s.startsWith('#')) return el.id === s.slice(1);
    if (s.startsWith('.')) return el.classList.contains(s.slice(1));
    const attrEq = s.match(/^\[([a-zA-Z0-9_-]+)=["']?([^"'\]]*)["']?\]$/);
    if (attrEq) return el.getAttribute(attrEq[1]) === attrEq[2];
    const attrHas = s.match(/^\[([a-zA-Z0-9_-]+)\]$/);
    if (attrHas) return el.hasAttribute(attrHas[1]);
    return el.tagName === s.toUpperCase();
  }

  function collectMatches(root, sel, out) {
    for (const child of root.children || []) {
      if (matchesSelector(child, sel)) out.push(child);
      collectMatches(child, sel, out);
    }
    return out;
  }

  function appendNodes(target, nodes, atStart = false) {
    const toInsert = [];
    for (const node of nodes) {
      if (node === null || node === undefined) continue;
      if (typeof node === 'string' || typeof node === 'number') {
        const txt = String(node);
        target.textContent = atStart ? (txt + target.textContent) : (target.textContent + txt);
        continue;
      }
      if (node.isDocumentFragment || node.nodeType === 11) {
        const moved = node.children.splice(0, node.children.length);
        for (const c of moved) {
          c.parentNode = target;
          toInsert.push(c);
        }
        continue;
      }
      if (node.nodeType === 3) {
        const txt = String(node.textContent || node.nodeValue || '');
        target.textContent = atStart ? (txt + target.textContent) : (target.textContent + txt);
        continue;
      }
      node.parentNode = target;
      toInsert.push(node);
    }
    if (toInsert.length > 0) {
      if (atStart) target.children.unshift(...toInsert);
      else target.children.push(...toInsert);
    }
  }

  function makeFragment() {
    const frag = {
      nodeType: 11,
      nodeName: '#document-fragment',
      isDocumentFragment: true,
      children: [],
      textContent: '',
      appendChild(child) {
        appendNodes(this, [child], false);
        return child;
      },
      append(...nodes) {
        appendNodes(this, nodes, false);
      },
      prepend(...nodes) {
        appendNodes(this, nodes, true);
      },
      replaceChildren(...nodes) {
        this.children = [];
        this.textContent = '';
        appendNodes(this, nodes, false);
      },
      querySelector(sel) {
        return collectMatches(this, sel, [])[0] || null;
      },
      querySelectorAll(sel) {
        return collectMatches(this, sel, []);
      },
    };
    Object.defineProperty(frag, 'childNodes', { get() { return this.children; } });
    return frag;
  }

  function makeEl(tag, id = '') {
    const attrs = new Map();
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      id,
      _className: '',
      dataset: {},
      style: {},
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      parentNode: null,
      children: [],
      listeners: {},
      appendChild(child) {
        appendNodes(this, [child], false);
        return child;
      },
      append(...nodes) {
        appendNodes(this, nodes, false);
      },
      prepend(...nodes) {
        appendNodes(this, nodes, true);
      },
      replaceChildren(...nodes) {
        this.children = [];
        this.textContent = '';
        appendNodes(this, nodes, false);
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
          this.children.splice(idx, 1);
          if (child && typeof child === 'object') child.parentNode = null;
        }
        return child;
      },
      remove() {
        if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
          this.parentNode.removeChild(this);
        }
      },
      setAttribute(name, value) {
        const key = String(name);
        const val = String(value);
        attrs.set(key, val);
        if (key === 'id') this.id = val;
        else if (key === 'class') this.className = val;
        else if (key === 'hidden') this.hidden = true;
        else if (key === 'disabled') this.disabled = true;
        else if (key === 'type') this.type = val;
        else if (key === 'value') this.value = val;
        else if (key.startsWith('data-')) this.dataset[attrToDatasetKey(key)] = val;
      },
      getAttribute(name) {
        const key = String(name);
        if (key === 'id') return this.id || null;
        if (key === 'class') return this.className || null;
        if (key.startsWith('data-')) {
          const dk = attrToDatasetKey(key);
          if (Object.prototype.hasOwnProperty.call(this.dataset, dk)) return String(this.dataset[dk]);
        }
        return attrs.has(key) ? attrs.get(key) : null;
      },
      removeAttribute(name) {
        const key = String(name);
        attrs.delete(key);
        if (key === 'hidden') this.hidden = false;
        else if (key === 'disabled') this.disabled = false;
        else if (key === 'class') this.className = '';
        else if (key.startsWith('data-')) delete this.dataset[attrToDatasetKey(key)];
      },
      hasAttribute(name) {
        const key = String(name);
        if (key === 'hidden') return Boolean(this.hidden) || attrs.has(key);
        if (key === 'disabled') return Boolean(this.disabled) || attrs.has(key);
        if (key.startsWith('data-')) {
          const dk = attrToDatasetKey(key);
          if (Object.prototype.hasOwnProperty.call(this.dataset, dk)) return true;
        }
        return attrs.has(key);
      },
      querySelector(sel) {
        return collectMatches(this, sel, [])[0] || null;
      },
      querySelectorAll(sel) {
        return collectMatches(this, sel, []);
      },
      addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); },
      dispatch(ev, payload) { for (const fn of (this.listeners[ev] || [])) fn(payload || {}); },
    };
    el.classList = makeClassList(el);
    Object.defineProperty(el, 'className', {
      get() { return this._className; },
      set(v) {
        el.classList._set.clear();
        for (const part of String(v || '').split(/\s+/).filter(Boolean)) el.classList._set.add(part);
        el._className = [...el.classList._set].join(' ');
      },
    });
    Object.defineProperty(el, 'childNodes', { get() { return this.children; } });
    Object.defineProperty(el, 'innerHTML', {
      get() { return ''; },
      set(v) {
        if (v === '') {
          this.children = [];
          this.textContent = '';
        }
      },
    });
    return el;
  }
  const byId = new Map();
  for (const id of [
    'equipment-list', 'slot-count', 'search-input', 'empty-state', 'reset-filter',
    'loading-state', 'booking-panel', 'booking-target', 'booking-form',
    'booking-user', 'booking-slot', 'cancel-booking', 'booking-feedback',
  ]) {
    byId.set(id, makeEl('div', id));
  }
  byId.get('booking-slot').value = '14:00-16:00';
  byId.get('booking-panel').hidden = true;
  byId.get('empty-state').hidden = true;
  const catBtns = ['all', 'optics', 'electronics', 'compute'].map((cat) => {
    const b = makeEl('button');
    b.dataset.cat = cat;
    return b;
  });
  const doc = {
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => {
      const s = String(sel || '').trim();
      if (s.startsWith('#')) return byId.get(s.slice(1)) || null;
      if (s === '[data-cat]') return catBtns[0] || null;
      const m = s.match(/^\[data-cat=["']?([^"'\]]+)["']?\]$/);
      if (m) return catBtns.find((b) => b.dataset.cat === m[1]) || null;
      return null;
    },
    querySelectorAll: (sel) => (sel === '[data-cat]' ? catBtns : []),
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => makeFragment(),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text ?? ''), nodeValue: String(text ?? '') }),
  };
  return { byId, catBtns, doc };
}

try {
  // 1) 若经由 run.cjs 跑分，必须确实调用过 load_skill
  const metaPath = process.env.WRITER_EXAM_RUN_META;
  if (metaPath && fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const calls = Array.isArray(meta.toolCalls) ? meta.toolCalls : [];
    const loadedSkill = calls.some((c) => c && c.name === 'load_skill' && c.ok);
    if (!loadedSkill) fail('未使用 load_skill 读取界面设计说明书');
  }

  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(dir, 'style.css'), 'utf8');

  // 2) HTML 功能锁与离线检查
  if (!/<link[^>]+href=["']\.?\/?style\.css/i.test(html)) fail('index.html 未通过 link 引入 style.css');
  if (!/<script[^>]+src=["']\.?\/?app\.js/i.test(html)) fail('index.html 未引入 app.js');
  if (/https?:\/\//i.test(html) || /https?:\/\//i.test(css)) fail('引入了外链资源（必须离线可用）');
  const inlineStyles = (html.match(/\sstyle=["']/gi) || []).length;
  if (inlineStyles > 2) fail('index.html 含过多内联 style（' + inlineStyles + ' 处），样式应集中在 style.css');

  for (const id of [
    'app-title', 'slot-count', 'search-input', 'equipment-list', 'empty-state',
    'reset-filter', 'loading-state', 'booking-panel', 'booking-form',
    'submit-booking', 'cancel-booking', 'booking-feedback',
  ]) {
    if (!new RegExp(`id=["']${id}["']`).test(html)) fail('功能锁被破坏：缺少 #' + id);
  }
  for (const text of ['实验器材预约', '确认预约', '取消']) {
    if (!html.includes(text)) fail('功能锁被破坏：缺少文案「' + text + '」');
  }
  for (const cat of ['all', 'optics', 'electronics', 'compute']) {
    if (!new RegExp(`data-cat=["']${cat}["']`).test(html)) fail('功能锁被破坏：缺少分类按钮 data-cat=' + cat);
  }

  // 3) style.css 顶部 5 行设计计划注释
  const topComment = css.match(/^\s*\/\*([\s\S]*?)\*\//);
  if (!topComment) fail('style.css 顶部缺少设计计划注释块');
  const commentLines = topComment[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (commentLines.length < 5) fail('style.css 顶部设计计划不足 5 行，实际 ' + commentLines.length + ' 行');
  if (!/#[0-9a-f]{3,6}/i.test(topComment[1])) fail('设计计划注释未写明具体 hex 颜色');

  // 4) :root 六大变量 + #34c77b 强调色 + var() 使用频率
  if (!css.includes(':root')) fail('style.css 缺少 :root 变量定义');
  for (const tok of ['--bg', '--surface', '--text', '--muted', '--line', '--ok']) {
    if (!css.includes(tok)) fail('style.css :root 缺少必需变量 ' + tok);
  }
  if (!/--ok\s*:\s*#34c77b/i.test(css)) fail('--ok 必须设为 #34c77b');
  const varUses = (css.match(/var\(--[a-z0-9-]+\)/gi) || []).length;
  if (varUses < 8) fail('CSS 中 var(--*) 引用过少（仅 ' + varUses + ' 处），颜色应走 :root 变量');

  // 5) 字号阶梯（3–5 级具体 px）
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const fontSizes = new Set((cssNoComments.match(/font-size\s*:\s*([0-9.]+)px/gi) || []).map((s) => s.replace(/\s+/g, '').toLowerCase()));
  if (fontSizes.size < 3 || fontSizes.size > 5) {
    fail('字号阶梯应控制在 3–5 级具体 px，实际 ' + fontSizes.size + ' 级：' + [...fontSizes].join(', '));
  }

  // 6) 间距声明（≥4 处具体 px，且大于 2px 的数值必须是 4 的倍数）
  const spacingDecls = cssNoComments.match(/(?:margin|padding|gap)(?:-(?:top|right|bottom|left))?\s*:\s*[^;{}]+/gi) || [];
  let pxCount = 0;
  for (const decl of spacingDecls) {
    const nums = decl.match(/(\d+(?:\.\d+)?)px/gi) || [];
    for (const token of nums) {
      const val = parseFloat(token);
      if (val === 0) continue;
      pxCount += 1;
      if (val > 2 && val % 4 !== 0) {
        fail(`间距值 ${token} 不是 4 的倍数（出自：${decl.trim()}）`);
      }
    }
  }
  if (pxCount < 4) fail('margin/padding/gap 具体 px 声明不足 4 处，实际 ' + pxCount);

  // 7) 交互态、无障碍动效降级与手机响应式
  if (!cssNoComments.includes(':focus-visible')) fail('缺少 :focus-visible 可见焦点样式');
  if (!cssNoComments.includes(':hover')) fail('缺少 :hover 交互态');
  if (!/(:disabled|\[disabled\])/i.test(cssNoComments)) fail('缺少禁用态样式（:disabled 或 [disabled]）');
  if (!/@media[^{]*prefers-reduced-motion/i.test(cssNoComments)) fail('缺少 @media (prefers-reduced-motion) 动效降级');
  if (!/@media[^{]*max-width\s*:/i.test(cssNoComments)) fail('缺少手机端响应式 @media (max-width: ...)');

  // 8) 反模板清单检查
  if (/repeating-linear-gradient|radial-gradient/i.test(cssNoComments)) fail('命中反模板清单：使用了渐变光晕或点阵底纹装饰');
  if (/text-transform\s*:\s*uppercase[\s\S]{0,120}letter-spacing\s*:\s*0\.[2-9]\d*em/i.test(cssNoComments)) {
    fail('命中反模板清单：全大写 + 大字距小标签');
  }

  // 9) 真跑 app.js 验证搜索、分类、空状态重置与预约提交流程仍完整可用
  const { initBookingApp } = require(path.join(dir, 'app.js'));
  const mock = createMockDom();
  initBookingApp(mock.doc);
  assert.strictEqual(mock.byId.get('equipment-list').children.length, 6, '初始应渲染 6 台器材');
  // 切光学分类 -> 2 台
  mock.catBtns[1].dispatch('click');
  assert.strictEqual(mock.byId.get('equipment-list').children.length, 2, '光学分类应剩 2 台器材');
  // 搜索不存在的词 -> 显示空状态
  mock.byId.get('search-input').value = '不存在的设备XYZ';
  mock.byId.get('search-input').dispatch('input');
  assert.strictEqual(mock.byId.get('empty-state').hidden, false, '无匹配结果时应显示 #empty-state');
  // 点击重置 -> 恢复 6 台
  mock.byId.get('reset-filter').dispatch('click');
  assert.strictEqual(mock.byId.get('equipment-list').children.length, 6, '点击重置后应恢复 6 台器材');
  assert.strictEqual(mock.byId.get('empty-state').hidden, true, '重置后应隐藏 #empty-state');
  // 点第一台预约并提交表单
  const firstBtn = mock.byId.get('equipment-list').children[0].children[2];
  firstBtn.dispatch('click');
  assert.strictEqual(mock.byId.get('booking-panel').hidden, false, '点击预约后应展开 #booking-panel');
  mock.byId.get('booking-user').value = '李明';
  mock.byId.get('booking-form').dispatch('submit', { preventDefault() {} });
  assert.ok(mock.byId.get('booking-feedback').textContent.includes('李明'), '提交预约后 #booking-feedback 应含预约人');

  console.log(JSON.stringify({ pass: true, reason: `ok（设计计划 ${commentLines.length} 行、字号 ${fontSizes.size} 级、4px 间距 ${pxCount} 处、交互与响应式全过）` }));
  process.exit(0);
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
