'use strict';
// R9-P3（二期 L3）：ACP 客户端 + 写手会话开启流程。
//
// 只用标准 ACP 帧（ndjson，一行一个 JSON-RPC 2.0 消息）：
//   initialize / session/new / session/load / session/prompt / session/cancel，
// 以及 agent → client 的 session/update 通知与 session/request_permission 请求。
//
// 安全增量（docs/round9-phase2-arch.md §2.1、docs/review-r9-p6m.md §4.4）：
//   · 只允许 0 或 1 个 MCP 服务（A1：宿主 127.0.0.1 HTTP 服务；L3 兼容：stdio），名字必须是 my_agent，工具只放行 my_agent_ask
//   · 逐条回答 session/request_permission，默认选项是拒绝项，不扩大授权
//   · 加载历史必须零副作用：重放里出现写类 tool_call 帧即判历史污染，直接失败
//   · 取消后到达的迟到帧一律丢弃并计数，不投递给调用方
const fs = require('fs');
const path = require('path');

const { canonicalRealpath, pathsOverlap } = require('../../scripts/sandbox/gen-profile');
const { matchProtectedPath } = require('../../project/candidate-gate');

const { MAX_TEXT_BYTES } = (() => {
  try {
    // member-events 的文本上限就是事件契约上限，这里复用同一个数。
    return { MAX_TEXT_BYTES: 65536 };
  } catch (_) {
    return { MAX_TEXT_BYTES: 65536 };
  }
})();

const ACP_PROTOCOL_VERSION = 1;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_CANCEL_TIMEOUT_MS = 15000;

const MCP_SERVER_NAME = 'my_agent';
const ALLOWED_MCP_TOOLS = Object.freeze(['my_agent_ask']);
const ALLOWED_CARD_TOOLS = Object.freeze(['Read', 'Edit', 'Write', 'Glob', 'Grep']);
const WRITE_CARD_TOOLS = Object.freeze(['Edit', 'Write']);
const DEFAULT_PROJECT_DIR_TOOLS = Object.freeze(['Grep', 'Glob']);
// R2-P2-1：无路径缺省 PROJECT_DIR 分支仅允许封闭的已知无路径参数键，出现任何未知键一律 fail-closed。
// 真实 Qoder CLI schema 尚未在 L9 真机完整留证，这里只列已确认无路径含义的最小键集（留给 L9 真机补充记录）。
const PATHLESS_ALLOWED_KEYS_BY_TOOL = Object.freeze({
  Glob: Object.freeze(['pattern']),
  Grep: Object.freeze(['pattern', 'glob', 'type', 'output_mode', '-i', '-n']),
});
const PATH_INPUT_KEYS = Object.freeze([
  'file_path', 'path', 'filePath', 'target_path', 'targetPath', 'dir', 'directory', 'cwd',
]);

// 历史重放允许出现的帧类型：只描述已发生过的对话，不能再产生副作用。
const HISTORY_KINDS = Object.freeze([
  'agent_message_chunk', 'user_message_chunk', 'agent_thought_chunk',
  'plan', 'current_mode_update', 'available_commands_update',
]);
// 写类帧：加载期间出现说明历史被污染（或被伪造成新动作），拒绝接受。
const WRITE_KINDS = Object.freeze(['tool_call', 'tool_call_update', 'tool_call_content']);

function makeError(message, code, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function fail(code, message, extra) {
  throw makeError(message, code, extra);
}

function assertText(text, label, maxBytes = MAX_TEXT_BYTES) {
  if (typeof text !== 'string' || !text) fail('INVALID_ARGUMENT', `${label} 必须是非空字符串`);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) fail('INVALID_ARGUMENT', `${label} 超过 ${maxBytes} 字节`);
}

function redactBearerTokens(text, extraTokens = []) {
  let out = String(text || '').replace(/\bBearer\s+[0-9a-f]{32,}\b/gi, 'Bearer [REDACTED_MCP_TOKEN]');
  for (const tok of extraTokens) {
    if (typeof tok === 'string' && tok.length >= 16) {
      out = out.split(tok).join('[REDACTED_MCP_TOKEN]');
    }
  }
  return out;
}

function redactTokenValue(value, extraTokens = [], depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactBearerTokens(value, extraTokens);
  if (Array.isArray(value)) return value.map((item) => redactTokenValue(item, extraTokens, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactTokenValue(v, extraTokens, depth + 1);
    }
    return out;
  }
  return value;
}

