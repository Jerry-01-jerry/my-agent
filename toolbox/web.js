'use strict';
// 模板驱动网页生成器（D2）：
// 做网页时统一先调用 selectTemplate({ kind: 'web', ... }) 选定 toolbox/templates/web/ 中的 5 套开源改写模板之一，
// 再把结构化内容安全转义后填入对应 HTML 槽位，输出离线零 CDN 依赖的 HTML + CSS 成品。

const fs = require('node:fs');
const path = require('node:path');
const { selectTemplate } = require('./templates');
const { resolveToolboxPath, isWithinAllowedScope, writeBinarySafely } = require('./path-guard');

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHref(raw) {
  const s = String(raw == null ? '#' : raw).trim();
  if (!s) return '#';
  if (/^(?:#|\/|\.\/|\.\.\/|https?:\/\/|mailto:)/i.test(s)) return s;
  return '#';
}

function clampPercent(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 50;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function renderNavItems(items, { allowActive = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  return list
    .map((item) => {
      const label = typeof item === 'string' ? item : (item && item.label) || '';
      const href = typeof item === 'string' ? '#' : sanitizeHref(item && item.href);
      const activeCls = allowActive && item && item.active ? ' class="is-active"' : '';
      return `<a href="${escapeHtml(href)}"${activeCls}>${escapeHtml(label)}</a>`;
    })
    .join('\n        ');
}

function renderTemplateSlots(templateId, merged) {
  const replacements = {
    pageTitle: escapeHtml(merged.pageTitle || merged.title || '网页成品'),
    brand: escapeHtml(merged.brand || merged.title || 'my-agent'),
    footerText: escapeHtml(merged.footerText || ''),
    navItemsHtml: renderNavItems(merged.navItems, {
      allowActive: templateId === 'tabler-dashboard' || templateId === 'simple-admin',
    }),
  };

  if (templateId === 'creative-landing') {
    replacements.heroTag = escapeHtml(merged.heroTag || '');
    replacements.heroTitle = escapeHtml(merged.heroTitle || merged.title || '');
    replacements.heroSubtitle = escapeHtml(merged.heroSubtitle || merged.subtitle || '');
    replacements.ctaText = escapeHtml(merged.ctaText || '了解更多');
    replacements.ctaHref = escapeHtml(sanitizeHref(merged.ctaHref || '#features'));
    replacements.aboutTitle = escapeHtml(merged.aboutTitle || '');
    replacements.aboutBody = escapeHtml(merged.aboutBody || '');
    replacements.featuresTitle = escapeHtml(merged.featuresTitle || '核心特性');
    const features = Array.isArray(merged.features) ? merged.features : [];
    replacements.featuresHtml = features
      .map((f, idx) => `
          <article class="feature-card">
            <div class="feature-badge">${escapeHtml(f.badge || String(idx + 1).padStart(2, '0'))}</div>
            <h3>${escapeHtml(f.title || '')}</h3>
            <p>${escapeHtml(f.body || f.detail || '')}</p>
          </article>`)
      .join('');
    replacements.showcaseTitle = escapeHtml(merged.showcaseTitle || '应用展示');
    const showcase = Array.isArray(merged.showcaseItems) ? merged.showcaseItems : [];
    replacements.showcaseHtml = showcase
      .map((s) => `
          <article class="showcase-card">
            <span class="showcase-cat">${escapeHtml(s.category || '')}</span>
            <h3>${escapeHtml(s.title || '')}</h3>
            <p>${escapeHtml(s.detail || s.body || '')}</p>
          </article>`)
      .join('');
  } else if (templateId === 'resume-portfolio') {
    const fullName = merged.fullName || merged.title || '个人主页';
    replacements.initials = escapeHtml(merged.initials || Array.from(String(fullName))[0] || '简');
    replacements.fullName = escapeHtml(fullName);
    replacements.roleTitle = escapeHtml(merged.roleTitle || merged.subtitle || '');
    replacements.contactLine = escapeHtml(merged.contactLine || '');
    replacements.bio = escapeHtml(merged.bio || '');
    replacements.experienceTitle = escapeHtml(merged.experienceTitle || '经历与实践');
    const exps = Array.isArray(merged.experiences) ? merged.experiences : [];
    replacements.experiencesHtml = exps
      .map((e) => `
          <article class="exp-item">
            <div class="exp-head">
              <h3>${escapeHtml(e.title || '')}</h3>
              <span class="exp-period">${escapeHtml(e.period || '')}</span>
            </div>
            <div class="exp-org">${escapeHtml(e.org || '')}</div>
            <p class="exp-summary">${escapeHtml(e.summary || '')}</p>
          </article>`)
      .join('');
    replacements.projectsTitle = escapeHtml(merged.projectsTitle || '代表作品');
    const projects = Array.isArray(merged.projects) ? merged.projects : [];
    replacements.projectsHtml = projects
      .map((p) => `
          <article class="project-card">
            <span class="project-tag">${escapeHtml(p.tag || '')}</span>
            <h3>${escapeHtml(p.name || p.title || '')}</h3>
            <p>${escapeHtml(p.desc || p.detail || '')}</p>
          </article>`)
      .join('');
    replacements.skillsTitle = escapeHtml(merged.skillsTitle || '核心技能');
    const skills = Array.isArray(merged.skills) ? merged.skills : [];
    replacements.skillsHtml = skills
      .map((sk) => `<span class="skill-pill">${escapeHtml(sk)}</span>`)
      .join('\n          ');
  } else if (templateId === 'clean-blog') {
    replacements.heroTitle = escapeHtml(merged.heroTitle || merged.title || '');
    replacements.heroSubtitle = escapeHtml(merged.heroSubtitle || merged.subtitle || '');
    const posts = Array.isArray(merged.posts) ? merged.posts : [];
    replacements.postsHtml = posts
      .map((p) => `
      <article class="post-preview">
        ${p.tag ? `<span class="post-tag">${escapeHtml(p.tag)}</span>` : ''}
        <h2>${escapeHtml(p.title || '')}</h2>
        <p class="post-subtitle">${escapeHtml(p.subtitle || p.excerpt || '')}</p>
        <div class="post-meta">${escapeHtml(p.meta || '')}</div>
      </article>`)
      .join('');
    replacements.calloutTitle = escapeHtml(merged.calloutTitle || '关于本专栏');
    replacements.calloutBody = escapeHtml(merged.calloutBody || '');
  } else if (templateId === 'tabler-dashboard') {
    replacements.pretitle = escapeHtml(merged.pretitle || 'OVERVIEW');
    replacements.dashboardTitle = escapeHtml(merged.dashboardTitle || merged.title || '数据看板');
    replacements.actionText = escapeHtml(merged.actionText || '查看明细');
    const metrics = Array.isArray(merged.metrics) ? merged.metrics : [];
    replacements.metricsHtml = metrics
      .map((m) => {
        const tone = m.tone === 'neutral' ? 'neutral' : 'up';
        return `
          <article class="kpi-card">
            <div class="kpi-top">
              <span class="kpi-label">${escapeHtml(m.label || '')}</span>
              ${m.trend ? `<span class="kpi-badge ${tone}">${escapeHtml(m.trend)}</span>` : ''}
            </div>
            <div class="kpi-value">${escapeHtml(m.value ?? '—')}</div>
            <div class="kpi-sub">${escapeHtml(m.sub || '')}</div>
          </article>`;
      })
      .join('');
    replacements.barsTitle = escapeHtml(merged.barsTitle || '分布统计');
    const bars = Array.isArray(merged.bars) ? merged.bars : [];
    replacements.barsHtml = bars
      .map((b) => `
            <div class="bar-row">
              <div class="bar-row-head">
                <span>${escapeHtml(b.label || '')}</span>
                <strong>${escapeHtml(b.value || `${clampPercent(b.percent)}%`)}</strong>
              </div>
              <div class="bar-track"><div class="bar-fill" style="width:${clampPercent(b.percent)}%"></div></div>
            </div>`)
      .join('');
    replacements.tableTitle = escapeHtml(merged.tableTitle || '明细列表');
    const headers = Array.isArray(merged.tableHeaders) ? merged.tableHeaders : [];
    replacements.tableHeadersHtml = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
    const rows = Array.isArray(merged.tableRows) ? merged.tableRows : [];
    replacements.tableRowsHtml = rows
      .map((r) => {
        const cells = Array.isArray(r) ? r : [];
        return `<tr>${cells
          .map((c, idx) => (idx === 3 ? `<td><span class="status-pill">${escapeHtml(c)}</span></td>` : `<td>${escapeHtml(c)}</td>`))
          .join('')}</tr>`;
      })
      .join('\n                ');
  } else if (templateId === 'simple-admin') {
    replacements.topbarRight = escapeHtml(merged.topbarRight || '');
    replacements.consoleTitle = escapeHtml(merged.consoleTitle || merged.title || '管理控制台');
    replacements.consoleSubtitle = escapeHtml(merged.consoleSubtitle || merged.subtitle || '');
    const tiles = Array.isArray(merged.tiles) ? merged.tiles : [];
    replacements.tilesHtml = tiles
      .map((t) => {
        const tone = ['indigo', 'emerald', 'amber', 'sky'].includes(t.tone) ? t.tone : 'indigo';
        return `
          <article class="stat-tile tone-${tone}">
            <div class="tile-label">${escapeHtml(t.label || '')}</div>
            <div class="tile-value">${escapeHtml(t.value ?? '—')}</div>
            <div class="tile-foot">${escapeHtml(t.foot || '')}</div>
          </article>`;
      })
      .join('');
    replacements.leftPanelTitle = escapeHtml(merged.leftPanelTitle || '渠道占比');
    const channels = Array.isArray(merged.channels) ? merged.channels : [];
    replacements.channelsHtml = channels
      .map((c) => `
              <div class="channel-row">
                <div class="channel-meta"><span>${escapeHtml(c.name || '')}</span><strong>${escapeHtml(c.count || '')}</strong></div>
                <div class="channel-track"><div class="channel-fill" style="width:${clampPercent(c.percent)}%"></div></div>
              </div>`)
      .join('');
    replacements.rightPanelTitle = escapeHtml(merged.rightPanelTitle || '系统状态');
    const statuses = Array.isArray(merged.statuses) ? merged.statuses : [];
    replacements.statusesHtml = statuses
      .map((s) => `
              <div class="status-row">
                <div>
                  <div class="status-name">${escapeHtml(s.name || '')}</div>
                  <div class="status-detail">${escapeHtml(s.detail || '')}</div>
                </div>
                <span class="status-ok">${escapeHtml(s.state || '正常')}</span>
              </div>`)
      .join('');
    replacements.tableTitle = escapeHtml(merged.tableTitle || '操作记录');
    const headers = Array.isArray(merged.tableHeaders) ? merged.tableHeaders : [];
    replacements.tableHeadersHtml = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
    const rows = Array.isArray(merged.tableRows) ? merged.tableRows : [];
    replacements.tableRowsHtml = rows
      .map((r) => `<tr>${(Array.isArray(r) ? r : []).map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`)
      .join('\n                ');
  }

  return replacements;
}

function renderWebpageFromTemplate(spec = {}) {
  const picked = selectTemplate({
    kind: 'web',
    templateId: spec.template || spec.templateId || null,
    topic: spec.title || spec.pageTitle || spec.heroTitle || '',
    style: spec.style || '',
    keywords: spec.keywords || [],
  });
  if (!picked.ok) {
    return picked;
  }

  const tpl = picked.template;
  const htmlPath = path.join(tpl.dirAbs, 'index.html');
  const cssPath = path.join(tpl.dirAbs, 'style.css');
  const rawHtml = fs.readFileSync(htmlPath, 'utf8');
  const rawCss = fs.readFileSync(cssPath, 'utf8');

  const sampleData = (tpl.spec && tpl.spec.sampleData) || {};
  const userData = spec.data && typeof spec.data === 'object' ? spec.data : {};
  const merged = {
    ...sampleData,
    ...userData,
  };
  // 允许直接在顶层传 title / subtitle / brand / footerText 等常用字段
  for (const key of [
    'pageTitle', 'title', 'subtitle', 'brand', 'heroTag', 'heroTitle', 'heroSubtitle',
    'ctaText', 'ctaHref', 'aboutTitle', 'aboutBody', 'featuresTitle', 'features',
    'showcaseTitle', 'showcaseItems', 'fullName', 'roleTitle', 'contactLine', 'bio',
    'experiences', 'projects', 'skills', 'posts', 'calloutTitle', 'calloutBody',
    'pretitle', 'dashboardTitle', 'actionText', 'metrics', 'barsTitle', 'bars',
    'consoleTitle', 'consoleSubtitle', 'tiles', 'channels', 'statuses',
    'tableTitle', 'tableHeaders', 'tableRows', 'navItems', 'footerText',
  ]) {
    if (spec[key] !== undefined) merged[key] = spec[key];
  }
  if (spec.title && !spec.pageTitle && !userData.pageTitle) {
    merged.pageTitle = spec.title;
  }

  const replacements = renderTemplateSlots(tpl.id, merged);
  let html = rawHtml;
  for (const [key, val] of Object.entries(replacements)) {
    html = html.split(`{{${key}}}`).join(val);
  }
  // 清理未命中的兜底占位符
  html = html.replace(/\{\{[a-zA-Z0-9_]+\}\}/g, '');

  const cssFileName = typeof spec.cssFileName === 'string' && spec.cssFileName.trim()
    ? spec.cssFileName.trim()
    : 'style.css';

  if (spec.inlineCss === true) {
    html = html.replace(
      /<link\s+rel="stylesheet"\s+href="\.\/style\.css"\s*\/?>/i,
      `<style>\n${rawCss}\n  </style>`
    );
  } else if (cssFileName !== 'style.css') {
    html = html.replace(
      /<link\s+rel="stylesheet"\s+href="\.\/style\.css"\s*\/?>/i,
      `<link rel="stylesheet" href="./${escapeHtml(cssFileName)}">`
    );
  }

  return {
    ok: true,
    html,
    css: rawCss,
    cssFileName,
    inlineCss: spec.inlineCss === true,
    templateId: tpl.id,
    templateName: tpl.name,
    templateSource: tpl.source,
    templateLicense: tpl.source.license,
    templateSelectionReason: picked.reason,
    autoSelected: picked.autoSelected,
  };
}

function createWebpageFile(spec = {}, options = {}) {
  const { sandboxDir = null, allowedPaths = [], readOnly = false } = options;
  if (readOnly) {
    return { ok: false, error: 'READ_ONLY_MODE', detail: '当前为只读模式，禁止生成网页文件。' };
  }
  const rawPath = typeof spec.path === 'string' ? spec.path.trim() : '';
  if (!rawPath) {
    return { ok: false, error: 'INVALID_PATH', detail: '请提供输出路径（例如 index.html 或 site/index.html）。' };
  }
  const normalizedHtmlPath = /\.(?:html?|htm)$/i.test(rawPath) ? rawPath : `${rawPath}.html`;
  const cssRelCandidate = path.posix.join(
    path.posix.dirname(normalizedHtmlPath.replace(/\\/g, '/')),
    typeof spec.cssFileName === 'string' && spec.cssFileName.trim() ? spec.cssFileName.trim() : 'style.css'
  ).replace(/^\.\//, '');

  const rendered = renderWebpageFromTemplate(spec);
  if (!rendered.ok) return rendered;

  let htmlAbs;
  let htmlRel;
  let cssAbs = null;
  let cssRel = null;

  if (sandboxDir) {
    const resolvedHtml = resolveToolboxPath(sandboxDir, normalizedHtmlPath, {
      allowMissingLeaf: true,
      allowedExtensions: ['.html', '.htm'],
    });
    if (!resolvedHtml.ok) return { ok: false, error: resolvedHtml.code, detail: resolvedHtml.detail };
    if (!isWithinAllowedScope(resolvedHtml.relPath, allowedPaths)) {
      return { ok: false, error: 'WRITE_NOT_APPROVED', detail: `路径 ${resolvedHtml.relPath} 超出批准写集范围。` };
    }
    htmlAbs = resolvedHtml.absPath;
    htmlRel = resolvedHtml.relPath;

    if (!rendered.inlineCss) {
      const resolvedCss = resolveToolboxPath(sandboxDir, cssRelCandidate, {
        allowMissingLeaf: true,
        allowedExtensions: ['.css'],
      });
      if (!resolvedCss.ok) return { ok: false, error: resolvedCss.code, detail: resolvedCss.detail };
      if (!isWithinAllowedScope(resolvedCss.relPath, allowedPaths)) {
        return { ok: false, error: 'WRITE_NOT_APPROVED', detail: `样式路径 ${resolvedCss.relPath} 超出批准写集范围。` };
      }
      cssAbs = resolvedCss.absPath;
      cssRel = resolvedCss.relPath;
    }
  } else {
    htmlAbs = path.resolve(normalizedHtmlPath);
    htmlRel = normalizedHtmlPath;
    if (!rendered.inlineCss) {
      cssAbs = path.join(path.dirname(htmlAbs), rendered.cssFileName);
      cssRel = cssRelCandidate;
    }
  }

  const writeHtml = writeBinarySafely(htmlAbs, Buffer.from(rendered.html, 'utf8'));
  if (!writeHtml.ok) return { ok: false, error: writeHtml.code, detail: writeHtml.detail };

  const files = [{ path: htmlRel, absPath: htmlAbs, kind: writeHtml.kind, bytes: writeHtml.bytes }];
  if (!rendered.inlineCss && cssAbs) {
    const writeCss = writeBinarySafely(cssAbs, Buffer.from(rendered.css, 'utf8'));
    if (!writeCss.ok) return { ok: false, error: writeCss.code, detail: writeCss.detail };
    files.push({ path: cssRel, absPath: cssAbs, kind: writeCss.kind, bytes: writeCss.bytes });
  }

  return {
    ok: true,
    path: htmlRel,
    absPath: htmlAbs,
    cssPath: cssRel,
    kind: writeHtml.kind,
    bytes: writeHtml.bytes,
    files,
    templateId: rendered.templateId,
    templateName: rendered.templateName,
    templateSource: rendered.templateSource,
    templateLicense: rendered.templateLicense,
    templateSelectionReason: rendered.templateSelectionReason,
    autoSelected: rendered.autoSelected,
  };
}

module.exports = {
  escapeHtml,
  renderWebpageFromTemplate,
  createWebpageFile,
};
