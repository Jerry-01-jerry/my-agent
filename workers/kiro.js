// Kiro CLI (kiro-cli) 独立复核适配器（R7C-D D3 骨架，R8-K 按本机 kiro-cli 3.6.0 实测补完）。
// 实测参数（2026-11-25，kiro-cli --help-all / chat --help / whoami / mcp list）：
// - chat --no-interactive 默认走 v2 引擎（v3 无交互需 --trust-all-tools，严禁）；显式 --agent-engine v2 防全局配置改写；
// - --output-format stream-json：ACP 事件 JSON Lines（session/update 等），隐含 --no-interactive；
// - --trust-tools= 空值 = 零工具授信；--model 显式 claude-sonnet-4.5（1.30x credits，永不 auto）；
// - 3.6.0 无单次运行 MCP 开关：复核派发前只读 mcp list（default/workspace/global）确认全空，非空或无法确认 → 零调用拒绝（R8-K2）；
//   空临时 cwd 无工作区 MCP；输出出现工具/MCP/权限事件一律拒收；事件流损坏（畸形事件行）fail-closed 拒收（R8-K2）；
// - whoami 登录检查：已登录输出 "Logged in with ..." exit 0。
// 安全红线：
// - 只认 `kiro-cli`，绝不调用 IDE 启动器 `kiro`；
// - 严禁 `--trust-all-tools` / `--trust-workspace` / `--yolo` / `--dangerously-skip-permissions` / `--cloud`（云端工具免确认）；
// - 仅允许 `--trust-tools=`（空，零工具）或 `--trust-tools=read`，复核默认零工具；
// - 固定模型 Claude Sonnet 4.5（厂商 Anthropic）；
// - 若 stream-json 输出中出现任何工具调用/权限请求事件，直接拒收（TOOLS_UNSUPPORTED）；
// - 若无 API key 的免费登录不用 trust-all 无法跑无交互模式 → 明确报错拒绝，绝不放宽为 trust-all；
// - 空临时目录运行、零密钥 env 白名单（阻断 KIRO_API_KEY 及一切其他 key/token）、超时整组杀进程。
const path = require('path');
const { spawn } = require('child_process');
const {
  DEFAULT_REVIEW_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  findCliBinary,
  buildCliReviewerEnv,
  createEmptyTempDir,
  cleanupTempDir,
  classifyCliError,
  inferVendorFromModel,
  runCliReviewProcess,
  killCliProcGroup,
} = require('./cli-review-common');
const { ErrorCode, sanitizeErrorDetail } = require('../providers/chat-completions');

const ID = 'kiro';
const LABEL = 'Kiro CLI';
const BIN_NAME = 'kiro-cli';
const DEFAULT_MODEL = 'claude-sonnet-4.5';
const DEFAULT_FAMILY = 'anthropic';
// 已按本机 kiro-cli 3.6.0 实测（2026-11-25，R8-K）
const FLAGS_STATUS = '已实测 kiro-cli 3.6.0（2026-11-25）';

const ALLOWED_TRUST_TOOLS = new Set(['', 'read']);
const FORBIDDEN_ARG_RE = /(?:--trust-all-tools|--trust-workspace|--yolo|--dangerously-skip-permissions|--allow-all|--cloud)/i;
// 精确匹配禁用：--cloud 云端工具免确认；--agent 可带入自定义工具/MCP；--v3 无交互需 trust-all；--resume* 会带入旧会话上下文
const FORBIDDEN_EXACT_ARGS = new Set([
  '--cloud',
  '--repo',
  '--v3',
  '--agent',
  '--resume',
  '-r',
  '--resume-id',
  '--resume-picker',
  '--sessions',
]);

function isIdeLauncherPath(binPath) {
  if (!binPath || typeof binPath !== 'string') return false;
  const base = path.basename(binPath.trim()).toLowerCase();
  return base === 'kiro' || base === 'kiro.app';
}

function findKiroBinary() {
  const found = findCliBinary(BIN_NAME, { envOverrideKey: 'KIRO_CLI_BIN' });
  if (!found || isIdeLauncherPath(found)) return null;
  return found;
}

