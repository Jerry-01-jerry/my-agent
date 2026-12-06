#!/usr/bin/env node
'use strict';
// S1R：S1 真跑脚本（不开 App，直接走 workers/ 内置写手生产链，供老板终端真跑并输出 docs/real-run-s1.log）
//
// 安全约束：
// ① 本脚本绝不直接打开、读取或打印 .env 文件；凭据完全走 providers/loadHostReviewerConfig() 正常产品读法；
// ② 所有错误文本与输出经过 redactSecrets 脱敏，绝不把 key 写入日志或终端；
// ③ 默认在系统临时目录创建独立工作目录，不污染仓库源码。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const providersIndex = require('../providers');
const { runApiWriterLoop, redactSecrets } = require('../workers/api-writer');
const { computeLineHash } = require('../workers/harness-tools');

const DEFAULT_LOG_PATH = path.resolve(__dirname, '..', 'docs', 'real-run-s1.log');

// 粗略估算花费（单位：分，仅供参考，不同厂商按官网公开单价估算）
function estimateCostFen(providerId, usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const inp = Number(usage.inputTokens) || 0;
  const out = Number(usage.outputTokens) || 0;
  const id = String(providerId || '').toLowerCase();
  // 每百万 token 人民币（元）：[输入, 输出]
  const ratesYuanPerM = {
    deepseek: [2, 8],
    kimi: [4, 16],
    doubao: [0.8, 2],
    gemini: [9, 36],
    zhipu: [1, 4],
    openai: [18, 72],
  }[id] || [4, 16];
  const yuan = (inp * ratesYuanPerM[0] + out * ratesYuanPerM[1]) / 1e6;
  return Math.round(yuan * 10000) / 100; // 分（保留两位小数）
}

function buildMediumProject(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'AGENTS.md'),
    '# 项目规范\n- 所有金额函数统一以分（整数）返回。\n- 修改后必须运行 `node tests/run.js` 验证退出码为 0。\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'PROJECT.md'),
    '# Campus Ledger\n学生社团经费小账本模块，负责计价、折扣与汇总。\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'pricing.js'),
    [
      'function calcSubtotalFen(items) {',
      '  let total = 0;',
      '  for (const item of items) {',
      '    total += item.priceFen * item.qty;',
      '  }',
      '  return total;',
      '}',
      '',
      'function calcDiscountFen(subtotalFen, memberTier) {',
      '  if (memberTier === "vip") return Math.floor(subtotalFen * 0.1);',
      '  return 0;',
      '}',
      '',
      'function calcFinalFen(items, memberTier) {',
      '  const sub = calcSubtotalFen(items);',
      '  return sub - calcDiscountFen(sub, memberTier);',
      '}',
      '',
      'module.exports = { calcSubtotalFen, calcDiscountFen, calcFinalFen };',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'ledger.js'),
    [
      'const { calcFinalFen } = require("./pricing");',
      '',
      'function createReceipt(title, items, memberTier) {',
      '  return {',
      '    title,',
      '    memberTier,',
      '    finalFen: calcFinalFen(items, memberTier),',
      '  };',
      '}',
      '',
      'module.exports = { createReceipt };',
      '',
    ].join('\n'),
    'utf8'
  );
  // 较长的业务归档记录文件：写手读取后配合调低的压缩阈值，必触发一次上下文压缩
  fs.writeFileSync(
    path.join(dir, 'src', 'notes.txt'),
    Array.from({ length: 160 }, (_, i) =>
      `archive-${String(i + 1).padStart(3, '0')}: 社团财务归档说明记录编号 R-${2000 + i}，经办人备注与预算核对摘要内容占位`
    ).join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'tests', 'run.js'),
    [
      'const assert = require("assert");',
      'const { calcFinalFen } = require("../src/pricing");',
      'const { createReceipt } = require("../src/ledger");',
      'assert.strictEqual(calcFinalFen([{ priceFen: 1000, qty: 2 }], "vip"), 1800);',
      'assert.strictEqual(calcFinalFen([{ priceFen: 1000, qty: 2 }], "student"), 1600);',
      'assert.strictEqual(createReceipt("招新物料", [{ priceFen: 500, qty: 4 }], "student").finalFen, 1600);',
      'console.log("ALL_CAMPUS_LEDGER_TESTS_PASSED");',
      '',
    ].join('\n'),
    'utf8'
  );
}

