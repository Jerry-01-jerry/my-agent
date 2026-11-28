# 调用模型清单（A 层：Muse 派活时叫谁，不写产品里用什么）

这张表只管 A 层——开发 my-agent 时，Muse 叫哪个桌面 AI、哪个模型。产品 my-agent 自己调哪个模型是 B 层，见 docs/worker-scorecard.md。A 层花费记 tasks/cost-ledger.md（永不并入实验数据）。

## 分工记录
- 2026-11-22：第一版精简为核心 4 个；Gemini 比试胜 DeepSeek 转主力写代码。
- 2026-11-26 16:06：按 R9 实测全面更新（本版）。DSH Flash 成便宜写手；WorkBuddy·Kimi 成可信复核员；Qoder 降级；AWS Quick 成免费纸面复核；AutoClaw 可做只读复核。

## 写代码
| AI | 负责 | 派活模型 / 档位 | 实测花费 | 备注 |
|---|---|---|---|---|
| GPT（Codex App） | 架构文档、契约类代码、普通 bug 批次 | GPT-6.2 Sol；写代码「中」、架构「高」；Astra 只用于架构/难 bug；极高/Max/Ultra 不用 | 文档行约 1%、代码行约 2% 周额度 | **沙盒/代理/凭证外传类安全内容会整段拒答，不派**（小的脱敏修复 W2F 没拒） |
| Gemini（Antigravity） | 安全核心、接线大活 | Orchestrator Gemini 4 Neon High 出方案 + Executor Hydrogen High 执行；Extra High 禁用 | W4 约 4% 周上限 | 「Enable AI credit overages」保持关 |
| DSH（DeepSeek Harness 桌面） | 小到中等代码行 | DeepSeek V4.1 Flash，标准模式 + High（不用 max、不用创造模式） | 每行 ¥0.5–¥1.8 | 完全权限，靠看板规矩约束 |
| Qoder CN | 只做小修/短复核，一天最多一行 | Qwen4-Max 高 | 桌面 agent 自耗约 58 Credits/小行，每天 100 | 「升级订阅」不要点 |

## 复核（必须与写手异厂）
| AI | 负责 | 模型 | 实测 | 备注 |
|---|---|---|---|---|
| WorkBuddy | 代码复核 + 跑离线测试 | **Kimi-K3.1-Pro**；限频时等，不切 Auto，不用 DeepSeek | 每次 57–184 积分；余额 2,217.86（11-26） | 命令跑在自身沙盒里，**跑不了沙盒探针**；增强提示词不开 |
| AWS Quick | **已停用：2026-11-28 老板报账号被封，不再派活、不推重新注册**（原：架构/纸面复核，免费 Claude 系） | — | R9-L 一次，约 7 分钟，抓到 2 个真 P0 | Kiro 未受影响，照常用 |
| Claude Sonnet 5.5（经 Antigravity） | 重要方案独立复核 | High，新开短会话 | 一次约烧 Claude 周额度一到两成（估） | — |
| AutoClaw | 真机测试为主；R9-P1R 起也可只读复核 | 真机：Auto + 思考最高；复核时待指定具体模型 | P1R 约 20 分钟，积分未报 | 只测不改代码；网关 token 绝不填 |
| Manus | 额外补充意见 | Manus 2.0 Lite | 17 积分/次 | 底层模型不公开，不算异厂；「替我批准」保持关 |

## 规则
- 每次派活、每次验收，都写品牌 + 具体模型 + 档位。
- 写手 ≠ 复核厂商。
- 不为了「都用上」而派活；每多一个 AI，老板就多传一次话。
- 模型或分工换了要更新这张表。
