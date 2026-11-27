// 工具层。模型不会自己读文件 —— 它只会「说」要读哪个文件。
// 真正动手的是这里，所以安全边界也全在这一个文件里。
//
// 三条规矩：
//   ① 只能读白名单目录里的东西（config.json 里配）
//   ② 只读，不写、不删、不执行
//   ③ 每次调用都往 logs/audit.jsonl 记一行，出事了能查

const fs = require('fs');
const path = require('path');
const {
  revalidateBinding,
  resolveSafePath,
  readSafeFile,
  classifySensitiveName,
  isSameOrSubpath,
} = require('./project/files');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const AUDIT_PATH = path.join(ROOT, 'logs', 'audit.jsonl');
// 项目自己的 .env 绝对路径：里面是各家的 key，无论如何都不许模型读到。
const ENV_PATH = path.join(ROOT, '.env');

const DEFAULT_CONFIG = {
  allowedDirs: ['~/Desktop', '~/Documents', '~/Downloads'],
  maxFileKB: 200,
};

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { ...DEFAULT_CONFIG, ...raw };
  } catch (_) {
    return DEFAULT_CONFIG;
  }
}

// ~ 这种东西只有 shell 认识，Node 不认，得自己展开
function expandHome(p) {
  if (p === '~') return process.env.HOME;
  if (p.startsWith('~/')) return path.join(process.env.HOME, p.slice(2));
  return p;
}

// 项目 .env 保护：无论怎么拼路径（..、符号链接、硬链接）都不能让模型读到 key。
function isProjectEnv(target) {
  // 原路径：展开 ~ 再归一化成绝对路径，不要求文件真的存在
  const abs = path.resolve(expandHome(target));
  if (abs === path.resolve(ENV_PATH)) return true;
  // realpath：文件存在时拿真实路径比，挡掉 .. 和符号链接
  try {
    if (fs.realpathSync(abs) === fs.realpathSync(ENV_PATH)) return true;
  } catch (_) {
    // .env 不存在（没配 key）时 realpath 会抛，忽略即可
  }
  // 硬链接：realpath 不同但指向同一份数据，比设备号 + inode
  try {
    const a = fs.statSync(abs);
    const b = fs.statSync(ENV_PATH);
    if (a.dev === b.dev && a.ino === b.ino) return true;
  } catch (_) {}
  return false;
}

// 白名单检查。关键点：要拿 realpath 比，不能比字符串 ——
// 否则 ~/Desktop/../.ssh/id_rsa 这种写法就绕过去了。
function checkAllowed(target) {
  const cfg = loadConfig();
  let real;
  try {
    real = fs.realpathSync(expandHome(target));
  } catch (e) {
    return { ok: false, reason: 'NOT_FOUND' };
  }

  const roots = cfg.allowedDirs.map((d) => {
    try {
      return fs.realpathSync(expandHome(d));
    } catch (_) {
      return null;
    }
  }).filter(Boolean);

  const inside = roots.some((r) => real === r || real.startsWith(r + path.sep));
  if (!inside) {
    return {
      ok: false,
      reason: 'OUT_OF_SCOPE',
      real,
      allowed: cfg.allowedDirs,
    };
  }
  return { ok: true, real, cfg };
}

function audit(entry) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true });
    fs.appendFileSync(AUDIT_PATH, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n');
  } catch (_) {
    // 审计写不进去不该让主流程崩，但也不算没事 —— 先吞掉
  }
}