function listFilesRelative(rootDir) {
  const out = [];
  const walk = (absDir, relPrefix) => {
    let entries = [];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (_) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(absDir, ent.name);
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile()) {
        const size = fs.statSync(abs).size;
        out.push({ path: rel, bytes: size });
      }
    }
  };
  walk(rootDir, '');
  return out;
}

function runHostVerify(cwd, commandArgs) {
  const res = spawnSync(process.execPath, commandArgs, {
    cwd,
    env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: os.tmpdir(), TMPDIR: os.tmpdir() },
    encoding: 'utf8',
    timeout: 20000,
  });
  return {
    exitCode: typeof res.status === 'number' ? res.status : -1,
    stdout: String(res.stdout || '').trim().slice(0, 400),
    stderr: String(res.stderr || '').trim().slice(0, 400),
  };
}

// 桩模型（仅 --stub 自测使用，验证整条脚本流程能完整跑完）
function createStubProvider(providerId, scenario, sandboxDir) {
  const observedModelMap = {
    deepseek: 'deepseek-v4.1-flash',
    kimi: 'kimi-k2-0905-preview',
    doubao: 'doubao-seed-2.0',
    gemini: 'gemini-2.5-pro',
    zhipu: 'glm-5',
  };
  const observedModel = observedModelMap[providerId] || `${providerId}-stub-v1`;
  let turn = 0;

  return {
    id: providerId,
    label: `${providerId} 桩`,
    family: providerId,
    supportsToolCalls: true,
    DEFAULT_MODEL: observedModel,
    getProjectConfig: () => ({ key: `sk-stub-${providerId}-0001`, model: observedModel }),
    replayAssistant: (m) => m,
    projectChat: async (messages) => {
      turn += 1;
      if (scenario === 'empty-date-page') {
        if (turn === 1) {
          return {
            ok: true,
            observedModel,
            usage: { inputTokens: 320, outputTokens: 180, totalTokens: 500 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 's1_w1',
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({
                      path: 'index.html',
                      content: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>今日日期</title></head><body><h1>今天日期</h1><p id="today"></p><script>const d=new Date();document.getElementById("today").textContent=d.toLocaleDateString("zh-CN",{year:"numeric",month:"long",day:"numeric",weekday:"long"});</script></body></html>\n',
                    }),
                  },
                },
                {
                  id: 's1_w2',
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({
                      path: 'test.js',
                      content: 'const fs=require("fs");const assert=require("assert");const html=fs.readFileSync("index.html","utf8");assert.ok(html.includes("new Date")&&html.includes("today"));console.log("DATE_PAGE_OK");\n',
                    }),
                  },
                },
              ],
            },
          };
        }
        if (turn === 2) {
          return {
            ok: true,
            observedModel,
            usage: { inputTokens: 480, outputTokens: 35, totalTokens: 515 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 's1_t1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node test.js' }) } }],
            },
          };
        }
        return {
          ok: true,
          observedModel,
          usage: { inputTokens: 520, outputTokens: 30, totalTokens: 550 },
          message: { role: 'assistant', content: '已生成显示今天日期的 index.html 与 test.js 并测试通过。' },
        };
      }

      // scenario === 'medium-compact'
      if (turn === 1) {
        return {
          ok: true,
          observedModel,
          usage: { inputTokens: 350, outputTokens: 35, totalTokens: 385 },
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 's2_r1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/notes.txt' }) } }],
          },
        };
      }
      if (turn === 2) {
        return {
          ok: true,
          observedModel,
          usage: { inputTokens: 1600, outputTokens: 35, totalTokens: 1635 },
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 's2_r2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/ledger.js' }) } }],
          },
        };
      }
      if (turn === 3) {
        return {
          ok: true,
          observedModel,
          usage: { inputTokens: 1700, outputTokens: 35, totalTokens: 1735 },
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 's2_g1', type: 'function', function: { name: 'grep_files', arguments: JSON.stringify({ pattern: 'memberTier === "vip"', glob: 'src/*.js' }) } }],
          },
        };
      }
      if (turn === 4) {
        const pricingLines = fs.readFileSync(path.join(sandboxDir, 'src', 'pricing.js'), 'utf8').split('\n');
        const idx = pricingLines.findIndex((l) => l.includes('memberTier === "vip"'));
        const anchor = `${idx + 1}:${computeLineHash(pricingLines[idx])}`;
        return {
          ok: true,
          observedModel,
          usage: { inputTokens: 700, outputTokens: 60, totalTokens: 760 },
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 's2_e1',
              type: 'function',
              function: {
                name: 'hashline_edit',
                arguments: JSON.stringify({
                  path: 'src/pricing.js',
                  edits: [{ op: 'insert_after', anchor, content: '  if (memberTier === "student") return Math.floor(subtotalFen * 0.2);' }],
                }),
              },
            }],
          },
        };
      }
      if (turn === 5) {
        return {
          ok: true,
          observedModel,
          usage: { inputTokens: 750, outputTokens: 30, totalTokens: 780 },
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 's2_t1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node tests/run.js' }) } }],
          },
        };
      }
      return {
        ok: true,
        observedModel,
        usage: { inputTokens: 800, outputTokens: 35, totalTokens: 835 },
        message: { role: 'assistant', content: '已触发上下文压缩并完成 student 20% 折扣改造，测试通过。' },
      };
    },
  };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    primary: 'deepseek',
    also: [],
    only: null,
    logPath: DEFAULT_LOG_PATH,
    compactThreshold: 1200,
    stub: false,
    keepTemp: false,
  };
  const addAlso = (rawVal) => {
    const parts = String(rawVal || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    for (const p of parts) {
      if (!opts.also.includes(p)) opts.also.push(p);
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '');
    if (a === '--stub') {
      opts.stub = true;
    } else if (a === '--keep-temp') {
      opts.keepTemp = true;
    } else if (a === '--primary' && argv[i + 1]) {
      opts.primary = String(argv[++i]).trim().toLowerCase();
    } else if (a.startsWith('--primary=')) {
      const v = a.slice('--primary='.length).trim().toLowerCase();
      if (v) opts.primary = v;
    } else if (a === '--also' && argv[i + 1]) {
      addAlso(argv[++i]);
    } else if (a.startsWith('--also=')) {
      addAlso(a.slice('--also='.length));
    } else if (a === '--case2-only') {
      opts.only = 'case2';
    } else if (a === '--only' && argv[i + 1]) {
      opts.only = String(argv[++i]).trim().toLowerCase();
    } else if (a.startsWith('--only=')) {
      const v = a.slice('--only='.length).trim().toLowerCase();
      if (v) opts.only = v;
    } else if (a === '--log' && argv[i + 1]) {
      opts.logPath = path.resolve(argv[++i]);
    } else if (a.startsWith('--log=')) {
      const v = a.slice('--log='.length).trim();
      if (v) opts.logPath = path.resolve(v);
    } else if (a === '--compact-threshold' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 200) opts.compactThreshold = Math.floor(n);
    } else if (a.startsWith('--compact-threshold=')) {
      const n = Number(a.slice('--compact-threshold='.length));
      if (Number.isFinite(n) && n >= 200) opts.compactThreshold = Math.floor(n);
    } else if (a === '--min-interval-ms' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) opts.minCallIntervalMs = Math.floor(n);
    } else if (a.startsWith('--min-interval-ms=')) {
      const n = Number(a.slice('--min-interval-ms='.length));
      if (Number.isFinite(n) && n >= 0) opts.minCallIntervalMs = Math.floor(n);
    }
  }
  return opts;
}