// 强校验 argv：禁止 --trust-all-tools / --trust-workspace / 写或执行类工具；
// 且最终 argv 必须恰好一个 --model（分离与 --model= 两种写法都查），值只能是固定模型，
// 防止任何形式的重复/覆盖模型参数（R8-K2 P1：extraArgs 曾可追加 --model auto）。
function assertSafeKiroArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new Error('Kiro CLI 参数不能为空');
  }
  let modelCount = 0;
  let modelValue = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (FORBIDDEN_ARG_RE.test(arg)) {
      throw new Error(`Kiro CLI 复核严禁危险参数：${arg}`);
    }
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (FORBIDDEN_EXACT_ARGS.has(flagName)) {
      throw new Error(`Kiro CLI 复核严禁危险参数：${arg}`);
    }
    if (flagName === '--model') {
      modelCount += 1;
      modelValue = eqIdx >= 0 ? arg.slice(eqIdx + 1) : i + 1 < argv.length ? String(argv[i + 1] || '') : '';
    }
    if (flagName === '--agent-engine') {
      const val = eqIdx >= 0 ? arg.slice(eqIdx + 1) : i + 1 < argv.length ? String(argv[i + 1] || '') : '';
      if (val.trim().toLowerCase() !== 'v2') {
        throw new Error(`Kiro CLI 复核固定 v2 引擎（v3 无交互需 trust-all），已拒绝：${arg}`);
      }
    }
    if (arg === '--trust-tools') {
      const nextVal = i + 1 < argv.length ? String(argv[i + 1] || '').trim().toLowerCase() : '';
      if (!ALLOWED_TRUST_TOOLS.has(nextVal)) {
        throw new Error(`Kiro CLI 复核禁止授信非只读工具：--trust-tools ${nextVal}`);
      }
    } else if (arg.startsWith('--trust-tools=')) {
      const val = arg.slice('--trust-tools='.length).trim().toLowerCase();
      if (!ALLOWED_TRUST_TOOLS.has(val)) {
        throw new Error(`Kiro CLI 复核禁止授信非只读工具：${arg}`);
      }
    }
  }
  if (modelCount !== 1 || modelValue !== DEFAULT_MODEL) {
    throw new Error(`Kiro CLI 复核 argv 必须恰好一个 --model 且值为 ${DEFAULT_MODEL}（实际 ${modelCount} 个，值=${modelValue || '(空)'}）`);
  }
  return argv;
}

// 实测参数（kiro-cli 3.6.0）：
// kiro-cli chat --no-interactive --model claude-sonnet-4.5 --output-format stream-json --trust-tools= --agent-engine v2
// prompt 走 stdin（runCliReviewProcess），不进 argv。
// R8-K2 P1：extraArgs 扩展入口已移除（全仓无调用方），argv 只由下列固定参数构成。
function buildKiroReviewArgv({
  model = DEFAULT_MODEL,
  trustTools = '',
} = {}) {
  const effectiveModel = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_MODEL;
  // 规范固定 Claude Sonnet 4.5（团队唯一 Anthropic 厂商）；拒绝 auto/他厂模型，防止厂商口径失真
  if (effectiveModel.toLowerCase() !== DEFAULT_MODEL) {
    throw new Error(`Kiro CLI 复核固定模型 ${DEFAULT_MODEL}（Anthropic），已拒绝：${model}`);
  }
  const cleanTrust = typeof trustTools === 'string' ? trustTools.trim().toLowerCase() : '';
  if (!ALLOWED_TRUST_TOOLS.has(cleanTrust)) {
    throw new Error(`Kiro CLI 复核仅允许 --trust-tools= 或 --trust-tools=read，已拒绝：${trustTools}`);
  }
  const argv = [
    'chat',
    '--no-interactive',
    '--model',
    DEFAULT_MODEL,
    '--output-format',
    'stream-json',
    `--trust-tools=${cleanTrust}`,
    // 显式钉住 v2：--no-interactive 默认即 v2，但全局 chat.agentEngine 配置可能改派 v3（v3 无交互需 trust-all）
    '--agent-engine',
    'v2',
  ];
  return assertSafeKiroArgv(argv);
}

