# Qoder 后端复核交接（2026-11-22）

复核范围：DeepSeek 第一版 providers/ + router.js + main.js，对照 docs/architecture.md 与 docs/api-check.md。
结论：api-check 列的 7 处隐患全部属实，已修；另发现 8 处仓库级 bug，已修。单测 20/20、集成 11/11 通过，npm start 正常开窗。

## 一、复核发现的问题清单

### api-check.md 已列、本次确认并修复（P0/P1）
1. **Gemini 签名回灌层级错**：tc 顶层扩展和 function 内扩展混存，回灌全塞进 function → 多轮工具必 400。现分 `meta.callMeta` / `meta.callFnMeta` 两层，各回原层级。
2. **Gemini Interactions 解析错**：原 `extractParts` 找 `obj.parts`，真实事件是 `step.delta`（delta.type==='text'）+ `interaction.completed` 下 `steps[].content[].annotations[]`；`input` 也应为单条文本。已按 api-check 帧结构重写。
3. **DeepSeek 未关思考**：deepseek-flash 默认思考，分类慢且工具循环不回灌 reasoning 会 400。已显式 `thinking:{type:'disabled'}`。
4. **`*_BASE_URL`/`*_MODEL` 不走 env.get**：写在 .env 里的覆盖完全不生效（Kimi 国内站、豆包 ep-xxx 必需）。五家全部改为每次调用 env.get。
5. **429+insufficient_quota 误判限流**：额度关键词检测已提前到 429 分支之前。
6. **SSE 协议校验缺失**：断流半截答案被标成功。现拒绝非 SSE 响应、损坏 JSON / 缺 finish_reason 且缺 [DONE] / 截断 tool_calls / 索引有洞都归 BAD_RESPONSE；流内显式错误帧归一化。

### 本次新发现（仓库级）
7. **缺 index 的 tool_call 片段生成幽灵调用**：原逻辑无 index 一律新开调用。现按已知 ID 归位，无 ID 片段仅映射唯一时归位，否则协议错误。
8. **回退占用逻辑轮**：原 `continue` 使 round++，6 轮上限被回退吃掉一轮。现 `round--` 重发本轮，符合「6 轮 7 次请求」。
9. **streamId 撞号**：回退重发同轮时 streamId 相同，前端无法区分新旧流。现全局递增。
10. **工具异常崩 IPC**：runTool 内 fs 抛错（权限等）直接 reject 整条 chat。现捕获回灌 `TOOL_ERROR`；参数非法 JSON / 非对象不执行工具，回灌 `INVALID_ARGS`。
11. **工具结果 slice 截断产生非法 JSON**：`JSON.stringify(result).slice(0,20000)` 会切在字符串中间。现先裁 text 字段再序列化，回退附带的工具数据同样保证合法 JSON。
12. **CANCELLED 触发回退 / 窗口销毁不终止**：现取消直接终止不回退；窗口销毁经 AbortController 终止在途请求。
13. **失败分支文案缺失**：detail 可能 undefined；目标失败且 DeepSeek 缺 key 时无配置提示。已补 friendlyError 兜底和 DEEPSEEK_API_KEY 提示。
14. **工具缓存键未规范化**：参数键序不同会重复读文件。现键排序后 stringify。

### 按架构补齐（P2）
- Kimi 默认 `max_tokens=16000`（推理+正文共用预算）；豆包显式关思考（api-check「未确认」项的保守选择）。
- Kimi 跨用户轮次缓存：按窗口 WeakMap 存原始 assistant 消息（含 reasoning_content），历史文本前缀一致才恢复，换模型即失效（集成测试验证第二轮回灌成功）。
- router：手动 Gemini+联网词走 web；手动其他家+联网词发 notice「本次未联网」；混合任务手动也识别；LOCAL_PATTERN 从仅 `~/` 扩到绝对路径和「读/看…桌面/文件」意图。
- tools.js：.env 保护补硬链接（dev+ino 比较）。白名单目录与 200KB 未动。

## 二、改了哪些文件

| 文件 | 改动 |
| --- | --- |
| providers/chat-completions.js | 重写 accumulator（两层元数据、缺 index 归位、完整性校验）+ 协议校验 + 错误归一化顺序 |
| providers/gemini.js | replayAssistant 分层回灌；webSearch 按 Interactions 真实帧重写；env.get 覆盖 |
| providers/deepseek.js | thinking disabled；env.get 覆盖 |
| providers/openai.js / kimi.js / doubao.js | env.get 覆盖；kimi max_tokens；doubao thinking disabled |
| router.js | 手动联网/混合识别；WEB_PATTERN 收紧、LOCAL_PATTERN 扩展 |
| main.js | 回退不占轮、streamId 递增、取消/销毁终止、Kimi 跨轮缓存、工具参数校验与异常兜底、合法 JSON 截断、错误文案 |
| tools.js | 仅 .env 硬链接保护（白名单、200KB 未动） |
| .env.example | 补可选覆盖项注释（模型 / BASE_URL） |
| package.json | test / test:integration 脚本 |
| test/unit.js、test/integration.js | 新增测试 |

未动：index.html、preload.js（接口契约已一致）、config.json、deepseek.js（转发层）。

## 三、测试结果

- `npm test`（node test/unit.js）：**20/20 通过**。覆盖汉字跨包、交错 tool_calls、缺 index、协议错误、HTTP 归一化、超时/取消、.env 覆盖优先级、路由规则、Gemini 签名层级、Interactions 解析、.env 原路径/符号链接/硬链接/.. 防读、200KB 截断。
- `npm run test:integration`（electron test/integration.js，真 main.js+preload+index.html，假 DeepSeek/Kimi 服务）：**11/11 通过**。覆盖自动分派、缺 key 预检回退、500 回退（streamId 唯一）、拆包工具调用回灌（tool_call_id 对上）、联网回退、混合拆分、无效选择、Kimi 跨轮 reasoning 回灌、DeepSeek 自身失败、6 轮封顶。
- `npm start`：无 key 状态正常开窗、进程稳定（界面黄条提示由前端负责）。
- **DeepSeek 能回**：环境中无任何真实 key，回答链路用架构保留的 `DEEPSEEK_BASE_URL` 假 SSE 服务验证（分类→回答→工具→回灌全通）。**5 家真实 key 冒烟（api-check T1）留给 AutoClaw**，需先在 .env 配 key。

## 四、与架构的冲突点 / 留待事项

1. **Gemini Interactions 无真实流样本**：解析按 api-check 的帧结构实现，加了 `GEMINI_INTERACTIONS_URL` 覆盖便于假服务验证；真实 key 到手后按 T1-4 / T2-2 复测，帧形状有出入再调。
2. **DeepSeek 思考一律关闭**：包括 DEEPSEEK_MODEL 覆盖成思考模型时。要开思考需另做 reasoning_content 回灌，当前不支持。
3. **联网识别是启发式正则**：裸「最新」「搜」不再直通联网（避免代码题误判），弱意图（查论文/出处）交给分类器按 research 类走。与架构「确定性识别」的口径差异在此。
4. **Kimi 缓存失效时**：直接发纯文本历史（等价于架构「旧问答作为普通文本上下文」的简化实现）。
5. **前端不渲染 notice 事件**：手动搜索的「本次未联网」提示后端已按契约发出，index.html 尚未显示（约束不改界面，留前端任务）。
6. **豆包默认思考行为官方未确认**：现显式关闭；若实测账号模型不支持 thinking 字段报 400，去掉 buildBody 即可。