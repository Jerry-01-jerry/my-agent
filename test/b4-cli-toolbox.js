'use strict';

require('./_isolate-env');

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');

const realRunS1 = require('../cli/real-run-s1');
const cli = require('../cli/my-agent');
const apiWriter = require('../workers/api-writer');

function makeTempDir(prefix = 'my-agent-b4-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const tests = [
  {
    name: 'S1R 回归：--also=kimi,doubao 等号参数解析与独立子进程必打印并写日志',
    async fn() {
      const parsed = realRunS1.parseCliArgs(['--stub', '--also=kimi,doubao', '--min-interval-ms=50', '--log=/tmp/s1-eq.log']);
      assert.deepStrictEqual(parsed.also, ['kimi', 'doubao']);
      assert.strictEqual(parsed.minCallIntervalMs, 50);
      assert.strictEqual(parsed.logPath, path.resolve('/tmp/s1-eq.log'));

      const tmpDir = makeTempDir('my-agent-s1r-eq-');
      const logPath = path.join(tmpDir, 'real-run-s1.log');
      const res = spawnSync(
        process.execPath,
        [path.resolve(__dirname, '..', 'cli', 'real-run-s1.js'), '--stub', '--also=kimi,doubao', '--min-interval-ms=50', `--log=${logPath}`],
        { encoding: 'utf8', timeout: 20000 }
      );
      assert.strictEqual(res.status, 0, `unexpected exit ${res.status}: ${res.stderr}`);
      assert.ok(res.stdout.includes('S1 真跑启动'), 'must print startup banner');
      assert.ok(res.stdout.includes('4 passed, 0 failed'), `missing summary in stdout: ${res.stdout}`);
      assert.ok(fs.existsSync(logPath), 'log file must exist');
      const logText = fs.readFileSync(logPath, 'utf8');
      assert.ok(logText.includes('case1-kimi') && logText.includes('case1-doubao'), 'log must contain kimi & doubao cases');
    },
  },
  {
    name: '工具箱注册进内置写手：create_pptx / create_report / generate_image 付费档红线拦截',
    async fn() {
      assert.ok(Array.isArray(apiWriter.TOOLBOX_TOOL_DEFS) && apiWriter.TOOLBOX_TOOL_DEFS.length === 3);
      assert.ok(Array.isArray(apiWriter.TOOLBOX_TASK_CAPABILITIES) && apiWriter.TOOLBOX_TASK_CAPABILITIES.length === 3);

      const sandboxDir = makeTempDir('my-agent-b4-tb-');
      let turn = 0;
      let paidCardSeen = false;
      const stubProvider = {
        id: 'deepseek',
        label: 'DeepSeek 桩',
        family: 'deepseek',
        supportsToolCalls: true,
        DEFAULT_MODEL: 'deepseek-v4.1-flash',
        getProjectConfig: () => ({ key: 'sk-b4-tb-stub', model: 'deepseek-v4.1-flash' }),
        replayAssistant: (m) => m,
        projectChat: async (messages) => {
          turn += 1;
          if (turn === 1) {
            // 验证系统提示词已提示内置工具箱
            assert.ok(String(messages[0].content).includes('create_pptx'));
            return {
              ok: true,
              observedModel: 'deepseek-v4.1-flash',
              usage: { inputTokens: 200, outputTokens: 120, totalTokens: 320 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'tb_1',
                    type: 'function',
                    function: {
                      name: 'create_pptx',
                      arguments: JSON.stringify({
                        path: 'hnust.pptx',
                        title: '湖南科技大学简介',
                        slides: [
                          { layout: 'cover', title: '湖南科技大学简介', subtitle: '工具箱直出' },
                          { layout: 'bullets', title: '学校概况', bullets: ['位于湘潭', '理工文多学科协调发展'] },
                        ],
                      }),
                    },
                  },
                  {
                    id: 'tb_2',
                    type: 'function',
                    function: {
                      name: 'create_report',
                      arguments: JSON.stringify({
                        path: 'summary.docx',
                        format: 'docx',
                        title: '项目报告',
                        sections: [{ heading: '概述', body: '内置写手直接调用工具箱生成。' }],
                      }),
                    },
                  },
                  {
                    id: 'tb_3',
                    type: 'function',
                    function: {
                      name: 'generate_image',
                      arguments: JSON.stringify({
                        path: 'cover.png',
                        prompt: '校园航拍插画',
                        tier: 'paid',
                        model: 'cogview-4',
                        reason: '高清封面',
                      }),
                    },
                  },
                ],
              },
            };
          }
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 260, outputTokens: 40, totalTokens: 300 },
            message: { role: 'assistant', content: 'PPT 与 Word 报告已生成；付费生图已按红线拦截。' },
          };
        },
      };

      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        provider: stubProvider,
        hostConfig: { apiKey: 'sk-b4-tb-stub' },
        sandboxDir,
        task: { goal: '生成 PPT 与报告，并测试付费图红线' },
        enableWebTools: false,
        enableMcp: false,
        confirmPaidImage: async (card) => {
          paidCardSeen = Boolean(card && card.model === 'cogview-4');
          return false; // 拒绝付费生图
        },
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(paidCardSeen, true, 'paid image confirmation callback must be invoked');
      assert.ok(fs.existsSync(path.join(sandboxDir, 'hnust.pptx')), 'hnust.pptx should be created');
      assert.ok(fs.existsSync(path.join(sandboxDir, 'summary.docx')), 'summary.docx should be created');
      assert.ok(!fs.existsSync(path.join(sandboxDir, 'cover.png')), 'rejected paid image must not be written');
      assert.ok(res.confirmedWrites.includes('hnust.pptx'));
      assert.ok(res.confirmedWrites.includes('summary.docx'));
    },
  },
  {
    name: '终端 CLI 非交互模式（-p / --dir）：合并前问 y/n，拒绝零写入，同意后交付',
    async fn() {
      const targetDir = makeTempDir('my-agent-b4-nonint-');
      const logs = [];
      let askedMerge = false;

      // 1) 拒绝合并 -> 目标目录零写入
      const rejected = await cli.executeCliTask({
        prompt: '做一个显示今天日期的网页',
        dir: targetDir,
        provider: 'deepseek',
        stub: true,
        askYesNo: async (q) => {
          if (q.includes('合并确认')) askedMerge = true;
          return false;
        },
        onLog: (m) => logs.push(m),
      });
      assert.strictEqual(rejected.ok, true);
      assert.strictEqual(rejected.merged, false);
      assert.strictEqual(askedMerge, true);
      assert.ok(!fs.existsSync(path.join(targetDir, 'index.html')), 'must not write target dir when merge rejected');

      // 2) 同意合并 -> 写入目标目录并生成运行日志
      const logPath = path.join(targetDir, 'run.log');
      const accepted = await cli.executeCliTask({
        prompt: '做一个显示今天日期的网页',
        dir: targetDir,
        provider: 'deepseek',
        stub: true,
        logPath,
        askYesNo: async () => true,
        onLog: () => {},
      });
      assert.strictEqual(accepted.ok, true);
      assert.strictEqual(accepted.merged, true);
      assert.ok(fs.existsSync(path.join(targetDir, 'index.html')));
      assert.ok(fs.existsSync(logPath));
    },
  },
  {
    name: '终端 CLI 红线确认：删除文件、花钱超预算、工具箱生成 PPT 均可问 y/n 生效',
    async fn() {
      const targetDir = makeTempDir('my-agent-b4-redline-');
      fs.writeFileSync(path.join(targetDir, 'old.txt'), 'to be deleted', 'utf8');

      // 删除红线：拒绝删除但同意合并 -> old.txt 保留，index.html 写入
      const questions = [];
      const resDelDenied = await cli.executeCliTask({
        prompt: '删除 old.txt 并新建网页',
        dir: targetDir,
        provider: 'deepseek',
        stub: true,
        allowedDeletes: ['old.txt'],
        askYesNo: async (q) => {
          questions.push(q);
          if (q.includes('删除红线确认')) return false;
          return true;
        },
        onLog: () => {},
      });
      assert.strictEqual(resDelDenied.ok, true);
      assert.strictEqual(resDelDenied.merged, true);
      assert.ok(questions.some((q) => q.includes('删除红线确认')));
      assert.ok(fs.existsSync(path.join(targetDir, 'old.txt')), 'old.txt must survive when delete denied');
      assert.ok(fs.existsSync(path.join(targetDir, 'index.html')));

      // 花钱红线：阈值设为 0.0001 分（必触发），拒绝 -> 取消合并
      let askedBudget = false;
      const budgetDir = makeTempDir('my-agent-b4-budget-');
      const resBudgetDenied = await cli.executeCliTask({
        prompt: '做一份 PPT',
        dir: budgetDir,
        provider: 'deepseek',
        stub: true,
        maxSpendFen: 0.0001,
        askYesNo: async (q) => {
          if (q.includes('花钱红线提醒')) askedBudget = true;
          return false;
        },
        onLog: () => {},
      });
      assert.strictEqual(askedBudget, true);
      assert.strictEqual(resBudgetDenied.merged, false);
      assert.strictEqual(resBudgetDenied.cancelledReason, 'BUDGET_REJECTED');

      // CLI 通过工具箱直出 PPT 并交付
      const pptDir = makeTempDir('my-agent-b4-ppt-');
      const resPpt = await cli.executeCliTask({
        prompt: '做一份演示文稿 PPT',
        dir: pptDir,
        provider: 'deepseek',
        stub: true,
        yes: true,
        onLog: () => {},
      });
      assert.strictEqual(resPpt.ok, true);
      assert.strictEqual(resPpt.merged, true);
      assert.ok(fs.existsSync(path.join(pptDir, 'demo.pptx')));
    },
  },
  {
    name: '终端 CLI 交互模式（REPL）支持 /help、/status、/provider、/exit 命令',
    async fn() {
      const input = new PassThrough();
      const output = new PassThrough();
      let captured = '';
      output.on('data', (c) => { captured += c.toString('utf8'); });

      const replPromise = cli.runInteractiveRepl(
        { dir: makeTempDir('my-agent-b4-repl-'), provider: 'deepseek', stub: true },
        { input, output }
      );
      input.write('/help\n/provider kimi\n/status\n/exit\n');
      input.end();

      const r = await replPromise;
      assert.strictEqual(r.ok, true);
      assert.ok(captured.includes('交互模式'));
      assert.ok(captured.includes('已切换写手提供方：kimi'));
      assert.ok(captured.includes('写手：kimi'));
      assert.ok(captured.includes('已退出 my-agent 终端'));
    },
  },
  {
    name: '按活的类型分配轮数与工具上限：PPT/报告至少覆盖考卷 t14（17 轮/16 次工具），且允许显式覆盖',
    async fn() {
      const pptBudget = apiWriter.resolveTaskBudget({ prompt: '做一份 5 页介绍湖南科技大学的 PPT' });
      assert.strictEqual(pptBudget.taskType, 'ppt');
      assert.ok(pptBudget.maxTurns >= 17, `PPT maxTurns 应 >= 17，实际 ${pptBudget.maxTurns}`);
      assert.ok(pptBudget.maxToolCalls >= 16, `PPT maxToolCalls 应 >= 16，实际 ${pptBudget.maxToolCalls}`);

      const reportBudget = apiWriter.resolveTaskBudget({ prompt: '生成一份项目复盘报告 docx 和 pdf' });
      assert.strictEqual(reportBudget.taskType, 'report');
      assert.ok(reportBudget.maxTurns >= 17, `报告 maxTurns 应 >= 17，实际 ${reportBudget.maxTurns}`);
      assert.ok(reportBudget.maxToolCalls >= 16, `报告 maxToolCalls 应 >= 16，实际 ${reportBudget.maxToolCalls}`);

      const uiBudget = apiWriter.resolveTaskBudget({ prompt: '做一个宣传网页' });
      assert.strictEqual(uiBudget.taskType, 'ui');
      assert.ok(uiBudget.maxTurns >= 17 && uiBudget.maxToolCalls >= 16);

      const roBudget = apiWriter.resolveTaskBudget({ prompt: '分析代码结构', mode: 'read-only' });
      assert.strictEqual(roBudget.taskType, 'readonly');
      assert.strictEqual(roBudget.maxTurns, 8);

      const codeBudget = apiWriter.resolveTaskBudget({ prompt: '给 lib/num.js 加一个 clamp 函数' });
      assert.strictEqual(codeBudget.taskType, 'code');
      assert.strictEqual(codeBudget.maxTurns, 12);

      const parsed = cli.parseCliArgs(['-p', '做一份 PPT', '--max-turns=22', '--max-tool-calls=25']);
      assert.strictEqual(parsed.maxTurns, 22);
      assert.strictEqual(parsed.maxToolCalls, 25);
      const overrideBudget = apiWriter.resolveTaskBudget({
        prompt: parsed.prompt,
        maxTurns: parsed.maxTurns,
        maxToolCalls: parsed.maxToolCalls,
      });
      assert.strictEqual(overrideBudget.maxTurns, 22);
      assert.strictEqual(overrideBudget.maxToolCalls, 25);
    },
  },
  {
    name: '失败也要写日志并写明停在哪一步（MAX_TURNS_EXCEEDED 回归）',
    async fn() {
      const targetDir = makeTempDir('my-agent-b4-fail-log-');
      const logPath = path.join(targetDir, 'failed-run.log');
      let turn = 0;
      const endlessProvider = {
        id: 'deepseek',
        label: 'DeepSeek 死循环桩',
        family: 'deepseek',
        supportsToolCalls: true,
        DEFAULT_MODEL: 'deepseek-chat',
        getProjectConfig: () => ({ key: 'sk-fail-log-stub', model: 'deepseek-chat' }),
        replayAssistant: (m) => m,
        projectChat: async () => {
          turn += 1;
          return {
            ok: true,
            observedModel: 'deepseek-chat',
            usage: { inputTokens: 150, outputTokens: 60, totalTokens: 210 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: `loop_${turn}`,
                type: 'function',
                function: {
                  name: turn === 1 ? 'write_file' : 'list_files',
                  arguments: turn === 1
                    ? JSON.stringify({ path: 'draft.txt', content: 'partial work' })
                    : JSON.stringify({ path: '.' }),
                },
              }],
            },
          };
        },
      };

      const res = await cli.executeCliTask({
        prompt: '做一份 5 页介绍湖南科技大学的 PPT',
        dir: targetDir,
        provider: 'deepseek',
        maxTurns: 2,
        logPath,
        yes: true,
        providerOverride: endlessProvider,
        hostConfigOverride: { deepseek: { apiKey: 'sk-fail-log-stub' } },
        onLog: () => {},
      });

      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.error, 'MAX_TURNS_EXCEEDED');
      assert.ok(res.stoppedAt && res.stoppedAt.includes('list_files'), `stoppedAt 应包含最后步骤，实际：${res.stoppedAt}`);
      assert.ok(fs.existsSync(logPath), '失败时也必须写出日志文件');

      const logText = fs.readFileSync(logPath, 'utf8');
      assert.ok(logText.includes('状态：FAILED'), '日志应标明 FAILED');
      assert.ok(logText.includes('失败原因：[MAX_TURNS_EXCEEDED]'), '日志应记录失败原因');
      assert.ok(logText.includes('停在哪一步：'), '日志应记录停在哪一步');
      assert.ok(logText.includes('list_files'), '日志应记录最后停留的工具调用');
      assert.ok(logText.includes('draft.txt'), '日志应列出沙箱内已产生但未合并的文件');
      assert.ok(!logText.includes('sk-fail-log-stub'), '日志中不得泄露 key');
    },
  },
  {
    name: '事实数字来源核查：deck.json 写数字无来源网址会提示，CLI 日志列出每个数字与来源网址',
    async fn() {
      const harnessTools = require('../workers/harness-tools');
      const sampleJson = JSON.stringify({
        query: {
          search: [
            { title: '湖南科技大学', snippet: '肇始于1949年，2003年合并组建，位于湖南省湘潭市' },
          ],
        },
      });
      const parsedSearch = harnessTools.parseWikipediaSearchJson(sampleJson, 'zh', 3);
      assert.strictEqual(parsedSearch.length, 1);
      assert.ok(parsedSearch[0].url.startsWith('https://zh.wikipedia.org/wiki/'));

      const badDeck = JSON.stringify({
        title: '高校简介',
        slides: [
          { title: '学校概况', bullets: ['创办于1958年', '在校生3.6万人'] },
        ],
        sources: ['公开资料'],
      });
      const badHints = apiWriter.collectContentHints('deck.json', badDeck);
      assert.ok(badHints.some((h) => h.includes('来源网址')), `应提示缺少来源网址，实际：${badHints.join(';')}`);

      const goodDeck = JSON.stringify({
        title: '湖南科技大学简介',
        slides: [
          { title: '学校概况', bullets: ['1949年肇始、2003年合并', '拥有9个博士点'] },
        ],
        sources: ['https://www.hnust.edu.cn/xxgk/xxjj/index.htm'],
      });
      const goodHints = apiWriter.collectContentHints('deck.json', goodDeck);
      assert.ok(!goodHints.some((h) => h.includes('来源网址')), `有来源网址时不应报缺来源，实际：${goodHints.join(';')}`);

      const targetDir = makeTempDir('my-agent-b4-fact-log-');
      const logPath = path.join(targetDir, 'fact-run.log');
      let turn = 0;
      const factProvider = {
        id: 'deepseek',
        label: 'DeepSeek 事实桩',
        family: 'deepseek',
        supportsToolCalls: true,
        DEFAULT_MODEL: 'deepseek-chat',
        getProjectConfig: () => ({ key: 'sk-fact-stub', model: 'deepseek-chat' }),
        replayAssistant: (m) => m,
        projectChat: async () => {
          turn += 1;
          if (turn === 1) {
            return {
              ok: true,
              observedModel: 'deepseek-chat',
              usage: { inputTokens: 180, outputTokens: 90, totalTokens: 270 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'fact_w1',
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ path: 'deck.json', content: goodDeck }),
                  },
                }],
              },
            };
          }
          return {
            ok: true,
            observedModel: 'deepseek-chat',
            usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
            message: { role: 'assistant', content: '已生成带官方来源网址的 deck.json。' },
          };
        },
      };

      const res = await cli.executeCliTask({
        prompt: '做一份 5 页介绍湖南科技大学的 PPT',
        dir: targetDir,
        provider: 'deepseek',
        offline: true,
        yes: true,
        logPath,
        providerOverride: factProvider,
        hostConfigOverride: { deepseek: { apiKey: 'sk-fact-stub' } },
        onLog: () => {},
      });
      assert.strictEqual(res.ok, true);
      const logText = fs.readFileSync(logPath, 'utf8');
      assert.ok(logText.includes('事实数字与来源核对（来自 deck.json）'), '日志应包含事实数字与来源核对段');
      assert.ok(logText.includes('1949年') && logText.includes('2003年') && logText.includes('9个'), '日志应列出每个事实数字');
      assert.ok(logText.includes('https://www.hnust.edu.cn/xxgk/xxjj/index.htm'), '日志应列出来源网址');
    },
  },
];

async function run() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL: ${t.name}\n`, err && err.stack ? err.stack : err);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) {
  run();
}

module.exports = { run };