function eventContainsToolCall(ev) {
  if (!ev || typeof ev !== 'object') return false;
  // ACP 事件（kiro-cli 3.6.0 stream-json）：权限请求与 sessionUpdate 里的 tool_call/tool_call_update
  // 实测信封：{"type":"sessionUpdate","data":{"update":{...}}}；兼容裸 ACP {"method":"session/update","params":{"update":{...}}}
  // R8-K2 P2：type/method/sessionUpdate 归一化后只要含 tool/permission 特征即拒收（fail-closed，覆盖未来未知 schema）
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (typeof ev.method === 'string' && /permission|tool/i.test(ev.method)) return true;
  if (typeof ev.type === 'string' && /permission|tool/i.test(ev.type)) return true;
  const acpUpd =
    (ev.params && ev.params.update) ||
    (ev.data && ev.data.update) ||
    ev.update ||
    (typeof ev.sessionUpdate === 'string' ? ev : null);
  if (acpUpd && typeof acpUpd === 'object') {
    const su = typeof acpUpd.sessionUpdate === 'string' ? norm(acpUpd.sessionUpdate) : '';
    if (su.includes('tool') || su.includes('permission')) {
      return true;
    }
    // 未知 sessionUpdate 类型但带工具/权限特征字段（toolCallId/toolName 等）同样拒收
    if (Object.keys(acpUpd).some((k) => /tool|permission/i.test(k))) return true;
  }
  const t = typeof ev.type === 'string' ? ev.type.toLowerCase() : '';
  // 归一化后同时覆盖 snake_case / camelCase / 带分隔符的事件类型（toolUse、toolCall、permissionRequest 等）
  const tNorm = t.replace(/[^a-z0-9]/g, '');
  if (
    tNorm === 'tooluse' ||
    tNorm === 'toolcall' ||
    tNorm === 'toolrequest' ||
    tNorm === 'toolexecution' ||
    tNorm === 'toolresult' ||
    tNorm === 'permissionrequest' ||
    tNorm === 'permissiondenial' ||
    tNorm.includes('tooluse') ||
    tNorm.includes('toolcall')
  ) {
    return true;
  }
  if (Object.keys(ev).some((k) => /tool|permission/i.test(k))) return true;
  if (Array.isArray(ev.tool_calls) && ev.tool_calls.length > 0) return true;
  if (Array.isArray(ev.toolRequests) && ev.toolRequests.length > 0) return true;
  if (Array.isArray(ev.tool_uses) && ev.tool_uses.length > 0) return true;
  if (Array.isArray(ev.permission_denials) && ev.permission_denials.length > 0) return true;
  if (ev.toolUse || ev.tool_use || ev.toolCall || ev.tool_call) return true;

  const data = ev.data && typeof ev.data === 'object' ? ev.data : null;
  if (data) {
    if (Object.keys(data).some((k) => /tool|permission/i.test(k))) return true;
    if (Array.isArray(data.tool_calls) && data.tool_calls.length > 0) return true;
    if (Array.isArray(data.toolRequests) && data.toolRequests.length > 0) return true;
    if (data.toolUse || data.tool_use || data.toolCall || data.tool_call) return true;
  }

  const msg = ev.message && typeof ev.message === 'object' ? ev.message : null;
  if (msg) {
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return true;
    if (Array.isArray(msg.content)) {
      if (msg.content.some((c) => c && /^(?:tool_use|tool_call|function_call|tool_result)$/i.test(String(c.type || '')))) {
        return true;
      }
    }
  }
  if (Array.isArray(ev.content)) {
    if (ev.content.some((c) => c && /^(?:tool_use|tool_call|function_call|tool_result)$/i.test(String(c.type || '')))) {
      return true;
    }
  }
  return false;
}

// 地区不可用（Anthropic 服务区域限制）：按 QUOTA 处理让复核池冷却换人，绝不重试刷请求
const REGION_UNAVAILABLE_RE = /(?:not available in (?:your|this|the) (?:region|country|location)|unsupported (?:region|country|location)|(?:region|country|location)[^\n]{0,40}(?:not supported|unavailable|restricted))/i;

