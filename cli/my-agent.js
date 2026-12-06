#!/usr/bin/env node
'use strict';

/**
 * B4：my-agent 终端 CLI（交互 & 非交互模式）
 *
 * 用法：
 *   1) 非交互模式：
 *      node cli/my-agent.js -p "做一个显示今天日期的网页" --dir ./demo [--provider deepseek] [--yes] [--stub]
 *   2) 交互模式（REPL）：
 *      node cli/my-agent.js [--dir ./demo] [--provider deepseek]
 *
 * 核心约束：
 * - 复用 providers/index.js（凭据走正常产品读法，绝不直接读/打印 .env）、workers/api-writer.js（含已注册工具箱）与负责人规划链；
 * - 所有写入先落在系统临时目录的私有副本中（跳过 .env/.git/node_modules），绝不未经确认直接写目标文件夹；
 * - 红线确认：删除文件、花钱（付费生图或超预算）、合并落盘全部在终端问 y/n，拒绝则零写入/拦截；
 * - 所有终端输出与日志均经 redactSecrets 脱敏。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const providersIndex = require('../providers');
const { runApiWriterLoop, redactSecrets, resolveTaskBudget } = require('../workers/api-writer');
const { classifySensitiveName } = require('../project/files');

const IGNORED_COPY_NAMES = new Set(['.git', 'node_modules', '.my-agent']);

function estimateSpendFenForUsage(providerId, usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const inp = Math.max(0, Number(usage.inputTokens) || 0);
  const out = Math.max(0, Number(usage.outputTokens) || 0);
  const id = String(providerId || '').toLowerCase();
  const rates = {
    deepseek: [2, 8],
    kimi: [4, 16],
    doubao: [0.8, 2],
    zhipu: [1, 4],
    qwen: [2, 8],
    gemini: [9, 36],
    openai: [18, 72],
  }[id] || [4, 16];
  const yuan = (inp * rates[0] + out * rates[1]) / 1e6;
  return Math.round(yuan * 10000) / 100;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    prompt: '',
    dir: process.cwd(),
    provider: 'deepseek',
    leader: null,
    model: null,
    planFirst: false,
    planOnly: false,
    mcp: true,
    offline: false,
    yes: false,
    stub: false,
    maxSpendFen: 500, // 默认单轮 5 元提示阈值
    maxTurns: null,
    maxToolCalls: null,
    detectExternal: false,
    logPath: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '');
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '-p' || a === '--prompt') {
      if (argv[i + 1] !== undefined) opts.prompt = String(argv[++i]);
    } else if (a.startsWith('--prompt=')) {
      opts.prompt = a.slice('--prompt='.length);
    } else if ((a === '-d' || a === '--dir') && argv[i + 1]) {
      opts.dir = path.resolve(String(argv[++i]));
    } else if (a.startsWith('--dir=')) {
      opts.dir = path.resolve(a.slice('--dir='.length));
    } else if (a === '--provider' && argv[i + 1]) {
      opts.provider = String(argv[++i]).trim().toLowerCase();
    } else if (a.startsWith('--provider=')) {
      opts.provider = a.slice('--provider='.length).trim().toLowerCase();
    } else if (a === '--leader' && argv[i + 1]) {
      opts.leader = String(argv[++i]).trim().toLowerCase();
    } else if (a.startsWith('--leader=')) {
      opts.leader = a.slice('--leader='.length).trim().toLowerCase();
    } else if (a === '--model' && argv[i + 1]) {
      opts.model = String(argv[++i]).trim();
    } else if (a.startsWith('--model=')) {
      opts.model = a.slice('--model='.length).trim();
    } else if (a === '--no-mcp') {
      opts.mcp = false;
    } else if (a === '--mcp') {
      opts.mcp = true;
    } else if (a === '--offline') {
      opts.offline = true;
    } else if (a === '--plan-first') {
      opts.planFirst = true;
    } else if (a === '--plan-only') {
      opts.planOnly = true;
    } else if (a === '-y' || a === '--yes') {
      opts.yes = true;
    } else if (a === '--stub') {
      opts.stub = true;
    } else if (a === '--max-spend-fen' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) opts.maxSpendFen = n;
    } else if (a.startsWith('--max-spend-fen=')) {
      const n = Number(a.slice('--max-spend-fen='.length));
      if (Number.isFinite(n) && n >= 0) opts.maxSpendFen = n;
    } else if (a === '--max-turns' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) opts.maxTurns = Math.floor(n);
    } else if (a.startsWith('--max-turns=')) {
      const n = Number(a.slice('--max-turns='.length));
      if (Number.isFinite(n) && n >= 1) opts.maxTurns = Math.floor(n);
    } else if (a === '--max-tool-calls' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) opts.maxToolCalls = Math.floor(n);
    } else if (a.startsWith('--max-tool-calls=')) {
      const n = Number(a.slice('--max-tool-calls='.length));
      if (Number.isFinite(n) && n >= 1) opts.maxToolCalls = Math.floor(n);
    } else if (a === '--detect-external') {
      opts.detectExternal = true;
    } else if (a === '--log' && argv[i + 1]) {
      opts.logPath = path.resolve(String(argv[++i]));
    } else if (a.startsWith('--log=')) {
      opts.logPath = path.resolve(a.slice('--log='.length));
    }
  }
  return opts;
}

function printHelp(out = console.log) {
  out([
    'my-agent 终端 CLI',
    '',
    '用法：',
    '  my-agent -p "你的需求" --dir <项目文件夹> [选项]   非交互执行到交付（红线仍问 y/n）',
    '  my-agent [--dir <项目文件夹>]                      交互模式（REPL）',
    '',
    '常用选项：',
    '  -p, --prompt <文本>     需求描述（传入即进入非交互模式）',
    '  -d, --dir <路径>        目标项目文件夹（默认当前目录）',
    '  --provider <id>         写手模型提供方（默认 deepseek，可选 kimi/doubao/qwen/gemini/zhipu）',
    '  --leader <id>           负责人规划模型（开启先规划后动手）',
    '  --model <名>            覆盖默认模型名',
    '  --plan-first            先只读出方案再写代码',
    '  --plan-only             只出方案不落盘',
    '  --no-mcp                不加载用户启用的 MCP 工具（默认加载）',
    '  --max-spend-fen <分>    花钱确认阈值（单位：分，默认 500 即 ¥5.00）',
    '  --max-turns <轮>        覆盖最大轮数上限（默认按任务类型自动分配，PPT/报告 ≥ 17 轮）',
    '  --max-tool-calls <次>   覆盖最大工具调用次数上限（默认按任务类型自动分配，PPT/报告 ≥ 16 次）',
    '  --detect-external       运行前只读检测本机外部软件（codex/qoder/copilot 等），检测表写入 --log',
    '  --log <路径>            将脱敏运行日志写入文件（成功或失败均落盘）',
    '  --stub                  使用本地桩模型演练整条交付链（无网络/无 key 自检）',
    '  -y, --yes               自动同意合并确认（删除与付费红线仍需显式确认或通过注入回调）',
    '  -h, --help              显示帮助',
  ].join('\n'));
}

function collectSecrets(hostMap) {
  const out = [];
  for (const cfg of Object.values(hostMap || {})) {
    if (!cfg || typeof cfg !== 'object') continue;
    for (const k of ['apiKey', 'token', 'secret']) {
      if (typeof cfg[k] === 'string' && cfg[k].trim()) out.push(cfg[k].trim());
    }
  }
  return [...new Set(out)];
}

/**
 * 复制目标文件夹到系统临时私有副本（严格跳过 .env、敏感文件、.git、node_modules、符号链接）。
 */
