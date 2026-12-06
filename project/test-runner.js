// 固定测试命令解析、配置指纹校验、过滤副本与受限进程测试执行器。
// 遵循 docs/round6-arch.md 与 Muse R6 修正 3：
// - 不经 shell 解析命令，拒绝管道/拼接/重定向
// - 在过滤后的项目临时副本运行（不含 .env、凭证、.git），不自动联网安装依赖
// - 优先使用 macOS sandbox-exec（禁网、禁读家目录/凭证、只写临时副本）；不可用时降级为过滤副本 + 极简环境，
//   在结果和确认卡明示「测试未隔离」，不拒绝运行
// - 只认真实退出码（exitCode === 0 且无信号/超时/spawn 错误），绝不信工人自述。
const { killCliProcGroup } = require('../workers/cli-review-common');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const {
  revalidateBinding,
  enumerateProjectFiles,
  readSafeFile,
  isSameOrSubpath,
  sha256Buffer,
  sha256Text,
} = require('./files');
const { computeTreeHash } = require('./snapshot');
const { buildTrustedPath } = require('../providers/openai');
const { sanitizeErrorDetail } = require('../providers/chat-completions');

const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';
const DEFAULT_STEP_TIMEOUT_MS = 60 * 1000;
const MAX_OUTPUT_CHARS = 8000;

// 禁止任何 shell 控制操作符与换行
const FORBIDDEN_SHELL_RE = /(&&|\|\||[;|><`]|[$]\(|[\r\n])/;

const RUNNER_CONFIG_FILES = [
  'jest.config.js',
  'jest.config.cjs',
  'jest.config.mjs',
  'jest.config.ts',
  'jest.config.json',
  'vitest.config.js',
  'vitest.config.ts',
  'vitest.config.mjs',
  '.mocharc.json',
  '.mocharc.js',
  '.mocharc.cjs',
  '.mocharc.yml',
  'pytest.ini',
  'pyproject.toml',
];

let cachedSandboxProbe = null;

function probeSandboxExec({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedSandboxProbe !== null) return { ...cachedSandboxProbe };
  if (process.platform !== 'darwin') {
    cachedSandboxProbe = { available: false, reason: '非 macOS 平台，sandbox-exec 不可用' };
    return { ...cachedSandboxProbe };
  }
  try {
    if (!fs.statSync(SANDBOX_EXEC_BIN).isFile()) {
      cachedSandboxProbe = { available: false, reason: '未找到 /usr/bin/sandbox-exec' };
      return { ...cachedSandboxProbe };
    }
    execFileSync(SANDBOX_EXEC_BIN, ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
    });
    cachedSandboxProbe = { available: true, reason: null };
  } catch (err) {
    cachedSandboxProbe = {
      available: false,
      reason: 'sandbox-exec 不可用：' + ((err && err.message) || String(err)),
    };
  }
  return { ...cachedSandboxProbe };
}

// 引号感知的无 shell 参数分词器
function tokenizeCommandLine(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: false, error: 'EMPTY_TEST_COMMAND', detail: '测试命令不能为空，禁止把空命令当作通过。' };
  const shellSyntaxError = () => ({
    ok: false,
    error: 'SHELL_SYNTAX_FORBIDDEN',
    detail: '测试命令禁止包含 shell 拼接、管道、重定向或命令替换（如 && / || / ; / | / > / < / ` / $()）。如需多步测试，请分行填写多条命令。',
  });
  // 引号内的 ; | & > < 属于参数内容（如 node -e "a;b"），只拒绝引号外的 shell 语法。
  const isForbiddenOutsideQuotes = (ch, next) => (
    ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '`'
    || (ch === '$' && next === '(') || ch === '\n' || ch === '\r'
  );

  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        cur += s[++i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (isForbiddenOutsideQuotes(ch, s[i + 1])) {
      return shellSyntaxError();
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (quote) {
    return { ok: false, error: 'INVALID_TEST_COMMAND', detail: '测试命令引号未闭合。' };
  }
  if (cur.length > 0) tokens.push(cur);
  if (tokens.length === 0) {
    return { ok: false, error: 'EMPTY_TEST_COMMAND', detail: '测试命令不能为空。' };
  }
  return { ok: true, executable: tokens[0], argv: tokens.slice(1), raw: s };
}

// 解析单条或多条有序测试命令（每条独立 executable + argv）
function parseTestCommand(input) {
  const list = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : [];

  if (list.length === 0) {
    return { ok: false, error: 'EMPTY_TEST_COMMAND', detail: '尚未配置测试命令，禁止把空命令当作通过。' };
  }
  if (list.length > 5) {
    return { ok: false, error: 'TOO_MANY_TEST_STEPS', detail: '测试命令步骤最多 5 条。' };
  }

  const steps = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const parsed = tokenizeCommandLine(item);
      if (!parsed.ok) return parsed;
      steps.push(parsed);
    } else if (item && typeof item === 'object' && typeof item.executable === 'string') {
      const exe = item.executable.trim();
      const argv = Array.isArray(item.argv) ? item.argv.map(String) : [];
      if (!exe || FORBIDDEN_SHELL_RE.test(exe)) {
        return { ok: false, error: 'INVALID_TEST_COMMAND', detail: '测试可执行文件名不合法。' };
      }
      steps.push({ executable: exe, argv, raw: [exe, ...argv].join(' ') });
    } else {
      return { ok: false, error: 'INVALID_TEST_COMMAND', detail: '测试命令格式无效。' };
    }
  }

  // 禁止显式调用 sh/bash/zsh -c 绕过无 shell 约束
  const forbiddenShellBins = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'csh', 'ksh', 'cmd', 'powershell', 'pwsh']);
  for (const st of steps) {
    const base = path.basename(st.executable).toLowerCase();
    if (forbiddenShellBins.has(base)) {
      return {
        ok: false,
        error: 'SHELL_BIN_FORBIDDEN',
        detail: `禁止直接使用 shell（${base}）作为测试命令，请直接指定测试可执行程序（如 node、npm、pytest 等）。`,
      };
    }
  }

  return { ok: true, steps };
}

