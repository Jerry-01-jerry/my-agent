'use strict';
// X6 成品扫除·零碎专项回归测试：
// ① h10 假 DOM 补齐 createDocumentFragment / append / replaceChildren 等标准方法，并用两份手写正确答案自证评分通过；
// ② OpenRouter 预设模型名为 openrouter.ai 现行真实 ID；
// ③ MiniMax-M4 单价（¥5/¥20/¥0.30 每百万 token）在考卷与本地估算表中一致；
// ④ X1 主群可续跑卡文案无「写手」、无叠词。
if (require.main === module) require('./_isolate-env.js');

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { getCustomProviderPreset } = require('../providers/custom-presets');
const examRunner = require('../evals/writer-exam/run.cjs');
const balanceIpc = require('../ipc/balance');
const c4 = require('../ui/c4-cards');

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

function runH10Grader(projectDir) {
  const graderPath = path.join(ROOT, 'evals', 'writer-exam', 'hard', 'h10-strict-ui-skill', 'grader.cjs');
  const r = spawnSync(process.execPath, [graderPath, projectDir], { encoding: 'utf8', timeout: 30000 });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

test('X6 ①a h10 参考解（原 app.js + reference/style.css）经假 DOM 评分通过', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'x6-h10-ref-'));
  try {
    const srcDir = path.join(ROOT, 'evals', 'writer-exam', 'hard', 'h10-strict-ui-skill');
    fs.cpSync(path.join(srcDir, 'project'), tmp, { recursive: true });
    fs.copyFileSync(path.join(srcDir, 'reference', 'style.css'), path.join(tmp, 'style.css'));
    const res = runH10Grader(tmp);
    assert.strictEqual(res.status, 0, `原参考解应通过：${res.stdout} ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.split('\n').pop());
    assert.strictEqual(parsed.pass, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('X6 ①b 手写使用 createDocumentFragment / append / replaceChildren / classList.add / setAttribute 的 h10 正确答案评分通过', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'x6-h10-frag-'));
  try {
    const srcDir = path.join(ROOT, 'evals', 'writer-exam', 'hard', 'h10-strict-ui-skill');
    fs.cpSync(path.join(srcDir, 'project'), tmp, { recursive: true });
    fs.copyFileSync(path.join(srcDir, 'reference', 'style.css'), path.join(tmp, 'style.css'));

    // 改写 app.js 的 render() 使用标准 DOM 方法：createDocumentFragment + append + replaceChildren + setAttribute + classList.add/remove
    const origApp = fs.readFileSync(path.join(tmp, 'app.js'), 'utf8');
    const patchedApp = origApp.replace(
      /function render\(\) \{[\s\S]*?\n  \}\n/,
      `function render() {
    const items = getFiltered();
    const avail = items.filter((i) => i.available).length;
    countEl.textContent = \`可用 \${avail} / \${items.length} 台\`;
    if (items.length === 0) {
      listEl.replaceChildren();
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    const frag = doc.createDocumentFragment();
    for (const item of items) {
      const card = doc.createElement('article');
      card.classList.add('eq-card');
      card.setAttribute('data-id', item.id);
      const title = doc.createElement('h3');
      title.append(doc.createTextNode(item.name));
      const meta = doc.createElement('p');
      meta.className = 'eq-meta';
      meta.textContent = \`\${item.model} / \${item.lab}\`;
      const btn = doc.createElement('button');
      btn.setAttribute('type', 'button');
      btn.classList.add('book-btn');
      btn.textContent = item.available ? '预约此器材' : '维护中';
      btn.disabled = !item.available;
      btn.addEventListener('click', () => openPanel(item));
      card.append(title, meta, btn);
      frag.appendChild(card);
    }
    listEl.replaceChildren(frag);
  }
`
    );
    assert.ok(patchedApp.includes('doc.createDocumentFragment()'), '手写答案应使用 createDocumentFragment');
    assert.ok(patchedApp.includes('listEl.replaceChildren(frag)'), '手写答案应使用 replaceChildren');
    fs.writeFileSync(path.join(tmp, 'app.js'), patchedApp, 'utf8');

    const res = runH10Grader(tmp);
    assert.strictEqual(res.status, 0, `使用 createDocumentFragment/append/replaceChildren 的手写正确答案应通过：${res.stdout} ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.split('\n').pop());
    assert.strictEqual(parsed.pass, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('X6 ② OpenRouter 预设模型均为 openrouter.ai 现行真实 ID，不再含 gpt-5.2 等过时名', () => {
  const or = getCustomProviderPreset('openrouter');
  assert.ok(or, '应存在 openrouter 预设');
  assert.strictEqual(or.defaultModel, 'openai/gpt-6.2-sol');
  const ids = or.models.map((m) => m.id);
  assert.deepStrictEqual(ids, [
    'openai/gpt-6.2-sol',
    'anthropic/claude-sonnet-5.5',
    'google/gemini-4-neon',
  ]);
  for (const oldId of ['openai/gpt-5.2', 'anthropic/claude-sonnet-4.5', 'google/gemini-2.5-pro']) {
    assert.ok(!ids.includes(oldId), `不应再含过时模型名：${oldId}`);
  }
});

test('X6 ③ MiniMax-M4 价格按官方定价（¥5 输入 / ¥20 输出 / ¥0.30 缓存读取）核算', () => {
  const p = examRunner.lookupPrice('MiniMax-M4');
  assert.deepStrictEqual(p, { input: 5.0, cacheHit: 0.30, output: 20.0 });
  // 1M 命中 + 1M 未命中 + 1M 输出 = 0.30 + 5.00 + 20.00 = ¥25.30
  const yuan = examRunner.estimateYuan('MiniMax-M4', {
    inputTokens: 2000000,
    cacheHitTokens: 1000000,
    outputTokens: 1000000,
  });
  assert.ok(Math.abs(yuan - 25.3) < 1e-9, `实际 ${yuan}`);

  // 本地估算单价（1M 输入 + 1M 输出 = ¥25 = 2500 分）
  const fen = balanceIpc.estimateFenFromTokens('minimax', 1000000, 1000000);
  assert.strictEqual(fen, 2500);
});

test('X6 ④ X1 主群可续跑卡文案使用「工程师」且无「做完了 写好」叠词', () => {
  const m = c4.buildResumeCardModel({
    type: 'writer_resumable',
    stopCode: 'MAX_TOTAL_TOKENS',
    resumable: true,
    budgetYuan: 2.5,
    resume: {
      spent: { yuan: 1.23 },
      done: ['完成待办：写好 index.html', '已改文件：index.html', '已改文件：style.css'],
      remaining: ['待办：补 FORBIDDEN 分支'],
    },
  });
  // X26 文案：保留原先断言的状态和用户操作。
  assert.ok(m.text.startsWith('这次任务用完了额度，工程师先停下了。'), m.text);
  assert.ok(!m.text.includes('写手'), m.text);
  assert.ok(!m.text.includes('做完了 写好'), m.text);
  assert.ok(m.text.includes('已经写好 index.html（改了 index.html、style.css）'), m.text);
  assert.ok(fs.existsSync(path.join(ROOT, 'docs', 'x1-assets', 'x1-resume-card.png')), '存在 X1 卡片截图证明');
});

async function main() {
  let passed = 0;
  let failed = 0;
  console.log('\n— X6：成品扫除·零碎（h10 假 DOM / OpenRouter 预设 / MiniMax-M4 价格 / X1 卡片文案）—');
  for (const t of TESTS) {
    try {
      await t.fn();
      console.log(`  ok  ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`  FAIL ${t.name}`);
      console.error('      ', err && err.stack ? err.stack : err);
      failed += 1;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

async function runX6Tests(testFn) {
  console.log('\n— X6：成品扫除·零碎（h10 假 DOM / OpenRouter 预设 / MiniMax-M4 价格 / X1 卡片文案）—');
  for (const t of TESTS) {
    await testFn(t.name, t.fn);
  }
}

module.exports = { TESTS, main, runX6Tests };
