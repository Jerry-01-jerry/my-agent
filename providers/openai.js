// OpenAI（GPT）。默认走本机 Codex CLI（docs/architecture.md §CLI），
// 用 ChatGPT 账号额度；也可设 OPENAI_TRANSPORT=api 切回 OpenAI 兼容 HTTP 接口（备选）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const env = require('./env');
const {
  chatCompletions,
  sanitizeErrorDetail,
  notifyInferenceStart,
  notifyInferenceEnd,
  ErrorCode,
} = require('./chat-completions');

const ID = 'openai';
const LABEL = 'GPT';
const KEY_ENV = 'OPENAI_API_KEY'; // 仅 API 模式用
const MODEL_ENV = 'OPENAI_MODEL'; // 仅 API 模式用
const DEFAULT_URL = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_MODEL = 'gpt-5-mini';
// 模型上下文窗口（token），取自 OpenAI 官方文档与 docs/api-check.md
const MODEL_CONTEXT_WINDOWS = Object.freeze({
  'gpt-5-mini': 400000,
  'gpt-5.2': 400000,
  'gpt-5.4': 400000,
  'gpt-5.4-mini': 400000,
  'gpt-5.5': 400000,
  'gpt-5.6-sol': 400000,
  'gpt-6-astra': 400000,
});

// CLI 模式：GPT 不能调用本地工具，也不回灌历史的 tool 调用（§CLI）。
const SUPPORTS_TOOL_CALLS = false;

// 固定提示：让 Codex 直接回答最后一条用户消息，不调工具、不列文件（§CLI）。
const FIXED_PROMPT = [
  '请作为用户的私人中文助手，直接回答对话中最后一条用户消息。',
  '不要调用任何工具，不要列出文件，直接给出最终答案，用简短中文。',
].join('\n');

// 联网模式提示：先搜索再回答，用中文，答案末尾列出来源链接。
const WEB_PROMPT = [
  '请作为用户的私人中文助手，回答对话中最后一条用户消息。',
  '请先使用联网搜索查询最新公开信息，再基于搜索结果用中文回答。',
  '不要调用本地文件或命令行工具，不要列出本地文件。',
  '请在答案末尾列出参考来源链接（包含完整的 http/https 链接）。',
].join('\n');

const CODE_BIN = 'codex';

function getApiKey() {
  return env.get(KEY_ENV);
}

// 传输模式：cli（默认）| api（备选）。
function transport() {
  return env.get('OPENAI_TRANSPORT') || 'cli';
}

// ── API 模式（OpenAI 兼容 HTTP，备选）────────────────────────────────
function buildBody(body, options) {
  // GPT-5 系列已废弃 max_tokens（传了会 400），必须用 max_completion_tokens。
  if (options.maxTokens) body.max_completion_tokens = options.maxTokens;
}

async function apiChat(messages, options = {}) {
  return chatCompletions(
    {
      providerId: ID,
      channel: 'openai_api',
      url: env.get('OPENAI_BASE_URL') || DEFAULT_URL,
      key: getApiKey(),
      model: env.get(MODEL_ENV) || DEFAULT_MODEL,
      buildBody,
    },
    messages,
    options
  );
}

// ── CLI 模式（Codex CLI）────────────────────────────────────────────

// 找 codex 二进制：CODEX_BIN 环境变量 → PATH → 常见全局安装目录。
function findCodexBinary() {
  const explicit = env.get('CODEX_BIN');
  if (explicit) return explicit;

  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, CODE_BIN);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch (_) {}
  }

  const candidates = [
    path.join(os.homedir(), '.npm-global', 'bin', 'codex'),
    path.join(os.homedir(), '.local', 'bin', 'codex'),
    path.join(os.homedir(), 'bin', 'codex'),
    '/usr/local/bin/codex',
    '/opt/homebrew/bin/codex',
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch (_) {}
  }
  return null;
}

// 子进程只继承必需环境：不给 CLI 泄漏应用自身的任何变量（含可能的密钥）。
function cliEnv() {
  const keep = [
    'PATH', 'HOME', 'CODEX_HOME',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  ];
  const out = {};
  for (const k of keep) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  return out;
}