function copyTargetToSandbox(targetDir, sandboxDir) {
  fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(targetDir)) return;

  const walk = (srcDir, dstDir) => {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const ent of entries) {
      if (IGNORED_COPY_NAMES.has(ent.name)) continue;
      if (classifySensitiveName(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      const src = path.join(srcDir, ent.name);
      const dst = path.join(dstDir, ent.name);
      if (ent.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        walk(src, dst);
      } else if (ent.isFile()) {
        fs.copyFileSync(src, dst);
      }
    }
  };
  walk(targetDir, sandboxDir);
}

function snapshotTree(rootDir) {
  const map = new Map();
  if (!fs.existsSync(rootDir)) return map;
  const walk = (absDir, relPrefix) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (IGNORED_COPY_NAMES.has(ent.name)) continue;
      if (classifySensitiveName(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(absDir, ent.name);
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile()) map.set(rel, fs.readFileSync(abs));
    }
  };
  walk(rootDir, '');
  return map;
}

function computeSandboxDiff(targetDir, sandboxDir) {
  const before = snapshotTree(targetDir);
  const after = snapshotTree(sandboxDir);
  const added = [];
  const modified = [];
  const deleted = [];

  for (const [rel, buf] of after.entries()) {
    if (!before.has(rel)) added.push(rel);
    else if (!before.get(rel).equals(buf)) modified.push(rel);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) deleted.push(rel);
  }
  added.sort();
  modified.sort();
  deleted.sort();
  return { added, modified, deleted };
}

function applyDiffToTarget(targetDir, sandboxDir, diff, { allowDeletes = false } = {}) {
  fs.mkdirSync(targetDir, { recursive: true });
  const written = [];
  const removed = [];

  for (const rel of [...diff.added, ...diff.modified]) {
    const src = path.join(sandboxDir, rel);
    const dst = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    written.push(rel);
  }
  if (allowDeletes) {
    for (const rel of diff.deleted) {
      const dst = path.join(targetDir, rel);
      if (fs.existsSync(dst)) {
        fs.unlinkSync(dst);
        removed.push(rel);
      }
    }
  }
  return { written, removed };
}

// S6F-B：临时自检脚本隔离。副本内的 .my-agent-scratch/ 与 selfcheck 类脚本不进入交付清单。
const SCRATCH_DIR_NAMES = new Set(['.my-agent-scratch', '.my-agent-tmp']);
const SCRATCH_SCRIPT_RE = /^(?:self[-_]?check|selfcheck|check[-_]?self|sanity[-_]?check|tmp[-_]?check|scratch[-_]?check)(?:[-_.][\w.-]*)?\.(?:js|cjs|mjs|ts|py|sh|bash)$/i;

function isScratchArtifact(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/');
  const segs = rel.split('/').filter(Boolean);
  if (segs.length === 0) return false;
  if (segs.some((s) => SCRATCH_DIR_NAMES.has(s))) return true;
  return SCRATCH_SCRIPT_RE.test(segs[segs.length - 1]);
}

/**
 * 合并前过滤临时自检文件：只过滤本轮新增的文件（用户原有同名文件被修改仍照常交付），
 * 以及 .my-agent-scratch/ 目录下的任何变动。
 */
function filterScratchArtifacts(diff = {}) {
  const added = [];
  const modified = [];
  const skipped = [];
  for (const rel of Array.isArray(diff.added) ? diff.added : []) {
    if (isScratchArtifact(rel)) skipped.push(rel);
    else added.push(rel);
  }
  for (const rel of Array.isArray(diff.modified) ? diff.modified : []) {
    const relStr = String(rel || '').replace(/\\/g, '/');
    if (relStr.split('/').some((s) => SCRATCH_DIR_NAMES.has(s))) skipped.push(rel);
    else modified.push(rel);
  }
  return {
    ...diff,
    added,
    modified,
    deleted: Array.isArray(diff.deleted) ? diff.deleted.slice() : [],
    skipped,
  };
}

// 形似「验收命令」的写法：跑测试、跑单文件、语法检查、自检/校验脚本。
const ACCEPTANCE_CMD_RE = /(?:^|[\s;&|])(?:(?:node|npx|tsx|ts-node)\s+\S+\.(?:js|cjs|mjs|ts))|(?:^|[\s;&|])(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|check|verify|lint)|--check\b|\bself[-_]?check\b|\bverify\b|\bvalidate\b|\blint\b|\btest\b|pytest|vitest/i;

// 写手的自检常用内联 node -e：读产物文件并靠 process.exit 表示结论，也按验收命令看待。
function isAcceptanceShaped(command) {
  const cmd = String(command || '');
  if (ACCEPTANCE_CMD_RE.test(cmd)) return true;
  return /(?:^|[\s;&|])node\s+-e\b/.test(cmd) && /process\.exit|throw new Error|readFileSync/.test(cmd);
}

function baselineItemsOf(fam) {
  const first = fam.entries[0];
  return [...(first.items || [])];
}

function commandRunPassed(run) {
  if (!run || typeof run !== 'object') return true;
  if (run.timedOut) return false;
  if (run.signal) return false;
  if (run.passed === false) return false;
  if (typeof run.exitCode === 'number') return run.exitCode === 0;
  return run.passed !== false;
}

function describeCommandRun(run) {
  const cmd = String((run && run.command) || '').trim();
  if (run && run.timedOut) return `\`${cmd}\` 超时未结束`;
  if (run && typeof run.exitCode === 'number') return `\`${cmd}\` 退出码 ${run.exitCode}`;
  return `\`${cmd}\` 未拿到退出码${run && run.error ? `（${run.error}）` : ''}`;
}

function describeBlockingRun(run) {
  if (run && Array.isArray(run.droppedCheckItems) && run.droppedCheckItems.length > 0) {
    return `\`${String(run.command || '').trim()}\` 退出码 0，但改检查命令时删掉了原有检查项（${run.droppedCheckItems.join('、')}）`;
  }
  return describeCommandRun(run);
}

/**
 * 检查项提取（S6F-B2）：只认「结构化的被断言对象」——文件名（含 .card 这类类名）、
 * CSS 变量（--bg）、连字符标识（focus-visible、day-of-year、prefers-reduced-motion）。
 * 不认的东西：中文失败提示语、正则片段（含 \ 或 |）、函数调用/代码片段（var(--bg)、getDate()）、
 * 纯数字与带单位阈值（20KB 这类属检查参数，写松或换写法不算删项）、
 * 普通英文词与拼接片段（'id="'、'stylesheet'——写手常用 'id='+q+id+q 组装，逐字比对会误判）。
 * 判据落在「这条检查还碰不碰那个产物/变量/维度」上：文件不再读、变量不再查、维度整条消失才算删项。
 */
const CHECK_ITEM_LITERAL_RE = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;