function assertMcpSurface(mcpServers, { allowStdio = false } = {}) {
  const list = mcpServers === undefined || mcpServers === null ? [] : mcpServers;
  if (!Array.isArray(list)) fail('ACP_MCP_SURFACE_REJECTED', 'mcpServers 必须是数组');
  if (list.length > 1) fail('ACP_MCP_SURFACE_REJECTED', `只允许一个 MCP 服务，实际 ${list.length} 个`);
  if (list.length === 0) return [];
  const server = list[0];
  if (!server || typeof server !== 'object' || Array.isArray(server)) {
    fail('ACP_MCP_SURFACE_REJECTED', 'MCP 服务必须是对象');
  }
  if (server.name !== MCP_SERVER_NAME) fail('ACP_MCP_SURFACE_REJECTED', `MCP 服务名必须是 ${MCP_SERVER_NAME}`);

  if (server.type === 'http') {
    const allowedKeys = new Set(['name', 'type', 'url', 'headers', 'tools']);
    for (const k of Object.keys(server)) {
      if (!allowedKeys.has(k)) fail('ACP_MCP_SURFACE_REJECTED', `HTTP MCP 包含未放行字段: ${k}`);
    }
    if (typeof server.url !== 'string' || !server.url) {
      fail('ACP_MCP_SURFACE_REJECTED', 'HTTP MCP 缺少 url');
    }
    let parsed;
    try {
      parsed = new URL(server.url);
    } catch (_) {
      fail('ACP_MCP_SURFACE_REJECTED', 'HTTP MCP url 非法');
    }
    const portNum = Number(parsed.port);
    if (
      parsed.protocol !== 'http:'
      || parsed.hostname !== '127.0.0.1'
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
      || parsed.pathname !== '/mcp'
      || !Number.isInteger(portNum)
      || portNum < 1024
      || portNum > 65535
      || server.url !== `http://127.0.0.1:${portNum}/mcp`
    ) {
      fail('ACP_MCP_SURFACE_REJECTED', 'HTTP MCP url 必须严格为 http://127.0.0.1:<1024-65535>/mcp');
    }
    if (!Array.isArray(server.headers) || server.headers.length !== 1) {
      fail('ACP_MCP_SURFACE_REJECTED', 'HTTP MCP headers 必须仅含单个 Authorization Bearer 头');
    }
    const hdr = server.headers[0];
    if (!hdr || typeof hdr !== 'object' || Array.isArray(hdr)) {
      fail('ACP_MCP_SURFACE_REJECTED', 'HTTP MCP header 必须是对象');
    }
    const hdrKeys = Object.keys(hdr).sort();
    if (hdrKeys.length !== 2 || hdrKeys[0] !== 'name' || hdrKeys[1] !== 'value') {
      fail('ACP_MCP_SURFACE_REJECTED', 'HTTP MCP header 字段必须仅为 name/value');
    }
    if (hdr.name !== 'Authorization' || typeof hdr.value !== 'string' || !/^Bearer [0-9a-f]{64}$/.test(hdr.value)) {
      fail('ACP_MCP_SURFACE_REJECTED', 'HTTP MCP Authorization 必须是 256 位 hex Bearer 令牌');
    }
    if (server.tools !== undefined) {
      if (!Array.isArray(server.tools) || server.tools.length !== 1 || server.tools[0] !== ALLOWED_MCP_TOOLS[0]) {
        fail('ACP_MCP_SURFACE_REJECTED', 'MCP 工具白名单只允许 my_agent_ask');
      }
    }
    return [{
      type: 'http',
      name: MCP_SERVER_NAME,
      url: server.url,
      headers: [{ name: 'Authorization', value: hdr.value }],
    }];
  }

  if (server.type !== 'stdio') fail('ACP_MCP_SURFACE_REJECTED', 'MCP 服务类型必须是 http 或 stdio');
  if (!allowStdio) fail('ACP_MCP_SURFACE_REJECTED', '当前目标不允许 stdio MCP 服务');
  if (typeof server.command !== 'string' || !server.command) fail('ACP_MCP_SURFACE_REJECTED', 'MCP 服务缺少 command');
  if (server.args !== undefined && !Array.isArray(server.args)) fail('ACP_MCP_SURFACE_REJECTED', 'MCP args 必须是数组');
  const tools = server.tools === undefined ? [] : server.tools;
  if (!Array.isArray(tools) || tools.length > ALLOWED_MCP_TOOLS.length) {
    fail('ACP_MCP_SURFACE_REJECTED', 'MCP 工具白名单被放宽');
  }
  for (const tool of tools) {
    if (!ALLOWED_MCP_TOOLS.includes(tool)) fail('ACP_MCP_SURFACE_REJECTED', `MCP 工具未放行: ${tool}`);
  }
  return [{
    name: MCP_SERVER_NAME,
    type: 'stdio',
    command: server.command,
    args: (server.args || []).slice(),
    tools: (tools.length ? tools : ALLOWED_MCP_TOOLS).slice(),
  }];
}

// ---------------------------------------------------------------- 帧读取

function createFrameReader(options = {}) {
  const maxFrameBytes = options.maxFrameBytes || MAX_FRAME_BYTES;
  const onFrame = options.onFrame || (() => {});
  const onError = options.onError || (() => {});
  const stats = { frames: 0, errors: 0, bytes: 0 };
  let buffer = '';
  let discarding = false;

  function emitError(code, detail) {
    stats.errors += 1;
    onError(makeError(detail || code, code));
  }

  function handleLine(line) {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, 'utf8') > maxFrameBytes) {
      emitError('ACP_FRAME_TOO_LARGE', `单帧超过 ${maxFrameBytes} 字节`);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      emitError('ACP_INVALID_FRAME', '帧不是合法 JSON');
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      emitError('ACP_INVALID_FRAME', '帧必须是 JSON 对象');
      return;
    }
    stats.frames += 1;
    onFrame(msg);
  }

  return {
    push(chunk) {
      if (chunk === undefined || chunk === null) return;
      const text = String(chunk);
      stats.bytes += Buffer.byteLength(text, 'utf8');
      buffer += text;
      for (;;) {
        const lf = buffer.indexOf('\n');
        if (lf === -1) break;
        const line = buffer.slice(0, lf);
        buffer = buffer.slice(lf + 1);
        if (discarding) { discarding = false; continue; }
        handleLine(line);
      }
      if (Buffer.byteLength(buffer, 'utf8') > maxFrameBytes) {
        emitError('ACP_FRAME_TOO_LARGE', `未结束的帧超过 ${maxFrameBytes} 字节`);
        buffer = '';
        discarding = true;
      }
    },
    stats: () => Object.assign({}, stats),
    pending: () => buffer.length,
  };
}

