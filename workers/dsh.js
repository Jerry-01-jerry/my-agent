// DSH（DeepSeek Harness）备用写手可用性检测与参数草案（R7C-D D1）。
// 安全约束：
// - 本阶段【不启用写手资格】，dsh 仍留在 workers/index.js 的 UNINTEGRATED_WORKERS 中；
// - 绝不修改或删除用户现有的 ~/.local/node-global/bin/dsh 悬空符号链接；
// - 检测顺序：可信 PATH（含 ~/.local/node-global/bin）→ 应用包内真实路径；
// - 可用性检测在空临时目录 + 临时 DSH_HOME 下仅运行 `--version`，绝不读 $DSH_HOME/profiles 或任何凭据。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  DEFAULT_PROBE_TIMEOUT_MS,
  killCliProcGroup,
  buildCliReviewerEnv,
  createEmptyTempDir,
  cleanupTempDir,
} = require('./cli-review-common');

const ID = 'dsh';
const LABEL = 'DSH';
const BIN_NAME = 'dsh';
const VENDOR = 'deepseek';
const WRITER_ENABLED = false;

const APP_BUNDLE_DSH_PATH =
  '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';

// 会话级 --patch 草案禁用插件列表（不改用户 $DSH_HOME/profiles 全局配置）
const DRAFT_DISABLED_PLUGINS = Object.freeze([
  'mcp-resources',
  'tool-web',
  'web',
  'tool-bash',
  'tool-pwsh',
  'tool-jobs',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-agent-team',
  'tool-workflow',
  'session-telemetry-otel',
]);

// 写手参数草案元信息（仅供设计与后续真机验证，当前严禁接入写手派发）
const DSH_WRITER_DRAFT_SPEC = Object.freeze({
  id: ID,
  label: LABEL,
  vendor: VENDOR,
  writerEnabled: WRITER_ENABLED,
  baseCommand: ['--profile', 'headless', '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '-'],
  disabledPluginsViaPatch: DRAFT_DISABLED_PLUGINS,
  forbiddenReviewersWhenWriter: Object.freeze(['deepseek']),
  forbiddenCodeBuddyModelPrefixesWhenWriter: Object.freeze(['deepseek']),
  recommendedReviewerPoolWhenWriter: Object.freeze(['kimi', 'qoder', 'codebuddy', 'zhipu', 'kiro', 'copilot']),
  canAchieve: Object.freeze([
    '无交互 stdin 执行（dsh --profile headless -）与 JSONL 结构化输出（--json）',
    'workspace-write 将写入根约束为 spawn cwd（项目目录），且不传项目外 --add-dir',
    '可通过会话级 --patch <tmpOverlayYml> 禁用 MCP、联网、Shell、子代理与遥测，不改全局配置',
  ]),
  cannotAchieveYet: Object.freeze([
    '缺少类似 Codex permissions.<profile>.filesystem (:root=none) 的 OS 级只读白名单；tool-fs 是否拦截家目录/他项目读取尚未真机证明',
    'headless 默认模板禁用桌面账户/凭据插件；零密钥子进程 env 下的无头认证链路尚未核实',
    '无无副作用登录状态检查子命令，仅能探测二进制与 --version',
  ]),
});

// 仅构建参数草案供设计评审与单测校验，不执行写手任务；禁止 danger-full-access 与 --add-dir。
function buildDshWriterDraftArgv({
  patchPath = null,
  permissionMode = 'workspace-write',
  approvalPolicy = 'never',
} = {}) {
  if (permissionMode !== 'workspace-write' && permissionMode !== 'read-only') {
    throw new Error(`DSH 写手草案禁止使用不安全权限预设：${permissionMode}`);
  }
  if (approvalPolicy !== 'never' && approvalPolicy !== 'ask') {
    throw new Error(`DSH 写手草案审批策略非法：${approvalPolicy}`);
  }
  const argv = ['--profile', 'headless'];
  if (typeof patchPath === 'string' && patchPath.trim()) {
    argv.push('--patch', patchPath.trim());
  }
  argv.push(
    '--json',
    '--permission-mode',
    permissionMode,
    '--approval-policy',
    approvalPolicy,
    '-'
  );
  return argv;
}

// 检测路径条目是有效文件还是悬空符号链接（绝不修改或删除符号链接）。
function inspectBinaryCandidate(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { exists: false, isFile: false, isDanglingSymlink: false };
  }
  let lstat;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (_) {
    return { exists: false, isFile: false, isDanglingSymlink: false };
  }

  if (lstat.isSymbolicLink()) {
    try {
      const targetStat = fs.statSync(filePath);
      return {
        exists: true,
        isFile: targetStat.isFile(),
        isDanglingSymlink: false,
      };
    } catch (_) {
      return {
        exists: true,
        isFile: false,
        isDanglingSymlink: true,
      };
    }
  }

  return {
    exists: true,
    isFile: lstat.isFile(),
    isDanglingSymlink: false,
  };
}

