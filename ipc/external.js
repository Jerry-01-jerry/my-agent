'use strict';

/**
 * B6：外部软件检测、状态表、用户开关、统一成员名单与 IPC 契约
 *
 * 线 C 在 main.js 一行接入：
 *   const externalIpc = require('./ipc/external');
 *   externalIpc.register(ipcMain);
 *
 * 线 A（K-AL / AP）选负责人与写手时统一读取：
 *   const { listUnifiedExternalMembers } = require('./ipc/external');
 *
 * 安全与设计约束：
 * 1. 只读探测：只查 PATH / 常见安装目录 / macOS /Applications 与现有无副作用状态命令
 *    （复用 providers/openai.js、workers/copilot.js、workers/qoder.js、workers/codebuddy.js、
 *    workers/dsh.js、workers/cli-review-common.js），不启动对方会话、不读对方凭据文件、不读 .env。
 * 2. 开关默认全部关闭；仅「可接」「可接（官方未明确允许）」「可选，用 DeepSeek key」可开启；
 *    Qoder / CodeBuddy 首次开启需用户确认风险提示卡（consentAccepted: true）。
 * 3. 外部成员和 API 成员一视同仁：提供统一的 leader / writer / tester / reviewer 角色接口；
 *    写手只在私有副本沙盒里写，负责人只读出计划 JSON；缺的角色用 -p 非交互模式补齐。
 * 4. 不为外部软件调试：运行时一旦启动失败/报错/额度用尽，立刻标为「暂不可用」并返回
 *    fallbackToBuiltinWriter: true + 人话原因，不重试。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const openaiProvider = require('../providers/openai');
const qwenProvider = require('../providers/qwen');
const copilotWorker = require('../workers/copilot');
const qoderWorker = require('../workers/qoder');
const codebuddyWorker = require('../workers/codebuddy');
const dshWorker = require('../workers/dsh');
const {
  findCliBinary,
  buildCliReviewerEnv,
  createEmptyTempDir,
  cleanupTempDir,
  killCliProcGroup,
  classifyCliError,
} = require('../workers/cli-review-common');
const { sanitizeErrorDetail } = require('../providers/chat-completions');

const CATALOG_PATH = path.join(__dirname, 'external-catalog.json');
const DEFAULT_SETTINGS_PATH = () => path.join(os.homedir(), '.my-agent', 'external-software.json');

const CHANNELS = Object.freeze({
  LIST: 'external:list',
  DETECT: 'external:detect',
  TOGGLE: 'external:toggle',
  MEMBERS: 'external:members',
  RESET_UNAVAILABLE: 'external:reset-unavailable',
});

const TOGGLEABLE_STATUSES = new Set(['supported', 'caution', 'optional_key']);
const ROLES = Object.freeze(['leader', 'writer', 'tester', 'reviewer']);

function loadCatalog(catalogPath = CATALOG_PATH) {
  const raw = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const items = Array.isArray(raw && raw.items) ? raw.items : [];
  return {
    version: raw.version || 1,
    updatedAt: raw.updatedAt || '',
    note: raw.note || '',
    items,
  };
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readSettings(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { enabled: {}, consented: {} };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      enabled: parsed && typeof parsed.enabled === 'object' && parsed.enabled ? parsed.enabled : {},
      consented: parsed && typeof parsed.consented === 'object' && parsed.consented ? parsed.consented : {},
    };
  } catch {
    return { enabled: {}, consented: {} };
  }
}

/**
 * 复用现有 workers/ 与 providers/openai.js 探测单家外部软件（只读、不启动对方会话、不读凭据文件）。
 */
