'use strict';

// 写手考卷跑分脚本。
// 只 require workers/api-writer.js 的 runApiWriterLoop，不改它。
//
// 用法：
//   node evals/writer-exam/run.cjs --stub                      # 桩模型自证（不联网、不花钱）
//   node evals/writer-exam/run.cjs --set hard --stub           # 桩模型跑难题集（10 题）
//   node evals/writer-exam/run.cjs --stub --tasks t01-slugify  # 只跑一题
//   node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash
//   node evals/writer-exam/run.cjs --set hard --provider deepseek --model deepseek-flash
//
// key 只从环境变量读（DEEPSEEK_API_KEY / MOONSHOT_API_KEY / DOUBAO_API_KEY / GEMINI_API_KEY / ZHIPU_API_KEY），
// 脚本不读 .env、不接收命令行里的 key（避免进 shell 历史）。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { runApiWriterLoop, DEFAULT_TIMEOUT_MS, HARD_MAX_TURNS } = require('../../workers/api-writer.js');
const { createStubProvider } = require('./stub-model.cjs');

const ROOT = __dirname;
const TASKS_DIR = path.join(ROOT, 'tasks');
const HARD_TASKS_DIR = path.join(ROOT, 'hard');
const RESULTS_DIR = path.join(ROOT, 'results');

const TASK_SETS = {
  default: { dir: TASKS_DIR, label: '写手考卷', stubModule: './stub-model.cjs' },
  hard: { dir: HARD_TASKS_DIR, label: '写手考卷（难题集）', stubModule: './hard/stub-model.cjs' },
};

const KEY_ENV = {
  deepseek: 'DEEPSEEK_API_KEY',
  kimi: 'MOONSHOT_API_KEY',
  doubao: 'DOUBAO_API_KEY',
  gemini: 'GEMINI_API_KEY',
  zhipu: 'ZHIPU_API_KEY',
};

// 元/百万 token，取自 docs/guide/02-keys-and-price.md（2026-12-03 核对）。
// input 为缓存未命中价，cacheHit 为缓存命中价（X3 ③：考卷按未命中价换算 ¥ 上限，实际花费命中部分按命中价计）。
const PRICES = {
  'deepseek-flash': { input: 2, cacheHit: 0.04, output: 8 },
  'deepseek-v4.1-flash': { input: 2, cacheHit: 0.04, output: 8 },
  'deepseek-v4-pro': { input: 9, cacheHit: 0.30, output: 27 },
  'kimi-k3.1-pro': { input: 13, cacheHit: 1.30, output: 68 },
  'doubao-seed-2-1-pro': { input: 6, cacheHit: 1.20, output: 30 },
  'doubao-seed-2-1-pro-260915': { input: 6, cacheHit: 1.20, output: 30 },
  'gemini-3.8-flash': { input: 5.4, cacheHit: 0.54, output: 27 },
  'gemini-3.6-flash': { input: 5.4, cacheHit: 0.54, output: 27 },
  'glm-4.7-flash': { input: 0, cacheHit: 0, output: 0 },
  'minimax-m4': { input: 5.0, cacheHit: 0.30, output: 20.0 },
  'minimax-m3.1-flash': { input: 1.0, cacheHit: 0.10, output: 4.0 },
  'stub-writer': { input: 0, cacheHit: 0, output: 0 },
};

function lookupPrice(model) {
  const key = String(model || '').trim().toLowerCase();
  if (!key) return null;
  if (PRICES[key]) return PRICES[key];
  const stripped = key.replace(/-\d{6,8}$/, '');
  if (stripped !== key && PRICES[stripped]) return PRICES[stripped];
  return null;
}

