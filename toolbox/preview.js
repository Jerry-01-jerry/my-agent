'use strict';
// D2 PPT 模板视觉预览渲染器（纯 Node.js 零外部依赖）：
// 将 buildPptxBuffer 解析后的 16:9 幻灯片（含真实配色主题、防溢出缩字与分页结果）
// 渲染为 2×3 缩略图拼版 PDF（A4 横向 841.89×595.28pt），配合 macOS sips 转为高清 PNG 存入 docs/d2-assets/。

const { toUtf16BeHex, wrapText, hexToRgbPdf } = require('./pdf');
const { buildPptxBuffer } = require('./pptx');

function buildPptxContactSheetPdf(spec = {}) {
  const built = buildPptxBuffer(spec);
  const { expandedSlides, resolvedTheme: theme, template, templateName, templateSource, deckMeta } = built;

  const PAGE_W = 841.89; // A4 landscape
  const PAGE_H = 595.28;
  const ops = [];

  const drawRect = (x, y, w, h, { fillHex = null, strokeHex = null, lineWidth = 0.6 } = {}) => {
    ops.push('q');
    if (fillHex) ops.push(`${hexToRgbPdf(fillHex)} rg`);
    if (strokeHex) {
      ops.push(`${hexToRgbPdf(strokeHex)} RG`);
      ops.push(`${lineWidth} w`);
    }
    const op = fillHex && strokeHex ? 'B' : fillHex ? 'f' : 'S';
    ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${op}`);
    ops.push('Q');
  };

  const drawText = (text, x, y, { fontSize = 8, colorHex = '1E293B', bold = false } = {}) => {
    ops.push('BT');
    ops.push(`/F1 ${fontSize.toFixed(1)} Tf`);
    ops.push(`${hexToRgbPdf(colorHex)} rg`);
    if (bold) {
      ops.push(`${hexToRgbPdf(colorHex)} RG`);
      ops.push(`${(fontSize * 0.025).toFixed(2)} w`);
      ops.push('2 Tr');
    } else {
      ops.push('0 Tr');
    }
    ops.push(`1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm`);
    ops.push(`${toUtf16BeHex(text)} Tj`);
    ops.push('ET');
  };

  // 页面背景与顶栏
  drawRect(0, 0, PAGE_W, PAGE_H, { fillHex: 'F1F5F9' });
  drawRect(0, PAGE_H - 52, PAGE_W, 52, { fillHex: '0F172A' });
  drawText(`PPT 模板预览：${templateName}（${template}）`, 24, PAGE_H - 24, { fontSize: 12.5, colorHex: 'FFFFFF', bold: true });
  drawText(
    `出处：${templateSource.repo}  |  许可：${templateSource.license}  |  共 ${expandedSlides.length} 页`,
    24,
    PAGE_H - 41,
    { fontSize: 8.0, colorHex: 'CBD5E1' }
  );

  // 色板小块展示
  const swatches = [theme.bg, theme.primary, theme.accent, theme.cardBg];
  swatches.forEach((hex, idx) => {
    const sx = PAGE_W - 140 + idx * 28;
    drawRect(sx, PAGE_H - 36, 20, 20, { fillHex: hex, strokeHex: '94A3B8', lineWidth: 0.5 });
  });

  // 2 行 × 3 列（最多展示 6 页，16:9 比例）
  const cols = 3;
  const rows = 2;
  const marginX = 22;
  const gapX = 16;
  const gapY = 20;
  const slideW = (PAGE_W - marginX * 2 - gapX * (cols - 1)) / cols;
  const slideH = slideW * 9 / 16;
  const startY = PAGE_H - 72;

  const shown = expandedSlides.slice(0, cols * rows);
  shown.forEach((slide, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const sx = marginX + col * (slideW + gapX);
    const syTop = startY - row * (slideH + gapY + 18);
    const sy = syTop - slideH;

    drawRect(sx + 2, sy - 2, slideW, slideH, { fillHex: 'CBD5E1' });

    const isCover = slide.layout === 'cover' || slide.layout === 'closing';
    const bgHex = isCover ? (theme.coverBg || theme.primary) : theme.bg;
    drawRect(sx, sy, slideW, slideH, { fillHex: bgHex, strokeHex: theme.border, lineWidth: 0.6 });

    if (isCover) {
      drawRect(sx, sy, 6, slideH, { fillHex: theme.accent });
      drawRect(sx + slideW - 60, sy, 60, 34, { fillHex: theme.coverBg === theme.bg ? theme.border : theme.dark });
      const tag = slide.tag || (slide.layout === 'closing' ? 'THANK YOU' : 'PRESENTATION');
      drawText(wrapText(tag, 5.5, slideW - 32)[0] || '', sx + 18, syTop - 26, { fontSize: 5.5, colorHex: theme.accent, bold: true });
      const tLines = wrapText(slide.title || deckMeta.title, 10.5, slideW - 34).slice(0, 2);
      tLines.forEach((l, li) => {
        drawText(l, sx + 18, syTop - 48 - li * 15, { fontSize: 10.5, colorHex: theme.coverText || 'FFFFFF', bold: true });
      });
      if (slide.subtitle) {
        const sLines = wrapText(slide.subtitle, 6.2, slideW - 36).slice(0, 2);
        sLines.forEach((l, li) => {
          drawText(l, sx + 18, syTop - 86 - li * 9.5, { fontSize: 6.2, colorHex: theme.coverSubtext || 'E2E8F0' });
        });
      }
      if (slide.meta) {
        drawText(wrapText(String(slide.meta), 5.6, slideW - 76)[0] || '', sx + 18, sy + 14, { fontSize: 5.6, colorHex: theme.coverSubtext || 'CBD5E1' });
      }
    } else {
      drawRect(sx, syTop - 3, slideW, 3, { fillHex: theme.primary });
      drawRect(sx + 10, syTop - 22, 2.5, 12, { fillHex: theme.accent });
      const titleColor = (theme.bg === '000000' || theme.bg === '0B1120') ? theme.text : theme.primary;
      drawText(wrapText(String(slide.title || ''), 8.0, slideW - 26)[0] || '', sx + 16, syTop - 18, { fontSize: 8.0, colorHex: titleColor, bold: true });
      if (slide.subtitle) {
        drawText(wrapText(String(slide.subtitle), 5.2, slideW - 26)[0] || '', sx + 16, syTop - 28, { fontSize: 5.2, colorHex: theme.muted });
      }

      const bodyTop = syTop - (slide.subtitle ? 35 : 28);
      const bodyH = bodyTop - (sy + 14);
      const bodyX = sx + 10;
      const bodyW = slideW - 20;

      if (slide.layout === 'toc') {
        const items = slide.items || slide.bullets || [];
        const itemH = Math.min(20, (bodyH - 4) / Math.max(1, Math.min(items.length, 4)));
        items.slice(0, 4).forEach((it, ii) => {
          const iy = bodyTop - (ii + 1) * itemH;
          drawRect(bodyX, iy + 2, 16, itemH - 4, { fillHex: theme.primary });
          drawText(String(ii + 1).padStart(2, '0'), bodyX + 3, iy + itemH / 2 - 2, {
            fontSize: 5.5,
            colorHex: theme.primary === '34C77B' ? '000000' : 'FFFFFF',
            bold: true,
          });
          drawRect(bodyX + 19, iy + 2, bodyW - 19, itemH - 4, { fillHex: theme.cardBg, strokeHex: theme.border, lineWidth: 0.4 });
          drawText(wrapText(String(it), 5.6, bodyW - 28)[0] || '', bodyX + 24, iy + itemH / 2 - 2, { fontSize: 5.6, colorHex: theme.text });
        });
      } else if (slide.layout === 'metrics' && Array.isArray(slide.metrics)) {
        const count = Math.min(4, slide.metrics.length);
        const cw = (bodyW - 6 * (count - 1)) / count;
        slide.metrics.slice(0, count).forEach((m, mi) => {
          const cx = bodyX + mi * (cw + 6);
          drawRect(cx, bodyTop - bodyH * 0.68, cw, bodyH * 0.68, { fillHex: theme.cardBg, strokeHex: theme.border, lineWidth: 0.4 });
          drawText(wrapText(String(m.value || ''), 8.0, cw - 8)[0] || '', cx + 4, bodyTop - 22, {
            fontSize: 8.0,
            colorHex: mi % 2 === 0 ? theme.primary : theme.accent,
            bold: true,
          });
          drawText(wrapText(String(m.label || ''), 5.2, cw - 8)[0] || '', cx + 4, bodyTop - 36, { fontSize: 5.2, colorHex: theme.text, bold: true });
          if (m.detail) {
            drawText(wrapText(String(m.detail), 4.4, cw - 8)[0] || '', cx + 4, bodyTop - 46, { fontSize: 4.4, colorHex: theme.muted });
          }
        });
      } else if (slide.layout === 'cards' && Array.isArray(slide.cards)) {
        const count = Math.min(4, slide.cards.length);
        const cw = (bodyW - 6 * (count - 1)) / count;
        slide.cards.slice(0, count).forEach((c, ci) => {
          const cx = bodyX + ci * (cw + 6);
          drawRect(cx, bodyTop - 3, cw, 3, { fillHex: ci % 2 === 0 ? theme.primary : theme.accent });
          drawRect(cx, sy + 14, cw, bodyH - 3, { fillHex: theme.cardBg, strokeHex: theme.border, lineWidth: 0.4 });
          drawText(wrapText(String(c.title || ''), 5.8, cw - 8)[0] || '', cx + 4, bodyTop - 13, { fontSize: 5.8, colorHex: titleColor, bold: true });
          const cBullets = Array.isArray(c.bullets) ? c.bullets : (c.body ? [c.body] : []);
          cBullets.slice(0, 4).forEach((b, bi) => {
            const line = wrapText(String(b), 4.6, cw - 12)[0] || '';
            drawRect(cx + 4, bodyTop - 24 - bi * 11, 2.2, 2.2, { fillHex: theme.accent });
            drawText(line, cx + 9, bodyTop - 25 - bi * 11, { fontSize: 4.6, colorHex: theme.text });
          });
        });
      } else if (slide.layout === 'two-column') {
        const cw = (bodyW - 6) / 2;
        [slide.left || {}, slide.right || {}].forEach((colData, ci) => {
          const cx = bodyX + ci * (cw + 6);
          drawRect(cx, sy + 14, cw, bodyH, { fillHex: theme.cardBg, strokeHex: theme.border, lineWidth: 0.4 });
          drawText(wrapText(String(colData.title || ''), 6.0, cw - 12)[0] || '', cx + 6, bodyTop - 13, {
            fontSize: 6.0,
            colorHex: ci === 0 ? theme.primary : theme.accent,
            bold: true,
          });
          (colData.bullets || []).slice(0, 5).forEach((b, bi) => {
            const line = wrapText(String(b), 4.8, cw - 16)[0] || '';
            drawRect(cx + 6, bodyTop - 24 - bi * 11, 2.2, 2.2, { fillHex: ci === 0 ? theme.primary : theme.accent });
            drawText(line, cx + 11, bodyTop - 25 - bi * 11, { fontSize: 4.8, colorHex: theme.text });
          });
        });
      } else if (slide.layout === 'timeline' && Array.isArray(slide.steps)) {
        const count = Math.min(5, slide.steps.length);
        const sw = bodyW / count;
        drawRect(bodyX + 4, bodyTop - 15, bodyW - 8, 1.5, { fillHex: theme.accent });
        slide.steps.slice(0, count).forEach((st, si) => {
          const stx = bodyX + si * sw;
          drawText(wrapText(String(st.year || ''), 5.5, sw - 6)[0] || '', stx + 4, bodyTop - 10, { fontSize: 5.5, colorHex: titleColor, bold: true });
          drawRect(stx + 2, sy + 14, sw - 4, bodyH - 22, { fillHex: theme.cardBg, strokeHex: theme.border, lineWidth: 0.4 });
          drawText(wrapText(String(st.title || ''), 5.2, sw - 8)[0] || '', stx + 4, bodyTop - 28, { fontSize: 5.2, colorHex: theme.text, bold: true });
          const dLines = wrapText(String(st.detail || ''), 4.5, sw - 10).slice(0, 4);
          dLines.forEach((dl, di) => {
            drawText(dl, stx + 4, bodyTop - 39 - di * 8, { fontSize: 4.5, colorHex: theme.muted });
          });
        });
      } else {
        const hasImg = slide.layout === 'image-text' || Boolean(slide.imagePath);
        const bw = hasImg ? bodyW * 0.62 : bodyW;
        drawRect(bodyX, sy + 14, bw, bodyH, { fillHex: theme.cardBg, strokeHex: theme.border, lineWidth: 0.4 });
        const bList = Array.isArray(slide.bullets) ? slide.bullets : [];
        let ty = bodyTop - 13;
        for (const b of bList) {
          const wrapped = wrapText(String(b), 4.8, bw - 16);
          for (let wi = 0; wi < wrapped.length; wi += 1) {
            if (ty < sy + 18) break;
            if (wi === 0) drawRect(bodyX + 5, ty + 1, 2.4, 2.4, { fillHex: theme.accent });
            drawText(wrapped[wi], bodyX + 10, ty, { fontSize: 4.8, colorHex: theme.text });
            ty -= 7.8;
          }
          ty -= 2;
        }
        if (hasImg) {
          const ix = bodyX + bw + 6;
          const iw = bodyW - bw - 6;
          drawRect(ix, sy + 14, iw, bodyH, { fillHex: theme.cardBg, strokeHex: theme.accent, lineWidth: 0.6 });
          drawText('VISUAL', ix + iw / 2 - 14, sy + 14 + bodyH / 2 + 4, { fontSize: 5.5, colorHex: theme.accent, bold: true });
          drawText(wrapText(String(slide.imageCaption || '配图区域'), 4.8, iw - 10)[0] || '', ix + 6, sy + 14 + bodyH / 2 - 8, { fontSize: 4.8, colorHex: theme.muted });
        }
      }

      drawRect(sx + 10, sy + 10, slideW - 20, 0.4, { fillHex: theme.border });
      drawText(`${idx + 1} / ${expandedSlides.length}`, sx + slideW - 30, sy + 3.5, { fontSize: 4.8, colorHex: theme.muted });
    }

    drawText(wrapText(`P${idx + 1} · ${slide.layout} · ${String(slide.title || '')}`, 6.0, slideW)[0] || '', sx, sy - 11, {
      fontSize: 6.0,
      colorHex: '475569',
    });
  });

  const streamData = `${ops.join('\n')}\n`;
  const streamLen = Buffer.byteLength(streamData, 'utf8');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [7 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UTF16-H /DescendantFonts [4 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 5 0 R /DW 1000 >>',
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -250 1200 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>',
    `<< /Length ${streamLen} >>\nstream\n${streamData}endstream`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>`,
  ];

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
  xrefLines.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  chunks.push(Buffer.from(xrefLines.join(''), 'utf8'));

  return {
    buffer: Buffer.concat(chunks),
    built,
  };
}

