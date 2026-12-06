'use strict';
// 标准 PDF 1.4 报告生成器（纯 Node.js 零外部依赖）。
// 采用 Type0 CIDFont（STSong-Light + UniGB-UTF16-H / Adobe-GB1-4）原生支持简体中文与英文混排，
// 兼容 macOS Preview、Chrome、Edge、Adobe Reader、WPS。
// 支持 D2 报告模板库（template 参数，省略时按内容自动选模）、自动目录（includeToc）、结语块（closing）、
// 封面标题块、摘要、多级标题（H1/H2/H3）、自动折行与分页、超长表格行防溢出缩字、列表、引用块、代码块、页眉与页码。

const path = require('node:path');
const { normalizeReportSpec, resolveReportTemplate } = require('./docx');
const { resolveToolboxPath, isWithinAllowedScope, writeBinarySafely } = require('./path-guard');

const PAGE_W = 595.28; // A4 width (pt)
const PAGE_H = 841.89; // A4 height (pt)
const MARGIN_L = 54;
const MARGIN_R = 54;
const MARGIN_T = 62;
const MARGIN_B = 58;
const CONTENT_W = PAGE_W - MARGIN_L - MARGIN_R;

function toUtf16BeHex(str) {
  const s = String(str == null ? '' : str);
  let hex = '';
  for (let i = 0; i < s.length; i += 1) {
    hex += s.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return `<${hex}>`;
}

function charWidthRatio(_ch) {
  // STSong-Light CIDFont 默认 /DW 1000，ASCII 与中文字符在 PDF 中均按 1.0em 排布
  return 1.02;
}

function wrapText(text, fontSize, maxWidth) {
  const paragraphs = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
  const lines = [];
  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let cur = '';
    let curW = 0;
    for (let i = 0; i < para.length; i += 1) {
      const ch = para[i];
      const w = charWidthRatio(ch) * fontSize;
      if (cur && curW + w > maxWidth) {
        lines.push(cur);
        cur = ch === ' ' ? '' : ch;
        curW = ch === ' ' ? 0 : w;
      } else {
        cur += ch;
        curW += w;
      }
    }
    if (cur) lines.push(cur);
  }
  return lines.length > 0 ? lines : [''];
}