// 二进制文件直接拒。判断方式简单粗暴：前 8KB 里有 0 字节就当二进制。
function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function listDir(args) {
  const target = args.path || '~/Desktop';
  const chk = checkAllowed(target);
  if (!chk.ok) return chk;

  const stat = fs.statSync(chk.real);
  if (!stat.isDirectory()) return { ok: false, reason: 'NOT_A_DIR', real: chk.real };

  const entries = fs.readdirSync(chk.real, { withFileTypes: true })
    .filter((d) => !d.name.startsWith('.')) // 隐藏文件不列，省得模型去翻 .ssh
    .map((d) => {
      let size = 0;
      try { size = fs.statSync(path.join(chk.real, d.name)).size; } catch (_) {}
      return { name: d.name, type: d.isDirectory() ? 'dir' : 'file', size };
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
    .slice(0, 200);

  return { ok: true, real: chk.real, entries };
}

function readFile(args) {
  const target = args.path;
  if (!target) return { ok: false, reason: 'NO_PATH' };

  // 最优先：项目 .env 是密钥文件，即使它躺在 ~/Desktop 里也不许读。
  if (isProjectEnv(target)) return { ok: false, reason: 'PROTECTED' };

  const chk = checkAllowed(target);
  if (!chk.ok) return chk;

  const stat = fs.statSync(chk.real);
  if (stat.isDirectory()) return { ok: false, reason: 'IS_A_DIR', real: chk.real };

  const limit = (chk.cfg.maxFileKB || 200) * 1024;
  const buf = fs.readFileSync(chk.real);
  const clipped = buf.length > limit;
  const slice = clipped ? buf.subarray(0, limit) : buf;

  if (looksBinary(slice)) {
    return { ok: false, reason: 'BINARY', real: chk.real, size: buf.length };
  }

  const text = slice.toString('utf8');
  return {
    ok: true,
    real: chk.real,
    size: buf.length,
    clipped,
    text: clipped ? text + `\n\n…（文件太大，只读了前 ${chk.cfg.maxFileKB}KB）` : text,
  };
}

// 给模型看的工具说明书。模型靠这段 JSON 知道「我能调什么、参数怎么填」。
const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出某个目录下的文件。只在用户提到看文件、找文件、桌面上有什么时用。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目录路径，可以用 ~ 开头，例如 ~/Desktop' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读一个文本文件的内容。路径必须在用户允许的目录里。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径，可以用 ~ 开头' },
        },
        required: ['path'],
      },
    },
  },
];

// 绑定项目群专用的只读文件工具：只允许读取绑定项目根目录内的安全路径，
// 不可使用闲聊的 Desktop/Documents/Downloads 白名单跨读其他项目或敏感文件。
function toProjectRelPath(binding, rawInput) {
  if (rawInput === undefined || rawInput === null || String(rawInput).trim() === '' || String(rawInput).trim() === '.') {
    return { ok: true, relPath: '' };
  }
  const s = String(rawInput).trim();
  const expanded = expandHome(s);
  if (path.isAbsolute(expanded)) {
    let bindingReal = binding.realPath;
    try { bindingReal = fs.realpathSync(binding.realPath); } catch (_) {}
    let abs = path.resolve(expanded);
    try { abs = fs.realpathSync(abs); } catch (_) {}
    if (!isSameOrSubpath(abs, bindingReal)) {
      return { ok: false, reason: 'OUT_OF_SCOPE', detail: '项目群仅允许读取当前绑定项目目录内的文件。' };
    }
    const rel = path.relative(bindingReal, abs).replace(/\\/g, '/');
    return { ok: true, relPath: rel === '.' ? '' : rel };
  }
  return { ok: true, relPath: s.replace(/\\/g, '/') };
}

