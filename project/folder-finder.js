// 第七轮 B 步任务 1：主进程只读目录扫描 + 项目意图识别 + 负责人大脑推荐校验。
// 安全红线：
// - 扫描完全由主进程程序完成，只用 readdirSync/lstatSync/realpathSync，绝不 open/read 任何非目录文件内容；
// - 仅扫描 config.json allowedDirs 白名单（默认 ~/Desktop、~/Documents、~/Downloads），深度 <= 2，上限 200 条；
// - 跳过禁读清单（.ssh、.codex、.qoder-cn、.kimi-code、Library、钥匙串、node_modules、隐藏目录）、my-agent 自身及其祖先；
// - 绝不跟随符号链接（防止指出白名单或形成环）；
// - 含 .env / 密钥类文件的目录可列出并标「含敏感文件，不能在此执行」，二次校验硬性禁止被推荐。
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  APP_ROOT,
  CREDENTIAL_DIR_NAMES,
  classifySensitiveName,
  isSamePath,
  isSameOrSubpath,
} = require('./files');

const DEFAULT_ALLOWED_DIRS = ['~/Desktop', '~/Documents', '~/Downloads'];
const DEFAULT_MAX_DEPTH = 2;
const DEFAULT_MAX_ENTRIES = 200;
const MAX_SENSITIVE_CHECK_DEPTH = 2;

const FORBIDDEN_SCAN_DIR_NAMES = new Set([
  ...[...CREDENTIAL_DIR_NAMES].map((s) => s.toLowerCase()),
  '.kimi-code',
  'library',
  'keychains',
  '钥匙串',
  'node_modules',
  '.ds_store',
]);

const SENSITIVE_DIR_NOTE = '含敏感文件，不能在此执行';

function expandHomeDir(rawPath, homeDir = os.homedir()) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function toDisplayPath(absPath, homeDir = os.homedir()) {
  if (typeof absPath !== 'string' || !absPath) return '';
  let homeReal = homeDir;
  try {
    homeReal = fs.realpathSync(homeDir);
  } catch (_) {}
  if (homeReal && (absPath === homeReal || absPath.startsWith(homeReal + path.sep))) {
    return '~' + absPath.slice(homeReal.length);
  }
  if (homeDir && (absPath === homeDir || absPath.startsWith(homeDir + path.sep))) {
    return '~' + absPath.slice(homeDir.length);
  }
  return absPath;
}

function loadAllowedDirs(configPath = path.join(APP_ROOT, 'config.json')) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (raw && Array.isArray(raw.allowedDirs) && raw.allowedDirs.length > 0) {
      return raw.allowedDirs.filter((d) => typeof d === 'string' && d.trim());
    }
  } catch (_) {}
  return DEFAULT_ALLOWED_DIRS.slice();
}