async function detectSingleSoftware(item, options = {}) {
  const probeLogin = options.probeLogin !== false;
  const customDetectors = options.detectors || {};
  if (typeof customDetectors[item.id] === 'function') {
    return await customDetectors[item.id](item, options);
  }

  const detectCfg = item.detect || {};
  const method = detectCfg.probeMethod || 'bin_only';

  if (method === 'plan_only') {
    return {
      installed: false,
      binaryPath: null,
      loggedIn: null,
      availability: 'unsupported',
      detail: item.reason,
    };
  }

  if (method === 'app_bundle') {
    const paths = Array.isArray(detectCfg.appPaths) ? detectCfg.appPaths : [];
    const found = paths.find((p) => {
      try { return fs.existsSync(p); } catch { return false; }
    }) || null;
    return {
      installed: Boolean(found),
      binaryPath: found,
      loggedIn: null,
      availability: 'unsupported',
      detail: found ? `已检测到桌面端（${path.basename(found)}），但没有给程序用的官方接口。` : '未检测到桌面端安装。',
    };
  }

  if (method === 'codex_login_status') {
    const bin = openaiProvider.findCodexBinary();
    if (!bin) {
      return { installed: false, binaryPath: null, loggedIn: false, availability: 'not_installed', detail: '未安装 codex CLI' };
    }
    if (!probeLogin) {
      return { installed: true, binaryPath: bin, loggedIn: null, availability: 'installed', detail: '已安装（未探测登录态）' };
    }
    const st = await openaiProvider.loginStatus();
    return {
      installed: true,
      binaryPath: bin,
      loggedIn: st.loggedIn,
      availability: st.loggedIn === true ? 'ready' : (st.loggedIn === false ? 'auth_required' : 'unknown'),
      detail: st.loggedIn === true ? '已登录 Codex CLI' : (st.loggedIn === false ? '已安装但未登录（请运行 codex login）' : '已安装，登录状态未知'),
    };
  }

  if (method === 'copilot_acp') {
    const bin = copilotWorker.findCopilotBinary();
    if (!bin) {
      return { installed: false, binaryPath: null, loggedIn: false, availability: 'not_installed', detail: '未安装 copilot CLI' };
    }
    if (!probeLogin) {
      return { installed: true, binaryPath: bin, loggedIn: null, availability: 'installed', detail: '已安装（未探测登录态）' };
    }
    const st = await copilotWorker.getCopilotAvailability({ timeoutMs: options.probeTimeoutMs || 6000 });
    return {
      installed: true,
      binaryPath: bin,
      loggedIn: st.available,
      availability: st.available === true ? 'ready' : (st.error === 'AUTH' ? 'auth_required' : 'unknown'),
      detail: st.available === true ? '已就绪' : (st.error === 'AUTH' ? '已安装但未登录' : '已安装，登录状态未知'),
    };
  }

  if (method === 'qoder_status') {
    const bin = qoderWorker.findQoderBinary();
    if (!bin) {
      return { installed: false, binaryPath: null, loggedIn: false, availability: 'not_installed', detail: '未安装 qoderclicn' };
    }
    if (!probeLogin) {
      return { installed: true, binaryPath: bin, loggedIn: null, availability: 'installed', detail: '已安装（未探测登录态）' };
    }
    const st = await qoderWorker.getQoderAvailability({ timeoutMs: options.probeTimeoutMs || 5000 });
    return {
      installed: true,
      binaryPath: bin,
      loggedIn: st.available,
      availability: st.available === true ? 'ready' : (st.error === 'AUTH' ? 'auth_required' : 'unknown'),
      detail: st.available === true ? '已登录 Qoder CLI' : (st.error === 'AUTH' ? '已安装但未登录' : '已安装，登录状态未知'),
    };
  }

  if (method === 'codebuddy_acp') {
    const bin = codebuddyWorker.findCodeBuddyBinary();
    if (!bin) {
      return { installed: false, binaryPath: null, loggedIn: false, availability: 'not_installed', detail: '未安装 codebuddy CLI' };
    }
    if (!probeLogin) {
      return { installed: true, binaryPath: bin, loggedIn: null, availability: 'installed', detail: '已安装（未探测登录态）' };
    }
    const st = await codebuddyWorker.getCodeBuddyAvailability({ timeoutMs: options.probeTimeoutMs || 5000 });
    return {
      installed: true,
      binaryPath: bin,
      loggedIn: st.available,
      availability: st.available === true ? 'ready' : (st.error === 'AUTH' ? 'auth_required' : 'unknown'),
      detail: st.available === true ? '已就绪' : (st.error === 'AUTH' ? '已安装但未登录' : '已安装，登录状态未知'),
    };
  }

  if (method === 'dsh_version') {
    const found = dshWorker.findDshBinary();
    if (!found || !found.bin) {
      return {
        installed: false,
        binaryPath: null,
        loggedIn: false,
        availability: 'not_installed',
        detail: found && found.danglingSymlink ? 'dsh 符号链接失效' : '未安装 dsh',
      };
    }
    const cred = dshWorker.dshCredentialStatus({ env: options.env || process.env });
    if (!probeLogin) {
      return {
        installed: true,
        binaryPath: found.bin,
        loggedIn: cred.ok,
        availability: cred.ok ? 'ready' : 'key_required',
        detail: cred.ok ? '已安装且检测到 DEEPSEEK_API_KEY' : '已安装，但缺少 DEEPSEEK_API_KEY',
      };
    }
    const st = await dshWorker.getDshAvailability({ timeoutMs: options.probeTimeoutMs || 5000 });
    return {
      installed: true,
      binaryPath: found.bin,
      loggedIn: st.available === true && cred.ok,
      version: st.version || null,
      availability: st.available === true && cred.ok ? 'ready' : (cred.ok ? 'unknown' : 'key_required'),
      detail: cred.ok ? (st.statusText || '已就绪') : '已安装，需配置 DEEPSEEK_API_KEY',
    };
  }

  // 默认 bin_only（claude、gemini、kiro、kimi、qwen 等）
  const binName = detectCfg.bin;
  const bin = binName ? findCliBinary(binName) : null;
  if (!bin) {
    return { installed: false, binaryPath: null, loggedIn: null, availability: 'not_installed', detail: binName ? `未安装 ${binName}` : '未安装' };
  }

  // Qwen Code CLI 特殊校验：只认百炼普通按量 API key，拒绝 Coding Plan key
  if (item.id === 'qwen-code') {
    const qCfg = qwenProvider.getProjectConfig(options.hostConfig && options.hostConfig.qwen);
    const planCheck = qwenProvider.isBailianCodingPlanConfig({ apiKey: qCfg.key, baseUrl: qCfg.url });
    if (planCheck.rejected) {
      return {
        installed: true,
        binaryPath: bin,
        loggedIn: false,
        availability: 'coding_plan_rejected',
        detail: planCheck.detail,
      };
    }
    return {
      installed: true,
      binaryPath: bin,
      loggedIn: Boolean(qCfg.key),
      availability: qCfg.key ? 'ready' : 'key_required',
      detail: qCfg.key ? '已安装且已配置阿里云百炼按量 API key' : '已安装，需填写阿里云百炼普通按量 API key（QWEN_API_KEY）',
    };
  }

  return {
    installed: true,
    binaryPath: bin,
    loggedIn: null,
    availability: item.status === 'unsupported' ? 'unsupported' : 'installed',
    detail: `已检测到 ${bin}`,
  };
}

