'use strict';
// 工具箱路径与写入守卫：复用 project/files.js 的敏感文件名判定与路径包含检查，
// 确保所有文件输出严格限制在 sandboxDir（私有副本）内，绝不越界、绝不碰符号链接与 .env/.git。

const fs = require('node:fs');
const path = require('node:path');
const { classifySensitiveName, isSameOrSubpath } = require('../project/files');

function normalizeRelPath(raw) {
  return String(raw == null ? '' : raw).trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function isWithinAllowedScope(relPath, allowedPaths) {
  if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) return true;
  const target = normalizeRelPath(relPath);
  if (!target) return false;
  for (const rawAllowed of allowedPaths) {
    const allowed = normalizeRelPath(rawAllowed);
    if (!allowed) continue;
    if (allowed === '.' || allowed === '*') return true;
    if (allowed.endsWith('/')) {
      if (target.startsWith(allowed) || target === allowed.slice(0, -1)) return true;
    } else if (target === allowed || target.startsWith(allowed + '/')) {
      return true;
    }
  }
  return false;
}

/**
 * 校验并解析沙盒内路径。
 * @param {string} sandboxRealPath 必须是已存在的真实目录路径
 * @param {string} rawInput 目标相对路径或位于 sandboxRealPath 内的绝对路径
 * @param {{ allowMissingLeaf?: boolean, allowedExtensions?: string[] }} [opts]
 */
function resolveToolboxPath(sandboxRealPath, rawInput, { allowMissingLeaf = true, allowedExtensions = null } = {}) {
  if (typeof sandboxRealPath !== 'string' || !sandboxRealPath.trim()) {
    return { ok: false, code: 'INVALID_SANDBOX', detail: '缺少有效的输出根目录（sandboxDir）。' };
  }
  if (rawInput === undefined || rawInput === null || String(rawInput).trim() === '') {
    return { ok: false, code: 'INVALID_PATH', detail: '输出文件路径不能为空。' };
  }
  const raw = String(rawInput).trim();
  if (raw.includes('\0') || /[\r\n]/.test(raw)) {
    return { ok: false, code: 'INVALID_PATH', detail: '文件路径包含非法字符。' };
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(sandboxRealPath);
  } catch (err) {
    return { ok: false, code: 'INVALID_SANDBOX', detail: `输出根目录不可访问：${(err && err.message) || String(err)}` };
  }

  let rel = '';
  if (path.isAbsolute(raw)) {
    const resolved = path.resolve(raw);
    if (!isSameOrSubpath(resolved, realRoot)) {
      return { ok: false, code: 'OUTSIDE_ROOT', detail: '禁止访问私有副本目录之外的路径。' };
    }
    rel = path.relative(realRoot, resolved).replace(/\\/g, '/');
  } else {
    rel = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  }

  const segments = rel.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    return { ok: false, code: 'INVALID_PATH', detail: '文件路径不能为空或根目录本身。' };
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      return { ok: false, code: 'OUTSIDE_ROOT', detail: `路径不得包含相对跳转（${seg}）。` };
    }
    if (seg === '.git' || seg === '.my-agent') {
      return { ok: false, code: 'SENSITIVE_PATH', detail: `禁止访问受保护目录：${seg}` };
    }
    if (classifySensitiveName(seg)) {
      return { ok: false, code: 'SENSITIVE_PATH', detail: `禁止访问敏感文件：${seg}` };
    }
  }

  if (Array.isArray(allowedExtensions) && allowedExtensions.length > 0) {
    const ext = path.extname(segments[segments.length - 1]).toLowerCase();
    if (!allowedExtensions.includes(ext)) {
      return {
        ok: false,
        code: 'INVALID_EXTENSION',
        detail: `文件扩展名不受支持（${ext || '无'}），仅允许：${allowedExtensions.join('、')}`,
      };
    }
  }

  let cur = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        if (allowMissingLeaf) break;
        return { ok: false, code: 'NOT_FOUND', detail: `路径不存在：${segments.join('/')}` };
      }
      return { ok: false, code: 'IO_ERROR', detail: `无法检查路径：${(err && err.message) || String(err)}` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, code: 'SYMLINK_ESCAPE', detail: `拒绝通过符号链接访问：${segments.slice(0, i + 1).join('/')}` };
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return { ok: false, code: 'NOT_A_DIR', detail: `父路径不是目录：${segments.slice(0, i + 1).join('/')}` };
    }
    if (i === segments.length - 1 && st.isDirectory()) {
      return { ok: false, code: 'IS_A_DIR', detail: `目标路径是目录而非文件：${segments.join('/')}` };
    }
  }

  const finalAbs = path.join(realRoot, ...segments);
  if (!isSameOrSubpath(finalAbs, realRoot)) {
    return { ok: false, code: 'OUTSIDE_ROOT', detail: '目标路径越出私有副本目录。' };
  }
  return { ok: true, relPath: segments.join('/'), absPath: finalAbs };
}

function writeBinarySafely(absPath, buffer) {
  let existed = false;
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) {
      return { ok: false, code: 'SYMLINK_ESCAPE', detail: '禁止写入符号链接。' };
    }
    if (st.isDirectory()) {
      return { ok: false, code: 'IS_A_DIR', detail: '目标是目录，无法覆盖写入。' };
    }
    existed = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return { ok: false, code: 'IO_ERROR', detail: (err && err.message) || String(err) };
    }
  }
  fs.mkdirSync(path.dirname(absPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(absPath, buffer);
  return { ok: true, kind: existed ? 'updated' : 'created', bytes: buffer.length };
}

module.exports = {
  normalizeRelPath,
  isWithinAllowedScope,
  resolveToolboxPath,
  writeBinarySafely,
};