// 问 codex 登录态（3 秒超时，§CLI）。返回 { loggedIn: true|false|null, error }。
function loginStatus() {
  const bin = findCodexBinary();
  if (!bin) return Promise.resolve({ loggedIn: false, error: 'CLI_NOT_FOUND' });

  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    const child = spawn(bin, ['login', 'status'], {
      env: cliEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProc(child);
      resolve({ loggedIn: null, error: null }); // 未知：不提前拦，让实际请求去试
    }, 3000);

    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err && err.code === 'ENOENT') resolve({ loggedIn: false, error: 'CLI_NOT_FOUND' });
      else resolve({ loggedIn: null, error: null });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 先判否定短语：「Not logged in」包含子串「logged in」，先跑正向正则会误判已登录。
      if (/not logged in|not authenticated/i.test(out)) {
        resolve({ loggedIn: false, error: 'AUTH' });
      } else if (code === 0 && /logged in|using chatgpt|authenticated/i.test(out)) {
        resolve({ loggedIn: true, error: null });
      } else {
        resolve({ loggedIn: null, error: null });
      }
    });
  });
}

// 可信系统二进制目录（项目子进程构造纯净 PATH 时使用，不继承项目自定义 PATH）。
const TRUSTED_BIN_DIRS = [
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

function buildTrustedPath(codexBin = null) {
  const dirs = [];
  const seen = new Set();
  const add = (d) => {
    if (!d || typeof d !== 'string') return;
    const norm = path.resolve(d);
    if (seen.has(norm)) return;
    seen.add(norm);
    dirs.push(norm);
  };
  if (codexBin) add(path.dirname(codexBin));
  const home = os.homedir();
  if (home) {
    add(path.join(home, '.npm-global', 'bin'));
    add(path.join(home, '.local', 'bin'));
  }
  for (const d of TRUSTED_BIN_DIRS) add(d);
  return dirs.join(path.delimiter);
}

// 项目专用纯净环境变量：从空环境构造，禁止透传 API key、代理、SSH agent、NODE_OPTIONS、项目自定义 PATH。
function buildProjectCliEnv({ tmpDir, codexBin = null } = {}) {
  const out = {
    PATH: buildTrustedPath(codexBin),
  };
  if (process.env.HOME) out.HOME = process.env.HOME;
  if (process.env.CODEX_HOME) out.CODEX_HOME = process.env.CODEX_HOME;
  if (process.env.LANG) out.LANG = process.env.LANG;
  else out.LANG = 'en_US.UTF-8';
  if (process.env.LC_ALL) out.LC_ALL = process.env.LC_ALL;
  if (tmpDir) {
    out.TMPDIR = tmpDir;
    out.TMP = tmpDir;
    out.TEMP = tmpDir;
  }
  return out;
}

// 通用 JSONL 流解码器：处理跨 chunk 半行、空行与单行 JSON 损坏，flush() 冲刷尾帧。
function createJsonlLineParser(onEvent, onMalformed = null) {
  let buffer = '';
  const parseLine = (raw) => {
    const line = raw.trim();
    if (!line) return;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch (err) {
      if (typeof onMalformed === 'function') onMalformed(line, err);
      return;
    }
    onEvent(ev);
  };
  return {
    push(chunk) {
      if (!chunk) return;
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        parseLine(line);
      }
    },
    flush() {
      if (buffer.trim()) {
        const tail = buffer;
        buffer = '';
        parseLine(tail);
      } else {
        buffer = '';
      }
    },
  };
}