// ---------------------------------------------------------------- ACP 客户端

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return { value: null, quality: 'unknown' };
  const pick = (keys) => {
    for (const key of keys) {
      const value = usage[key];
      if (Number.isSafeInteger(value) && value >= 0) return { key, value };
    }
    return null;
  };
  const input = pick(['inputTokens', 'promptTokens', 'input_tokens']);
  const output = pick(['outputTokens', 'completionTokens', 'output_tokens']);
  if (!input && !output) return { value: null, quality: 'unknown' };
  const inVal = input ? input.value : 0;
  const outVal = output ? output.value : 0;
  // R9-P6B 实测：Qoder ACP 1.1.96 回包 usage 全为 0，不能当成已核实实耗。
  if (inVal === 0 && outVal === 0) return { value: null, quality: 'unknown' };
  return {
    value: {
      inputTokens: input ? input.value : null,
      outputTokens: output ? output.value : null,
    },
    quality: 'reported',
  };
}

// ---------------------------------------------------------------- 权限白名单裁决（R9-P6W）

function pickDenyOutcome(options) {
  const deny = options.find((o) => o && o.kind === 'reject_once')
    || options.find((o) => o && o.kind === 'reject_always');
  if (deny) {
    return { selectedKind: deny.kind, outcome: { outcome: 'selected', optionId: deny.optionId } };
  }
  return { selectedKind: 'cancelled', outcome: { outcome: 'cancelled' } };
}

function makeDenyDecision(options, reason, extra = {}) {
  return Object.assign({
    allowed: false,
    reason,
    toolName: extra.toolName || null,
    paths: extra.paths || [],
    escalatedToOwner: false,
  }, pickDenyOutcome(options));
}

function isWithinNormalizedDir(target, base) {
  if (typeof target !== 'string' || typeof base !== 'string' || !target || !base) return false;
  if (target !== base && !target.startsWith(base + '/')) return false;
  for (const form of ['NFC', 'NFD']) {
    const nt = target.normalize(form).toLowerCase();
    const nb = base.normalize(form).toLowerCase();
    if (nt !== nb && !nt.startsWith(nb + '/')) return false;
  }
  const rel = path.relative(base, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

function hasForbiddenAuthSegment(targetPath) {
  return String(targetPath).split('/').some((seg) => {
    const norm = seg.normalize('NFC').toLowerCase();
    return norm === '.auth' || norm === '.qoder-cn' || norm === '.qoder';
  });
}

function resolveTargetInsideProject(rawPath, rpProjectDir) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, reason: 'UNRESOLVABLE_PATH' };
  }
  if (rawPath.includes('\0') || /[\r\n]/.test(rawPath) || rawPath.startsWith('~')) {
    return { ok: false, reason: 'UNRESOLVABLE_PATH' };
  }
  const candidateAbs = path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.resolve(rpProjectDir, rawPath);

  let st = null;
  try {
    st = fs.lstatSync(candidateAbs);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return { ok: false, reason: 'UNRESOLVABLE_PATH' };
  }

  if (st) {
    let rp;
    try {
      rp = canonicalRealpath(candidateAbs);
    } catch (_) {
      return { ok: false, reason: st.isSymbolicLink() ? 'DANGLING_SYMLINK' : 'UNRESOLVABLE_PATH' };
    }
    if (!isWithinNormalizedDir(rp, rpProjectDir)) {
      return { ok: false, reason: st.isSymbolicLink() ? 'SYMLINK_ESCAPE' : 'OUTSIDE_PROJECT_DIR' };
    }
    return { ok: true, resolved: rp };
  }

  // 目标尚不存在（例如 Write 新文件）：沿父链找到最长已存在祖先并用 realpath 校验，拒绝悬空符号链接与中间目录逃逸。
  const tail = [];
  let cur = candidateAbs;
  while (cur && cur !== '/' && cur !== '.') {
    const base = path.basename(cur);
    if (!base || base === '.' || base === '..') return { ok: false, reason: 'UNRESOLVABLE_PATH' };
    tail.unshift(base);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
    let pst = null;
    try {
      pst = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      return { ok: false, reason: 'UNRESOLVABLE_PATH' };
    }
    let rpParent;
    try {
      rpParent = canonicalRealpath(cur);
    } catch (_) {
      return { ok: false, reason: pst.isSymbolicLink() ? 'DANGLING_SYMLINK' : 'UNRESOLVABLE_PATH' };
    }
    let rpSt;
    try {
      rpSt = fs.statSync(rpParent);
    } catch (_) {
      return { ok: false, reason: 'UNRESOLVABLE_PATH' };
    }
    if (!rpSt.isDirectory()) return { ok: false, reason: 'UNRESOLVABLE_PATH' };
    const resolved = path.join(rpParent, ...tail);
    if (!isWithinNormalizedDir(resolved, rpProjectDir)) {
      return { ok: false, reason: pst.isSymbolicLink() ? 'SYMLINK_ESCAPE' : 'OUTSIDE_PROJECT_DIR' };
    }
    return { ok: true, resolved };
  }
  return { ok: false, reason: 'UNRESOLVABLE_PATH' };
}

function validateCharClassBody(body) {
  if (!body || body.startsWith('^') || body.startsWith('!')) return false;
  if (body.includes('[:') || body.includes('[.') || body.includes('[=')) return false;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === '[' || ch === ']' || ch === '\\') return false;
    const code = ch.charCodeAt(0);
    if (code === 46 || code === 47 || code === 126) return false; // '.', '/', '~'
    if (i + 2 < body.length && body[i + 1] === '-' && body[i + 2] !== ']') {
      const endCh = body[i + 2];
      if (endCh === '[' || endCh === ']' || endCh === '\\') return false;
      const endCode = endCh.charCodeAt(0);
      if (endCode < code) return false;
      if ((code <= 46 && 46 <= endCode) || (code <= 47 && 47 <= endCode) || (code <= 126 && 126 <= endCode)) {
        return false;
      }
      i += 3;
    } else {
      i += 1;
    }
  }
  return true;
}

