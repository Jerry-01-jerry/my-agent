# R7C-G 交付：智谱 GLM 复核者（路 A）

- 谁：Gemini（Antigravity / Gemini 4 Neon，推理 High）
- 行：R7C-G（依赖 R7C-F，已完成）
- 日期：2026-11-24
- 状态：待验收

## 一、官方文档核实要点（docs.bigmodel.cn）

开工前已直接抓取并核实 `docs.bigmodel.cn` 公开文档页面：

1. **API 地址与鉴权**
   - 来源：`https://docs.bigmodel.cn/cn/api/introduction.md`、`https://docs.bigmodel.cn/api-reference/模型-api/对话补全.md`
   - 通用按量端点：`https://open.bigmodel.cn/api/paas/v4/chat/completions`（POST；文档特别注明 GLM Coding Plan 专属端点为 `/api/coding/paas/v4`，且个人套餐/团队套餐/模型标准 API 的 Key 互不通用；路 A 使用标准 API Key + 通用按量端点 `/api/paas/v4/chat/completions`）。
   - 鉴权头：`Authorization: Bearer <ZHIPU_API_KEY>`（标准 HTTP Bearer）。
   - 请求字段（OpenAI 兼容）：`model`、`messages`、`stream`（固定 `false`）、可选 `max_tokens`；`thinking` 留空走模型文档默认；请求体严格不带 `tools` / `tool_choice` / `functions` / `function_call`。
   - 响应字段：`id`、`model`、`choices[0].message.content`（及可选 `reasoning_content`）、`choices[0].finish_reason`、`usage: { prompt_tokens, completion_tokens, total_tokens }`；若出现 `tool_calls`、`function_call` 或 `finish_reason` 为 `tool_calls`/`function_call`，一律以 `TOOLS_UNSUPPORTED` 拒收。

2. **默认模型 `glm-4.7-flash` 免费核实与文档确认文本模型**
   - 来源：`https://docs.bigmodel.cn/cn/guide/start/pricing.md`、`https://docs.bigmodel.cn/cn/guide/models/free/glm-4.7-flash.md`
   - **`GLM-4.7-Flash`（`glm-4.7-flash`）明确标「免费」**：文本输入/输出、上下文 200K、最大输出 128K，定价表原文：`输入单价：免费 ｜ 输出单价：免费 ｜ 缓存存储：限时免费 ｜ 缓存命中：免费`。
   - 文档「文本模型」定价表确认存在并纳入下拉的模型清单：
     - `glm-4.7-flash` — **免费**（200K，默认）
     - `glm-4-flash-250414` — **免费**（128K）
     - `glm-z1-flash` — **免费**（128K）
     - `glm-4.7-flashx` — 付费（0.5 / 3 元/百万 tokens，200K）
     - `glm-4.5-air` — 付费（0.8 / 2–6 元/百万 tokens，128K）
     - `glm-4.7` — 付费（2–4 / 8–16 元/百万 tokens，200K）
     - `glm-5` — 付费（4–6 / 18–22 元/百万 tokens）
     - `glm-5.3` — 付费（8 / 28 元/百万 tokens，1M）

3. **错误码与速率限制**
   - 来源：`https://docs.bigmodel.cn/cn/api/api-code.md`、`https://docs.bigmodel.cn/cn/api/rate-limit.md`
   - 错误响应结构：`{"error":{"code":"1302","message":"..."}}`（外层 HTTP 状态码 + 内层 4 位业务码）：
     - `1000` / `1001` / `1003` / `1005`（HTTP 401）、`1220`（HTTP 403）→ `AUTH`
     - `1113`（HTTP 429，`您的账户已欠费，请充值后重试`）及 `1308`/`1309`/`1310`/`1316`–`1321`（使用上限/套餐到期/余额不足）→ `QUOTA`（标渠道耗尽、换下一家）
     - `1302`（HTTP 429，`您的账户已达到速率限制，请您控制请求频率`）及 `1313` → `RATE_LIMIT`（走 `quota.js` 短退避 30s→60s→120s → 5/10/20/30 分钟冷却阶梯）
     - `1305`（HTTP 429，`该模型当前访问量过大，请您稍后再试`）→ `OVERLOADED`（瞬时过载，不误标耗尽）
     - `1200` / `1230` / `1234`（HTTP 500）、`1210`–`1215` / `1261` / `1301`（HTTP 400）→ `HTTP`
   - 速率限制核心维度为**并发请求数**（不同模型独立）；免费模型并发极低，适配器内置**并发 = 1 串行队列**（支持等待期间取消）。