// 杀死子进程并等待退出：先关 stdin，SIGTERM 进程组，限时 graceMs 后 SIGKILL，直至进程组真正退出。
function killProcAndWait(child, { useGroup = true, graceMs = 2000, maxWaitMs = 5000 } = {}) {
  if (!child) return Promise.resolve();
  try {
    child.stdin?.destroy();
  } catch (_) {}

  const sendSignal = (sig) => {
    if (useGroup && child.pid) {
      try {
        process.kill(-child.pid, sig);
        return true;
      } catch (_) {}
    }
    try {
      child.kill(sig);
      return true;
    } catch (_) {
      return false;
    }
  };

  const isGroupAlive = () => {
    if (!child.pid) return false;
    if (useGroup) {
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        if (err && err.code === 'EPERM') return true;
        return false;
      }
    }
    return child.exitCode === null && child.signalCode === null;
  };

  if (child.exitCode !== null || child.signalCode !== null) {
    if (!isGroupAlive()) return Promise.resolve();
  }

  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    let pollTimer = null;
    let hardTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) clearTimeout(killTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (hardTimer) clearTimeout(hardTimer);
      child.removeListener('close', onClose);
      child.removeListener('exit', onClose);
      resolve();
    };

    const onClose = () => {
      if (!isGroupAlive()) finish();
    };

    child.once('close', onClose);
    child.once('exit', onClose);

    sendSignal('SIGTERM');

    killTimer = setTimeout(() => {
      sendSignal('SIGKILL');
    }, graceMs);
    killTimer.unref?.();

    pollTimer = setInterval(() => {
      if (!isGroupAlive()) finish();
    }, 50);
    pollTimer.unref?.();

    hardTimer = setTimeout(() => {
      sendSignal('SIGKILL');
      finish();
    }, maxWaitMs);
    hardTimer.unref?.();
  });
}

// 杀死子进程：先关 stdin，再 SIGTERM，2 秒后 SIGKILL（§CLI）。
// useGroup=true 时杀整个进程组（chatCli 以 detached 启动，codex 可能还有孙进程）；
// 组不存在（已退出 / 非 detached）时退回只杀子进程本身。
function killProc(child, useGroup = false) {
  try {
    child.stdin?.destroy();
  } catch (_) {}
  const signal = (sig) => {
    if (useGroup && child.pid) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch (_) {}
    }
    try { child.kill(sig); } catch (_) {}
  };
  signal('SIGTERM');
  const t = setTimeout(() => signal('SIGKILL'), 2000);
  t.unref?.();
}