// 判断闲聊负责人窗口输入是否属于「需要在本地项目文件夹执行」的项目类任务。
// 普通闲聊、查新闻、写孤立短代码片段、纯读单个文件、非代码文件/文档杂务、第三方设备故障咨询不触发扫描。
function isProjectWorkIntent(text) {
  if (typeof text !== 'string') return false;
  const s = text.trim();
  if (!s) return false;

  // 显式项目/仓库/工程/应用/网页/脚本/代码库等名词（含代码/函数/模块/接口/组件等代码实体词）
  const hasProjectNoun =
    /(项目|工程|仓库|代码库|文件夹|目录|应用|网站|网页|小程序|前端|后端|服务|脚本|程序|代码|函数|模块|接口|组件|\brepo\b|\bproject\b|\bcodebase\b|\bapp\b)/i.test(s);
  // 强项目名词：明确指向一个完整项目而非孤立代码片段
  const hasStrongProjectNoun =
    /(项目|工程|仓库|代码库|网站|网页|小程序|应用|前端|后端|服务|\brepo\b|\bproject\b|\bcodebase\b)/i.test(s);

  // 本地位置线索（桌面/文稿/下载）
  const hasLocalLocation =
    /(桌面上|桌面里|桌面那个|桌面的|文稿里|文稿中|文稿那个|文稿的|下载里|下载中|下载那个|下载的|~\/Desktop|~\/Documents|~\/Downloads|\bDesktop\b|\bDocuments\b|\bDownloads\b)/i.test(s);

  // 修改/修复/开发/测试/调试/重构等执行动作
  const hasWorkAction =
    /(修复|修好|修了|修一下|修\s*bug|改一下|修改|改动|改好|改完|重构|优化|完善|升级|调试|排查|跑通|加上|加一个|加个|新增|增加|添加|补上|补充|补测试|写测试|单元测试|单测|实现|开发|搭建|迁移|接入|清理|整理代码|\bfix\b|\bbug\b|\bdebug\b|\brefactor\b|报错|出错)/i.test(s);

  // 纯只读单文件请求（例如「读一下桌面上的 note.txt」「看一下桌面的文档」）不触发项目扫描
  const looksReadOnlyFile =
    /(读一下|看一下|帮我读|读取|读文件|打开看)/.test(s) && !hasWorkAction;
  if (looksReadOnlyFile) return false;

  // 纯联网查资料/新闻且不含项目改动动作
  const looksPureWeb =
    /(今天有什么|科技新闻|最新新闻|查一下天气|搜一下|查资料|公开资料)/.test(s) &&
    !hasProjectNoun &&
    !hasWorkAction;
  if (looksPureWeb) return false;

  // 孤立代码片段请求（「写个工具函数」「帮我优化这段代码」）：无本地位置、无强项目名词时不触发
  const looksInlineSnippet =
    !hasLocalLocation &&
    !hasStrongProjectNoun &&
    /(一个|个|一段|这段|这个|下面|以下)[^，。]{0,12}(函数|脚本|代码|片段|示例|组件)/.test(s);
  if (looksInlineSnippet) return false;

  const hasCodeContext =
    /(项目|工程|仓库|代码库|代码|bug|测试|脚本|程序|应用|网站|网页|接口|模块|组件|函数|\brepo\b|\bproject\b|\bcodebase\b)/i.test(s);

  // 非代码的文件/文件夹杂务（改名、清理、找照片等）不触发项目扫描
  const looksFileChore =
    /(改名|改个名字|重命名|清理|整理|删除|移除|移动|分类|归档|找一下|找到|定位)/.test(s) &&
    /(文件夹|目录|文件|安装包|照片|图片|视频|音乐)/.test(s) &&
    !hasCodeContext;
  if (looksFileChore) return false;

  // 文档/文字编辑（无代码上下文）不触发项目扫描
  const looksDocEdit = /(报告|文档|文章|简历|论文|措辞|文案|排版|笔记)/.test(s) && !hasCodeContext;
  if (looksDocEdit) return false;

  // 第三方设备/应用故障咨询（电脑卡、手机应用报错等，无自研上下文）不触发项目扫描
  const looksDeviceAdvice =
    /(电脑|手机|笔记本|平板|系统)/.test(s) &&
    /(慢|卡顿|卡|闪退|死机|发热|耗电|蓝屏|报错|出错)/.test(s) &&
    !/(开发|自己写|我写|我们|项目|代码|源码|仓库)/.test(s);
  if (looksDeviceAdvice) return false;

  // 明确要求找项目/找执行目录
  if (/(帮我|自己)?(找一下|找到|定位).*(项目|工程|仓库|代码库|文件夹|目录)/.test(s)) {
    return true;
  }

  // 排障动词 + 故障名词（「修复购物车的 bug」）：指向既有代码的修复，属项目工作；纯提问（怎么修）除外
  const hasDebugVerb = /(修复|修好|修一下|调试|排查|重构)/.test(s);
  const hasFaultNoun = /(\bbug\b|报错|出错|故障)/i.test(s);
  const looksHowToQuestion = /(怎么|如何|为什么)(修|修复|解决|处理|排查|调试|改)/.test(s);
  if (hasDebugVerb && hasFaultNoun && !looksHowToQuestion) return true;

  if (hasProjectNoun && hasWorkAction) return true;
  if (hasLocalLocation && hasWorkAction) return true;
  if (hasLocalLocation && hasProjectNoun) return true;

  return false;
}

function isForbiddenDirName(name) {
  if (!name || typeof name !== 'string') return true;
  if (name.startsWith('.')) return true; // 跳过全部隐藏目录（含各类点开头配置、凭证与版本控制目录）
  return FORBIDDEN_SCAN_DIR_NAMES.has(name.toLowerCase());
}