function parseArgs(argv) {
  const out = { set: 'default', tasks: null, stub: false, provider: '', model: '', json: '', keep: false, timeoutMs: 0, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--stub') out.stub = true;
    else if (a === '--set') out.set = String(next() || '').trim() || 'default';
    else if (a === '--provider') out.provider = next() || '';
    else if (a === '--model') out.model = next() || '';
    else if (a === '--tasks') out.tasks = String(next() || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--json') out.json = next() || '';
    else if (a === '--keep') out.keep = true;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--timeout-ms') out.timeoutMs = Number(next()) || 0;
    else if (a === '--help' || a === '-h') {
      console.log(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'));
      process.exit(0);
    } else {
      console.error('未知参数: ' + a);
      process.exit(2);
    }
  }
  if (!TASK_SETS[out.set]) {
    console.error('未知题集: ' + out.set + '（支持 ' + Object.keys(TASK_SETS).join(' / ') + '）');
    process.exit(2);
  }
  return out;
}

function loadTasks(only, setName = 'default') {
  const baseDir = (TASK_SETS[setName] || TASK_SETS.default).dir;
  if (!fs.existsSync(baseDir)) {
    console.error('找不到题集目录: ' + baseDir);
    process.exit(2);
  }
  const ids = fs.readdirSync(baseDir).filter((d) => fs.existsSync(path.join(baseDir, d, 'meta.json'))).sort();
  const picked = only ? ids.filter((id) => only.includes(id)) : ids;
  if (only) {
    const missing = only.filter((id) => !ids.includes(id));
    if (missing.length) {
      console.error('找不到题号: ' + missing.join(', '));
      process.exit(2);
    }
  }
  return picked.map((id) => {
    const meta = JSON.parse(fs.readFileSync(path.join(baseDir, id, 'meta.json'), 'utf8'));
    return { ...meta, id, dir: path.join(baseDir, id) };
  });
}

function estimateYuan(model, usage) {
  const p = lookupPrice(model);
  if (!p || !usage) return 0;
  const inputTokens = Math.max(0, Number(usage.inputTokens) || 0);
  const outputTokens = Math.max(0, Number(usage.outputTokens) || 0);
  const rawHit = Math.max(0, Number(usage.cacheHitTokens) || 0);
  const cacheHitTokens = Math.min(inputTokens, rawHit);
  const cacheMissTokens = Math.max(0, inputTokens - cacheHitTokens);
  const hitPrice = Number.isFinite(p.cacheHit) ? p.cacheHit : p.input;
  return (cacheMissTokens * p.input + cacheHitTokens * hitPrice + outputTokens * p.output) / 1e6;
}

// X3 ③：每题照 meta 里原 maxTotalTokens 按未命中价换算成 ¥ 上限；免费/桩/无定价模型返回 null，保留原 token 上限。
function computeTaskBudgetYuan(task, model) {
  const rawMaxTokens = Number(task && task.maxTotalTokens) || 150000;
  const p = lookupPrice(model);
  if (!p || !(p.input > 0)) return null;
  const maxSpendYuan = (rawMaxTokens * p.input) / 1e6;
  return {
    sourceMaxTotalTokens: rawMaxTokens,
    inputPricePer1M: p.input,
    cacheHitPricePer1M: Number.isFinite(p.cacheHit) ? p.cacheHit : p.input,
    outputPricePer1M: p.output,
    maxSpendYuan,
    maxSpendFen: maxSpendYuan * 100,
  };
}

function copyTaskProject(task, workRoot) {
  const dest = path.join(workRoot, task.id);
  fs.cpSync(path.join(task.dir, 'project'), dest, { recursive: true });
  return dest;
}

function runGrader(task, projectDir, runMetaPath) {
  const grader = path.join(task.dir, 'grader.cjs');
  const env = runMetaPath ? { ...process.env, WRITER_EXAM_RUN_META: runMetaPath } : process.env;
  const r = spawnSync(process.execPath, [grader, projectDir], { encoding: 'utf8', timeout: 120000, env });
  let detail = (r.stdout || '').trim();
  try {
    const parsed = JSON.parse(detail.split('\n').pop());
    detail = parsed.reason || detail;
  } catch (_) { /* 保留原始输出 */ }
  if (r.status !== 0 && !detail) detail = (r.stderr || '').trim() || '退出码 ' + r.status;
  return { pass: r.status === 0, detail };
}

async function runOne(task, opts) {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'writer-exam-'));
  const projectDir = copyTaskProject(task, workRoot);
  const startedAt = Date.now();
  const stubFactory = opts.stubFactory || createStubProvider;
  const provider = opts.stub ? stubFactory(task.id) : opts.providerInstance;
  const providerId = opts.stub ? 'stub' : opts.provider;
  const hostConfig = opts.stub ? null : opts.hostConfig;
  const resolvedModel = opts.stub
    ? 'stub-writer'
    : (opts.model || (hostConfig && hostConfig.model) || (provider && provider.DEFAULT_MODEL) || '');
  const spendBudget = computeTaskBudgetYuan(task, resolvedModel);
  const resolveBillingModel = (observedModel) => (lookupPrice(observedModel) ? observedModel : resolvedModel);

  let res;
  try {
    res = await runApiWriterLoop({
      providerId,
      provider,
      hostConfig,
      sandboxDir: projectDir,
      mode: 'workspace-write',
      task: { goal: task.brief, title: task.id, instruction: task.brief, testCommand: task.testCommand },
      allowedPaths: [],
      allowedDeletes: [],
      maxTurns: Math.min(Number(task.maxTurns) || 8, HARD_MAX_TURNS),
      maxToolCalls: Number(task.maxToolCalls) || 20,
      ...(spendBudget
        ? {
            maxTotalTokens: Infinity,
            maxSpendFen: spendBudget.maxSpendFen,
            estimateSpendFen: (turnUsage, observedModel) => estimateYuan(resolveBillingModel(observedModel), turnUsage) * 100,
          }
        : {
            maxTotalTokens: Number(task.maxTotalTokens) || 150000,
          }),
      compactThresholdTokens: task.compactThresholdTokens || undefined,
      timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS,
      enableWebTools: false,
      forceUnsandboxed: false,
    });
  } catch (err) {
    res = { ok: false, code: 'RUNNER_ERROR', detail: (err && err.stack) || String(err), turns: 0, toolCalls: [], usage: null, compactions: [] };
  }

  const runMetaPath = path.join(workRoot, '__run_meta.json');
  try {
    fs.writeFileSync(runMetaPath, JSON.stringify({
      taskId: task.id,
      set: opts.set || 'default',
      ok: res.ok === true,
      text: typeof res.text === 'string' ? res.text : '',
      transcript: Array.isArray(res.transcript) ? res.transcript : [],
      toolCalls: Array.isArray(res.toolCalls) ? res.toolCalls : [],
      compactions: Array.isArray(res.compactions) ? res.compactions : [],
      turns: res.turns || 0,
    }, null, 2));
  } catch (_) {}

  const graded = runGrader(task, projectDir, runMetaPath);
  const usage = res.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const row = {
    id: task.id,
    kind: task.kind,
    pass: graded.pass,
    detail: graded.detail,
    loopOk: res.ok === true,
    code: res.code || null,
    loopDetail: res.ok ? '' : String(res.detail || '').slice(0, 300),
    turns: res.turns || 0,
    toolCalls: Array.isArray(res.toolCalls) ? res.toolCalls.length : 0,
    tokens: usage.totalTokens || (usage.inputTokens || 0) + (usage.outputTokens || 0),
    inputTokens: Number(usage.inputTokens) || 0,
    cacheHitTokens: Number(usage.cacheHitTokens) || 0,
    cacheHitRate: usage.cacheHitRate === null || usage.cacheHitRate === undefined ? null : Number(usage.cacheHitRate),
    spendYuan: estimateYuan(resolveBillingModel(res.observedModel), usage),
    maxSpendYuan: spendBudget ? Number(spendBudget.maxSpendYuan.toFixed(4)) : null,
    budgetCapMode: spendBudget ? 'spend_yuan' : 'tokens',
    compactions: Array.isArray(res.compactions) ? res.compactions.length : 0,
    resumable: Boolean(res.resumable),
    durationMs: Date.now() - startedAt,
    workspace: projectDir,
  };
  if (!opts.keep) {
    try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch (_) {}
  }
  return row;
}

