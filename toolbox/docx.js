'use strict';
// 标准 OOXML WordprocessingML (.docx) 报告生成器（纯 Node.js 零外部依赖）。
// 兼容 Microsoft Word、Apple Pages、WPS、LibreOffice Writer。
// 支持 D2 报告模板库（template 参数，省略时按内容自动挑一套）、自动目录（includeToc）、结语块（closing）。

const path = require('node:path');
const { buildZip } = require('./zip');
const { resolveToolboxPath, isWithinAllowedScope, writeBinarySafely } = require('./path-guard');
const { selectTemplate } = require('./templates');

const DEFAULT_REPORT_THEME = Object.freeze({
  name: 'academic-gaia',
  primary: '1E3A5F',
  secondary: '2B4C7E',
  accent: 'D97706',
  text: '1F2937',
  muted: '64748B',
  lightBg: 'FFF8E7',
  codeBg: 'F8F5EE',
  border: 'E6DAC3',
  tableHeaderBg: '1E3A5F',
  tableHeaderText: 'FFFFFF',
  tableStripeBg: 'FFFDF7',
  fontEa: 'PingFang SC',
  fontLatin: 'Calibri',
  fontMono: 'Courier New',
});

function stripInvalidXmlChars(str) {
  return String(str == null ? '' : str).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
}