4. **免费模型数据隐私与训练条款核实**
   - 来源：`https://docs.bigmodel.cn/cn/terms/service-agreement.md`（§4.4–4.6）、`https://docs.bigmodel.cn/cn/terms/privacy-policy.md`
   - 《服务协议》§4.4–4.6：用户拥有通过服务处理的数据，除提供服务必需或法定查询外不会未获授权使用或披露；在最小必要范围内存储并进行匿名化和加密处理。
   - 《隐私政策》原文包含条款：「可能会对收集的信息进行匿名化的研究、统计分析和预测……以及改进我们的产品和服务（包括使用匿名数据进行机器学习或模型算法训练），按照相关法律法规规定，此类数据已不属于个人信息范畴，因此此类处理后数据的使用无需另行征得您的同意。」
   - 结论：标准个人/免费 API 不具备 Coding Plan 团队版那样的「默认不用于训练」豁免条款，存在匿名化后用于模型训练的可能；本应用复核输入本身仅含脱敏 diff + 测试结果 + 验收条目，不含 `.env` 与任何 API key。

## 二、实际改动文件清单

| 文件 | 改动说明 |
|---|---|
| `providers/zhipu.js` | 新增：智谱 GLM 纯文本复核适配器（主机白名单 `https://open.bigmodel.cn/api/paas/v4/...`、`redirect:'error'` + 显式拒 3xx、超时、不带 tools/tool_choice/functions、tool_calls/function_call 拒收、并发=1 串行队列、官方错误码映射、两段式 key 脱敏、`ZHIPU_MODELS` 文档确认列表） |
| `providers/index.js` | 注册 `zhipu` 复核者、`projectAvailabilityOf`、`getCliReviewerStatus`、`loadHostReviewerConfig`（读 `ZHIPU_API_KEY` 仅进主进程 hostConfigMap，自动纳入 `collectKnownSecrets`） |
| `providers/quota.js` | `ALL_PROVIDER_IDS` 与 `ESTIMATED_PROVIDER_IDS` 加入 `zhipu`（本地今日次数估算 + last429At）；`isRpmOrConcurrencyHint` 识别智谱 1302 中文速率/并发提示 |
| `workers/index.js` | `UNINTEGRATED_WORKERS` 加入 `zhipu`（禁派写手）；`CLI_REVIEWER_IDS` 与 `CLI_REVIEWER_CATALOG` 在 `codebuddy` 之后、`kiro` 之前加入 `zhipu` |
| `workers/dsh.js` | `DSH_WRITER_DRAFT_SPEC.recommendedReviewerPoolWhenWriter` 同步加入 `zhipu` |
| `project/run.js` | 复核池顺序更新为 `DeepSeek Pro → Kimi → Qoder → CodeBuddy → 智谱 → Kiro → Copilot`；支持 `zhipuModel` 与异厂校验（写手为智谱时跳过智谱与选了 `glm*` 的 CodeBuddy）；`computeReviewerStatus` / `sanitizeDraft` 纳入智谱并同步面板；避免与全局 `quotaObserver` 重复记账且透传 `detail` |
| `leader.js` | 透传 `getZhipuModel` 到 `createProjectManager` |
| `main.js` | `getZhipuModel`/`setZhipuModel`（仅读写 `config.json` 的 `reviewers.zhipuModel`）、`reviewer:setZhipuModel` IPC（主窗 sender 校验）、面板 DTO 与状态同步加入 `zhipu` |
| `preload.js` | 暴露 `reviewerSetZhipuModel` |
| `index.html` | 左侧栏复核区加入「智谱 GLM」状态（未配置/已就绪）与本地估算计数，并新增「智谱模型」下拉（明确标注免费/付费与上下文） |
| `leader.html` | `LABELS` 加入 `zhipu: '智谱 GLM'`；确认卡复核链兜底文案更新为七家顺序 |
| `config.json` | `reviewers.zhipuModel` 默认值 `glm-4.7-flash` |
| `.env.example` | 新增 `ZHIPU_API_KEY=` 空值行与说明（不动 `AUTOCLAW_GATEWAY_TOKEN` 停用说明） |
| `test/round7g.js` | 新增：R7C-G 单元测试（R7C-G1～G5） |
| `test/unit.js` | 挂载 `runRound7gTests` 并在 `KEY_ENVS` 隔离 `ZHIPU_*` |
| `test/round7d.js`、`test/round7e.js` | 同步七家复核池顺序与 `leader.html` 兜底文案断言（AutoClaw 停用断言完全保留） |
| `test/integration.js` | 新增 R7C-G 面板/下拉/确认卡/零 key 泄露集成测试 + 默认跳过的 `RUN_REAL_ZHIPU=1` 真实调用用例 |