function resolveExecutable(exeName) {
  if (!exeName || typeof exeName !== 'string') return null;
  if (path.isAbsolute(exeName)) {
    try {
      if (fs.statSync(exeName).isFile()) return fs.realpathSync(exeName);
    } catch (_) {}
    return null;
  }
  if (exeName.includes('/') || exeName.includes('\\')) return null;

  // 若当前在 Node 环境下且命令是 node，优先匹配可信路径中的 node 或 process.execPath（排除 Electron 主二进制）
  const trustedDirs = buildTrustedPath().split(path.delimiter).filter(Boolean);
  for (const dir of trustedDirs) {
    const cand = path.join(dir, exeName);
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch (_) {}
  }
  if (exeName === 'node' && path.basename(process.execPath).toLowerCase() === 'node') {
    return process.execPath;
  }
  return null;
}

// 家目录内的测试可执行文件需要额外读权限；按路径组件比较，
// 防止 /Users/alice-evil 这类同前缀兄弟目录被误开读权限。
function collectHomeExeReadDirs(parsedSteps, homeReal) {
  const dirs = [];
  for (const st of parsedSteps) {
    const exe = resolveExecutable(st.executable);
    if (exe && homeReal && isSameOrSubpath(exe, homeReal)) {
      dirs.push(path.dirname(exe));
    }
  }
  return dirs;
}

// 从 package.json 自动发现测试候选命令（供首次起草展示，绝不自动运行）
function discoverTestCandidates(binding) {
  const candidates = [];
  const pkgRead = readSafeFile(binding, 'package.json', { allowProjectMd: false });
  if (pkgRead.ok) {
    try {
      const pkg = JSON.parse(pkgRead.content);
      const scripts = pkg && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      for (const name of Object.keys(scripts)) {
        if (name === 'test' || name.startsWith('test:')) {
          const val = String(scripts[name] || '');
          // 跳过 npm init 默认占位错误脚本
          if (name === 'test' && /no test specified/i.test(val)) continue;
          candidates.push({
            command: name === 'test' ? 'npm test' : `npm run ${name}`,
            scriptName: name,
            definition: val,
          });
        }
      }
    } catch (_) {}
  }
  return candidates;
}