function collectAllHostSecrets(hostMap) {
  const out = [];
  for (const cfg of Object.values(hostMap || {})) {
    if (!cfg || typeof cfg !== 'object') continue;
    if (typeof cfg.apiKey === 'string' && cfg.apiKey.trim()) out.push(cfg.apiKey.trim());
    if (typeof cfg.token === 'string' && cfg.token.trim()) out.push(cfg.token.trim());
  }
  return out;
}

async function runCaseEmptyDatePage({ providerId, hostConfig, stub, secrets, minCallIntervalMs }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `my-agent-s1-${providerId}-date-`));
  const provider = stub
    ? createStubProvider(providerId, 'empty-date-page', dir)
    : providersIndex.getApiWriterProvider(providerId);

  const res = await runApiWriterLoop({
    providerId,
    provider,
    hostConfig: stub ? { apiKey: `sk-stub-${providerId}-0001` } : hostConfig,
    sandboxDir: dir,
    mode: 'workspace-write',
    task: {
      goal: '在当前空文件夹制作一个显示今天日期的网页（index.html），并写一个 test.js（用 node test.js 运行，校验 index.html 存在且包含今日日期显示逻辑，通过时退出码 0）。完成后必须调用 run_command 运行 `node test.js` 确认通过。',
      testCommand: 'node test.js',
    },
    requireModelEcho: true,
    enableWebTools: false,
    enableMcp: false,
    minCallIntervalMs: Number.isFinite(minCallIntervalMs) ? minCallIntervalMs : (stub ? 0 : undefined),
    maxTurns: 12,
  });

  const files = listFilesRelative(dir);
  let hostVerify = null;
  if (fs.existsSync(path.join(dir, 'test.js'))) {
    hostVerify = runHostVerify(dir, ['test.js']);
  } else if (fs.existsSync(path.join(dir, 'index.html'))) {
    const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    const hasHtml = /<html|<body|<!doctype/i.test(html) && /Date|日期/i.test(html);
    hostVerify = { exitCode: hasHtml ? 0 : 1, stdout: hasHtml ? 'INDEX_HTML_VALID' : '', stderr: hasHtml ? '' : 'index.html 缺少日期逻辑' };
  } else {
    hostVerify = { exitCode: 1, stdout: '', stderr: '未生成 index.html 或 test.js' };
  }

  const lastCmd = (res.commandRuns || []).slice(-1)[0] || null;
  const costFen = estimateCostFen(providerId, res.usage);

  return {
    caseId: `case1-${providerId}`,
    title: `① 空文件夹做「显示今天日期的网页」+ 测试（${providerId}${stub ? ' · 桩' : ''}）`,
    providerId,
    workDir: dir,
    ok: Boolean(res.ok && hostVerify.exitCode === 0),
    writerOk: Boolean(res.ok),
    observedModel: res.observedModel || null,
    editStyle: res.editStyle || null,
    turns: res.turns || 0,
    toolCallCount: (res.toolCalls || []).length,
    compactions: res.compactions || [],
    usage: res.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    estimatedCostFen: costFen,
    files,
    writerCommandExitCode: lastCmd ? lastCmd.exitCode : null,
    hostVerifyExitCode: hostVerify.exitCode,
    hostVerifyOutput: redactSecrets(hostVerify.stdout || hostVerify.stderr, secrets),
    error: res.ok ? null : (res.code || res.error || 'FAILED'),
    detail: res.ok ? '' : redactSecrets(res.detail || '', secrets),
    summary: redactSecrets(res.text || '', secrets).slice(0, 300),
  };
}

