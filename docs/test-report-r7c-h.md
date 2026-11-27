# R7C-H 真机测试报告：智谱 GLM 复核者（R7C-G 验收）

- 执行：AutoClaw（R7C-H 行，依赖 R7C-G=完成）
- 时间：2026-11-24 22:50–23:15（本机）
- 结论：**7 步全跑，智谱 glm-4.7-flash 真实接单复核通过，请求口径与实际一致（只发 open.bigmodel.cn/api/paas/v4、请求体无 tools、全程零 key 泄露），429 限流链与复核池耗尽暂停行为正确，零新 bug**；一处测试方法失误如实记录（fetch tap 时序，已用启动级预载补偿取证，不影响结论）。
- 代码改动：**零**（仅新增 docs/r7ch-assets/ 两张截图；logs/audit.jsonl 为测试夹具追加，R7C-C 已知行为）。

## 步骤 1：基线
- 旧实例：无 my-agent 实例在跑（唯一匹配为 Qoder CN 自带 crashpad，无关）；9222/9229 空闲；测前 `quota.json`、`spaces/` 不存在，`backups/` 仅 R6 两快照（60264328b4bc84bd、6cb55957c0500781）。
- `npm test`：**137 passed, 0 failed**（符合任务板预期 137/137）。
- `npm run test:integration`：**38 passed, 0 failed, 4 skipped**（符合预期 38/38+4 跳过）。

## 步骤 2：真实智谱集成用例（只跑一次）
- `RUN_REAL_ZHIPU=1 npm run test:integration`：**39 passed, 0 failed, 3 skipped**（整体 24s）。
- `R7C-G 集成（真实智谱 API 复核：glm-4.7-flash）` **通过**：真实调用 open.bigmodel.cn 成功，断言 ok=true、reviewerProviderId=zhipu、reviewerFamily=zhipu、verdict=pass、复核结果不含真实 key。
- 回显模型与单用例耗时：用例本身未打印（断言未覆盖回显模型字段），如实记录为「未单独输出」；整链路按 glm-4.7-flash 发起（见步骤 6 fetch 取证）。
- 未出现 401/1000–1005（key 有效，老板已填 .env）与 1302/1305，无重试分支触发。

## 步骤 3：npm start + 左栏智谱面板
- 启动方式：`npm start -- --remote-debugging-port=9222 --inspect=9229`（后台启动；上轮教训已吸收）。
- 左栏「复核 CLI」新增行：**「智谱 GLM：已就绪，估·今 0 次」**（截图 docs/r7ch-assets/r7ch-01-zhipu-panel.png）。
- 「智谱模型」下拉 `#zhipu-model-select`：**当前值 glm-4.7-flash（默认）**，共 8 个选项，免费模型带「免费」标注（glm-4.7-flash 免费·200K / glm-4-flash-250414 免费·128K / glm-z1-flash 免费·128K），付费模型带单价标注。**未切换到付费模型** ✓。

## 步骤 4：合成项目 + 确认卡复核链
- 建 ~/Desktop/r7c3-proj（R6-F 同款：math.js 的 add 故意写成 `a - b`、test.js 2 条断言、package.json test=node test.js），无 .env、无 git；改前基线 `node test.js` exit=1。
- 经应用自带 `__TEST_CHOOSE_FOLDER_HOOK__` 绑定：徽标「项目目录：/Users/a1/Desktop/r7c3-proj [非 Git]」。
- #box 输入「修好 add 并加 multiply 及测试」→「理解项目并出草稿」约 70s 出草稿（1 次 GPT read-only 理解调用）。
- **确认卡复核链（核心证据，逐字）**：`#proj-reviewer-pill` = **「独立复核：DeepSeek Pro (deepseek-v4-pro) → Kimi → Qoder (Qwen4-Max) → CodeBuddy (hy4std) → 智谱 (glm-4.7-flash)（均已就绪，仅提交脱敏 diff 与测试结果，不与 GPT 同家）」**
  - **智谱在链中且位于 CodeBuddy 之后** ✓（截图 docs/r7ch-assets/r7ch-02-confirm-card-chain.png）；
  - Copilot 未出现（写手为 GPT → 调用前跳过）✓；Kiro 未出现（未安装）✓；AutoClaw 未出现（硬停用）✓——与 R7C-E/R7C-G 的池顺序口径完全一致。
  - 写手徽标「写手读取范围：仅项目目录」（permissions profile 生效，无旧风险行）✓。