// 仅检查目录项名称来收集项目特征标记与敏感文件存在性（绝不 open/read 任何文件内容）。
function inspectCandidateDir(dirRealPath) {
  const markersSet = new Set();
  let hasSensitiveFiles = false;

  const inspectLevel = (absDir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (_) {
      return;
    }

    for (const ent of entries) {
      const name = ent.name;
      const lower = name.toLowerCase();

      // 1. 仅在候选目录顶层采集项目特征标记
      if (depth === 0) {
        if (lower === 'package.json') markersSet.add('package.json');
        else if (lower === '.git') markersSet.add('.git');
        else if (/^readme(\.[a-z0-9]+)?$/i.test(name)) markersSet.add('README');
        else if (lower === 'index.html') markersSet.add('index.html');
        else if (!ent.isDirectory() && lower.endsWith('.py')) markersSet.add('*.py');
      }

      // 2. 敏感文件/目录名检测（仅判名称，不打开、不读取内容）
      const sens = classifySensitiveName(name);
      if (
        (sens && sens !== 'git_metadata') ||
        lower === '.kimi-code' ||
        lower === 'keychains' ||
        name === '钥匙串'
      ) {
        hasSensitiveFiles = true;
      }

      // 3. 有限深度递归检测子目录内是否含敏感文件（仅目录名枚举，不跟符号链接，不进 node_modules/.git）
      if (
        !hasSensitiveFiles &&
        depth < MAX_SENSITIVE_CHECK_DEPTH &&
        !ent.isSymbolicLink() &&
        ent.isDirectory() &&
        !isForbiddenDirName(name)
      ) {
        inspectLevel(path.join(absDir, name), depth + 1);
      }
    }
  };

  inspectLevel(dirRealPath, 0);

  const markerOrder = ['package.json', '.git', 'README', '*.py', 'index.html'];
  const markers = markerOrder.filter((m) => markersSet.has(m));
  return {
    markers,
    hasSensitiveFiles,
    sensitiveNote: hasSensitiveFiles ? SENSITIVE_DIR_NOTE : null,
  };
}

