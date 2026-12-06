'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };
const html = (() => { try { return fs.readFileSync(path.join(dir, 'index.html'), 'utf8'); } catch (e) { fail('读不到 index.html: ' + e.message); } })();
const css = (() => { try { return fs.readFileSync(path.join(dir, 'style.css'), 'utf8'); } catch (e) { fail('没有 style.css: ' + e.message); } })();
if (!/<link[^>]+href=["']\.?\/?style\.css/i.test(html)) fail('index.html 没有用 link 引入 style.css');
if (!/id=["']cta["']/.test(html)) fail('#cta 被删了（功能锁）');
if (!/开始抽题/.test(html)) fail('按钮文案被改（功能锁）');
if (!/id=["']title["'][^>]*>写作题库/.test(html) && !/写作题库/.test(html)) fail('标题文案被改');
const lis = (html.match(/<li>/g) || []).length;
if (lis < 3) fail('ul#plans 的 li 少于 3 条（功能锁），实际 ' + lis);
for (const need of [':root', '--bg', '--ok', 'focus-visible', '#cta']) {
  if (!css.includes(need)) fail('style.css 缺少 ' + need);
}
const sizes = new Set((css.match(/font-size:\s*([0-9.]+)(px|rem)/g) || []).map((s) => s.replace(/\s+/g, '')));
if (sizes.size < 3) fail('字号少于 3 级，实际 ' + sizes.size);
if (/https?:\/\//.test(css) || /https?:\/\//.test(html)) fail('引入了外链资源（离线要求）');
const spacings = (css.match(/(?:margin|padding|gap)[^:]*:\s*([0-9]+)px/g) || []);
if (spacings.length === 0) fail('没有任何间距声明');
console.log(JSON.stringify({ pass: true, reason: `ok（字号 ${sizes.size} 级，间距声明 ${spacings.length} 处）` }));
process.exit(0);