function parseKiroOutput({ stdout = '', stderr = '', code = 0, requestedModel = DEFAULT_MODEL } = {}) {
  const raw = String(stdout || '').trim();
  const events = [];
  if (raw) {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // R8-K2 P2 fail-closed：以 {/[ 开头的行是事件行，必须解析为 JSON 对象；
      // 解析失败/非对象 = 事件流损坏（可能截断了工具事件），即使后面有有效 finalText 也拒收。
      // 其余非空行视为普通诊断文本，跳过不进正文。
      if (/^[{[]/.test(trimmed)) {
        let obj = null;
        try {
          obj = JSON.parse(trimmed);
        } catch (_) {
          return {
            ok: false,
            error: ErrorCode.BAD_RESPONSE,
            detail: 'Kiro CLI 事件流损坏（存在无法解析的事件行），已拒收本次复核。',
          };
        }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          return {
            ok: false,
            error: ErrorCode.BAD_RESPONSE,
            detail: 'Kiro CLI 事件流损坏（事件行不是 JSON 对象），已拒收本次复核。',
          };
        }
        events.push(obj);
      }
    }
  }

  if (events.length > 0) {
    let textChunks = [];
    let finalResultText = '';
    let observedModel = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let credits = 0;
    let errorMsg = '';

    for (const ev of events) {
      if (eventContainsToolCall(ev)) {
        return {
          ok: false,
          error: ErrorCode.TOOLS_UNSUPPORTED,
          detail: 'Kiro CLI 复核输出包含工具调用或权限请求，已拒绝采纳。',
        };
      }

      if (ev.is_error === true || ev.type === 'error' || ev.type === 'session.error' || ev.method === 'session/error') {
        errorMsg =
          (typeof ev.error === 'string' ? ev.error : ev.error && ev.error.message) ||
          ev.message ||
          (ev.data && ev.data.message) ||
          JSON.stringify(ev);
      }

      if (typeof ev.model === 'string' && ev.model.trim()) observedModel = ev.model.trim();
      if (ev.data && typeof ev.data.model === 'string' && ev.data.model.trim()) {
        observedModel = ev.data.model.trim();
      }
      if (ev.message && typeof ev.message.model === 'string' && ev.message.model.trim()) {
        observedModel = ev.message.model.trim();
      }

      const usage =
        ev.usage ||
        (ev.data && ev.data.usage) ||
        (ev.message && ev.message.usage) ||
        (ev.result && ev.result.usage) ||
        null;
      if (usage && typeof usage === 'object') {
        if (typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
        else if (typeof usage.inputTokens === 'number') inputTokens = usage.inputTokens;
        if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
        else if (typeof usage.outputTokens === 'number') outputTokens = usage.outputTokens;
      }

      // ACP sessionUpdate：只取 agent_message_chunk 正文；thought/plan/命令列表等不进复核正文
      const acpUpd =
        (ev.params && ev.params.update) ||
        (ev.data && ev.data.update) ||
        ev.update ||
        (typeof ev.sessionUpdate === 'string' ? ev : null);
      if (acpUpd && typeof acpUpd === 'object' && acpUpd.sessionUpdate === 'agent_message_chunk') {
        const c = acpUpd.content;
        if (typeof c === 'string') textChunks.push(c);
        else if (c && typeof c.text === 'string') textChunks.push(c.text);
      }

      // 实测 kiro-cli 3.6.0：runFinished.data.finalText 为完整正文；metadata.data.meteringUsage 计 credits
      if (ev.type === 'runFinished' && ev.data && typeof ev.data === 'object') {
        if (typeof ev.data.finalText === 'string' && ev.data.finalText.trim()) {
          finalResultText = ev.data.finalText;
        }
        if (ev.data.status && ev.data.status !== 'success') {
          errorMsg = `Kiro CLI 运行结束状态异常：${ev.data.status}`;
        }
      }
      if (ev.data && Array.isArray(ev.data.meteringUsage)) {
        for (const m of ev.data.meteringUsage) {
          if (m && m.unit === 'credit' && typeof m.value === 'number') credits += m.value;
        }
      }

      if (ev.type === 'result' && typeof ev.result === 'string' && ev.result.trim()) {
        finalResultText = ev.result;
      } else if (ev.type === 'assistant.message' && ev.data && typeof ev.data.content === 'string') {
        finalResultText = ev.data.content;
      } else if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta.text === 'string') {
        textChunks.push(ev.delta.text);
      } else if (ev.type === 'text' && typeof ev.text === 'string') {
        textChunks.push(ev.text);
      } else if (ev.message && typeof ev.message.content === 'string' && ev.message.content.trim()) {
        finalResultText = ev.message.content;
      } else if (ev.message && Array.isArray(ev.message.content)) {
        const joined = ev.message.content
          .filter((b) => b && (b.type === 'text' || b.type === 'output_text') && typeof b.text === 'string')
          .map((b) => b.text)
          .join('');
        if (joined.trim()) finalResultText = joined;
      }
    }

    if (errorMsg || code !== 0) {
      const combined = `${errorMsg}\n${stderr}`;
      if (/trust-all-tools|trust-workspace|KIRO_API_KEY/i.test(combined)) {
        return {
          ok: false,
          error: ErrorCode.AUTH,
          status: 401,
          detail: sanitizeErrorDetail(errorMsg || stderr || 'Kiro CLI 无交互模式鉴权或工具策略受限（严禁放宽为 trust-all）。'),
        };
      }
      if (REGION_UNAVAILABLE_RE.test(combined)) {
        return {
          ok: false,
          error: ErrorCode.QUOTA,
          status: 403,
          detail: sanitizeErrorDetail(`Kiro 地区不可用（服务区域限制），应换复核者：${errorMsg || stderr || ''}`.trim()),
        };
      }
      const cls = classifyCliError(combined, code);
      return {
        ok: false,
        error: cls.error,
        status: cls.status,
        detail: sanitizeErrorDetail(errorMsg || stderr || `Kiro CLI 退出码 ${code}`),
      };
    }

    const content = (finalResultText || textChunks.join('')).trim();
    if (!content) {
      return { ok: false, error: ErrorCode.BAD_RESPONSE, detail: 'Kiro CLI 返回内容为空。' };
    }

    const effModel = observedModel || requestedModel || DEFAULT_MODEL;
    let actualVendor = inferVendorFromModel(effModel);
    // 仅在输出完全没有回显模型时才按请求模型计厂商；
    // 回显为 auto/未知模型时保持 uncertain，交由复核池拒收，绝不兜底洗成 Anthropic
    if (!observedModel && actualVendor === 'uncertain') {
      actualVendor = inferVendorFromModel(requestedModel || DEFAULT_MODEL);
    }

    return {
      ok: true,
      message: { role: 'assistant', content },
      usage: credits > 0 ? { inputTokens, outputTokens, credits } : { inputTokens, outputTokens },
      actualModel: effModel,
      observedModel: observedModel || effModel,
      actualVendor,
    };
  }

  const combined = `${stderr}\n${raw}`;
  if (/trust-all-tools|trust-workspace|KIRO_API_KEY/i.test(combined)) {
    return {
      ok: false,
      error: ErrorCode.AUTH,
      status: 401,
      detail: sanitizeErrorDetail(stderr || raw || 'Kiro CLI 无交互模式需要登录或不支持零 trust-all。'),
    };
  }
  if (REGION_UNAVAILABLE_RE.test(combined)) {
    return {
      ok: false,
      error: ErrorCode.QUOTA,
      status: 403,
      detail: sanitizeErrorDetail(`Kiro 地区不可用（服务区域限制），应换复核者：${stderr || raw || ''}`.trim()),
    };
  }
  const cls = classifyCliError(combined, code);
  return {
    ok: false,
    error: cls.error,
    status: cls.status,
    detail: sanitizeErrorDetail(stderr || raw || `Kiro CLI 执行失败（exit=${code}）`),
  };
}