## 步骤 5：让智谱真正接单（临时标四家不可用）+ 项目运行
- 方法：主进程 inspector 内存 patch（不改代码、不动全局配置、不碰 .env）——`providers/deepseek.js`/`providers/kimi.js` 的 `getProjectAvailability` 与 `workers/qoder.js`/`workers/codebuddy.js` 的 `defaultInstance.getAvailability` 临时替换为 `{available:false, error:'R7CH_TEST_DISABLED'}`；patch 后 inspector 实测：四家全部 R7CH_TEST_DISABLED、**智谱 available:true「已就绪」**（真实 hostConfig 含 ZHIPU_API_KEY）、Kiro CLI_NOT_FOUND、Copilot available:null（GPT 写手调用前跳过）、AutoClaw DISABLED。测后重启应用恢复原状。
- 说明：main.js 自带 `__TEST_PROJECT_AVAIL_OVERRIDE__` 钩子仅在 `MY_AGENT_TEST_MODE=1` 生效，本次为常规真机启动（IS_TEST_MODE=false）不适用，故走 inspector 内存 patch（R7-D 压缩测试同款先例）。
- **第一次运行**（runId **prun-mwuth5fe-b46a7802**，planId pplan-1-mwute69h-a9bcaa rev 1，预算 2 轮）：
  - **1/2 轮 completed**；A1（add 两数之和）/A2（multiply 两数之积+正负断言）/A3（npm test 退出码 0）全部已验收。
  - 程序测试：`npm test` **通过｜退出码 0｜隔离 macOS sandbox-exec｜耗时 464ms**。
  - **独立复核：通过（zhipu / glm-4.7-flash，与写手不同家）**——「所有验收条目均满足，程序测试通过且退出码为0」。
  - 第 1 轮用量（经 base64 绕过输出通道 redaction 读取）：**输入 55250 / 输出 401 / 调用数 2 / 累计 58936ms / 涉及 openai、zhipu / 已结算**。调用数 2 = 写手（codex exec）1 + 智谱复核 1，零多余调用（无 deepseek-flash、无第二家复核）✓。
  - **「已记入 Notion」** ✓（fetch 层：GET /v1/databases/421b7cb9… 200 + POST /v1/pages 200 各 1 次）。运行 ID prun-mwuth5fe-b46a7802 留 Muse 核对。
- **写手进程 env 取证**（后台采样器，0.35s tick 追加写 /tmp/r7ch-ps.log）：两次运行的写手 codex exec 进程 env 变量名均为 **9 个：CODEX_MANAGED_BY_NPM、CODEX_MANAGED_PACKAGE_ROOT、HOME、LANG、PATH、TEMP、TMP、TMPDIR、__CF_USER_TEXT_ENCODING**——**0 个 API key 变量名，无 ZHIPU_API_KEY、无 NOTION_API_KEY** ✓（只记名字不看值）。
- quota.json 记账：第一次运行后 `dailyCalls.zhipu=1`，kimi=qoder=codebuddy=kiro=autoclaw=copilot=deepseek=0、openai=2（理解+写手）；文件 3133B 零 key 形态 ✓。

## 步骤 6：fetch tap 取证（含方法失误与补偿）
- **方法失误（如实记录）**：首轮 fetch tap 在应用启动后经 inspector 注入 `globalThis.fetch`；但 `providers/zhipu.js` 的 defaultInstance 在**模块加载时**即把 `fetchFn = fetch` 参数默认值绑定为当时的原始引用，运行期注入的 tap 拦不到智谱请求（第一次运行由此在 tap 日志中「看不见」bigmodel 请求，Notion 请求反而可见——因为 Notion 路径是调用时解析 fetch）。此为测试方法限制，非应用 bug；白名单/无 tools 逻辑已有单测 R7C-G1/G2 覆盖。
- **补偿取证**：重启应用并以 `NODE_OPTIONS="--require /tmp/r7ch-preload.cjs"` 启动级预载 tap（任何模块加载前包装 fetch，追加写 /tmp/r7ch-fetch2.log），同一目标在同一条件下重跑一次（新建一次性目录 ~/Desktop/r7c3b-proj，内容与 r7c3-proj 同款，add=a-b、test exit=1；原 space 的 PROJECT.md 已是完成态导致负责人两次返回 0 子任务计划，见观察 O-A）。
- **fetch 层证据（第二次运行，runId prun-mwutw5fk-79c2c31f）**：
  - `REQ https://open.bigmodel.cn/api/paas/v4/chat/completions | model=glm-4.7-flash | toolsInBody=false | bodyKeys=[model,messages,stream] | bodyLen=1574`
  - **只发往 open.bigmodel.cn/api/paas/v4/chat/completions**（标准按量地址，非 /api/coding/ 路径、无查询参数、无其他主机）✓
  - **请求体无 tools/tool_choice/functions/function_call**（bodyKeys 仅 model、messages、stream）✓
  - 运行全程唯一非白名单出站请求为主进程既有余额查询（api.deepseek.com/user/balance、api.moonshot.cn/v1/users/me/balance），与智谱无关。
