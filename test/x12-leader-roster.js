'use strict';
require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { createSpacesManager } = require(path.join(ROOT, 'project/spaces'));

function runTests() {
  let passed = 0;
  let failed = 0;
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  const leaderInline = fs.readFileSync(path.join(ROOT, 'ui/leader-inline.js'), 'utf8');
  const shellJs = fs.readFileSync(path.join(ROOT, 'ui/shell.js'), 'utf8');
  const shellCss = fs.readFileSync(path.join(ROOT, 'ui/shell.css'), 'utf8');
  const runJs = fs.readFileSync(path.join(ROOT, 'project/run.js'), 'utf8');
  const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const preloadJs = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');

  test('新建项目第一步选项目经理（默认 DeepSeek），初始主群仅老板 + 项目经理', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'x12-spaces-'));
    const projDir = path.join(tmp, 'demo-proj');
    fs.mkdirSync(projDir, { recursive: true });
    const mgr = createSpacesManager({
      appRoot: ROOT,
      spacesDir: path.join(tmp, 'spaces'),
      providerOrder: ['deepseek', 'kimi', 'doubao', 'openai'],
    });
    const created = mgr.createSpace({ rawDir: projDir, name: 'Demo', leaderProviderId: 'kimi' });
    assert.strictEqual(created.ok, true);
    assert.deepStrictEqual(created.space.memberIds, ['kimi']);
    assert.strictEqual(created.space.leaderBinding.providerId, 'kimi');
  });

  test('批准计划或 @ 拉人调用 admitMembers 后成员进入主群与私聊列表', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'x12-admit-'));
    const projDir = path.join(tmp, 'demo-proj2');
    fs.mkdirSync(projDir, { recursive: true });
    const mgr = createSpacesManager({
      appRoot: ROOT,
      spacesDir: path.join(tmp, 'spaces'),
      providerOrder: ['deepseek', 'kimi', 'doubao', 'openai'],
    });
    const created = mgr.createSpace({ rawDir: projDir, name: 'Demo2' });
    assert.deepStrictEqual(created.space.memberIds, ['deepseek']);
    const admitted = mgr.admitMembers(created.spaceId, ['kimi', 'openai']);
    assert.strictEqual(admitted.ok, true);
    assert.deepStrictEqual(admitted.memberIds, ['deepseek', 'kimi', 'openai']);
    assert(mainJs.includes("ipcMain.handle('space:admitMembers'"));
    assert(preloadJs.includes('spaceAdmitMembers'));
    assert(shellJs.includes('spaceAdmitMembers'));
  });

  // X26 文案：开工成员区保留换人和移除操作。
  test('计划卡内含开工成员区（可换人/移除，批准后拉人进群）', () => {
    assert(leaderInline.includes('v32-plan-roster') && leaderInline.includes('开工成员'));
    assert(leaderInline.includes('v32-roster-sel') && leaderInline.includes('v32-roster-rm'));
    assert(leaderInline.includes('window.api.spaceAdmitMembers'));
  });

  test('#33 项目经理私聊与成员私聊隐藏群聊专属选项（选人下拉与右上更多）', () => {
    assert(shellJs.includes("const isDmView = activeView === 'leader' || (sel !== 'group' && sel !== 'auto')"));
    // Muse 12-06 00:40 裁定 #64：主群也隐藏该切换，闲聊页原有模式入口保留。
    assert(shellJs.includes("elModeBtn.style.display = isProj || isDmView ? 'none' : ''"));
    assert(shellJs.includes("elHdMore.style.display = isDmView ? 'none' : ''"));
  });

  test('#34 空输入框点「出计划」自动汇总近期对话，且讨论快路返回 suggestPlan', () => {
    assert(shellJs.includes('按我们刚才讨论的需求出计划'));
    assert(runJs.includes('suggestPlan'));
  });

  test('#38/#39 项目经理闲聊走快路（去纯讨论模式 + 带历史 + 流式）与跳动三点/思考折叠样式', () => {
    assert(!runJs.includes('当前为纯讨论模式，不要生成正式派工计划'));
    assert(runJs.includes('fastChat: true') && runJs.includes("type: 'leader_delta'"));
    const messageCss = fs.readFileSync(path.join(ROOT, 'ui/chat-message.css'), 'utf8');
    assert(messageCss.includes('.v32-typing-dots') && messageCss.includes('.v32-think-box'));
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