function escapeXml(str) {
  return stripInvalidXmlChars(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseMarkdownToBlocks(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let inCode = false;
  let codeLines = [];
  let tableRows = [];

  const flushTable = () => {
    if (tableRows.length === 0) return;
    const cleaned = tableRows
      .filter((r) => !/^\s*\|?[\s:-]+\|[\s|:-]*$/.test(r))
      .map((r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()));
    if (cleaned.length > 0) {
      blocks.push({ type: 'table', headers: cleaned[0], rows: cleaned.slice(1) });
    }
    tableRows = [];
  };

  for (const rawLine of lines) {
    const line = rawLine;
    if (line.trim().startsWith('```')) {
      flushTable();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        blocks.push({ type: 'code', text: codeLines.join('\n') });
        inCode = false;
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    if (/^\s*\|.+\|\s*$/.test(line)) {
      tableRows.push(line);
      continue;
    }
    flushTable();

    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^---+$/.test(trimmed)) {
      blocks.push({ type: 'pageBreak' });
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      blocks.push({ type: 'heading', level: hMatch[1].length, text: hMatch[2].trim() });
      continue;
    }
    if (/^>\s*/.test(trimmed)) {
      blocks.push({ type: 'quote', text: trimmed.replace(/^>\s*/, '') });
      continue;
    }
    if (/^[-*•]\s+/.test(trimmed)) {
      blocks.push({ type: 'bullet', text: trimmed.replace(/^[-*•]\s+/, '') });
      continue;
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      blocks.push({ type: 'numbered', text: trimmed.replace(/^\d+\.\s+/, '') });
      continue;
    }
    blocks.push({ type: 'paragraph', text: trimmed });
  }
  flushTable();
  if (inCode && codeLines.length > 0) {
    blocks.push({ type: 'code', text: codeLines.join('\n') });
  }
  return blocks;
}

function normalizeReportSpec(spec = {}) {
  const title = typeof spec.title === 'string' && spec.title.trim() ? spec.title.trim() : '研究报告';
  const subtitle = typeof spec.subtitle === 'string' ? spec.subtitle.trim() : '';
  const author = typeof spec.author === 'string' ? spec.author.trim() : 'my-agent';
  const date = typeof spec.date === 'string' && spec.date.trim() ? spec.date.trim() : new Date().toISOString().slice(0, 10);
  const abstract = typeof spec.abstract === 'string' ? spec.abstract.trim() : '';
  const closing = typeof spec.closing === 'string' ? spec.closing.trim() : '';
  const includeToc = Boolean(spec.includeToc);

  const blocks = [];
  if (typeof spec.markdown === 'string' && spec.markdown.trim()) {
    blocks.push(...parseMarkdownToBlocks(spec.markdown));
  }
  if (Array.isArray(spec.sections)) {
    for (const sec of spec.sections) {
      if (!sec || typeof sec !== 'object') continue;
      if (sec.heading || sec.title) {
        blocks.push({
          type: 'heading',
          level: Number.isInteger(sec.level) ? Math.min(3, Math.max(1, sec.level)) : 1,
          text: String(sec.heading || sec.title),
        });
      }
      if (typeof sec.body === 'string' && sec.body.trim()) {
        for (const para of sec.body.split(/\n{2,}/)) {
          if (para.trim()) blocks.push({ type: 'paragraph', text: para.trim() });
        }
      }
      if (Array.isArray(sec.paragraphs)) {
        for (const p of sec.paragraphs) {
          if (typeof p === 'string' && p.trim()) blocks.push({ type: 'paragraph', text: p.trim() });
        }
      }
      if (Array.isArray(sec.bullets)) {
        for (const b of sec.bullets) {
          if (b !== undefined && b !== null && String(b).trim()) {
            blocks.push({ type: 'bullet', text: String(b).trim() });
          }
        }
      }
      if (Array.isArray(sec.numbered)) {
        for (const n of sec.numbered) {
          if (n !== undefined && n !== null && String(n).trim()) {
            blocks.push({ type: 'numbered', text: String(n).trim() });
          }
        }
      }
      if (typeof sec.quote === 'string' && sec.quote.trim()) {
        blocks.push({ type: 'quote', text: sec.quote.trim() });
      }
      if (typeof sec.code === 'string' && sec.code.trim()) {
        blocks.push({ type: 'code', text: sec.code });
      }
      if (sec.table && typeof sec.table === 'object') {
        const headers = Array.isArray(sec.table.headers) ? sec.table.headers.map(String) : [];
        const rows = Array.isArray(sec.table.rows)
          ? sec.table.rows.map((r) => (Array.isArray(r) ? r.map(String) : [String(r)]))
          : [];
        if (headers.length > 0 || rows.length > 0) {
          blocks.push({ type: 'table', headers, rows });
        }
      }
      if (sec.pageBreak) {
        blocks.push({ type: 'pageBreak' });
      }
    }
  }

  return { title, subtitle, author, date, abstract, closing, includeToc, blocks };
}

function resolveReportTemplate(spec = {}, norm = null) {
  const n = norm || normalizeReportSpec(spec);
  const headings = n.blocks.filter((b) => b.type === 'heading').slice(0, 5).map((b) => b.text);
  const selected = selectTemplate({
    kind: 'report',
    templateId: spec.template || spec.templateId || null,
    topic: [n.title, n.subtitle, n.abstract, ...headings].filter(Boolean).join(' '),
    style: spec.style || '',
    audience: spec.audience || '',
  });
  if (!selected.ok) {
    throw new Error(selected.detail || `无效的报告模板：${spec.template}`);
  }
  const tpl = selected.template;
  const t = (tpl && tpl.spec && tpl.spec.theme) || DEFAULT_REPORT_THEME;
  return {
    template: tpl,
    autoSelected: selected.autoSelected,
    selectionReason: selected.reason,
    theme: {
      ...DEFAULT_REPORT_THEME,
      ...t,
      name: tpl.id,
    },
  };
}

function wRun(text, { bold = false, italic = false, size = 21, color = '1E293B', font = null, theme = DEFAULT_REPORT_THEME } = {}) {
  const ascii = font || theme.fontLatin || 'Calibri';
  const ea = font || theme.fontEa || 'PingFang SC';
  const fontAttr = `<w:rFonts w:ascii="${escapeXml(ascii)}" w:hAnsi="${escapeXml(ascii)}" w:eastAsia="${escapeXml(ea)}"/>`;
  return `<w:r>
    <w:rPr>
      ${fontAttr}
      ${bold ? '<w:b/>' : ''}
      ${italic ? '<w:i/>' : ''}
      <w:color w:val="${color}"/>
      <w:sz w:val="${size}"/>
      <w:szCs w:val="${size}"/>
    </w:rPr>
    <w:t xml:space="preserve">${escapeXml(text)}</w:t>
  </w:r>`;
}

function wParagraph(runsXml, {
  style = null,
  align = null,
  spaceBefore = 0,
  spaceAfter = 140,
  line = 320,
  numId = null,
  indentLeft = 0,
  shading = null,
  leftBorder = null,
  bottomBorder = null,
} = {}) {
  const pBdrParts = [];
  if (leftBorder) pBdrParts.push(`<w:left w:val="single" w:sz="18" w:space="10" w:color="${leftBorder}"/>`);
  if (bottomBorder) pBdrParts.push(`<w:bottom w:val="single" w:sz="8" w:space="6" w:color="${bottomBorder}"/>`);
  const pBdr = pBdrParts.length > 0 ? `<w:pBdr>${pBdrParts.join('')}</w:pBdr>` : '';
  return `<w:p>
    <w:pPr>
      ${style ? `<w:pStyle w:val="${style}"/>` : ''}
      ${numId ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>` : ''}
      ${pBdr}
      ${shading ? `<w:shd w:val="clear" w:color="auto" w:fill="${shading}"/>` : ''}
      <w:spacing w:before="${spaceBefore}" w:after="${spaceAfter}" w:line="${line}" w:lineRule="auto"/>
      ${indentLeft > 0 ? `<w:ind w:left="${indentLeft}"/>` : ''}
      ${align ? `<w:jc w:val="${align}"/>` : ''}
    </w:pPr>
    ${runsXml}
  </w:p>`;
}

function wTable(headers, rows, theme = DEFAULT_REPORT_THEME) {
  const colCount = Math.max(
    headers.length,
    ...rows.map((r) => (Array.isArray(r) ? r.length : 0)),
    1
  );
  const colW = Math.floor(9000 / colCount);
  const gridCols = Array.from({ length: colCount }, () => `<w:gridCol w:w="${colW}"/>`).join('');

  const buildRow = (cells, isHeader, rowIdx) => {
    const fill = isHeader ? theme.tableHeaderBg : (rowIdx % 2 === 1 ? theme.tableStripeBg : 'FFFFFF');
    const textColor = isHeader ? theme.tableHeaderText : theme.text;
    const tcs = [];
    for (let i = 0; i < colCount; i += 1) {
      const val = cells[i] !== undefined ? String(cells[i]) : '';
      tcs.push(`<w:tc>
        <w:tcPr>
          <w:tcW w:w="${colW}" w:type="dxa"/>
          <w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>
          <w:tcMar>
            <w:top w:w="100" w:type="dxa"/><w:bottom w:w="100" w:type="dxa"/>
            <w:left w:w="140" w:type="dxa"/><w:right w:w="140" w:type="dxa"/>
          </w:tcMar>
        </w:tcPr>
        ${wParagraph(wRun(val, { bold: isHeader, size: 19, color: textColor, theme }), { spaceBefore: 0, spaceAfter: 0, line: 260 })}
      </w:tc>`);
    }
    return `<w:tr>${isHeader ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${tcs.join('')}</w:tr>`;
  };

  const trs = [];
  if (headers.length > 0) trs.push(buildRow(headers, true, 0));
  rows.forEach((r, idx) => trs.push(buildRow(r, false, idx)));

  return `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="9000" w:type="dxa"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="6" w:space="0" w:color="${theme.border}"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="${theme.border}"/>
        <w:bottom w:val="single" w:sz="6" w:space="0" w:color="${theme.border}"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="${theme.border}"/>
        <w:insideH w:val="single" w:sz="4" w:space="0" w:color="${theme.border}"/>
        <w:insideV w:val="single" w:sz="4" w:space="0" w:color="${theme.border}"/>
      </w:tblBorders>
    </w:tblPr>
    <w:tblGrid>${gridCols}</w:tblGrid>
    ${trs.join('')}
  </w:tbl>
  ${wParagraph('', { spaceAfter: 120 })}`;
}

function buildDocxBuffer(spec = {}) {
  const norm = normalizeReportSpec(spec);
  if (norm.blocks.length === 0 && !norm.abstract) {
    throw new Error('报告内容不能为空，请提供 sections、markdown 或 abstract。');
  }

  const { template, autoSelected, selectionReason, theme } = resolveReportTemplate(spec, norm);

  const bodyParts = [];
  bodyParts.push(wParagraph(wRun(norm.title, { bold: true, size: 44, color: theme.primary, theme }), {
    spaceBefore: 120,
    spaceAfter: 120,
    bottomBorder: theme.accent,
  }));
  if (norm.subtitle) {
    bodyParts.push(wParagraph(wRun(norm.subtitle, { size: 24, color: theme.muted, theme }), {
      spaceBefore: 40,
      spaceAfter: 100,
    }));
  }
  const metaLine = [norm.author ? `作者：${norm.author}` : '', norm.date ? `日期：${norm.date}` : '']
    .filter(Boolean)
    .join('   |   ');
  if (metaLine) {
    bodyParts.push(wParagraph(wRun(metaLine, { size: 19, color: theme.muted, theme }), {
      spaceBefore: 0,
      spaceAfter: 240,
    }));
  }
  if (norm.abstract) {
    bodyParts.push(wParagraph(
      wRun('摘要：', { bold: true, size: 20, color: theme.primary, theme }) + wRun(norm.abstract, { size: 20, color: theme.text, theme }),
      { spaceBefore: 60, spaceAfter: 220, shading: theme.lightBg, leftBorder: theme.accent, indentLeft: 180 }
    ));
  }

  // 可选自动目录
  if (norm.includeToc) {
    const tocHeadings = norm.blocks.filter((b) => b.type === 'heading' && (b.level || 1) <= 2);
    if (tocHeadings.length > 0) {
      bodyParts.push(wParagraph(wRun('目录', { bold: true, size: 24, color: theme.primary, theme }), {
        spaceBefore: 120,
        spaceAfter: 80,
      }));
      tocHeadings.forEach((h, idx) => {
        const prefix = h.level === 2 ? '    · ' : `${String(idx + 1).padStart(2, '0')}  `;
        bodyParts.push(wParagraph(wRun(`${prefix}${h.text}`, { size: 19, color: theme.secondary, theme }), {
          shading: theme.lightBg,
          indentLeft: 180,
          spaceBefore: 0,
          spaceAfter: 50,
          line: 260,
        }));
      });
      bodyParts.push(wParagraph('', { spaceAfter: 120 }));
    }
  }

  for (const blk of norm.blocks) {
    if (blk.type === 'heading') {
      const level = blk.level || 1;
      const size = level === 1 ? 30 : level === 2 ? 25 : 22;
      const color = level === 1 ? theme.primary : level === 2 ? theme.secondary : theme.text;
      bodyParts.push(wParagraph(wRun(blk.text, { bold: true, size, color, theme }), {
        style: `Heading${level}`,
        spaceBefore: level === 1 ? 260 : 180,
        spaceAfter: 100,
      }));
    } else if (blk.type === 'paragraph') {
      bodyParts.push(wParagraph(wRun(blk.text, { size: 21, color: theme.text, theme }), {
        spaceAfter: 140,
        line: 340,
      }));
    } else if (blk.type === 'bullet') {
      bodyParts.push(wParagraph(wRun(blk.text, { size: 21, color: theme.text, theme }), {
        numId: 1,
        spaceAfter: 80,
        line: 320,
      }));
    } else if (blk.type === 'numbered') {
      bodyParts.push(wParagraph(wRun(blk.text, { size: 21, color: theme.text, theme }), {
        numId: 2,
        spaceAfter: 80,
        line: 320,
      }));
    } else if (blk.type === 'quote') {
      bodyParts.push(wParagraph(wRun(blk.text, { italic: true, size: 20, color: theme.muted, theme }), {
        shading: theme.lightBg,
        leftBorder: theme.accent,
        indentLeft: 220,
        spaceBefore: 80,
        spaceAfter: 160,
      }));
    } else if (blk.type === 'code') {
      const codeLines = String(blk.text || '').split(/\r?\n/);
      for (const cl of codeLines) {
        bodyParts.push(wParagraph(wRun(cl || ' ', { size: 18, color: theme.text, font: theme.fontMono, theme }), {
          shading: theme.codeBg,
          indentLeft: 180,
          spaceBefore: 0,
          spaceAfter: 20,
          line: 260,
        }));
      }
      bodyParts.push(wParagraph('', { spaceAfter: 100 }));
    } else if (blk.type === 'table') {
      bodyParts.push(wTable(blk.headers || [], blk.rows || [], theme));
    } else if (blk.type === 'pageBreak') {
      bodyParts.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    }
  }

  if (norm.closing) {
    bodyParts.push(wParagraph(wRun(norm.closing, { size: 19, color: theme.muted, theme }), {
      spaceBefore: 220,
      spaceAfter: 100,
      shading: theme.lightBg,
      leftBorder: theme.primary,
      indentLeft: 180,
    }));
  }

  const nowIso = new Date().toISOString();
  const sourceDesc = `template=${template.id}; source=${template.source.repo} (${template.source.license})`;

  const entries = [
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${bodyParts.join('\n    ')}
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rId3"/>
      <w:footerReference w:type="default" r:id="rId4"/>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`,
    },
    {
      name: 'word/_rels/document.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`,
    },
    {
      name: 'word/styles.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:rFonts w:ascii="${escapeXml(theme.fontLatin)}" w:hAnsi="${escapeXml(theme.fontLatin)}" w:eastAsia="${escapeXml(theme.fontEa)}"/><w:sz w:val="21"/></w:rPr></w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style>
</w:styles>`,
    },
    {
      name: 'word/numbering.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/>
      <w:pPr><w:ind w:left="420" w:hanging="240"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/>
      <w:pPr><w:ind w:left="420" w:hanging="240"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`,
    },
    {
      name: 'word/header1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  ${wParagraph(wRun(norm.title, { size: 16, color: theme.muted, theme }), { align: 'right', spaceAfter: 0 })}
</w:hdr>`,
    },
    {
      name: 'word/footer1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr><w:jc w:val="center"/></w:pPr>
    ${wRun('第 ', { size: 16, color: theme.muted, theme })}
    <w:fldSimple w:instr=" PAGE "/>
    ${wRun(' 页 / 共 ', { size: 16, color: theme.muted, theme })}
    <w:fldSimple w:instr=" NUMPAGES "/>
    ${wRun(' 页', { size: 16, color: theme.muted, theme })}
  </w:p>
</w:ftr>`,
    },
    {
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
                   xmlns:dc="http://purl.org/dc/elements/1.1/"
                   xmlns:dcterms="http://purl.org/dc/terms/"
                   xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(norm.title)}</dc:title>
  <dc:creator>${escapeXml(norm.author)}</dc:creator>
  <dc:description>${escapeXml(sourceDesc)}</dc:description>
  <dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:modified>
</cp:coreProperties>`,
    },
    {
      name: 'docProps/app.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>my-agent toolbox</Application>
</Properties>`,
    },
  ];

  return {
    buffer: buildZip(entries),
    title: norm.title,
    blockCount: norm.blocks.length,
    template: template.id,
    templateName: template.name,
    templateAutoSelected: autoSelected,
    selectionReason,
    templateSource: { ...template.source },
  };
}