// 按「可信 PATH（含 ~/.local/node-global/bin）→ 应用包内真实路径」顺序查找 dsh，识别悬空链接且不改链接。
function findDshBinary({
  envOverrideKey = 'DSH_CLI_BIN',
  pathDirs = null,
  appBundlePath = APP_BUNDLE_DSH_PATH,
} = {}) {
  let danglingSymlinkPath = null;

  if (envOverrideKey && typeof process.env[envOverrideKey] === 'string' && process.env[envOverrideKey].trim()) {
    const overridePath = process.env[envOverrideKey].trim();
    const info = inspectBinaryCandidate(overridePath);
    if (info.isFile) {
      return {
        bin: overridePath,
        source: 'override',
        danglingSymlink: false,
        danglingSymlinkPath: null,
      };
    }
    if (info.isDanglingSymlink) {
      danglingSymlinkPath = overridePath;
    } else {
      return {
        bin: null,
        source: null,
        danglingSymlink: false,
        danglingSymlinkPath: null,
      };
    }
  }

  const dirs = [];
  const seen = new Set();
  const addDir = (d) => {
    if (!d || typeof d !== 'string') return;
    const norm = path.resolve(d);
    if (seen.has(norm)) return;
    seen.add(norm);
    dirs.push(norm);
  };

  if (Array.isArray(pathDirs)) {
    for (const d of pathDirs) addDir(d);
  } else {
    for (const d of (process.env.PATH || '').split(path.delimiter)) addDir(d);
    const home = os.homedir();
    if (home) {
      addDir(path.join(home, '.local', 'node-global', 'bin'));
      addDir(path.join(home, '.local', 'bin'));
      addDir(path.join(home, '.npm-global', 'bin'));
      addDir(path.join(home, 'bin'));
    }
    addDir('/opt/homebrew/bin');
    addDir('/usr/local/bin');
    addDir('/usr/bin');
  }

  for (const dir of dirs) {
    const full = path.join(dir, BIN_NAME);
    const info = inspectBinaryCandidate(full);
    if (info.isFile) {
      return {
        bin: full,
        source: 'path',
        danglingSymlink: false,
        danglingSymlinkPath: null,
      };
    }
    if (info.isDanglingSymlink && !danglingSymlinkPath) {
      danglingSymlinkPath = full;
    }
  }

  if (typeof appBundlePath === 'string' && appBundlePath.trim()) {
    const info = inspectBinaryCandidate(appBundlePath.trim());
    if (info.isFile) {
      return {
        bin: appBundlePath.trim(),
        source: 'app_bundle',
        danglingSymlink: Boolean(danglingSymlinkPath),
        danglingSymlinkPath,
      };
    }
  }

  return {
    bin: null,
    source: null,
    danglingSymlink: Boolean(danglingSymlinkPath),
    danglingSymlinkPath,
  };
}