function hexToRgbPdf(hex) {
  const clean = String(hex || '1E293B').replace(/^#/, '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)}`;
}

function buildPdfBuffer(spec = {}) {
  const norm = normalizeReportSpec(spec);
  if (norm.blocks.length === 0 && !norm.abstract) {
    throw new Error('报告内容不能为空，请提供 sections、markdown 或 abstract。');
  }

  const { template, autoSelected, selectionReason, theme } = resolveReportTemplate(spec, norm);

  const pages = [];
  let currentOps = [];
  let cursorY = PAGE_H - MARGIN_T;
  const maxBodyH = PAGE_H - MARGIN_T - MARGIN_B;

  const newPage = () => {
    if (currentOps.length > 0) pages.push(currentOps);
    currentOps = [];
    cursorY = PAGE_H - MARGIN_T;
  };

  const ensureSpace = (neededHeight) => {
    if (cursorY - neededHeight < MARGIN_B) {
      newPage();
    }
  };

  const drawRect = (x, yBottom, w, h, { fillHex = null, strokeHex = null, lineWidth = 0.6 } = {}) => {
    currentOps.push('q');
    if (fillHex) currentOps.push(`${hexToRgbPdf(fillHex)} rg`);
    if (strokeHex) {
      currentOps.push(`${hexToRgbPdf(strokeHex)} RG`);
      currentOps.push(`${lineWidth} w`);
    }
    const op = fillHex && strokeHex ? 'B' : fillHex ? 'f' : 'S';
    currentOps.push(`${x.toFixed(2)} ${yBottom.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${op}`);
    currentOps.push('Q');
  };

  const drawTextLine = (text, x, yBaseline, { fontSize = 10.5, colorHex = theme.text, bold = false } = {}) => {
    currentOps.push('BT');
    currentOps.push(`/F1 ${fontSize.toFixed(1)} Tf`);
    currentOps.push(`${hexToRgbPdf(colorHex)} rg`);
    if (bold) {
      currentOps.push(`${hexToRgbPdf(colorHex)} RG`);
      currentOps.push(`${(fontSize * 0.025).toFixed(2)} w`);
      currentOps.push('2 Tr');
    } else {
      currentOps.push('0 Tr');
    }
    currentOps.push(`1 0 0 1 ${x.toFixed(2)} ${yBaseline.toFixed(2)} Tm`);
    currentOps.push(`${toUtf16BeHex(text)} Tj`);
    currentOps.push('ET');
  };

  // ── 顶部主题装饰条 ──────────────────────────────────────────────────────
  drawRect(0, PAGE_H - 8, PAGE_W, 8, { fillHex: theme.primary });

  // ── 封面标题块 ──────────────────────────────────────────────────────────
  let titleFontSize = 20;
  let titleLines = wrapText(norm.title, titleFontSize, CONTENT_W);
  while (titleLines.length > 3 && titleFontSize > 14) {
    titleFontSize -= 2;
    titleLines = wrapText(norm.title, titleFontSize, CONTENT_W);
  }
  ensureSpace(titleLines.length * (titleFontSize + 6) + 50);
  for (const line of titleLines) {
    drawTextLine(line, MARGIN_L, cursorY - titleFontSize, { fontSize: titleFontSize, colorHex: theme.primary, bold: true });
    cursorY -= titleFontSize + 6;
  }
  drawRect(MARGIN_L, cursorY + 2, CONTENT_W, 2.5, { fillHex: theme.accent });
  cursorY -= 12;

  if (norm.subtitle) {
    const subLines = wrapText(norm.subtitle, 12, CONTENT_W);
    for (const line of subLines) {
      drawTextLine(line, MARGIN_L, cursorY - 12, { fontSize: 12, colorHex: theme.muted });
      cursorY -= 17;
    }
  }
  const metaLine = [
    norm.author ? `作者：${norm.author}` : '',
    norm.date ? `日期：${norm.date}` : '',
    `主题：${template.name}`,
  ]
    .filter(Boolean)
    .join('   |   ');
  if (metaLine) {
    drawTextLine(metaLine, MARGIN_L, cursorY - 10, { fontSize: 9.5, colorHex: theme.muted });
    cursorY -= 20;
  }

  if (norm.abstract) {
    const absLines = wrapText(`摘要：${norm.abstract}`, 10, CONTENT_W - 24);
    const boxH = absLines.length * 15 + 16;
    ensureSpace(Math.min(boxH + 12, maxBodyH));
    drawRect(MARGIN_L, cursorY - boxH, CONTENT_W, boxH, { fillHex: theme.lightBg });
    drawRect(MARGIN_L, cursorY - boxH, 3.5, boxH, { fillHex: theme.accent });
    let ty = cursorY - 16;
    for (const line of absLines) {
      drawTextLine(line, MARGIN_L + 14, ty, { fontSize: 10, colorHex: theme.text });
      ty -= 15;
    }
    cursorY -= boxH + 14;
  }

  // ── 可选自动目录 ────────────────────────────────────────────────────────
  if (norm.includeToc) {
    const tocHeadings = norm.blocks.filter((b) => b.type === 'heading' && (b.level || 1) <= 2);
    if (tocHeadings.length > 0) {
      const tocLines = tocHeadings.map((h, idx) =>
        (h.level === 2 ? `    · ${h.text}` : `${String(idx + 1).padStart(2, '0')}  ${h.text}`)
      );
      const boxH = tocLines.length * 15 + 28;
      ensureSpace(Math.min(boxH + 10, maxBodyH));
      drawRect(MARGIN_L, cursorY - boxH, CONTENT_W, boxH, { fillHex: theme.lightBg, strokeHex: theme.border, lineWidth: 0.5 });
      drawTextLine('目录', MARGIN_L + 12, cursorY - 16, { fontSize: 11, colorHex: theme.primary, bold: true });
      let ty = cursorY - 32;
      for (const tl of tocLines) {
        drawTextLine(tl, MARGIN_L + 12, ty, { fontSize: 9.5, colorHex: theme.secondary });
        ty -= 15;
      }
      cursorY -= boxH + 14;
    }
  }

  let numberedIndex = 0;

  // ── 正文内容块 ──────────────────────────────────────────────────────────
  for (const blk of norm.blocks) {
    if (blk.type !== 'numbered') numberedIndex = 0;

    if (blk.type === 'pageBreak') {
      newPage();
      continue;
    }

    if (blk.type === 'heading') {
      const level = blk.level || 1;
      const fontSize = level === 1 ? 14.5 : level === 2 ? 12.5 : 11;
      const colorHex = level === 1 ? theme.primary : level === 2 ? theme.secondary : theme.text;
      const lineH = fontSize + 6;
      const lines = wrapText(blk.text, fontSize, CONTENT_W);
      ensureSpace(lines.length * lineH + 22);
      cursorY -= level === 1 ? 10 : 6;
      if (level === 1) {
        drawRect(MARGIN_L, cursorY - fontSize - 2, 3.5, fontSize + 2, { fillHex: theme.accent });
      }
      for (const line of lines) {
        drawTextLine(line, MARGIN_L + (level === 1 ? 9 : 0), cursorY - fontSize, { fontSize, colorHex, bold: true });
        cursorY -= lineH;
      }
      cursorY -= 4;
    } else if (blk.type === 'paragraph') {
      const fontSize = 10.5;
      const lineH = 16;
      const lines = wrapText(blk.text, fontSize, CONTENT_W);
      for (const line of lines) {
        ensureSpace(lineH);
        drawTextLine(line, MARGIN_L, cursorY - fontSize, { fontSize, colorHex: theme.text });
        cursorY -= lineH;
      }
      cursorY -= 6;
    } else if (blk.type === 'bullet' || blk.type === 'numbered') {
      const fontSize = 10.5;
      const lineH = 15.5;
      if (blk.type === 'numbered') numberedIndex += 1;
      const lines = wrapText(blk.text, fontSize, CONTENT_W - 22);
      for (let i = 0; i < lines.length; i += 1) {
        ensureSpace(lineH);
        if (i === 0) {
          if (blk.type === 'numbered') {
            drawTextLine(`${numberedIndex}.`, MARGIN_L + 2, cursorY - fontSize, { fontSize, colorHex: theme.accent, bold: true });
          } else {
            drawRect(MARGIN_L + 5, cursorY - fontSize + 2.5, 4, 4, { fillHex: theme.accent });
          }
        }
        drawTextLine(lines[i], MARGIN_L + 20, cursorY - fontSize, { fontSize, colorHex: theme.text });
        cursorY -= lineH;
      }
      cursorY -= 3;
    } else if (blk.type === 'quote') {
      const fontSize = 10;
      const lineH = 15;
      const lines = wrapText(blk.text, fontSize, CONTENT_W - 24);
      const boxH = lines.length * lineH + 12;
      if (boxH <= maxBodyH) {
        ensureSpace(boxH + 8);
        drawRect(MARGIN_L, cursorY - boxH, CONTENT_W, boxH, { fillHex: theme.lightBg });
        drawRect(MARGIN_L, cursorY - boxH, 3, boxH, { fillHex: theme.accent });
        let ty = cursorY - 14;
        for (const line of lines) {
          drawTextLine(line, MARGIN_L + 14, ty, { fontSize, colorHex: theme.muted });
          ty -= lineH;
        }
        cursorY -= boxH + 8;
      } else {
        for (const line of lines) {
          ensureSpace(lineH);
          drawTextLine(line, MARGIN_L + 14, cursorY - fontSize, { fontSize, colorHex: theme.muted });
          cursorY -= lineH;
        }
        cursorY -= 8;
      }
    } else if (blk.type === 'code') {
      const fontSize = 9;
      const lineH = 13;
      const rawLines = String(blk.text || '').split(/\r?\n/);
      const wrapped = [];
      for (const rl of rawLines) wrapped.push(...wrapText(rl, fontSize, CONTENT_W - 20));
      const boxH = wrapped.length * lineH + 12;
      ensureSpace(Math.min(boxH + 8, maxBodyH));
      if (cursorY - boxH >= MARGIN_B) {
        drawRect(MARGIN_L, cursorY - boxH, CONTENT_W, boxH, { fillHex: theme.codeBg, strokeHex: theme.border });
        let ty = cursorY - 14;
        for (const line of wrapped) {
          drawTextLine(line, MARGIN_L + 10, ty, { fontSize, colorHex: theme.text });
          ty -= lineH;
        }
        cursorY -= boxH + 8;
      } else {
        for (const line of wrapped) {
          ensureSpace(lineH);
          drawTextLine(line, MARGIN_L + 10, cursorY - fontSize, { fontSize, colorHex: theme.text });
          cursorY -= lineH;
        }
        cursorY -= 8;
      }
    } else if (blk.type === 'table') {
      const headers = Array.isArray(blk.headers) ? blk.headers : [];
      const rows = Array.isArray(blk.rows) ? blk.rows : [];
      const colCount = Math.max(headers.length, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)), 1);
      const colW = CONTENT_W / colCount;

      const drawTableRow = (cells, isHeader, rowIdx) => {
        // 防溢出：超长单元格自动缩字（9.5pt -> 8.5pt -> 7.5pt）
        let fontSize = 9.5;
        let lineH = 13.5;
        let cellLines = [];
        let maxLines = 1;
        for (const trySize of [9.5, 8.5, 7.5]) {
          fontSize = trySize;
          lineH = trySize + 4;
          cellLines = [];
          maxLines = 1;
          for (let c = 0; c < colCount; c += 1) {
            const val = cells[c] !== undefined ? String(cells[c]) : '';
            const wrapped = wrapText(val, fontSize, Math.max(20, colW - 10));
            cellLines.push(wrapped);
            if (wrapped.length > maxLines) maxLines = wrapped.length;
          }
          if (maxLines * lineH + 10 <= maxBodyH * 0.65) break;
        }

        const rowH = Math.min(maxLines * lineH + 10, maxBodyH - 4);
        ensureSpace(rowH);
        const fillHex = isHeader ? theme.tableHeaderBg : (rowIdx % 2 === 1 ? theme.tableStripeBg : 'FFFFFF');
        const textHex = isHeader ? theme.tableHeaderText : theme.text;
        for (let c = 0; c < colCount; c += 1) {
          const cx = MARGIN_L + c * colW;
          drawRect(cx, cursorY - rowH, colW, rowH, { fillHex, strokeHex: theme.border, lineWidth: 0.5 });
          let ty = cursorY - (fontSize + 3.5);
          for (const line of cellLines[c]) {
            if (ty < cursorY - rowH + 3) break;
            drawTextLine(line, cx + 5, ty, { fontSize, colorHex: textHex, bold: isHeader });
            ty -= lineH;
          }
        }
        cursorY -= rowH;
      };

      if (headers.length > 0) drawTableRow(headers, true, 0);
      rows.forEach((r, idx) => drawTableRow(r, false, idx));
      cursorY -= 10;
    }
  }

  if (norm.closing) {
    const closeLines = wrapText(norm.closing, 9.5, CONTENT_W - 24);
    const boxH = closeLines.length * 14 + 14;
    ensureSpace(boxH + 12);
    cursorY -= 6;
    drawRect(MARGIN_L, cursorY - boxH, CONTENT_W, boxH, { fillHex: theme.lightBg });
    drawRect(MARGIN_L, cursorY - boxH, 3, boxH, { fillHex: theme.primary });
    let ty = cursorY - 15;
    for (const line of closeLines) {
      drawTextLine(line, MARGIN_L + 12, ty, { fontSize: 9.5, colorHex: theme.muted });
      ty -= 14;
    }
    cursorY -= boxH + 8;
  }

  if (currentOps.length > 0 || pages.length === 0) {
    pages.push(currentOps);
  }

  // 为每页添加页眉与页码
  const totalPages = pages.length;
  for (let p = 0; p < totalPages; p += 1) {
    const ops = pages[p];
    ops.push('BT', '/F1 8.5 Tf', `${hexToRgbPdf(theme.muted)} rg`, '0 Tr');
    ops.push(`1 0 0 1 ${MARGIN_L.toFixed(2)} ${(PAGE_H - 34).toFixed(2)} Tm`);
    ops.push(`${toUtf16BeHex(norm.title)} Tj`, 'ET');

    const footerStr = `第 ${p + 1} / ${totalPages} 页`;
    ops.push('BT', '/F1 8.5 Tf', `${hexToRgbPdf(theme.muted)} rg`, '0 Tr');
    ops.push(`1 0 0 1 ${(PAGE_W / 2 - 28).toFixed(2)} 30.00 Tm`);
    ops.push(`${toUtf16BeHex(footerStr)} Tj`, 'ET');
  }

  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  addObj('');
  addObj('');
  addObj('<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UTF16-H /DescendantFonts [4 0 R] >>');
  addObj('<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 5 0 R /DW 1000 >>');
  addObj('<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -250 1200 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>');

  const pageIds = [];
  for (const ops of pages) {
    const streamData = `${ops.join('\n')}\n`;
    const streamLen = Buffer.byteLength(streamData, 'utf8');
    const contentId = addObj(`<< /Length ${streamLen} >>\nstream\n${streamData}endstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
  let byteOffset = chunks[0].length;
  const offsets = [0];

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(byteOffset);
    const entry = Buffer.from(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`, 'utf8');
    chunks.push(entry);
    byteOffset += entry.length;
  }

  const xrefOffset = byteOffset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );
  chunks.push(Buffer.from(xrefLines.join(''), 'utf8'));

  return {
    buffer: Buffer.concat(chunks),
    title: norm.title,
    pageCount: totalPages,
    blockCount: norm.blocks.length,
    template: template.id,
    templateName: template.name,
    templateAutoSelected: autoSelected,
    selectionReason,
    templateSource: { ...template.source },
  };
}

