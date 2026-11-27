// 密钥读取：只在这里碰环境变量和 .env。
// 规则（见 docs/architecture.md §5）：
//   ① 环境变量优先；  ② 项目根目录 .env 兜底；  ③ 每次调用都重读，不缓存，
//      这样用户补写 .env 后点「重新检查」能立刻生效，不用重启。
const fs = require('fs');
const path = require('path');
const util = require('util');

// 项目根目录 = providers 的上一级。用绝对路径定位，避免「从哪启动」影响结果。
const PROJECT_ROOT = path.join(__dirname, '..');
const ENV_PATH = path.join(PROJECT_ROOT, '.env');

// 解析 .env 成 { KEY: value }。优先用 Node 自带的 util.parseEnv（支持引号、
// 空行、注释、转义），老版本没有就退化成正则。这里跑的是 Node 24，用前者。
function parseEnvFile(text) {
  if (typeof util.parseEnv === 'function') {
    try {
      return util.parseEnv(text);
    } catch (_) {
      // 极少数格式 parseEnv 会抛错，落到正则兜底
    }
  }

  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    // 去掉首尾成对的引号
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

// 读整个 .env 的内容并解析。读不到就返回空对象（没有 .env 是正常情况）。
function readEnvFile() {
  try {
    return parseEnvFile(fs.readFileSync(ENV_PATH, 'utf8'));
  } catch (_) {
    return {};
  }
}

// 取某个 key 的值：环境变量 > .env。永远返回字符串（没有就是空串），
// 不抛异常 —— 调用方只关心「有没有、是不是空」。
function get(envName) {
  const fromProc = process.env[envName];
  if (fromProc && fromProc.trim()) return fromProc.trim();

  const fromFile = readEnvFile()[envName];
  if (fromFile && fromFile.trim()) return fromFile.trim();
  return '';
}

function hasKey(envName) {
  return Boolean(get(envName));
}

module.exports = { get, hasKey, ENV_PATH, PROJECT_ROOT };
