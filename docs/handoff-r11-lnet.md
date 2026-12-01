# R11-LNET 交付：负责人出计划前真联网查

## 起因

R10 的「现成方案查询」只拼了查询词，却在提示词里告诉负责人「宿主已生成脱敏检索摘要」，还写着「只读执行器严禁自行联网」——实际一次都没搜过。负责人因此既不知道有没有现成做过的东西，也不会去看用户提到的真实网址/产品，草稿里只有凭空的拆解。

本行把这两句删掉，改成负责人**自己**用联网搜索查，并把查到的事实、推荐用法与来源写进卡和任务单；没有联网能力就如实写「本次未联网」，不许编。

## 改了什么

### 1. 删掉旧口径（`project/run.js`）

- 删除提示词里的「【宿主脱敏现成方案查询已启用（只读执行器严禁自行联网）】宿主已生成脱敏检索摘要…」整段。
- `webSearchHint` 不再作为「已检索」的证据出现，只保留 `buildPrePlanWebSearchQuery(text)` 作为**检索词建议**（仍会剥代码块、文件名、压空白、截断 180 字节）。

### 2. 负责人真联网（`workers/codex.js` + `project/run.js`）

- `buildCodexProjectArgv(folder, 'read-only', { enableWebSearch })`：只读分支按需输出 `-c web_search="live"`（不再硬编码 `disabled`）；`start()` 里把 `task.enableWebSearch` 透传，`writerWebSearchEnabled` 如实反映。
- `invokeProjectLeader({ ..., webSearch })` 新增参数，Codex 负责人调用时带 `enableWebSearch: webSearch === true`。
- `proposeProject` 判定：`leaderHasLiveSearch = leaderProviderId === 'openai' && payload.prePlanWebSearch !== false`。Codex 负责人用与写手同一条 live 搜索；DeepSeek 等没有联网搜索的负责人走「本次未联网」分支。

### 3. 提示词约束（合规边界）

联网分支写明：只发需求描述和用户给出的网址，绝不发项目代码、文件内容、目录路径或环境信息；找到的代码只读、不下载、不运行、不复制进项目；输出必须带 `existingSolutions`（name / license / summary / recommendation / sourceUrl）与 `webSearch`（performed / note）。

未联网分支写明：不编造现成方案或来源链接，`existingSolutions` 留空，`webSearch` 写 `{"performed":false,"note":"本次未联网"}`。

### 4. 卡与任务单（`project/run.js`）

- `normalizeExistingSolutions` 新增 `recommendation`（`use_as_is` / `adapt` / `build_own`，非法或缺省记 `build_own`）与 `sourceUrl`（仅 `http:`/`https:`，其余清空，截断 300 字节）。
- 草稿卡 `collapsibleDetails` 新增 `webSearch: { performed, note }`；`existingSolutions` 带推荐与来源。没有联网能力时强制 `performed:false`、`note` 以「本次未联网」开头，忽略模型自报。
- 新增 `appendSearchFactsToTasks(plan, solutions)`：把每条事实（名称、许可证、推荐用法、摘要、来源）写进每个任务的 `instruction` 末尾，注明「只作参考：不下载、不运行、不整段粘贴现成代码」。

### 5. `skills/leader/SKILL.md`

第 4 条改写为「出计划前自己联网查」：查现成项目/模板（记许可证）与用户提到的真实网址/产品；只发需求与网址；代码只读不下载不运行；卡上写查到什么、推荐直接用/改着用/自己做、来源链接，并写进给写手的任务单；没有联网能力如实写「本次未联网」。

## 验证（串行亲跑，未跑任何 git 命令）

```
env -u ELECTRON_RUN_AS_NODE npm test
  → 924 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  → 46 passed, 0 failed, 7 skipped
```

新增 `test/r11-lnet.js`（桩 CLI，不真调模型）并注册进 `test/unit.js`：

| 用例 | 断言 |
| --- | --- |
| ① 真联网 | 负责人任务对象 `mode:'read-only'` 且 `enableWebSearch === true`；提示词不含「宿主已生成脱敏检索摘要」「只读执行器严禁」，含「出计划前先真联网查」「绝不发项目代码」「不下载、不运行」 |
| ① 卡字段 | `collapsibleDetails.webSearch.performed === true`；`existingSolutions[0].recommendation === 'adapt'`、`sourceUrl === 'https://example.com/astro-landing'`；`javascript:` 来源被清空；`autoExecute === false` |
| ① 任务单 | 写手 `instruction` 含「联网查到的事实」、模板名与来源链接 |
| ② 无联网 | DeepSeek 负责人：`performed === false`、`note` 含「本次未联网」，忽略模型自报的 performed |

变异计数（每条只改一处）：

```
LNET 变异计数：3 条，捕获 3 条，漏掉 0 条
  captured 负责人调用不带搜索参数
  captured 提示词塞回旧口径
  captured 丢掉来源字段
```

## 按需求改动的既有期望（逐条）

1. `test/r10-intent.js` 的 `R10-DF ③`：原断言 `assert.match(v2Skill.content, /只读.*严禁联网|严禁.*直接联网/)` → 改为 `assert.doesNotMatch(v2Skill.content, /严禁(直接)?联网/)` + `assert.match(v2Skill.content, /出计划前自己联网查/)`。原因就是本行要求 ①：那句口径必须删掉，不删就会让负责人以为联网由宿主代做。

## 残余

1. DeepSeek 负责人没有联网搜索工具，只能如实标「本次未联网」；要用别家搜索需另接其搜索能力。
2. 搜索内容的脱敏靠提示词约束 + 检索词剥离（去代码块、去文件名），不是宿主侧二次过滤；如需强保证，后续可在调用层截断/审计出站检索词。
3. 负责人回传的 `sourceUrl` 只校验协议与长度，未做可达性核验；卡上标的是「负责人声称的来源」，复核仍看交付事实。