function createPdfFile(spec = {}, options = {}) {
  const { sandboxDir = null, allowedPaths = [], readOnly = false } = options;
  if (readOnly) {
    return { ok: false, error: 'READ_ONLY_MODE', detail: '当前为只读模式，禁止生成 PDF 报告。' };
  }
  const rawPath = typeof spec.path === 'string' ? spec.path.trim() : '';
  if (!rawPath) {
    return { ok: false, error: 'INVALID_PATH', detail: '请提供输出路径（例如 report.pdf）。' };
  }
  const normalizedPath = rawPath.toLowerCase().endsWith('.pdf') ? rawPath : `${rawPath}.pdf`;

  let targetAbs;
  let targetRel;
  if (sandboxDir) {
    const resolved = resolveToolboxPath(sandboxDir, normalizedPath, {
      allowMissingLeaf: true,
      allowedExtensions: ['.pdf'],
    });
    if (!resolved.ok) return { ok: false, error: resolved.code, detail: resolved.detail };
    if (!isWithinAllowedScope(resolved.relPath, allowedPaths)) {
      return { ok: false, error: 'WRITE_NOT_APPROVED', detail: `路径 ${resolved.relPath} 超出批准写集范围。` };
    }
    targetAbs = resolved.absPath;
    targetRel = resolved.relPath;
  } else {
    targetAbs = path.resolve(normalizedPath);
    targetRel = normalizedPath;
  }

  let built;
  try {
    built = buildPdfBuffer(spec);
  } catch (err) {
    return { ok: false, error: 'INVALID_PDF_SPEC', detail: (err && err.message) || String(err) };
  }

  const writeRes = writeBinarySafely(targetAbs, built.buffer);
  if (!writeRes.ok) return { ok: false, error: writeRes.code, detail: writeRes.detail };

  return {
    ok: true,
    path: targetRel,
    absPath: targetAbs,
    kind: writeRes.kind,
    bytes: writeRes.bytes,
    title: built.title,
    pageCount: built.pageCount,
    blockCount: built.blockCount,
    template: built.template,
    templateName: built.templateName,
    templateAutoSelected: built.templateAutoSelected,
    templateSource: built.templateSource,
  };
}

module.exports = {
  toUtf16BeHex,
  wrapText,
  hexToRgbPdf,
  buildPdfBuffer,
  createPdfFile,
};
