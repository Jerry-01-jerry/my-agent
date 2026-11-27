// 第七轮 B 步任务 2：主进程 Notion 工作日志客户端（Notion-Version: 2025-09-03）。
// 安全红线：
// - 只在主进程使用宿主配置，NOTION_API_KEY / NOTION_DATABASE_ID 绝不进 renderer/事件/日志/磁盘/子进程 env；
// - 只允许 https://api.notion.com，redirect:'error'，拒绝 3xx，15 秒超时；
// - 只写结构化摘要与元数据，绝不写 diff 正文与任何 key，每格文本 <= 2000 字；
// - 失败绝不抛出异常、绝不影响项目运行结果。
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { redactText } = require('../context');

const NOTION_API_BASE = 'https://api.notion.com';
const ALLOWED_NOTION_HOSTS = new Set(['api.notion.com']);
const NOTION_VERSION = '2025-09-03';
const NOTION_TIMEOUT_MS = 15000;
const DEFAULT_RETRY_DELAY_MS = 400;
const MAX_CELL_CHARS = 2000;
const MAX_SELECT_CHARS = 100;

function isAllowedNotionUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (!ALLOWED_NOTION_HOSTS.has(parsed.hostname)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function isValidDatabaseId(rawId) {
  if (typeof rawId !== 'string') return false;
  const trimmed = rawId.trim();
  return /^[a-fA-F0-9-]{16,64}$/.test(trimmed);
}

function truncateCell(text, maxChars = MAX_CELL_CHARS) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars);
}

function sanitizeSelectName(text, fallback = '未知') {
  const clean = String(text || '')
    .replace(/[\r\n,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SELECT_CHARS);
  return clean || fallback;
}

function toTildeDisplayPath(rawPath, homeDir = os.homedir()) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const p = rawPath.trim();
  if (p.startsWith('~/') || p === '~') return p;
  if (homeDir && (p === homeDir || p.startsWith(homeDir + path.sep))) {
    return '~' + p.slice(homeDir.length);
  }
  return p;
}

function mapRunStatusToNotionSelect(status) {
  if (status === 'completed') return '已完成';
  if (status === 'round_limit') return '达到轮限';
  if (status === 'cancelled') return '已停止';
  return '失败';
}

function buildChangedFilesText(run) {
  const activeRounds = Array.isArray(run && run.rounds) ? run.rounds.filter((r) => r && !r.undone) : [];
  if (activeRounds.length === 0) return '无改动文件';

  const byPath = new Map();
  for (const rd of activeRounds) {
    const files = rd && rd.diff && Array.isArray(rd.diff.files) ? rd.diff.files : [];
    for (const f of files) {
      if (!f || typeof f.path !== 'string' || !f.path) continue;
      const prev = byPath.get(f.path) || { added: 0, removed: 0, status: f.status || 'modified' };
      prev.added += typeof f.addedLines === 'number' && Number.isFinite(f.addedLines) ? f.addedLines : 0;
      prev.removed += typeof f.removedLines === 'number' && Number.isFinite(f.removedLines) ? f.removedLines : 0;
      prev.status = f.status || prev.status;
      byPath.set(f.path, prev);
    }
  }

  if (byPath.size === 0) return '无改动文件';
  const parts = [];
  for (const [filePath, info] of byPath.entries()) {
    parts.push(`${filePath} (+${info.added}/-${info.removed})`);
  }
  return parts.join('；');
}

function buildTestText(run) {
  const rounds = Array.isArray(run && run.rounds) ? run.rounds : [];
  const lastActive = [...rounds].reverse().find((r) => r && !r.undone) || null;
  if (!lastActive || !lastActive.testResult) return '未运行';
  const tr = lastActive.testResult;
  if (tr.invalidated) return '已因撤销失效';
  if (!tr.ran) return `未运行（${tr.detail || '已跳过'}）`;
  const statusStr = tr.passed ? '通过' : '失败';
  const exitStr = tr.exitCode !== undefined && tr.exitCode !== null ? String(tr.exitCode) : 'N/A';
  const isoStr = tr.isolated ? '隔离：sandbox-exec' : '测试未隔离';
  return `${statusStr}（exit=${exitStr}，${isoStr}）`;
}

function buildReviewText(run) {
  const rounds = Array.isArray(run && run.rounds) ? run.rounds : [];
  const lastActive = [...rounds].reverse().find((r) => r && !r.undone) || null;
  if (!lastActive || !lastActive.reviewResult) return '未复核';
  const rr = lastActive.reviewResult;
  if (rr.invalidated) return '已因撤销失效';
  if (!rr.ok) return `未完成（${rr.error || '失败'}）`;
  const who = rr.reviewerModel ? `${rr.reviewerProviderId} (${rr.reviewerModel})` : (rr.reviewerProviderId || '未知');
  const verdict = rr.verdict === 'pass' ? '通过' : '未通过';
  const summary = rr.summary ? ` — ${rr.summary}` : '';
  return `${who}：${verdict}${summary}`;
}

