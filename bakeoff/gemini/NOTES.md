# 修复说明：「正在分给 X…」状态行在回复后不消失

## 一、问题原因

1. `main.js` 在每次 `chat` 路由完成后都会推送 `agent-status` 事件 `{ type: 'routing', provider, reason }`。
2. 渲染层 `index.html` 的 `window.api.onStatus` 收到 `type === 'routing'` 时，直接调用 `addStep('正在分给 ' + label(status.provider) + '…')` 在 `pendingEl`（“思考中…”气泡）上方插入一条 `<div class="step">` 节点。
3. `addStep()` 没有返回该 DOM 节点，也没有记录这个临时状态行的引用；当 `ask()` 中 `await window.api.chat(...)` 返回（无论是正常回复、失败报错还是发生回退）时，只更新或移除了 `pendingEl`，从未清理这条 `routing` 状态行，导致“正在分给 X…”一直留在对话流上方。

## 二、改了什么

**涉及文件**：仅改动 `index.html`（+14 / -1 行，不动主进程、preload 和测试）。

**设计选择（移除而非改为「已分给 X」）**：
- 正常回复完成后，气泡下方已有 `.reply-meta` 标明来源（`X 回复 · 总调度分给 X` / `X 回复 · 手动选择` / `X 回复 · Y …，已回退`）。若上方再保留“已分给 X”，自动/手动模式都会与下方元信息重复，回退或失败场景还会产生误导。
- 因此将“正在分给 X…”定位为**进行中临时状态**：请求进行及流式输出期间保持显示，让用户知道当前由哪家处理；一旦发生回退或本轮结束（成功 / 失败 / IPC 异常），立即移除该行，同时保留工具调用记录、`notice` 提示和回退记录等历史 `.step` 行。

**具体改动（相对原仓库 `index.html`）**：
1. 在 `pendingEl` 旁增加 `let routingEl = null;`，专门跟踪本轮的 `routing` 状态行。
2. `addStep(text, bad = false)` 末尾增加 `return div;`，并新增 `clearRoutingStep()` 用于安全移除并置空 `routingEl`。
3. `window.api.onStatus` 中：
   - `type === 'routing'`：先调用 `clearRoutingStep()` 避免残留，再在 `status.provider` 非空时记录 `routingEl = addStep('正在分给 ' + label(status.provider) + '…')`（避免无效选择时闪出 `正在分给 null…`）。
   - `type === 'fallback'`：先调用 `clearRoutingStep()`，回退发生后不再继续挂着原 provider 的“正在分给…”，由回退步骤行接替展示。
4. `ask()` 中：在 `await window.api.chat(...)` 返回后、写入回复/展示错误之前调用 `clearRoutingStep()`（保证后续滚动到底部时高度准确），并在 `finally` 中再次调用 `clearRoutingStep()` 作为兜底。

## 三、怎么验证的

按规则未修改项目原文件，也未触碰 `.env` 或任何登录凭证。对本目录下的 `index.html` 做了以下验证：

1. **改动核对**：`diff -u` 确认仅修改 `index.html`，共 +14 / -1 行，无无关改动。
2. **脚本语法校验**：提取 `<script>` 内容通过 Node `vm.Script` 解析，无语法错误。
3. **DOM + IPC 事件流模拟测试**（在 Node `vm` 沙箱中加载改后 `index.html` 的完整脚本，驱动 7 组场景全部断言通过）：
   - **自动模式正常回复**：`routing` → `stream-start` → `onChunk` 期间“正在分给 DeepSeek…”持续可见；`chat` 返回 `ok: true` 后该行消失，回复气泡与下方 `reply-meta` 正常显示。
   - **手动选择正常回复**：等待期间显示“正在分给 Kimi…”，完成后消失，下方显示 `Kimi 回复 · 手动选择`。
   - **带工具调用的回复**：回复完成后“正在分给 DeepSeek…”消失，而 `工具 read_file · …` 步骤行完整保留在回复气泡上方。
   - **回退场景（fallback）**：`routing(openai)` 后收到 `fallback(openai → deepseek)` 时，“正在分给 GPT…”立即消失，回退步骤行与后续工具记录均保留。
   - **请求失败与 IPC 抛错**：`chat` 返回 `{ ok: false, error: 'RATE_LIMIT' }` 以及 `chat` Promise reject 时，“正在分给 …”与“思考中…”均被清理，仅展示错误气泡，无残留状态行。
   - **混合任务（mixed）**：`routing` + `notice` 返回后，“正在分给 …”消失，`notice` 提示行保留。
   - **多轮对话与边界情况**：`provider: null` 不生成无效行；同轮重复 `routing` 只保留最新一条；上一轮结束后延迟到达的过期 `requestId` 事件被忽略；连续两轮互不干扰。
