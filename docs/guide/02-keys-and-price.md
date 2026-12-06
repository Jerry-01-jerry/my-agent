# 去哪申请 key、当前多少钱

> 价格核对日期：**2026-12-03**（各家官网当日页面）。价格随时会改，动手前再点一次链接确认。
> 官方页面：DeepSeek https://api-docs.deepseek.com/zh-cn/quick_start/pricing ｜ Kimi https://platform.kimi.com/docs/pricing/chat ｜ Gemini https://ai.google.dev/gemini-api/docs/pricing ｜ 豆包 https://www.volcengine.com/docs/82379/1099320 ｜ 智谱 https://open.bigmodel.cn ｜ ChatGPT https://chatgpt.com/zh-Hans-CN/pricing/

## 一张表看全

| 供应商 | 在 App 里干什么 | 申请地址 | `.env` 变量 | 默认模型 |
| --- | --- | --- | --- | --- |
| DeepSeek | **主力**：负责人（拆任务）、内置写手、自动分派、复核 | https://platform.deepseek.com → API keys | `DEEPSEEK_API_KEY` | `deepseek-flash`（负责人用 `deepseek-v4-pro`） |
| Kimi（月之暗面） | 写手 / 复核，长文档强 | 国内 https://platform.kimi.com ｜国际 https://platform.kimi.ai （两边 key 不通用） | `MOONSHOT_API_KEY` | `kimi-k3.1-pro` |
| Google Gemini | 写手 / 复核 / 联网查资料 | https://aistudio.google.com/apikey | `GEMINI_API_KEY` | `gemini-3.8-flash` |
| 豆包（火山方舟） | 写手 / 复核，中文文案强 | https://console.volcengine.com/ark → 开通模型 → API Key | `DOUBAO_API_KEY` | `doubao-seed-2-1-pro-260915`（或控制台的 `ep-xxxx` 接入点） |
| 智谱 GLM | 纯文本复核（免费档） | https://open.bigmodel.cn → 「模型标准 API」的 key | `ZHIPU_API_KEY` | `glm-4.7-flash` |
| GPT（OpenAI） | 写手 / 复核，走本机 Codex CLI，**不用 key** | 终端 `codex login` → Sign in with ChatGPT | 不填（`OPENAI_API_KEY` 仅在改回 API 模式时用） | 由 Codex CLI 决定 |

要点：

- **最少要一个**：只填 `DEEPSEEK_API_KEY` 就能开工（负责人、写手、自动分派都靠它）。
- **但复核要换厂**：程序要求复核方和被复核的写手不是同一家，只有 DeepSeek 时会弹「无独立复核人」卡（见 [06-redline-cards.md](06-redline-cards.md)）。想免费解决：加一个 `ZHIPU_API_KEY`（`glm-4.7-flash` 免费）。
- 填完点左侧 **重新检查**，不用重启。界面不会让你粘 key，key 只留在 `.env` 和主进程的请求里。

## 价格（元 / 百万 tokens，除非标明美元）

### DeepSeek —— 用最多的这家

1M 上下文，最大输出 384K；`deepseek-flash` 支持图像理解，`deepseek-v4-pro` 不支持。

| 模型 | 输入（缓存命中） | 输入（缓存未命中） | 输出 |
| --- | --- | --- | --- |
| `deepseek-flash` | 空闲 0.02 / 高峰 0.04 | 空闲 1 / 高峰 2 | 空闲 4 / 高峰 8 |
| `deepseek-v4-pro` | 空闲 0.15 / 高峰 0.30 | 空闲 4.5 / 高峰 9.0 | 空闲 13.5 / 高峰 27.0 |

**高峰时段**：北京时间周一至周五（不含法定节假日）9:00–12:00、14:00–18:00。其余时间（含周末、节假日全天）是**空闲价，等于高峰的一半**。
**并发**：flash 2500，v4-pro 500。
**其他**：Search API / Fetch API 每千次成功请求 5 元；文件解析、OCR 每千页 1.5 元；TTS 每万字符 3 元（限时 1.5）；ASR 每小时 0.78 元（限时 0.39）。

### Kimi

`kimi-k3.1-pro`：输入 **¥13**、输出 **¥68**、缓存命中 **¥1.30**（每百万 tokens；缓存写入按 5min / 1h 两档单独计费）。1,048,576 tokens 上下文，Batch API 为标准价 60%。
国内站注册实名通常送 ¥15 代金券（2026-11-22 核对，会变）。K2 系列 2026 年 12 月底下线，别再用 `kimi-k2-*` 老模型名。

