'use strict';

require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ErrorCode } = require('../providers/chat-completions');
const {
  computeLineHash,
  runPostWriteSyntaxCheck,
  checkHtmlTagMatching,
} = require('../workers/harness-tools');
const {
  runApiWriterLoop,
  createSandboxToolExecutor,
  sanitizeMessagesForFallback,
  resetRatePaceState,
} = require('../workers/api-writer');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

// 1x1 最小合法 PNG 字节（用于纯本地图片附件桩测）
const TINY_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=',
  'base64'
);

async function runX4Tests(test) {
  console.log('\n— X4：写手稳健（限频重试与备用模型切换 / 写后轻量语法检查 / 任务与读文件图片输入）—');

  await test('X4 ①a 遇 429/503/临时网络错同模型退避重试最多 3 次，尊重 Retry-After 并恢复成功', async () => {
    const dir = mkTmpDir('my-agent-x4-retry-');
    try {
      const sleeps = [];
      const events = [];
      let calls = 0;
      const provider = {
        id: 'deepseek',
        label: 'DeepSeek 桩',
        family: 'deepseek',
        supportsToolCalls: true,
        DEFAULT_MODEL: 'deepseek-flash',
        getProjectConfig: () => ({ key: 'sk-ds-retry-001', model: 'deepseek-flash' }),
        replayAssistant: (m) => m,
        projectChat: async () => {
          calls += 1;
          if (calls === 1) {
            return { ok: false, error: ErrorCode.RATE_LIMIT, status: 429, retryAfterMs: 2500, detail: '429 rate limited' };
          }
          if (calls === 2) {
            return { ok: false, error: ErrorCode.OVERLOADED, status: 503, detail: '503 overloaded' };
          }
          if (calls === 3) {
            throw new Error('ECONNRESET socket hang up');
          }
          return {
            ok: true,
            observedModel: 'deepseek-flash',
            usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140 },
            message: { role: 'assistant', content: '重试三次后恢复成功。' },
          };
        },
      };

      const res = await runApiWriterLoop({
        providerId: 'deepseek',
        provider,
        sandboxDir: dir,
        mode: 'read-only',
        task: { goal: '验证瞬时报错重试' },
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1000,
        sleepFn: async (ms) => { sleeps.push(ms); return { ok: true }; },
        enableWebTools: false,
        enableToolbox: false,
        onEvent: (ev) => events.push(ev),
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(calls, 4, '应执行 1 次首调 + 3 次重试');
      assert.strictEqual(sleeps.length, 3, '应退避等待 3 次');
      assert.strictEqual(sleeps[0], 2500, '首次 429 必须尊重 Retry-After=2500ms');
      assert.strictEqual(sleeps[1], 200, '第 2 次 503 按指数退避 100*2^1=200ms');
      assert.strictEqual(sleeps[2], 400, '第 3 次网络错按指数退避 100*2^2=400ms');
      assert.strictEqual(res.transientRetries.length, 3);
      assert.strictEqual(events.filter((e) => e.type === 'retry').length, 3);
    } finally {
      rmDirSafe(dir);
    }
  });

  await test('X4 ①b 同模型 429 重试 3 次仍失败 → 带当前消息历史切换备用模型接着跑并推事件「X 被限频，已换 Y 接着做」', async () => {
    const dir = mkTmpDir('my-agent-x4-fallback-');
    try {
      fs.writeFileSync(path.join(dir, 'hello.txt'), 'world\n', 'utf8');
      const events = [];
      const sleeps = [];
      let primaryCalls = 0;
      let backupCalls = 0;
      let backupSeenMessages = null;

      const primaryProvider = {
        id: 'deepseek',
        label: 'DeepSeek 主力',
        family: 'deepseek',
        supportsToolCalls: true,
        DEFAULT_MODEL: 'deepseek-flash',
        getProjectConfig: () => ({ key: 'sk-ds-primary-1', model: 'deepseek-flash' }),
        replayAssistant: (m) => ({ ...m, reasoning_content: 'ds-internal-thought' }),
        projectChat: async () => {
          primaryCalls += 1;
          if (primaryCalls === 1) {
            return {
              ok: true,
              observedModel: 'deepseek-flash',
              usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"hello.txt"}' } }],
              },
            };
          }
          return { ok: false, error: ErrorCode.RATE_LIMIT, status: 429, retryAfterMs: 50, detail: 'Too many requests' };
        },
      };

      const backupProvider = {
        id: 'kimi',
        label: 'Kimi 备用',
        family: 'kimi',
        supportsToolCalls: true,
        DEFAULT_MODEL: 'kimi-k3.1-pro',
        getProjectConfig: () => ({ key: 'sk-kimi-backup-1', model: 'kimi-k3.1-pro' }),
        replayAssistant: (m) => m,
        projectChat: async (messages) => {
          backupCalls += 1;
          backupSeenMessages = JSON.parse(JSON.stringify(messages));
          return {
            ok: true,
            observedModel: 'kimi-k3.1-pro',
            usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330 },
            message: { role: 'assistant', content: '已接手完成，文件内容是 world。' },
          };
        },
      };

      const res = await runApiWriterLoop({
        providerId: 'deepseek',
        provider: primaryProvider,
        sandboxDir: dir,
        mode: 'read-only',
        task: { goal: '读取 hello.txt 并汇报内容' },
        fallbackModels: [
          { providerId: 'kimi', provider: backupProvider, model: 'kimi-k3.1-pro', hostConfig: { apiKey: 'sk-kimi-backup-1', model: 'kimi-k3.1-pro' }, minCallIntervalMs: 0 },
        ],
        maxTransientRetries: 3,
        retryBaseDelayMs: 10,
        sleepFn: async (ms) => { sleeps.push(ms); return { ok: true }; },
        enableWebTools: false,
        enableToolbox: false,
        onEvent: (ev) => events.push(ev),
      });

      assert.strictEqual(res.ok, true, `切换备用模型后应完成：${res.detail}`);
      assert.strictEqual(primaryCalls, 5, '第 1 轮成功 + 第 2 轮首调 429 + 3 次重试 = 5 次');
      assert.strictEqual(sleeps.length, 3, '主模型 429 应退避 3 次再切备用');
      assert.strictEqual(backupCalls, 1, '备用模型应接手完成第 2 轮');
      assert.strictEqual(res.observedModel, 'kimi-k3.1-pro');
      assert.strictEqual(res.family, 'kimi');
      assert.strictEqual(res.modelSwitches.length, 1);
      const swEv = events.find((e) => e.type === 'model_switched');
      assert.ok(swEv, '必须发出 model_switched 事件');
      assert.strictEqual(swEv.message, 'deepseek-flash 被限频，已换 kimi-k3.1-pro 接着做');

      // 确认备用模型带着第 1 轮的 read_file 工具历史接着跑（不重头来），且跨厂清理了 reasoning_content
      assert.ok(Array.isArray(backupSeenMessages));
      assert.ok(backupSeenMessages.some((m) => m.role === 'tool' && String(m.content).includes('world')), '必须保留第 1 轮工具结果历史');
      assert.ok(backupSeenMessages.every((m) => !('reasoning_content' in m)), '跨厂切换须清理旧厂商 reasoning_content');
    } finally {
      rmDirSafe(dir);
    }
  });

  await test('X4 ①c 额度耗尽/余额不足（QUOTA/402）不重试：有备用直接换，无备用直接返回可续跑', async () => {
    const dir = mkTmpDir('my-agent-x4-quota-');
    try {
      // 场景 1：有备用 → 0 次重试直接切换
      let sleeps = 0;
      let primaryCalls = 0;
      const quotaPrimary = {
        id: 'deepseek',
        label: 'DeepSeek 欠费桩',
        family: 'deepseek',
        supportsToolCalls: true,
        DEFAULT_MODEL: 'deepseek-flash',
        getProjectConfig: () => ({ key: 'sk-ds-q1', model: 'deepseek-flash' }),
        replayAssistant: (m) => m,
        projectChat: async () => {
          primaryCalls += 1;
          return { ok: false, error: ErrorCode.QUOTA, status: 402, detail: 'Insufficient balance' };
        },
      };
      const healthyBackup = {
        id: 'doubao',
        label: '豆包备用',
        family: 'doubao',
        supportsToolCalls: true,
        DEFAULT_MODEL: 'doubao-seed-2-1-pro',
        getProjectConfig: () => ({ key: 'sk-db-b1', model: 'doubao-seed-2-1-pro' }),
        replayAssistant: (m) => m,
        projectChat: async () => ({
          ok: true,
          observedModel: 'doubao-seed-2-1-pro',
          usage: { inputTokens: 100, outputTokens: 15, totalTokens: 115 },
          message: { role: 'assistant', content: '豆包接手完成。' },
        }),
      };

      const resSwitched = await runApiWriterLoop({
        providerId: 'deepseek',
        provider: quotaPrimary,
        sandboxDir: dir,
        mode: 'read-only',
        task: { goal: '额度耗尽切换测试' },
        fallbackModels: [
          { providerId: 'doubao', provider: healthyBackup, model: 'doubao-seed-2-1-pro', hostConfig: { apiKey: 'sk-db-b1', model: 'doubao-seed-2-1-pro' } },
        ],
        sleepFn: async () => { sleeps += 1; return { ok: true }; },
        enableWebTools: false,
        enableToolbox: false,
      });
      assert.strictEqual(resSwitched.ok, true);
      assert.strictEqual(primaryCalls, 1, '额度耗尽绝不重试同模型');
      assert.strictEqual(sleeps, 0, '额度耗尽绝不退避等待');
      assert.strictEqual(resSwitched.modelSwitches.length, 1);
      assert.ok(resSwitched.modelSwitches[0].message.includes('额度耗尽'));

      // 场景 2：无备用 → 0 次重试直接返回可续跑
      primaryCalls = 0;
      const resNoFallback = await runApiWriterLoop({
        providerId: 'deepseek',
        provider: quotaPrimary,
        sandboxDir: dir,
        mode: 'read-only',
        task: { goal: '无备用时返回可续跑' },
        fallbackModels: [],
        sleepFn: async () => { sleeps += 1; return { ok: true }; },
        enableWebTools: false,
        enableToolbox: false,
      });
      assert.strictEqual(resNoFallback.ok, false);
      assert.strictEqual(resNoFallback.code, ErrorCode.QUOTA);
      assert.strictEqual(resNoFallback.resumable, true);
      assert.strictEqual(primaryCalls, 1);
      assert.strictEqual(sleeps, 0);
    } finally {
      rmDirSafe(dir);
    }
  });

  await test('X4 ①d 视觉模型切到纯文本备用模型时自动剥离历史 image_url 防止 400', async () => {
    const msgs = [
      { role: 'system', content: 'sys' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '照这张图做页面' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'think',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{}' }, extra_content: { google: { thought_signature: 'sig' } } }],
      },
    ];
    const sanitized = sanitizeMessagesForFallback(msgs, {
      prevProviderId: 'gemini',
      targetProviderId: 'deepseek',
      targetSupportsVision: false,
    });
    assert.strictEqual(typeof sanitized[1].content, 'string');
    assert.ok(sanitized[1].content.includes('照这张图做页面'));
    assert.ok(sanitized[1].content.includes('看不了图'));
    assert.strictEqual('reasoning_content' in sanitized[2], false);
    assert.strictEqual('extra_content' in sanitized[2].tool_calls[0], false);
  });

  await test('X4 ②a 轻量语法检查：.js/.cjs/.mjs → node --check，.json → JSON.parse，.html → 标签配对，其他不查', async () => {
    const dir = mkTmpDir('my-agent-x4-syntax-');
    try {
      // .js 合法与语法错
      const goodJs = path.join(dir, 'ok.js');
      const badJs = path.join(dir, 'bad.mjs');
      fs.writeFileSync(goodJs, 'const x = 1 + 2;\nexport default x;\n', 'utf8');
      fs.writeFileSync(badJs, 'function broken( {\n  return 1;\n}\n', 'utf8');
      assert.strictEqual(runPostWriteSyntaxCheck(goodJs, 'ok.js').ok, true);
      const badJsRes = runPostWriteSyntaxCheck(badJs, 'bad.mjs');
      assert.strictEqual(badJsRes.checked, true);
      assert.strictEqual(badJsRes.ok, false);
      assert.strictEqual(badJsRes.kind, 'js');
      assert.ok(badJsRes.error.includes('SyntaxError') || badJsRes.error.includes('Unexpected'));

      // .json 合法与语法错
      assert.strictEqual(runPostWriteSyntaxCheck(path.join(dir, 'a.json'), 'a.json', '{"a":1}').ok, true);
      const badJsonRes = runPostWriteSyntaxCheck(path.join(dir, 'b.json'), 'b.json', '{"a":1,}');
      assert.strictEqual(badJsonRes.checked, true);
      assert.strictEqual(badJsonRes.ok, false);
      assert.strictEqual(badJsonRes.kind, 'json');

      // .html 合法（含 void 标签、注释、script 里的 `<`）与标签错配/未闭合
      const validHtml = '<!DOCTYPE html><html><head><meta charset="utf-8"><style>a > b { color: red; }</style></head><body><!-- <div> --><img src="a.png"><br><div class="box"><p>ok</p></div><script>if (a < b) console.log("<span>");</script></body></html>';
      assert.strictEqual(checkHtmlTagMatching(validHtml).ok, true);
      const badHtmlRes = runPostWriteSyntaxCheck(path.join(dir, 'bad.html'), 'bad.html', '<html><body><div><span>hi</div></body></html>');
      assert.strictEqual(badHtmlRes.checked, true);
      assert.strictEqual(badHtmlRes.ok, false);
      assert.strictEqual(badHtmlRes.kind, 'html');
      assert.ok(badHtmlRes.error.includes('span') || badHtmlRes.error.includes('div'));

      // 其他扩展名不检查
      assert.strictEqual(runPostWriteSyntaxCheck(path.join(dir, 'note.md'), 'note.md', '<div>unclosed').checked, false);
      assert.strictEqual(runPostWriteSyntaxCheck(path.join(dir, 'style.css'), 'style.css', 'body {').checked, false);
    } finally {
      rmDirSafe(dir);
    }
  });

  await test('X4 ②b 工具执行器 write_file / edit_file / hashline_edit / apply_patch 写后自动拼入语法报错', async () => {
    const dir = mkTmpDir('my-agent-x4-tool-syntax-');
    try {
      const exec = createSandboxToolExecutor({ sandboxRealPath: dir, mode: 'workspace-write', enableWebTools: false, enableToolbox: false });

      // 1) write_file 写坏 JS → 返回 syntaxError + hints
      const wBad = await exec.executeTool('write_file', { path: 'app.js', content: 'const a = (\n' });
      assert.strictEqual(wBad.ok, true);
      assert.ok(typeof wBad.syntaxError === 'string' && wBad.syntaxError.length > 0, 'write_file 坏 JS 须带 syntaxError');
      assert.ok(Array.isArray(wBad.hints) && wBad.hints.some((h) => h.includes('语法检查失败')));

      // 2) edit_file 写坏 JSON
      await exec.executeTool('write_file', { path: 'cfg.json', content: '{"ok": true}\n' });
      const eBad = await exec.executeTool('edit_file', { path: 'cfg.json', old_text: '"ok": true', new_text: '"ok": tru' });
      assert.strictEqual(eBad.ok, true);
      assert.ok(typeof eBad.syntaxError === 'string' && eBad.syntaxCheck.kind === 'json');

      // 3) hashline_edit 写坏 HTML
      const htmlContent = '<div>\n  <p>hi</p>\n</div>\n';
      await exec.executeTool('write_file', { path: 'index.html', content: htmlContent });
      const anchor = `2:${computeLineHash('  <p>hi</p>')}`;
      const hBad = await exec.executeTool('hashline_edit', { path: 'index.html', edits: [{ op: 'replace', anchor, content: '  <p>hi</span>' }] });
      assert.strictEqual(hBad.ok, true);
      assert.ok(typeof hBad.syntaxError === 'string' && hBad.syntaxCheck.kind === 'html');

      // 4) apply_patch 写坏 .cjs
      await exec.executeTool('write_file', { path: 'mod.cjs', content: 'module.exports = 1;\n' });
      const patchText = [
        '*** Begin Patch',
        '*** Update File: mod.cjs',
        '@@',
        '-module.exports = 1;',
        '+module.exports = { broken: [;',
        '*** End Patch',
      ].join('\n');
      const pBad = await exec.executeTool('apply_patch', { patch: patchText });
      assert.strictEqual(pBad.ok, true);
      assert.ok(typeof pBad.syntaxError === 'string' && Array.isArray(pBad.syntaxErrors) && pBad.syntaxErrors.length === 1);
    } finally {
      rmDirSafe(dir);
    }
  });

  await test('X4 ③a 任务入参支持图片：视觉模型在首条 user 消息带上 image_url，纯文本模型写明「用户附了 N 张图，当前模型看不了图」', async () => {
    const dir = mkTmpDir('my-agent-x4-task-img-');
    const attachDir = mkTmpDir('my-agent-x4-attach-');
    try {
      const img1 = path.join(attachDir, 'mockup.png');
      const img2 = path.join(dir, 'ref.jpg');
      fs.writeFileSync(img1, TINY_PNG_BUF);
      fs.writeFileSync(img2, TINY_PNG_BUF);

      // 1) 视觉模型（gemini）→ 首条 user 消息为多模态数组含 2 个 image_url
      let visionFirstUser = null;
      const visionProv = {
        id: 'gemini',
        label: 'Gemini 视觉桩',
        family: 'gemini',
        supportsToolCalls: true,
        supportsVision: true,
        DEFAULT_MODEL: 'gemini-3.8-flash',
        getProjectConfig: () => ({ key: 'sk-gm-v1', model: 'gemini-3.8-flash' }),
        replayAssistant: (m) => m,
        projectChat: async (messages) => {
          visionFirstUser = messages[1];
          return {
            ok: true,
            observedModel: 'gemini-3.8-flash',
            usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
            message: { role: 'assistant', content: '已看到两张设计图。' },
          };
        },
      };

      const resVision = await runApiWriterLoop({
        providerId: 'gemini',
        provider: visionProv,
        sandboxDir: dir,
        mode: 'read-only',
        task: { goal: '按设计图评审布局', images: [img1, 'ref.jpg'] },
        enableWebTools: false,
        enableToolbox: false,
      });
      assert.strictEqual(resVision.ok, true);
      assert.ok(Array.isArray(visionFirstUser.content), '视觉模型首条 user 消息必须是多模态数组');
      const imgParts = visionFirstUser.content.filter((p) => p && p.type === 'image_url');
      assert.strictEqual(imgParts.length, 2, '必须带上 2 张图的 image_url');
      assert.ok(imgParts[0].image_url.url.startsWith('data:image/png;base64,'));
      assert.ok(imgParts[1].image_url.url.startsWith('data:image/jpeg;base64,'));

      // 2) 非视觉模型（deepseek）→ 首条 user 消息为纯文本且写明「用户附了 2 张图，当前模型看不了图」
      let textFirstUser = null;
      const textProv = {
        id: 'deepseek',
        label: 'DeepSeek 纯文本桩',
        family: 'deepseek',
        supportsToolCalls: true,
        supportsVision: false,
        DEFAULT_MODEL: 'deepseek-v4-pro',
        getProjectConfig: () => ({ key: 'sk-ds-t1', model: 'deepseek-v4-pro' }),
        replayAssistant: (m) => m,
        projectChat: async (messages) => {
          textFirstUser = messages[1];
          return {
            ok: true,
            observedModel: 'deepseek-v4-pro',
            usage: { inputTokens: 150, outputTokens: 20, totalTokens: 170 },
            message: { role: 'assistant', content: '已知用户附了图但当前看不了图。' },
          };
        },
      };

      const resText = await runApiWriterLoop({
        providerId: 'deepseek',
        provider: textProv,
        sandboxDir: dir,
        mode: 'read-only',
        task: { goal: '按设计图评审布局', images: [img1, 'ref.jpg'] },
        enableWebTools: false,
        enableToolbox: false,
      });
      assert.strictEqual(resText.ok, true);
      assert.strictEqual(typeof textFirstUser.content, 'string', '纯文本模型不得发多模态数组');
      assert.ok(textFirstUser.content.includes('用户附了 2 张图，当前模型看不了图'), `缺少不可看图说明：${textFirstUser.content}`);
    } finally {
      rmDirSafe(dir);
      rmDirSafe(attachDir);
    }
  });

  await test('X4 ③b read_file 读本地图片：视觉模型附多模态 image_url，纯文本模型回「用户附了 1 张图，当前模型看不了图」', async () => {
    const dir = mkTmpDir('my-agent-x4-read-img-');
    try {
      fs.writeFileSync(path.join(dir, 'design.png'), TINY_PNG_BUF);

      // 1) 视觉模型调用 read_file('design.png') → 下一轮收到含 image_url 的多模态 user 消息
      let visionTurn = 0;
      let secondTurnMessages = null;
      const visionProv = {
        id: 'gemini',
        label: 'Gemini 视觉桩',
        family: 'gemini',
        supportsToolCalls: true,
        supportsVision: true,
        DEFAULT_MODEL: 'gemini-3.8-flash',
        getProjectConfig: () => ({ key: 'sk-gm-r1', model: 'gemini-3.8-flash' }),
        replayAssistant: (m) => m,
        projectChat: async (messages) => {
          visionTurn += 1;
          if (visionTurn === 1) {
            return {
              ok: true,
              observedModel: 'gemini-3.8-flash',
              usage: { inputTokens: 150, outputTokens: 20, totalTokens: 170 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'ri1', type: 'function', function: { name: 'read_file', arguments: '{"path":"design.png"}' } }],
              },
            };
          }
          secondTurnMessages = JSON.parse(JSON.stringify(messages));
          return {
            ok: true,
            observedModel: 'gemini-3.8-flash',
            usage: { inputTokens: 250, outputTokens: 20, totalTokens: 270 },
            message: { role: 'assistant', content: '已通过 read_file 查看 design.png。' },
          };
        },
      };

      const resVision = await runApiWriterLoop({
        providerId: 'gemini',
        provider: visionProv,
        sandboxDir: dir,
        mode: 'read-only',
        task: { goal: '读取 design.png 并描述' },
        enableWebTools: false,
        enableToolbox: false,
      });
      assert.strictEqual(resVision.ok, true);
      const lastUser = secondTurnMessages[secondTurnMessages.length - 1];
      assert.strictEqual(lastUser.role, 'user');
      assert.ok(Array.isArray(lastUser.content));
      assert.ok(lastUser.content.some((p) => p && p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')));

      // 2) 非视觉模型调用 read_file('design.png') → 不报 BINARY_FILE，明确返回「用户附了 1 张图，当前模型看不了图」且不附 image_url
      let textTurn = 0;
      let textSecondMsgs = null;
      const textProv = {
        id: 'deepseek',
        label: 'DeepSeek 纯文本桩',
        family: 'deepseek',
        supportsToolCalls: true,
        supportsVision: false,
        DEFAULT_MODEL: 'deepseek-v4-pro',
        getProjectConfig: () => ({ key: 'sk-ds-r1', model: 'deepseek-v4-pro' }),
        replayAssistant: (m) => m,
        projectChat: async (messages) => {
          textTurn += 1;
          if (textTurn === 1) {
            return {
              ok: true,
              observedModel: 'deepseek-v4-pro',
              usage: { inputTokens: 150, outputTokens: 20, totalTokens: 170 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'ri2', type: 'function', function: { name: 'read_file', arguments: '{"path":"design.png"}' } }],
              },
            };
          }
          textSecondMsgs = JSON.parse(JSON.stringify(messages));
          return {
            ok: true,
            observedModel: 'deepseek-v4-pro',
            usage: { inputTokens: 180, outputTokens: 20, totalTokens: 200 },
            message: { role: 'assistant', content: '当前模型看不了图。' },
          };
        },
      };

      const resText = await runApiWriterLoop({
        providerId: 'deepseek',
        provider: textProv,
        sandboxDir: dir,
        mode: 'read-only',
        task: { goal: '读取 design.png' },
        enableWebTools: false,
        enableToolbox: false,
      });
      assert.strictEqual(resText.ok, true);
      const toolMsg = textSecondMsgs.find((m) => m.role === 'tool' && m.tool_call_id === 'ri2');
      assert.ok(toolMsg);
      const parsed = JSON.parse(toolMsg.content);
      assert.strictEqual(parsed.ok, true);
      assert.strictEqual(parsed.isImage, true);
      assert.strictEqual(parsed.visionSupported, false);
      assert.ok(parsed.notice.includes('用户附了 1 张图，当前模型看不了图'));
      assert.ok(textSecondMsgs.every((m) => !Array.isArray(m.content)), '纯文本模型绝不收到 image_url 数组');
    } finally {
      rmDirSafe(dir);
    }
  });
}

if (require.main === module) {
  (async () => {
    resetRatePaceState();
    let passed = 0;
    let failed = 0;
    const run = async (name, fn) => {
      try {
        await fn();
        passed += 1;
        console.log('  ok  ' + name);
      } catch (err) {
        failed += 1;
        console.error('  FAIL ' + name);
        console.error('       ', err && err.stack ? err.stack : err);
      }
    };
    await runX4Tests(run);
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  })();
}

module.exports = { runX4Tests };