function getDshAvailability({
  binFinder = findDshBinary,
  spawnFn = spawn,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const found = typeof binFinder === 'function' ? binFinder() : null;
  if (!found || !found.bin) {
    const dangling = Boolean(found && found.danglingSymlink);
    return Promise.resolve({
      authKind: 'cli',
      available: false,
      error: dangling ? 'DANGLING_SYMLINK' : 'CLI_NOT_FOUND',
      statusText: dangling ? '链接失效（未找到应用）' : '未安装',
      danglingSymlink: dangling,
      source: null,
      writerEnabled: WRITER_ENABLED,
    });
  }

  let tmpDir = null;
  try {
    tmpDir = createEmptyTempDir('my-agent-dsh-probe-');
  } catch (_) {
    return Promise.resolve({
      authKind: 'cli',
      available: null,
      error: null,
      statusText: '状态未知',
      danglingSymlink: Boolean(found.danglingSymlink),
      source: found.source || null,
      writerEnabled: WRITER_ENABLED,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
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
      finish({
        authKind: 'cli',
        available: null,
        error: null,
        statusText: '状态未知',
        danglingSymlink: Boolean(found.danglingSymlink),
        source: found.source || null,
        writerEnabled: WRITER_ENABLED,
      });
    }, timeoutMs);

    try {
      child = spawnFn(found.bin, ['--version'], {
        cwd: tmpDir,
        // 使用隔离的空临时 DSH_HOME，确保不触碰用户 $DSH_HOME/profiles 或凭据
        env: buildCliReviewerEnv({
          binPath: found.bin,
          tmpDir,
          extraSafeEnv: { DSH_HOME: tmpDir },
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        finish({
          authKind: 'cli',
          available: false,
          error: 'CLI_NOT_FOUND',
          statusText: found.danglingSymlink ? '链接失效（未找到应用）' : '未安装',
          danglingSymlink: Boolean(found.danglingSymlink),
          source: null,
          writerEnabled: WRITER_ENABLED,
        });
      } else {
        finish({
          authKind: 'cli',
          available: null,
          error: null,
          statusText: '状态未知',
          danglingSymlink: Boolean(found.danglingSymlink),
          source: found.source || null,
          writerEnabled: WRITER_ENABLED,
        });
      }
      return;
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (stdout.length < 4096) stdout += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.on('data', () => {});
    }

    child.on('error', (err) => {
      if (err && err.code === 'ENOENT') {
        finish({
          authKind: 'cli',
          available: false,
          error: 'CLI_NOT_FOUND',
          statusText: found.danglingSymlink ? '链接失效（未找到应用）' : '未安装',
          danglingSymlink: Boolean(found.danglingSymlink),
          source: null,
          writerEnabled: WRITER_ENABLED,
        });
      } else {
        finish({
          authKind: 'cli',
          available: null,
          error: null,
          statusText: '状态未知',
          danglingSymlink: Boolean(found.danglingSymlink),
          source: found.source || null,
          writerEnabled: WRITER_ENABLED,
        });
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      const ver = stdout.trim().split(/\r?\n/)[0] || '';
      if (code === 0 && ver) {
        finish({
          authKind: 'cli',
          available: true,
          version: ver.slice(0, 64),
          statusText: found.danglingSymlink ? '链接失效，已用应用内路径' : '已就绪（未启用写手）',
          danglingSymlink: Boolean(found.danglingSymlink),
          source: found.source || null,
          writerEnabled: WRITER_ENABLED,
        });
      } else {
        finish({
          authKind: 'cli',
          available: null,
          error: null,
          statusText: '状态未知',
          danglingSymlink: Boolean(found.danglingSymlink),
          source: found.source || null,
          writerEnabled: WRITER_ENABLED,
        });
      }
    });
  });
}

// R11-HV2F2 ④：headless 预设把本地凭据插件（dsh-credentials-local）和账号插件都禁用了，
// 只从环境变量 DEEPSEEK_API_KEY 取模型凭据（见 `dsh --profile headless --dump-config`）。
// 拿不到就如实拒绝登记——不许先把工位派出去再失败。
function dshCredentialStatus({ env = process.env } = {}) {
  const key = env && typeof env.DEEPSEEK_API_KEY === 'string' ? env.DEEPSEEK_API_KEY.trim() : '';
  if (key) return { ok: true, source: 'DEEPSEEK_API_KEY' };
  return {
    ok: false,
    code: 'DSH_CREDENTIAL_MISSING',
    reason: 'MISSING_CREDENTIAL',
    detail: 'dsh headless 只认环境变量 DEEPSEEK_API_KEY（该预设禁用了本地凭据与账号插件），当前没有，'
      + '模型调用会以 MISSING_CREDENTIAL 退出。老板要做的：启动应用前设置 DEEPSEEK_API_KEY（或改用桌面端登录的 profile），再重启应用。',
  };
}

module.exports = {
  ID,
  LABEL,
  BIN_NAME,
  VENDOR,
  WRITER_ENABLED,
  APP_BUNDLE_DSH_PATH,
  DRAFT_DISABLED_PLUGINS,
  DSH_WRITER_DRAFT_SPEC,
  buildDshWriterDraftArgv,
  inspectBinaryCandidate,
  findDshBinary,
  getDshAvailability,
  dshCredentialStatus,
};
