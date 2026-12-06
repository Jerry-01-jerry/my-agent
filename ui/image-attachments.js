'use strict';
// X5 ②：主群与成员私聊传图校验与项目附件落盘（PNG/JPG/WebP，单张 ≤5MB，最多 4 张）。
// 落盘路径：<projectRealPath>/.my-agent/attachments/（无项目目录时退回 userData/attachments/casual/），
// 返回本地绝对路径列表供项目经理/成员（以及 X4 ③ 写手图片入参）使用。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE = 4;
const ALLOWED_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
const ALLOWED_IMAGE_EXTS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp']);

function detectImageTypeFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: '.png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: '.webp' };
  }
  return null;
}

function sanitizeDisplayName(rawName, fallbackExt) {
  const base = path.basename(String(rawName || '').trim()).replace(/[\0\r\n/\\]/g, '_');
  if (base && base.length <= 120) return base;
  return `image${fallbackExt || '.png'}`;
}

function decodeBase64ImageInput(item) {
  if (!item || typeof item !== 'object') {
    return { ok: false, error: 'INVALID_IMAGE', detail: '图片数据格式不正确。' };
  }
  let rawB64 = '';
  if (typeof item.dataUrl === 'string' && item.dataUrl.trim()) {
    const m = item.dataUrl.trim().match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!m) {
      return { ok: false, error: 'UNSUPPORTED_IMAGE_FORMAT', detail: '只支持 PNG / JPG / WebP 图片。' };
    }
    const declaredMime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.includes(declaredMime)) {
      return { ok: false, error: 'UNSUPPORTED_IMAGE_FORMAT', detail: '只支持 PNG / JPG / WebP 图片。' };
    }
    rawB64 = m[2].replace(/\s+/g, '');
  } else if (typeof item.base64 === 'string' && item.base64.trim()) {
    rawB64 = item.base64.trim().replace(/\s+/g, '');
  } else {
    return { ok: false, error: 'EMPTY_IMAGE', detail: '图片内容为空。' };
  }

  // 解码前先粗估字节数，防止超大字符串撑爆内存
  const approxBytes = Math.floor((rawB64.length * 3) / 4);
  if (approxBytes > MAX_IMAGE_BYTES + 1024) {
    return { ok: false, error: 'IMAGE_TOO_LARGE', detail: '单张图片不能超过 5MB。' };
  }

  let buf;
  try {
    buf = Buffer.from(rawB64, 'base64');
  } catch (_) {
    return { ok: false, error: 'INVALID_IMAGE', detail: '图片数据解码失败。' };
  }
  if (!buf || buf.length === 0) {
    return { ok: false, error: 'EMPTY_IMAGE', detail: '图片内容为空。' };
  }
  if (buf.length > MAX_IMAGE_BYTES) {
    return { ok: false, error: 'IMAGE_TOO_LARGE', detail: '单张图片不能超过 5MB。' };
  }

  const detected = detectImageTypeFromBuffer(buf);
  if (!detected) {
    return { ok: false, error: 'UNSUPPORTED_IMAGE_FORMAT', detail: '只支持 PNG / JPG / WebP 图片。' };
  }
  return {
    ok: true,
    buffer: buf,
    mimeType: detected.mimeType,
    ext: detected.ext,
    size: buf.length,
    name: sanitizeDisplayName(item.name, detected.ext),
  };
}

function readImageFileAsAttachment(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, error: 'INVALID_PATH', detail: '图片路径无效。' };
  }
  const abs = path.resolve(filePath);
  const ext = path.extname(abs).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.includes(ext)) {
    return { ok: false, error: 'UNSUPPORTED_IMAGE_FORMAT', detail: '只支持 PNG / JPG / WebP 图片。' };
  }
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (_) {
    return { ok: false, error: 'NOT_FOUND', detail: '找不到选中的图片文件。' };
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    return { ok: false, error: 'INVALID_FILE', detail: '不支持读取非普通图片文件。' };
  }
  if (st.size <= 0) {
    return { ok: false, error: 'EMPTY_IMAGE', detail: '图片文件为空。' };
  }
  if (st.size > MAX_IMAGE_BYTES) {
    return { ok: false, error: 'IMAGE_TOO_LARGE', detail: `图片「${path.basename(abs)}」超过 5MB 限制。` };
  }
  const buf = fs.readFileSync(abs);
  const detected = detectImageTypeFromBuffer(buf);
  if (!detected) {
    return { ok: false, error: 'UNSUPPORTED_IMAGE_FORMAT', detail: `「${path.basename(abs)}」不是有效的 PNG / JPG / WebP 图片。` };
  }
  const b64 = buf.toString('base64');
  return {
    ok: true,
    name: sanitizeDisplayName(path.basename(abs), detected.ext),
    mimeType: detected.mimeType,
    ext: detected.ext,
    size: buf.length,
    dataUrl: `data:${detected.mimeType};base64,${b64}`,
  };
}

function resolveAttachmentsDir({ projectRealPath = '', fallbackDir = '', spaceId = 'casual' } = {}) {
  if (typeof projectRealPath === 'string' && projectRealPath.trim()) {
    return {
      dir: path.join(projectRealPath.trim(), '.my-agent', 'attachments'),
      relPrefix: '.my-agent/attachments',
    };
  }
  const safeSpace = String(spaceId || 'casual').replace(/[^A-Za-z0-9_.-]/g, '_') || 'casual';
  const base = typeof fallbackDir === 'string' && fallbackDir.trim() ? fallbackDir.trim() : process.cwd();
  return {
    dir: path.join(base, 'attachments', safeSpace),
    relPrefix: `attachments/${safeSpace}`,
  };
}

function saveImagesToAttachments({
  images = [],
  projectRealPath = '',
  fallbackDir = '',
  spaceId = 'casual',
  now = Date.now,
} = {}) {
  if (!Array.isArray(images) || images.length === 0) {
    return { ok: false, error: 'NO_IMAGES', detail: '没有要保存的图片。' };
  }
  if (images.length > MAX_IMAGES_PER_MESSAGE) {
    return {
      ok: false,
      error: 'TOO_MANY_IMAGES',
      detail: `每次最多附 ${MAX_IMAGES_PER_MESSAGE} 张图片。`,
    };
  }

  const decoded = [];
  for (const item of images) {
    const res = decodeBase64ImageInput(item);
    if (!res.ok) return res;
    decoded.push(res);
  }

  const { dir, relPrefix } = resolveAttachmentsDir({ projectRealPath, fallbackDir, spaceId });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const ts = typeof now === 'function' ? now() : Date.now();
  const saved = [];
  for (const img of decoded) {
    const id = `img-${ts.toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const fileName = `${id}${img.ext}`;
    const absPath = path.join(dir, fileName);
    fs.writeFileSync(absPath, img.buffer, { mode: 0o600 });
    saved.push({
      id,
      name: img.name,
      fileName,
      path: absPath,
      relPath: `${relPrefix}/${fileName}`,
      mimeType: img.mimeType,
      size: img.size,
      dataUrl: `data:${img.mimeType};base64,${img.buffer.toString('base64')}`,
    });
  }

  return {
    ok: true,
    attachmentsDir: dir,
    attachments: saved,
    paths: saved.map((s) => s.path),
  };
}

module.exports = {
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  ALLOWED_IMAGE_MIMES,
  ALLOWED_IMAGE_EXTS,
  detectImageTypeFromBuffer,
  decodeBase64ImageInput,
  readImageFileAsAttachment,
  resolveAttachmentsDir,
  saveImagesToAttachments,
};
