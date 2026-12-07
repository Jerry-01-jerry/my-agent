'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { inspectZip } = require('../toolbox/zip');
const { resolveToolboxPath } = require('../toolbox/path-guard');

const formats = {
  presentation: ['.pptx'],
  report: ['.docx', '.pdf', '.md'],
  image: ['.png', '.jpg', '.jpeg'],
};

function requestedDocument(words) {
  if (/\b(?:source code|code project|test script)\b|(?:编写|开发|修改|修复|交付|附上|附带|提供).{0,12}(?:源代码|代码项目|应用程序|生成脚本|测试脚本)|\.(?:cjs|mjs|js|ts|py)\b/i.test(words)) return null;
  const kind = /\bpptx?\b|演示文稿|幻灯片/i.test(words) ? 'presentation'
    : /\.(?:docx|pdf|md)\b|报告|文档/i.test(words) ? 'report'
    : /\.(?:png|jpe?g)\b|生成.{0,8}(?:图片|海报|插图)|(?:做|画|制作)(?:一张)?(?:图片|海报|插图)/i.test(words) ? 'image' : null;
  if (!kind) return null;
  const extensions = formats[kind].filter(ext => new RegExp('\\' + ext + '\\b', 'i').test(words));
  return { kind, extensions: extensions.length ? extensions : formats[kind],
    pages: kind === 'image' ? null : requestedPageCount(words) };
}

function requestedPageCount(words) {
  const matches = [...String(words || '').matchAll(/(?:\b(\d{1,3})|([一二两三四五六七八九十]))\s*(?:页(?!面)|张幻灯片|slides?\b|pages?\b)/gi)];
  if (!matches.length) return null;
  const [, digits, chinese] = matches.at(-1);
  return (digits ? Number(digits) : '一二三四五六七八九十'.indexOf(chinese === '两' ? '二' : chinese) + 1) || null;
}

function isDocumentPath(spec, file) {
  return spec.extensions.includes(path.extname(file).toLowerCase());
}

function textRuns(xml, tag) {
  return [...xml.matchAll(new RegExp('<' + tag + '(?: [^>]*)?>([^<]*)</' + tag + '>', 'g'))]
    .some(match => match[1].replace(/&#(?:x[\da-f]+|\d+);/gi, entity => {
      const raw = entity.slice(2, -1);
      const codePoint = raw[0].toLowerCase() === 'x' ? Number.parseInt(raw.slice(1), 16) : Number(raw);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '';
    }).trim());
}

function inspectDocument(file, bytes, pages) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.pptx' || ext === '.docx') {
    if (bytes.readUInt32LE(0) !== 0x04034b50) throw Error('文件格式不正确');
    const zip = inspectZip(bytes);
    if (!zip.ok || !zip.entries.has('[Content_Types].xml')) throw Error('文件无法打开');
    if (ext === '.docx') {
      if (!textRuns(zip.entries.get('word/document.xml')?.toString() || '', 'w:t')) throw Error('报告没有正文');
      return;
    }
    const manifest = zip.entries.get('ppt/presentation.xml')?.toString() || '';
    const count = (manifest.match(/<p:sldId(?=[\s/>])/g) || []).length;
    const slides = zip.names.filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    if (!count || count !== slides.length || new Set(slides).size !== count) throw Error('演示文稿结构不完整');
    if (pages && count !== pages) throw Error(`需要 ${pages} 页，实际有 ${count} 页`);
    for (const [index, slide] of slides.entries()) {
      if (!textRuns(zip.entries.get(slide).toString(), 'a:t')) throw Error(`第 ${index + 1} 页没有文字`);
    }
    return;
  }
  if (ext === '.pdf') {
    const body = bytes.toString('latin1');
    const count = (body.match(/\/Type\s*\/Page\b/g) || []).length;
    if (!body.startsWith('%PDF-') || !/%%EOF\s*$/.test(body) || !count) throw Error('PDF 无法打开');
    if (pages && count !== pages) throw Error(`需要 ${pages} 页，实际有 ${count} 页`);
    return;
  }
  if (ext === '.png') {
    if (bytes.length < 45 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
      || bytes.toString('ascii', 12, 16) !== 'IHDR' || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)
      || bytes.toString('ascii', -8, -4) !== 'IEND') throw Error('PNG 图片不完整');
    return;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) {
      throw Error('JPEG 图片不完整');
    }
    return;
  }
  if (!bytes.toString('utf8').trim()) throw Error('报告没有正文');
}

function verifyDocuments(binding, files, spec) {
  const steps = files.map(file => {
    try {
      const bytes = fs.readFileSync(path.join(binding.realPath, file));
      if (!bytes.length) throw Error('文件是空的');
      inspectDocument(file, bytes, spec.pages);
      return { exitCode: 0, stdout: file + ' 通过文件检查', stderr: '' };
    } catch (error) {
      const message = error instanceof RangeError ? '文件不完整' : error.message;
      return { exitCode: 1, stdout: '', stderr: file + '：' + message };
    }
  });
  if (!steps.length) steps.push({ exitCode: 1, stdout: '', stderr: '没有生成可交付的文件' });
  const passed = steps.every(step => step.exitCode === 0);
  return { ran: true, passed, exitCode: passed ? 0 : 1, steps, command: '内置文件检查' };
}

function reviewCopyPath(backupDir, runId, file, allowMissingLeaf = false) {
  if (!/^prun-[a-z0-9-]+$/.test(runId || '') || path.isAbsolute(file)) return null;
  const result = resolveToolboxPath(backupDir, `review-documents/${runId}/${file}`, {
    allowMissingLeaf, allowedExtensions: Object.values(formats).flat(),
  });
  return result.ok ? result.absPath : null;
}

function retainReviewDocuments(backupDir, runId, binding, files) {
  return files.filter(file => {
    const source = resolveToolboxPath(binding.realPath, file, { allowMissingLeaf: false });
    const destination = reviewCopyPath(backupDir, runId, file, true);
    if (!source.ok || !destination) return false;
    try {
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      fs.copyFileSync(source.absPath, destination, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(destination, 0o600);
      return true;
    } catch {
      return false;
    }
  });
}

function restoreReviewDocument(backupDir, runId, binding, file) {
  const source = reviewCopyPath(backupDir, runId, file);
  const destination = resolveToolboxPath(binding.realPath, file);
  if (!source || !destination.ok) return false;
  try {
    fs.mkdirSync(path.dirname(destination.absPath), { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, destination.absPath, fs.constants.COPYFILE_EXCL);
    return true;
  } catch {
    return false;
  }
}

module.exports = { isDocumentPath, requestedDocument, requestedPageCount, verifyDocuments, retainReviewDocuments, reviewCopyPath, restoreReviewDocument };
