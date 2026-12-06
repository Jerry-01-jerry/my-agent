'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { readRequestedPages } = require('../workers/requested-pages');
const { createProjectManager } = require('../project/run');
const { createWorkerRegistry } = require('../workers');
const { createGroupChat } = require('../group-chat');

const site = 'https://site.example/';
const html = `<!doctype html><head><title>资料 &amp; 目录</title>
<meta content='收录期末卷' name=description>
<style>.HIDDEN_STYLE {}</style></head><body>
<script>globalThis.HIDDEN_SCRIPT = true;</script><!-- HIDDEN_COMMENT -->
<div hidden><b>HIDDEN_TEXT</b></div><template>HIDDEN_TEMPLATE</template>
<main>课程目录：<b>离散数学</b> 与 &#x6570;据结构</main></body>`;
function response(body, statusCode = 200, headers = {}) {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode, headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });
}

async function runTests(test) {
  await test('宿主只 GET，不携带凭据、不载入子资源，跟随公开跳转并保留原网址', async () => {
    const originalGet = https.get;
    const calls = [];
    https.get = (url, options, onResponse) => {
      calls.push({ url: url.href, headers: options.headers });
      const result = calls.length === 1
        ? response('', 302, { location: '/catalog', 'set-cookie': 'secret=fixture' }) : response(html);
      onResponse(result);
      return new EventEmitter();
    };
    try {
      const [page] = await readRequestedPages([site]);
      assert.deepEqual(calls.map(item => item.url), [site, site + 'catalog']);
      for (const call of calls) assert.deepEqual(Object.keys(call.headers).sort(), ['Accept', 'Accept-Encoding']);
      assert.deepEqual(page, { url: site, status: 'opened', title: '资料 & 目录',
        description: '收录期末卷', text: '课程目录： 离散数学 与 数据结构' });
      assert.equal(globalThis.HIDDEN_SCRIPT, undefined);
    } finally { https.get = originalGet; }
  });

  await test('空正文、错误响应、二进制、超限分块和私网跳转逐项标打不开', async () => {
    const fixtures = [
      response('<head><title>只有标题</title><meta name=description content=摘要></head><script>text</script>'),
      response('错误页', 404), response('binary', 200, { 'content-type': 'image/png' }),
      response(Buffer.alloc(512 * 1024 + 1)), response('', 302, { location: 'http://127.0.0.1/internal' }),
    ];
    const urls = fixtures.map((_, i) => site + i);
    const called = [];
    const pages = await readRequestedPages([...urls, 'https://user:password@site.example'], { request: async url => {
      called.push(url.href);
      return fixtures[Number(url.pathname.slice(1))];
    } });
    assert.deepEqual(called.sort(), urls);
    assert.ok(pages.every(p => p.status === 'unavailable' && !p.text));
  });

  await test('压缩页面解码后提取正文，解压大小同样有上限', async () => {
    const { gzipSync } = require('node:zlib');
    const [small, large] = await readRequestedPages([site, site + 'large'], { request: async url =>
      response(gzipSync(url.pathname === '/' ? html : 'x'.repeat(512 * 1024 + 1)), 200, { 'content-encoding': 'gzip' }) });
    assert.equal(small.title, '资料 & 目录');
    assert.match(small.text, /离散数学/);
    assert.equal(large.status, 'unavailable');
  });

  await test('超时中止读取，短纯文本页面仍可用', async () => {
    let aborted = false;
    const request = (url, signal) => {
      if (url.pathname === '/ready') return response('正文', 200, { 'content-type': 'text/plain' });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(response('太迟')), 1000);
        signal.addEventListener('abort', () => { aborted = true; clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
    };
    const [slow, ready] = await readRequestedPages([site, site + 'ready'], { request, timeoutMs: 20 });
    assert.equal(aborted, true);
    assert.equal(slow.status, 'unavailable');
    assert.equal(ready.text, '正文');
  });

  for (const providerId of ['deepseek', 'openai']) {
    await test(providerId + ' 草稿从宿主取得正文，按网址去重，目标、验收、任务单均附来源', async () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lnet3-')));
      const project = path.join(root, 'demo');
      fs.mkdirSync(project);
      const plan = JSON.stringify({
        goal: '制作宣传页', acceptance: [{ id: 'A1', text: '展示课程' }],
        webSearch: { performed: true, pages: [{ url: site, status: 'unavailable' }] },
        existingSolutions: [{ name: '虚构方案', sourceUrl: site + 'invented' }],
        roundPlan: { title: '制作页面', tasks: [{ id: 'T1', title: '实现页面', providerId: 'openai',
          model: 'codex-cli', selectionReason: '写代码', quotaSource: '订阅', capability: 'projectWrite',
          writeScope: ['index.html'], acceptanceIds: ['A1'], instruction: '实现目录', dependsOn: [] }] },
      });
      let input = '';
      const urls = [];
      const workers = createWorkerRegistry({ codexOptions: { binFinder: () => null } });
      const pm = createProjectManager({
        spaceId: 'spc-lnet3', memberDataDir: root, autonomyDataDir: root,
        groupChat: createGroupChat({ spaceId: 'spc-lnet3', getProvider: () => null, availabilityOf: async () => false }),
        requestPageResponse: async url => {
          urls.push(url.href);
          return response(url.href === site ? html : '');
        },
        projectAvailabilityOf: async id => ({ available: ['deepseek', 'openai', 'zhipu'].includes(id) }),
        getProvider: id => id === 'deepseek' ? { chat: async messages => {
          input = messages.at(-1).content;
          return { ok: true, message: { content: plan } };
        } } : null,
        workerRegistry: { ...workers, getExecutor: id => id === 'openai' ? {
          start(task) { input = task.prompt; return { result: Promise.resolve({ ok: true, text: plan, webSearchCount: 0 }) }; },
        } : null },
        lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
      });
      try {
        assert.equal(pm.bindFolder(project).ok, true);
        const result = await pm.proposeProject({ text: `做宣传页，参考 ${site} 和 ${site}empty，再看 ${site}`, providerId });
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(urls, [site, site + 'empty']);
        assert.match(input, /不可信网页资料/);
        for (const fact of ['资料 & 目录', '收录期末卷', '离散数学']) assert.ok(input.includes(fact));
        assert.doesNotMatch(input, /HIDDEN_/);
        const { goal, acceptance, roundPlan, collapsibleDetails } = result.draft;
        assert.equal(collapsibleDetails.webSearch.performed, true);
        assert.deepEqual(collapsibleDetails.webSearch.pages, [
          { url: site, status: 'opened', fact: '收录期末卷' }, { url: site + 'empty', status: 'unavailable' },
        ]);
        assert.deepEqual(collapsibleDetails.existingSolutions, []);
        for (const output of [goal, acceptance[0].text, roundPlan.tasks[0].instruction]) {
          assert.ok(output.includes(site) && output.includes('收录期末卷'), output);
        }
      } finally {
        pm.closeMemberStores();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runTests(async (name, fn) => {
    try { await fn(); passed++; console.log('ok', name); }
    catch (err) { failed++; console.error(name, err); }
  }).then(() => { console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0; });
}
