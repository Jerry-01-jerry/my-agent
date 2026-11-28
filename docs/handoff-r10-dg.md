# R10-DG · R10-DFR 残留修复

## 起因

R10-DFR 复核发现，Flash、Kimi 和项目 DeepSeek 按消息数组裁剪，完整 HTTP 请求还会加模型、流式标记和渠道参数。普通 Codex 的账本优先读取消息数组，漏算实际 stdin 的包装。长 Skill 触发裁剪时可能丢掉必保规则和 JSON 样例。复核还发现轮次证据守卫重复、普通派发摘要字段不足、成功发布缺少生产 Qoder 脱敏日志、宿主审计日志未被过滤，以及变异复跑命令缺失隔离前置条件。专项回归先复现了 HTTP 超限后仍发请求、超大必保段仍启动 Codex、证据守卫未共享、首轮审核缺字段和 Kimi 采到审计日志。详见 [R10-DFR](review-r10-dfr.md)。

## 改了什么

- `providers/chat-completions.js`（①）共用 JSON 序列化逻辑计算请求体字节数。发送层在启动请求前检查适配器构造并实际交给 `fetch` 的同一份序列化正文。回归「HTTP 发送层按实际序列化请求体拒绝超限，包括渠道字段」覆盖精确上限与超过一字节。
- `context.js`（①②）Flash 用带 `model`、`stream`、`thinking` 和 `max_tokens` 的完整请求体裁剪会话材料，再把同一批消息交给预算回调和发送闭包。固定摘要指令放不下时，负责人修订返回 `PROMPT_PROTECTED_OVERFLOW`。回归「修订摘要回调与账本同源」在开关两态捕获假 HTTP 服务收到的字节，开关开启时同时核对预留估算。
- `project/run.js`（①②③④）Kimi 全库摘要和 DeepSeek 项目计划按本次请求携带的模型、渠道参数及实际 JSON 字节裁剪。Codex 按最终只读包装裁剪。先减历史、目标等可裁内容，必保固定段仍超限即返回 `PROMPT_PROTECTED_OVERFLOW`，此时未预留、未启动模型。轮次证据复用成员证据库的守卫和原子写入，读取时继续核对群、run、round。冻结候选发布成功时，将生产 Qoder 提供的 `sanitizedLogs` 写入本机轮次证据。回归覆盖「项目 DeepSeek 按实际请求体裁剪」「裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约」「成员只交回结构化总结」「round-evidence 读写强制私有守卫」和「冻结候选成功发布归档完整写手过程」。
- `leader.js`（①②④）普通 Codex 只用最终 stdin 做账本估算。普通派发在 v2 开启时要求成员在最终交付末尾单独报告改动文件、测试退出码和内容摘要，审核与总结只取这些结构化字段及既有状态和计数。摘要最多 500 字，首轮同时提供原任务指令。成员未报告或格式无效时显示「未报告」。回归覆盖真实账本的 Codex stdin 估算与首轮审核、最终总结均提取结构化摘要。
- `project/member-evidence.js`（③）导出属主、目录权限、普通文件、文件权限和链接数守卫，以及私有文件读写入口。轮次证据采用同一实现，继续验证原有权限与归属。
- `project/files.js`（⑤）向事件日志拒绝表加入 `logs/audit.jsonl`。回归「events.jsonl / autonomy-events/ 及宿主事件日志加入 Kimi 采样与片段读取拒绝表」同时验证 Kimi 看不到内容哨兵且片段入口返回 `EVENT_LOG_FORBIDDEN`。
- `test/r10-intent.js`（①–⑥）新增和强化上述回归，用实际 HTTP 序列化链配合假 `fetch`，用生产同形的 `sanitizedLogs` 夹具验证归档，并对第二轮裁剪后提供给模型的 JSON 样例执行 `JSON.parse`。下列变异命令在加载任一生产模块前均用 `-r ./test/_isolate-env.js` 加载合成环境。
- `tasks/BOARD.md` 将 R10-DG 状态更新为「待验收」。

## 验证结果

