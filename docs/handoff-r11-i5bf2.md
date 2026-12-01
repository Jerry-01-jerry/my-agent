# R11-I5BF2 交付：盲测用例名必须完全一致

## 起因

I5BFR 复核（Codex）用一个反例证明兜底 ③ 还能被骗：盲测提交里登记 `optional behavior`，TAP 里实际通过的是 `optional behavior from cache`，旧判定 `name.includes(c.name)` 认为「包含就算」，于是合成树上并没有跑过那条登记用例，宿主仍暂存了合并卡。

同一段代码还有第二个毛病：核对用的是**脱敏后**的 TAP 文本。用例名里只要出现 `token` / `secret` / `?` 之类字样，整行会被脱敏成 `[REDACTED]`，名字对不上就误拒。

## 改了什么

**1. `project/run.js`：完全一致才算通过**

```js
// R11-I5BF2：必须完全对上（只允许去掉子测试层级前缀），子串/后缀相似一律不算。
const caseKey = (name) => {
  const parts = String(name || '').split(' > ');
  return parts[parts.length - 1].trim();
};
const passedKeys = new Set(caseTap.passedNames.map(caseKey).filter(Boolean));
const missingCases = declaredCases
  .filter((c) => !passedKeys.has(caseKey(c.name)))
  .map((c) => c.name);
```

- 去掉了 `name.includes(c.name)` 与 `endsWith('> ' + c.name)` 这两条宽松匹配。
- 两边都先按 ` > ` 切掉子测试层级前缀（`suite > case` 只剩 `case`），再比完全相等。
- 比不上就 `BLIND_CASES_SKIPPED`，detail 里点名未执行的用例，照旧不出合并卡。

**2. `project/test-runner.js`：内存里保留脱敏前原文**

```js
Object.defineProperty(stepResult, 'rawStdout', { value: stdout, enumerable: false, configurable: true });
Object.defineProperty(stepResult, 'rawStderr', { value: stderr, enumerable: false, configurable: true });
```

- 不可枚举 ⇒ `JSON.stringify` 看不到，进不了运行状态、日志、卡面，也不落盘。
- `roleSplitParseTap` 优先读 `rawStdout`，没有原文时退回 `stdout`（兼容既有调用方）。
- 因此名字里带 `token` / `?` 之类字样不会再被脱敏误拒。

## 验证（串行亲跑，未跑任何 git 命令）

```
env -u ELECTRON_RUN_AS_NODE npm test
  → 915 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  → 46 passed, 0 failed, 7 skipped
```

`test/r11-role-execution.js` 单跑 58 passed / 0 failed，`变异计数：12 条，捕获 12 条，漏掉 0 条`。

新增回归（Codex 两个反例各一条）：

| 用例 | 构造 | 期望 |
| --- | --- | --- |
| `R11-I5BF2 ③：名字相似（子串）不算通过` | 登记 `optional behavior` + `optional behavior from cache`，源码只定义后者 | `status failed` / `code BLIND_CASES_SKIPPED` / detail 点名 `optional behavior` / 无 `pendingMergeCard` |
| `R11-I5BF2 ③：两条用例都真跑过` | 两条都定义并执行 | `status merge-card-staged` / `pendingMergeCard` 非空 |

## 边界

1. 只去一层「子测试层级前缀」，按 ` > ` 切分取最后一段；node 的 TAP 嵌套再深也只保留最内层用例名。
2. `rawStdout` 为不可枚举属性，若有调用方用 `Object.assign` / 展开运算符复制步骤对象，原文不会被带走——核对发生在同一进程的原对象上，不影响判定。
3. 本行不单开复核行（并入 HV2），此链到此为止。