// CLI 专用可用性：不受 OPENAI_TRANSPORT 影响，供负责人窗口判断 GPT Codex CLI 是否就绪。
async function getCliAvailability() {
  const bin = findCodexBinary();
  if (!bin) return { authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' };
  const st = await loginStatus();
  if (st.loggedIn === true) return { authKind: 'cli', available: true };
  if (st.loggedIn === false) return { authKind: 'cli', available: false, error: st.error || 'AUTH' };
  return { authKind: 'cli', available: null }; // 未知（超时/无法判断）
}

// 可用性：{ authKind, available: true|false|null, error? }。
async function getAvailability() {
  if (transport() === 'api') {
    return { authKind: 'apiKey', available: env.hasKey(KEY_ENV) };
  }
  return getCliAvailability();
}

// 把 Codex 终态错误翻译成固定错误码（§CLI）。顺序：认证 → 过载 → 额度 → 限流 → 其他。
function mapCliError(message) {
  const m = String(message || '');
  if (/401|unauthorized|unauthenticated|not logged in|missing bearer|basic authentication|sign in|session|authentication/i.test(m)) {
    return ErrorCode.AUTH;
  }
  if (/503|overloaded|high demand|service unavailable|\bunavailable\b/i.test(m)) {
    return ErrorCode.OVERLOADED;
  }
  if (/insufficient_quota|usage limit|quota|exceeded|billing|balance|credit|limit reached/i.test(m)) {
    return ErrorCode.QUOTA;
  }
  if (/rate limit|too many requests|throttl|\b429\b/i.test(m)) {
    return ErrorCode.RATE_LIMIT;
  }
  return ErrorCode.CLI_FAILED;
}

// 保留适配器错误码供重试/额度判断，界面另行展示脱敏诊断。
function formatCodexServiceError(code, raw) {
  const diagnostic = sanitizeErrorDetail(raw);
  const backendFailure = ['NETWORK', 'OVERLOADED'].includes(code) ||
    /workspace routing discovery failed|websocket.*(?:failed|closed|disconnected)|stream disconnected|unexpected status 5\d\d/i.test(raw || '');
  if (!backendFailure) return null;
  return { detail: 'GPT 服务暂不可用，请稍后重试。', technicalDetail: diagnostic };
}

// 从 Codex 错误文本中提取 HTTP 状态码（如有，如 "unexpected status 503"）。
function extractHttpStatus(message) {
  const m = String(message || '').match(/\b(?:unexpected\s+status|status|http)\s+(\d{3})\b/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n >= 400 && n < 600 ? n : undefined;
}

// 规范化单个 http(s) URL，去掉末尾标点并做 URL 合法性校验。
function normalizeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  let u = raw.trim().replace(/[.,;:!?。，；：！？）】》'"`]+$/g, '');
  // 若尾部右括号多于左括号，裁掉多余右括号（兼容 Markdown 括号包裹）
  while (u.endsWith(')') && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) {
    u = u.slice(0, -1);
  }
  if (!/^https?:\/\//i.test(u)) return '';
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch (_) {
    return '';
  }
}

// 过滤掉搜索结果里的缩略图/图标等静态图片资源链接，只保留真实网页来源。
const NON_SOURCE_KEY_RE = /^(?:icon|favicon|image|img|thumbnail|thumb|logo|avatar|media|snippet_image)/i;
function isLikelyAssetUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === 'images.openai.com' || parsed.hostname.endsWith('.oaiusercontent.com')) return true;
    if (/\.(?:png|jpe?g|gif|webp|svg|ico)(?:$|\?)/i.test(parsed.pathname)) return true;
    return false;
  } catch (_) {
    return true;
  }
}

// 从 web_search JSONL item 和最终回答正文提取 http(s) 来源，去重后最多返回 20 条 { title, url }。
// 优先保留最终回答正文中引用的来源（并可用 web_search 里的标题补全裸链标题），再补充其余搜索页面链接。
function extractSources(webSearchItems = [], text = '') {
  const webMap = new Map();
  const addTo = (map, rawUrl, rawTitle = '') => {
    const url = normalizeHttpUrl(rawUrl);
    if (!url || isLikelyAssetUrl(url)) return;
    const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim().slice(0, 160) : '';
    const existing = map.get(url);
    if (!existing) {
      map.set(url, { title: title || url, url });
    } else if (title && existing.title === existing.url) {
      existing.title = title;
    }
  };

  const scanNode = (node, depth = 0) => {
    if (!node || depth > 8) return;
    if (typeof node === 'string') {
      const matches = node.match(/https?:\/\/[^\s<>"'`\])）】》]+/g);
      if (matches) {
        for (const m of matches) addTo(webMap, m, '');
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) scanNode(item, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      const candidateUrl =
        typeof node.url === 'string' ? node.url : typeof node.uri === 'string' ? node.uri : '';
      if (candidateUrl) {
        const candidateTitle =
          typeof node.title === 'string'
            ? node.title
            : typeof node.name === 'string'
              ? node.name
              : '';
        addTo(webMap, candidateUrl, candidateTitle);
      }
      for (const [k, v] of Object.entries(node)) {
        if (k === 'url' || k === 'uri' || k === 'title' || k === 'name') continue;
        if (NON_SOURCE_KEY_RE.test(k)) continue;
        scanNode(v, depth + 1);
      }
    }
  };

  if (Array.isArray(webSearchItems)) {
    for (const item of webSearchItems) scanNode(item, 0);
  }

  const byUrl = new Map();
  if (typeof text === 'string' && text) {
    // 单遍按出现顺序提取 Markdown 链接与裸 http(s) 链接，裸链接可用 web_search 标题补全
    const linkRe = /\[([^\]\n]{1,160})\]\((https?:\/\/[^\s)<>"]+)\)|(https?:\/\/[^\s<>"'`\])）】》]+)/g;
    let m;
    while ((m = linkRe.exec(text)) !== null) {
      if (m[2]) {
        const norm = normalizeHttpUrl(m[2]);
        const webEntry = norm ? webMap.get(norm) : null;
        const title = m[1].trim() || (webEntry && webEntry.title !== webEntry.url ? webEntry.title : '');
        addTo(byUrl, m[2], title);
      } else if (m[3]) {
        const norm = normalizeHttpUrl(m[3]);
        const webEntry = norm ? webMap.get(norm) : null;
        const title = webEntry && webEntry.title !== webEntry.url ? webEntry.title : '';
        addTo(byUrl, m[3], title);
      }
    }
  }

  // 再补充 web_search item 中出现但正文未直接列出的网页来源
  for (const entry of webMap.values()) {
    addTo(byUrl, entry.url, entry.title === entry.url ? '' : entry.title);
  }

  return [...byUrl.values()].slice(0, 20);
}

// GPT 的 CLI 模式不支持工具：收到 tools 或历史带 tool 调用就拒（§CLI）。
function rejectsTools(messages, options) {
  if (options.tools && options.tools.length) return true;
  return (messages || []).some(
    (m) => m.role === 'tool' || (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length)
  );
}

// Codex CLI 主路径：spawn codex exec，stdin 灌「固定提示 + JSON 序列化的角色文本」，
// stdout 解析 JSONL，取最后一条 agent_message 正文作为回答（§CLI）。
function chatCli(messages, options = {}) {
  if (rejectsTools(messages, options)) {
    return Promise.resolve({
      ok: false,
      error: ErrorCode.TOOLS_UNSUPPORTED,
      detail: 'GPT 的 CLI 模式无法调用文件工具',
    });
  }

  const bin = findCodexBinary();
  if (!bin) {
    return Promise.resolve({
      ok: false,
      error: ErrorCode.CLI_NOT_FOUND,
      detail: '找不到 Codex CLI（codex）',
    });
  }

  if (options.signal && options.signal.aborted) {
    return Promise.resolve({ ok: false, error: ErrorCode.CANCELLED });
  }

  const isWeb = options.mode === 'web';
  const argv = [
    'exec', '--json', '--ephemeral', '--ignore-user-config',
    '--skip-git-repo-check', '--sandbox', 'read-only',
    '--disable', 'shell_tool', '--disable', 'unified_exec',
    '-c', isWeb ? 'web_search="live"' : 'web_search="disabled"',
    '-',
  ];

  const timeoutMs = options.timeoutMs || (isWeb ? 90000 : 60000);
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-agent-'));
  const startedAt = notifyInferenceStart({ providerId: ID, channel: 'openai_codex' });

  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(bin, argv, {
      cwd: tmpdir,
      env: cliEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: true, // 便于整组杀掉
    });

    let buffer = '';        // JSONL 半行缓冲
    let lastText = null;    // 最后一条 agent_message 正文
    let turnCompleted = false;
    let turnFailedError = null;
    let sawAnyEvent = false;
    const webSearchItems = [];

    const timer = setTimeout(() => {
      if (settled) return;
      settle({ ok: false, error: options.signal?.aborted ? ErrorCode.CANCELLED : ErrorCode.TIMEOUT });
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settle({ ok: false, error: ErrorCode.CANCELLED });
    };
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        settle({ ok: false, error: ErrorCode.CANCELLED });
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    function cleanup() {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      try { fs.rmSync(tmpdir, { recursive: true, force: true }); } catch (_) {}
    }

    function settle(result) {
      if (settled) return;
      settled = true;
      cleanup();
      killProc(child, true);
      notifyInferenceEnd({
        providerId: ID,
        channel: 'openai_codex',
        ok: Boolean(result && result.ok),
        errorCode: result && !result.ok ? result.error : null,
        status: result && typeof result.status === 'number' ? result.status : 0,
        resetAtMs: result && typeof result.resetAtMs === 'number' ? result.resetAtMs : null,
        startedAt,
      });
      resolve(result);
    }

    function handleEvent(ev) {
      if (!ev || typeof ev.type !== 'string') return;
      sawAnyEvent = true;
      if (ev.type === 'turn.completed') {
        turnCompleted = true;
      } else if (ev.type === 'turn.failed') {
        turnFailedError = ev.error?.message || 'Codex 执行失败';
      } else if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') {
        if (typeof ev.item.text === 'string') lastText = ev.item.text;
      } else if (isWeb && ev.item?.type === 'web_search') {
        webSearchItems.push(ev.item);
      }
    }

    // stdin = 固定提示 + 每条消息一行 JSON {role, content}，写完关闭（§CLI）。
    // CLI 提前退出时写管道会触发 EPIPE；不接住这个 error 会炸掉主进程。
    child.stdin.on('error', () => {});
    const stdinPayload = formatCliStdinPayload(messages, options);
    try {
      child.stdin.write(stdinPayload);
      child.stdin.end();
    } catch (_) {}

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch (_) { continue; } // 单行损坏跳过，不影响其它行
        handleEvent(ev);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', () => { /* 进度/错误细节，不参与正文 */ });

    child.on('error', (err) => {
      if (settled) return;
      if (err.code === 'ENOENT') settle({ ok: false, error: ErrorCode.CLI_NOT_FOUND, detail: '找不到 Codex CLI（codex）' });
      else settle({ ok: false, error: ErrorCode.CLI_FAILED, detail: sanitizeErrorDetail(String((err && err.message) || err)) });
    });

    child.on('close', (code) => {
      if (settled) return;
      // 剩半行也尝试解析（最后一行可能没换行）
      if (buffer.trim()) {
        try { handleEvent(JSON.parse(buffer.trim())); } catch (_) {}
      }

      if (turnFailedError) {
        const status = extractHttpStatus(turnFailedError);
        const detail = sanitizeErrorDetail(turnFailedError);
        settle({
          ok: false,
          error: mapCliError(turnFailedError),
          ...(status !== undefined ? { status } : {}),
          detail,
        });
        return;
      }
      if (!sawAnyEvent) {
        settle({ ok: false, error: ErrorCode.BAD_RESPONSE, detail: 'Codex 没有返回任何事件' });
        return;
      }
      if (!turnCompleted) {
        settle({ ok: false, error: ErrorCode.BAD_RESPONSE, detail: 'Codex 未返回完成事件' });
        return;
      }
      if (code !== 0) {
        settle({ ok: false, error: ErrorCode.CLI_FAILED, detail: 'Codex 退出码 ' + code });
        return;
      }
      if (!lastText) {
        settle({ ok: false, error: ErrorCode.BAD_RESPONSE, detail: 'Codex 没有返回回答正文' });
        return;
      }
      // onDelta 至多一次：把最终正文一次性推给上层（§CLI）。
      if (options.onDelta) options.onDelta(lastText);
      const out = { ok: true, message: { role: 'assistant', content: lastText } };
      if (isWeb) {
        out.meta = { sources: extractSources(webSearchItems, lastText) };
      }
      settle(out);
    });
  });
}

function formatCliStdinPayload(messages, options = {}) {
  const isWeb = options && options.mode === 'web';
  const promptHeader = typeof options?.cliPrompt === 'string' && options.cliPrompt
    ? options.cliPrompt
    : (isWeb ? WEB_PROMPT : FIXED_PROMPT);
  const lines = [promptHeader, ''];
  for (const m of Array.isArray(messages) ? messages : []) {
    lines.push(JSON.stringify({ role: m?.role, content: m?.content }));
  }
  return lines.join('\n') + '\n';
}

async function chat(messages, options = {}) {
  if (options.mode === 'web') return chatCli(messages, options);
  if (transport() === 'api') return apiChat(messages, options);
  return chatCli(messages, options);
}

module.exports = {
  formatCodexServiceError,
  formatCliStdinPayload,
  FIXED_PROMPT,
  WEB_PROMPT,
  id: ID,
  label: LABEL,
  keyEnv: KEY_ENV,
  modelEnv: MODEL_ENV,
  DEFAULT_MODEL,
  MODEL_CONTEXT_WINDOWS,
  supportsToolCalls: SUPPORTS_TOOL_CALLS,
  chat,
  getApiKey,
  getAvailability,
  getCliAvailability,
  chatCli,
  apiChat,
  findCodexBinary,
  loginStatus,
  cliEnv,
  buildProjectCliEnv,
  buildTrustedPath,
  createJsonlLineParser,
  killProc,
  killProcAndWait,
  mapCliError,
  extractHttpStatus,
  extractSources,
  transport,
};