function pad(s, n) {
  const str = String(s);
  const width = [...str].length;
  return width >= n ? str : str + ' '.repeat(n - width);
}

function printTable(rows, header) {
  console.log('');
  console.log(header);
  console.log('─'.repeat(96));
  console.log([pad('题目', 18), pad('结果', 6), pad('轮数', 6), pad('工具', 6), pad('tokens', 9), pad('花费¥', 10), pad('压缩', 6), '备注'].join(' '));
  for (const r of rows) {
    console.log([
      pad(r.id, 18),
      pad(r.pass ? '通过' : '失败', 6),
      pad(r.turns, 6),
      pad(r.toolCalls, 6),
      pad(r.tokens, 9),
      pad(r.spendYuan.toFixed(4), 10),
      pad(r.compactions, 6),
      r.pass ? '' : (r.detail || '').slice(0, 60),
    ].join(' '));
  }
}

function collectCandidateSecretsPaths() {
  const list = [];
  if (typeof process.env.MY_AGENT_SECRETS_PATH === 'string' && process.env.MY_AGENT_SECRETS_PATH.trim()) {
    list.push(path.resolve(process.env.MY_AGENT_SECRETS_PATH.trim()));
  }
  try {
    if (process.versions && process.versions.electron) {
      const electron = require('electron');
      if (electron && electron.app && typeof electron.app.getPath === 'function') {
        const ud = electron.app.getPath('userData');
        if (ud) list.push(path.join(ud, 'secrets.enc.json'));
      }
    }
  } catch (_) {}
  const home = os.homedir();
  list.push(
    path.join(home, 'Library', 'Application Support', 'my-agent', 'secrets.enc.json'),
    path.join(home, 'Library', 'Application Support', 'Electron', 'secrets.enc.json'),
    path.join(home, '.my-agent', 'secrets.enc.json')
  );
  return [...new Set(list)];
}