function buildLeftoversText(run) {
  const rounds = Array.isArray(run && run.rounds) ? run.rounds : [];
  const lastActive = [...rounds].reverse().find((r) => r && !r.undone) || null;
  const leftovers = [];
  if (run && run.status === 'cancelled') {
    leftovers.push('用户主动停止，部分改动已保留快照供核查或撤销');
  }
  if (run && run.status === 'round_limit') {
    leftovers.push(`已达到最大轮数上限（${run.maxRounds || 0} 轮），仍有未通过验收或测试项`);
  }
  if (run && run.status === 'failed' && run.failReason) {
    leftovers.push(`运行失败：${run.failReason}`);
  }
  if (lastActive && lastActive.testResult && !lastActive.testResult.passed) {
    leftovers.push(`最近测试未通过（exit=${lastActive.testResult.exitCode ?? 'N/A'}）`);
  }
  if (
    lastActive &&
    lastActive.reviewResult &&
    lastActive.reviewResult.ok &&
    Array.isArray(lastActive.reviewResult.unmetAcceptanceIds) &&
    lastActive.reviewResult.unmetAcceptanceIds.length > 0
  ) {
    leftovers.push(`未满足验收项：${lastActive.reviewResult.unmetAcceptanceIds.join('、')}`);
  }
  if (run && Array.isArray(run.undoneRounds) && run.undoneRounds.length > 0) {
    leftovers.push(`已撤销轮次：第 ${run.undoneRounds.join('、')} 轮`);
  }
  return leftovers.length > 0 ? leftovers.join('；') : '无遗留问题';
}

function aggregateUsageNumbers(run) {
  const rounds = Array.isArray(run && run.rounds) ? run.rounds : [];
  let inputTokens = 0;
  let outputTokens = 0;
  let calls = 0;
  for (const rd of rounds) {
    const u = rd && rd.usage;
    if (!u || typeof u !== 'object') continue;
    if (typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens) && u.inputTokens > 0) {
      inputTokens += Math.round(u.inputTokens);
    }
    if (typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens) && u.outputTokens > 0) {
      outputTokens += Math.round(u.outputTokens);
    }
    if (typeof u.calls === 'number' && Number.isFinite(u.calls) && u.calls > 0) {
      calls += Math.round(u.calls);
    }
  }
  return { inputTokens, outputTokens, calls };
}

function buildNotionPagePayload(run, { dataSourceId, endedAt = Date.now(), secrets = [], homeDir = os.homedir() } = {}) {
  const redact = (val) => truncateCell(redactText(String(val ?? ''), secrets), MAX_CELL_CHARS);
  const rawDisplay = (run && (run.displayPath || (run.binding && run.binding.realPath))) || '';
  const tildePath = toTildeDisplayPath(rawDisplay, homeDir);
  const folderName =
    (run && run.binding && run.binding.realPath ? path.basename(run.binding.realPath) : '') ||
    (rawDisplay ? path.basename(rawDisplay) : '') ||
    '未命名项目';

  const endedIso = new Date(typeof endedAt === 'number' && Number.isFinite(endedAt) ? endedAt : Date.now()).toISOString();
  const statusSelect = mapRunStatusToNotionSelect(run && run.status);
  const usage = aggregateUsageNumbers(run);

  const richTextProp = (txt) => ({
    rich_text: [{ text: { content: redact(txt) } }],
  });

  return {
    parent: {
      type: 'data_source_id',
      data_source_id: String(dataSourceId || ''),
    },
    properties: {
      目标: {
        title: [{ text: { content: redact((run && run.goal) || '未命名目标') } }],
      },
      日期: {
        date: { start: endedIso },
      },
      项目: {
        select: { name: sanitizeSelectName(redactText(folderName, secrets), '未命名项目') },
      },
      项目路径: richTextProp(tildePath || rawDisplay || '未提供'),
      结果: {
        select: { name: statusSelect },
      },
      轮数: richTextProp(`${(run && run.round) || 0}/${(run && run.maxRounds) || 0}`),
      改动文件: richTextProp(buildChangedFilesText(run)),
      测试: richTextProp(buildTestText(run)),
      复核: richTextProp(buildReviewText(run)),
      输入token: { number: usage.inputTokens },
      输出token: { number: usage.outputTokens },
      调用数: { number: usage.calls },
      遗留: richTextProp(buildLeftoversText(run)),
      运行ID: richTextProp((run && run.runId) || ''),
    },
  };
}