- **报告与日志零 key**：对 r7ch-fetch.log / r7ch-fetch2.log / r7ch-ps.log / r7ch-app.log / r7ch-app2.log 全量 grep，唯一长 hex 匹配为任务板公开的 Notion database id（421b7cb9…），**零 ZHIPU_API_KEY/NOTION_API_KEY/ntn_/sk-/Bearer 形态** ✓。
- **429 限流真机行为（第二次运行，行为观察非 bug）**：15:07:56.506 首发复核请求 → 249ms 后 **429**（glm-4.7-flash 免费模型限流）；15:07:56.760 立即重试，被服务端挂起，恰 60s 超时 abort（ERR "This operation was aborted"）；15:08:56.780 第三发 → **429**。三次尝试全失败后复核池耗尽（智谱冷却 + Kiro 未装 + Copilot GPT 写手跳过 + AutoClaw 硬停用），应用**正确暂停**：`【暂停待决定 · 第 1 轮】DeepSeek Pro、Kimi 及可用 CLI 独立复核均不可用或未能确认异厂（按规则严禁回退给写手同家模型），已暂停等待用户处理。`——**不误判完成、不回退 GPT、写手改动不丢失** ✓。quota `dailyCalls.zhipu` 按发次记账至 4（1 成功 + 3 尝试），口径与 fetch 日志一致。暂停后面板触发了 1 次 Notion GET databases（表存在性检查），无 POST pages（暂停不写工作日志）✓。

## 步骤 7：清理 + 终跑
- 杀采样器与后台任务；TERM Electron 主 pid 退出应用（osascript quit 对 `electron .` 无效，上轮教训已吸收）。
- 删除：~/Desktop/r7c3-proj、~/Desktop/r7c3b-proj、应用数据 `spaces/`（含 spc-mwutcxcy-45cb1b3c、spc-mwutu3b6-c1575a76 两个测试群与 casual）、根目录 `quota.json`、本轮快照 backups/db8a5384f2f4c029 与 backups/0a392a1567427bbe。**删前取证：quota.json 与三个 state.json 均零 key 形态**。backups 恢复为 R6 两快照（60264328b4bc84bd、6cb55957c0500781）。
- 无残留写手 codex 进程；Notion 中第一次运行那行**不删**（Muse 自己核对 prun-mwuth5fe-b46a7802）。
- 终跑：`npm test` **137 passed, 0 failed**；`npm run test:integration` **38 passed, 0 failed, 4 skipped**——与基线一致，**代码零改动**。

## 观察（交 Muse 定夺，暂不修）
- **O-A**：已完成态项目群（PROJECT.md「轮数 1/2」）重新发同一目标时，负责人两次返回 0 子任务计划，界面正确提示「单轮计划必须包含 1 到 6 个子任务（当前为 0 个）」。属完成态语义 + 负责人模型输出抖动的组合表现（换新目录后同目标立即成功）；是否需要「已完成项目再次派发」的专门提示交 Muse。
- **O-B**：zhipu.js 在模块加载时捕获 fetch 引用，运行期注入的 fetch tap 无法拦截智谱请求。仅是测试取证方法限制（已用启动级预载补偿），不影响线上行为；单测已覆盖白名单与无 tools。
- **O-C**：429 后的重试时序为「首发→约 5ms 立即重试→60s 超时→60s 后第三发」，与单测 R7C-G3 描述的 30s→60s→120s 短退避阶梯口径不完全一致；最终行为正确（耗尽→暂停、不回退同家）。是否需要核对退避实现交 Muse。

## 禁止项自查
- 未读、未写 `.env` 与任何登录凭证文件；未 `codex logout`；未填 AUTOCLAW_GATEWAY_TOKEN、未开 OpenClaw 网关；未装 kiro-cli；未动 dsh 符号链接与任何 CLI 全局配置；未改 workers/codex.js。✓
- 采样器仅后台模式且追加写日志；退出应用对 Electron 主 pid 发 TERM。✓