function checkScanText(command) {
  const cmd = String(command || '');
  // node -e "…" / node -e '…' 的整段程序本身被引号包住，先脱壳再扫里面的字面量。
  const dq = cmd.match(/\bnode\s+-e\s+"([\s\S]*)"\s*$/);
  if (dq) return dq[1].replace(/\\"/g, '"');
  const sq = cmd.match(/\bnode\s+-e\s+'([\s\S]*)'\s*$/);
  return sq ? sq[1].replace(/\\'/g, "'") : cmd;
}

// 结构化检查对象：文件/类名（有扩展名或以 . 开头）、CSS 变量（--x）、连字符标识（focus-visible）。
function isStructuralCheckItem(v) {
  if (/^--[\w-]+/.test(v)) return true;
  if (/^(?:\.{0,2}[\w-]+)?\.[a-z0-9]{1,6}$/i.test(v)) return true;
  if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/i.test(v)) return true;
  return false;
}

function extractCheckItems(command) {
  const text = checkScanText(command);
  const items = new Set();
  const re = new RegExp(CHECK_ITEM_LITERAL_RE.source, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1] !== undefined ? m[1] : (m[2] || '');
    const v = raw.replace(/\\(["'\\])/g, '$1').trim();
    if (v.length < 3) continue;
    if (v.length > 120) continue;                        // 整段程序体，不是检查对象
    if (/[\u4e00-\u9fff]/.test(v)) continue;            // 中文失败提示语
    if (/[\\|]/.test(v)) continue;                      // 正则片段（a|b、\.）
    if (/\[\^?[^\]]*\]/.test(v)) continue;              // 字符组
    if (/[()]/.test(v)) continue;                        // 函数调用/代码片段（var(--bg)、getDate()）
    if (/^[-+]?\d+(?:\.\d+)?$/.test(v)) continue;       // 纯数字
    if (/^\d+(?:\.\d+)?\s*(?:px|kb|mb|gb|byte|bytes|字节)$/i.test(v)) continue; // 阈值+单位
    if (isStructuralCheckItem(v)) items.add(v);
  }
  return items;
}

function scriptTargetOf(command) {
  const m = String(command || '').match(/(?:^|[\s;&|])(?:node|npx|tsx|ts-node)\s+(\S+\.(?:js|cjs|mjs|ts))\b/);
  return m ? m[1] : '';
}

// 同一条验收检查的多次改写：交集占较大一方一半以上；或较小一方被完全覆盖（≥3 项且覆盖率 ≥80%，
// 处理「先写坏了一条、后面补全重跑」这种）；或跑的是同一个脚本文件。
function sameCheckFamily(prev, next) {
  if (prev.target && prev.target === next.target) return true;
  // 写手把同一条检查从内联 -e 搬进 .my-agent-scratch/ 自检脚本（内联引号难写时很常见）：同族。
  if (!prev.target && /(?:^|[\s;&|])node\s+\.my-agent-(?:scratch|tmp)\/\S+\.(?:js|cjs|mjs)\b/.test(next.command)
    && isAcceptanceShaped(prev.command)) return true;
  if (prev.items.size === 0 || next.items.size === 0) return false;
  let shared = 0;
  for (const it of next.items) if (prev.items.has(it)) shared += 1;
  if (shared / Math.max(prev.items.size, next.items.size) >= 0.5) return true;
  return shared >= 3 && shared / Math.min(prev.items.size, next.items.size) >= 0.8;
}

/**
 * S6F-B / S6F-B2 交付门控：只认 run_command 的真实退出码，不认模型自述。
 * - 同一条验收检查被改写重跑时，看「最后一次」结果：前面失败、后面重跑通过的不算失败；
 * - 但改写时不能删掉原有检查项：最终命令少了早先版本里的检查项（文件/字段/id/文本），仍判失败；
 * - 形似验收的命令（测试/校验/自检脚本）最后一次执行仍失败，阻断（防止失败后改跑一条无关命令蒙过去）。
 */
function evaluateCommandAcceptance(commandRuns = []) {
  const runs = (Array.isArray(commandRuns) ? commandRuns : [])
    .filter((r) => r && typeof r.command === 'string' && r.command.trim());
  if (runs.length === 0) {
    return { ok: true, checked: 0, last: null, failed: [], blocking: [], warnings: [], superseded: [], detail: '' };
  }
  const entries = runs.map((run) => ({
    run,
    command: run.command.trim(),
    items: extractCheckItems(run.command),
    target: scriptTargetOf(run.command),
  }));
  // 归族：只把「像同一条检查的改写」放在一起，避免把无关命令互相抵消。
  const families = [];
  for (const entry of entries) {
    let fam = null;
    for (const f of families) {
      if (sameCheckFamily(f.entries[f.entries.length - 1], entry)) { fam = f; break; }
    }
    if (!fam) {
      fam = { entries: [] };
      families.push(fam);
    }
    fam.entries.push(entry);
  }
  const last = runs[runs.length - 1];
  const failed = runs.filter((r) => !commandRunPassed(r));
  const blocking = [];
  const warnings = [];
  const superseded = [];
  for (const fam of families) {
    const lastEntry = fam.entries[fam.entries.length - 1];
    const lastRun = lastEntry.run;
    if (!commandRunPassed(lastRun)) {
      const acceptanceShaped = fam.entries.some((e) => isAcceptanceShaped(e.command));
      if (lastRun === last || acceptanceShaped) blocking.push(lastRun);
      else warnings.push(lastRun);
      continue;
    }
    // 最后一次通过：族内早先的失败算已修好，但要核对检查项没被删。
    for (const e of fam.entries.slice(0, -1)) {
      if (!commandRunPassed(e.run)) superseded.push(e.run);
    }
    if (fam.entries.length < 2) continue;
    if (lastEntry.items.size === 0 && lastEntry.target) {
      // 最后一条是脚本（node .my-agent-scratch/check.js 之类）：检查项写在脚本里，命令文本里看不到，不做删项判定。
      warnings.push({ ...lastRun, unresolvedItems: baselineItemsOf(fam) });
      continue;
    }
    const baseline = fam.entries[0];
    const dropped = [...baseline.items].filter((it) => !lastEntry.items.has(it));
    if (dropped.length > 0) blocking.push({ ...lastRun, droppedCheckItems: dropped });
  }
  if (blocking.length === 0) {
    return { ok: true, checked: runs.length, last, failed, blocking, warnings, superseded, detail: '' };
  }
  const parts = blocking.map((r) => describeBlockingRun(r));
  const detail = `验收命令未通过：${parts.join('；')}。写手的文字结论不能覆盖退出码：命令改到退出码 0 才算交付，改检查命令只能加项、不能删掉原有检查项。`;
  return { ok: false, checked: runs.length, last, failed, blocking, warnings, superseded, detail };
}

/**
 * 外部软件检测（只读）：把 ipc/external 的检测表变成可打印/可写日志的结构。
 */
async function runExternalDetection({ detectFn = null, secrets = [] } = {}) {
  try {
    const detect = typeof detectFn === 'function'
      ? detectFn
      : require('../ipc/external').detectExternalSoftware;
    const res = await detect({ probeLogin: false });
    const items = (Array.isArray(res && res.items) ? res.items : []).map((it) => {
      const det = (it && it.detected) || {};
      return {
        id: (it && it.id) || '',
        label: (it && it.label) || (it && it.id) || '(unknown)',
        status: (it && it.status) || '',
        statusLabel: (it && it.statusLabel) || (it && it.status) || '',
        installed: Boolean(det.installed),
        binaryPath: det.binaryPath || null,
        availability: det.availability || null,
        detail: redactSecrets(det.detail || '', secrets),
      };
    });
    return { ok: true, checkedAt: (res && res.checkedAt) || new Date().toISOString(), items, error: '' };
  } catch (err) {
    return {
      ok: false,
      checkedAt: new Date().toISOString(),
      items: [],
      error: redactSecrets((err && err.message) || String(err), secrets),
    };
  }
}

function formatExternalDetectionLines(detection, { withHeader = true } = {}) {
  if (!detection) return [];
  const lines = withHeader ? ['外部软件检测（只读，detectExternalSoftware）：'] : [];
  lines.push(`  检测时间：${detection.checkedAt || '(未知)'}`);
  if (detection.error) {
    lines.push(`  检测失败（不影响任务）：${detection.error}`);
    return lines;
  }
  if (!Array.isArray(detection.items) || detection.items.length === 0) {
    lines.push('  (未检测到外部软件条目)');
    return lines;
  }
  detection.items.forEach((it, idx) => {
    const install = it.installed ? `已安装${it.binaryPath ? `（${it.binaryPath}）` : ''}` : '未安装';
    const extra = it.availability && it.availability !== 'unsupported' ? ` | ${it.availability}` : '';
    lines.push(`  ${idx + 1}. ${it.label} [${it.statusLabel}] ${install}${extra}${it.detail ? ` | ${it.detail}` : ''}`);
  });
  return lines;
}

function formatCommandRunLines(commandRuns = [], secrets = []) {
  const runs = (Array.isArray(commandRuns) ? commandRuns : [])
    .filter((r) => r && typeof r.command === 'string' && r.command.trim());
  const lines = ['验收命令（run_command，只认退出码）：'];
  if (runs.length === 0) {
    lines.push('  (本轮没有 run_command 调用)');
    return lines;
  }
  const gate = evaluateCommandAcceptance(runs);
  const supersededSet = new Set(gate.superseded.map((r) => r.command.trim()));
  runs.forEach((r, idx) => {
    const okFlag = commandRunPassed(r);
    const codeText = r.timedOut
      ? '超时'
      : (typeof r.exitCode === 'number' ? `退出码 ${r.exitCode}` : `未拿到退出码${r.error ? `（${r.error}）` : ''}`);
    const verdict = okFlag ? '（通过）' : (supersededSet.has(r.command.trim()) ? '（失败，已被后续重跑通过）' : '（失败）');
    lines.push(`  ${idx + 1}. \`${redactSecrets(r.command, secrets)}\` -> ${codeText}${verdict}`);
    if (!okFlag) {
      const stderrTail = redactSecrets(String(r.stderrTail || '').trim(), secrets);
      const stdoutTail = redactSecrets(String(r.stdoutTail || '').trim(), secrets);
      if (stderrTail) lines.push(`     stderr：${stderrTail.replace(/\n/g, '\n     ')}`);
      else if (stdoutTail) lines.push(`     stdout：${stdoutTail.replace(/\n/g, '\n     ')}`);
    }
  });
  const okText = gate.ok
    ? '通过（同一验收命令的最后一次运行退出码 0）'
    : `未通过（${gate.blocking.map((r) => describeBlockingRun(r)).join('；')}）`;
  lines.push(`  验收结论：${okText}`);
  return lines;
}

/**
 * 终端 y/n 确认函数（支持单测注入自定义 promptFn）。
 */
function createTerminalPrompter(input = process.stdin, output = process.stdout) {
  return async function askYesNo(question, { defaultNo = true } = {}) {
    const suffix = defaultNo ? ' [y/N] ' : ' [Y/n] ';
    const rl = readline.createInterface({ input, output });
    return new Promise((resolve) => {
      rl.question(question + suffix, (answer) => {
        rl.close();
        const norm = String(answer || '').trim().toLowerCase();
        if (!norm) resolve(!defaultNo);
        else resolve(norm === 'y' || norm === 'yes' || norm === '是');
      });
    });
  };
}

function createCliStubProvider(providerId, prompt) {
  const observedModel = `${providerId}-cli-stub-v1`;
  let turn = 0;
  const wantsPpt = /ppt|演示文稿|幻灯片/i.test(String(prompt || ''));
  const wantsDelete = /删除|delete|移除/i.test(String(prompt || ''));

  return {
    id: providerId,
    label: `${providerId} 桩`,
    family: providerId,
    supportsToolCalls: true,
    DEFAULT_MODEL: observedModel,
    getProjectConfig: () => ({ key: `sk-cli-stub-${providerId}`, model: observedModel }),
    replayAssistant: (m) => m,
    projectChat: async () => {
      turn += 1;
      if (turn === 1) {
        if (wantsPpt) {
          return {
            ok: true,
            observedModel,
            usage: { inputTokens: 200, outputTokens: 120, totalTokens: 320 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'cli_ppt_1',
                type: 'function',
                function: {
                  name: 'create_pptx',
                  arguments: JSON.stringify({
                    path: 'demo.pptx',
                    title: '演示文稿',
                    theme: 'academic',
                    slides: [
                      { layout: 'cover', title: '演示文稿', subtitle: 'my-agent CLI 生成' },
                      { layout: 'bullets', title: '核心内容', bullets: ['通过内置工具箱生成', '支持终端交付'] },
                    ],
                  }),
                },
              }],
            },
          };
        }
        const calls = [{
          id: 'cli_w1',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'index.html',
              content: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>今日日期</title></head><body><h1 id="today"></h1><script>document.getElementById("today").textContent=new Date().toLocaleDateString("zh-CN");</script></body></html>\n',
            }),
          },
        }];
        if (wantsDelete) {
          calls.push({
            id: 'cli_d1',
            type: 'function',
            function: { name: 'delete_file', arguments: JSON.stringify({ path: 'old.txt' }) },
          });
        }
        return {
          ok: true,
          observedModel,
          usage: { inputTokens: 210, outputTokens: 110, totalTokens: 320 },
          message: { role: 'assistant', content: '', tool_calls: calls },
        };
      }
      return {
        ok: true,
        observedModel,
        usage: { inputTokens: 240, outputTokens: 40, totalTokens: 280 },
        message: { role: 'assistant', content: wantsPpt ? '已通过工具箱生成 demo.pptx。' : '已生成 index.html，等待终端确认合并。' },
      };
    },
  };
}