function isRedirectError(err) {
  if (!err) return false;
  const parts = [err.message, err.code, err.cause && err.cause.message, err.cause && err.cause.code]
    .filter(Boolean)
    .join(' ');
  return /redirect/i.test(parts);
}

function sleepMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function createNotionLogger(deps = {}) {
  const getNotionConfig = typeof deps.getNotionConfig === 'function' ? deps.getNotionConfig : () => null;
  const getExtraSecrets = typeof deps.getExtraSecrets === 'function' ? deps.getExtraSecrets : () => [];
  const fetchFn = typeof deps.fetchFn === 'function' ? deps.fetchFn : (...args) => fetch(...args);
  const apiBase = typeof deps.apiBase === 'string' && deps.apiBase.trim() ? deps.apiBase.trim().replace(/\/+$/, '') : NOTION_API_BASE;
  const timeoutMs = typeof deps.timeoutMs === 'number' && deps.timeoutMs > 0 ? deps.timeoutMs : NOTION_TIMEOUT_MS;
  const retryDelayMs = typeof deps.retryDelayMs === 'number' && deps.retryDelayMs >= 0 ? deps.retryDelayMs : DEFAULT_RETRY_DELAY_MS;
  const homeDir = deps.homeDir || os.homedir();

  // 缓存 key = sha256(apiKey):databaseId -> dataSourceId（内存不以明文 key 作键）
  const dataSourceCache = new Map();

  function cacheKeyFor(apiKey, databaseId) {
    const hash = crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16);
    return `${hash}:${databaseId}`;
  }

  async function requestOnce(url, { method = 'GET', apiKey, body = undefined } = {}) {
    if (!isAllowedNotionUrl(url)) {
      return {
        ok: false,
        retryable: false,
        status: 0,
        error: 'DISALLOWED_HOST',
        reason: '拒绝向非 api.notion.com 主机发送请求',
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Notion-Version': NOTION_VERSION,
      Accept: 'application/json',
    };
    const init = {
      method,
      headers,
      redirect: 'error',
      signal: controller.signal,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    try {
      const res = await fetchFn(url, init);
      const status = typeof res.status === 'number' ? res.status : 0;

      if (status >= 300 && status < 400) {
        return {
          ok: false,
          retryable: false,
          status,
          error: 'REDIRECT_REJECTED',
          reason: `拒绝重定向响应 (${status})`,
        };
      }

      const rawText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      let json = null;
      try {
        json = rawText ? JSON.parse(rawText) : null;
      } catch (_) {
        json = null;
      }

      if (res.ok && status >= 200 && status < 300) {
        return { ok: true, status, json };
      }

      const apiCode = json && typeof json.code === 'string' ? json.code : '';
      if (status === 401) {
        return {
          ok: false,
          retryable: false,
          status,
          error: 'UNAUTHORIZED',
          reason: 'Notion API Key 无效或未授权 (401)',
        };
      }
      if (status === 403) {
        return {
          ok: false,
          retryable: false,
          status,
          error: 'FORBIDDEN',
          reason: 'Notion 集成权限不足 (403)',
        };
      }
      if (status === 404) {
        const isNotFound = apiCode === 'object_not_found' || !apiCode;
        return {
          ok: false,
          retryable: false,
          status,
          error: isNotFound ? 'OBJECT_NOT_FOUND' : 'NOT_FOUND',
          reason: '数据库未找到或未添加到 Notion 连接 (404 object_not_found)',
        };
      }
      if (status >= 500) {
        return {
          ok: false,
          retryable: true,
          status,
          error: 'SERVER_ERROR',
          reason: `Notion 服务异常 (${status})`,
        };
      }
      return {
        ok: false,
        retryable: false,
        status,
        error: apiCode ? apiCode.toUpperCase() : 'HTTP_ERROR',
        reason: `Notion 接口拒绝请求 (${status}${apiCode ? ' ' + apiCode : ''})`,
      };
    } catch (err) {
      if (isRedirectError(err)) {
        return {
          ok: false,
          retryable: false,
          status: 0,
          error: 'REDIRECT_REJECTED',
          reason: '拒绝重定向响应',
        };
      }
      const timedOut = Boolean(controller.signal.aborted);
      return {
        ok: false,
        retryable: true,
        status: 0,
        error: timedOut ? 'TIMEOUT' : 'NETWORK',
        reason: timedOut ? '请求超时（15 秒）' : '网络错误',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestWithRetry(url, opts) {
    const first = await requestOnce(url, opts);
    if (first.ok || !first.retryable) return first;
    await sleepMs(retryDelayMs);
    return requestOnce(url, opts);
  }

  async function resolveDataSourceId(apiKey, databaseId) {
    const cKey = cacheKeyFor(apiKey, databaseId);
    if (dataSourceCache.has(cKey)) {
      return { ok: true, dataSourceId: dataSourceCache.get(cKey), cached: true };
    }
    const dbUrl = `${apiBase}/v1/databases/${encodeURIComponent(databaseId)}`;
    const res = await requestWithRetry(dbUrl, { method: 'GET', apiKey });
    if (!res.ok) return res;

    const list = res.json && Array.isArray(res.json.data_sources) ? res.json.data_sources : [];
    const dsId = list[0] && typeof list[0].id === 'string' ? list[0].id.trim() : '';
    if (!dsId) {
      return {
        ok: false,
        status: res.status,
        error: 'MISSING_DATA_SOURCE',
        reason: '数据库响应中未包含 data_sources[0].id',
      };
    }
    dataSourceCache.set(cKey, dsId);
    return { ok: true, dataSourceId: dsId, cached: false };
  }

  async function recordProjectRun(run, { endedAt = Date.now() } = {}) {
    try {
      const cfg = getNotionConfig();
      const apiKey = cfg && typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
      const databaseId = cfg && typeof cfg.databaseId === 'string' ? cfg.databaseId.trim() : '';

      if (!apiKey || !databaseId) {
        return {
          ok: false,
          skipped: true,
          status: 'skipped',
          notice: '未配置 Notion，已跳过记录',
        };
      }

      if (!isValidDatabaseId(databaseId)) {
        return {
          ok: false,
          skipped: false,
          status: 'failed',
          error: 'INVALID_DATABASE_ID',
          reason: 'NOTION_DATABASE_ID 格式不合法',
          notice: 'Notion 记录失败：NOTION_DATABASE_ID 格式不合法',
        };
      }

      const secrets = [apiKey, ...(Array.isArray(getExtraSecrets()) ? getExtraSecrets() : [])].filter(Boolean);

      const dsRes = await resolveDataSourceId(apiKey, databaseId);
      if (!dsRes.ok) {
        const cleanReason = redactText(dsRes.reason || dsRes.error || '获取数据源失败', secrets);
        return {
          ok: false,
          skipped: false,
          status: 'failed',
          error: dsRes.error || 'NOTION_ERROR',
          statusCode: dsRes.status || 0,
          reason: cleanReason,
          notice: `Notion 记录失败：${cleanReason}`,
        };
      }

      const payload = buildNotionPagePayload(run, {
        dataSourceId: dsRes.dataSourceId,
        endedAt,
        secrets,
        homeDir,
      });

      const pageUrl = `${apiBase}/v1/pages`;
      const pageRes = await requestWithRetry(pageUrl, {
        method: 'POST',
        apiKey,
        body: payload,
      });

      if (!pageRes.ok) {
        if (pageRes.status === 404) {
          dataSourceCache.delete(cacheKeyFor(apiKey, databaseId));
        }
        const cleanReason = redactText(pageRes.reason || pageRes.error || '写入页面失败', secrets);
        return {
          ok: false,
          skipped: false,
          status: 'failed',
          error: pageRes.error || 'NOTION_ERROR',
          statusCode: pageRes.status || 0,
          reason: cleanReason,
          notice: `Notion 记录失败：${cleanReason}`,
        };
      }

      return {
        ok: true,
        skipped: false,
        status: 'logged',
        pageId: (pageRes.json && typeof pageRes.json.id === 'string' && pageRes.json.id) || null,
        dataSourceId: dsRes.dataSourceId,
        notice: '已记入 Notion',
      };
    } catch (err) {
      const cfg = (() => {
        try { return getNotionConfig(); } catch (_) { return null; }
      })();
      const secrets = [
        cfg && cfg.apiKey,
        ...(Array.isArray(getExtraSecrets()) ? getExtraSecrets() : []),
      ].filter(Boolean);
      const cleanReason = redactText(String((err && err.message) || '内部异常'), secrets).slice(0, 160);
      return {
        ok: false,
        skipped: false,
        status: 'failed',
        error: 'INTERNAL_ERROR',
        reason: cleanReason,
        notice: `Notion 记录失败：${cleanReason}`,
      };
    }
  }

  function clearCache() {
    dataSourceCache.clear();
  }

  return {
    recordProjectRun,
    clearCache,
  };
}

module.exports = {
  NOTION_API_BASE,
  ALLOWED_NOTION_HOSTS,
  NOTION_VERSION,
  NOTION_TIMEOUT_MS,
  MAX_CELL_CHARS,
  isAllowedNotionUrl,
  isValidDatabaseId,
  mapRunStatusToNotionSelect,
  toTildeDisplayPath,
  buildNotionPagePayload,
  createNotionLogger,
};