| 命令 | 计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-intent.js` | `16 passed, 0 failed` | 0 |
| `node test/r10-budget.js` | `17 passed, 0 failed` | 0 |
| `npm test` | `561 passed, 0 failed` | 0 |
| `npm run test:integration` | `43 passed, 0 failed, 7 skipped` | 0 |

单测和集成使用本机回环假服务。默认沙盒中单测在回环端口报 `listen EPERM`，Electron 启动报 `SIGABRT`。允许本机监听与 Electron 启动后复跑。集成额外预加载同一环境隔离夹具，将桌面读文件用例指向临时桌面，7 项真实调用用例保持默认跳过。未读取工作仓库的 `.env` 或凭证，未发真实模型或余额请求，未对工作仓库执行 Git。全量单测内的旧用例照常运行它自行创建的临时仓库夹具。

片段读取沿用目录 fd 钉住及打开后复核。按 Muse 裁定记录已知残留，Node 接口没有 `openat`，叶子打开未能相对已打开的父目录 fd 执行。

冻结校验与 R10-DF 交付 SHA-256 一致。

| 冻结文件 | SHA-256 |
| --- | --- |
| `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` |
| `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` |

## 进程内变异

从工作仓库根目录运行。每个 Node 进程加载隔离夹具后，只把单个变异后的源码字符串传给当前进程的 `_compile`。全量专项的失败项和退出码如下。

```sh
for mutation in http stdin protected evidence summary qoder audit; do
  node -r ./test/_isolate-env.js - "$mutation" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

assert.deepEqual(process.execArgv.slice(0, 2), ['-r', './test/_isolate-env.js']);
const mutations = {
  http: ['providers/chat-completions.js',
    'if (options.maxRequestBytes > 0 && Buffer.byteLength(payload,',
    'if (false && Buffer.byteLength(payload,'],
  stdin: ['leader.js',
    '? { promptText: formatCliStdinPayload(boundedMessages,',
    '? { messages: boundedMessages, promptText: formatCliStdinPayload(boundedMessages,'],
  protected: ['project/run.js',
    'if (boundedBytes > limit) return promptProtectedOverflow();',
    'if (boundedBytes > limit) return { messages: out, truncated: true };'],
  evidence: ['project/member-evidence.js',
    '(requirePrivateMode && (stat.mode & 0o777) !== 0o700)',
    '(false && requirePrivateMode)'],
  summary: ['leader.js',
    'const report = readPlainTaskReport(rawBody);',
    'const report = {};'],
  qoder: ['project/run.js',
    'if (writeRun.sanitizedLogs) t.writerSanitizedLogs = writeRun.sanitizedLogs;',
    ''],
  audit: ['project/files.js',
    "base === 'audit.jsonl' &&",
    "base === 'other.jsonl' &&"],
};
const name = process.argv[2];
const [file, original, mutant] = mutations[name];
const target = path.resolve(file);
const loadJs = Module._extensions['.js'];
let applied = false;
Module._extensions['.js'] = (mod, filename) => {
  if (filename !== target) return loadJs(mod, filename);
  const source = fs.readFileSync(filename, 'utf8');
  assert.equal(source.split(original).length, 2, name);
  applied = true;
  mod._compile(source.replace(original, mutant), filename);
};
const { runR10IntentTests } = require('./test/r10-intent');
assert.equal(applied, true, name);
(async () => {
  let passed = 0;
  let failed = 0;
  await runR10IntentTests(async (title, test) => {
    try {
      await test();
      passed++;
    } catch (err) {
      failed++;
      console.log(`FAIL ${name} | ${title}`);
    }
  });
  console.log(`${name}: ${passed} passed, ${failed} failed`);
  process.exitCode = Number(failed > 0);
})().catch(err => { console.error(err); process.exitCode = 2; });
NODE
  printf 'exit %s\n' "$?"
done
```

```text
FAIL http | R10-DG ① HTTP 发送层按实际序列化请求体拒绝超限，包括渠道字段
http: 15 passed, 1 failed
exit 1
FAIL stdin | R10-DF ① P1-1：修订摘要回调与账本同源、关开关旧 Flash 上限、Kimi 字节上限、Codex 最终包装字节上限
stdin: 15 passed, 1 failed
exit 1
FAIL protected | R10-DG ① 项目 DeepSeek 按实际请求体裁剪，固定结构超限时零调用
FAIL protected | R10-DF ② P2-1：裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约，且带截断标记
protected: 14 passed, 2 failed
exit 1
FAIL evidence | R10-DF ⑤ P2-5：round-evidence 读写强制私有守卫 0700/0600/普通文件/软硬链/归属校验
evidence: 15 passed, 1 failed
exit 1
FAIL summary | R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态
summary: 15 passed, 1 failed
exit 1
FAIL qoder | R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态
qoder: 15 passed, 1 failed
exit 1
FAIL audit | R10-DF ⑦ P2-7：events.jsonl / autonomy-events/ 及宿主事件日志加入 Kimi 采样与片段读取拒绝表
audit: 15 passed, 1 failed
exit 1
```
