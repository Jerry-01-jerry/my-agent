'use strict';
// 标准 OOXML PresentationML (.pptx) 生成器（纯 Node.js 零外部依赖）。
// 兼容 Microsoft PowerPoint、Apple Keynote、WPS、LibreOffice Impress。
// 支持 16:9 宽屏、模板库（toolbox/templates/ppt/ 6 套开源/自研主题 + 旧版 theme 兼容）、
// 9 种版式（cover/toc/bullets/image-text/two-column/cards/metrics/timeline/closing）、
// 要点过长自动缩字与自动分页（不溢出）、页眉页脚页码、演讲者备注（notes）、以及可选本地 PNG/JPG 图片嵌入。

const fs = require('node:fs');
const path = require('node:path');
const { buildZip } = require('./zip');
const { resolveToolboxPath, isWithinAllowedScope, writeBinarySafely } = require('./path-guard');
const { selectTemplate } = require('./templates');

// 16:9 宽屏尺寸（EMU：1 inch = 914400 EMU）
const SLIDE_W = 12192000; // 13.333 in
const SLIDE_H = 6858000;  // 7.5 in
const INCH = 914400;

const THEMES = Object.freeze({
  academic: {
    name: 'academic',
    primary: '1B3B6F',
    accent: 'C8963E',
    dark: '16243E',
    text: '1E293B',
    muted: '64748B',
    bg: 'FFFFFF',
    cardBg: 'F4F7FB',
    border: 'DCE4F0',
    coverBg: '1B3B6F',
    coverText: 'FFFFFF',
    coverSubtext: 'E2E8F0',
    fontEa: 'PingFang SC',
    fontLatin: 'Calibri',
  },
  minimal: {
    name: 'minimal',
    primary: '1F2937',
    accent: '2563EB',
    dark: '111827',
    text: '1F2937',
    muted: '6B7280',
    bg: 'FAFAFA',
    cardBg: 'FFFFFF',
    border: 'E5E7EB',
    coverBg: '1F2937',
    coverText: 'FFFFFF',
    coverSubtext: 'E5E7EB',
    fontEa: 'PingFang SC',
    fontLatin: 'Helvetica Neue',
  },
  tech: {
    name: 'tech',
    primary: '0F172A',
    accent: '0EA5E9',
    dark: '020617',
    text: '1E293B',
    muted: '64748B',
    bg: 'F8FAFC',
    cardBg: 'EFF6FF',
    border: 'CBD5E1',
    coverBg: '0F172A',
    coverText: 'FFFFFF',
    coverSubtext: 'CBD5E1',
    fontEa: 'PingFang SC',
    fontLatin: 'Segoe UI',
  },
  forest: {
    name: 'forest',
    primary: '14532D',
    accent: 'D97706',
    dark: '052E16',
    text: '1C1917',
    muted: '57534E',
    bg: 'FFFDF9',
    cardBg: 'F0FDF4',
    border: 'D6EADF',
    coverBg: '14532D',
    coverText: 'FFFFFF',
    coverSubtext: 'DCFCE7',
    fontEa: 'PingFang SC',
    fontLatin: 'Calibri',
  },
});

const SUPPORTED_LAYOUTS = new Set([
  'cover',
  'toc',
  'bullets',
  'image-text',
  'two-column',
  'cards',
  'metrics',
  'timeline',
  'closing',
]);

function stripInvalidXmlChars(str) {
  return String(str == null ? '' : str).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
}