// 无副作用可用性检测（whoami 已实测：已登录输出 "Logged in with ..." exit 0）：
// 未安装 → 立即返回 CLI_NOT_FOUND（面板「未安装」），不派生任何进程。
function getKiroAvailability({
  binFinder = findKiroBinary,
  spawnFn = spawn,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const bin = typeof binFinder === 'function' ? binFinder() : null;
  if (!bin || isIdeLauncherPath(bin)) {
    return Promise.resolve({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
  }

  let tmpDir = null;
  try {
    tmpDir = createEmptyTempDir('my-agent-kiro-status-');
  } catch (_) {
    return Promise.resolve({ authKind: 'cli', available: null, error: null });
  }

  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    let errBuf = '';
    let child = null;

    const finish = async (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) {
        await killCliProcGroup(child, { graceMs: 300, maxWaitMs: 1200 });
      }
      cleanupTempDir(tmpDir);
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ authKind: 'cli', available: null, error: null });
    }, timeoutMs);
    timer.unref?.();

    try {
      // 无副作用登录探测命令（实测 kiro-cli 3.6.0 whoami）
      child = spawnFn(bin, ['whoami'], {
        cwd: tmpDir,
        env: buildCliReviewerEnv({ binPath: bin, tmpDir }),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        finish({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
      } else {
        finish({ authKind: 'cli', available: null, error: null });
      }
      return;
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => {
        if (out.length < 8192) out += c;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => {
        if (errBuf.length < 8192) errBuf += c;
      });
    }

    child.on('error', (err) => {
      if (err && err.code === 'ENOENT') {
        finish({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
      } else {
        finish({ authKind: 'cli', available: null, error: null });
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      const combined = `${out}\n${errBuf}`;
      if (/(?:not logged in|not authenticated|unauthenticated|please login|run .*login|auth required)/i.test(combined)) {
        finish({ authKind: 'cli', available: false, error: 'AUTH' });
      } else if (code === 0 && out.trim()) {
        finish({ authKind: 'cli', available: true });
      } else {
        finish({ authKind: 'cli', available: null, error: null });
      }
    });
  });
}

// R8-K2 ③：全局 MCP 启动前只读检查。kiro-cli 3.6.0 无单次运行 MCP 开关，
// 复核派发前先跑只读 `mcp list`（default+workspace）与 `mcp list global`（均零模型调用、空临时 cwd、零 key env）：
// 任一 scope 配置非空 → 零 chat 调用拒绝；命令失败/超时/输出无法确认为空 → 同样 fail-closed 拒绝。
// 不读任何凭据文件内容，只依赖 CLI 自身的只读 list 输出（服务器名清单）。
const MCP_CHECK_TIMEOUT_MS = 10000;

// 实测空输出形态（3.6.0）：
// - `mcp list`：scope 头（🤖 default: / 📄 workspace:）+ agent 名行 + 紧跟 "(empty)" 行；
// - `mcp list global` 空时："No MCP server configurations found."
// 任何 agent 块不是紧跟 (empty)、或出现无法识别的行 → 视为非空/未知，一律按非空处理（fail-closed）。
function isKiroMcpListEmpty(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return false;
  if (/no mcp server configurations found/i.test(text)) return true;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^(?:default|workspace|global)\s*:$/i.test(l.replace(/[^\x20-\x7E]/g, '').trim()));
  if (lines.length === 0 || lines.length % 2 !== 0) return false;
  for (let i = 0; i < lines.length; i += 2) {
    if (lines[i] === '(empty)' || lines[i + 1] !== '(empty)') return false;
  }
  return true;
}

function runKiroMcpList({ bin, args, spawnFn = spawn, timeoutMs = MCP_CHECK_TIMEOUT_MS }) {
  let tmpDir = null;
  try {
    tmpDir = createEmptyTempDir('my-agent-kiro-mcp-');
  } catch (_) {
    return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, spawnFailed: true });
  }
  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    let errBuf = '';
    let child = null;
    let timer = null;

    const finish = async (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (child) {
        await killCliProcGroup(child, { graceMs: 300, maxWaitMs: 1200 });
      }
      cleanupTempDir(tmpDir);
      resolve(res);
    };

    timer = setTimeout(() => {
      finish({ code: null, stdout: out, stderr: errBuf, timedOut: true, spawnFailed: false });
    }, timeoutMs);

    try {
      child = spawnFn(bin, args, {
        cwd: tmpDir,
        env: buildCliReviewerEnv({ binPath: bin, tmpDir }),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });
    } catch (_) {
      finish({ code: null, stdout: '', stderr: '', timedOut: false, spawnFailed: true });
      return;
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => {
        if (out.length < 16384) out += c;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => {
        if (errBuf.length < 8192) errBuf += c;
      });
    }
    child.on('error', () => {
      finish({ code: null, stdout: out, stderr: errBuf, timedOut: false, spawnFailed: true });
    });
    child.on('close', (code) => {
      finish({ code, stdout: out, stderr: errBuf, timedOut: false, spawnFailed: false });
    });
  });
}