async function runCaseMediumCompact({ providerId, hostConfig, compactThreshold, stub, secrets }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `my-agent-s1-${providerId}-medium-`));
  buildMediumProject(dir);
  const provider = stub
    ? createStubProvider(providerId, 'medium-compact', dir)
    : providersIndex.getApiWriterProvider(providerId);

  const res = await runApiWriterLoop({
    providerId,
    provider,
    hostConfig: stub ? { apiKey: `sk-stub-${providerId}-0001` } : hostConfig,
    sandboxDir: dir,
    mode: 'workspace-write',
    task: {
      goal: '这是一个中等项目 Campus Ledger。请先读取 src/notes.txt、src/ledger.js 和 src/pricing.js 了解现有代码与财务归档规范，然后只做局部修改（不要整文件重写）：在 src/pricing.js 的 calcDiscountFen 中新增 student 会员档位享受 20% 折扣（Math.floor(subtotalFen * 0.2)），最后用 run_command 执行 `node tests/run.js` 直到退出码为 0。',
      testCommand: 'node tests/run.js',
    },
    compactThresholdTokens: compactThreshold,
    compactKeepTail: 2,
    requireModelEcho: true,
    enableWebTools: false,
    enableMcp: false,
    minCallIntervalMs: stub ? 0 : undefined,
    maxTurns: 15,
  });

  const files = listFilesRelative(dir);
  const hostVerify = runHostVerify(dir, ['tests/run.js']);
  const lastCmd = (res.commandRuns || []).slice(-1)[0] || null;
  const costFen = estimateCostFen(providerId, res.usage);

  return {
    caseId: `case2-${providerId}`,
    title: `② 中等项目 Campus Ledger 局部修改 + 触发上下文压缩（${providerId}${stub ? ' · 桩' : ''}）`,
    providerId,
    workDir: dir,
    ok: Boolean(res.ok && hostVerify.exitCode === 0 && (res.compactions || []).length >= 1),
    writerOk: Boolean(res.ok),
    observedModel: res.observedModel || null,
    editStyle: res.editStyle || null,
    loadedInstructions: res.loadedInstructions || [],
    turns: res.turns || 0,
    toolCallCount: (res.toolCalls || []).length,
    compactions: res.compactions || [],
    usage: res.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    estimatedCostFen: costFen,
    files,
    writerCommandExitCode: lastCmd ? lastCmd.exitCode : null,
    hostVerifyExitCode: hostVerify.exitCode,
    hostVerifyOutput: redactSecrets(hostVerify.stdout || hostVerify.stderr, secrets),
    error: res.ok ? ((res.compactions || []).length >= 1 ? null : 'NO_COMPACTION_TRIGGERED') : (res.code || res.error || 'FAILED'),
    detail: res.ok
      ? ((res.compactions || []).length >= 1 ? '' : `未触发上下文压缩（当前阈值 ${compactThreshold} tokens）`)
      : redactSecrets(res.detail || '', secrets),
    summary: redactSecrets(res.text || '', secrets).slice(0, 300),
  };
}