/**
 * 批量检测状态表里所有外部软件。
 */
async function detectExternalSoftware(options = {}) {
  const catalog = loadCatalog(options.catalogPath || CATALOG_PATH);
  const results = [];
  for (const item of catalog.items) {
    let probe;
    try {
      probe = await detectSingleSoftware(item, options);
    } catch (err) {
      probe = {
        installed: false,
        binaryPath: null,
        loggedIn: null,
        availability: 'unknown',
        detail: sanitizeErrorDetail((err && err.message) || String(err)),
      };
    }
    results.push({
      ...item,
      detected: probe,
    });
  }
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    catalogVersion: catalog.version,
    items: results,
  };
}

/**
 * 通用非交互 `-p` 执行器：用于补齐外部软件缺少的角色（写手/测试员/负责人/复核员）。
 * - 写手/测试员限定在私有副本目录 `workDir` 内运行；
 * - 负责人/复核员强制在全新空临时目录只读运行，不触碰项目目录；
 * - 输入一律走 stdin，不把提示词拼进 argv；
 * - 绝不透传宿主 API Key（除非明确为 qwen-code/dsh 注入对应单厂商 key）。
 */
function buildNonInteractiveArgs(id, role, { workDir } = {}) {
  const isReadOnly = role === 'leader' || role === 'reviewer';
  if (id === 'copilot') {
    return isReadOnly
      ? ['-C', workDir, '-p', '', '--output-format', 'json', '--available-tools', '__none__', '--no-ask-user', '--stream', 'off']
      : ['-C', workDir, '-p', '', '--output-format', 'json', '--no-ask-user', '--stream', 'off'];
  }
  if (id === 'codebuddy') {
    return isReadOnly
      ? ['-p', '--output-format', 'json', '--no-session-persistence', '--tools', '', '--mcp-config', '{"mcpServers":{}}', '--strict-mcp-config', '--max-turns', '1']
      : ['-p', '--output-format', 'json', '--no-session-persistence'];
  }
  if (id === 'qoder') {
    return isReadOnly
      ? ['-p', '-o', 'json', '--no-session-persistence', '--tools', '', '--mcp-config', '{"mcpServers":{}}', '--strict-mcp-config', '-w', workDir]
      : ['-p', '-o', 'json', '--no-session-persistence', '-w', workDir];
  }
  if (id === 'qwen-code') {
    return ['-p', '--output-format', 'json'];
  }
  if (id === 'dsh') {
    return ['--profile', 'headless', '--json', '--permission-mode', isReadOnly ? 'read-only' : 'workspace-write', '--approval-policy', 'never', '-'];
  }
  if (id === 'codex') {
    return [
      'exec', '--json', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
      '--sandbox', isReadOnly ? 'read-only' : 'workspace-write',
      '-',
    ];
  }
  return ['-p', ''];
}

