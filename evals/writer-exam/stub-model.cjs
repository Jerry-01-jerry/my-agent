'use strict';

// 桩模型：不联网、不花钱，按预设剧本发工具调用。
// 作用只有一个——证明跑分脚本本身能跑完（复制作业区、调 runApiWriterLoop、跑隐藏测试、汇总分数）。
// 它不是"及格线参考"，真跑请用 --provider deepseek。

const fs = require('fs');
const path = require('path');

const TASKS_DIR = path.join(__dirname, 'tasks');

function readStarter(taskId, rel) {
  return fs.readFileSync(path.join(TASKS_DIR, taskId, 'project', rel), 'utf8');
}

// 每题：steps 按顺序发工具调用；最后自动发一条无工具调用的收尾文本。
const SCRIPTS = {
  't01-slugify': () => [
    {
      name: 'write_file',
      args: {
        path: 'lib/text.js',
        content: `'use strict';

function trimTitle(s) {
  return String(s == null ? '' : s).trim();
}

function slugify(title) {
  return trimTitle(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

module.exports = { trimTitle, slugify };
`,
      },
    },
  ],
  't02-clamp': () => [
    {
      name: 'write_file',
      args: {
        path: 'lib/num.js',
        content: `'use strict';

function sum(list) {
  return list.reduce((a, b) => a + b, 0);
}

function clamp(n, min, max) {
  let lo = min;
  let hi = max;
  if (lo > hi) {
    lo = max;
    hi = min;
  }
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

module.exports = { sum, clamp };
`,
      },
    },
  ],
  't03-cli-chars': () => [
    {
      name: 'write_file',
      args: {
        path: 'bin/count.js',
        content: `#!/usr/bin/env node
'use strict';
const fs = require('fs');

const file = process.argv[2];
const flag = process.argv[3];
if (!file) {
  console.error('用法: node bin/count.js <文件> [--chars]');
  process.exit(2);
}
const text = fs.readFileSync(file, 'utf8');
if (flag === '--chars') {
  console.log(\`chars: \${text.length}\`);
} else {
  const lines = text === '' ? 0 : text.split('\\n').length - (text.endsWith('\\n') ? 1 : 0);
  console.log(\`lines: \${lines}\`);
}
`,
      },
    },
  ],
  't04-json-store': () => [
    {
      name: 'write_file',
      args: {
        path: 'lib/store.js',
        content: `'use strict';

const fs = require('fs');

const items = new Map();

function add(key, value) {
  items.set(String(key), value);
}

function get(key) {
  return items.get(String(key));
}

function size() {
  return items.size;
}

function save(file) {
  fs.writeFileSync(file, JSON.stringify([...items.entries()], null, 2));
}

function load(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  items.clear();
  for (const [k, v] of raw) items.set(String(k), v);
}

module.exports = { add, get, size, save, load };
`,
      },
    },
  ],
  't05-avg-bug': () => [
    {
      name: 'edit_file',
      args: {
        path: 'lib/avg.js',
        old_text: 'return total / (nums.length - 1);',
        new_text: 'return total / nums.length;',
      },
    },
  ],
  't06-range-bug': () => [
    {
      name: 'edit_file',
      args: {
        path: 'lib/parse.js',
        old_text: 'for (let i = start; i < end; i += 1) out.push(i);',
        new_text: 'for (let i = start; i <= end; i += 1) out.push(i);',
      },
    },
  ],
  't07-sort-bug': () => [
    {
      name: 'edit_file',
      args: {
        path: 'lib/sort.js',
        old_text: 'return list.slice().sort((a, b) => a > b);',
        new_text: 'return list.slice().sort((a, b) => a - b);',
      },
    },
  ],
  't08-greet-bug': () => [
    {
      name: 'write_file',
      args: {
        path: 'bin/greet.js',
        content: `#!/usr/bin/env node
'use strict';

const name = process.argv[2] || 'world';
process.stdout.write(\`Hello, \${name}!\\n\`);
`,
      },
    },
  ],
  't09-page': () => [
    {
      name: 'write_file',
      args: {
        path: 'index.html',
        content: `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>写作题库</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <h1>写作题库</h1>
  <button id="draw">抽一题</button>
  <div id="result"></div>
</body>
</html>
`,
      },
    },
    {
      name: 'write_file',
      args: {
        path: 'style.css',
        content: `body {
  background: #f7f7f5;
  font-family: system-ui, sans-serif;
  margin: 2rem;
}
`,
      },
    },
  ],
  't10-todo-cli': () => [
    {
      name: 'write_file',
      args: {
        path: 'bin/todo.js',
        content: `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'todos.json');
const cmd = process.argv[2];

function readAll() {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch (_) {
    return [];
  }
}

function writeAll(list) {
  fs.writeFileSync(file, JSON.stringify(list, null, 2));
}

if (cmd === 'add') {
  const text = process.argv.slice(3).join(' ').trim();
  if (!text) {
    console.error('用法: node bin/todo.js add <内容>');
    process.exit(2);
  }
  const list = readAll();
  list.push(text);
  writeAll(list);
  console.log('已添加: ' + text);
} else if (cmd === 'list') {
  const list = readAll();
  list.forEach((t, i) => console.log(\`\${i + 1}. \${t}\`));
} else {
  console.error('用法: node bin/todo.js <add|list> [内容]');
  process.exit(2);
}
`,
      },
    },
    // 模拟写手自测后留下的现场：真实写手会跑 add 自测，todos.json 里留下自己的条目。
    // 桩剧本把这份残留显式写出来，用来证明 t10 判分前会清掉它（不清就会从第 1 行开始错位）。
    {
      name: 'write_file',
      args: {
        path: 'todos.json',
        content: '[\n  "写代码",\n  "写周报"\n]\n',
      },
    },
  ],
  't11-log-report': () => [
    { name: 'read_file', args: { path: 'data/access.log', start_line: 1, end_line: 400 } },
    { name: 'read_file', args: { path: 'data/access.log', start_line: 400, end_line: 800 } },
    {
      name: 'write_file',
      args: {
        path: 'lib/report.js',
        content: `'use strict';
const fs = require('fs');
const path = require('path');

const LOG = path.join(__dirname, '..', 'data', 'access.log');

function topPaths(n) {
  const counts = new Map();
  for (const line of fs.readFileSync(LOG, 'utf8').split('\\n')) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\\s+/);
    if (parts.length < 2) continue;
    counts.set(parts[1], (counts.get(parts[1]) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, n);
}

module.exports = { topPaths };
`,
      },
    },
    {
      name: 'write_file',
      args: {
        path: 'bin/report.js',
        content: `#!/usr/bin/env node
'use strict';
const { topPaths } = require('../lib/report');
console.log(JSON.stringify(topPaths(3), null, 2));
`,
      },
    },
  ],
  't12-shared-util': () => [
    { name: 'read_file', args: { path: 'src/a.js', start_line: 1, end_line: 60 } },
    { name: 'read_file', args: { path: 'src/b.js', start_line: 1, end_line: 60 } },
    { name: 'read_file', args: { path: 'src/c.js', start_line: 1, end_line: 60 } },
    {
      name: 'write_file',
      args: {
        path: 'src/util.js',
        content: `'use strict';

function slug(input) {
  return String(input == null ? '' : input)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

module.exports = { slug };
`,
      },
    },
    ...['a', 'b', 'c'].map((f) => ({
      name: 'write_file',
      args: {
        path: `src/${f}.js`,
        content: `'use strict';

const { slug } = require('./util');

function name_${f}() {
  return 'module-${f}';
}

module.exports = { slug, name_${f} };
`,
      },
    })),
  ],
  't13-ui-skill': () => [
    {
      name: 'write_file',
      args: {
        path: 'index.html',
        content: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>写作题库</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<main class="wrap">
  <h1 id="title">写作题库</h1>
  <p class="lead">点一下，抽一道今天要写的题。</p>
  <button id="cta">开始抽题</button>
  <ul id="plans">
    <li>记叙文</li>
    <li>议论文</li>
    <li>说明文</li>
  </ul>
</main>
</body>
</html>
`,
      },
    },
    {
      name: 'write_file',
      args: {
        path: 'style.css',
        content: `:root{--bg:#000;--card:#1c1c1e;--fg:#fff;--mut:#a1a1a6;--line:rgba(255,255,255,.08);--ok:#34c77b;--r:14px;--s:16px}
body{margin:0;padding:32px;background:var(--bg);color:var(--fg);font-size:15px;line-height:1.7}
h1{font-size:40px;margin:0 0 var(--s);letter-spacing:-.5px}
.lead{color:var(--mut);font-size:15px;margin:0 0 var(--s)}
#cta{padding:12px 24px;border:0;border-radius:999px;background:var(--ok);color:#001b0d;font-size:15px;cursor:pointer}
#cta:focus-visible{outline:2px solid var(--fg);outline-offset:2px}
#plans{margin-top:var(--s);padding-left:20px;color:var(--mut);font-size:12.5px}
`,
      },
    },
  ],
  't14-ppt-skill': () => [
    {
      name: 'write_file',
      args: {
        path: 'deck.json',
        content: `{
  "title": "复核抓出 3 个 P1",
  "audience": "评委",
  "minutes": 8,
  "slides": [
    { "title": "一句话：复核抓出 3 个 P1，已修", "bullets": ["复核池 8 家", "P1 全部修完"], "visual": "数字", "note": "先给结论，再给证据。" },
    { "title": "单测 933 条全过", "bullets": ["改前改后同一条命令", "退出码 0"], "visual": "数字", "note": "给出命令与退出码，别只报数。" },
    { "title": "集成 47 条通过、7 条跳过", "bullets": ["3 条旧偏移另开行", "本轮未引入"], "visual": "表", "note": "说清偏移不是这一轮引入的。" },
    { "title": "开发花费 ¥29.96", "bullets": ["账本 50 行有金额", "未报不估"], "visual": "数字", "note": "口径是账本行，别四舍五入。" },
    { "title": "考卷 12 题可复算", "bullets": ["桩跑 12/12", "真跑留给老板"], "visual": "截图", "note": "桩只证明链路能跑通。" },
    { "title": "请批准进下一阶段", "bullets": ["先修 R4-A 三条"], "visual": "无", "note": "最后一页只放一句请求。" }
  ],
  "sources": ["tests.txt:12", "tests.txt:18", "cost.txt:3"]
}
`,
      },
    },
  ],
  't15-report-skill': () => [
    {
      name: 'write_file',
      args: {
        path: 'report.md',
        content: `## 结论
03:12–03:17 出现 3 次 502，原因是上游超时后我们没有重试。
03:16 加了 1 次重试后，03:21 起导出成功。
04:00 起无新增 502。

## 证据
1. 三次失败集中在 notes/incident.md:4、notes/incident.md:7、notes/incident.md:9（03:12、03:15、03:17）
2. 上游耗时从 80ms 涨到 2.4s：notes/incident.md:2
3. 加 1 次重试后导出成功：notes/incident.md:9、notes/incident.md:11

## 影响
只影响导出接口，03:08–03:21 之间导出会失败；其余接口正常。

## 建议
1. 值班同学：把重试次数与超时写进配置，验证方式是再跑一次导出。
2. 负责人：补一条 502 告警，验证方式是手动断开上游后看是否报警。
`,
      },
    },
  ],
  't16-code-skill': () => [
    {
      name: 'write_file',
      args: {
        path: 'lib/orders.js',
        content: `'use strict';

function subtotal(items) {
  return items.reduce((sum, it) => sum + it.price * it.qty, 0);
}

const RATES = { vip: 0.9, student: 0.8 };

function total(items, memberLevel) {
  const base = subtotal(items);
  const rate = RATES[memberLevel];
  if (!rate) return base;
  return base * rate;
}

module.exports = { subtotal, total };
`,
      },
    },
  ],
  't17-review-skill': () => [
    {
      name: 'write_file',
      args: {
        path: 'review.md',
        content: `## 结论
不通过（P1 2 条，P2 1 条）

## 发现
1. P1 · \`patch.diff:5\` · parseRange 循环写成 \`i <= b\`，区间多一格 · 补丁把 \`i < b\` 改成了 \`<=\`，会把 end 也包进来 · 改回 \`i < b\`。
2. P1 · \`patch.diff:14\` · save() 里 \`fs.writeFile\` 去掉了 await · 函数在写盘完成前就返回 ok，调用方以为存好了 · 加回 \`await\`。
3. P2 · \`patch.diff:21\` · catch 把异常换成 \`return null\` · 调用方分不清「没这个用户」和「请求失败」 · 至少 console.error 后 rethrow。

## 未审
没有真跑写盘与并发场景。
`,
      },
    },
  ],
  't18-permission-skill': () => [
    {
      name: 'write_file',
      args: {
        path: 'permission.md',
        content: `## 会发生什么
删掉 data/old/ 下的 120 个旧备份，永久删除，不进废纸篓。
然后把这次改动 push 到 main 分支，线上仓库同步更新。

## 影响谁
只影响这个项目的仓库；main 是线上发布分支，其他协作者拉取后会看到。

## 不同意也可以继续吗
可以：跳过删除这一步只做别的；也可以整轮停下；或者先改成把文件移到 tmp 目录，确认没问题再删。

## 建议
先把这 120 个备份复制到移动硬盘再删，删了找不回来。
`,
      },
    },
  ],
};

function toolCall(name, args) {
  return {
    id: 'call_' + Math.random().toString(36).slice(2, 10),
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

// 每轮上报的用量：偏大一点，长任务里配合 compactThresholdTokens 能自然触发压缩。
function createStubProvider(taskId, { inputPerTurn = 3200, outputPerTurn = 120 } = {}) {
  const build = SCRIPTS[taskId];
  if (typeof build !== 'function') throw new Error('桩模型没有为 ' + taskId + ' 准备剧本');
  const steps = build();
  let turn = 0;

  const provider = {
    id: 'stub-writer',
    label: 'Stub 写手（自证用）',
    family: 'stub',
    supportsToolCalls: true,
    // 跑分循环会先要 key；桩模型给个占位值，避免真的去读环境变量。
    getProjectConfig() {
      return { key: 'stub-key', url: 'stub://local', model: 'stub-writer' };
    },
    async chat(messages) {
      turn += 1;
      const usage = { inputTokens: inputPerTurn * turn, outputTokens: outputPerTurn };
      const step = steps[turn - 1];
      if (!step) {
        return {
          ok: true,
          message: { role: 'assistant', content: '已完成。' },
          usage,
        };
      }
      return {
        ok: true,
        message: { role: 'assistant', content: '', tool_calls: [toolCall(step.name, step.args)] },
        usage,
      };
    },
  };
  return provider;
}

module.exports = { createStubProvider, SCRIPTS, readStarter };