### Gemini

`gemini-3.8-flash`：**$0.75 / 百万输入、$3.75 / 百万输出**——这是**促销价，2026-12-31 到期**；2027-01-01 起恢复 $1.50 / $7.50。
有免费层（每分钟/每天请求数有限），拿来做小实验够用；免费层额度具体数字以官网为准。

### 豆包

`doubao-seed-2-1-pro`：输入 **¥6**、输出 **¥30**、缓存命中 **¥1.2**（每百万 tokens）。新开通账号通常每个模型送 50 万 tokens 试用（以控制台为准）。
注意：模型必须在方舟控制台「开通」才能调；报 `model not found` 多半是没开通，或该把模型名换成控制台给的 `ep-xxxxxx` 接入点 ID。

### 智谱

`glm-4.7-flash`：**免费**，200K 上下文，30B 总参 / 约 3B 激活。复核这种「读一遍挑毛病」的活完全够用。
申请时认准「模型标准 API」的 key（通用按量端点 `/api/paas/v4`），**不要**拿 Coding Plan 套餐的 key，两者不通用。

### GPT

不按 token 花钱，走你本机的 Codex CLI + ChatGPT 订阅：

| 套餐 | 月费 | 说明 |
| --- | --- | --- |
| Plus | $20 | 够日常用 |
| Pro | $100 / $200 / $500（三档用量） | 重度使用 |

2026 年 12 月起 Codex 与 ChatGPT 的额度**合并计算**：一个 5 小时窗口 + 一个周额度，`/status` 里能看到还剩多少。App 左侧 GPT 头像上的「额度」就是从 Codex 拿的。

## 大概会花多少钱（粗算，别当账单）

假设一个中等项目：负责人出一次计划 + 执行 8 轮，每轮输入约 4 万 tokens（含历史重发）、输出约 8 千 tokens，全程用 `deepseek-flash`、都在高峰时段：

```
输入 320k × 2 元/1M  ≈ ¥0.64
输出  64k × 8 元/1M  ≈ ¥0.51
合计 ≈ ¥1.2
```

避开高峰（晚上、周末）再省一半。真正贵的是两种操作：**大文件反复读**（每次重发都算输入）、**让 v4-pro 写长文**（输出 13.5–27 元/1M）。所以程序默认给 flash，负责人只在拆任务时用 v4-pro。

## 省钱和避坑

1. **能不用 v4-pro 就不用**：它只负责拆任务、看结果，写手用 flash 就够。
2. **别把大文件扔进项目**：`maxFileKB` 200，而且每次重发都按输入计费。
3. **缓存命中很便宜**（flash 高峰 0.04 vs 未命中 2 元，差 50 倍）：同一个项目连续跑，前缀不变的部分会自动命中缓存，别中途反复「清空上下文」。
4. **Kimi 有最小请求间隔**：内置写手对 Kimi 强制 ≥25 秒间隔，否则会被限流。这是程序行为，不是卡住。
5. **429 就是限流**：等十几秒再发；程序自己也有 30 秒起、翻倍、最多 3 次的退避。
6. **余额看左上角头像上的小字**：DeepSeek、Kimi 能查官方余额，GPT 显示 Codex 额度，其余显示「余额未知」（这几家没开放余额接口）。

## `.env` 完整模板

```bash
DEEPSEEK_API_KEY=sk-xxxxxxxx      # 必填，主力
ZHIPU_API_KEY=xxxxxxxx            # 强烈建议：免费复核
# MOONSHOT_API_KEY=sk-xxxxxxxx    # 可选：Kimi，长文档
# GEMINI_API_KEY=AIza-xxxxxxxx    # 可选：Gemini
# DOUBAO_API_KEY=xxxxxxxx         # 可选：豆包

# 可选覆盖（不填就用默认）
# DEEPSEEK_MODEL=deepseek-flash
# MOONSHOT_MODEL=kimi-k3.1-pro
# GEMINI_MODEL=gemini-3.8-flash
# DOUBAO_MODEL=doubao-seed-2-1-pro-260915
# MOONSHOT_BASE_URL=https://api.moonshot.cn/v1/chat/completions   # 国内 key 必须配国内地址
```

**安全三条**：`.env` 不进 git（仓库 `.gitignore` 已挡）；`.env` 不发给任何人；**不要**把 `.env` 放进你的项目文件夹——建群和派发前程序会扫敏感文件（`.env`、私钥、凭证），一旦发现直接拒绝理解与派发，还会告诉你哪个文件、什么类别。
