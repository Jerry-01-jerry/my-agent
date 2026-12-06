'use strict';
// D2 模板库注册与选择模块：
// 管理 toolbox/templates/ 下的 PPT（6 套）、报告（3 套）与网页（5 套）主题模板。
// 所有模板均采用 MIT / Apache-2.0 / CC0-1.0 许可或照 docs/ui-mockups/design-system.html 自研，且逐套标注出处。
// 工具箱做 PPT / 报告 / 网页时统一先走 selectTemplate() 选定模板，再填入结构化内容。

const fs = require('node:fs');
const path = require('node:path');

const TEMPLATES_ROOT = path.join(__dirname, 'templates');
const REGISTRY_PATH = path.join(TEMPLATES_ROOT, 'registry.json');
const ALLOWED_LICENSES = new Set(['MIT', 'Apache-2.0', 'CC0', 'CC0-1.0']);
const SUPPORTED_KINDS = new Set(['ppt', 'report', 'web']);

let cachedRegistry = null;

function loadRegistry({ forceReload = false } = {}) {
  if (cachedRegistry && !forceReload) return cachedRegistry;
  const raw = fs.readFileSync(REGISTRY_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.templates)) {
    throw new Error('模板库 registry.json 格式非法：缺少 templates 数组。');
  }
  for (const item of parsed.templates) {
    if (!item || !item.id || !item.kind || !item.source || !item.source.url || !item.source.license) {
      throw new Error(`模板库条目缺少必要字段：${JSON.stringify(item)}`);
    }
    if (!SUPPORTED_KINDS.has(item.kind)) {
      throw new Error(`模板 ${item.id} 类型不受支持：${item.kind}`);
    }
    if (!ALLOWED_LICENSES.has(item.source.license)) {
      throw new Error(`模板 ${item.id} 协议不合规（仅允许 MIT/Apache-2.0/CC0）：${item.source.license}`);
    }
  }
  cachedRegistry = parsed;
  return cachedRegistry;
}

function listTemplates({ kind = null } = {}) {
  const reg = loadRegistry();
  const normKind = typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : null;
  if (normKind && !SUPPORTED_KINDS.has(normKind)) {
    return {
      ok: false,
      error: 'INVALID_TEMPLATE_KIND',
      detail: `不支持的模板类型：${normKind}，可选 ppt、report 或 web。`,
    };
  }
  const items = reg.templates
    .filter((t) => !normKind || t.kind === normKind)
    .map((t) => ({
      id: t.id,
      kind: t.kind,
      name: t.name,
      description: t.description,
      tags: Array.isArray(t.tags) ? t.tags.slice() : [],
      screenshot: t.screenshot,
      sampleFile: `toolbox/templates/${t.sampleFile}`,
      source: { ...t.source },
    }));
  return {
    ok: true,
    kind: normKind || 'all',
    count: items.length,
    templates: items,
  };
}

function getTemplate(templateId, expectedKind = null) {
  const id = typeof templateId === 'string' ? templateId.trim().toLowerCase() : '';
  if (!id) return null;
  const reg = loadRegistry();
  const entry = reg.templates.find((t) => {
    if (expectedKind && t.kind !== expectedKind) return false;
    if (t.id.toLowerCase() === id) return true;
    if (Array.isArray(t.legacyThemeAliases) && t.legacyThemeAliases.includes(id)) return true;
    return false;
  });
  if (!entry) return null;

  const dirAbs = path.join(TEMPLATES_ROOT, entry.path);
  const specPath = path.join(dirAbs, 'template.json');
  let spec = null;
  if (fs.existsSync(specPath)) {
    spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  }

  return {
    ...entry,
    dirAbs,
    spec,
  };
}