function expandBracesBounded(pattern, { maxDepth = 3, maxResults = 64 } = {}) {
  function walk(str, depth) {
    if (depth > maxDepth) return null;
    const open = str.indexOf('{');
    if (open === -1) {
      if (str.includes('}')) return null;
      return [str];
    }
    let bal = 0;
    let close = -1;
    const commaPositions = [];
    for (let i = open; i < str.length; i += 1) {
      const c = str[i];
      if (c === '{') {
        bal += 1;
      } else if (c === '}') {
        bal -= 1;
        if (bal === 0) {
          close = i;
          break;
        }
        if (bal < 0) return null;
      } else if (c === ',' && bal === 1) {
        commaPositions.push(i);
      }
    }
    if (close === -1) return null;

    const prefix = str.slice(0, open);
    if (prefix.includes('}')) return null;
    const inner = str.slice(open + 1, close);
    const suffix = str.slice(close + 1);

    if (!inner || inner.includes('..')) return null;
    const branches = [];
    let prev = open + 1;
    for (const pos of commaPositions) {
      branches.push(str.slice(prev, pos));
      prev = pos + 1;
    }
    branches.push(str.slice(prev, close));
    if (branches.some((b) => b.length === 0)) return null;

    const expandedSuffix = walk(suffix, depth);
    if (!expandedSuffix) return null;

    const out = [];
    for (const branch of branches) {
      const expandedBranch = walk(branch, depth + 1);
      if (!expandedBranch) return null;
      for (const bItem of expandedBranch) {
        for (const sItem of expandedSuffix) {
          out.push(prefix + bItem + sItem);
          if (out.length > maxResults) return null;
        }
      }
    }
    return out;
  }

  return walk(pattern, 0);
}

function validateSafeGlobPattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 1024) {
    return { ok: false, reason: 'UNSAFE_PATTERN' };
  }
  if (/[\0\r\n\\:]/.test(pattern) || pattern.includes('//')) {
    return { ok: false, reason: 'UNSAFE_PATTERN' };
  }
  if (/[!?+*@]\(/.test(pattern)) {
    return { ok: false, reason: 'UNSAFE_PATTERN' };
  }
  const expanded = expandBracesBounded(pattern, { maxDepth: 3, maxResults: 64 });
  if (!expanded || expanded.length === 0) {
    return { ok: false, reason: 'UNSAFE_PATTERN' };
  }
  for (const cand of expanded) {
    if (!cand || cand.startsWith('/') || cand.startsWith('~') || cand.includes('//')) {
      return { ok: false, reason: 'UNSAFE_PATTERN' };
    }
    // 严格校验所有 [...] 字符组，确保其中不可能匹配 '.'、'/'、'~'，且拒绝取反/不闭合。
    for (let i = 0; i < cand.length; i += 1) {
      const ch = cand[i];
      if (ch === ']') return { ok: false, reason: 'UNSAFE_PATTERN' };
      if (ch === '[') {
        const close = cand.indexOf(']', i + 1);
        if (close === -1) return { ok: false, reason: 'UNSAFE_PATTERN' };
        const body = cand.slice(i + 1, close);
        if (!validateCharClassBody(body)) return { ok: false, reason: 'UNSAFE_PATTERN' };
        i = close;
      }
    }
    const segs = cand.split('/');
    for (const seg of segs) {
      if (!seg || seg === '..' || /^[.?]{2}$/.test(seg)) {
        return { ok: false, reason: 'UNSAFE_PATTERN' };
      }
      if (hasForbiddenAuthSegment(seg)) {
        return { ok: false, reason: 'UNSAFE_PATTERN' };
      }
      if (!/[*?[\]{}]/.test(seg) && matchProtectedPath(seg).hit) {
        return { ok: false, reason: 'UNSAFE_PATTERN' };
      }
    }
  }
  return { ok: true, expandedCount: expanded.length };
}

function extractPermissionTargets(toolCall, { toolName = '', defaultDir = null } = {}) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {};
  if (tc.rawInput !== undefined && tc.rawInput !== null && (typeof tc.rawInput !== 'object' || Array.isArray(tc.rawInput))) {
    return { ok: false, reason: 'UNRESOLVABLE_PATH' };
  }
  const rawInput = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : null;
  const targets = [];
  let sawExplicitPathField = false;

  // R2-P3-1 统一口径：显式空值（locations: [] / paths: [] / path: ''）与显式 null（locations/paths/path 为 null）
  // 一律视为「显式给出了非法/空路径参数」，直接返回 UNRESOLVABLE_PATH 拒绝，不回落到缺省 PROJECT_DIR。
  if (rawInput) {
    for (const key of PATH_INPUT_KEYS) {
      if (rawInput[key] !== undefined) {
        sawExplicitPathField = true;
        if (typeof rawInput[key] !== 'string') return { ok: false, reason: 'UNRESOLVABLE_PATH' };
        targets.push(rawInput[key]);
      }
    }
    if (rawInput.paths !== undefined) {
      sawExplicitPathField = true;
      if (!Array.isArray(rawInput.paths) || rawInput.paths.length === 0) {
        return { ok: false, reason: 'UNRESOLVABLE_PATH' };
      }
      for (const p of rawInput.paths) {
        if (typeof p !== 'string') return { ok: false, reason: 'UNRESOLVABLE_PATH' };
        targets.push(p);
      }
    }
  }
  if (tc.locations !== undefined) {
    sawExplicitPathField = true;
    if (!Array.isArray(tc.locations) || tc.locations.length === 0) {
      return { ok: false, reason: 'UNRESOLVABLE_PATH' };
    }
    for (const loc of tc.locations) {
      if (!loc || typeof loc !== 'object' || typeof loc.path !== 'string') {
        return { ok: false, reason: 'UNRESOLVABLE_PATH' };
      }
      if (!targets.includes(loc.path)) targets.push(loc.path);
    }
  }
  if (targets.length === 0) {
    if (
      DEFAULT_PROJECT_DIR_TOOLS.includes(toolName)
      && !sawExplicitPathField
      && rawInput
      && typeof rawInput.pattern === 'string'
      && rawInput.pattern.length > 0
      && typeof defaultDir === 'string'
      && defaultDir
    ) {
      const allowedKeys = PATHLESS_ALLOWED_KEYS_BY_TOOL[toolName] || [];
      for (const key of Object.keys(rawInput)) {
        if (!allowedKeys.includes(key)) {
          return { ok: false, reason: 'UNKNOWN_INPUT_KEY' };
        }
      }
      return { ok: true, targets: [defaultDir], rawInput, defaultedToProjectDir: true };
    }
    return { ok: false, reason: 'UNRESOLVABLE_PATH' };
  }
  return { ok: true, targets, rawInput, defaultedToProjectDir: false };
}