// 计算测试配置指纹（P3 规则）：
// 仅覆盖确认命令、package.json 的 test/pre/post 及被引用脚本、测试 runner 配置文件、依赖锁文件。
// 测试用例文件（如 test.js 新增断言）不纳入指纹，修改用例不暂停，直接进入 diff 交由独立复核与程序测试。
function computeTestConfigFingerprint(binding, parsedSteps) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;

  const definitions = {
    steps: parsedSteps.map((s) => ({ executable: s.executable, argv: s.argv })),
    npmScripts: {},
    runnerConfigs: {},
    lockfiles: {},
  };

  const referencedScriptNames = new Set(['test', 'pretest', 'posttest']);
  for (const st of parsedSteps) {
    const base = path.basename(st.executable).toLowerCase();
    if (base === 'npm' || base === 'pnpm' || base === 'yarn') {
      if (st.argv[0] === 'run' && st.argv[1]) {
        const sn = st.argv[1];
        referencedScriptNames.add(sn);
        referencedScriptNames.add('pre' + sn);
        referencedScriptNames.add('post' + sn);
      } else if (st.argv[0] && !st.argv[0].startsWith('-')) {
        const sn = st.argv[0];
        referencedScriptNames.add(sn);
        referencedScriptNames.add('pre' + sn);
        referencedScriptNames.add('post' + sn);
      }
    }
  }

  const pkgRead = readSafeFile(binding, 'package.json', { allowProjectMd: false });
  if (pkgRead.ok) {
    try {
      const pkg = JSON.parse(pkgRead.content);
      const scripts = pkg && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      // 递归解析脚本定义里的 npm/pnpm/yarn run 引用：改间接脚本（如 test:unit）同样必须改变指纹
      const queue = [...referencedScriptNames];
      const seen = new Set();
      while (queue.length > 0 && seen.size < 100) {
        const sn = queue.shift();
        if (seen.has(sn)) continue;
        seen.add(sn);
        const def = scripts[sn];
        if (typeof def !== 'string') continue;
        definitions.npmScripts[sn] = def;
        const re = /\b(?:npm|pnpm|yarn)\s+run(?:-script)?\s+([A-Za-z0-9:_-]+)/g;
        let m;
        while ((m = re.exec(def)) !== null) {
          for (const n of [m[1], 'pre' + m[1], 'post' + m[1]]) {
            if (!seen.has(n)) queue.push(n);
          }
        }
      }
    } catch (_) {
      definitions.npmScripts.__rawHash = pkgRead.sha256;
    }
  }

  for (const cfgFile of RUNNER_CONFIG_FILES) {
    const r = readSafeFile(binding, cfgFile, { allowProjectMd: false });
    if (r.ok) {
      definitions.runnerConfigs[cfgFile] = r.sha256;
    }
  }

  for (const lockName of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
    const r = readSafeFile(binding, lockName, { allowProjectMd: false, maxBytes: 10 * 1024 * 1024, encoding: null });
    if (r.ok) {
      definitions.lockfiles[lockName] = r.sha256;
    }
  }

  const hash = sha256Text(JSON.stringify(definitions));
  return { ok: true, hash, definitions };
}

