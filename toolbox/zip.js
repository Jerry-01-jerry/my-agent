'use strict';
// 纯 Node.js 零依赖标准 ZIP 归档生成器与轻量结构校验器（供 .pptx / .docx 生成使用）。
// 遵循 PKWARE APPNOTE 6.3.x：UTF-8 文件名标志位（0x0800）、IEEE 802.3 CRC32、DeflateRaw 压缩。

const zlib = require('node:zlib');

// 预计算 IEEE 802.3 CRC32 查表
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  return { dosTime: dosTime & 0xffff, dosDate: dosDate & 0xffff };
}

function normalizeEntryName(name) {
  return String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 将条目数组打包为标准 ZIP Buffer。
 * @param {Array<{ name: string, data: Buffer|string, store?: boolean }>} entries
 * @param {{ date?: Date }} [options]
 * @returns {Buffer}
 */
function buildZip(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('ZIP 条目列表不能为空。');
  }
  const { dosTime, dosDate } = toDosTimeDate(options.date);
  const localParts = [];
  const centralParts = [];
  const seenNames = new Set();
  let offset = 0;

  for (const item of entries) {
    if (!item || typeof item.name !== 'string') {
      throw new Error('ZIP 条目缺少有效 name。');
    }
    const cleanName = normalizeEntryName(item.name);
    if (!cleanName) throw new Error('ZIP 条目路径不能为空。');
    if (seenNames.has(cleanName)) {
      throw new Error(`ZIP 条目路径重复：${cleanName}`);
    }
    seenNames.add(cleanName);

    const nameBuf = Buffer.from(cleanName, 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8');
    const checksum = crc32(rawBuf);

    let method = 8; // DEFLATE
    let payload = rawBuf;
    if (item.store || rawBuf.length === 0) {
      method = 0; // STORED
      payload = rawBuf;
    } else {
      const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
      if (deflated.length < rawBuf.length) {
        payload = deflated;
      } else {
        method = 0;
        payload = rawBuf;
      }
    }

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed: 2.0
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, payload);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(offset, 42); // relative offset of LFH

    centralParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * 轻量解析并校验 ZIP Buffer（验证签名、条目完整、CRC32 与解压）。
 * @param {Buffer} buf
 * @returns {{ ok: boolean, entries?: Map<string, Buffer>, names?: string[], error?: string }}
 */
function inspectZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    return { ok: false, error: 'ZIP 文件过小或不是 Buffer。' };
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return { ok: false, error: '找不到 ZIP EOCD 尾记录。' };

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) {
    return { ok: false, error: 'ZIP 中央目录越界。' };
  }

  const entries = new Map();
  const names = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      return { ok: false, error: `中央目录第 ${i} 项签名无效。` };
    }
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const lfhOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (lfhOffset + 30 > buf.length || buf.readUInt32LE(lfhOffset) !== 0x04034b50) {
      return { ok: false, error: `本地文件头签名无效：${name}` };
    }
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) {
      data = Buffer.from(compData);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compData);
      } catch (err) {
        return { ok: false, error: `解压失败（${name}）：${err.message}` };
      }
    } else {
      return { ok: false, error: `不支持的压缩方式（${method}）：${name}` };
    }
    if (data.length !== uncompSize) {
      return { ok: false, error: `解压长度不匹配：${name}` };
    }
    if (crc32(data) !== expectedCrc) {
      return { ok: false, error: `CRC32 校验失败：${name}` };
    }
    entries.set(name, data);
    names.push(name);
  }

  return { ok: true, entries, names };
}

module.exports = {
  crc32,
  buildZip,
  inspectZip,
};