function resolveStoredCustomProvider(providerQuery) {
  const q = String(providerQuery || '').trim().toLowerCase();
  if (!q) return null;
  const { createSecretStore } = require('../../providers/secret-store');
  const { createOpenAICompatibleProvider } = require('../../providers/chat-completions');
  let encryptedHint = null;
  for (const storePath of collectCandidateSecretsPaths()) {
    if (!fs.existsSync(storePath)) continue;
    const store = createSecretStore({ storePath });
    const list = store.listCustomProvidersWithSecrets();
    const hit = list.find((c) =>
      String(c.id || '').toLowerCase() === q ||
      String(c.declaredVendor || '').toLowerCase() === q ||
      String(c.name || '').toLowerCase().includes(q)
    );
    if (!hit) continue;
    if (!hit.apiKey) {
      encryptedHint = { needsElectron: true, name: hit.name, id: hit.id, storePath };
      continue;
    }
    const instance = createOpenAICompatibleProvider({
      id: hit.id,
      label: hit.name,
      family: hit.declaredVendor || 'other',
      baseUrl: hit.baseUrl,
      model: hit.model,
      apiKey: hit.apiKey,
      supportsToolCalls: hit.supportsToolCalls,
      vendorVerified: hit.vendorVerified,
      badgeLabel: hit.badgeLabel,
      countsAsCrossVendor: hit.countsAsCrossVendor,
    });
    return { ok: true, instance, cred: hit, storePath };
  }
  if (encryptedHint) return { ok: false, ...encryptedHint };
  return null;
}

// 密钥在钥匙串里时给人看的重跑命令：必须带 env -u ELECTRON_RUN_AS_NODE（环境里设了它，
// Electron 会退化成普通 node，钥匙串解不开）。把当前用的参数原样带上，复制就能跑。
function buildElectronRerunCommand(opts = {}) {
  const parts = ['cd ~/Desktop/my-agent &&', 'env -u ELECTRON_RUN_AS_NODE', './node_modules/.bin/electron', 'evals/writer-exam/run.cjs'];
  if (opts.set && opts.set !== 'default') parts.push('--set', opts.set);
  parts.push('--provider', opts.provider || '<服务名>');
  if (opts.model) parts.push('--model', opts.model);
  if (Array.isArray(opts.tasks) && opts.tasks.length) parts.push('--tasks', opts.tasks.join(','));
  return parts.join(' ');
}

