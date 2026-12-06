if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function source(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

module.exports = async function runRound9k(test) {
  await test('R9K-1 切入项目群默认展示群聊', async () => {
    const html = source('index.html');
    const script = html.slice(html.indexOf('  async function loadSpacesList'), html.indexOf('  async function loadQuota'));
    const state = {
      window: { api: {} }, currentSelectionRevision: 1, currentSpaceId: 'casual',
      selection: 'auto', modeBySpace: new Map(), bufferedGroupEvents: [], clearRoutingStep() {}, syncGroupMembersSelection() {},
      loadSingleStateSnapshot() {}, loadGroupStateSnapshot() {}, refreshComposer() {},
    };
    await vm.runInNewContext(script + '\nonSwitchSpace({spaceId:"project-a", selectionRevision:2})', state);
    assert.equal(state.selection, 'group');
  });
  await test('R9K-2 运行横幅显示实际降级原因', () => {
    const html = source('leader.html');
    const script = html.slice(html.indexOf('        const ws = projRun.writerSandbox'), html.indexOf("        planIssuesEl.style.display = 'none'", html.indexOf('        const runScopeLabel')));
    const planNoticeEl = {};
    const writerSandbox = { reason: '读取自检失败', webSearchReason: '搜索自检失败', selfTestReason: '测试自检失败', packageInstallReason: '装包自检失败' };
    vm.runInNewContext(script, { projRun: { writerSandbox }, planNoticeEl });
    for (const reason of Object.values(writerSandbox)) assert.ok(planNoticeEl.textContent.includes(reason), reason);
  });
  await test('R9K-3 GPT 后端故障提示与脱敏详情分开', () => {
    const { formatCodexServiceError } = require('../providers/openai');
    const failure = formatCodexServiceError('CLI_FAILED', 'workspace routing discovery failed https://example.test/?key=secret123');
    assert.match(failure.detail, /GPT 服务暂不可用/);
    assert.match(failure.technicalDetail, /workspace routing discovery failed/);
    assert.doesNotMatch(failure.technicalDetail, /secret123/);
    assert.equal(formatCodexServiceError('AUTH', 'not logged in'), null);
  });
  await test('R9K-4 X26 文案：无评审专家时说明应去哪儿添加 AI', () => {
    const modal = source('main.js').split("title: '缺少评审专家'")[1].split('if (!confirmed)')[0];
    assert.ok(modal.includes('设置里的 AI 账户') && modal.includes('会等评审'));
  });
  await test('R9K-5 PROJECT.md 仅在装包退回时记录原因', () => {
    const { renderProjectMdManagedSection } = require('../project/run');
    const writerSandbox = { restrictedRead: true, packageInstallReason: '代理自检失败' };
    const render = () => renderProjectMdManagedSection({ draft: { writerSandbox } });
    assert.match(render(), /代理自检失败/);
    writerSandbox.packageInstallEnabled = true;
    assert.doesNotMatch(render(), /代理自检失败/);
  });
  await test('R9K-6 四个调用方统一使用有界进程组清理', () => {
    for (const file of ['workers/dsh.js', 'workers/codex.js', 'project/test-runner.js', 'providers/quota.js']) {
      assert.ok(!source(file).includes('killProcAndWait') && source(file).includes('await killCliProcGroup(child'), file);
    }
    // 子进程内仅有写手超时定时器维持事件循环。旧实现会静默 exit 0。
    const probe = require('node:child_process').spawnSync(process.execPath, ['-e', `
      const { EventEmitter } = require('node:events');
      const { createCodexWorker } = require('./workers/codex');
      const worker = createCodexWorker({
        binFinder: () => '/fake/codex',
        spawnFn: () => Object.assign(new EventEmitter(), { pid: 0, kill() {} }),
      });
      worker.start({ mode: 'read-only' }, { realPath: process.cwd() }, { timeoutMs: 20 })
        .result.then(result => console.log(result.error));
    `], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 5000 });
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), 'TIMEOUT');
  });
};

if (require.main === module) {
  const { test } = require('node:test');
  module.exports(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