const NUMBER_CLAIM_RE = /(?:1[0-9]{3}|20[0-2][0-9])\s*年|\d+(?:\.\d+)?\s*(?:万余?|亿余?|千余?|百余?|余|多|\+|%|个|所|名|人|亩|公顷|平方公里|平方千米|项|门|种|位|强|级|座|栋|册|元|亿元|万元|美元|小时|分钟|天|周|月|年|倍|次)/g;

function extractDeckFactAudit(rootDir) {
  if (!rootDir) return null;
  const deckPath = path.join(rootDir, 'deck.json');
  if (!fs.existsSync(deckPath)) return null;
  let deck;
  try {
    deck = JSON.parse(fs.readFileSync(deckPath, 'utf8'));
  } catch (_) {
    return null;
  }
  if (!deck || !Array.isArray(deck.slides)) return null;
  const rawSources = Array.isArray(deck.sources) ? deck.sources.map((s) => String(s || '').trim()).filter(Boolean) : [];
  const sourceUrls = [];
  for (const s of rawSources) {
    const m = s.match(/https?:\/\/[^\s)）】]+/gi);
    if (m) {
      for (const u of m) if (!sourceUrls.includes(u)) sourceUrls.push(u);
    }
  }
  const facts = [];
  const seen = new Set();
  const currentYearRe = new RegExp(`^${new Date().getFullYear()}\s*年?$`);

  const scanText = (pageLabel, text, slideSource) => {
    const str = String(text || '').trim();
    if (!str || currentYearRe.test(str)) return;
    const matches = str.match(NUMBER_CLAIM_RE);
    if (!matches || matches.length === 0) return;
    const inlineUrls = str.match(/https?:\/\/[^\s)）】]+/gi) || [];
    const slideUrls = typeof slideSource === 'string' ? (slideSource.match(/https?:\/\/[^\s)）】]+/gi) || []) : [];
    const matchedUrls = inlineUrls.length > 0 ? inlineUrls : (slideUrls.length > 0 ? slideUrls : sourceUrls);
    for (const numToken of matches) {
      const key = `${pageLabel}|${numToken}|${str}`;
      if (seen.has(key)) continue;
      seen.add(key);
      facts.push({
        page: pageLabel,
        number: numToken.trim(),
        claim: str,
        sources: matchedUrls.length > 0 ? matchedUrls : rawSources,
        hasUrl: matchedUrls.some((u) => /^https?:\/\//i.test(u)),
      });
    }
  };

  deck.slides.forEach((slide, idx) => {
    if (!slide || typeof slide !== 'object') return;
    const pageLabel = `第 ${idx + 1} 页`;
    const slideSrc = slide.source || slide.sourceUrl || '';
    if (typeof slide.title === 'string') scanText(pageLabel, slide.title, slideSrc);
    if (typeof slide.subtitle === 'string') scanText(pageLabel, slide.subtitle, slideSrc);
    if (Array.isArray(slide.bullets)) {
      for (const b of slide.bullets) scanText(pageLabel, b, slideSrc);
    }
    if (Array.isArray(slide.metrics)) {
      for (const m of slide.metrics) {
        if (m && typeof m === 'object') scanText(pageLabel, `${m.label || ''} ${m.value || ''} ${m.detail || ''}`, slideSrc);
      }
    }
    if (typeof slide.note === 'string') scanText(`${pageLabel}口播`, slide.note, slideSrc);
    if (typeof slide.notes === 'string') scanText(`${pageLabel}口播`, slide.notes, slideSrc);
  });

  return { sources: rawSources, sourceUrls, facts };
}