function diffTestConfigFingerprint(beforeFp, afterFp) {
  if (!beforeFp || !afterFp) return { changed: false, diffs: [] };
  if (beforeFp.hash === afterFp.hash) return { changed: false, diffs: [] };

  const diffs = [];
  const bScripts = (beforeFp.definitions && beforeFp.definitions.npmScripts) || {};
  const aScripts = (afterFp.definitions && afterFp.definitions.npmScripts) || {};
  const allScripts = new Set([...Object.keys(bScripts), ...Object.keys(aScripts)]);
  for (const k of [...allScripts].sort()) {
    if (bScripts[k] !== aScripts[k]) {
      diffs.push(`package.json scripts.${k}: ${JSON.stringify(bScripts[k] ?? null)} -> ${JSON.stringify(aScripts[k] ?? null)}`);
    }
  }

  const bCfg = (beforeFp.definitions && beforeFp.definitions.runnerConfigs) || {};
  const aCfg = (afterFp.definitions && afterFp.definitions.runnerConfigs) || {};
  const allCfgs = new Set([...Object.keys(bCfg), ...Object.keys(aCfg)]);
  for (const k of [...allCfgs].sort()) {
    if (bCfg[k] !== aCfg[k]) {
      diffs.push(`测试配置文件变化：${k}`);
    }
  }

  const bLocks = (beforeFp.definitions && beforeFp.definitions.lockfiles) || {};
  const aLocks = (afterFp.definitions && afterFp.definitions.lockfiles) || {};
  const allLocks = new Set([...Object.keys(bLocks), ...Object.keys(aLocks)]);
  for (const k of [...allLocks].sort()) {
    if (bLocks[k] !== aLocks[k]) {
      diffs.push(`依赖锁文件变化：${k}`);
    }
  }

  if (diffs.length === 0) {
    diffs.push('测试命令或测试配置指纹发生变化');
  }
  return { changed: true, diffs };
}

function escapeSeatbeltString(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildSeatbeltProfile({ homeReal, tempCopyReal, fakeHomeReal, fakeTmpReal, extraReadSubpaths = [] }) {
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
  ];
  if (homeReal) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(homeReal)}"))`);
  }
  lines.push('(deny file-write*)');
  lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(tempCopyReal)}"))`);
  lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(fakeHomeReal)}"))`);
  lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(fakeTmpReal)}"))`);
  for (const p of extraReadSubpaths) {
    if (p) lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(p)}"))`);
  }
  lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(tempCopyReal)}"))`);
  lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(fakeHomeReal)}"))`);
  lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(fakeTmpReal)}"))`);
  lines.push('(allow file-write* (literal "/dev/null"))');
  return lines.join('\n') + '\n';
}

function truncateAndSanitizeOutput(raw) {
  const str = String(raw || '');
  const trimmed = str.length > MAX_OUTPUT_CHARS ? str.slice(0, MAX_OUTPUT_CHARS) + '\n…[输出已截断]' : str;
  // 按行脱敏，保留换行便于诊断
  return trimmed
    .split(/\r?\n/)
    .map((line) => {
      if (!line) return '';
      // 对疑似含 key/token/url 参数的行脱敏
      if (/(?:sk-|AIza|Bearer|Basic|api[_-]?key|token|secret|password|\?)/i.test(line)) {
        return sanitizeErrorDetail(line);
      }
      return line;
    })
    .join('\n');
}