async function assertKiroMcpEmpty({ bin, spawnFn = spawn, timeoutMs = MCP_CHECK_TIMEOUT_MS } = {}) {
  const scopes = [
    ['mcp', 'list'],
    ['mcp', 'list', 'global'],
  ];
  const results = await Promise.all(
    scopes.map((args) => runKiroMcpList({ bin, args, spawnFn, timeoutMs }))
  );
  for (const r of results) {
    if (r.timedOut || r.spawnFailed || r.code !== 0) {
      return {
        ok: false,
        confirmedNonEmpty: false,
        detail: '无法确认 Kiro MCP 配置为空（mcp list 失败或超时），已零调用拒绝本次复核。',
      };
    }
    // 实测 3.6.0：非 TTY 时清单写 stderr、stdout 为空 → 合并判断；两边都空仍按无法确认处理（fail-closed）
    if (!isKiroMcpListEmpty(`${r.stdout}\n${r.stderr}`)) {
      return {
        ok: false,
        confirmedNonEmpty: true,
        detail: 'Kiro 已配置 MCP 服务器（mcp list 非空），复核要求零工具零 MCP，已零调用拒绝。',
      };
    }
  }
  return { ok: true, confirmedNonEmpty: false, detail: '' };
}

function createKiroReviewer({
  binFinder = findKiroBinary,
  spawnFn = spawn,
  timeoutMs = DEFAULT_REVIEW_TIMEOUT_MS,
  mcpTimeoutMs = MCP_CHECK_TIMEOUT_MS,
} = {}) {
  async function reviewChat(messages, options = {}) {
    const bin = typeof binFinder === 'function' ? binFinder() : null;
    if (!bin || isIdeLauncherPath(bin)) {
      return { ok: false, error: ErrorCode.CLI_NOT_FOUND, detail: '未安装 kiro-cli' };
    }
    const requestedModel =
      typeof options.model === 'string' && options.model.trim() ? options.model.trim() : DEFAULT_MODEL;
    const trustTools = typeof options.trustTools === 'string' ? options.trustTools : '';

    // R8-K2 ③：MCP 配置非空或无法确认为空 → 零模型调用拒绝（只读 mcp list，不读凭据内容）
    const mcp = await assertKiroMcpEmpty({ bin, spawnFn, timeoutMs: mcpTimeoutMs });
    if (!mcp.ok) {
      return {
        ok: false,
        error: mcp.confirmedNonEmpty ? ErrorCode.TOOLS_UNSUPPORTED : ErrorCode.CLI_FAILED,
        detail: mcp.detail,
      };
    }

    return runCliReviewProcess({
      providerId: ID,
      bin,
      buildArgv: () => buildKiroReviewArgv({ model: requestedModel, trustTools }),
      parseOutput: (io) => parseKiroOutput({ ...io, requestedModel }),
      messages,
      options,
      spawnFn,
      timeoutMs,
    });
  }

  return {
    id: ID,
    label: LABEL,
    family: DEFAULT_FAMILY,
    defaultModel: DEFAULT_MODEL,
    flagsStatus: FLAGS_STATUS,
    authKind: 'cli',
    supportsToolCalls: false,
    projectChat: reviewChat,
    chat: reviewChat,
    getAvailability: (opts = {}) => getKiroAvailability({ binFinder, spawnFn, ...opts }),
    getProjectAvailability: (opts = {}) => getKiroAvailability({ binFinder, spawnFn, ...opts }),
  };
}

const defaultInstance = createKiroReviewer();

module.exports = {
  ID,
  LABEL,
  BIN_NAME,
  DEFAULT_MODEL,
  DEFAULT_FAMILY,
  FLAGS_STATUS,
  ALLOWED_TRUST_TOOLS,
  FORBIDDEN_ARG_RE,
  FORBIDDEN_EXACT_ARGS,
  REGION_UNAVAILABLE_RE,
  MCP_CHECK_TIMEOUT_MS,
  isIdeLauncherPath,
  findKiroBinary,
  assertSafeKiroArgv,
  buildKiroReviewArgv,
  parseKiroOutput,
  isKiroMcpListEmpty,
  assertKiroMcpEmpty,
  getKiroAvailability,
  createKiroReviewer,
  defaultInstance,
};
