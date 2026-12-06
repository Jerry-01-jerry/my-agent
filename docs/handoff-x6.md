**一句话结论**：X6 四项扫除全部完成——补齐 h10 假 DOM 的 `createDocumentFragment` / `append` / `replaceChildren` 等标准方法并自证手写答案通过、OpenRouter 预设换成官网核实的 3 个现行模型 ID、MiniMax-M4 单价按官方定价更正为 ¥5 / ¥20 / ¥0.30（`project/leader-budget.js` 依边界未改，正确数字与来源列于下文）、X1 主群可续跑卡文案已确认改完并附现有真窗口截图证明；全过程零花钱调用，未碰 `project/`、根目录 `leader.js`、`test/unit.js`、`.env` 或任何 `git` 命令。

宿主终端串行补跑全量单测与集成命令（本沙箱禁 `listen 127.0.0.1`）：
```bash
cd ~/Desktop/my-agent && npm test && npm run test:integration
```

# X6 交付：成品扫除·零碎（h10 假 DOM / OpenRouter 预设 / MiniMax-M4 价格 / X1 卡片文案）

## 起因

1. **h10 假 DOM**：X3 难题集真跑时 `h10-strict-ui-skill` 报 `doc.createDocumentFragment is not a function`，经查确为 `evals/writer-exam/hard/h10-strict-ui-skill/grader.cjs` 中 `createMockDom()` 缺少 `createDocumentFragment` 及 `append` / `replaceChildren` 等常用标准 DOM 方法，而非写手代码错误。
2. **OpenRouter 预设模型名**：D4 写入 `providers/custom-presets.js` 的 OpenRouter 预设包含过时模型 ID（`openai/gpt-5.2`、`anthropic/claude-sonnet-4.5`、`google/gemini-2.5-pro`），需按 `openrouter.ai` 官网现行模型列表替换。
3. **MiniMax-M4 价格**：`evals/writer-exam/run.cjs` 中 `minimax-m4` 单价误写为 `{ input: 2.1, cacheHit: 0.21, output: 8.4 }`（元/百万 token），`ipc/balance.js` 本地估算表缺少 `minimax` 条目（回退为 `[4, 16]`），`project/leader-budget.js` 的 `DEFAULT_PRICING_TABLE` 尚未收录 `minimax:MiniMax-M4`。
4. **X1 卡片文案**：Muse 在 X1 验收时要求主群可续跑卡将「写手」改「工程师」、去掉「做完了 写好…」叠词，需核对现状并给出截图证明。

## 改了什么

### ① h10 假 DOM 补齐（`evals/writer-exam/hard/h10-strict-ui-skill/grader.cjs`）
- **根因**：`createMockDom()` 仅实现了 `getElementById`、`querySelectorAll('[data-cat]')`、`createElement` 与元素上的 `appendChild` / `classList.toggle`，写手用标准 DOM API（`doc.createDocumentFragment()`、`el.append(...)`、`el.replaceChildren(...)` 等）渲染列表时会直接抛 `TypeError`。
- **修法**：仅扩展 `createMockDom()`（未动题面 `meta.json`、`project/` 与任何评分断言）：
  - `doc` 补齐 `createDocumentFragment()`、`createTextNode(text)`、`querySelector(sel)`。
  - 节点补齐 `append(...nodes)`、`prepend(...nodes)`、`replaceChildren(...nodes)`、`removeChild(child)`、`remove()`、`classList.add/remove/replace`、`setAttribute/getAttribute/removeAttribute/hasAttribute`（自动同步 `id`/`class`/`hidden`/`disabled`/`data-*`）、`querySelector`/`querySelectorAll`、`childNodes`、`style`。
  - `appendChild` / `append` / `prepend` / `replaceChildren` 均按标准 DOM 行为展平 `DocumentFragment` 并转移其子节点。
- **回归测试**：`test/x6-cleanup.js` 中 `X6 ①a`（原参考解）与 `X6 ①b`（手写使用 `doc.createDocumentFragment()` + `append()` + `replaceChildren(frag)` + `classList.add()` + `setAttribute()` 的正确答案）均实跑 `grader.cjs` 返回 `exit 0`、`pass: true`；`node evals/writer-exam/run.cjs --set hard --stub --tasks h10-strict-ui-skill` **1/1 通过**。

