'use strict';
require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function runTests() {
  let passed = 0;
  let failed = 0;
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const shellCss = fs.readFileSync(path.join(ROOT, 'ui/shell.css'), 'utf8');
  const shellJs = fs.readFileSync(path.join(ROOT, 'ui/shell.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const skillMd = fs.readFileSync(path.join(ROOT, 'skills/leader/SKILL.md'), 'utf8');
  const chatCss = fs.readFileSync(path.join(ROOT, 'apps/chat/styles.css'), 'utf8');
  const chatJs = fs.readFileSync(path.join(ROOT, 'apps/chat/renderer.js'), 'utf8');
  const chatHtml = fs.readFileSync(path.join(ROOT, 'apps/chat/index.html'), 'utf8');
  const messageJs = fs.readFileSync(path.join(ROOT, 'ui/chat-message.js'), 'utf8');
  const messageCss = fs.readFileSync(path.join(ROOT, 'ui/chat-message.css'), 'utf8');
  const copyDoc = fs.readFileSync(path.join(ROOT, 'docs/x10-copy.md'), 'utf8');

  test('#24 用户消息右对齐圆角气泡 + CH 头像（主应用 + 独立聊天 App）', () => {
    assert(shellCss.includes('.v32-me-row') && shellCss.includes('width: fit-content') && shellCss.includes('max-width: 70%'));
    assert(shellJs.includes("avatar.textContent = 'CH'") && indexHtml.includes('makeOwnerMessage'));
    assert(chatCss.includes('.msg.user .me-av') && chatCss.includes('max-width: 70%'));
    assert(chatJs.includes('<span class="me-av">CH</span>'));
  });

  test('#25 成员回复头像固定 28px 正圆且不压缩（flex-shrink: 0）', () => {
    assert(shellCss.includes('min-width: 28px') && shellCss.includes('flex-shrink: 0'));
    assert(chatCss.includes('.msg.assistant .who .vdot') && chatCss.includes('flex-shrink: 0'));
  });

  test('#29 ChatGPT 风格无卡片无边框 + 完整 Markdown + 代码块复制 + 悬停操作 + 取消默认折叠', () => {
    assert(shellCss.includes('background: transparent;') && messageCss.includes('.v32-reply-actions-host:hover'));
    assert(messageJs.includes('v32-md-pre') && messageJs.includes('v32-md-table') && messageJs.includes('v32-md-code-copy'));
    assert(shellJs.includes('window.UiChatMessage') && chatJs.includes('window.UiChatMessage'));
    assert(!messageJs.includes('展开全部'));
  });

  test('#30 非视觉模型发图前提示 + 发给模型时带 X4 说明', () => {
    assert(shellJs.includes('updateNonVisionImageHint') && shellJs.includes('看不了图，可以发给 Kimi/豆包/GPT'));
    assert(mainSrc.includes('targetSupportsVision') && mainSrc.includes('当前模型不支持看图'));
  });

  test('#31 纯发图不往用户气泡注入「请看我附的 N 张图片。」', () => {
    assert(!shellJs.includes('box.value = `请看我附的'));
    assert(mainSrc.includes('content: incomingText,'));
    assert(indexHtml.includes('hasStagedImgs'));
  });

  test('#32 全 App 去 AI 小字 + docs/x10-copy.md + 闲聊自然口径', () => {
    assert(indexHtml.includes('placeholder="说点什么"'));
    assert(chatHtml.includes('placeholder="说点什么"'));
    assert(copyDoc.includes('X10 全 App 去 AI 小字清单'));
    assert(skillMd.includes('绝不自报当前模式或状态'));
  });

  test('#35 联网开关高亮胶囊 + 传给主进程 + 删除 P1-5 项目禁用改写', () => {
    assert.match(shellCss, /\.v32-tog\.on \{[^}]*background: var\(--theme-selected\);[^}]*border-radius: 999px;/);
    assert(indexHtml.includes('webSearch,') && shellJs.includes('getWebSearchOn'));
    assert(!mainSrc.includes('项目群内已禁用联网模式'));
    assert(mainSrc.includes('explicitWebSearch === true') && mainSrc.includes('isSocialTurn(lastUser)'));
  });

  test('#36 侧栏悬停展开去亮边/滚动条/分隔线 + 文件夹提示展开隐藏', () => {
    assert(shellCss.includes('body.folded .v32-side') && shellCss.includes('border: 0;'));
    assert(shellCss.includes('scrollbar-width: none;'));
    assert(shellJs.includes('syncFolderTooltip'));
  });

  test('#37 新对话按钮与 ⌘N 新建空白闲聊并保留历史对话', () => {
    assert(shellJs.includes('startNewCasualConversation') && shellJs.includes('CASUAL_HISTORY_KEY'));
    assert(shellJs.includes("String(ev.key || '').toLowerCase() === 'n'"));
    assert(shellJs.includes('openCasualHistoryItem'));
  });

  for (const t of tests) {
    try {
      t.fn();
      console.log(`PASS: ${t.name}`);
      passed += 1;
    } catch (e) {
      console.error(`FAIL: ${t.name}\n  ${e && e.stack ? e.stack : e}`);
      failed += 1;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  runTests();
}

module.exports = { runTests };