function listProjectDir(binding, args) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return { ok: false, reason: 'OUT_OF_SCOPE', detail: reval.detail };
  const relRes = toProjectRelPath(binding, args && args.path);
  if (!relRes.ok) return relRes;
  const resolved = resolveSafePath(binding, relRes.relPath, {
    allowMissingLeaf: false,
    allowProjectMd: true,
    allowDirectory: true,
  });
  if (!resolved.ok) {
    const reason =
      resolved.error === 'OUTSIDE_PROJECT' ? 'OUT_OF_SCOPE'
        : resolved.error === 'SENSITIVE_PATH' ? 'PROTECTED'
          : resolved.error === 'NOT_FOUND' ? 'NOT_FOUND'
            : resolved.error;
    return { ok: false, reason, detail: resolved.detail };
  }
  if (!resolved.isDir) return { ok: false, reason: 'NOT_A_DIR', real: resolved.absPath };

  const entries = fs.readdirSync(resolved.absPath, { withFileTypes: true })
    .filter((d) => !d.name.startsWith('.') && !classifySensitiveName(d.name))
    .map((d) => {
      let size = 0;
      try { size = fs.statSync(path.join(resolved.absPath, d.name)).size; } catch (_) {}
      return { name: d.name, type: d.isDirectory() ? 'dir' : 'file', size };
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
    .slice(0, 200);
  return { ok: true, real: resolved.absPath, relPath: resolved.relPath, entries };
}

function readProjectFile(binding, args) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return { ok: false, reason: 'OUT_OF_SCOPE', detail: reval.detail };
  const target = args && args.path;
  if (!target) return { ok: false, reason: 'NO_PATH' };
  const relRes = toProjectRelPath(binding, target);
  if (!relRes.ok) return relRes;

  const cfg = loadConfig();
  const limit = (cfg.maxFileKB || 200) * 1024;
  const r = readSafeFile(binding, relRes.relPath, {
    maxBytes: limit + 1024 * 1024,
    allowProjectMd: true,
    encoding: null,
  });
  if (!r.ok) {
    const reason =
      r.error === 'OUTSIDE_PROJECT' ? 'OUT_OF_SCOPE'
        : r.error === 'SENSITIVE_PATH' ? 'PROTECTED'
          : r.error === 'IS_DIRECTORY' ? 'IS_A_DIR'
            : r.error;
    return { ok: false, reason, detail: r.detail };
  }
  const buf = r.buffer;
  const clipped = buf.length > limit;
  const slice = clipped ? buf.subarray(0, limit) : buf;
  if (looksBinary(slice)) {
    return { ok: false, reason: 'BINARY', real: path.join(binding.realPath, r.relPath), size: buf.length };
  }
  const text = slice.toString('utf8');
  return {
    ok: true,
    real: path.join(binding.realPath, r.relPath),
    relPath: r.relPath,
    size: buf.length,
    clipped,
    text: clipped ? text + `\n\n…（文件太大，只读了前 ${cfg.maxFileKB}KB）` : text,
  };
}

// 模型给的是名字 + 一段 JSON 字符串，这里翻译成真正的函数调用
async function runTool(name, args, options = {}) {
  const started = Date.now();
  let result;
  const binding = options && options.projectBinding ? options.projectBinding : null;

  if (binding) {
    if (name === 'list_dir') result = listProjectDir(binding, args || {});
    else if (name === 'read_file') result = readProjectFile(binding, args || {});
    else result = { ok: false, reason: 'UNKNOWN_TOOL', name };
  } else {
    if (name === 'list_dir') result = listDir(args || {});
    else if (name === 'read_file') result = readFile(args || {});
    else result = { ok: false, reason: 'UNKNOWN_TOOL', name };
  }

  audit({
    tool: name,
    args,
    scopedProject: binding ? binding.projectId : undefined,
    ok: Boolean(result.ok),
    reason: result.reason,
    real: result.real,
    ms: Date.now() - started,
  });

  return result;
}

function createProjectScopedRunTool(binding) {
  return (name, args) => runTool(name, args, { projectBinding: binding });
}

// 界面和日志里用的一句话摘要
function summarize(name, args, result) {
  if (!result.ok) {
    const map = {
      OUT_OF_SCOPE: '不在允许的目录里',
      NOT_FOUND: '路径不存在',
      BINARY: '这是二进制文件，读不了',
      IS_A_DIR: '这是个文件夹',
      NOT_A_DIR: '这不是文件夹',
      NO_PATH: '没给路径',
      PROTECTED: '这是密钥文件，不能读',
    };
    return `${name} 失败：${map[result.reason] || result.reason}`;
  }
  if (name === 'list_dir') return `看了 ${result.real}，${result.entries.length} 项`;
  const kb = (result.size / 1024).toFixed(1);
  return `读了 ${result.real}，${kb}KB`;
}

module.exports = { TOOL_DEFS, runTool, createProjectScopedRunTool, summarize, loadConfig };