async function main() {
  let electronApp = null;
  if (process.versions && process.versions.electron) {
    try {
      const electron = require('electron');
      if (electron && electron.app) {
        electronApp = electron.app;
        // 没有这个监听时，写手截图工具开关窗口会触发 Electron 默认「窗口全关就退出」，考卷跑到 t13 就被打断（Muse 2026-12-04 21:55）。
        try { electronApp.on('window-all-closed', () => {}); } catch (_) {}
        // 钥匙串里的密钥按应用名存（「my-agent Safe Storage」），直接用 electron 打开脚本时应用名是「Electron」，
        // 解不开设置里存的 key。启动前改成和桌面版同名（Muse 2026-12-04 20:33）。
        try { if (typeof electronApp.setName === 'function') electronApp.setName('my-agent'); } catch (_) {}
        if (electronApp.dock && typeof electronApp.dock.hide === 'function') electronApp.dock.hide();
        await electronApp.whenReady();
      }
    } catch (_) {}
  }
  const exitWith = (code) => {
    if (electronApp && typeof electronApp.exit === 'function') electronApp.exit(code);
    process.exit(code);
    // Electron 里 app.exit 不会立刻停住当前代码，抛错防止继续往下跑题
    throw new Error('__writer_exam_exit_' + code);
  };

  const argv = process.versions && process.versions.electron
    ? process.argv.slice(process.defaultApp ? 2 : 1)
    : process.argv.slice(2);
  const opts = parseArgs(argv);
  if (!opts.stub) {
    if (!opts.provider) {
      console.error('要么加 --stub（自证），要么给 --provider <deepseek|kimi|doubao|gemini|zhipu|自定义服务名>。');
      exitWith(2);
    }
    const envName = KEY_ENV[opts.provider];
    if (envName) {
      const key = (process.env[envName] || '').trim();
      if (!key) {
        console.error('环境变量 ' + envName + ' 为空。先 export（不要写进命令行参数）：');
        console.error('  read -rs ' + envName + ' && export ' + envName);
        exitWith(2);
      }
      const providersIndex = require('../../providers');
      const instance = providersIndex.getApiWriterProvider(opts.provider);
      if (!instance) {
        console.error('providers 里没有 ' + opts.provider + ' 这个写手。');
        exitWith(2);
      }
      opts.providerInstance = instance;
      opts.hostConfig = { apiKey: key, ...(opts.model ? { model: opts.model } : {}) };
    } else {
      const custom = resolveStoredCustomProvider(opts.provider);
      if (custom && custom.ok) {
        opts.providerInstance = custom.instance;
        opts.hostConfig = {
          apiKey: custom.cred.apiKey,
          baseUrl: custom.cred.baseUrl,
          model: opts.model || custom.cred.model,
        };
        if (!opts.model && custom.cred.model) opts.model = custom.cred.model;
      } else if (custom && custom.needsElectron) {
        console.error(`在设置里找到了自定义服务「${custom.name}」，但它的密钥是用系统钥匙串加密存的，只有 Electron 能解开，普通 node 读不了。`);
        console.error('请在终端原样粘贴下面这一条（要带 env -u ELECTRON_RUN_AS_NODE，否则 Electron 会被当成普通 node 跑，还是解不开）：');
        console.error('  ' + buildElectronRerunCommand(opts));
        exitWith(2);
      } else {
        console.error('不认识的 provider: ' + opts.provider + '（内置支持 ' + Object.keys(KEY_ENV).join(' / ') + '，也支持设置里已保存的自定义服务）');
        exitWith(2);
      }
    }
  }

  const setCfg = TASK_SETS[opts.set] || TASK_SETS.default;
  if (opts.stub && opts.set !== 'default') {
    opts.stubFactory = require(setCfg.stubModule).createStubProvider;
  }
  const tasks = loadTasks(opts.tasks, opts.set);
  if (tasks.length === 0) {
    console.error('没有可跑的题目。');
    exitWith(2);
  }

  const modelLabel = opts.stub ? 'stub-writer' : (opts.model || '(provider 默认)');
  const header = `${setCfg.label} · ${opts.provider || 'stub'} · ${modelLabel} · ${tasks.length} 题`;
  console.log(header);

  const rows = [];
  for (const task of tasks) {
    process.stderr.write('· ' + task.id + ' ... ');
    const row = await runOne(task, opts);
    rows.push(row);
    process.stderr.write((row.pass ? '通过' : '失败') + ` (${row.turns} 轮 / ${row.toolCalls} 次工具 / ${row.tokens} tokens)\n`);
    if (!row.loopOk) process.stderr.write(`    原因: ${row.code || ''} ${String(row.loopDetail || '').replace(/\s+/g, ' ').slice(0, 200)}\n`);
  }

  printTable(rows, header);

  const passed = rows.filter((r) => r.pass).length;
  const tokens = rows.reduce((a, r) => a + r.tokens, 0);
  const spend = rows.reduce((a, r) => a + r.spendYuan, 0);
  const turns = rows.reduce((a, r) => a + r.turns, 0);
  const calls = rows.reduce((a, r) => a + r.toolCalls, 0);
  const compactions = rows.reduce((a, r) => a + r.compactions, 0);
  console.log('─'.repeat(96));
  const cachedTokens = rows.reduce((a, r) => a + (Number(r.cacheHitTokens) || 0), 0);
  const inputTokensTotal = rows.reduce((a, r) => a + (Number(r.inputTokens) || 0), 0);
  const cacheReported = rows.some((r) => r.cacheHitRate !== null && r.cacheHitRate !== undefined);
  const cacheRate = cacheReported && inputTokensTotal > 0 ? cachedTokens / inputTokensTotal : null;
  const cacheLabel = cacheRate === null
    ? '未上报'
    : `${(cacheRate * 100).toFixed(1)}%（命中 ${cachedTokens} / 输入 ${inputTokensTotal}）`;
  console.log(`总分 ${passed}/${rows.length}　轮数 ${turns}　工具调用 ${calls}　tokens ${tokens}　花费约 ¥${spend.toFixed(4)}　压缩 ${compactions} 次　缓存命中 ${cacheLabel}`);

  const failures = rows.filter((r) => !r.pass);
  if (failures.length) {
    console.log('\n失败明细：');
    for (const f of failures) {
      console.log(`- ${f.id}：${f.detail || f.loopDetail || f.code || '未知原因'}`);
      if (f.loopDetail && f.detail !== f.loopDetail) console.log(`  loop: ${f.loopDetail}`);
    }
  }

  const record = {
    at: new Date().toISOString(),
    set: opts.set,
    provider: opts.stub ? 'stub' : opts.provider,
    model: modelLabel,
    passed,
    total: rows.length,
    budgetCapMode: rows.some((r) => r.budgetCapMode === 'spend_yuan') ? 'spend_yuan' : 'tokens',
    tokens,
    spendYuan: Number(spend.toFixed(4)),
    turns,
    toolCalls: calls,
    compactions,
    cacheHitTokens: cachedTokens,
    cacheHitRate: cacheRate === null ? null : Number(cacheRate.toFixed(4)),
    resumableRows: rows.filter((r) => r.resumable).length,
    rows,
  };
  const setPrefix = opts.set === 'default' ? '' : `${opts.set}-`;
  const outPath = opts.json || path.join(RESULTS_DIR, `${setPrefix}${record.provider}-${String(modelLabel).replace(/[^\w.-]+/g, '_')}-${record.at.replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2));
  console.log('\n成绩单: ' + path.relative(process.cwd(), outPath));

  const allPass = passed === rows.length;
  exitWith(allPass ? 0 : 1);
}

// Electron 直接打开本文件时 require.main 指向 Electron 自带入口，不等于本模块，
// 所以再按命令行里是否出现本文件路径判断（Muse 2026-12-04 20:31 修：此前 electron 跑会空转不退出）。
const launchedDirectly = require.main === module || (
  !!(process.versions && process.versions.electron) &&
  process.argv.some((a) => { try { return path.resolve(a) === __filename; } catch (_) { return false; } })
);
if (launchedDirectly) {
  main().catch((err) => {
    const m = err && /^__writer_exam_exit_(\d+)$/.exec(String(err.message || ''));
    if (m) {
      // Electron 里 app.exit 已安排退出，这里不再打堆栈
      if (!(process.versions && process.versions.electron)) process.exit(Number(m[1]));
      return;
    }
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(3);
  });
}

module.exports = {
  PRICES,
  lookupPrice,
  estimateYuan,
  computeTaskBudgetYuan,
  buildElectronRerunCommand,
  collectCandidateSecretsPaths,
  resolveStoredCustomProvider,
  loadTasks,
  runOne,
};