function formatLogReport({ opts, results, startedAt, finishedAt }) {
  const lines = [
    `# S1 内置写手真跑日志（${opts.stub ? '桩模型自证模式' : '真机 API 生产链'}）`,
    `Node 版本：${process.version}`,
    `开始时间：${new Date(startedAt).toISOString()}`,
    `结束时间：${new Date(finishedAt).toISOString()}（耗时 ${((finishedAt - startedAt) / 1000).toFixed(1)}s）`,
    `主模型：${opts.primary}${opts.also.length ? ` | 附加对比：${opts.also.join(', ')}` : ''}`,
    `压缩阈值：${opts.compactThreshold} tokens`,
    '',
    '## 总览',
    '| 用例 | 提供方 | 结果 | 真实模型回显 | 测试退出码 | 轮数 | 压缩次数 | Token | 估算花费 |',
    '|---|---|---|---|---:|---:|---:|---:|---:|',
  ];
  for (const r of results) {
    const tok = (r.usage && r.usage.totalTokens) || 0;
    const isEst = Boolean(r.usage && (r.usage.estimated || r.usage.reported === false) && tok > 0);
    const tokCell = isEst ? `${tok}（未上报·本地估算）` : `${tok}`;
    const costStr = `${isEst ? '约' : ''}¥${((r.estimatedCostFen || 0) / 100).toFixed(4)}`;
    lines.push(
      `| ${r.caseId} | ${r.providerId} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.observedModel || '(无)'} | ${r.hostVerifyExitCode} | ${r.turns} | ${(r.compactions || []).length} | ${tokCell} | ${costStr} |`
    );
  }
  lines.push('');

  for (const r of results) {
    lines.push(`## ${r.title}`);
    lines.push(`- **结果**：${r.ok ? 'PASS' : 'FAIL'}${r.error ? `（${r.error}）` : ''}`);
    lines.push(`- **真实模型回显**：${r.observedModel || '(未回显)'}`);
    lines.push(`- **改文件格式**：${r.editStyle || '-'}`);
    if (Array.isArray(r.loadedInstructions)) {
      lines.push(`- **自动载入项目说明**：${r.loadedInstructions.join('、') || '(无)'}`);
    }
    lines.push(`- **轮数 / 工具调用**：${r.turns} 轮 / ${r.toolCallCount} 次`);
    lines.push(`- **上下文压缩**：${(r.compactions || []).length} 次${(r.compactions || []).length ? ' → ' + r.compactions.map((c) => `第${c.turn}轮 ${c.beforeTokens}→${c.afterTokens} tok`).join('；') : ''}`);
    const isEst = Boolean(r.usage && (r.usage.estimated || r.usage.reported === false) && r.usage.totalTokens > 0);
    const usagePrefix = isEst ? '厂商未上报（本地保守估算）：' : '';
    lines.push(`- **Token 与估算花费**：${usagePrefix}输入 ${r.usage.inputTokens} / 输出 ${r.usage.outputTokens} / 合计 ${r.usage.totalTokens}，约 ¥${((r.estimatedCostFen || 0) / 100).toFixed(4)}`);
    lines.push(`- **写手沙盒测试退出码 / 宿主复验退出码**：${r.writerCommandExitCode === null ? '(未跑命令)' : r.writerCommandExitCode} / ${r.hostVerifyExitCode}${r.hostVerifyOutput ? `（${r.hostVerifyOutput}）` : ''}`);
    lines.push(`- **生成/保留文件清单**：${r.files.map((f) => `${f.path} (${f.bytes}B)`).join('、') || '(空)'}`);
    if (r.summary) lines.push(`- **写手汇总**：${r.summary}`);
    if (r.detail) lines.push(`- **报错原文（脱敏）**：${r.detail}`);
    lines.push('');
  }
  return lines.join('\n');
}