### ② OpenRouter 预设模型名更新（`providers/custom-presets.js`、`test/x3-handover-budget.js`）
- 将 `openrouter` 预设的过时模型名替换为 2026-12-05 于 `openrouter.ai` 官网核实的现行模型 ID（同步 `checkedAt: '2026-12-05'`）：
  - `openai/gpt-6.2-sol`（默认推荐，上下文 `1050000`）— 来源：[OpenAI: GPT-6.2 Sol - OpenRouter](https://openrouter.ai/openai/gpt-6.2-sol)
  - `anthropic/claude-sonnet-5.5`（上下文 `1000000`）— 来源：[Anthropic: Claude Sonnet 5.5 - OpenRouter](https://openrouter.ai/anthropic/claude-sonnet-5.5)
  - `google/gemini-4-neon`（上下文 `1000000`）— 来源：[Google: Gemini 4 Neon - OpenRouter](https://openrouter.ai/google/gemini-4-neon)
- 同步更新 `test/x3-handover-budget.js` 第 271 行对 `providersIndex.getModelContextWindow('custom', 'openai/gpt-6.2-sol')` 的断言（`1050000`）。

### ③ MiniMax-M4 价格核对与更正（`evals/writer-exam/run.cjs`、`ipc/balance.js`）
- **官方定价核实（2026-12-05）**：
  - 国内开放平台（元 / 百万 token）— 来源：[定价概览 - MiniMax 开放平台文档中心](https://platform.minimaxi.com/docs/pricing/overview)：
    - **MiniMax-M4**：输入 **5.00**、输出 **20.00**、缓存读取 **0.30**
    - **MiniMax-M3.1-Flash**：输入 **1.00**、输出 **4.00**、缓存读取 **0.10**
  - 海外开放平台（美元 / 百万 token）— 来源：[Pricing Overview - MiniMax API Docs](https://platform.minimax.io/docs/pricing/overview)：
    - **MiniMax-M4**：Input **$0.80**、Output **$3.10**、Prompt caching Read **$0.05**
    - **MiniMax-M3.1-Flash**：Input **$0.15**、Output **$0.60**、Prompt caching Read **$0.015**
- **已修改文件**：
  - `evals/writer-exam/run.cjs`：`PRICES['minimax-m4']` 从 `{ input: 2.1, cacheHit: 0.21, output: 8.4 }` 更正为 `{ input: 5.0, cacheHit: 0.30, output: 20.0 }`（`minimax-m3.1-flash` 原为 `1.0 / 0.10 / 4.0`，与官网一致无需改动）。
  - `ipc/balance.js`：`ESTIMATE_RATES_YUAN_PER_M` 新增 `minimax: [5, 20]`。
- **未改 `project/leader-budget.js`（依 X6 边界交线 A 补入）**：
  - `project/leader-budget.js` 的 `DEFAULT_PRICING_TABLE` 当前无 `minimax:MiniMax-M4` 条目。线 A 后续可直接补入（单位 `cny_fen` / 百万 token）：
    - `minimax:MiniMax-M4`：`inputPer1M: 500`, `outputPer1M: 2000`（缓存命中 `30` `cny_fen`/百万 token），`unit: 'cny_fen'`；海外账号对应美元为 `inputPer1M: 80`, `outputPer1M: 310`, cache read `5`（`usd_cent`/百万 token）。
    - `minimax:MiniMax-M3.1-Flash`：`inputPer1M: 100`, `outputPer1M: 400`（缓存命中 `10` `cny_fen`/百万 token）。

### ④ X1 主群可续跑卡文案核查（无需改代码）
- 核查 `ui/c4-cards.js`（`buildResumeCardModel`）与 `test/x1-resume-card.js`：此前已将文案改为「`工程师撞到了本任务的上限，先停下了。已花 ¥1.23，已经写好 index.html（改了 index.html、style.css），还差 ...。再花 ¥2.50 接着做？`」，全卡不再出现「写手」或「做完了 写好」叠词。
- 现有真窗口截图 `docs/x1-assets/x1-resume-card.png` 已核实展示的就是上述更正后文案（DeepSeek · 工程师 · 可续跑）。

### ⑤ 新增专项回归测试（`test/x6-cleanup.js`）
- 覆盖 h10 原参考解与使用 `createDocumentFragment`/`append`/`replaceChildren` 的手写答案、OpenRouter 现行模型 ID、MiniMax-M4 考卷与余额单价核算、X1 卡片文案与截图存在性（按边界未改动 `test/unit.js`）。

## 测试结果（Node v24.22.1，全部使用桩数据，零真实 API 调用）

- `node test/x6-cleanup.js`：**5 passed, 0 failed**
- `node test/x3-handover-budget.js`：**8 passed, 0 failed**
- `node test/d4-presets-minimax-onboarding.js`：**5 passed, 0 failed**
- `node test/x1-resume-card.js`：**9 passed, 0 failed**
- `node test/writer-exam.js`：**6 passed, 0 failed**
- `node test/b2-keys-balance.js`：**4 passed, 0 failed**
- `node test/c10-custom-presets-ui.js`：**2 passed, 0 failed**
- `node evals/writer-exam/run.cjs --set hard --stub --tasks h10-strict-ui-skill`：**1/1 通过**
- 6 个改动/新增文件 `node --check`：**全部退出码 0**
- `npm test`：本沙箱 Seatbelt 禁止绑定 `127.0.0.1`（`listen EPERM: operation not permitted 127.0.0.1`），`npm run test:integration` 依赖 Electron 窗口同样受沙箱限制；请在宿主终端运行顶部串行命令补跑。