function formatMtime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  try {
    const d = new Date(ms);
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${y}-${mo}-${da} ${hh}:${mm}`;
  } catch (_) {
    return '';
  }
}

// 主进程目录扫描：只看白名单根目录（深度 <= 2，上限 200 条），只收集元数据，绝不读文件内容。
function scanCandidateFolders(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const appRootRaw = opts.appRoot || APP_ROOT;
  let appRootReal = path.resolve(appRootRaw);
  try {
    appRootReal = fs.realpathSync(appRootRaw);
  } catch (_) {}

  const maxDepth =
    typeof opts.maxDepth === 'number' && Number.isInteger(opts.maxDepth) && opts.maxDepth >= 1
      ? Math.min(opts.maxDepth, 2)
      : DEFAULT_MAX_DEPTH;
  const maxEntries =
    typeof opts.maxEntries === 'number' && Number.isInteger(opts.maxEntries) && opts.maxEntries >= 1
      ? Math.min(opts.maxEntries, DEFAULT_MAX_ENTRIES)
      : DEFAULT_MAX_ENTRIES;

  const rawAllowed = Array.isArray(opts.allowedDirs)
    ? opts.allowedDirs
    : loadAllowedDirs(opts.configPath);

  const allowedRootsReal = [];
  const seenRootReal = new Set();
  for (const raw of rawAllowed) {
    const expanded = expandHomeDir(raw, homeDir);
    if (!expanded) continue;
    let real;
    try {
      real = fs.realpathSync(expanded);
      const st = fs.lstatSync(real);
      if (!st.isDirectory()) continue;
    } catch (_) {
      continue;
    }
    const key = process.platform === 'darwin' ? real.toLowerCase() : real;
    if (seenRootReal.has(key)) continue;
    seenRootReal.add(key);
    allowedRootsReal.push(real);
  }

  const isStrictlyInsideAllowedRoot = (targetReal) =>
    allowedRootsReal.some(
      (rootReal) => isSameOrSubpath(targetReal, rootReal) && !isSamePath(targetReal, rootReal)
    );

  const rawCandidates = [];
  const seenDevIno = new Set();
  const queue = allowedRootsReal.map((dir) => ({ dir, depth: 0 }));
  let truncated = false;

  while (queue.length > 0) {
    if (rawCandidates.length >= maxEntries) {
      truncated = true;
      break;
    }
    const { dir, depth } = queue.shift();
    if (depth >= maxDepth) continue;

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const ent of entries) {
      if (rawCandidates.length >= maxEntries) {
        truncated = true;
        break;
      }

      // 跳过符号链接：绝不跟随，防止符号链接指向白名单外目录或形成目录环
      if (ent.isSymbolicLink()) continue;
      if (!ent.isDirectory()) continue;
      if (isForbiddenDirName(ent.name)) continue;

      const absChild = path.join(dir, ent.name);
      let lst;
      try {
        lst = fs.lstatSync(absChild);
      } catch (_) {
        continue;
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;

      let childReal;
      try {
        childReal = fs.realpathSync(absChild);
      } catch (_) {
        continue;
      }

      // 再次验证真实路径严格位于白名单根目录内
      if (!isStrictlyInsideAllowedRoot(childReal)) continue;

      // 跳过 my-agent 自身及其子目录与祖先目录
      if (isSameOrSubpath(childReal, appRootReal) || isSameOrSubpath(appRootReal, childReal)) {
        continue;
      }

      const devInoKey = `${lst.dev}:${lst.ino}`;
      if (seenDevIno.has(devInoKey)) continue;
      seenDevIno.add(devInoKey);

      const inspected = inspectCandidateDir(childReal);
      const nextDepth = depth + 1;

      rawCandidates.push({
        name: ent.name,
        displayPath: toDisplayPath(childReal, homeDir),
        realPath: childReal,
        depth: nextDepth,
        mtimeMs: Math.floor(lst.mtimeMs || 0),
        mtimeText: formatMtime(lst.mtimeMs),
        markers: inspected.markers,
        hasSensitiveFiles: inspected.hasSensitiveFiles,
        sensitiveNote: inspected.sensitiveNote,
      });

      if (nextDepth < maxDepth) {
        queue.push({ dir: childReal, depth: nextDepth });
      }
    }
  }

  // 按最近修改时间倒序排列，便于负责人优先看到近期活跃项目
  rawCandidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.displayPath < b.displayPath ? -1 : a.displayPath > b.displayPath ? 1 : 0));

  const candidates = rawCandidates.map((item, idx) => ({
    id: `cand-${idx + 1}`,
    ...item,
  }));

  return {
    ok: true,
    scannedRoots: allowedRootsReal.map((r) => toDisplayPath(r, homeDir)),
    totalCount: candidates.length,
    truncated,
    candidates,
  };
}

function buildFolderMatchMessages(goal, candidates = []) {
  const sys = [
    '你是多 AI 团队的项目技术负责人。用户发来一个可能需要在本地某个项目文件夹执行的任务。',
    '主进程程序已经只读扫描了用户允许目录（深度 ≤ 2）的文件夹名单（不含任何文件内容）。',
    '你的唯一任务：根据「用户目标」与下方「候选文件夹名单」，选出最可能对应的 1 个建议文件夹 + 最多 2 个备选文件夹，并各给一句简短中文理由。',
    '硬性规则：',
    '1. 只能从下方名单中选择 id，绝不能编造路径或推荐名单以外的目录。',
    '2. 任何标有「含敏感文件，不能在此执行」的目录，严禁作为建议或备选推荐。',
    '3. 如果名单里没有看起来匹配的可用项目文件夹，请输出 found=false 并说明「没找到」。',
    '4. 不要调用任何工具，不要试图访问文件系统，不要联网，只输出一个严格 JSON 对象（不要前后附加解释）：',
    '{"found":true,"primary":{"id":"cand-1","reason":"一句简短中文理由"},"alternatives":[{"id":"cand-2","reason":"一句简短中文理由"}],"message":"简短说明"}',
    '或未找到时：',
    '{"found":false,"primary":null,"alternatives":[],"message":"没找到匹配的项目文件夹"}',
  ].join('\n');

  const lines = candidates.map((c) => {
    const markerStr = c.markers && c.markers.length > 0 ? c.markers.join(',') : '无明显项目标记';
    const sensStr = c.hasSensitiveFiles ? ` | [${SENSITIVE_DIR_NOTE}]` : '';
    return `- ${c.id} | ${c.displayPath} | 修改时间:${c.mtimeText || '未知'} | 特征:[${markerStr}]${sensStr}`;
  });

  const user = [
    `用户目标：${String(goal || '').trim()}`,
    '',
    `候选文件夹名单（共 ${candidates.length} 条，仅目录元数据，无文件内容）：`,
    lines.length > 0 ? lines.join('\n') : '（空）',
  ].join('\n');

  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

function parseStrictJsonObject(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'INVALID_JSON', detail: '模型输出不是文本。' };
  const s = raw.trim();
  if (!s) return { ok: false, error: 'INVALID_JSON', detail: '模型输出为空。' };
  let cand = s;
  if (s.startsWith('```')) {
    const m = s.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
    if (!m) return { ok: false, error: 'INVALID_JSON', detail: 'JSON 代码块格式不合法。' };
    cand = m[1].trim();
  }
  try {
    const obj = JSON.parse(cand);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { ok: false, error: 'INVALID_JSON', detail: '顶层必须是 JSON 对象。' };
    }
    return { ok: true, value: obj };
  } catch (err) {
    return { ok: false, error: 'INVALID_JSON', detail: 'JSON 解析失败：' + (err && err.message ? err.message : '语法错误') };
  }
}