function writeLogSafe(logPath, content) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, content, 'utf8');
}

function buildExceptionCaseResult({ caseId, title, providerId, err, secrets }) {
  return {
    caseId,
    title,
    providerId,
    workDir: null,
    ok: false,
    writerOk: false,
    observedModel: null,
    editStyle: null,
    turns: 0,
    toolCallCount: 0,
    compactions: [],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    estimatedCostFen: 0,
    files: [],
    writerCommandExitCode: null,
    hostVerifyExitCode: -1,
    hostVerifyOutput: '',
    error: 'UNCAUGHT_CASE_ERROR',
    detail: redactSecrets((err && err.stack) || (err && err.message) || String(err), secrets).slice(0, 600),
    summary: '',
  };
}

async function runRealRunS1(rawOpts = {}) {
  const opts = {
    primary: 'deepseek',
    also: [],
    only: null,
    logPath: DEFAULT_LOG_PATH,
    compactThreshold: 1200,
    stub: false,
    keepTemp: false,
    quiet: false,
    minCallIntervalMs: undefined,
    ...rawOpts,
  };
  const runCase1 = !opts.only || opts.only === 'case1';
  const runCase2 = !opts.only || opts.only === 'case2';
  const runAlso = !opts.only;
  const logOut = (line) => {
    if (!opts.quiet) console.log(line);
  };
  const startedAt = Date.now();
  const hostMap = opts.stub ? {} : providersIndex.loadHostReviewerConfig();
  const secrets = collectAllHostSecrets(hostMap);
  const results = [];
  const totalCases = (runCase1 ? 1 : 0) + (runCase2 ? 1 : 0) + (runAlso ? opts.also.length : 0);
  let caseNo = 0;

  const flushLog = (fatalError = null) => {
    const finishedAt = Date.now();
    let report = formatLogReport({ opts, results, startedAt, finishedAt });
    if (fatalError) {
      report += `\n## 运行异常（脱敏）\n- ${redactSecrets(fatalError, secrets)}\n`;
    }
    writeLogSafe(opts.logPath, report);
    return report;
  };

  async function runGuardedCase(meta, fn) {
    caseNo += 1;
    const paceHint = meta.providerId === 'kimi' && !opts.stub ? '（Kimi 遵循 ≥25s 间隔，请稍候）' : '';
    logOut(`[${caseNo}/${totalCases}] 开始 ${meta.caseId}（${meta.providerId}）${paceHint} ...`);
    let rec;
    try {
      rec = await fn();
    } catch (err) {
      rec = buildExceptionCaseResult({ ...meta, err, secrets });
    }
    results.push(rec);
    logOut(`  -> ${rec.ok ? 'PASS' : 'FAIL'} ${rec.caseId} | model=${rec.observedModel || '(无)'} | exit=${rec.hostVerifyExitCode} | turns=${rec.turns} | compactions=${(rec.compactions || []).length}${rec.error ? ` | err=${rec.error}` : ''}`);
    try { flushLog(); } catch (_) {}
    return rec;
  }

  try {
    // ① 主模型：空文件夹做「显示今天日期的网页」+ 测试
    if (runCase1) {
      await runGuardedCase(
        { caseId: `case1-${opts.primary}`, title: `① 空文件夹做「显示今天日期的网页」+ 测试（${opts.primary}）`, providerId: opts.primary },
        () => runCaseEmptyDatePage({
          providerId: opts.primary,
          hostConfig: hostMap[opts.primary] || null,
          stub: opts.stub,
          secrets,
          minCallIntervalMs: opts.minCallIntervalMs,
        })
      );
    }

    // ② 主模型：中等项目 Campus Ledger 改功能 + 触发一次上下文压缩
    if (runCase2) {
      await runGuardedCase(
        { caseId: `case2-${opts.primary}`, title: `② 中等项目 Campus Ledger 局部修改 + 触发上下文压缩（${opts.primary}）`, providerId: opts.primary },
        () => runCaseMediumCompact({
          providerId: opts.primary,
          hostConfig: hostMap[opts.primary] || null,
          compactThreshold: opts.compactThreshold,
          stub: opts.stub,
          secrets,
          minCallIntervalMs: opts.minCallIntervalMs,
        })
      );
    }

    // 附加模型（--also kimi / --also doubao 等）：各跑①一次
    if (runAlso) for (const extraId of opts.also) {
      await runGuardedCase(
        { caseId: `case1-${extraId}`, title: `① 空文件夹做「显示今天日期的网页」+ 测试（${extraId}）`, providerId: extraId },
        () => runCaseEmptyDatePage({
          providerId: extraId,
          hostConfig: hostMap[extraId] || null,
          stub: opts.stub,
          secrets,
          minCallIntervalMs: opts.minCallIntervalMs,
        })
      );
    }

    const report = flushLog();
    const allPassed = results.every((r) => r.ok);
    return { ok: allPassed, logPath: opts.logPath, results, report };
  } catch (err) {
    flushLog((err && err.stack) || (err && err.message) || String(err));
    throw err;
  } finally {
    if (!opts.keepTemp) {
      for (const r of results) {
        if (r && r.workDir) {
          try { fs.rmSync(r.workDir, { recursive: true, force: true }); } catch (_) {}
        }
      }
    }
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  let completed = false;
  let wroteAnyLog = false;
  const writeAbortLog = (tag, detail) => {
    const safe = redactSecrets(String(detail || ''), []);
    console.error(`[S1 真跑 ${tag}] ${safe}`);
    try {
      if (!wroteAnyLog || !fs.existsSync(opts.logPath)) {
        writeLogSafe(opts.logPath, `# S1 真跑${tag}\nNode 版本：${process.version}\n时间：${new Date().toISOString()}\n参数：primary=${opts.primary}, also=${opts.also.join(',') || '(无)'}\n详情：${safe}\n`);
      } else {
        fs.appendFileSync(opts.logPath, `\n## 异常中止（${tag}）\n- ${safe}\n`, 'utf8');
      }
      wroteAnyLog = true;
      console.error(`日志已写入：${opts.logPath}`);
    } catch (_) {}
  };

  console.log(`S1 真跑启动 | Node ${process.version} | primary=${opts.primary}${opts.also.length ? ` | also=${opts.also.join(',')}` : ''}${opts.stub ? ' | mode=stub' : ''}`);
  try {
    writeLogSafe(opts.logPath, `# S1 真跑进行中\nNode 版本：${process.version}\n开始时间：${new Date().toISOString()}\n主模型：${opts.primary}${opts.also.length ? ` | 附加对比：${opts.also.join(', ')}` : ''}\n`);
    wroteAnyLog = true;
  } catch (_) {}

  const onBeforeExit = () => {
    if (!completed) {
      writeAbortLog('异常中断', 'Node 事件循环在异步等待结束前意外排空（未完成全部用例）。');
      process.exitCode = 1;
    }
  };
  const onUncaught = (err) => {
    if (completed) return;
    completed = true;
    writeAbortLog('未捕获异常', (err && err.stack) || (err && err.message) || String(err));
    process.exit(1);
  };
  const onSignal = (sig) => {
    if (completed) return;
    completed = true;
    writeAbortLog(`收到信号 ${sig}`, `进程在完成前被 ${sig} 中断`);
    process.exit(130);
  };

  process.once('beforeExit', onBeforeExit);
  process.once('uncaughtException', onUncaught);
  process.once('unhandledRejection', onUncaught);
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const out = await runRealRunS1(opts);
    completed = true;
    wroteAnyLog = true;
    const passed = out.results.filter((r) => r.ok).length;
    const failed = out.results.length - passed;
    console.log(`\nS1 真跑完成：${passed} passed, ${failed} failed`);
    console.log(`日志已写入：${out.logPath}`);
    if (!out.ok) process.exitCode = 1;
  } catch (err) {
    completed = true;
    writeAbortLog('脚本异常', (err && err.stack) || (err && err.message) || String(err));
    process.exitCode = 1;
  } finally {
    process.removeListener('beforeExit', onBeforeExit);
    process.removeListener('uncaughtException', onUncaught);
    process.removeListener('unhandledRejection', onUncaught);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_LOG_PATH,
  parseCliArgs,
  buildMediumProject,
  createStubProvider,
  formatLogReport,
  runRealRunS1,
};