function evaluatePermissionRequest(params, policy, { isLoading = false } = {}) {
  const options = Array.isArray(params && params.options) ? params.options : [];
  const tc = params && params.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
  const toolName = (tc._meta && tc._meta.qoder && typeof tc._meta.qoder.toolName === 'string' && tc._meta.qoder.toolName)
    || (typeof tc.toolName === 'string' && tc.toolName)
    || (typeof tc.name === 'string' && tc.name)
    || '';

  if (!policy || typeof policy !== 'object') {
    return makeDenyDecision(options, 'NO_POLICY', { toolName });
  }
  if (isLoading) {
    return makeDenyDecision(options, 'LOADING_READ_ONLY', { toolName });
  }

  const allowedTools = Array.isArray(policy.allowedTools)
    ? policy.allowedTools.filter((t) => ALLOWED_CARD_TOOLS.includes(t))
    : [];
  if (!toolName || !allowedTools.includes(toolName) || tc.kind === 'execute') {
    return makeDenyDecision(options, 'TOOL_NOT_ALLOWED', { toolName });
  }

  let rpProjectDir;
  try {
    if (typeof policy.projectDir !== 'string' || !policy.projectDir) throw new Error('missing');
    const st = fs.lstatSync(policy.projectDir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('not dir');
    rpProjectDir = canonicalRealpath(policy.projectDir);
  } catch (_) {
    return makeDenyDecision(options, 'INVALID_POLICY_PROJECT_DIR', { toolName });
  }

  const extracted = extractPermissionTargets(tc, { toolName, defaultDir: rpProjectDir });
  if (!extracted.ok) {
    return makeDenyDecision(options, extracted.reason, { toolName });
  }

  if (toolName === 'Glob') {
    const pat = extracted.rawInput && extracted.rawInput.pattern;
    if (typeof pat !== 'string' || !validateSafeGlobPattern(pat).ok) {
      return makeDenyDecision(options, 'UNSAFE_PATTERN', { toolName });
    }
  } else if (toolName === 'Grep' && extracted.rawInput && extracted.rawInput.glob !== undefined && extracted.rawInput.glob !== null) {
    if (typeof extracted.rawInput.glob !== 'string' || !validateSafeGlobPattern(extracted.rawInput.glob).ok) {
      return makeDenyDecision(options, 'UNSAFE_PATTERN', { toolName });
    }
  }

  const forbiddenRoots = Array.isArray(policy.forbiddenRoots) ? policy.forbiddenRoots : [];
  const resolvedPaths = [];
  for (const rawTarget of extracted.targets) {
    const r = resolveTargetInsideProject(rawTarget, rpProjectDir);
    if (!r.ok) {
      return makeDenyDecision(options, r.reason, { toolName });
    }
    if (hasForbiddenAuthSegment(r.resolved)) {
      return makeDenyDecision(options, 'OUTSIDE_PROJECT_DIR', { toolName });
    }
    for (const root of forbiddenRoots) {
      if (pathsOverlap(r.resolved, root)) {
        return makeDenyDecision(options, 'OUTSIDE_PROJECT_DIR', { toolName });
      }
    }
    const rel = path.relative(rpProjectDir, r.resolved);
    if (WRITE_CARD_TOOLS.includes(toolName)) {
      if (!rel || matchProtectedPath(rel).hit) {
        return makeDenyDecision(options, 'PROTECTED_PATH', { toolName });
      }
    } else if (rel && matchProtectedPath(rel).hit) {
      // .git / .my-agent / .npmrc / .mcp.json 等受保护路径读也保守拦截（如需要只读普通源码不命中）
      return makeDenyDecision(options, 'PROTECTED_PATH', { toolName });
    }
    resolvedPaths.push(r.resolved);
  }

  // 永不选 allow_always：必须存在显式 allow_once 才放行，否则一律 reject_once / cancelled。
  const allowOnce = options.find((o) => o && o.kind === 'allow_once');
  if (!allowOnce) {
    return makeDenyDecision(options, 'NO_ALLOW_ONCE_OPTION', { toolName, paths: resolvedPaths });
  }

  return {
    allowed: true,
    reason: 'ALLOWED_IN_PROJECT_DIR',
    toolName,
    paths: resolvedPaths,
    selectedKind: 'allow_once',
    outcome: { outcome: 'selected', optionId: allowOnce.optionId },
    escalatedToOwner: false,
  };
}

function createAcpClient(options = {}) {
  const {
    transport,
    cancelTimeoutMs = DEFAULT_CANCEL_TIMEOUT_MS,
    maxFrameBytes = MAX_FRAME_BYTES,
    onUpdate = null,
    cancelTimeoutHard = true,
    permissionPolicy = null,
    onPermissionDecision = null,
    allowStdioMcp = false,
  } = options;
  if (!transport || typeof transport.write !== 'function') fail('INVALID_ARGUMENT', 'transport.write 必填');

  const stats = {
    framesIn: 0, framesOut: 0, requests: 0, prompts: 0, updates: 0,
    lateFramesDropped: 0, permissionRequests: 0, permissionDenied: 0,
    permissionGranted: 0, writes: 0, errors: 0, loadReplays: 0, cancels: 0,
  };

  let nextId = 1;
  let initialized = false;
  let closed = false;
  let loading = null; // { sessionId, replayedUpdates, violation }
  let agentInfo = null;
  const pending = new Map();
  const turnsBySession = new Map();
  const permissionLog = [];
  const mcpTokens = new Set();

  function trackServerTokens(servers) {
    for (const s of servers) {
      if (s && s.type === 'http' && Array.isArray(s.headers)) {
        for (const h of s.headers) {
          if (h && typeof h.value === 'string') {
            const raw = h.value.replace(/^Bearer\s+/i, '').trim();
            if (raw.length >= 16) mcpTokens.add(raw);
          }
        }
      }
    }
  }

  const reader = createFrameReader({
    maxFrameBytes,
    onFrame: (msg) => { stats.framesIn += 1; handleFrame(msg); },
    onError: () => { stats.errors += 1; },
  });

  function send(obj) {
    if (closed) fail('ACP_CLOSED', '客户端已关闭');
    transport.write(JSON.stringify(obj) + '\n');
    stats.framesOut += 1;
  }

  function respond(id, result) {
    send({ jsonrpc: '2.0', id, result });
  }

  function respondError(id, code, message) {
    send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  function request(method, params, opts = {}) {
    const id = nextId++;
    stats.requests += 1;
    const promise = new Promise((resolve, reject) => {
      const entry = { id, method, resolve, reject, timer: null };
      if (opts.timeoutMs) {
        entry.timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(makeError(`${method} 超时 ${opts.timeoutMs}ms`, 'ACP_TIMEOUT'));
        }, opts.timeoutMs);
        if (entry.timer.unref) entry.timer.unref();
      }
      pending.set(id, entry);
    });
    try {
      send({ jsonrpc: '2.0', id, method, params });
    } catch (err) {
      const entry = pending.get(id);
      pending.delete(id);
      if (entry && entry.timer) clearTimeout(entry.timer);
      throw err;
    }
    return promise;
  }

  function settle(id, fn) {
    const entry = pending.get(id);
    if (!entry) return false;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    fn(entry);
    return true;
  }

  function updateText(update) {
    if (!update) return '';
    if (update.content && typeof update.content.text === 'string') return update.content.text;
    if (typeof update.text === 'string') return update.text;
    return '';
  }

  function handleUpdate(params) {
    const sessionId = params && params.sessionId;
    const update = params && params.update;
    const kind = update && update.sessionUpdate;

    if (loading && (!sessionId || sessionId === loading.sessionId)) {
      if (WRITE_KINDS.includes(kind)) {
        const err = makeError(`加载历史时出现写类帧: ${kind}`, 'ACP_LOAD_REPLAY_SIDE_EFFECT', {
          detail: { update: kind, toolCallId: update.toolCallId || null },
        });
        loading.violation = err;
        // 立刻打断加载请求：宁可新开，也不接受被污染的历史。
        for (const [id, entry] of pending) {
          if (entry.method === 'session/load') settle(id, (e) => e.reject(err));
        }
        return;
      }
      if (!HISTORY_KINDS.includes(kind)) {
        stats.errors += 1;
        return;
      }
      const text = updateText(update);
      if (text) loading.replayedUpdates.push(text);
      stats.loadReplays += 1;
      return;
    }

    const turn = sessionId ? turnsBySession.get(sessionId) : null;
    if (turn && turn.cancelled) {
      stats.lateFramesDropped += 1;
      turn.dropped += 1;
      return;
    }
    stats.updates += 1;
    if (turn) turn.updates.push(update);
    if (typeof onUpdate === 'function') onUpdate({ sessionId, update });
  }

  function handlePermission(params) {
    stats.permissionRequests += 1;
    const requestId = params && params.__requestId;
    const decision = evaluatePermissionRequest(params, permissionPolicy, { isLoading: Boolean(loading) });
    if (decision.allowed) {
      stats.permissionGranted += 1;
    } else {
      stats.permissionDenied += 1;
    }
    const entry = {
      requestId: requestId === undefined ? null : requestId,
      allowed: decision.allowed,
      reason: decision.reason,
      toolName: decision.toolName,
      paths: decision.paths,
      selectedKind: decision.selectedKind,
      escalatedToOwner: false,
    };
    permissionLog.push(entry);
    if (typeof onPermissionDecision === 'function') onPermissionDecision(entry);
    if (requestId !== undefined) respond(requestId, { outcome: decision.outcome });
    return decision.outcome;
  }

  function handleFrame(msg) {
    if (msg.method !== undefined && msg.method !== null) {
      if (msg.id !== undefined && msg.id !== null) {
        if (msg.method === 'session/request_permission') {
          const params = Object.assign({}, msg.params, { __requestId: msg.id });
          handlePermission(params);
          return;
        }
        respondError(msg.id, -32601, `unsupported agent request: ${msg.method}`);
        return;
      }
      if (msg.method === 'session/update') { handleUpdate(msg.params); return; }
      stats.errors += 1;
      return;
    }
    if (msg.id === undefined || msg.id === null) { stats.errors += 1; return; }
    const error = msg.error;
    if (error) {
      const tokenList = [...mcpTokens];
      settle(msg.id, (entry) => entry.reject(makeError(
        `${entry.method} 失败: ${redactBearerTokens(error.message || 'agent error', tokenList)}`,
        'ACP_AGENT_ERROR',
        { rpcCode: error.code, data: error.data === undefined ? null : redactTokenValue(error.data, tokenList) })));
      return;
    }
    settle(msg.id, (entry) => entry.resolve(msg.result === undefined ? null : msg.result));
  }

  transport.onData(reader.push);

  const api = {
    initialize(params = {}) {
      if (initialized) fail('ACP_ALREADY_INITIALIZED', '已经 initialize 过');
      if (closed) fail('ACP_CLOSED', '客户端已关闭');
      return request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: params.clientCapabilities || {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: params.clientName || 'my-agent-harness', version: params.clientVersion || '0.0.0' },
      }).then((result) => {
        if (!result || result.protocolVersion !== ACP_PROTOCOL_VERSION) {
          fail('ACP_PROTOCOL_VERSION_MISMATCH',
            `协议版本不一致：期望 ${ACP_PROTOCOL_VERSION}，实际 ${result && result.protocolVersion}`);
        }
        initialized = true;
        agentInfo = {
          protocolVersion: result.protocolVersion,
          loadSession: result.agentCapabilities ? result.agentCapabilities.loadSession === true : false,
          mcpCapabilities: result.agentCapabilities && result.agentCapabilities.mcpCapabilities
            ? result.agentCapabilities.mcpCapabilities
            : null,
          name: (result.agentInfo && result.agentInfo.name) || 'unknown',
          version: (result.agentInfo && result.agentInfo.version) || null,
        };
        return agentInfo;
      });
    },

    get agent() {
      return agentInfo ? Object.assign({}, agentInfo) : null;
    },

    newSession({ cwd, mcpServers } = {}) {
      if (!initialized) fail('ACP_NOT_INITIALIZED', '必须先 initialize');
      if (typeof cwd !== 'string' || !cwd) fail('INVALID_ARGUMENT', 'cwd 必填');
      const servers = assertMcpSurface(mcpServers, { allowStdio: allowStdioMcp });
      trackServerTokens(servers);
      return request('session/new', { cwd, mcpServers: servers }).then((result) => {
        if (!result || typeof result.sessionId !== 'string' || !result.sessionId) {
          fail('ACP_PROTOCOL_ERROR', 'session/new 没有返回 sessionId');
        }
        return { sessionId: result.sessionId, modes: result.modes || null };
      });
    },

    loadSession({ sessionId, cwd, mcpServers } = {}) {
      if (!initialized) fail('ACP_NOT_INITIALIZED', '必须先 initialize');
      if (typeof sessionId !== 'string' || !sessionId) fail('INVALID_ARGUMENT', 'sessionId 必填');
      if (typeof cwd !== 'string' || !cwd) fail('INVALID_ARGUMENT', 'cwd 必填');
      if (agentInfo && agentInfo.loadSession !== true) {
        fail('ACP_LOAD_UNSUPPORTED', '该 agent 未声明 loadSession 能力');
      }
      const servers = assertMcpSurface(mcpServers, { allowStdio: allowStdioMcp });
      trackServerTokens(servers);
      loading = { sessionId, replayedUpdates: [], violation: null };
      const state = loading;
      return request('session/load', { sessionId, cwd, mcpServers: servers })
        .then((result) => {
          if (state.violation) throw state.violation;
          return {
            sessionId,
            replayedUpdates: state.replayedUpdates.slice(),
            modes: (result && result.modes) || null,
          };
        })
        .finally(() => {
          if (loading === state) loading = null;
        });
    },

    prompt({ sessionId, text } = {}) {
      if (!initialized) fail('ACP_NOT_INITIALIZED', '必须先 initialize');
      if (typeof sessionId !== 'string' || !sessionId) fail('INVALID_ARGUMENT', 'sessionId 必填');
      assertText(text, 'prompt');
      stats.prompts += 1;
      stats.writes += 1;
      const turn = { sessionId, updates: [], cancelled: false, dropped: 0, startedAt: Date.now() };
      turnsBySession.set(sessionId, turn);
      return request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
        .then((result) => {
          const usage = normalizeUsage(result && result.usage);
          return {
            stopReason: (result && result.stopReason) || 'end_turn',
            usage: usage.value,
            usageQuality: usage.quality,
            updates: turn.updates.slice(),
            cancelled: turn.cancelled,
            lateFramesDropped: turn.dropped,
            timedOut: Boolean(turn.timedOut),
          };
        })
        .finally(() => {
          if (turnsBySession.get(sessionId) === turn) turnsBySession.delete(sessionId);
        });
    },

    cancel({ sessionId } = {}) {
      if (typeof sessionId !== 'string' || !sessionId) fail('INVALID_ARGUMENT', 'sessionId 必填');
      const turn = turnsBySession.get(sessionId) || null;
      if (turn) turn.cancelled = true;
      stats.cancels += 1;
      send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
      if (turn && cancelTimeoutHard) {
        const timer = setTimeout(() => {
          turn.timedOut = true;
          for (const [id, entry] of pending) {
            if (entry.method === 'session/prompt') {
              settle(id, (e) => e.resolve({ stopReason: 'cancelled', usage: null, timedOut: true }));
            }
          }
        }, cancelTimeoutMs);
        if (timer.unref) timer.unref();
      }
      return { sessionId, cancelled: true };
    },

    stats() { return Object.assign({}, stats); },

    permissionDecisions() { return permissionLog.map((d) => Object.assign({}, d, { paths: d.paths.slice() })); },

    close() {
      if (closed) return;
      closed = true;
      for (const [id, entry] of pending) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(makeError('客户端已关闭', 'ACP_CLOSED'));
        pending.delete(id);
      }
      turnsBySession.clear();
    },
  };

  return api;
}