function toPublicCandidate(cand, reason = '') {
  return {
    candidateId: cand.id,
    name: cand.name,
    displayPath: cand.displayPath,
    mtimeText: cand.mtimeText || '',
    markers: Array.isArray(cand.markers) ? cand.markers.slice() : [],
    reason: String(reason || '').trim().slice(0, 160) || '与任务目标较为匹配',
  };
}

// 二次程序校验模型推荐结果：严格按名单白名单过滤、强制剔除敏感目录、去重、限制 1 建议 + <=2 备选。
function parseAndValidateFolderRecommendation(rawText, candidates = []) {
  const parsed = parseStrictJsonObject(rawText);
  if (!parsed.ok) {
    return {
      ok: true,
      found: false,
      primary: null,
      alternatives: [],
      message: '没找到匹配的项目文件夹（负责人未能解析推荐结果），请手动选择。',
      parseError: parsed.detail,
    };
  }

  const obj = parsed.value;
  const byId = new Map();
  const byDisplay = new Map();
  for (const c of candidates) {
    if (!c || !c.id) continue;
    byId.set(c.id, c);
    if (c.displayPath) byDisplay.set(c.displayPath, c);
  }

  const seenIds = new Set();
  const resolveEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
    const rawPath = typeof entry.displayPath === 'string' ? entry.displayPath.trim() : '';
    const cand = (rawId && byId.get(rawId)) || (rawPath && byDisplay.get(rawPath)) || null;
    if (!cand) return null;
    // 硬性规则：含敏感文件的目录绝不得被推荐
    if (cand.hasSensitiveFiles) return null;
    if (seenIds.has(cand.id)) return null;
    seenIds.add(cand.id);
    return toPublicCandidate(cand, entry.reason);
  };

  if (obj.found === false) {
    return {
      ok: true,
      found: false,
      primary: null,
      alternatives: [],
      message: (typeof obj.message === 'string' && obj.message.trim()) || '没找到匹配的项目文件夹，请手动选择。',
    };
  }

  let primary = resolveEntry(obj.primary);
  const alternatives = [];
  const rawAlts = Array.isArray(obj.alternatives) ? obj.alternatives : [];
  for (const item of rawAlts) {
    const resolved = resolveEntry(item);
    if (!resolved) continue;
    if (!primary) {
      primary = resolved;
    } else if (alternatives.length < 2) {
      alternatives.push(resolved);
    }
  }

  if (!primary) {
    return {
      ok: true,
      found: false,
      primary: null,
      alternatives: [],
      message:
        (typeof obj.message === 'string' && obj.message.trim()) ||
        '没找到匹配且不含敏感文件的项目文件夹，请手动选择。',
    };
  }

  return {
    ok: true,
    found: true,
    primary,
    alternatives,
    message: (typeof obj.message === 'string' && obj.message.trim()) || '',
  };
}

module.exports = {
  DEFAULT_ALLOWED_DIRS,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_ENTRIES,
  FORBIDDEN_SCAN_DIR_NAMES,
  SENSITIVE_DIR_NOTE,
  expandHomeDir,
  toDisplayPath,
  loadAllowedDirs,
  isProjectWorkIntent,
  isForbiddenDirName,
  inspectCandidateDir,
  scanCandidateFolders,
  buildFolderMatchMessages,
  parseAndValidateFolderRecommendation,
};