function createDocxFile(spec = {}, options = {}) {
  const { sandboxDir = null, allowedPaths = [], readOnly = false } = options;
  if (readOnly) {
    return { ok: false, error: 'READ_ONLY_MODE', detail: '当前为只读模式，禁止生成 Word 报告。' };
  }
  const rawPath = typeof spec.path === 'string' ? spec.path.trim() : '';
  if (!rawPath) {
    return { ok: false, error: 'INVALID_PATH', detail: '请提供输出路径（例如 report.docx）。' };
  }
  const normalizedPath = rawPath.toLowerCase().endsWith('.docx') ? rawPath : `${rawPath}.docx`;

  let targetAbs;
  let targetRel;
  if (sandboxDir) {
    const resolved = resolveToolboxPath(sandboxDir, normalizedPath, {
      allowMissingLeaf: true,
      allowedExtensions: ['.docx'],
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
    built = buildDocxBuffer(spec);
  } catch (err) {
    return { ok: false, error: 'INVALID_DOCX_SPEC', detail: (err && err.message) || String(err) };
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
    blockCount: built.blockCount,
    template: built.template,
    templateName: built.templateName,
    templateAutoSelected: built.templateAutoSelected,
    templateSource: built.templateSource,
  };
}

module.exports = {
  DEFAULT_REPORT_THEME,
  parseMarkdownToBlocks,
  normalizeReportSpec,
  resolveReportTemplate,
  buildDocxBuffer,
  createDocxFile,
};