async function runNonInteractiveCliRole({
  id,
  role,
  bin,
  prompt,
  workDir = null,
  spawnFn = spawn,
  timeoutMs = 60000,
  extraSafeEnv = {},
}) {
  if (!bin) {
    return { ok: false, error: 'CLI_NOT_FOUND', detail: `未找到 ${id} 可执行文件` };
  }
  const isReadOnly = role === 'leader' || role === 'reviewer';
  let tmpDir = null;
  let cwd = workDir;
  if (isReadOnly || !cwd) {
    tmpDir = createEmptyTempDir(`my-agent-ext-${id}-${role}-`);
    cwd = tmpDir;
  }

  const args = buildNonInteractiveArgs(id, role, { workDir: cwd });
  const envObj = buildCliReviewerEnv({ binPath: bin, tmpDir: tmpDir || cwd, extraSafeEnv });

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child = null;

    const finish = async (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) {
        await killCliProcGroup(child, { graceMs: 300, maxWaitMs: 1200 });
      }
      if (tmpDir) cleanupTempDir(tmpDir);
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: 'TIMEOUT', detail: `${id}（${role}）执行超时` });
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawnFn(bin, args, {
        cwd,
        env: envObj,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });
    } catch (err) {
      finish({
        ok: false,
        error: err && err.code === 'ENOENT' ? 'CLI_NOT_FOUND' : 'CLI_FAILED',
        detail: sanitizeErrorDetail((err && err.message) || String(err)),
      });
      return;
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { if (stdout.length < 2 * 1024 * 1024) stdout += c; });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { if (stderr.length < 1024 * 1024) stderr += c; });
    }
    if (child.stdin) {
      child.stdin.on('error', () => {});
      try { child.stdin.end(String(prompt || '') + '\n', 'utf8'); } catch (_) {}
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        error: err && err.code === 'ENOENT' ? 'CLI_NOT_FOUND' : 'CLI_FAILED',
        detail: sanitizeErrorDetail((err && err.message) || String(err)),
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        const cls = classifyCliError(`${stderr}\n${stdout}`, code);
        finish({
          ok: false,
          error: cls.error,
          detail: sanitizeErrorDetail(stderr || stdout || `${id} 退出码 ${code}`),
        });
        return;
      }
      const trimmed = stdout.trim();
      if (!trimmed) {
        finish({ ok: false, error: 'BAD_RESPONSE', detail: `${id} 返回内容为空` });
        return;
      }
      let content = trimmed;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed.result === 'string') content = parsed.result;
        else if (parsed && typeof parsed.content === 'string') content = parsed.content;
      } catch (_) {
        // 允许纯文本或 JSONL，原样交给上层
      }
      finish({
        ok: true,
        id,
        role,
        content,
        rawStdout: trimmed,
      });
    });
  });
}