## 三、测试结果（2026-11-24）

- `npm test`：**137 passed, 0 failed**（基线 132 + 新增 R7C-G1～G5 共 5 条全过）：
  - `R7C-G1`：主机白名单（仅 `https://open.bigmodel.cn/api/paas/v4/...`，拒 HTTP/他域/Coding Plan 路径/查询参数/认证头/非标端口）+ `redirect:'error'` 与 302 拒收 + 超时
  - `R7C-G2`：无 key 零请求（未配置）+ 请求不带 `tools`/`tool_choice`/`functions`/`function_call` + 响应含 `tool_calls`/`function_call`/`finish_reason=tool_calls` 以 `TOOLS_UNSUPPORTED` 拒收 + `reasoning_content` 与纯文本 `content` 解析
  - `R7C-G3`：官方错误码分类（`1113`/`1308`/`1316`→`QUOTA`、`1302`/`1313`→`RATE_LIMIT`、`1305`→`OVERLOADED`、`1001`/`1220`→`AUTH`）+ 并发=1 串行队列（3 并发实测 `maxInFlight=1`）+ `quota.js` 1302 短退避（30s→60s→120s→5m）与 1113 标耗尽自动换 Kiro
  - `R7C-G4`：七家复核池顺序（`DeepSeek → Kimi → Qoder → CodeBuddy → 智谱 → Kiro → Copilot`，专用复核不被 `spaceMembers` 过滤）+ 异厂规则（智谱写手跳过智谱与选 `glm-5.3` 的 CodeBuddy；GPT 写手下回显 `gpt-5` 拒收）+ 禁派写手（`UNINTEGRATED_WORKERS`、`validateRoundPlan`）+ AutoClaw 仍硬停用
  - `R7C-G5`：两段式 key 全量脱敏 + `loadHostReviewerConfig` 注入 + Codex/CLI 子进程 env 白名单零泄露 + `quota.json`/快照零泄露 + `ZHIPU_MODELS`/`config.json`/`.env.example` 校验
- `npm run test:integration`：**38 passed, 0 failed, 4 skipped**（基线 37 + 新增 R7C-G 集成 1 条全过；新增 `RUN_REAL_ZHIPU=1` 真实智谱调用用例默认跳过，与 `RUN_REAL_CODEX=1` / `RUN_REAL_CLI=1` 共 4 条默认跳过）。

## 四、禁止项自查

- 未读、未写 `.env`；未读任何登录凭证文件；未触发真实智谱/CLI/Codex 调用（`RUN_REAL_ZHIPU` 未设）。✓
- `workers/codex.js` 零改动（mtime 保持 `Nov 24 15:46`）。✓
- `workers/autoclaw.js` 零改动（mtime 保持 `Nov 24 21:45`），AutoClaw 停用逻辑与 `.env.example` 停用注释未动。✓
- 未修改任何 CLI/应用全局配置；未修改/删除 `dsh` 符号链接；未安装 `kiro-cli`。✓
- 未 `codex logout`，未加 `--yolo` / bypass。✓