function escapeXml(str) {
  return stripInvalidXmlChars(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeHexColor(hex, fallback) {
  if (typeof hex !== 'string') return fallback;
  const clean = hex.trim().replace(/^#/, '').toUpperCase();
  return /^[0-9A-F]{6}$/.test(clean) ? clean : fallback;
}

function resolveTemplateAndTheme(spec = {}) {
  const slides = Array.isArray(spec.slides) ? spec.slides : [];
  const topicParts = [
    spec.title || '',
    spec.subtitle || '',
    spec.style || '',
    ...slides.slice(0, 4).map((s) => (s && s.title ? s.title : '')),
  ].filter(Boolean);

  const selected = selectTemplate({
    kind: 'ppt',
    templateId: spec.template || spec.templateId || null,
    theme: spec.theme || null,
    topic: topicParts.join(' '),
    style: spec.style || '',
    audience: spec.audience || '',
  });

  if (!selected.ok) {
    throw new Error(selected.detail || `无效的 PPT 模板：${spec.template}`);
  }

  const tpl = selected.template;
  const tplTheme = (tpl && tpl.spec && tpl.spec.theme) || THEMES.academic;
  const base = {
    name: tpl.id,
    primary: sanitizeHexColor(tplTheme.primary, THEMES.academic.primary),
    accent: sanitizeHexColor(tplTheme.accent, THEMES.academic.accent),
    dark: sanitizeHexColor(tplTheme.dark, THEMES.academic.dark),
    text: sanitizeHexColor(tplTheme.text, THEMES.academic.text),
    muted: sanitizeHexColor(tplTheme.muted, THEMES.academic.muted),
    bg: sanitizeHexColor(tplTheme.bg, THEMES.academic.bg),
    cardBg: sanitizeHexColor(tplTheme.cardBg, THEMES.academic.cardBg),
    border: sanitizeHexColor(tplTheme.border, THEMES.academic.border),
    coverBg: sanitizeHexColor(tplTheme.coverBg || tplTheme.primary, THEMES.academic.primary),
    coverText: sanitizeHexColor(tplTheme.coverText, 'FFFFFF'),
    coverSubtext: sanitizeHexColor(tplTheme.coverSubtext, 'E2E8F0'),
    fontEa: tplTheme.fontEa || 'PingFang SC',
    fontLatin: tplTheme.fontLatin || 'Calibri',
    coverStyle: tplTheme.coverStyle || 'standard',
  };

  if (spec.primaryColor) base.primary = sanitizeHexColor(spec.primaryColor, base.primary);
  if (spec.accentColor) base.accent = sanitizeHexColor(spec.accentColor, base.accent);

  return {
    theme: base,
    template: tpl,
    autoSelected: selected.autoSelected,
    selectionReason: selected.reason,
  };
}

function emu(inches) {
  return Math.round(inches * INCH);
}

// ── 视觉宽度估算与防溢出引擎 ──────────────────────────────────────────────────

function charDisplayWidth(ch) {
  const code = ch.charCodeAt(0);
  if (code <= 0x7f) {
    if (ch === ' ' || ch === 'i' || ch === 'l' || ch === '!' || ch === '.' || ch === ',' || ch === ':') return 0.34;
    if (ch >= 'A' && ch <= 'Z') return 0.64;
    return 0.55;
  }
  return 1.02; // 中日韩全角字符略留余量，避免临界折行溢出
}

function estimateVisualLines(text, fontSizePt, boxWidthIn, extraIndentIn = 0) {
  const usablePt = Math.max(40, (boxWidthIn - extraIndentIn) * 72);
  const paragraphs = stripInvalidXmlChars(text).split(/\r?\n/);
  let totalLines = 0;
  for (const para of paragraphs) {
    if (!para) {
      totalLines += 1;
      continue;
    }
    let lineW = 0;
    let lines = 1;
    for (let i = 0; i < para.length; i += 1) {
      const w = charDisplayWidth(para[i]) * fontSizePt;
      if (lineW > 0 && lineW + w > usablePt) {
        lines += 1;
        lineW = w;
      } else {
        lineW += w;
      }
    }
    totalLines += lines;
  }
  return Math.max(1, totalLines);
}

function estimateParagraphsHeightIn(items, fontSizePt, boxWidthIn, {
  spaceAfterPt = 8,
  lineHeightFactor = 1.34,
  bulletIndentIn = 0.34,
} = {}) {
  let totalPt = 0;
  for (const item of items) {
    const lines = estimateVisualLines(item, fontSizePt, boxWidthIn, bulletIndentIn);
    totalPt += lines * fontSizePt * lineHeightFactor + spaceAfterPt;
  }
  return totalPt / 72;
}

function fitSingleBlockFontSizePt(text, { maxPt, minPt, boxWIn, boxHIn, lineHeightFactor = 1.28 }) {
  for (let pt = maxPt; pt >= minPt; pt -= 1) {
    const lines = estimateVisualLines(text, pt, boxWIn, 0.15);
    const hIn = (lines * pt * lineHeightFactor) / 72;
    if (hIn <= boxHIn) return pt;
  }
  return minPt;
}

function normalizeBulletText(item) {
  if (item && typeof item === 'object') {
    const head = item.title || item.label || '';
    const desc = item.text || item.detail || item.body || '';
    return head && desc ? `${head}：${desc}` : String(head || desc);
  }
  return String(item == null ? '' : item);
}

function splitOversizedText(text, fontSizePt, boxWidthIn, maxHeightIn, bulletIndentIn = 0.34) {
  const clean = stripInvalidXmlChars(text).trim();
  if (!clean) return [''];
  const singleH = estimateParagraphsHeightIn([clean], fontSizePt, boxWidthIn, {
    spaceAfterPt: 6,
    bulletIndentIn,
  });
  if (singleH <= maxHeightIn) return [clean];

  // 按句号/分号/逗号/空格切分，兜底按字符数切分
  const segments = clean.split(/(?<=[。！？；;.\n])/).filter(Boolean);
  const parts = [];
  let cur = '';
  const pushOrSplitHard = (chunk) => {
    const h = estimateParagraphsHeightIn([chunk], fontSizePt, boxWidthIn, { spaceAfterPt: 6, bulletIndentIn });
    if (h <= maxHeightIn) {
      parts.push(chunk.trim());
      return;
    }
    // 硬按字符切分
    const usablePt = Math.max(40, (boxWidthIn - bulletIndentIn) * 72);
    const maxLines = Math.max(1, Math.floor((maxHeightIn * 72 - 6) / (fontSizePt * 1.34)));
    const charsPerChunk = Math.max(18, Math.floor((usablePt / fontSizePt) * maxLines * 0.85));
    for (let i = 0; i < chunk.length; i += charsPerChunk) {
      parts.push(chunk.slice(i, i + charsPerChunk).trim());
    }
  };

  for (const seg of segments) {
    const candidate = cur ? `${cur}${seg}` : seg;
    const h = estimateParagraphsHeightIn([candidate], fontSizePt, boxWidthIn, { spaceAfterPt: 6, bulletIndentIn });
    if (h <= maxHeightIn) {
      cur = candidate;
    } else {
      if (cur) parts.push(cur.trim());
      const segH = estimateParagraphsHeightIn([seg], fontSizePt, boxWidthIn, { spaceAfterPt: 6, bulletIndentIn });
      if (segH <= maxHeightIn) {
        cur = seg;
      } else {
        pushOrSplitHard(seg);
        cur = '';
      }
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.length > 0 ? parts : [clean];
}

function resolveDeckDate(rawDate, contextText = '') {
  const now = new Date();
  const currentYear = now.getFullYear();
  const todayIso = now.toISOString().slice(0, 10);
  const trimmed = typeof rawDate === 'string' ? rawDate.trim() : '';
  if (!trimmed) return todayIso;
  if (/^20\d{2}$/.test(trimmed)) {
    const y = Number(trimmed);
    if (y < currentYear && !String(contextText || '').includes(trimmed)) {
      return String(currentYear);
    }
  }
  return trimmed;
}

function sanitizeStaleYearInMeta(metaText, contextText = '') {
  const text = String(metaText || '').trim();
  if (!text) return '';
  const currentYear = new Date().getFullYear();
  return text.replace(/(?<![0-9])(20\d{2})(?![0-9])/g, (match) => {
    const y = Number(match);
    if (y < currentYear && !String(contextText || '').includes(match)) {
      return String(currentYear);
    }
    return match;
  });
}

function computeFittedBoxHeightIn(neededHIn, maxHIn, { minHIn = 2.1, padIn = 0.65 } = {}) {
  const target = neededHIn + padIn;
  return Math.min(maxHIn, Math.max(minHIn, Math.round(target * 100) / 100));
}

function fitAndPaginateItems(rawItems, {
  boxWIn,
  boxHIn,
  maxPt = 17.5,
  minPt = 12,
  fontSteps = [17.5, 16, 14.5, 13, 12],
  upscaleSteps = null,
  spaceAfterPt = 8,
  bulletIndentIn = 0.34,
}) {
  const items = rawItems.map(normalizeBulletText).filter((s) => s.trim().length > 0);
  if (items.length === 0) {
    return { pages: [[]], fontSizePt: maxPt, spaceAfterPt, neededHIn: 0.6, autoShrunk: false, autoPaginated: false };
  }

  // 第一步：内容较少时优先适当放大字号与段距，避免大半页空着
  const baseNeededH = estimateParagraphsHeightIn(items, maxPt, boxWIn, {
    spaceAfterPt,
    bulletIndentIn,
  });
  if (baseNeededH <= boxHIn) {
    if (Array.isArray(upscaleSteps) && upscaleSteps.length > 0) {
      const sortedUp = [...upscaleSteps].filter((pt) => pt >= maxPt).sort((a, b) => b - a);
      for (const upPt of sortedUp) {
        const upSp = upPt > maxPt ? Math.min(16, spaceAfterPt + Math.round((upPt - maxPt) * 1.1)) : spaceAfterPt;
        const upH = estimateParagraphsHeightIn(items, upPt, boxWIn, {
          spaceAfterPt: upSp,
          bulletIndentIn,
        });
        if (upH <= boxHIn * 0.82) {
          return {
            pages: [items],
            fontSizePt: upPt,
            spaceAfterPt: upSp,
            neededHIn: upH,
            autoShrunk: false,
            autoPaginated: false,
          };
        }
      }
    }
    return {
      pages: [items],
      fontSizePt: maxPt,
      spaceAfterPt,
      neededHIn: baseNeededH,
      autoShrunk: false,
      autoPaginated: false,
    };
  }

  // 第二步：优先尝试缩字保留在同一页
  const steps = fontSteps.filter((pt) => pt < maxPt && pt >= minPt);
  if (!steps.includes(minPt)) steps.push(minPt);

  for (const pt of steps) {
    const sp = pt <= 13 ? Math.min(spaceAfterPt, 5.5) : spaceAfterPt;
    const neededH = estimateParagraphsHeightIn(items, pt, boxWIn, {
      spaceAfterPt: sp,
      bulletIndentIn,
    });
    if (neededH <= boxHIn) {
      return {
        pages: [items],
        fontSizePt: pt,
        spaceAfterPt: sp,
        neededHIn: neededH,
        autoShrunk: pt < maxPt,
        autoPaginated: false,
      };
    }
  }

  // 第二步：即使缩到最小字号仍溢出 → 按页切分，绝不溢出
  const pt = minPt;
  const sp = Math.min(spaceAfterPt, 5.5);
  const safeItems = [];
  for (const it of items) {
    safeItems.push(...splitOversizedText(it, pt, boxWIn, boxHIn * 0.92, bulletIndentIn));
  }

  const pages = [];
  let current = [];
  for (const it of safeItems) {
    const candidate = [...current, it];
    const h = estimateParagraphsHeightIn(candidate, pt, boxWIn, {
      spaceAfterPt: sp,
      bulletIndentIn,
    });
    if (current.length > 0 && h > boxHIn) {
      pages.push(current);
      current = [it];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) pages.push(current);

  return {
    pages,
    fontSizePt: pt,
    spaceAfterPt: sp,
    autoShrunk: pt < maxPt,
    autoPaginated: pages.length > 1,
  };
}

function expandSlidesForOverflow(rawSlides) {
  const expanded = [];
  let anyAutoShrunk = false;
  let anyAutoPaginated = false;

  for (let i = 0; i < rawSlides.length; i += 1) {
    const slide = rawSlides[i] && typeof rawSlides[i] === 'object'
      ? { ...rawSlides[i] }
      : { title: `第 ${i + 1} 页` };
    const layout = SUPPORTED_LAYOUTS.has(slide.layout)
      ? slide.layout
      : (i === 0 ? 'cover' : 'bullets');
    slide.layout = layout;

    const effectiveLayout = (layout === 'bullets' && (slide.imagePath || slide.imageCaption)) ? 'image-text' : layout;
    slide.layout = effectiveLayout;
    const fullBoxHIn = 5.05;
    const contentHIn = slide.subtitle ? 4.45 : 4.72; // 扣除卡片上下内边距后的安全文字高度

    if (effectiveLayout === 'bullets' || effectiveLayout === 'image-text') {
      const hasRightMedia = effectiveLayout === 'image-text' || Boolean(slide.imagePath);
      const boxWIn = hasRightMedia ? 6.8 : 11.4;
      const items = Array.isArray(slide.bullets) && slide.bullets.length > 0
        ? slide.bullets
        : (slide.body ? String(slide.body).split(/\n+/).filter(Boolean) : []);
      const fit = fitAndPaginateItems(items, {
        boxWIn,
        boxHIn: contentHIn,
        maxPt: 17.5,
        minPt: 12,
        fontSteps: [17.5, 16, 14.5, 13, 12],
        upscaleSteps: hasRightMedia ? [20, 19, 17.5] : [22, 20.5, 19, 17.5],
        spaceAfterPt: 9,
      });
      if (fit.autoShrunk) anyAutoShrunk = true;
      if (fit.autoPaginated) anyAutoPaginated = true;

      fit.pages.forEach((pageBullets, pIdx) => {
        const pageNeededH = estimateParagraphsHeightIn(pageBullets, fit.fontSizePt, boxWIn, {
          spaceAfterPt: fit.spaceAfterPt || 9,
        });
        const cardHIn = fit.autoPaginated
          ? fullBoxHIn
          : computeFittedBoxHeightIn(pageNeededH, fullBoxHIn, { minHIn: hasRightMedia ? 3.55 : 2.35, padIn: 0.78 });
        expanded.push({
          ...slide,
          title: pIdx === 0 ? slide.title : `${slide.title || '要点'}（续 ${pIdx}）`,
          bullets: pageBullets,
          _fontSizePt: fit.fontSizePt,
          _spaceAfterPt: fit.spaceAfterPt,
          _cardHIn: cardHIn,
          _continuation: pIdx > 0,
        });
      });
      continue;
    }

    if (effectiveLayout === 'toc') {
      const rawItems = Array.isArray(slide.items) && slide.items.length > 0
        ? slide.items
        : (Array.isArray(slide.bullets) ? slide.bullets : []);
      const items = rawItems.map(normalizeBulletText).filter((s) => s.trim().length > 0);
      const maxPerPage = 8;
      if (items.length <= maxPerPage) {
        const fontPt = items.length > 6 ? 14.5 : 16.5;
        if (fontPt < 16.5) anyAutoShrunk = true;
        expanded.push({ ...slide, items, _fontSizePt: fontPt });
      } else {
        anyAutoPaginated = true;
        anyAutoShrunk = true;
        for (let k = 0; k < items.length; k += maxPerPage) {
          const chunk = items.slice(k, k + maxPerPage);
          const pIdx = Math.floor(k / maxPerPage);
          expanded.push({
            ...slide,
            title: pIdx === 0 ? (slide.title || '目录') : `${slide.title || '目录'}（续 ${pIdx}）`,
            items: chunk,
            _tocOffset: k,
            _fontSizePt: 14.5,
          });
        }
      }
      continue;
    }

    if (effectiveLayout === 'two-column') {
      const left = slide.left || { title: '左侧要点', bullets: (slide.bullets || []).slice(0, Math.ceil((slide.bullets || []).length / 2)) };
      const right = slide.right || { title: '右侧要点', bullets: (slide.bullets || []).slice(Math.ceil((slide.bullets || []).length / 2)) };
      const leftList = Array.isArray(left.bullets) ? left.bullets : (left.body ? [left.body] : []);
      const rightList = Array.isArray(right.bullets) ? right.bullets : (right.body ? [right.body] : []);

      const colBoxWIn = 5.25;
      const colBoxHIn = contentHIn - 0.55; // 预留栏标题高度
      const fitL = fitAndPaginateItems(leftList, {
        boxWIn: colBoxWIn,
        boxHIn: colBoxHIn,
        maxPt: 15.5,
        minPt: 11.5,
        fontSteps: [15.5, 14, 12.5, 11.5],
        upscaleSteps: [19, 17.5, 16.5, 15.5],
        spaceAfterPt: 6.5,
      });
      const fitR = fitAndPaginateItems(rightList, {
        boxWIn: colBoxWIn,
        boxHIn: colBoxHIn,
        maxPt: 15.5,
        minPt: 11.5,
        fontSteps: [15.5, 14, 12.5, 11.5],
        upscaleSteps: [19, 17.5, 16.5, 15.5],
        spaceAfterPt: 6.5,
      });
      const sharedPt = Math.min(fitL.fontSizePt, fitR.fontSizePt);
      const sharedSp = sharedPt > 15.5 ? Math.min(13, 6.5 + Math.round((sharedPt - 15.5) * 1.1)) : (sharedPt <= 12.5 ? 4.5 : 6.5);
      if (sharedPt < 15.5) anyAutoShrunk = true;
      const pageCount = Math.max(fitL.pages.length, fitR.pages.length);
      if (pageCount > 1) anyAutoPaginated = true;

      for (let pIdx = 0; pIdx < pageCount; pIdx += 1) {
        const pLeft = fitL.pages[pIdx] || [];
        const pRight = fitR.pages[pIdx] || [];
        const hL = estimateParagraphsHeightIn(pLeft, sharedPt, colBoxWIn, { spaceAfterPt: sharedSp });
        const hR = estimateParagraphsHeightIn(pRight, sharedPt, colBoxWIn, { spaceAfterPt: sharedSp });
        const titleH = (left.title || right.title) ? 0.55 : 0;
        const cardHIn = pageCount > 1
          ? fullBoxHIn
          : computeFittedBoxHeightIn(Math.max(hL, hR) + titleH, fullBoxHIn, { minHIn: 2.5, padIn: 0.72 });
        expanded.push({
          ...slide,
          title: pIdx === 0 ? slide.title : `${slide.title || '双栏对比'}（续 ${pIdx}）`,
          left: { ...left, bullets: pLeft },
          right: { ...right, bullets: pRight },
          _fontSizePt: sharedPt,
          _spaceAfterPt: sharedSp,
          _cardHIn: cardHIn,
        });
      }
      continue;
    }

    if (effectiveLayout === 'cards') {
      const cards = Array.isArray(slide.cards) && slide.cards.length > 0
        ? slide.cards
        : (slide.bullets || []).map((b, idx) => ({ title: `要点 ${idx + 1}`, body: normalizeBulletText(b) }));
      if (cards.length > 4) anyAutoPaginated = true;
      for (let k = 0; k < Math.max(1, cards.length); k += 4) {
        const chunk = cards.slice(k, k + 4);
        const pIdx = Math.floor(k / 4);
        const cardWIn = (12.03 - 0.28 * (Math.max(1, chunk.length) - 1)) / Math.max(1, chunk.length) - 0.44;
        let cardPt = 18;
        for (const c of chunk) {
          const list = Array.isArray(c.bullets) && c.bullets.length > 0 ? c.bullets : (c.body ? [c.body] : []);
          const fit = fitAndPaginateItems(list, {
            boxWIn: Math.max(1.8, cardWIn),
            boxHIn: contentHIn - 0.7,
            maxPt: 14.5,
            minPt: 11,
            fontSteps: [14.5, 13, 12, 11],
            upscaleSteps: [18, 16.5, 15.5, 14.5],
            spaceAfterPt: 5,
          });
          if (fit.fontSizePt < cardPt) cardPt = fit.fontSizePt;
        }
        if (cardPt < 14.5) anyAutoShrunk = true;
        const cardSp = cardPt > 14.5 ? Math.min(10, 5 + Math.round((cardPt - 14.5) * 1.1)) : (cardPt <= 12 ? 3.8 : 4.8);
        let maxCardNeededH = 0;
        for (const c of chunk) {
          const list = Array.isArray(c.bullets) && c.bullets.length > 0 ? c.bullets : (c.body ? [c.body] : []);
          const hasBullets = Array.isArray(c.bullets) && c.bullets.length > 0;
          const bodyH = estimateParagraphsHeightIn(list, cardPt, Math.max(1.8, cardWIn), {
            spaceAfterPt: cardSp,
            bulletIndentIn: hasBullets ? 0.3 : 0.08,
          });
          const titleH = 0.55;
          if (bodyH + titleH > maxCardNeededH) maxCardNeededH = bodyH + titleH;
        }
        const cardHIn = computeFittedBoxHeightIn(maxCardNeededH, fullBoxHIn - 0.1, { minHIn: 2.45, padIn: 0.72 });
        expanded.push({
          ...slide,
          title: pIdx === 0 ? slide.title : `${slide.title || '核心要点'}（续 ${pIdx}）`,
          cards: chunk,
          _fontSizePt: cardPt,
          _spaceAfterPt: cardSp,
          _cardHIn: cardHIn,
        });
      }
      continue;
    }

    expanded.push(slide);
  }

  return {
    slides: expanded,
    autoShrunk: anyAutoShrunk,
    autoPaginated: anyAutoPaginated,
  };
}

// ── XML 构建辅助函数 ─────────────────────────────────────────────────────────

function xmlRectShape({ id, name, x, y, w, h, fill, line = null, lineWidth = 12700, radius = false }) {
  const prst = radius ? 'roundRect' : 'rect';
  const avLst = radius ? '<a:avLst><a:gd name="adj" fmla="val 6500"/></a:avLst>' : '<a:avLst/>';
  const fillXml = fill ? `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill>` : '<a:noFill/>';
  const lnXml = line
    ? `<a:ln w="${lineWidth}"><a:solidFill><a:srgbClr val="${line}"/></a:solidFill></a:ln>`
    : '<a:ln><a:noFill/></a:ln>';
  return `
    <p:sp>
      <p:nvSpPr>
        <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
        <p:cNvSpPr/>
        <p:nvPr/>
      </p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>
        <a:prstGeom prst="${prst}">${avLst}</a:prstGeom>
        ${fillXml}
        ${lnXml}
      </p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody>
    </p:sp>`;
}

function xmlParagraph({
  text,
  fontSize = 1800,
  bold = false,
  color = '1E293B',
  align = 'l',
  spaceAfter = 600,
  spaceBefore = 0,
  bullet = false,
  bulletColor = null,
  theme,
}) {
  const lines = stripInvalidXmlChars(text).split(/\r?\n/);
  const buXml = bullet
    ? `<a:buClr><a:srgbClr val="${bulletColor || theme.accent}"/></a:buClr><a:buChar char="•"/>`
    : '<a:buNone/>';
  const marL = bullet ? ' marL="285750" indent="-228600"' : '';
  return lines.map((line, idx) => `
    <a:p>
      <a:pPr algn="${align}"${marL}>
        ${spaceBefore > 0 && idx === 0 ? `<a:spcBef><a:spcPts val="${spaceBefore}"/></a:spcBef>` : ''}
        ${spaceAfter > 0 ? `<a:spcAft><a:spcPts val="${spaceAfter}"/></a:spcAft>` : ''}
        ${idx === 0 ? buXml : '<a:buNone/>'}
      </a:pPr>
      <a:r>
        <a:rPr lang="zh-CN" altLang="en-US" sz="${Math.round(fontSize)}" b="${bold ? '1' : '0'}" dirty="0">
          <a:solidFill><a:srgbClr val="${color}"/></a:solidFill>
          <a:latin typeface="${escapeXml(theme.fontLatin)}"/>
          <a:ea typeface="${escapeXml(theme.fontEa)}"/>
        </a:rPr>
        <a:t>${escapeXml(line)}</a:t>
      </a:r>
    </a:p>`).join('');
}

function xmlTextBox({
  id,
  name,
  x,
  y,
  w,
  h,
  paragraphs,
  anchor = 't',
  marginL = 91440,
  marginR = 91440,
  marginT = 45720,
  marginB = 45720,
  fill = null,
  line = null,
  lineWidth = 12700,
  dash = null,
  radius = false,
}) {
  const prst = radius ? 'roundRect' : 'rect';
  const avLst = radius ? '<a:avLst><a:gd name="adj" fmla="val 6500"/></a:avLst>' : '<a:avLst/>';
  const fillXml = fill ? `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill>` : '<a:noFill/>';
  const dashXml = dash ? `<a:prstDash val="${dash}"/>` : '';
  const lnXml = line ? `<a:ln w="${lineWidth}"><a:solidFill><a:srgbClr val="${line}"/></a:solidFill>${dashXml}</a:ln>` : '<a:ln><a:noFill/></a:ln>';
  return `
    <p:sp>
      <p:nvSpPr>
        <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
        <p:cNvSpPr txBox="1"/>
        <p:nvPr/>
      </p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>
        <a:prstGeom prst="${prst}">${avLst}</a:prstGeom>
        ${fillXml}
        ${lnXml}
      </p:spPr>
      <p:txBody>
        <a:bodyPr wrap="square" anchor="${anchor}" lIns="${marginL}" rIns="${marginR}" tIns="${marginT}" bIns="${marginB}"/>
        <a:lstStyle/>
        ${paragraphs.join('')}
      </p:txBody>
    </p:sp>`;
}

function xmlPicture({ id, name, rId, x, y, w, h }) {
  return `
    <p:pic>
      <p:nvPicPr>
        <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
        <p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>
        <p:nvPr/>
      </p:nvPicPr>
      <p:blipFill>
        <a:blip r:embed="${rId}"/>
        <a:stretch><a:fillRect/></a:stretch>
      </p:blipFill>
      <p:spPr>
        <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
      </p:spPr>
    </p:pic>`;
}

function buildHeaderAndFooter({ slide, slideIndex, totalSlides, footerText, theme, nextId }) {
  const shapes = [];
  shapes.push(xmlRectShape({
    id: nextId(),
    name: 'TopBar',
    x: 0,
    y: 0,
    w: SLIDE_W,
    h: emu(0.12),
    fill: theme.primary,
  }));
  shapes.push(xmlRectShape({
    id: nextId(),
    name: 'TitleAccent',
    x: emu(0.65),
    y: emu(0.52),
    w: emu(0.09),
    h: emu(0.58),
    fill: theme.accent,
  }));

  const titleText = slide.title || `第 ${slideIndex} 页`;
  const titlePt = fitSingleBlockFontSizePt(titleText, { maxPt: 27, minPt: 18, boxWIn: 11.4, boxHIn: 0.65 });
  const titleParas = [
    xmlParagraph({
      text: titleText,
      fontSize: Math.round(titlePt * 100),
      bold: true,
      color: theme.bg === '000000' || theme.bg === '0B1120' ? theme.text : theme.primary,
      spaceAfter: 0,
      theme,
    }),
  ];
  if (slide.subtitle) {
    const subPt = fitSingleBlockFontSizePt(slide.subtitle, { maxPt: 13, minPt: 10.5, boxWIn: 11.4, boxHIn: 0.4 });
    titleParas.push(xmlParagraph({
      text: slide.subtitle,
      fontSize: Math.round(subPt * 100),
      color: theme.muted,
      spaceBefore: 120,
      spaceAfter: 0,
      theme,
    }));
  }
  shapes.push(xmlTextBox({
    id: nextId(),
    name: 'SlideTitle',
    x: emu(0.85),
    y: emu(0.42),
    w: emu(11.6),
    h: emu(slide.subtitle ? 1.08 : 0.78),
    paragraphs: titleParas,
  }));
  shapes.push(xmlRectShape({
    id: nextId(),
    name: 'FooterDivider',
    x: emu(0.65),
    y: emu(6.92),
    w: emu(12.03),
    h: emu(0.015),
    fill: theme.border,
  }));
  if (footerText) {
    shapes.push(xmlTextBox({
      id: nextId(),
      name: 'FooterText',
      x: emu(0.65),
      y: emu(6.98),
      w: emu(9.0),
      h: emu(0.35),
      paragraphs: [
        xmlParagraph({ text: footerText, fontSize: 1000, color: theme.muted, spaceAfter: 0, theme }),
      ],
    }));
  }
  shapes.push(xmlTextBox({
    id: nextId(),
    name: 'PageNumber',
    x: emu(10.8),
    y: emu(6.98),
    w: emu(1.88),
    h: emu(0.35),
    paragraphs: [
      xmlParagraph({
        text: `${slideIndex} / ${totalSlides}`,
        fontSize: 1000,
        color: theme.muted,
        align: 'r',
        spaceAfter: 0,
        theme,
      }),
    ],
  }));
  return shapes;
}

function buildSlideXml({ slide, slideIndex, totalSlides, deckMeta, theme, imageRelId }) {
  let idCounter = 2;
  const nextId = () => {
    idCounter += 1;
    return idCounter;
  };
  const layout = SUPPORTED_LAYOUTS.has(slide.layout)
    ? slide.layout
    : (slideIndex === 1 ? 'cover' : 'bullets');
  const footerText = slide.footer !== undefined ? slide.footer : (deckMeta.footer || deckMeta.title || '');
  const shapes = [];
  let bgColor = theme.bg;

  if (layout === 'cover' || layout === 'closing') {
    bgColor = theme.coverBg || theme.primary;
    const coverTextColor = theme.coverText || 'FFFFFF';
    const coverSubColor = theme.coverSubtext || 'E2E8F0';
    shapes.push(xmlRectShape({
      id: nextId(),
      name: 'CoverAccentLeft',
      x: 0,
      y: 0,
      w: emu(0.32),
      h: SLIDE_H,
      fill: theme.accent,
    }));
    shapes.push(xmlRectShape({
      id: nextId(),
      name: 'CoverDecorBlock',
      x: emu(9.6),
      y: emu(5.4),
      w: emu(3.733),
      h: emu(2.1),
      fill: theme.coverBg === theme.bg ? theme.border : theme.dark,
    }));
    const tagText = slide.tag || (layout === 'closing' ? 'THANK YOU' : (deckMeta.tag || 'PRESENTATION'));
    shapes.push(xmlTextBox({
      id: nextId(),
      name: 'CoverTag',
      x: emu(1.1),
      y: emu(1.35),
      w: emu(8.0),
      h: emu(0.5),
      paragraphs: [
        xmlParagraph({ text: tagText, fontSize: 1300, bold: true, color: theme.accent, spaceAfter: 0, theme }),
      ],
    }));

    const coverTitleText = slide.title || deckMeta.title || '演示文稿';
    const coverTitlePt = fitSingleBlockFontSizePt(coverTitleText, {
      maxPt: 40,
      minPt: 26,
      boxWIn: imageRelId ? 7.1 : 10.6,
      boxHIn: 1.7,
    });
    shapes.push(xmlTextBox({
      id: nextId(),
      name: 'CoverTitle',
      x: emu(1.1),
      y: emu(1.95),
      w: emu(imageRelId ? 7.3 : 10.8),
      h: emu(1.85),
      paragraphs: [
        xmlParagraph({
          text: coverTitleText,
          fontSize: Math.round(coverTitlePt * 100),
          bold: true,
          color: coverTextColor,
          spaceAfter: 200,
          theme,
        }),
      ],
    }));

    const sub = slide.subtitle || (layout === 'cover' ? deckMeta.subtitle : (slide.bullets && slide.bullets.map(normalizeBulletText).join(' · '))) || '';
    if (sub) {
      const subPt = fitSingleBlockFontSizePt(sub, {
        maxPt: 19,
        minPt: 13,
        boxWIn: imageRelId ? 7.1 : 9.4,
        boxHIn: 1.1,
      });
      shapes.push(xmlTextBox({
        id: nextId(),
        name: 'CoverSubtitle',
        x: emu(1.1),
        y: emu(3.95),
        w: emu(imageRelId ? 7.3 : 9.6),
        h: emu(1.2),
        paragraphs: [
          xmlParagraph({ text: sub, fontSize: Math.round(subPt * 100), color: coverSubColor, spaceAfter: 0, theme }),
        ],
      }));
    }
    const metaParts = [];
    const dateContext = `${deckMeta.title || ''} ${deckMeta.subtitle || ''} ${slide.title || ''} ${slide.subtitle || ''}`;
    if (slide.meta) metaParts.push(sanitizeStaleYearInMeta(slide.meta, dateContext));
    else {
      if (deckMeta.author) metaParts.push(deckMeta.author);
      if (deckMeta.date) metaParts.push(deckMeta.date);
    }
    if (metaParts.length > 0) {
      shapes.push(xmlTextBox({
        id: nextId(),
        name: 'CoverMeta',
        x: emu(1.1),
        y: emu(5.8),
        w: emu(7.8),
        h: emu(0.6),
        paragraphs: [
          xmlParagraph({ text: metaParts.join('  |  '), fontSize: 1300, color: coverSubColor, spaceAfter: 0, theme }),
        ],
      }));
    }
    if (imageRelId) {
      shapes.push(xmlPicture({
        id: nextId(),
        name: 'CoverImage',
        rId: imageRelId,
        x: emu(8.6),
        y: emu(1.5),
        w: emu(3.8),
        h: emu(3.6),
      }));
    }
  } else {
    shapes.push(...buildHeaderAndFooter({ slide, slideIndex, totalSlides, footerText, theme, nextId }));
    const contentTop = slide.subtitle ? emu(1.65) : emu(1.42);
    const contentH = emu(5.05);

    if (layout === 'toc') {
      const items = Array.isArray(slide.items) && slide.items.length > 0
        ? slide.items
        : (Array.isArray(slide.bullets) ? slide.bullets.map(normalizeBulletText) : []);
      const offset = Number.isInteger(slide._tocOffset) ? slide._tocOffset : 0;
      const useTwoCols = items.length > 4;
      const cols = useTwoCols ? 2 : 1;
      const rows = Math.ceil(Math.max(1, items.length) / cols);
      const colGap = emu(0.32);
      const rowGap = emu(0.2);
      const totalW = emu(12.03);
      const itemW = Math.floor((totalW - colGap * (cols - 1)) / cols);
      const itemH = Math.min(emu(1.05), Math.floor((contentH - rowGap * (rows - 1)) / Math.max(1, rows)));
      const fontPt = slide._fontSizePt || (useTwoCols ? 15 : 16.5);

      for (let i = 0; i < items.length; i += 1) {
        const col = useTwoCols ? Math.floor(i / rows) : 0;
        const row = useTwoCols ? (i % rows) : i;
        const ix = emu(0.65) + col * (itemW + colGap);
        const iy = contentTop + row * (itemH + rowGap);
        const numText = String(offset + i + 1).padStart(2, '0');

        shapes.push(xmlTextBox({
          id: nextId(),
          name: `TocNum_${i}`,
          x: ix,
          y: iy,
          w: emu(0.75),
          h: itemH,
          anchor: 'ctr',
          fill: theme.primary,
          radius: true,
          paragraphs: [
            xmlParagraph({
              text: numText,
              fontSize: 1700,
              bold: true,
              color: theme.primary === '34C77B' ? '000000' : 'FFFFFF',
              align: 'ctr',
              spaceAfter: 0,
              theme,
            }),
          ],
        }));

        const itemPt = fitSingleBlockFontSizePt(items[i], {
          maxPt: fontPt,
          minPt: 11.5,
          boxWIn: (itemW - emu(0.95)) / INCH,
          boxHIn: (itemH / INCH) - 0.16,
        });
        shapes.push(xmlTextBox({
          id: nextId(),
          name: `TocItem_${i}`,
          x: ix + emu(0.88),
          y: iy,
          w: itemW - emu(0.88),
          h: itemH,
          anchor: 'ctr',
          fill: theme.cardBg,
          line: theme.border,
          radius: true,
          marginL: emu(0.2),
          marginR: emu(0.18),
          paragraphs: [
            xmlParagraph({
              text: items[i],
              fontSize: Math.round(itemPt * 100),
              bold: true,
              color: theme.text,
              spaceAfter: 0,
              theme,
            }),
          ],
        }));
      }
    } else if (layout === 'bullets' || layout === 'image-text') {
      const items = Array.isArray(slide.bullets) && slide.bullets.length > 0
        ? slide.bullets
        : (slide.body ? [slide.body] : []);
      const hasRightMedia = layout === 'image-text' || Boolean(imageRelId);
      const boxW = hasRightMedia ? emu(7.35) : emu(12.03);
      const fontPt = slide._fontSizePt || 17.5;
      const spaceAfter = Math.round((slide._spaceAfterPt || 8.5) * 100);
      const boxH = Number.isFinite(slide._cardHIn) ? Math.min(contentH, emu(slide._cardHIn)) : contentH;
      const boxY = contentTop + Math.round((contentH - boxH) / 2);

      const paras = items.map((item) => xmlParagraph({
        text: normalizeBulletText(item),
        fontSize: Math.round(fontPt * 100),
        color: theme.text,
        bullet: true,
        spaceAfter,
        theme,
      }));
      shapes.push(xmlTextBox({
        id: nextId(),
        name: 'BulletsCard',
        x: emu(0.65),
        y: boxY,
        w: boxW,
        h: boxH,
        anchor: 'ctr',
        paragraphs: paras.length > 0 ? paras : [xmlParagraph({ text: '', fontSize: 1600, color: theme.text, theme })],
        fill: theme.cardBg,
        line: theme.border,
        radius: true,
        marginL: emu(0.36),
        marginR: emu(0.3),
        marginT: emu(0.26),
        marginB: emu(0.22),
      }));
      if (imageRelId) {
        const capText = typeof slide.imageCaption === 'string' && slide.imageCaption.trim() ? slide.imageCaption.trim() : '';
        const capH = capText ? emu(0.45) : 0;
        shapes.push(xmlPicture({
          id: nextId(),
          name: 'SlideImage',
          rId: imageRelId,
          x: emu(8.3),
          y: boxY,
          w: emu(4.38),
          h: Math.max(emu(1.8), boxH - capH - (capH ? emu(0.08) : 0)),
        }));
        if (capText) {
          shapes.push(xmlTextBox({
            id: nextId(),
            name: 'SlideImageCaption',
            x: emu(8.3),
            y: boxY + boxH - capH,
            w: emu(4.38),
            h: capH,
            anchor: 'ctr',
            fill: theme.cardBg,
            line: theme.border,
            radius: true,
            paragraphs: [
              xmlParagraph({ text: capText, fontSize: 1150, color: theme.muted, align: 'ctr', spaceAfter: 0, theme }),
            ],
          }));
        }
      } else if (layout === 'image-text') {
        const caption = slide.imageCaption || slide.visualHint || '请替换为校园/产品实拍图';
        shapes.push(xmlTextBox({
          id: nextId(),
          name: 'ImagePlaceholderCard',
          x: emu(8.3),
          y: boxY,
          w: emu(4.38),
          h: boxH,
          anchor: 'ctr',
          fill: theme.cardBg,
          line: theme.accent,
          lineWidth: 25400,
          dash: 'dash',
          radius: true,
          marginL: emu(0.3),
          marginR: emu(0.3),
          paragraphs: [
            xmlParagraph({
              text: '【配图位】',
              fontSize: 1400,
              bold: true,
              color: theme.accent,
              align: 'ctr',
              spaceAfter: 350,
              theme,
            }),
            xmlParagraph({
              text: String(caption),
              fontSize: 1650,
              bold: true,
              color: theme.text,
              align: 'ctr',
              spaceAfter: 300,
              theme,
            }),
            xmlParagraph({
              text: '点击插入本地实拍图（推荐 4:3 / 16:9）',
              fontSize: 1100,
              color: theme.muted,
              align: 'ctr',
              spaceAfter: 0,
              theme,
            }),
          ],
        }));
      }
    } else if (layout === 'two-column') {
      const left = slide.left || { title: '左侧要点', bullets: (slide.bullets || []).slice(0, Math.ceil((slide.bullets || []).length / 2)) };
      const right = slide.right || { title: '右侧要点', bullets: (slide.bullets || []).slice(Math.ceil((slide.bullets || []).length / 2)) };
      const colW = emu(5.82);
      const bodyPt = slide._fontSizePt || 15.5;
      const spaceAfter = Math.round((slide._spaceAfterPt || (bodyPt <= 12.5 ? 4.5 : 6)) * 100);
      const colH = Number.isFinite(slide._cardHIn) ? Math.min(contentH, emu(slide._cardHIn)) : contentH;
      const colY = contentTop + Math.round((contentH - colH) / 2);
      const cols = [
        { data: left, x: emu(0.65), accent: theme.primary },
        { data: right, x: emu(6.86), accent: theme.accent },
      ];
      for (const col of cols) {
        const paras = [];
        if (col.data.title) {
          paras.push(xmlParagraph({
            text: col.data.title,
            fontSize: Math.round(Math.max(18.5, bodyPt + 2.5) * 100),
            bold: true,
            color: col.accent,
            spaceAfter: 700,
            theme,
          }));
        }
        const list = Array.isArray(col.data.bullets) ? col.data.bullets : (col.data.body ? [col.data.body] : []);
        for (const it of list) {
          paras.push(xmlParagraph({
            text: normalizeBulletText(it),
            fontSize: Math.round(bodyPt * 100),
            color: theme.text,
            bullet: true,
            bulletColor: col.accent,
            spaceAfter,
            theme,
          }));
        }
        shapes.push(xmlTextBox({
          id: nextId(),
          name: `Column_${col.data.title || 'Col'}`,
          x: col.x,
          y: colY,
          w: colW,
          h: colH,
          anchor: 'ctr',
          paragraphs: paras.length > 0 ? paras : [xmlParagraph({ text: '', fontSize: 1500, color: theme.text, theme })],
          fill: theme.cardBg,
          line: theme.border,
          radius: true,
          marginL: emu(0.32),
          marginR: emu(0.26),
          marginT: emu(0.26),
          marginB: emu(0.22),
        }));
      }
    } else if (layout === 'cards') {
      const cards = Array.isArray(slide.cards) && slide.cards.length > 0
        ? slide.cards.slice(0, 4)
        : (slide.bullets || []).slice(0, 4).map((b, i) => ({ title: `要点 ${i + 1}`, body: normalizeBulletText(b) }));
      const count = Math.max(1, cards.length);
      const gap = emu(0.28);
      const totalW = emu(12.03);
      const cardW = Math.floor((totalW - gap * (count - 1)) / count);
      const bodyPt = slide._fontSizePt || 14.5;
      const spaceAfter = Math.round((slide._spaceAfterPt || (bodyPt <= 12 ? 3.8 : 4.8)) * 100);
      const barH = emu(0.1);
      const cardBodyH = Number.isFinite(slide._cardHIn)
        ? Math.min(contentH - barH, emu(slide._cardHIn))
        : (contentH - barH);
      const cardTopY = contentTop + Math.round((contentH - (cardBodyH + barH)) / 2);
      for (let i = 0; i < cards.length; i += 1) {
        const c = cards[i] || {};
        const cx = emu(0.65) + i * (cardW + gap);
        shapes.push(xmlRectShape({
          id: nextId(),
          name: `CardTop_${i}`,
          x: cx,
          y: cardTopY,
          w: cardW,
          h: barH,
          fill: i % 2 === 0 ? theme.primary : theme.accent,
        }));
        const paras = [
          xmlParagraph({
            text: c.title || `板块 ${i + 1}`,
            fontSize: Math.round(Math.max(18, bodyPt + 2.5) * 100),
            bold: true,
            color: theme.bg === '000000' || theme.bg === '0B1120' ? theme.text : theme.primary,
            spaceAfter: 650,
            theme,
          }),
        ];
        if (Array.isArray(c.bullets) && c.bullets.length > 0) {
          for (const b of c.bullets) {
            paras.push(xmlParagraph({
              text: normalizeBulletText(b),
              fontSize: Math.round(bodyPt * 100),
              color: theme.text,
              bullet: true,
              spaceAfter,
              theme,
            }));
          }
        } else if (c.body) {
          paras.push(xmlParagraph({
            text: String(c.body),
            fontSize: Math.round(bodyPt * 100),
            color: theme.text,
            spaceAfter: 450,
            theme,
          }));
        }
        shapes.push(xmlTextBox({
          id: nextId(),
          name: `CardBody_${i}`,
          x: cx,
          y: cardTopY + barH,
          w: cardW,
          h: cardBodyH,
          anchor: 'ctr',
          paragraphs: paras,
          fill: theme.cardBg,
          line: theme.border,
          marginL: emu(0.24),
          marginR: emu(0.22),
          marginT: emu(0.24),
          marginB: emu(0.2),
        }));
      }
    } else if (layout === 'metrics') {
      const metrics = Array.isArray(slide.metrics) && slide.metrics.length > 0
        ? slide.metrics.slice(0, 4)
        : [{ value: '—', label: '关键指标', detail: '' }];
      const count = metrics.length;
      const gap = emu(0.28);
      const totalW = emu(12.03);
      const cardW = Math.floor((totalW - gap * (count - 1)) / count);
      const metricH = slide.bullets && slide.bullets.length > 0 ? emu(2.65) : emu(3.6);
      for (let i = 0; i < count; i += 1) {
        const m = metrics[i] || {};
        const cx = emu(0.65) + i * (cardW + gap);
        const valText = String(m.value ?? '—');
        const valPt = fitSingleBlockFontSizePt(valText, { maxPt: 34, minPt: 20, boxWIn: (cardW / INCH) - 0.3, boxHIn: 0.9 });
        const paras = [
          xmlParagraph({
            text: valText,
            fontSize: Math.round(valPt * 100),
            bold: true,
            color: i % 2 === 0 ? theme.primary : theme.accent,
            align: 'ctr',
            spaceAfter: 300,
            theme,
          }),
          xmlParagraph({
            text: String(m.label || ''),
            fontSize: 1550,
            bold: true,
            color: theme.text,
            align: 'ctr',
            spaceAfter: 250,
            theme,
          }),
        ];
        if (m.detail) {
          paras.push(xmlParagraph({
            text: String(m.detail),
            fontSize: 1200,
            color: theme.muted,
            align: 'ctr',
            spaceAfter: 0,
            theme,
          }));
        }
        shapes.push(xmlTextBox({
          id: nextId(),
          name: `Metric_${i}`,
          x: cx,
          y: contentTop + emu(0.15),
          w: cardW,
          h: metricH,
          anchor: 'ctr',
          paragraphs: paras,
          fill: theme.cardBg,
          line: theme.border,
          radius: true,
        }));
      }
      if (Array.isArray(slide.bullets) && slide.bullets.length > 0) {
        const noteFit = fitAndPaginateItems(slide.bullets, {
          boxWIn: 11.4,
          boxHIn: 1.55,
          maxPt: 15,
          minPt: 11,
          fontSteps: [15, 13.5, 12, 11],
          spaceAfterPt: 4,
        });
        shapes.push(xmlTextBox({
          id: nextId(),
          name: 'MetricsNotes',
          x: emu(0.65),
          y: contentTop + metricH + emu(0.35),
          w: totalW,
          h: emu(1.85),
          paragraphs: noteFit.pages[0].map((b) =>
            xmlParagraph({ text: b, fontSize: Math.round(noteFit.fontSizePt * 100), color: theme.text, bullet: true, spaceAfter: 400, theme })
          ),
          fill: theme.cardBg,
          line: theme.border,
          radius: true,
          marginL: emu(0.26),
          marginT: emu(0.16),
        }));
      }
    } else if (layout === 'timeline') {
      const steps = Array.isArray(slide.steps) && slide.steps.length > 0
        ? slide.steps.slice(0, 5)
        : (slide.bullets || []).slice(0, 5).map((b, i) => ({ year: `阶段 ${i + 1}`, title: '', detail: normalizeBulletText(b) }));
      const count = Math.max(1, steps.length);
      const totalW = emu(12.03);
      const stepW = Math.floor(totalW / count);
      const lineY = contentTop + emu(0.75);
      shapes.push(xmlRectShape({
        id: nextId(),
        name: 'TimelineBar',
        x: emu(0.9),
        y: lineY,
        w: emu(11.53),
        h: emu(0.05),
        fill: theme.accent,
      }));
      for (let i = 0; i < count; i += 1) {
        const s = steps[i] || {};
        const sx = emu(0.65) + i * stepW;
        shapes.push(xmlTextBox({
          id: nextId(),
          name: `StepYear_${i}`,
          x: sx + emu(0.1),
          y: contentTop + emu(0.15),
          w: stepW - emu(0.2),
          h: emu(0.55),
          paragraphs: [
            xmlParagraph({
              text: String(s.year || s.phase || `阶段 ${i + 1}`),
              fontSize: 1600,
              bold: true,
              color: theme.bg === '000000' || theme.bg === '0B1120' ? theme.accent : theme.primary,
              align: 'ctr',
              spaceAfter: 0,
              theme,
            }),
          ],
        }));
        const detailParas = [];
        if (s.title) {
          detailParas.push(xmlParagraph({
            text: String(s.title),
            fontSize: 1450,
            bold: true,
            color: theme.text,
            align: 'ctr',
            spaceAfter: 300,
            theme,
          }));
        }
        if (s.detail) {
          const detailPt = fitSingleBlockFontSizePt(String(s.detail), {
            maxPt: 13,
            minPt: 10.5,
            boxWIn: (stepW / INCH) - 0.48,
            boxHIn: 2.8,
          });
          detailParas.push(xmlParagraph({
            text: String(s.detail),
            fontSize: Math.round(detailPt * 100),
            color: theme.muted,
            align: 'l',
            spaceAfter: 0,
            theme,
          }));
        }
        shapes.push(xmlTextBox({
          id: nextId(),
          name: `StepCard_${i}`,
          x: sx + emu(0.08),
          y: lineY + emu(0.25),
          w: stepW - emu(0.16),
          h: emu(3.85),
          paragraphs: detailParas.length > 0 ? detailParas : [xmlParagraph({ text: '', fontSize: 1300, color: theme.text, theme })],
          fill: theme.cardBg,
          line: theme.border,
          radius: true,
          marginL: emu(0.16),
          marginR: emu(0.16),
          marginT: emu(0.2),
        }));
      }
    }
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgColor}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr>
        <p:cNvPr id="1" name=""/>
        <p:cNvGrpSpPr/>
        <p:nvPr/>
      </p:nvGrpSpPr>
      <p:grpSpPr>
        <a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm>
      </p:grpSpPr>
      ${shapes.join('\n')}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

function buildNotesSlideXml(notesText, theme) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
         xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
         xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody>
          <a:bodyPr/><a:lstStyle/>
          ${xmlParagraph({ text: notesText, fontSize: 1200, color: theme.text, spaceAfter: 200, theme })}
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:notes>`;
}

function buildThemeXml(theme) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${escapeXml(theme.name)}">
  <a:themeElements>
    <a:clrScheme name="${escapeXml(theme.name)}">
      <a:dk1><a:srgbClr val="${theme.text}"/></a:dk1>
      <a:lt1><a:srgbClr val="${theme.bg}"/></a:lt1>
      <a:dk2><a:srgbClr val="${theme.primary}"/></a:dk2>
      <a:lt2><a:srgbClr val="${theme.cardBg}"/></a:lt2>
      <a:accent1><a:srgbClr val="${theme.primary}"/></a:accent1>
      <a:accent2><a:srgbClr val="${theme.accent}"/></a:accent2>
      <a:accent3><a:srgbClr val="3B82F6"/></a:accent3>
      <a:accent4><a:srgbClr val="10B981"/></a:accent4>
      <a:accent5><a:srgbClr val="F59E0B"/></a:accent5>
      <a:accent6><a:srgbClr val="6366F1"/></a:accent6>
      <a:hlink><a:srgbClr val="2563EB"/></a:hlink>
      <a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Standard">
      <a:majorFont><a:latin typeface="${escapeXml(theme.fontLatin)}"/><a:ea typeface="${escapeXml(theme.fontEa)}"/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="${escapeXml(theme.fontLatin)}"/><a:ea typeface="${escapeXml(theme.fontEa)}"/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Standard">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`;
}

function buildPptxBuffer(spec = {}, { sandboxDir = null } = {}) {
  const rawSlides = Array.isArray(spec.slides) ? spec.slides : [];
  if (rawSlides.length === 0) {
    throw new Error('slides 不能为空，至少需要 1 页幻灯片。');
  }

  const { theme, template, autoSelected, selectionReason } = resolveTemplateAndTheme(spec);
  const expanded = expandSlidesForOverflow(rawSlides);
  const slides = expanded.slides;

  if (slides.length > 60) {
    throw new Error('单份 PPT（含自动分页后）最多支持 60 页幻灯片。');
  }

  const titleTextForDate = `${spec.title || ''} ${spec.subtitle || ''} ${(slides[0] && slides[0].title) || ''}`;
  const deckMeta = {
    title: typeof spec.title === 'string' && spec.title.trim() ? spec.title.trim() : (slides[0].title || '演示文稿'),
    subtitle: typeof spec.subtitle === 'string' ? spec.subtitle.trim() : '',
    author: typeof spec.author === 'string' ? spec.author.trim() : 'my-agent',
    date: resolveDeckDate(spec.date, titleTextForDate),
    footer: typeof spec.footer === 'string' ? spec.footer.trim() : '',
    tag: typeof spec.tag === 'string' ? spec.tag.trim() : '',
  };

  const entries = [];
  const overrides = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
  ];
  const mediaExts = new Set();
  const presRels = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>',
  ];
  const sldIdLst = [];
  let mediaIndex = 0;

  for (let i = 0; i < slides.length; i += 1) {
    const slideNum = i + 1;
    const slide = slides[i];
    const presRelId = `rId${slideNum + 2}`;
    presRels.push(
      `<Relationship Id="${presRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${slideNum}.xml"/>`
    );
    sldIdLst.push(`<p:sldId id="${256 + i}" r:id="${presRelId}"/>`);
    overrides.push(
      `<Override PartName="/ppt/slides/slide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    );

    const slideRels = [
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
    ];
    let nextRelNum = 2;
    let imageRelId = null;

    if (typeof slide.imagePath === 'string' && slide.imagePath.trim()) {
      let imgAbs = null;
      if (sandboxDir) {
        const checked = resolveToolboxPath(sandboxDir, slide.imagePath, {
          allowMissingLeaf: false,
          allowedExtensions: ['.png', '.jpg', '.jpeg'],
        });
        if (!checked.ok) {
          throw new Error(`第 ${slideNum} 页图片路径非法：${checked.detail}`);
        }
        imgAbs = checked.absPath;
      } else {
        const ext = path.extname(slide.imagePath).toLowerCase();
        if (!['.png', '.jpg', '.jpeg'].includes(ext)) {
          throw new Error(`第 ${slideNum} 页图片仅支持 PNG/JPG 格式。`);
        }
        imgAbs = path.resolve(slide.imagePath);
      }
      const imgBuf = fs.readFileSync(imgAbs);
      const extRaw = path.extname(imgAbs).toLowerCase().slice(1);
      const ext = extRaw === 'jpeg' ? 'jpg' : extRaw;
      mediaIndex += 1;
      const mediaFile = `image${mediaIndex}.${ext}`;
      mediaExts.add(ext);
      entries.push({ name: `ppt/media/${mediaFile}`, data: imgBuf, store: true });
      imageRelId = `rId${nextRelNum}`;
      nextRelNum += 1;
      slideRels.push(
        `<Relationship Id="${imageRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaFile}"/>`
      );
    }

    if (typeof slide.notes === 'string' && slide.notes.trim()) {
      const notesRelId = `rId${nextRelNum}`;
      nextRelNum += 1;
      slideRels.push(
        `<Relationship Id="${notesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${slideNum}.xml"/>`
      );
      overrides.push(
        `<Override PartName="/ppt/notesSlides/notesSlide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`
      );
      entries.push({
        name: `ppt/notesSlides/notesSlide${slideNum}.xml`,
        data: buildNotesSlideXml(slide.notes.trim(), theme),
      });
      entries.push({
        name: `ppt/notesSlides/_rels/notesSlide${slideNum}.xml.rels`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${slideNum}.xml"/>
</Relationships>`,
      });
    }

    entries.push({
      name: `ppt/slides/slide${slideNum}.xml`,
      data: buildSlideXml({
        slide,
        slideIndex: slideNum,
        totalSlides: slides.length,
        deckMeta,
        theme,
        imageRelId,
      }),
    });
    entries.push({
      name: `ppt/slides/_rels/slide${slideNum}.xml.rels`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${slideRels.join('\n  ')}
</Relationships>`,
    });
  }

  const defaultExts = [
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
  ];
  if (mediaExts.has('png')) defaultExts.push('<Default Extension="png" ContentType="image/png"/>');
  if (mediaExts.has('jpg')) defaultExts.push('<Default Extension="jpg" ContentType="image/jpeg"/>');

  const nowIso = new Date().toISOString();
  const sourceDesc = `template=${template.id}; source=${template.source.repo} (${template.source.license})`;

  entries.push(
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  ${defaultExts.join('\n  ')}
  ${overrides.join('\n  ')}
</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
    },
    {
      name: 'ppt/presentation.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                saveSubsetFonts="1">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>
    ${sldIdLst.join('\n    ')}
  </p:sldIdLst>
  <p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}" type="screen16x9"/>
  <p:notesSz cx="${SLIDE_H}" cy="${SLIDE_W}"/>
</p:presentation>`,
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${presRels.join('\n  ')}
</Relationships>`,
    },
    {
      name: 'ppt/slideMasters/slideMaster1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="${theme.bg}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`,
    },
    {
      name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`,
    },
    {
      name: 'ppt/slideLayouts/slideLayout1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
             type="blank" preserve="1">
  <p:cSld name="Blank">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`,
    },
    {
      name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`,
    },
    {
      name: 'ppt/theme/theme1.xml',
      data: buildThemeXml(theme),
    },
    {
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
                   xmlns:dc="http://purl.org/dc/elements/1.1/"
                   xmlns:dcterms="http://purl.org/dc/terms/"
                   xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(deckMeta.title)}</dc:title>
  <dc:creator>${escapeXml(deckMeta.author)}</dc:creator>
  <dc:description>${escapeXml(sourceDesc)}</dc:description>
  <dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:modified>
</cp:coreProperties>`,
    },
    {
      name: 'docProps/app.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>my-agent toolbox</Application>
  <Slides>${slides.length}</Slides>
</Properties>`,
    }
  );

  return {
    buffer: buildZip(entries),
    slideCount: slides.length,
    originalSlideCount: rawSlides.length,
    autoShrunk: expanded.autoShrunk,
    autoPaginated: expanded.autoPaginated,
    theme: theme.name,
    template: template.id,
    templateName: template.name,
    templateAutoSelected: autoSelected,
    selectionReason,
    templateSource: { ...template.source },
    title: deckMeta.title,
    expandedSlides: slides,
    resolvedTheme: theme,
    deckMeta,
  };
}

function createPptxFile(spec = {}, options = {}) {
  const { sandboxDir = null, allowedPaths = [], readOnly = false } = options;
  if (readOnly) {
    return { ok: false, error: 'READ_ONLY_MODE', detail: '当前为只读模式，禁止生成 PPT 文件。' };
  }
  const rawPath = typeof spec.path === 'string' ? spec.path.trim() : '';
  if (!rawPath) {
    return { ok: false, error: 'INVALID_PATH', detail: '请提供输出路径（例如 slides.pptx）。' };
  }
  const normalizedPath = rawPath.toLowerCase().endsWith('.pptx') ? rawPath : `${rawPath}.pptx`;

  let targetAbs;
  let targetRel;
  if (sandboxDir) {
    const resolved = resolveToolboxPath(sandboxDir, normalizedPath, {
      allowMissingLeaf: true,
      allowedExtensions: ['.pptx'],
    });
    if (!resolved.ok) return { ok: false, error: resolved.code, detail: resolved.detail };
    if (!isWithinAllowedScope(resolved.relPath, allowedPaths)) {
      return { ok: false, error: 'WRITE_NOT_APPROVED', detail: `路径 ${resolved.relPath} 超出批准写集范围。` };
    }
    targetAbs = resolved.absPath;
    targetRel = resolved.relPath;
  } else {
    targetAbs = path.resolve(normalizedPath);
    targetRel = normalizedPath;
  }

  let built;
  try {
    built = buildPptxBuffer(spec, { sandboxDir });
  } catch (err) {
    return { ok: false, error: 'INVALID_PPTX_SPEC', detail: (err && err.message) || String(err) };
  }

  const writeRes = writeBinarySafely(targetAbs, built.buffer);
  if (!writeRes.ok) return { ok: false, error: writeRes.code, detail: writeRes.detail };

  return {
    ok: true,
    path: targetRel,
    absPath: targetAbs,
    kind: writeRes.kind,
    bytes: writeRes.bytes,
    slideCount: built.slideCount,
    originalSlideCount: built.originalSlideCount,
    autoShrunk: built.autoShrunk,
    autoPaginated: built.autoPaginated,
    theme: built.theme,
    template: built.template,
    templateName: built.templateName,
    templateAutoSelected: built.templateAutoSelected,
    templateSource: built.templateSource,
    title: built.title,
  };
}

module.exports = {
  THEMES,
  SUPPORTED_LAYOUTS,
  resolveTemplateAndTheme,
  expandSlidesForOverflow,
  fitAndPaginateItems,
  estimateVisualLines,
  buildPptxBuffer,
  createPptxFile,
};