function humanUnavailableReason(item, errorCode, detail) {
  const label = (item && item.label) || '该外部软件';
  if (errorCode === 'AUTH') return `${label} 未登录或登录已过期，已自动换回内置写手。`;
  if (errorCode === 'QUOTA' || errorCode === 'RATE_LIMIT') return `${label} 额度已用尽或触发限流，已自动换回内置写手。`;
  if (errorCode === 'CLI_NOT_FOUND') return `${label} 未找到可执行程序，已自动换回内置写手。`;
  if (errorCode === 'TIMEOUT') return `${label} 响应超时，已自动换回内置写手。`;
  return `${label} 运行失败（${sanitizeErrorDetail(detail || errorCode || '未知错误').slice(0, 100)}），已自动换回内置写手。`;
}

/**
 * 创建外部软件管理器（状态表 + 探测缓存 + 开关持久化 + 统一成员名单 + 运行时自动降级）。
 */
function createExternalSoftwareManager(options = {}) {
  const catalogPath = options.catalogPath || CATALOG_PATH;
  const settingsPath = options.settingsPath || DEFAULT_SETTINGS_PATH();
  const catalog = loadCatalog(catalogPath);
  const catalogMap = new Map(catalog.items.map((it) => [it.id, it]));

  let settings = readSettings(settingsPath);
  let lastDetectionMap = new Map();
  // 运行时暂不可用表（仅内存态，不写死到磁盘，可手动重置或重启恢复）
  const runtimeUnavailable = new Map();

  function saveSettings() {
    atomicWriteJson(settingsPath, {
      enabled: settings.enabled,
      consented: settings.consented,
      updatedAt: new Date().toISOString(),
    });
  }

  function buildItemView(item) {
    const det = lastDetectionMap.get(item.id) || null;
    const toggleable = TOGGLEABLE_STATUSES.has(item.status);
    const enabled = toggleable && Boolean(settings.enabled[item.id]);
    const consentedAt = settings.consented[item.id] || null;
    const unavail = runtimeUnavailable.get(item.id) || null;
    return {
      ...item,
      toggleable,
      enabled,
      consented: Boolean(consentedAt),
      consentedAt,
      temporarilyUnavailable: Boolean(unavail),
      unavailableReason: unavail ? unavail.reason : null,
      detected: det,
    };
  }

  async function detectAll(detectOpts = {}) {
    const res = await detectExternalSoftware({
      catalogPath,
      ...options,
      ...detectOpts,
    });
    lastDetectionMap = new Map(res.items.map((it) => [it.id, it.detected]));
    return {
      ok: true,
      checkedAt: res.checkedAt,
      items: catalog.items.map(buildItemView),
      qwenGuide: qwenProvider.ONBOARDING_GUIDE,
    };
  }

  function listItems() {
    return {
      ok: true,
      catalogVersion: catalog.version,
      updatedAt: catalog.updatedAt,
      items: catalog.items.map(buildItemView),
      qwenGuide: qwenProvider.ONBOARDING_GUIDE,
    };
  }

  function toggleSoftware({ id, enabled, consentAccepted = false } = {}) {
    const item = catalogMap.get(String(id || '').trim());
    if (!item) {
      return { ok: false, error: 'UNKNOWN_SOFTWARE', detail: `未知外部软件：${id}` };
    }
    const wantOn = Boolean(enabled);
    if (!wantOn) {
      settings.enabled[item.id] = false;
      saveSettings();
      return { ok: true, item: buildItemView(item) };
    }

    if (!TOGGLEABLE_STATUSES.has(item.status)) {
      return {
        ok: false,
        error: 'NOT_TOGGLEABLE',
        status: item.status,
        detail: `${item.label} 状态为「${item.statusLabel}」，无法开启。${item.hint || ''}`.trim(),
      };
    }

    // Qoder / CodeBuddy：首次开启必须经过一次确认卡
    if (item.requiresConsent && !settings.consented[item.id]) {
      if (!consentAccepted) {
        return {
          ok: false,
          needsConsent: true,
          id: item.id,
          label: item.label,
          consentMessage: item.consentMessage,
        };
      }
      settings.consented[item.id] = new Date().toISOString();
    }

    settings.enabled[item.id] = true;
    runtimeUnavailable.delete(item.id);
    saveSettings();
    return { ok: true, item: buildItemView(item) };
  }

  function markUnavailable(id, errorCode, detail) {
    const item = catalogMap.get(id);
    const reason = humanUnavailableReason(item, errorCode, detail);
    runtimeUnavailable.set(id, {
      errorCode: errorCode || 'CLI_FAILED',
      reason,
      at: new Date().toISOString(),
    });
    return {
      ok: false,
      markedUnavailable: true,
      fallbackToBuiltinWriter: true,
      id,
      error: errorCode || 'CLI_FAILED',
      reason,
    };
  }

  function resetUnavailable(id) {
    if (id) runtimeUnavailable.delete(id);
    else runtimeUnavailable.clear();
    return { ok: true, items: catalog.items.map(buildItemView) };
  }

  /**
   * ⑥ 外部成员和 API 成员一视同仁：只返回已打开开关且当前可用的外部软件。
   * 线 A 的 K-AL / AP 选负责人和写手时直接从这份名单读，无需写特殊分支。
   */
  function listUnifiedExternalMembers() {
    const out = [];
    for (const item of catalog.items) {
      if (!TOGGLEABLE_STATUSES.has(item.status)) continue;
      if (!settings.enabled[item.id]) continue;
      if (runtimeUnavailable.has(item.id)) continue;
      const det = lastDetectionMap.get(item.id) || null;
      out.push({
        id: item.id,
        label: item.label,
        source: 'external',
        badge: '外部',
        vendor: item.vendor,
        status: item.status,
        statusLabel: item.statusLabel,
        binaryPath: (det && det.binaryPath) || null,
        roles: item.roles,
        runRole: (role, payload, runOpts) => runExternalMemberRole(item.id, role, payload, runOpts),
      });
    }
    return out;
  }

  /**
   * 统一外部成员角色执行入口（leader / writer / tester / reviewer）。
   * ⑤ 不为外部软件调试：失败即标记「暂不可用」并返回 fallbackToBuiltinWriter: true，不重试。
   */
  async function runExternalMemberRole(id, role, payload = {}, runOpts = {}) {
    const item = catalogMap.get(id);
    if (!item) {
      return { ok: false, error: 'UNKNOWN_SOFTWARE', detail: `未知外部软件：${id}` };
    }
    if (!settings.enabled[id]) {
      return { ok: false, error: 'EXTERNAL_DISABLED', detail: `${item.label} 未在设置页开启。` };
    }
    if (runtimeUnavailable.has(id)) {
      const info = runtimeUnavailable.get(id);
      return {
        ok: false,
        markedUnavailable: true,
        fallbackToBuiltinWriter: true,
        id,
        error: info.errorCode,
        reason: info.reason,
      };
    }
    if (!ROLES.includes(role)) {
      return { ok: false, error: 'INVALID_ROLE', detail: `不支持的角色：${role}` };
    }
    const roleSpec = item.roles && item.roles[role];
    if (!roleSpec || !roleSpec.supported) {
      return {
        ok: false,
        error: 'ROLE_UNSUPPORTED',
        detail: (roleSpec && roleSpec.reason) || `${item.label} 暂不支持 ${role} 角色`,
      };
    }

    // 允许测试或上层注入已有适配器桩
    const adapters = runOpts.adapters || options.adapters || {};
    if (typeof adapters[`${id}:${role}`] === 'function') {
      const res = await adapters[`${id}:${role}`](payload, runOpts);
      if (res && res.ok) return res;
      return markUnavailable(id, (res && res.error) || 'CLI_FAILED', (res && res.detail) || '');
    }

    // 复用现有复核适配器（copilot / qoder / codebuddy）
    if (role === 'reviewer' && roleSpec.mode === 'existing_adapter' && !runOpts.spawnFn) {
      let res;
      if (id === 'copilot') res = await copilotWorker.defaultInstance.projectChat(payload.messages || [], runOpts);
      else if (id === 'qoder') res = await qoderWorker.defaultInstance.projectChat(payload.messages || [], runOpts);
      else if (id === 'codebuddy') res = await codebuddyWorker.defaultInstance.projectChat(payload.messages || [], runOpts);
      else if (id === 'codex') res = await openaiProvider.chatCli(payload.messages || [], runOpts);
      if (res && res.ok) return res;
      if (res) return markUnavailable(id, res.error, res.detail);
    }

    // 复用 -p 非交互模式（补齐 Copilot / CodeBuddy / Qoder / Qwen Code / Codex / DSH 角色）
    const det = lastDetectionMap.get(id);
    const bin = runOpts.bin || (det && det.binaryPath) || (item.detect && item.detect.bin ? findCliBinary(item.detect.bin) : null);
    const res = await runNonInteractiveCliRole({
      id,
      role,
      bin,
      prompt: payload.prompt || '',
      workDir: payload.workDir || null,
      spawnFn: runOpts.spawnFn || options.spawnFn || spawn,
      timeoutMs: runOpts.timeoutMs || 60000,
    });
    if (res && res.ok) return res;
    return markUnavailable(id, (res && res.error) || 'CLI_FAILED', (res && res.detail) || '');
  }

  return {
    settingsPath,
    catalogPath,
    detectAll,
    listItems,
    toggleSoftware,
    markUnavailable,
    resetUnavailable,
    listUnifiedExternalMembers,
    runExternalMemberRole,
  };
}