// 构造过滤后的临时项目副本并计算原项目清单树哈希
function createFilteredProjectCopy(binding) {
  const listed = enumerateProjectFiles(binding, { includeProjectMd: false });
  if (!listed.ok) return listed;

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-test-'));
  const tempRootReal = fs.realpathSync(tempRoot);
  const copyDir = path.join(tempRootReal, 'work');
  const fakeHome = path.join(tempRootReal, 'home');
  const fakeTmp = path.join(tempRootReal, 'tmp');
  fs.mkdirSync(copyDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(fakeTmp, { recursive: true, mode: 0o700 });

  const entries = {};
  for (const f of listed.files) {
    const r = readSafeFile(binding, f.relPath, {
      maxBytes: 10 * 1024 * 1024,
      allowProjectMd: false,
      encoding: null,
    });
    if (!r.ok) continue;
    entries[f.relPath] = { mode: r.mode, sha256: r.sha256 };
    const dest = path.join(copyDir, f.relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, r.buffer, { mode: r.mode });
  }

  // 若项目存在已安装的 node_modules，以只读符号链接方式供副本复用，绝不联网安装
  let nodeModulesReal = null;
  const origNodeModules = path.join(binding.realPath, 'node_modules');
  try {
    const st = fs.lstatSync(origNodeModules);
    if (st.isDirectory()) {
      nodeModulesReal = fs.realpathSync(origNodeModules);
      fs.symlinkSync(nodeModulesReal, path.join(copyDir, 'node_modules'), 'dir');
    }
  } catch (_) {}

  // 若有 package.json 声明了依赖且有锁文件但缺 node_modules，给出提示（不自动联网安装）
  let missingDepsWarning = null;
  if (!nodeModulesReal) {
    const pkgRead = readSafeFile(binding, 'package.json', { allowProjectMd: false });
    if (pkgRead.ok) {
      try {
        const pkg = JSON.parse(pkgRead.content);
        const hasDeps =
          (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) ||
          (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0);
        if (hasDeps) {
          missingDepsWarning = '项目声明了 npm 依赖但缺少已安装的 node_modules（测试不会自动联网安装依赖）。';
        }
      } catch (_) {}
    }
  }

  return {
    ok: true,
    tempRootReal,
    copyDir,
    fakeHome,
    fakeTmp,
    nodeModulesReal,
    missingDepsWarning,
    treeHash: computeTreeHash(entries),
  };
}

function runSingleStep({
  step,
  copyDir,
  fakeHome,
  fakeTmp,
  sandboxProfilePath,
  timeoutMs,
  signal,
  spawnFn = spawn,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const resolvedBin = resolveExecutable(step.executable);
    if (!resolvedBin) {
      resolve({
        command: step.raw,
        executable: step.executable,
        argv: step.argv,
        passed: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: `找不到可执行程序：${step.executable}`,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
      });
      return;
    }

    if (signal && signal.aborted) {
      resolve({
        command: step.raw,
        executable: resolvedBin,
        argv: step.argv,
        passed: false,
        exitCode: null,
        signal: 'SIGTERM',
        timedOut: false,
        spawnError: '测试启动前已取消',
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
      });
      return;
    }

    const useSandbox = Boolean(sandboxProfilePath);
    const binToRun = useSandbox ? SANDBOX_EXEC_BIN : resolvedBin;
    const argsToRun = useSandbox ? ['-f', sandboxProfilePath, resolvedBin, ...step.argv] : step.argv;

    const cleanEnv = {
      PATH: buildTrustedPath(resolvedBin),
      HOME: fakeHome,
      TMPDIR: fakeTmp,
      TMP: fakeTmp,
      TEMP: fakeTmp,
      LANG: 'en_US.UTF-8',
      CI: '1',
      NO_UPDATE_NOTIFIER: '1',
      npm_config_offline: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_cache: path.join(fakeHome, '.npm-cache'),
    };

    let child;
    try {
      child = spawnFn(binToRun, argsToRun, {
        cwd: copyDir,
        env: cleanEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });
    } catch (err) {
      resolve({
        command: step.raw,
        executable: resolvedBin,
        argv: step.argv,
        passed: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: sanitizeErrorDetail(String((err && err.message) || err)),
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdout = '';
    let stderr = '';

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const stepResult = {
        command: step.raw,
        executable: resolvedBin,
        argv: step.argv,
        durationMs: Date.now() - startedAt,
        stdout: truncateAndSanitizeOutput(stdout),
        stderr: truncateAndSanitizeOutput(stderr),
        ...payload,
      };
      // R11-I5BF2：脱敏前的 TAP 原文只放在不可枚举属性里，只在内存里给宿主核对用例名；
      // 不进日志/卡面（JSON.stringify 看不到不可枚举属性），也不落盘。
      Object.defineProperty(stepResult, 'rawStdout', { value: stdout, enumerable: false, configurable: true });
      Object.defineProperty(stepResult, 'rawStderr', { value: stderr, enumerable: false, configurable: true });
      resolve(stepResult);
    };

    const timer = setTimeout(async () => {
      if (settled) return;
      timedOut = true;
      await killCliProcGroup(child, { graceMs: 1000, maxWaitMs: 3000 });
      finish({
        passed: false,
        exitCode: null,
        signal: 'SIGTERM',
        timedOut: true,
        spawnError: null,
      });
    }, timeoutMs);

    const onAbort = async () => {
      if (settled) return;
      aborted = true;
      await killCliProcGroup(child, { graceMs: 1000, maxWaitMs: 3000 });
      finish({
        passed: false,
        exitCode: null,
        signal: 'SIGTERM',
        timedOut: false,
        spawnError: '已停止测试进程',
      });
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => {
        if (stdout.length < MAX_OUTPUT_CHARS * 2) stdout += c;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => {
        if (stderr.length < MAX_OUTPUT_CHARS * 2) stderr += c;
      });
    }

    child.on('error', (err) => {
      finish({
        passed: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: sanitizeErrorDetail(String((err && err.message) || err)),
      });
    });

    child.on('close', async (code, sig) => {
      if (settled) return;
      await killCliProcGroup(child, { graceMs: 200, maxWaitMs: 800 });
      const passed = !timedOut && !aborted && code === 0 && !sig;
      finish({
        passed,
        exitCode: code,
        signal: sig || null,
        timedOut,
        spawnError: null,
      });
    });
  });
}

// 运行确认的测试命令，返回完整真实退出证据与副本/项目树哈希绑定结果。
async function runProjectTests(
  binding,
  commandInput,
  {
    timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
    signal = null,
    forceUnsandboxed = false,
    requireIsolation = false,
    spawnFn = spawn,
  } = {}
) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) {
    return { ok: false, ran: false, passed: false, error: reval.error, detail: reval.detail, steps: [] };
  }

  const parsed = parseTestCommand(commandInput);
  if (!parsed.ok) {
    return { ok: false, ran: false, passed: false, error: parsed.error, detail: parsed.detail, steps: [] };
  }

  const sbProbe = forceUnsandboxed
    ? { available: false, reason: '测试环境强制关闭 sandbox-exec' }
    : probeSandboxExec();

  if (!sbProbe.available && requireIsolation) {
    return {
      ok: false,
      ran: false,
      passed: false,
      unverified: true,
      isolated: false,
      isolationWarning: '测试未隔离',
      error: 'ISOLATION_UNAVAILABLE',
      detail: sbProbe.reason || '测试隔离不可用，状态为未验证。',
      steps: [],
    };
  }

  const copy = createFilteredProjectCopy(binding);
  if (!copy.ok) {
    return { ok: false, ran: false, passed: false, error: copy.error, detail: copy.detail, steps: [] };
  }

  let sandboxProfilePath = null;
  try {
    if (sbProbe.available) {
      let homeReal = os.homedir();
      try { homeReal = fs.realpathSync(homeReal); } catch (_) {}

      const extraRead = [];
      if (copy.nodeModulesReal) extraRead.push(copy.nodeModulesReal);
      extraRead.push(...collectHomeExeReadDirs(parsed.steps, homeReal));
      const profileText = buildSeatbeltProfile({
        homeReal,
        tempCopyReal: copy.copyDir,
        fakeHomeReal: copy.fakeHome,
        fakeTmpReal: copy.fakeTmp,
        extraReadSubpaths: extraRead,
      });
      sandboxProfilePath = path.join(copy.tempRootReal, 'test.sb');
      fs.writeFileSync(sandboxProfilePath, profileText, { mode: 0o600 });
    }

    const stepResults = [];
    let allPassed = true;
    const totalStart = Date.now();

    for (const step of parsed.steps) {
      const r = await runSingleStep({
        step,
        copyDir: copy.copyDir,
        fakeHome: copy.fakeHome,
        fakeTmp: copy.fakeTmp,
        sandboxProfilePath,
        timeoutMs,
        signal,
        spawnFn,
      });
      stepResults.push(r);
      if (!r.passed) {
        allPassed = false;
        break; // 多步测试任一步失败即中止，每步都必须成功
      }
    }

    // R11-I5B ①：后置树哈希取自执行副本——测试真正跑在 copyDir 上，
    // 发布树散列必须以这份副本为准，不能拿来源绑定重算（来源绑定可能被外部改动，
    // 那属于「测试期间真实项目被改」，要单独判，不能顶替执行副本的后置树）。
    const execPost = enumerateExecutionCopy(copy.copyDir);
    const postTreeHash = execPost.ok ? execPost.treeHash : copy.treeHash;
    const execTreeChanged = !execPost.ok || postTreeHash !== copy.treeHash;

    // 同时证明测试没改真实项目：来源绑定哈希必须仍等于执行副本的起始树。
    const sourceListed = enumerateProjectFiles(binding, { includeProjectMd: false });
    let sourceTreeHash = copy.treeHash;
    if (sourceListed.ok) {
      const postEntries = {};
      for (const f of sourceListed.files) {
        const r = readSafeFile(binding, f.relPath, { maxBytes: 10 * 1024 * 1024, allowProjectMd: false, encoding: null });
        if (r.ok) postEntries[f.relPath] = { mode: r.mode, sha256: r.sha256 };
      }
      sourceTreeHash = computeTreeHash(postEntries);
    }
    const sourceChangedDuringTest = sourceTreeHash !== copy.treeHash;
    const treeChangedDuringTest = execTreeChanged || sourceChangedDuringTest;
    if (treeChangedDuringTest) allPassed = false;

    const lastStep = stepResults[stepResults.length - 1] || null;
    return {
      ok: true,
      ran: true,
      passed: allPassed,
      exitCode: lastStep ? lastStep.exitCode : null,
      signal: lastStep ? lastStep.signal : null,
      timedOut: stepResults.some((s) => s.timedOut),
      durationMs: Date.now() - totalStart,
      isolated: sbProbe.available,
      isolationMode: sbProbe.available ? 'sandbox-exec' : 'filtered-copy-unsandboxed',
      isolationWarning: sbProbe.available ? null : '测试未隔离',
      missingDepsWarning: copy.missingDepsWarning,
      treeHash: copy.treeHash,
      postTreeHash,
      sourceTreeHash,
      execTreeChanged,
      sourceChangedDuringTest,
      treeChangedDuringTest,
      steps: stepResults,
    };
  } finally {
    try { fs.rmSync(copy.tempRootReal, { recursive: true, force: true }); } catch (_) {}
  }
}