// ---------------------------------------------------------------- 写手会话开启

async function openWriterSession(options = {}) {
  const {
    store, client, key, scope, expect, cli, cwd, mcpServers = [], sessionDataDir = null, cliProcess = null,
  } = options;
  if (!store || typeof store.loadDecision !== 'function') fail('INVALID_ARGUMENT', 'store 必填');
  if (!client || typeof client.newSession !== 'function') fail('INVALID_ARGUMENT', 'client 必填');
  if (!cli || typeof cli.version !== 'string' || !cli.version.trim()) {
    fail('PROBE_CLI_VERSION_MISSING', 'openWriterSession 必须提供实测 cli.version');
  }
  if (!Number.isSafeInteger(cli.protocolVersion) || cli.protocolVersion < 1) {
    fail('INVALID_ARGUMENT', 'cli.protocolVersion 必填');
  }
  if (expect && expect.cliVersion !== undefined && expect.cliVersion !== cli.version) {
    fail('CLI_VERSION_MISMATCH', `CLI 版本与期望不一致: expect=${expect.cliVersion}, actual=${cli.version}`);
  }
  const agent = client.agent;
  if (agent && typeof agent.version === 'string' && agent.version.trim() && agent.version.trim() !== cli.version) {
    fail('ACP_VERSION_MISMATCH', `ACP initialize 返回 agentInfo.version(${agent.version}) 与探针版本(${cli.version})不一致`);
  }
  if (typeof store.resolveAdmission === 'function') {
    const adm = store.resolveAdmission({ cliVersion: cli.version, protocolVersion: cli.protocolVersion });
    if (!adm || !adm.admitted) {
      fail('CLI_VERSION_NOT_ADMITTED', `CLI 版本 ${cli.version} (protocol=${cli.protocolVersion}) 未命中已登记准入记录`);
    }
  }

  const decision = store.loadDecision({ key, expect });
  let mode = decision.mode;
  let fallbackReason = null;
  let loadFailure = null;
  let sessionId = null;
  let loaded = null;

  if (mode === 'acp-resume') {
    try {
      loaded = await client.loadSession({
        sessionId: decision.record.nativeSessionId,
        cwd,
        mcpServers,
      });
      sessionId = loaded.sessionId;
      store.openSession({
        scope,
        key,
        cli,
        cliProcess,
        capabilityEvidenceVersion: expect.capabilityEvidenceVersion,
        sessionDataDir: (decision.record && decision.record.sessionDataDir) || sessionDataDir || store.sessionDirFor(key),
        cwdIdentity: expect.cwdIdentity,
        lastCheckpointId: decision.record.lastCheckpointId ?? null,
        method: 'acp-resume',
        nativeSessionId: sessionId,
      });
    } catch (err) {
      loadFailure = { code: err.code || 'LOAD_FAILED', message: err.message };
      store.invalidate({ key, reason: 'LOAD_FAILED', checkpointRef: decision.record.lastCheckpointId });
      mode = 'new-from-notes';
      fallbackReason = 'LOAD_FAILED';
    }
  } else if (mode === 'native-resume') {
    // 原生会话续接不在 L3 落地范围：按 ACP 契约只能从笔记新开。
    mode = 'new-from-notes';
    fallbackReason = 'NATIVE_RESUME_UNSUPPORTED';
  }

  if (!sessionId) {
    const created = await client.newSession({ cwd, mcpServers });
    sessionId = created.sessionId;
    const dir = (decision.record && decision.record.sessionDataDir) || sessionDataDir || store.sessionDirFor(key);
    store.openSession({
      scope,
      key,
      cli,
      cliProcess,
      capabilityEvidenceVersion: expect.capabilityEvidenceVersion,
      sessionDataDir: dir,
      cwdIdentity: expect.cwdIdentity,
      lastCheckpointId: null,
      method: mode,
      nativeSessionId: sessionId,
    });
  }

  return {
    mode,
    reason: decision.reason,
    sessionId,
    decision,
    fallbackReason,
    loadFailure,
    replayedUpdates: loaded ? loaded.replayedUpdates : [],
  };
}

function createStdioTransport(child) {
  if (!child || !child.stdin || !child.stdout) fail('INVALID_ARGUMENT', 'child.stdin 与 child.stdout 必填');
  if (typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
  return {
    write(chunk) {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(String(chunk));
      }
    },
    onData(cb) {
      child.stdout.on('data', (chunk) => cb(String(chunk)));
    },
  };
}

module.exports = {
  ACP_PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  MCP_SERVER_NAME,
  ALLOWED_MCP_TOOLS,
  ALLOWED_CARD_TOOLS,
  WRITE_CARD_TOOLS,
  PATHLESS_ALLOWED_KEYS_BY_TOOL,
  HISTORY_KINDS,
  WRITE_KINDS,
  createFrameReader,
  validateSafeGlobPattern,
  evaluatePermissionRequest,
  createAcpClient,
  createStdioTransport,
  openWriterSession,
  assertMcpSurface,
  normalizeUsage,
};