function scoreTemplateForQuery(entry, queryText) {
  if (!queryText) return 0;
  const q = queryText.toLowerCase();
  let score = 0;
  if (q.includes(entry.id.toLowerCase())) score += 10;
  if (entry.name && q.includes(entry.name.toLowerCase())) score += 8;
  for (const tag of Array.isArray(entry.tags) ? entry.tags : []) {
    const t = String(tag || '').toLowerCase();
    if (t && q.includes(t)) score += 3;
  }
  for (const alias of Array.isArray(entry.legacyThemeAliases) ? entry.legacyThemeAliases : []) {
    if (alias && q.includes(alias.toLowerCase())) score += 4;
  }
  return score;
}

function getDefaultTemplateId(kind) {
  if (kind === 'ppt') return 'marp-gaia';
  if (kind === 'report') return 'academic-gaia';
  return 'creative-landing';
}

// 工具箱做 PPT / 报告 / 网页前统一调用：先选模板，再填内容。
function selectTemplate({
  kind,
  templateId = null,
  theme = null,
  topic = '',
  style = '',
  audience = '',
  keywords = [],
} = {}) {
  const normKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (!SUPPORTED_KINDS.has(normKind)) {
    return {
      ok: false,
      error: 'INVALID_TEMPLATE_KIND',
      detail: `模板类型必须为 ppt、report 或 web，收到：${String(kind || '')}`,
    };
  }

  const reg = loadRegistry();
  const candidates = reg.templates.filter((t) => t.kind === normKind);
  const availableIds = candidates.map((c) => c.id);

  // 1) 显式指定 template / templateId
  if (typeof templateId === 'string' && templateId.trim()) {
    const found = getTemplate(templateId, normKind);
    if (!found) {
      return {
        ok: false,
        error: 'TEMPLATE_NOT_FOUND',
        detail: `未找到 ${normKind} 模板「${templateId.trim()}」。可用模板：${availableIds.join('、')}`,
        availableTemplates: availableIds,
      };
    }
    return {
      ok: true,
      autoSelected: false,
      reason: `已按指定选用 ${normKind.toUpperCase()} 模板「${found.name}」（${found.id}）`,
      template: found,
    };
  }

  // 2) 兼容旧版 theme 参数（仅 PPT）
  if (normKind === 'ppt' && typeof theme === 'string' && theme.trim()) {
    const mapped = getTemplate(theme, 'ppt');
    if (mapped) {
      return {
        ok: true,
        autoSelected: false,
        reason: `已按主题别名「${theme.trim()}」匹配 PPT 模板「${mapped.name}」（${mapped.id}）`,
        template: mapped,
      };
    }
  }

  // 3) 按主题/风格/听众/关键词自动选最契合模板
  const kwText = Array.isArray(keywords) ? keywords.join(' ') : String(keywords || '');
  const queryText = [topic, style, audience, kwText].filter(Boolean).join(' ');
  let best = null;
  let bestScore = -1;
  for (const cand of candidates) {
    const score = scoreTemplateForQuery(cand, queryText);
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  const defaultId = getDefaultTemplateId(normKind);
  const chosenId = best && bestScore > 0 ? best.id : defaultId;
  const chosen = getTemplate(chosenId, normKind);
  return {
    ok: true,
    autoSelected: true,
    reason: bestScore > 0
      ? `根据内容关键词自动选用 ${normKind.toUpperCase()} 模板「${chosen.name}」（${chosen.id}）`
      : `未指定模板，默认选用 ${normKind.toUpperCase()} 模板「${chosen.name}」（${chosen.id}）`,
    template: chosen,
  };
}

function getTemplateIds(kind) {
  const res = listTemplates({ kind });
  return res.ok ? res.templates.map((t) => t.id) : [];
}

function formatTemplateChoicesForPrompt(kind) {
  const res = listTemplates({ kind });
  if (!res.ok) return '';
  return res.templates
    .map((t) => `${t.id}（${t.name}：${t.description}）`)
    .join('；');
}

module.exports = {
  TEMPLATES_ROOT,
  REGISTRY_PATH,
  ALLOWED_LICENSES,
  SUPPORTED_KINDS,
  loadRegistry,
  listTemplates,
  getTemplate,
  selectTemplate,
  getTemplateIds,
  formatTemplateChoicesForPrompt,
};