function formatToolTraceLines(toolCalls = []) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return ['  (无工具调用)'];
  return toolCalls.map((tc, idx) => {
    const turnStr = tc && tc.turn ? `T${tc.turn} ` : '';
    const target = tc && tc.path
      ? `(${tc.path})`
      : (tc && tc.query
        ? `(query: ${tc.query.slice(0, 80)})`
        : (tc && tc.url
          ? `(url: ${tc.url.slice(0, 120)})`
          : (tc && tc.command ? `(${tc.command.slice(0, 60)})` : '')));
    const exitPart = tc && Object.prototype.hasOwnProperty.call(tc, 'exitCode')
      ? (typeof tc.exitCode === 'number' ? `(exit ${tc.exitCode})` : '(exit n/a)')
      : '';
    const status = tc && tc.ok
      ? `OK${exitPart}`
      : `FAIL:${(tc && tc.error) || (typeof tc.exitCode === 'number' ? `EXIT_${tc.exitCode}` : 'ERR')}${exitPart}`;
    return `  ${idx + 1}. ${turnStr}${tc && tc.name ? tc.name : '(unknown)'}${target} -> ${status}`;
  });
}

function writeCliRunLog(logPath, info = {}, secrets = []) {
  if (!logPath) return;
  const resolved = path.resolve(logPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const budget = info.budget || {};
  const usage = info.usage && typeof info.usage === 'object' ? info.usage : {};
  const totalTokens = Number(usage.totalTokens) || ((Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0));
  const spendFen = Number.isFinite(info.estimatedSpendFen) ? info.estimatedSpendFen : 0;
  const toolCalls = Array.isArray(info.toolCalls) ? info.toolCalls : [];
  const visitedDomains = Array.isArray(info.visitedDomains) ? info.visitedDomains : [];
  const lines = [
    `# my-agent CLI 运行日志`,
    `状态：${info.status || (info.ok ? 'SUCCESS' : 'FAILED')}`,
    `Node 版本：${process.version}`,
    `时间：${new Date().toISOString()}`,
    `需求：${redactSecrets(info.goal || '', secrets)}`,
    `任务类型：${budget.taskType || 'unknown'}${budget.label ? `（${budget.label}）` : ''} | 预算上限：${budget.maxTurns || '-'} 轮 / ${budget.maxToolCalls || '-'} 次工具`,
    `目标目录：${info.targetDir || '(无)'}`,
    `写手：${info.provider || '(无)'} | 真实模型回显：${info.observedModel || '(无)'}`,
    `轮数：${info.turns || 0}/${budget.maxTurns || '-'} | 工具调用：${toolCalls.length}/${budget.maxToolCalls || '-'} | Token：${totalTokens} | 估算花费：¥${(spendFen / 100).toFixed(4)}`,
  ];
  if (visitedDomains.length > 0) {
    lines.push(`联网访问域名：${visitedDomains.join('、')}`);
  }
  if (info.externalDetection) {
    lines.push(...formatExternalDetectionLines(info.externalDetection).map((l) => redactSecrets(l, secrets)));
  }
  if (!info.ok || info.cancelledReason) {
    if (info.error || info.detail) {
      lines.push(`失败原因：[${info.error || info.cancelledReason || 'ERROR'}] ${redactSecrets(info.detail || '', secrets)}`);
    }
    lines.push(`停在哪一步：${redactSecrets(info.stoppedAt || '未知步骤', secrets)}`);
    if (Array.isArray(info.confirmedWrites)) {
      lines.push(`沙箱内已产生文件（未合并）：${info.confirmedWrites.join('、') || '(无)'}`);
    }
  }
  const written = info.applied && Array.isArray(info.applied.written) ? info.applied.written : [];
  const removed = info.applied && Array.isArray(info.applied.removed) ? info.applied.removed : [];
  lines.push(`写入文件：${written.join('、') || '(无)'}`);
  lines.push(`删除文件：${removed.join('、') || '(无)'}`);
  lines.push(`工具调用轨迹：`, ...formatToolTraceLines(toolCalls).map((l) => redactSecrets(l, secrets)));
  if (Array.isArray(info.commandRuns) || info.acceptance) {
    lines.push(...formatCommandRunLines(info.commandRuns, secrets));
  }
  if (Array.isArray(info.skippedArtifacts) && info.skippedArtifacts.length > 0) {
    lines.push(`已跳过临时自检文件（不合并）：${info.skippedArtifacts.map((f) => redactSecrets(f, secrets)).join('、')}`);
  }
  if (info.factAudit) {
    const fa = info.factAudit;
    lines.push(`事实数字与来源核对（来自 deck.json）：`);
    lines.push(`  deck.json 来源列表：${fa.sources.length > 0 ? fa.sources.join(' | ') : '(无)'}`);
    if (fa.facts.length === 0) {
      lines.push(`  (deck.json 中未包含具体事实数字)`);
    } else {
      fa.facts.forEach((f, idx) => {
        const srcText = f.sources && f.sources.length > 0 ? f.sources.join(' | ') : '【无来源网址】';
        lines.push(`  ${idx + 1}. [${f.page}] 数字「${f.number}」| 原文：${redactSecrets(f.claim, secrets)} | 来源：${redactSecrets(srcText, secrets)}`);
      });
    }
  }
  if (info.summary) {
    lines.push(`摘要：${redactSecrets(info.summary, secrets)}`);
  }
  lines.push('');
  fs.writeFileSync(resolved, lines.join('\n'), 'utf8');
}

/**
 * 执行一次完整的终端任务：私有副本隔离 -> 负责人规划（可选）-> 内置写手（含工具箱）-> 红线 y/n 确认（删除/花钱/合并）-> 落盘交付。
 */
async function executeCliTask({
  prompt,
  dir,
  provider = 'deepseek',
  leader = null,
  model = null,
  planFirst = false,
  planOnly = false,
  mcp = true,
  offline = false,
  yes = false,
  stub = false,
  maxSpendFen = 500,
  maxTurns = null,
  maxToolCalls = null,
  detectExternal = false,
  detectExternalFn = null,
  logPath = null,
  allowedDeletes = [],
  askYesNo = null,
  onLog = console.log,
  providerOverride = null,
  hostConfigOverride = null,
} = {}) {
  const goal = String(prompt || '').trim();
  const targetDir = path.resolve(dir || process.cwd());
  const taskMode = planOnly ? 'read-only' : 'workspace-write';
  const budget = resolveTaskBudget({ prompt: goal, mode: taskMode, maxTurns, maxToolCalls });

  if (!goal) {
    const stoppedAt = '参数校验阶段（未提供需求文本）';
    writeCliRunLog(logPath, {
      ok: false,
      status: 'FAILED',
      goal,
      budget,
      targetDir,
      provider,
      error: 'EMPTY_PROMPT',
      detail: '需求内容不能为空。',
      stoppedAt,
    });
    return { ok: false, error: 'EMPTY_PROMPT', detail: '需求内容不能为空。', stoppedAt, budget };
  }
  fs.mkdirSync(targetDir, { recursive: true });

  const hostMap = stub ? {} : (hostConfigOverride || providersIndex.loadHostReviewerConfig());
  const secrets = collectSecrets(hostMap);
  const prompter = typeof askYesNo === 'function' ? askYesNo : createTerminalPrompter();
  const safeLog = (msg) => onLog(redactSecrets(String(msg || ''), secrets));

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-cli-'));
  const redlineDecisions = { paid: [], delete: null, merge: null };
  let currentStage = '初始化私有副本';

  try {
    copyTargetToSandbox(targetDir, sandboxDir);

    currentStage = '解析模型提供方与凭据';
    const resolvedProvider = providerOverride
      || (stub ? createCliStubProvider(provider, goal) : providersIndex.getApiWriterProvider(provider));
    const effectiveHostConfig = stub
      ? { apiKey: `sk-cli-stub-${provider}` }
      : (hostMap[provider] || null);

    // 红线 ①：花钱确认（付费生图确认卡 -> 终端问 y/n）
    const confirmPaidImage = async (card) => {
      const desc = `【花钱红线确认】即将调用付费生图模型 ${card.model}（估算约 ¥${((card.estimatedFen || 10) / 100).toFixed(2)}），原因：${card.reason || '高清配图'}。是否允许？`;
      const ok = await prompter(desc, { defaultNo: true });
      redlineDecisions.paid.push({ kind: 'paid_image', model: card.model, approved: ok });
      return ok;
    };

    safeLog(`[my-agent] 目标目录：${targetDir}`);
    safeLog(`[my-agent] 写手：${provider}${leader ? ` | 负责人规划：${leader}` : ''}${stub ? '（桩模式）' : ''}`);
    safeLog(`[my-agent] 任务类型：${budget.taskType}（${budget.label}） | 预算上限：${budget.maxTurns} 轮 / ${budget.maxToolCalls} 次工具`);

    // S6F-B：--detect-external 在动手前只读探测一次外部软件，检测表同时打印并写入运行日志。
    let externalDetection = null;
    if (detectExternal) {
      currentStage = '外部软件检测';
      externalDetection = await runExternalDetection({ detectFn: detectExternalFn, secrets });
      safeLog(`[my-agent] 外部软件检测（只读，probeLogin=false）：`);
      for (const line of formatExternalDetectionLines(externalDetection, { withHeader: false })) safeLog(line);
    }

    currentStage = '内置写手执行循环';
    const loopRes = await runApiWriterLoop({
      providerId: provider,
      provider: resolvedProvider,
      hostConfig: effectiveHostConfig,
      sandboxDir,
      mode: taskMode,
      task: {
        goal,
        taskType: budget.taskType,
        ...(model ? { model } : {}),
        ...(allowedDeletes.length ? { deletes: allowedDeletes } : {}),
      },
      allowedDeletes,
      planFirst: Boolean(planFirst || leader),
      ...(leader && !stub ? { architectProviderId: leader, architectHostConfig: hostMap[leader] || null } : {}),
      enableToolbox: true,
      toolboxHostConfig: hostMap.zhipu || null,
      confirmPaidImage,
      enableWebTools: !stub && !offline,
      // 默认跟随用户启用的 MCP 配置；--no-mcp 显式关闭。
      enableMcp: mcp === false ? false : undefined,
      maxTurns: budget.maxTurns,
      maxToolCalls: budget.maxToolCalls,
      maxTotalTokens: budget.maxTotalTokens,
      minCallIntervalMs: stub ? 0 : undefined,
      estimateSpendFen: (usage) => estimateSpendFenForUsage(provider, usage),
    });

    const spendFen = estimateSpendFenForUsage(provider, loopRes.usage);

    if (!loopRes.ok) {
      const detail = redactSecrets(loopRes.detail || loopRes.error || '执行失败', secrets);
      const stoppedAt = redactSecrets(
        loopRes.stoppedAt || `内置写手循环中止（第 ${loopRes.turns || 0}/${budget.maxTurns} 轮，错误：${loopRes.error || 'WRITER_FAILED'}）`,
        secrets
      );
      safeLog(`[my-agent] 执行失败：${detail}`);
      safeLog(`[my-agent] 停在哪一步：${stoppedAt}`);
      writeCliRunLog(logPath, {
        ok: false,
        status: 'FAILED',
        goal,
        budget,
        targetDir,
        provider,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns || 0,
        usage: loopRes.usage || null,
        estimatedSpendFen: spendFen,
        toolCalls: loopRes.toolCalls || [],
        confirmedWrites: loopRes.confirmedWrites || [],
        commandRuns: loopRes.commandRuns || [],
        externalDetection,
        error: loopRes.error || 'WRITER_FAILED',
        detail,
        stoppedAt,
        summary: loopRes.text || '',
      }, secrets);
      return {
        ok: false,
        error: loopRes.error || 'WRITER_FAILED',
        detail,
        stoppedAt,
        lastStep: loopRes.lastStep || null,
        budget,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns || 0,
        toolCalls: loopRes.toolCalls || [],
        confirmedWrites: loopRes.confirmedWrites || [],
        usage: loopRes.usage || null,
        estimatedSpendFen: spendFen,
        redlineDecisions,
      };
    }

    safeLog(`[my-agent] 完成 | 模型回显=${loopRes.observedModel || '(无)'} | 轮数=${loopRes.turns}/${budget.maxTurns} | 工具=${(loopRes.toolCalls || []).length}/${budget.maxToolCalls} | 估算花费=¥${(spendFen / 100).toFixed(4)}`);
    if (loopRes.text) safeLog(`[my-agent] 摘要：${loopRes.text}`);

    if (planOnly) {
      writeCliRunLog(logPath, {
        ok: true,
        status: 'PLAN_ONLY',
        goal,
        budget,
        targetDir,
        provider,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns,
        usage: loopRes.usage,
        estimatedSpendFen: spendFen,
        toolCalls: loopRes.toolCalls || [],
        commandRuns: loopRes.commandRuns || [],
        externalDetection,
        summary: loopRes.text,
      }, secrets);
      return {
        ok: true,
        planOnly: true,
        merged: false,
        budget,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns,
        toolCalls: loopRes.toolCalls || [],
        usage: loopRes.usage,
        estimatedSpendFen: spendFen,
        summary: loopRes.text,
        diff: { added: [], modified: [], deleted: [] },
        redlineDecisions,
      };
    }

    // S6F-B / S6F-B2 交付门控：只认 run_command 的真实退出码（不认模型自述）。
    // 同一条验收检查被改写重跑时看最后一次：前面失败、后面重跑通过不算失败；
    // 最后一次仍失败、或改写时删掉了早先版本的检查项 -> FAILED、不合并、CLI 非零退出。
    currentStage = '验收命令检查';
    const acceptance = evaluateCommandAcceptance(loopRes.commandRuns);
    for (const w of acceptance.warnings) {
      if (Array.isArray(w.unresolvedItems) && w.unresolvedItems.length > 0) {
        safeLog(`[my-agent] 提示：最后一次验收用的是脚本 ${describeCommandRun(w)}，检查项写在脚本里无法从命令文本核对（早先条目：${w.unresolvedItems.join('、')}），不阻断交付。`);
        continue;
      }
      safeLog(`[my-agent] 提示：${describeCommandRun(w)}（非验收命令，仅记日志，不阻断交付）`);
    }
    if (!acceptance.ok) {
      const stoppedAt = redactSecrets(`验收命令检查阶段（${acceptance.blocking.map((r) => describeBlockingRun(r)).join('；')}）`, secrets);
      const detail = redactSecrets(acceptance.detail, secrets);
      safeLog(`[my-agent] 验收失败：${detail}`);
      safeLog('[my-agent] 已拒绝合并（验收命令未通过，目标目录零写入）。');
      writeCliRunLog(logPath, {
        ok: false,
        status: 'FAILED',
        goal,
        budget,
        targetDir,
        provider,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns || 0,
        usage: loopRes.usage || null,
        estimatedSpendFen: spendFen,
        toolCalls: loopRes.toolCalls || [],
        confirmedWrites: loopRes.confirmedWrites || [],
        commandRuns: loopRes.commandRuns || [],
        acceptance,
        externalDetection,
        error: 'ACCEPTANCE_COMMAND_FAILED',
        detail,
        stoppedAt,
        summary: loopRes.text || '',
      }, secrets);
      return {
        ok: false,
        error: 'ACCEPTANCE_COMMAND_FAILED',
        detail,
        stoppedAt,
        merged: false,
        acceptance,
        commandRuns: loopRes.commandRuns || [],
        budget,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns || 0,
        toolCalls: loopRes.toolCalls || [],
        confirmedWrites: loopRes.confirmedWrites || [],
        usage: loopRes.usage || null,
        estimatedSpendFen: spendFen,
        redlineDecisions,
      };
    }
    safeLog(`[my-agent] 验收命令通过：${acceptance.checked} 条 run_command，最后一次退出码 0`);

    // 红线 ① 补充：若估算花费超预算阈值，合并前提醒并问 y/n
    if (Number.isFinite(maxSpendFen) && maxSpendFen > 0 && spendFen > maxSpendFen) {
      currentStage = '花钱红线确认';
      const spendOk = await prompter(
        `【花钱红线提醒】本次估算花费 ¥${(spendFen / 100).toFixed(2)} 已超过阈值 ¥${(maxSpendFen / 100).toFixed(2)}，是否继续合并交付？`,
        { defaultNo: true }
      );
      redlineDecisions.paid.push({ kind: 'budget_overrun', spendFen, maxSpendFen, approved: spendOk });
      if (!spendOk) {
        const stoppedAt = `花钱红线确认阶段（估算花费 ¥${(spendFen / 100).toFixed(2)} 超过阈值 ¥${(maxSpendFen / 100).toFixed(2)}，用户拒绝合并）`;
        safeLog('[my-agent] 已取消合并（超出预算阈值）。');
        writeCliRunLog(logPath, {
          ok: true,
          status: 'CANCELLED',
          cancelledReason: 'BUDGET_REJECTED',
          goal,
          budget,
          targetDir,
          provider,
          observedModel: loopRes.observedModel || null,
          turns: loopRes.turns,
          usage: loopRes.usage,
          estimatedSpendFen: spendFen,
          toolCalls: loopRes.toolCalls || [],
          confirmedWrites: loopRes.confirmedWrites || [],
          stoppedAt,
          summary: loopRes.text,
        }, secrets);
        return {
          ok: true,
          merged: false,
          cancelledReason: 'BUDGET_REJECTED',
          stoppedAt,
          budget,
          observedModel: loopRes.observedModel || null,
          turns: loopRes.turns,
          toolCalls: loopRes.toolCalls || [],
          usage: loopRes.usage,
          estimatedSpendFen: spendFen,
          diff: computeSandboxDiff(targetDir, sandboxDir),
          redlineDecisions,
        };
      }
    }

    currentStage = '计算沙箱文件差异';
    // S6F-B：临时自检脚本（selfcheck 类 / .my-agent-scratch 目录）不进正式变更清单。
    const rawDiff = computeSandboxDiff(targetDir, sandboxDir);
    const diff = filterScratchArtifacts(rawDiff);
    if (diff.skipped.length > 0) {
      safeLog(`[my-agent] 已跳过临时自检文件（不合并）：${diff.skipped.join('、')}`);
    }
    const totalChanges = diff.added.length + diff.modified.length + diff.deleted.length;
    if (totalChanges === 0) {
      safeLog('[my-agent] 没有文件变动，无需合并。');
      writeCliRunLog(logPath, {
        ok: true,
        status: 'NO_CHANGES',
        goal,
        budget,
        targetDir,
        provider,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns,
        usage: loopRes.usage,
        estimatedSpendFen: spendFen,
        toolCalls: loopRes.toolCalls || [],
        commandRuns: loopRes.commandRuns || [],
        skippedArtifacts: diff.skipped,
        externalDetection,
        summary: loopRes.text,
      }, secrets);
      return {
        ok: true,
        merged: false,
        budget,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns,
        toolCalls: loopRes.toolCalls || [],
        usage: loopRes.usage,
        estimatedSpendFen: spendFen,
        summary: loopRes.text,
        diff,
        redlineDecisions,
      };
    }

    safeLog('\n--- 拟合并变更清单 ---');
    for (const f of diff.added) safeLog(`  + 新增: ${f}`);
    for (const f of diff.modified) safeLog(`  ~ 修改: ${f}`);
    for (const f of diff.deleted) safeLog(`  - 删除: ${f}`);

    // 红线 ②：删除确认（即使传了 --yes，删除仍必须问 y/n）
    let allowDeletes = false;
    if (diff.deleted.length > 0) {
      currentStage = '删除红线确认';
      allowDeletes = await prompter(
        `【删除红线确认】将永久删除 ${diff.deleted.length} 个文件（${diff.deleted.join('、')}），是否允许删除？`,
        { defaultNo: true }
      );
      redlineDecisions.delete = allowDeletes;
      if (!allowDeletes) {
        safeLog('[my-agent] 已拒绝删除操作（将跳过删除，或你也可以取消合并）。');
      }
    }

    // 红线 ③：合并确认
    currentStage = '合并确认';
    const mergeApproved = yes
      ? true
      : await prompter(`【合并确认】是否将以上变更写入 ${targetDir}？`, { defaultNo: true });
    redlineDecisions.merge = mergeApproved;

    if (!mergeApproved) {
      const stoppedAt = '合并确认阶段（用户拒绝写入目标目录）';
      safeLog('[my-agent] 已取消合并，目标目录零写入。');
      writeCliRunLog(logPath, {
        ok: true,
        status: 'CANCELLED',
        cancelledReason: 'MERGE_REJECTED',
        goal,
        budget,
        targetDir,
        provider,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns,
        usage: loopRes.usage,
        estimatedSpendFen: spendFen,
        toolCalls: loopRes.toolCalls || [],
        confirmedWrites: loopRes.confirmedWrites || [],
        stoppedAt,
        summary: loopRes.text,
      }, secrets);
      return {
        ok: true,
        merged: false,
        cancelledReason: 'MERGE_REJECTED',
        stoppedAt,
        budget,
        observedModel: loopRes.observedModel || null,
        turns: loopRes.turns,
        toolCalls: loopRes.toolCalls || [],
        usage: loopRes.usage,
        estimatedSpendFen: spendFen,
        summary: loopRes.text,
        diff,
        redlineDecisions,
      };
    }

    currentStage = '合并写入目标目录';
    const applied = applyDiffToTarget(targetDir, sandboxDir, diff, { allowDeletes });
    safeLog(`[my-agent] 已合并交付：写入 ${applied.written.length} 个文件，删除 ${applied.removed.length} 个文件。`);

    const resultObj = {
      ok: true,
      merged: true,
      targetDir,
      budget,
      observedModel: loopRes.observedModel || null,
      turns: loopRes.turns,
      toolCalls: loopRes.toolCalls || [],
      usage: loopRes.usage,
      estimatedSpendFen: spendFen,
      summary: loopRes.text,
      diff,
      applied,
      acceptance,
      skippedArtifacts: diff.skipped,
      commandRuns: loopRes.commandRuns || [],
      redlineDecisions,
    };

    const factAudit = extractDeckFactAudit(targetDir) || extractDeckFactAudit(sandboxDir);
    writeCliRunLog(logPath, {
      ok: true,
      status: 'SUCCESS',
      goal,
      budget,
      targetDir,
      provider,
      observedModel: loopRes.observedModel || null,
      turns: loopRes.turns,
      usage: loopRes.usage,
      estimatedSpendFen: spendFen,
      toolCalls: loopRes.toolCalls || [],
      visitedDomains: loopRes.visitedDomains || [],
      factAudit,
      applied,
      commandRuns: loopRes.commandRuns || [],
      acceptance,
      skippedArtifacts: diff.skipped,
      externalDetection,
      summary: loopRes.text,
    }, secrets);

    return { ...resultObj, visitedDomains: loopRes.visitedDomains || [], factAudit };
  } catch (err) {
    const detail = redactSecrets((err && err.message) || String(err), secrets);
    const stoppedAt = `${currentStage}（未捕获异常）`;
    safeLog(`[my-agent] 异常中止：${detail}`);
    safeLog(`[my-agent] 停在哪一步：${stoppedAt}`);
    writeCliRunLog(logPath, {
      ok: false,
      status: 'ERROR',
      goal,
      budget,
      targetDir,
      provider,
      error: 'CLI_EXCEPTION',
      detail,
      stoppedAt,
    }, secrets);
    return {
      ok: false,
      error: 'CLI_EXCEPTION',
      detail,
      stoppedAt,
      budget,
      redlineDecisions,
    };
  } finally {
    try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch (_) {}
  }
}

/**
 * 交互模式（REPL）：支持连续提需求与斜杠命令。
 */
async function runInteractiveRepl(initialOpts = {}, { input = process.stdin, output = process.stdout } = {}) {
  let state = { ...initialOpts };
  const write = (line) => output.write(String(line) + '\n');
  const askYesNo = createTerminalPrompter(input, output);

  write(`my-agent 终端交互模式（目标目录：${state.dir} | 写手：${state.provider}）`);
  write('直接输入需求开始干活；输入 /help 查看命令，/exit 退出。');

  const rl = readline.createInterface({ input, output, prompt: 'my-agent> ' });
  rl.prompt();

  return new Promise((resolve) => {
    rl.on('line', async (rawLine) => {
      const line = String(rawLine || '').trim();
      if (!line) {
        rl.prompt();
        return;
      }
      if (line === '/exit' || line === '/quit') {
        rl.close();
        return;
      }
      if (line === '/help') {
        write('命令：/dir <路径> 切换目录 | /provider <id> 切换写手 | /status 查看当前配置 | /external 查看外部软件 | /exit 退出');
        rl.prompt();
        return;
      }
      if (line === '/status') {
        write(`目录：${state.dir} | 写手：${state.provider} | 负责人：${state.leader || '(无)'} | 桩模式：${state.stub ? '开' : '关'}`);
        rl.prompt();
        return;
      }
      if (line.startsWith('/dir ')) {
        state.dir = path.resolve(line.slice(5).trim());
        write(`已切换目标目录：${state.dir}`);
        rl.prompt();
        return;
      }
      if (line.startsWith('/provider ')) {
        state.provider = line.slice(10).trim().toLowerCase();
        write(`已切换写手提供方：${state.provider}`);
        rl.prompt();
        return;
      }
      if (line === '/external') {
        try {
          const ext = require('../ipc/external');
          const det = await ext.detectExternalSoftware({ probeLogin: false });
          for (const it of det.items) {
            write(`  - ${it.label} [${it.statusLabel}] ${it.detected.installed ? '已安装' : '未安装'}`);
          }
        } catch (err) {
          write(`外部软件探测失败：${(err && err.message) || String(err)}`);
        }
        rl.prompt();
        return;
      }

      rl.pause();
      try {
        await executeCliTask({
          ...state,
          prompt: line,
          askYesNo,
          onLog: write,
        });
      } catch (err) {
        write(`[my-agent] 异常：${(err && err.message) || String(err)}`);
      } finally {
        rl.resume();
        rl.prompt();
      }
    });

    rl.on('close', () => {
      write('已退出 my-agent 终端。');
      resolve({ ok: true });
    });
  });
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.prompt) {
    const res = await executeCliTask(opts);
    if (!res.ok) process.exitCode = 1;
    return;
  }
  await runInteractiveRepl(opts);
}

if (require.main === module) {
  main();
}

module.exports = {
  parseCliArgs,
  estimateSpendFenForUsage,
  copyTargetToSandbox,
  computeSandboxDiff,
  applyDiffToTarget,
  evaluateCommandAcceptance,
  extractCheckItems,
  formatCommandRunLines,
  filterScratchArtifacts,
  runExternalDetection,
  extractDeckFactAudit,
  createCliStubProvider,
  executeCliTask,
  runInteractiveRepl,
  main,
};