function createExternalHandlers(opts = {}) {
  const manager = opts.manager || createExternalSoftwareManager(opts);
  return {
    [CHANNELS.LIST]: async () => manager.listItems(),
    [CHANNELS.DETECT]: async (_event, payload) => manager.detectAll(payload || {}),
    [CHANNELS.TOGGLE]: async (_event, payload) => manager.toggleSoftware(payload || {}),
    [CHANNELS.MEMBERS]: async () => ({
      ok: true,
      members: manager.listUnifiedExternalMembers().map(({ runRole: _fn, ...rest }) => rest),
    }),
    [CHANNELS.RESET_UNAVAILABLE]: async (_event, payload) => {
      const id = typeof payload === 'string' ? payload : (payload && payload.id);
      return manager.resetUnavailable(id || null);
    },
  };
}

function register(ipcMain, opts = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ipc/external.register 需要有效的 Electron ipcMain 实例（含 handle 方法）。');
  }
  const manager = opts.manager || createExternalSoftwareManager(opts);
  const handlers = createExternalHandlers({ ...opts, manager });
  for (const [channel, fn] of Object.entries(handlers)) {
    if (typeof ipcMain.removeHandler === 'function') {
      try { ipcMain.removeHandler(channel); } catch (_) {}
    }
    ipcMain.handle(channel, fn);
  }
  return { channels: Object.values(CHANNELS), manager };
}

module.exports = {
  CATALOG_PATH,
  CHANNELS,
  ROLES,
  TOGGLEABLE_STATUSES,
  loadCatalog,
  detectSingleSoftware,
  detectExternalSoftware,
  buildNonInteractiveArgs,
  runNonInteractiveCliRole,
  createExternalSoftwareManager,
  createExternalHandlers,
  register,
};