/**
 * R11-I5B ①：执行副本（copyDir）的树散列。忽略宿主元数据与忽略目录，
 * 与 computeTreeHash/快照口径一致；副本里出现符号链接直接判不通过。
 */
const EXEC_COPY_IGNORED_DIRS = new Set(['.git', 'node_modules', '.my-agent']);

function enumerateExecutionCopy(dir) {
  const entries = {};
  let bad = null;
  const walk = (absolute, rel) => {
    if (bad) return;
    let list = [];
    try {
      list = fs.readdirSync(absolute, { withFileTypes: true });
    } catch (err) {
      bad = `EXEC_COPY_UNREADABLE:${(err && err.message) || String(err)}`;
      return;
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of list) {
      const name = ent.name;
      const childRel = rel ? `${rel}/${name}` : name;
      if (EXEC_COPY_IGNORED_DIRS.has(name)) continue;
      const abs = path.join(absolute, name);
      if (ent.isSymbolicLink()) { bad = `EXEC_COPY_SYMLINK:${childRel}`; return; }
      if (ent.isDirectory()) { walk(abs, childRel); continue; }
      if (!ent.isFile()) continue;
      try {
        const buf = fs.readFileSync(abs);
        const st = fs.statSync(abs);
        entries[childRel] = { mode: st.mode & 0o777, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
      } catch (err) {
        bad = `EXEC_COPY_UNREADABLE:${childRel}`;
        return;
      }
    }
  };
  walk(dir, '');
  if (bad) return { ok: false, error: bad };
  return { ok: true, treeHash: computeTreeHash(entries) };
}

// ---------------------------------------------------------------- 测试证据判定
//
// 发布闸门只认退出码，不信任何自述：部分执行（步骤数不足）、缺失步骤、非零退出、信号中止、
// 超时、测试后项目树变化、以及「旧树绿灯」都算不合格。requiredCases 用来挡「只跑了方便的用例」。
function evaluateTestEvidence(result, options = {}) {
  const {
    expectedTreeHash = null,
    requiredCases = [],
    executedCases = null,
    expectedSteps = null,
  } = options;
  const blockers = [];
  const add = (code, detail, extra = {}) => blockers.push({ code, detail, ...extra });

  if (!result || typeof result !== 'object') {
    add('TEST_EVIDENCE_MISSING', '没有测试执行结果。');
    return { releaseEligible: false, blockers };
  }

  if (result.ran !== true) add('TESTS_NOT_RUN', `测试没有真正执行：${result.error || result.detail || 'ran=false'}`);
  if (result.ok !== true) add('TESTS_FAILED', `测试执行失败：${result.error || result.detail || 'ok=false'}`);
  if (result.passed !== true) add('TESTS_FAILED', '测试未全部通过。');

  const steps = Array.isArray(result.steps) ? result.steps : [];
  if (steps.length === 0) add('TEST_STEPS_MISSING', '没有执行到任何测试步骤。');

  const planned = Number.isInteger(result.totalSteps)
    ? result.totalSteps
    : (Number.isInteger(result.plannedSteps) ? result.plannedSteps : (Number.isInteger(expectedSteps) ? expectedSteps : null));
  if (planned !== null && steps.length > 0 && steps.length !== planned) {
    add('TESTS_PARTIAL', `测试只执行了 ${steps.length}/${planned} 步，视为部分测试。`);
  }

  steps.forEach((step, index) => {
    if (!step || typeof step !== 'object') {
      add('TEST_STEP_NOT_PASSED', `第 ${index + 1} 步没有结果。`);
      return;
    }
    if (step.passed !== true) add('TEST_STEP_NOT_PASSED', `第 ${index + 1} 步未通过。`);
    if (Number.isInteger(step.exitCode) && step.exitCode !== 0) add('TEST_STEP_NONZERO_EXIT', `第 ${index + 1} 步退出码 ${step.exitCode}。`);
    if (step.signal) add('TEST_STEP_SIGNAL', `第 ${index + 1} 步被信号中止：${step.signal}`);
    if (step.timedOut === true) add('TEST_STEP_TIMEOUT', `第 ${index + 1} 步超时。`);
    if (step.spawnError) add('TEST_STEP_SPAWN_ERROR', `第 ${index + 1} 步无法启动：${step.spawnError}`);
  });

  if (Number.isInteger(result.exitCode) && result.exitCode !== 0) add('TEST_RUN_NONZERO_EXIT', `测试退出码 ${result.exitCode}。`);
  if (result.signal) add('TEST_RUN_SIGNAL', `测试被信号中止：${result.signal}`);
  if (result.timedOut === true) add('TEST_RUN_TIMEOUT', '测试超时。');
  if (result.treeChangedDuringTest === true) add('TREE_CHANGED_DURING_TEST', '测试期间项目树发生变化，结果不可信。');

  if (typeof expectedTreeHash === 'string' && expectedTreeHash) {
    if (result.treeHash !== expectedTreeHash) add('TEST_TREE_MISMATCH', '测试跑的不是当前冻结树（旧树绿灯无效）。');
    if (result.postTreeHash !== expectedTreeHash) add('POST_TEST_TREE_MISMATCH', '测试后项目树与冻结树不一致。');
  } else if (result.treeHash && result.postTreeHash && result.treeHash !== result.postTreeHash) {
    add('POST_TEST_TREE_MISMATCH', '测试前后项目树不一致。');
  }

  const executed = new Set(
    Array.isArray(executedCases)
      ? executedCases
      : (Array.isArray(result.executedCases) ? result.executedCases : [])
  );
  const missing = (Array.isArray(requiredCases) ? requiredCases : []).filter((item) => !executed.has(item));
  if (missing.length > 0) add('REQUIRED_CASES_MISSING', `缺失必须执行的测试用例：${missing.join(', ')}`, { missing });

  return { releaseEligible: blockers.length === 0, blockers };
}

module.exports = {
  SANDBOX_EXEC_BIN,
  DEFAULT_STEP_TIMEOUT_MS,
  probeSandboxExec,
  parseTestCommand,
  resolveExecutable,
  collectHomeExeReadDirs,
  discoverTestCandidates,
  computeTestConfigFingerprint,
  diffTestConfigFingerprint,
  buildSeatbeltProfile,
  runProjectTests,
  evaluateTestEvidence,
};
