# 内置写手怎么用

**一句话**：内置写手就是「不装任何外部命令行，用你自己申请的 API key 直接干活」的写手。它和 Codex CLI、Qoder 那些外部写手做同一件事——读文件、改文件、跑测试——只是算力走 API，钱按 token 花。

**依据**：K-AW（内置写手本体）、K-AW2（harness 补齐）、B1（`load_skill` 与截图）三份交付的现状；读代码核对日期 2026-12-03。

---

## 1. 现在支持哪几家

| 家 | 写手编号 | 默认模型 | 要的 key（写进 `.env`） | 备注 |
| --- | --- | --- | --- | --- |
| DeepSeek | `api-writer:deepseek` | `deepseek-flash` | `DEEPSEEK_API_KEY` | 最便宜，先拿它练手 |
| Kimi | `api-writer:kimi` | `kimi-k3.1-pro` | `MOONSHOT_API_KEY` | 每次调用至少隔 25 秒，长任务慢 |
| 豆包 | `api-writer:doubao` | `doubao-seed-2-1-pro-260915` | `DOUBAO_API_KEY` | 控制台要开通模型或填 `ep-xxx` |
| Gemini | `api-writer:gemini` | `gemini-3.8-flash` | `GEMINI_API_KEY` | 有免费层，额度有限 |
| 智谱 | `api-writer:zhipu` | `glm-4.7-flash` | `ZHIPU_API_KEY` | 免费，练手最省钱 |

key 怎么申请、多少钱，看 [02-keys-and-price.md](02-keys-and-price.md)。同一家还会登记一个「盲测员」（`api-tester:<家>`），那是拿它当不写代码的测试员用。

---

## 2. 它比外部写手强在哪、差在哪

**内置写手有的**（K-AW / K-AW2 交付）：

- 6 个文件工具：`list_files`、`read_file`、`write_file`、`edit_file`、`delete_file`、`run_command`；
- 联网：`web_search`、`web_read`（只在只读任务里开，能写文件时不让联网，防止把项目内容发出去）；
- 改文件两种格式：旧文本换新文本（`old_text` / `new_text`），或 `apply_patch` 那种行号补丁；
- 上下文压缩：对话太长会自动把前半段压成摘要，继续干，不会因为太长直接失败；
- 自动读项目说明：项目里有 `AGENTS.md`、`PROJECT.md` 会自己读（截断 16KB）；
- 模型把工具名写错、参数写成一段话而不是 JSON 时，会自动重问，最多 3 次；
- 按需读说明书：`load_skill`（界面设计 / PPT / 报告 / 写代码 / 审查 / 权限，共六份，见 `skills/library/`）；
- 截图：`screenshot`（只在会看图的模型上把图一起发过去）。

**内置写手差的**：没有外部 CLI 那种自己的操作系统级沙箱，防护靠「只给一份项目副本 + 命令断网跑 + 复制前拦一次写入」。所以别把 `.env` 放进项目文件夹——程序会直接拒绝这种项目（见 [03-first-project.md](03-first-project.md) 里的敏感文件一节）。

---

## 3. 现在怎么用它（三条路，从易到难）

### 路一：跑考卷，最省事（推荐第一次就这条）

```bash
cd ~/Desktop/my-agent
export DEEPSEEK_API_KEY=你的key        # 或者先写好 .env，再 read -rs 读进来
node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash
```

它会拿 18 道题让内置写手做一遍，每题跑隐藏测试，最后打印通过数与花费。命令细节见 [12-evals.md](12-evals.md)。

### 路二：自己写十行脚本调它

```js
// demo.js —— 放在 ~/Desktop/my-agent 下，node demo.js 跑
const { runApiWriterLoop } = require('./workers/api-writer.js');
const { getApiWriterProvider } = require('./providers');
const env = require('./providers/env');

(async () => {
  const res = await runApiWriterLoop({
    providerId: 'deepseek',
    provider: getApiWriterProvider('deepseek'),
    // 关键：命令行里不会自动读 .env，这里手动把 key 递进去
    hostConfig: { apiKey: env.get('DEEPSEEK_API_KEY') },
    sandboxDir: '/Users/你/Desktop/demo-project', // 它只改这里的副本
    mode: 'workspace-write',
    task: { goal: '把 README 里的 TODO 全部做完，并让 npm test 通过' },
    maxTurns: 12,
  });
  console.log(res.ok ? '完成' : `失败：${res.error}`);
  console.log(res.text);
  console.log(res.usage); // 花了多少 token
})();
```

`task.goal` 写人话就行；想加验收标准就传 `task.instruction`。返回里的 `text` 是它最后一段话，`turns` 是轮数，`toolCalls` 是每次工具调用，`compactions` 是压缩了几次。

### 路三：在界面里点

⏳ **开发中**。`workers/index.js` 已经把五家的内置写手和盲测员注册进名册，但主界面的「可派写手」列表仍然只有外部 CLI，项目派发链（`project/run.js`）也还没接内置写手。现在在界面上找不到「用内置写手干这个活」的按钮，别怀疑自己。

---

## 4. 一次调用最多花多少

默认值（`workers/api-writer.js`）：

| 上限 | 默认 | 超了会怎样 |
| --- | --- | --- |
| 轮数 | 12 轮（可调到 30） | 返回 `MAX_TURNS_EXCEEDED`，已改的文件留着 |
| 工具调用次数 | 40 次 | 返回 `MAX_TOOL_CALLS_EXCEEDED` |
| 输入+输出 token | 200000 | 返回 `BUDGET_EXCEEDED` |
| 单次总时长 | 5 分钟 | 返回 `TIMEOUT` |
| 单条命令时长 | 30 秒 | 命令算失败，写手会看到失败 |

想省钱就把 `maxTurns` 调小、`maxTotalTokens` 调小；想让它啃大文件就把 `compactThresholdTokens` 调小一点，逼它早点压缩（考卷里的长任务就是这么做的）。

---

## 5. 三条安全边界

1. **只碰副本**：`sandboxDir` 里的东西才归它管，越界路径、符号链接、`.git`、`node_modules` 一律拒绝。
2. **命令断网**：`run_command` 走 `sandbox-exec` 断网跑，只认退出码；写手看不到你屏幕上别的东西。
3. **密钥不落日志**：返回记录里的 key 会被脱敏成 `••••末四位`；报错原文里出现 key 也会被替换。

---

## 6. 常见问题

**问：它说 `TOOLS_UNSUPPORTED`。**
这家的模型不支持工具调用，当不了写手。换一家，或者用外部 CLI 写手。

**问：它说 `NO_KEY`。**
命令行里没读到 key。要么 `export DEEPSEEK_API_KEY=...`，要么像路二那样把 `hostConfig.apiKey` 递进去（命令行不会自动读 `.env`，这是有意的：跑脚本不该偷偷用你的主 key）。

**问：它说 `WEB_AND_WRITE_FORBIDDEN`。**
一次任务里不能又联网又改文件。拆成两步：先只读去查资料，再另开一次只改文件。

**问：Kimi 为什么这么慢。**
Kimi 那条路强制每次调用间隔 ≥25 秒，是官方限速决定的，不是卡住了。

**问：花多少钱能预估吗。**
用考卷跑一遍，它会按官方价估一个花费（标注「估算」）。真实账单以各家控制台为准。