function unescapeXml(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 直接从真实 .pptx 文件 Buffer 解析每一页的精确坐标（EMU）、颜色、虚线边框、字号、文字与图片占位，
 * 渲染成 2×3 16:9 拼版预览 PDF，用于对真实生成的 PPTX 做像素级视觉自查。
 */
function buildPptxFileContactSheetPdf(pptxBuffer, { title = '真实 PPTX 视觉自查预览' } = {}) {
  const { inspectZip } = require('./zip');
  const zip = inspectZip(pptxBuffer);
  if (!zip.ok) throw new Error(`无效 PPTX 文件：${zip.detail || zip.error}`);

  const slideKeys = [...zip.entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

  const coreXml = zip.entries.get('docProps/core.xml')
    ? zip.entries.get('docProps/core.xml').toString('utf8')
    : '';
  const deckTitleMatch = coreXml.match(/<dc:title>([\s\S]*?)<\/dc:title>/);
  const deckDescMatch = coreXml.match(/<dc:description>([\s\S]*?)<\/dc:description>/);
  const deckTitle = deckTitleMatch ? unescapeXml(deckTitleMatch[1]) : title;
  const deckDesc = deckDescMatch ? unescapeXml(deckDescMatch[1]) : '';

  const SLIDE_W_EMU = 12192000;
  const SLIDE_H_EMU = 6858000;
  const PAGE_W = 841.89;
  const PAGE_H = 595.28;
  const ops = [];

  const drawRect = (x, y, w, h, { fillHex = null, strokeHex = null, lineWidth = 0.6, dashed = false } = {}) => {
    ops.push('q');
    if (fillHex) ops.push(`${hexToRgbPdf(fillHex)} rg`);
    if (strokeHex) {
      ops.push(`${hexToRgbPdf(strokeHex)} RG`);
      ops.push(`${lineWidth.toFixed(2)} w`);
      if (dashed) ops.push('[3 2] 0 d');
    }
    const op = fillHex && strokeHex ? 'B' : fillHex ? 'f' : 'S';
    ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${op}`);
    ops.push('Q');
  };

  const drawText = (text, x, y, { fontSize = 8, colorHex = '1E293B', bold = false } = {}) => {
    if (!text) return;
    ops.push('BT');
    ops.push(`/F1 ${fontSize.toFixed(1)} Tf`);
    ops.push(`${hexToRgbPdf(colorHex)} rg`);
    if (bold) {
      ops.push(`${hexToRgbPdf(colorHex)} RG`);
      ops.push(`${(fontSize * 0.025).toFixed(2)} w`);
      ops.push('2 Tr');
    } else {
      ops.push('0 Tr');
    }
    ops.push(`1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm`);
    ops.push(`${toUtf16BeHex(text)} Tj`);
    ops.push('ET');
  };

  drawRect(0, 0, PAGE_W, PAGE_H, { fillHex: 'F1F5F9' });
  drawRect(0, PAGE_H - 52, PAGE_W, 52, { fillHex: '0F172A' });
  drawText(`${title}：${deckTitle}`, 24, PAGE_H - 24, { fontSize: 12.5, colorHex: 'FFFFFF', bold: true });
  drawText(
    `${deckDesc ? `${deckDesc}  |  ` : ''}共 ${slideKeys.length} 页（按真实 .pptx 坐标与字号渲染）`,
    24,
    PAGE_H - 41,
    { fontSize: 8.0, colorHex: 'CBD5E1' }
  );

  const cols = 3;
  const rows = 2;
  const marginX = 22;
  const gapX = 16;
  const gapY = 20;
  const slideW = (PAGE_W - marginX * 2 - gapX * (cols - 1)) / cols;
  const slideH = slideW * 9 / 16;
  const startY = PAGE_H - 72;
  const scaleX = slideW / SLIDE_W_EMU;
  const scaleY = slideH / SLIDE_H_EMU;
  const ptScale = slideW / (13.333 * 72);

  slideKeys.slice(0, cols * rows).forEach((key, idx) => {
    const xml = zip.entries.get(key).toString('utf8');
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const sx = marginX + col * (slideW + gapX);
    const syTop = startY - row * (slideH + gapY + 18);
    const sy = syTop - slideH;

    drawRect(sx + 2, sy - 2, slideW, slideH, { fillHex: 'CBD5E1' });
    const bgMatch = xml.match(/<p:bg>[\s\S]*?<a:srgbClr val="([0-9A-Fa-f]{6})"/);
    const bgHex = bgMatch ? bgMatch[1] : 'FFFFFF';
    drawRect(sx, sy, slideW, slideH, { fillHex: bgHex, strokeHex: '94A3B8', lineWidth: 0.5 });

    const elemRe = /<p:(sp|pic)>([\s\S]*?)<\/p:\1>/g;
    let m;
    while ((m = elemRe.exec(xml)) !== null) {
      const kind = m[1];
      const body = m[2];
      const xfrm = body.match(/<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/);
      if (!xfrm) continue;
      const rx = sx + Number(xfrm[1]) * scaleX;
      const rw = Number(xfrm[3]) * scaleX;
      const rh = Number(xfrm[4]) * scaleY;
      const ry = syTop - (Number(xfrm[2]) * scaleY) - rh;

      if (kind === 'pic') {
        drawRect(rx, ry, rw, rh, { fillHex: 'DBEAFE', strokeHex: '2563EB', lineWidth: 0.8 });
        drawText('[已嵌入本地图片]', rx + 6, ry + rh / 2, { fontSize: 6.0, colorHex: '1D4ED8', bold: true });
        continue;
      }

      const spPrMatch = body.match(/<p:spPr>([\s\S]*?)<\/p:spPr>/);
      const spPr = spPrMatch ? spPrMatch[1] : '';
      const spPrNoLn = spPr.replace(/<a:ln[\s\S]*?<\/a:ln>/, '');
      const realFillMatch = spPrNoLn.match(/<a:solidFill><a:srgbClr val="([0-9A-Fa-f]{6})"\/>/);
      const lnMatch = spPr.match(/<a:ln([^>]*)>([\s\S]*?)<\/a:ln>/);
      let strokeHex = null;
      let strokeW = 0.5;
      let dashed = false;
      if (lnMatch && !/<a:noFill\/>/.test(lnMatch[2])) {
        const sc = lnMatch[2].match(/<a:srgbClr val="([0-9A-Fa-f]{6})"/);
        if (sc) strokeHex = sc[1];
        const wAttr = lnMatch[1].match(/w="(\d+)"/);
        if (wAttr) strokeW = Math.max(0.4, (Number(wAttr[1]) / 12700) * 0.45);
        if (/<a:prstDash/.test(lnMatch[2])) dashed = true;
      }
      if (realFillMatch || strokeHex) {
        drawRect(rx, ry, rw, rh, {
          fillHex: realFillMatch ? realFillMatch[1] : null,
          strokeHex,
          lineWidth: strokeW,
          dashed,
        });
      }

      const txBodyMatch = body.match(/<p:txBody>([\s\S]*?)<\/p:txBody>/);
      if (!txBodyMatch) continue;
      const anchorMatch = txBodyMatch[1].match(/anchor="(t|ctr|b)"/);
      const anchor = anchorMatch ? anchorMatch[1] : 't';
      const paraRe = /<a:p>([\s\S]*?)<\/a:p>/g;
      const renderedLines = [];
      let pm;
      while ((pm = paraRe.exec(txBodyMatch[1])) !== null) {
        const pXml = pm[1];
        const tMatch = pXml.match(/<a:t>([\s\S]*?)<\/a:t>/);
        if (!tMatch) continue;
        const txt = unescapeXml(tMatch[1]).trim();
        if (!txt) continue;
        const szMatch = pXml.match(/sz="(\d+)"/);
        const bMatch = pXml.match(/b="1"/);
        const cMatch = pXml.match(/<a:rPr[\s\S]*?<a:srgbClr val="([0-9A-Fa-f]{6})"/);
        const isBullet = /<a:buChar/.test(pXml);
        const fontPt = Math.max(3.6, ((szMatch ? Number(szMatch[1]) : 1400) / 100) * ptScale);
        const colorHex = cMatch ? cMatch[1] : '1E293B';
        const wrapped = wrapText(txt, fontPt, Math.max(18, rw - 10));
        wrapped.forEach((wl, wi) => {
          renderedLines.push({
            text: wl,
            fontPt,
            colorHex,
            bold: Boolean(bMatch),
            bullet: isBullet && wi === 0,
            lineH: fontPt * 1.38,
          });
        });
      }
      if (renderedLines.length === 0) continue;
      const totalTextH = renderedLines.reduce((acc, l) => acc + l.lineH, 0);
      let curY = anchor === 'ctr'
        ? ry + rh / 2 + totalTextH / 2 - renderedLines[0].fontPt
        : ry + rh - 5 - renderedLines[0].fontPt;
      for (const l of renderedLines) {
        if (curY < ry + 2) break;
        if (l.bullet) {
          drawRect(rx + 4, curY + l.fontPt * 0.25, 2.2, 2.2, { fillHex: l.colorHex });
        }
        drawText(l.text, rx + (l.bullet ? 8.5 : 4.5), curY, {
          fontSize: l.fontPt,
          colorHex: l.colorHex,
          bold: l.bold,
        });
        curY -= l.lineH;
      }
    }

    drawText(`P${idx + 1} · slide${idx + 1}.xml`, sx, sy - 11, { fontSize: 6.0, colorHex: '475569' });
  });

  const streamData = `${ops.join('\n')}\n`;
  const streamLen = Buffer.byteLength(streamData, 'utf8');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [7 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UTF16-H /DescendantFonts [4 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 5 0 R /DW 1000 >>',
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -250 1200 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>',
    `<< /Length ${streamLen} >>\nstream\n${streamData}endstream`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>`,
  ];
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
  xrefLines.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  chunks.push(Buffer.from(xrefLines.join(''), 'utf8'));
  return { buffer: Buffer.concat(chunks), slideCount: slideKeys.length };
}

module.exports = {
  buildPptxContactSheetPdf,
  buildPptxFileContactSheetPdf,
};
