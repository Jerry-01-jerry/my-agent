// R9-UI1：左侧成员栏不被下方固定块挤扁 + 备用写手「悬空符号链接」文案不再误报失效。
// 纯静态/纯函数测试（不开 Electron）：读 index.html 的 CSS、结构与两个小函数。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function source(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

function cssRule(html, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = html.match(new RegExp(escaped + '\\s*\\{([^}]*)\\}'));
  assert.ok(m, `index.html 应有 ${selector} 规则`);
  return m[1];
}

function cssPx(rule, prop, selector) {
  const m = rule.match(new RegExp(prop + '\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px'));
  assert.ok(m, `${selector} 的 ${prop} 应为 px 值`);
  return Number(m[1]);
}

// 取 #sidebar-more 容器内部的 HTML（按 <div>/</div> 深度配平）
function sidebarMoreInner(html) {
  const start = html.indexOf('<div id="sidebar-more"');
  assert.ok(start >= 0, 'index.html 应有 #sidebar-more 容器');
  const tagRe = /<div\b[^>]*>|<\/div>/gi;
  tagRe.lastIndex = start;
  let depth = 0;
  let firstEnd = -1;
  for (let m = tagRe.exec(html); m; m = tagRe.exec(html)) {
    if (m[0][1] === '/') {
      depth--;
      if (depth === 0) return html.slice(firstEnd, m.index);
    } else {
      depth++;
      if (firstEnd < 0) firstEnd = tagRe.lastIndex;
    }
  }
  assert.fail('#sidebar-more 容器没有闭合');
}

function loadHelpers(html) {
  const start = html.indexOf("const BACKUP_WRITER_READY_TEXT");
  const end = html.indexOf('function renderCliReviewers', start);
  assert.ok(start >= 0 && end > start, 'index.html 应有备用写手文案辅助函数');
  const sandbox = {};
  vm.runInNewContext(
    html.slice(start, end) + '\nthis.backupWriterStatusLabel = backupWriterStatusLabel; this.backupWriterTooltip = backupWriterTooltip;',
    sandbox
  );
  return sandbox;
}

async function runR9Ui1Tests(test) {
  await test('R9UI1-1 成员区保留至少 3 个成员的最小高度，且自身可滚动', () => {
    const html = source('index.html');
    const rule = cssRule(html, '#sidebar-members');
    const minHeight = cssPx(rule, 'min-height', '#sidebar-members');
    // 成员一行约 68px（头像 38 + 名称 + 额度 + 内边距），3 行 + 2 个间距 + 上下 padding ≈ 216
    assert.ok(minHeight >= 200, `#sidebar-members 最小高度应至少容纳 3 个成员，实际 ${minHeight}px`);
    assert.match(rule, /overflow-y\s*:\s*auto/, '成员区应可单独滚动');
    assert.match(rule, /flex\s*:\s*1\b/, '成员区应继续占据剩余空间');
  });

  await test('R9UI1-2 「复核 CLI → 备用写手」包进可收缩、可单独滚动的容器', () => {
    const html = source('index.html');
    const inner = sidebarMoreInner(html);
    for (const id of ['sidebar-reviewers', 'cli-reviewers-list', 'codebuddy-model-select', 'zhipu-model-select', 'backup-writers-list']) {
      assert.ok(inner.includes(`id="${id}"`), `#sidebar-more 内应包含 #${id}`);
    }
    assert.ok(!inner.includes('id="sidebar-members"'), '成员区不应被包进 #sidebar-more');
    assert.ok(!inner.includes('id="sidebar-footer"'), '底部按钮不应被包进 #sidebar-more');

    const rule = cssRule(html, '.sidebar-more');
    assert.match(rule, /min-height\s*:\s*0/, '#sidebar-more 必须允许收缩到 0');
    assert.match(rule, /overflow-y\s*:\s*auto/, '#sidebar-more 应可单独滚动');
    assert.match(rule, /flex\s*:\s*0\s+1\s+auto|flex-shrink\s*:\s*1/, '#sidebar-more 必须可收缩');

    // 整栏兜底：窗口极矮时侧栏自己滚动，不再裁掉底部按钮
    assert.match(cssRule(html, '#sidebar'), /overflow-y\s*:\s*auto/, '#sidebar 应允许整栏纵向滚动');
  });

  await test('R9UI1-3 DSH 悬空符号链接不再显示「链接失效，已用应用内路径」', () => {
    const html = source('index.html');
    const { backupWriterStatusLabel, backupWriterTooltip } = loadHelpers(html);
    const dsh = {
      id: 'dsh', availability: 'ready', statusText: '链接失效，已用应用内路径',
      danglingSymlink: true, danglingSymlinkPath: '/Users/x/Applications/DSH.app', version: '0.2.2-rc.5',
    };
    // X26 文案：连接就绪与工程师资格分别说明。
    assert.equal(backupWriterStatusLabel(dsh), '已连接，暂未启用', '可见状态不应再让老板以为 DeepSeek 失效');
    const tip = backupWriterTooltip(dsh, backupWriterStatusLabel(dsh));
    assert.ok(tip.includes('已连接，暂未启用'), '悬停提示也应先说明已就绪');
    assert.ok(tip.includes('符号链接失效'), '失效的符号链接细节应放在悬停提示里');
    assert.ok(tip.includes(dsh.danglingSymlinkPath), '悬停提示应给出失效链接路径');
    assert.ok(tip.includes('已改用应用内路径'), '悬停提示应说明已回落到应用内路径');
    // 可见状态文本节点只能来自 backupWriterStatusLabel，不能再有三元表达式直出旧文案
    assert.ok(html.includes('const bwStatusText = backupWriterStatusLabel(dsh);'), '状态文本应统一走辅助函数');
    assert.ok(!html.includes("dsh.danglingSymlink ? '链接失效，已用应用内路径'"), '不应再有三元直出旧文案');
    assert.ok(!html.includes('bwItem.dataset.danglingSymlink'), '备用写手条目不应再挂悬空链接高亮属性');
  });

  await test('R9UI1-4 就绪/未安装/未知与普通就绪文案保持不变', () => {
    const html = source('index.html');
    const { backupWriterStatusLabel, backupWriterTooltip } = loadHelpers(html);
    assert.equal(backupWriterStatusLabel({ availability: 'ready', danglingSymlink: false }), '已连接，暂未启用');
    assert.equal(backupWriterStatusLabel({ availability: 'unavailable', error: 'CLI_NOT_FOUND', statusText: '未安装' }), '未安装');
    assert.equal(backupWriterStatusLabel({ availability: 'unknown', statusText: '状态未知' }), '状态未知');
    assert.equal(backupWriterStatusLabel({ availability: 'ready', statusText: '检测中' }), '检测中', '其它显式文案原样保留');
    const readyTip = backupWriterTooltip({ availability: 'ready', danglingSymlink: false, version: '1.0.0' }, '已连接，暂未启用');
    assert.ok(!readyTip.includes('符号链接失效'), '没有悬空链接时不得出现失效提示');
    assert.ok(readyTip.includes('v1.0.0'), '版本号仍保留在悬停提示里');
  });
}

module.exports = { runR9Ui1Tests };

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log('  ok  ' + name);
    } catch (err) {
      failed++;
      console.log('FAIL  ' + name + '\n      ' + (err && err.message));
    }
  };
  runR9Ui1Tests(test).then(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
}
