# A 层派活花费账本（Muse 维护）

> **⚠️ 本账本不是实验数据，永不并入多模型实验（docs/experiment-multimodel.md）或 bakeoff/成绩单（docs/bakeoff/、docs/worker-scorecard.md）。**
> 区别：本账 = A 层（Muse 派给桌面工具的真实开发活），每行任务不同、花费靠老板报、无对照组 → 只能当经验参考。实验/bakeoff = B 层（app 内程序调用），同题、隐藏测试程序判分、花费程序计、每组 3 次 → 才能下「谁更好」的结论。
> 比赛材料引用时分开写：本账 →「开发过程花费」；实验 →「多模型对比结果」。

用途：记录每行活由谁做、花了多少、结果如何。数据来源 = 老板报的积分/金额 + Muse 验收结论。以后可作为 app 负责人「参考表」（建议性，非硬规则，老板 11-26 14:04 定）的种子数据和比赛材料。

口径：WorkBuddy = 积分（单次消耗，老板确认）；DSH = 人民币（DeepSeek 按量）；Qoder = Credits（含桌面 agent 自身消耗）；Codex/Antigravity = 订阅额度，未计单次。未报告的写「未报」，不估。

| 日期 | 行 | 类型 | 工具 · 模型 · 档位 | 花费 | 用时 | 结果 |
|---|---|---|---|---|---|---|
| 11-26 | R9-D2 | 真实调用验证 | Qoder CN · Qwen4-Max · 高 | 约 62 Credits（100→38；其中沙盒内调用 3.71） | 未报 | 通过 |
| 11-26 | R9-H | 修代码（5 条） | DSH · DeepSeek V4.1 Flash · High | ¥0.5 | 约 10 分钟 | 通过，先失败后修 |
| 11-26 | R9-I | 复核 | WorkBuddy · Kimi-K3.1-Pro | 79.85 积分 | 未报 | 通过，抓到 1 个 P1 |
| 11-26 | R9-H2 | 修代码（3 条） | DSH · DeepSeek V4.1 Flash · High | ¥0.2 | 未报 | 通过，找到更深根因 |
| 11-26 | R9-J | 大复核 + 跑探针 | WorkBuddy · Kimi-K3.1-Pro | 117.86 积分 | 未报 | 通过，发现探针跑不起来 |
| 11-26 | R9-I2 | 小复核 | WorkBuddy · Kimi-K3.1-Pro | 57.08 积分 | 未报 | 通过 |
| 11-26 | R9-G2 | 修代码（4 条） | Antigravity · Gemini 4 Neon · High | 订阅额度（未计） | 约 30 分钟+（嵌套自检卡约 11 分钟） | 通过 |
| 11-26 | R9-J2 | 小复核 + 跑探针 1 次 | WorkBuddy · Kimi-K3.1-Pro | 97.53 积分 | 未报 | 通过，发现 :598 新崩点 |
| 11-26 | R9-G3 | 修探针 | DSH · DeepSeek V4.1 Flash · High | 待报 | 约 12 分钟（13:58 开行 → 14:10 交） | 通过，61/61 |
| 11-26 | R9-K | 修小 bug 批量 | Codex · **GPT-6.2 Astra · 中**（计划是 Sol 中，老板误开，Muse 同意不重开） | 订阅额度 | 约 13 分钟（13:57 开行 → 14:10 交） | 通过，6 条全修 |
| 11-26 | R9-L | 二期架构文档 | Codex · GPT-6.2 Astra · 高 | 订阅额度（与 R9-K 合计约 7% 周额度） | 约 11 分钟（13:57 → 14:08 文件生成） | 通过，132 行，待 AWS Quick 复核 |
| 11-26 | R9-L 复核 | 二期架构异厂复核 | AWS Quick · 智能档 | 免费/试用（未计） | 约 7 分钟（14:27 → 14:34） | 合格：2 P0 + 12 P1 + 16 P2，判「不能原样开工」，转 R9-L2 修订 |
| 11-26 | R9-W2 | 测试与发布闸门 | DSH · DeepSeek V4.1 Flash · High | ¥1.78 | 约 9 分钟（14:25 → 14:33） | 通过，23 条新测试，npm test 222/222 |
| 11-26 15:00 | 余额快照 | Antigravity（W4 进行中） | Gemini 周上限 35%（约 12-01 11:00 重置）、5 小时 52%；Claude+GPT 周上限 66%（约 12-02 23:00 重置）；超额付费开关关 | — | — | — |
| 11-26 | R9-W1 | 启动器 + 冻结暂存 | Antigravity · Gemini 4 Neon · High | 订阅额度（做完后 Gemini **周上限**剩 39%） | 约 19 分钟（14:25 → 14:44） | 通过，探针 64/64、npm test 231 |
| 11-26 | R9-W3 | Fake-IP 检测 + 一次性信任 | DSH · DeepSeek V4.1 Flash · High | ¥0.53 | 约 10 分钟（14:37 → 14:47） | 通过，27 条新测试，npm test 258 |
| 11-26 | R9-L2 | 按复核修订二期架构 | Codex · GPT-6.2 Sol · 高 | 订阅额度（周额度 71% → 70%，约 1%） | 约 15 分钟（14:37 → 14:52） | 通过，132 → 241 行，30 条意见全对应 |
| 11-26 | R9-P1 | 二期事件契约与存储 | Codex · GPT-6.2 Sol · 中 | 订阅额度（周额度 70% → 68%，约 2%） | 约 10 分钟（14:54 → 15:04） | 通过，17 条新测试，npm test 275 |
| 11-26 | R9-W4 | 接进 app（实验开关默认关） | Antigravity · Gemini 4 Neon High 出方案 + Hydrogen High 执行 | 订阅额度（Gemini 周上限 39% → 35%，约 4%） | 约 28 分钟（14:50 → 15:18） | 通过，8 条新测试 + 集成 42 |
| 11-26 | R9-P1R | 二期事件契约复核（只读） | AutoClaw（老板改派，原定 AWS Quick） | 积分未报 | 约 20 分钟（→ 15:29） | 合格，无 P0、1 P1、3 P2、2 P3，改后冻结 |
| 11-26 | R9-W5（前半） | 一期接线复核（只读） | WorkBuddy · Kimi-K3.1-Pro | 184.25 积分（未完） | 6m8s 后撞 Kimi 频率限制，17:43:56 重置 | 未完成，等重置后原对话续跑 |
| 11-26 15:40 | 余额快照 | WorkBuddy | **2,217.86 积分**（老板报；每天小活动能领不少，比推算的约 1,826 多） | — | — | — |
| 11-26 | R9-P1F | 按复核修事件契约并冻结 | Codex · GPT-6.2 Sol · 中 | 订阅额度（未报） | 约 6 分钟（15:35 → 15:41） | 通过，10 条新测试，npm test 293 |
| 11-26 | R9-P5 | 二期 L5 成员笔记 | Codex · GPT-6.2 Sol · 中 | 订阅额度（未报） | 约 10 分钟 | 通过，12 条，npm test 305 |
| 11-26 | R9-P2 | 二期 L2 证据与投影 | DSH · DeepSeek V4.1 Flash · High | ¥1.27 | 约 15 分钟 | 通过，18 条，npm test 323；顺带发现脱敏漏替换 |
| 11-26 | R9-W2F | 修脱敏漏替换 | Codex · GPT-6.2 Sol · 中 | 订阅额度（未报） | 约 3 分钟 | 通过，2 条新测试，npm test 325；GPT 接了安全类小修没拒答 |
| 11-26 | R9-P3 | 二期 L3 会话与能力索引（假 ACP） | DSH · DeepSeek V4.1 Flash · High | ¥0.9 | 约 8 分钟 | 通过，20 条，npm test 345 |
| 11-26 | R9-UI1 | 修成员栏被挤扁 + DSH 文案 | DSH · DeepSeek V4.1 Flash · High | 未报人民币；用量 3.45M tok（缓存命中 97.3%，未缓存输入 93,526、输出 30,132） | 约 10 分钟 | 通过，4 条，npm test 349 |
| 11-26 | R9-W5 | 一期接线独立复核（只读） | WorkBuddy · Kimi-K3.1-Pro | 345.14 积分（前半 184.25 + 续跑 160.89） | 前半 6m8s，中间限频约 2 小时 | 复核合格；抓到 1 P0 + 1 P1（Muse 读代码证实） |
| 11-26 | R9-UI2 | 群聊第一轮并行 + 互相回应按钮 | DSH · DeepSeek V4.1 Flash · High | 未报 | 约 25 分钟 | 通过，8 条，npm test 357 |
| 11-26 | R9-W5F | 修复核空 diff + 凭证扫描漏扫 | Codex · GPT-6.2 Sol · 中 | 约 3%（周额度 66%→63%） | 未报 | 通过，新增 10 条，npm test 373 |
| 11-26 | R9-UI3 | 闲聊无负责人 + 身份卡 | DSH · DeepSeek V4.1 Flash · High | ¥0.57（老板报；若为 UI2+UI3 合计待更正） | 约 25 分钟 | 通过，6 条，npm test 373 |
| 11-26 | R9-W5R | 只读复查 W5F | WorkBuddy · Kimi-K3.1-Pro | 91.3 积分 | 约 5 分钟 | 通过，两项阻塞关闭 |
| 11-26 | R9-W6 | 一期接线真机验收 | AutoClaw · Auto + 思考最高 | 225 积分（另 app 内真实调用：Qoder 1 + Kimi 1 + GPT 1） | 约 41 分钟（21:26–22:07） | 通过，全部验收项 ✅，6 条观察 |
| 11-26 | R9-P6 | 二期 L6a 零模型探针 | Antigravity · Orchestrator (Neon) + Hydrogen High | 周额度约 4%（98%→94%），5 小时窗口约 15%（→ 85%） | 约 20 分钟 | 探针不通过、按规停下，停得对 |
| 11-26 | R9-W6F | W6 三个小问题 | DSH · Flash · High | 未报 | — | 通过，npm test 378 |
| 11-26 | R9-P6B | ACP 受控真机 1 次 | Antigravity · Orchestrator (Neon) + Hydrogen High；写手 Qoder Qwen4-Max 1 次 | Gemini 周额度约 2%（94%→92%）；Qoder 约 5 Credits（今日余额 38→33，按中间无其他用量推算） | 约 8 分钟 | 全部通过 |
| 11-26 | R9-P6W | 二期 L6a 接线（不含反问） | Antigravity · Orchestrator (Neon) + Hydrogen High | Gemini 周额度约 2%（92%→90%） | 约 15 分钟 | 通过，npm test 387，真实调用 0 |
| 11-27 | R9-L6aR | L6a 异厂复核 | WorkBuddy · Kimi-K3.1-Pro（只读） | 102.96 积分 | 约 6 分钟 | 不通过，抓到 2 个 P1（Muse 亲查属实） |
| 11-27 | R9-P6WF | 修 L6aR 五项 | Antigravity · Orchestrator (Neon) + Hydrogen High | Gemini 周额度约 3%（90%→87%） | 约 18 分钟 | 通过，npm test 392，真实调用 0 |
| 11-27 | R9-L6aR2 | 复核 P6WF（第一次） | WorkBuddy · Kimi-K3.1-Pro（只读） | 135.77 积分 | 9m30s | 中断：擞 Kimi 频率限制（12:43 重置），未出报告，改派 GLM |
| 11-27 | R9-L6aR2 | 复核 P6WF（改派） | WorkBuddy · GLM-5.4（只读） | 183.62 积分 | 约 8 分钟 | 通过；新 P2×2 Muse 亲查属实，GLM 首次复核质量高 |
| 11-27 | R9-P6WF2 | 修 L6aR2 的 2×P2+1×P3 | Antigravity · Orchestrator (Neon) + Hydrogen High | 约 3%（Gemini 周额度 87%→84%） | 约 8 分钟 | 通过，npm test 394，真实调用 0 |
| 11-27 | R9-L6aR3 | 复核 P6WF2 | WorkBuddy · GLM-5.4（只读，L6aR2 原对话） | 139.19 积分 | 未报 | 通过；新 P2×2（R3-P2-1 Muse 亲查属实） |
| 11-27 | R9-P6WF3 | AWS Quick 写代码试岗 | AWS Quick · 智能档 | 未报（Plus 试用时长） | 约 10 分钟 | 试岗结论：不能跑项目 JS（EPERM /Users），零改动停下 |
| 11-27 | R9-P6WF3c | Claude 写代码试岗（同一小修） | Antigravity · Claude Sonnet 5.5（新对话） | Claude+GPT 周额度约 6%（66%→60%） | 约 2 分钟 | 通过，npm test 395；快但贵（Gemini 同类小行约 3%） |
| 11-27 | R9-L6aR4 | 复核 P6WF3c | WorkBuddy · GLM-5.4（只读，L6aR2 原对话） | 51.4 积分 | 未报 | 通过；新 P3×3 |
| 11-27 | R9-P6M | 反问载体架构裁定 | AWS Quick · 智能档（只读） | Plus 月时长约 2% | 约 15 分钟 | 通过；推荐 A1 分两段、C 回退、否决 B，P0×3 P1×7 P2×6 |
| 11-27 | R9-L2b | 架构文档按 P6M 修订 | Codex · GPT-6.2 Sol · 高 | Codex 周额度：此行后剩 62%（老板 12:35 报） | 约 5 分钟 | 通过 |
| 11-27 | R9-W5G + R9-L4 | 一期遗留补修 + 二期问答服务（两个 Codex 对话并行） | Codex · GPT-6.2 Sol · 中 | Codex 周额度合计约 3%（62%→59%，老板 12:46 报） | 约 10 分钟 | 初验通过，待 L4R |
| 11-27 | R9-L4R | 异厂复核 L4 + W5G + L4F | WorkBuddy · GLM-5.4 | 191.97 积分 | 约 15 分钟 | 通过 |
| 11-27 | R9-L4F | L4 恢复截止小修 | Codex · GPT-6.2 Sol · 中 | 未单报（与 L7 同对话） | 几分钟 | 通过 |
| 11-27 | R9-L7 | 二期统一调度 | Codex · GPT-6.2 Sol · 中 | Codex 约 4%（L4F+L7 合计，59%→55%） | 约 15 分钟 | 初验通过，待 L7R |
| 11-27 | R9-L4G | 收 L4R 遗留 + .my-agent 口径 | Codex · GPT-6.2 Sol · 中 | Codex 约 1%（55%→54%） | 约 10 分钟 | 通过 |
| 11-27 | R9-L7R | 异厂复核 L7 | WorkBuddy · GLM-5.4 | 253.43 积分 | 约 15 分钟 | 不通过（1 条 P1 属实，开 L7F） |
| 11-27 | R9-L7F | 收 L7R：负责人计划接统一卡 | Codex · GPT-6.2 Sol · 中 | Codex 约 3%（54%→51%） | 约 10 分钟 | 通过 |
| 11-27 | R9-L8H | 给 L8 铺宿主接口 | Codex · GPT-6.2 Sol · 中 | Codex 约 2%（51%→49%） | 约 15 分钟 | 通过 |
| 11-27 | R9-L7H | 反问宿主侧 + .env 路径旧用例 | Codex · GPT-6.2 Sol · 中 | Codex 周约 2%（49%→47%）；5 小时窗口剩 2% | 约 15 分钟 | 通过 |
| 11-27 | R9-L8 | 二期桌面 IPC + 双窗群聊派工界面 | Antigravity · Orchestrator (Neon) + Hydrogen High | Gemini 周约 7%（84%→77%） | 约 45 分钟（含两次停下等裁定） | 通过 |
| 11-27 | R9-L8R（第一次） | 二期派工链合并复核 | WorkBuddy · Kimi-K3.1-Pro | 518.94 积分 | 8m37s | 中断：Kimi 限频（重置 21:49），报告未写出；已口头报 1 条 questionRevision 转交后任务投影不同步 |
| 11-27 | R9-L8R（GLM 接手） | 同上，续做出报告 | WorkBuddy · GLM-5.4（同一对话） | 150.38 积分（本行合计 669.32） | 未报 | 通过（报告不通过属实：P1×1/P2×4/P3×4） |
| 11-27 | R9-L8RF | 修 L8R 复核问题（P1+P2×4+P3×3） | Codex · GPT-6.2 Sol · 中 | Codex 周额度约 2%（47%→45%） | 约 12 分钟 | 通过（477 全过，集成 43+7） |
| 11-27 | R9-L8RR | 只读短复核 L8RF | WorkBuddy · GLM-5.4（新建任务） | 139.99 积分 | 约 10 分钟 | 通过（P2×1/P3×7） |
| 11-27 | R9-L8RG | 修 L8RR 遗留（P2-1 + P3-1/3/6/7） | Codex · GPT-6.2 Sol · 中 | Codex 周额度约 1%（45%→44%） | 约 6 分钟 | 通过（482 全过，集成 43+7） |
| 11-27 | R9-L6aA1 | 反问载体 A1 代码 + Z1–Z10 零模型探针 | Antigravity · Orchestrator (Neon) + Hydrogen High | Gemini 周额度约 4%（77%→73%） | 约 20 分钟 | 通过（490，集成 43+7，Z 10/10，0 次 prompt） |
| 11-27 | R9-L6aAR | A1 单工具例外异厂复核 | WorkBuddy · GLM-5.4（新建任务） | 183.9 积分 | 约 10 分钟 | 通过（P2×4/P3×10） |
| 11-27 | R9-L6aAF | 修 L6aAR 遗留 ①–⑨ | Antigravity · Orchestrator (Neon) + Hydrogen High（同对话） | Gemini 周额度约 6%（73%→67%） | 约 10 分钟 | 通过（497，集成 43+7，变异 2/2 被捕获） |
| 11-27 | R9-L6aA2 | R1–R3 唯一一次真机取证 | Antigravity · Orchestrator (Neon) + Hydrogen High（同对话） | Gemini 周额度约 2%（67%→65%）+ Qoder Credits 约 2（推算：11-26 余 33 + 11-27 领 100 → 跑后余 131，假设当天无其他用量）（1 次 prompt） | 约 10 分钟 | 完成（R1 不通过 → 二期定格 C） |
| 11-27 | R10-A | 负责人自主度架构文档 | Codex · GPT-6.2 Astra · 极高（派活写 Sol 高，老板为赶重置前用额度改用） | Codex 周额度约 7%（44%→37%，19:24 重置前） | 约 5 分钟 | 完成 |
| 11-27 | R9-L9 | 二期 Qoder 真机（acp-resume 未通过） | Antigravity · Orchestrator (Neon) + Hydrogen High | Gemini 约 3%（65%→62%）；Qoder 真实 prompt 2 次，Credits 未报 | 约 10 分钟 | 完成（结论关闭 acp-resume，开 L9F） |
| 11-27 | R9-DEL | 候选含删除须老板确认（闸门侧） | Antigravity · Orchestrator (Neon) + Hydrogen High | Gemini 约 1%（62%→61%） | 约 8 分钟 | 完成（接线缺口开 DEL2） |
| 11-27 | R9-L9F | 修 acp-resume 副本路径 | Codex · GPT-6.2 Sol · 中 | Codex 周额度约 3%（重置后 100%→97%） | 约 15 分钟 | 完成 |
| 11-27 | R9-DEL2 | 删除确认接线收尾 | Qoder CN 桌面版 · HungerG · High（限免） | 0 Credits（HungerG 限免到 11-30） | 约 8 分钟 | 完成 |
| 11-27 | R9-L9b | Qoder 真机重验（2/4 次） | Antigravity · Orchestrator (Neon) + Hydrogen High | Gemini 约 0%（Agent HUD 21:11 显示周已用 39% = 剩 61%，与 19:46 相同）；Qoder Credits 未报 | 约 13 分钟 | 完成（二期定格 new-from-notes） |
| 11-27 | R9-L9R | 二期五行只读复核 | WorkBuddy 第二个号 · Kimi-K3.1-Pro（新建任务） | 273.12 积分 | 未报 | 完成（不通过属实：P1×2 / P2×3 / P3×3，开 R9-L9RF） |
| 11-27 | R9-L9RF | 修 L9R 全部问题 | Codex · GPT-6.2 Sol · 高（新开对话） | Codex 周额度约 2%（剩余 97%→95%，老板报） | 约 12 分钟 | 完成（517/0、集成 43+7、变异 2 条被抓） |
| 11-27 | R9-L9RR | L9RF 只读短复核 | WorkBuddy 第二个号 · Kimi-K3.1-Pro 跑测试 → 限频后同对话 GLM-5.4 成文 | Kimi 104 积分 + GLM 78.09 积分 = 182.09 积分 | Kimi 11m26s + GLM 约 3 分钟 | 完成（原问题关闭，新增 P2-N1 开 R9-L9RG） |
| 11-27 | R9-L9RG | 修 P2-N1 | Codex · GPT-6.2 Sol · 中（新开对话） | Codex 周额度 95%→92%（老板 23:52 报；可能含 R10-B 刚开工的一点） | 约 5 分钟 | 完成（520/0、集成 43+7、变异 2 条被抓） |
| 11-27 | R9-L9RGR | L9RG 异厂短复核 | WorkBuddy 第二个号 · GLM-5.4（新建任务） | 84.53 积分 | 未报 | 完成（二期基线验收通过；揭出 r9-l9rf.js 直接运行空跑） |
| 11-27 | R10-B | v2 契约与双版本读取 | Codex · GPT-6.2 Sol · 高（新开对话） | 与 L9RH 合计：Codex 周额度 92%→90%（老板 11-28 00:06 报；95%→92% 含 L9RG 与两行开工） | 约 15 分钟 | 完成（528/0、集成 43+7、变异 2 条被抓） |
| 11-28 | R9-L9RH | 二期尾巴（直跑入口/重启阻断/自动重试） | Codex · GPT-6.2 Sol · 中（新开对话，与 R10-B 并行） | 未报 | 未报 | 完成（528/0、集成 43+7、变异 1 条被抓、13 个文件补入口） |
| 11-28 | R10-BR | R10-B + L9RH 合并复核 | WorkBuddy 第二个号 · GLM-5.4（新建任务） | 158.61 积分 | 约 10 分钟 | 完成（无 P0/P1；揭出直跑测试会读 .env、v1 写入口不查 v2） |
| 11-28 | R10-C | 预算、计价与参考表 | Antigravity · Orchestrator (Neon) + Hydrogen High | Gemini 组周额度 59.67%→56%（老板 00:26 报，约 4%；中间若有别的 Gemini 使用也算在内） | 约 15 分钟 | 完成（535/0、集成 43+7、变异 2 条被抓） |
| 11-28 | R9-L9RI + R10-CR | 直跑隔离 / R10-C 复核（两个 Codex 对话并行） | Codex · GPT-6.2 Sol · 中 / 高 | 合计 Codex 周额度 90%→87%（老板 00:39 报） | 约 15–20 分钟 | 完成（L9RI 535/0；R10-CR P1×1 P2×5，开 R10-CF） |
| 11-28 | R10-CF | 修 R10-CR 的 P1-1 + P2-2–P2-5 | Antigravity · Gemini 4 Neon（Orchestrator + Hydrogen High） | Gemini 组周额度 56%→50%（老板 01:17 报，约 6%） | 约 30 分钟（00:45 开行 → 01:13 交） | 完成（541/0、集成 43+7、先红 6/7 → 13/0、变异 4 条被抓；开 R10-CFR 短复核） |
| 11-28 | R10-CFR | R10-CF 只读短复核 | Codex · GPT-6.2 Sol · 高（新开对话） | Codex 周额度 87%→86%（老板 01:24 报，约 1%） | 约 7 分钟 | 完成（P1×1 P2×6 P3×1，P2-5 成立；Muse 亲查 P1 与下一轮 P2 属实；开 R10-CG） |
| 11-28 | R10-CG | 修 R10-CFR 的 P1 + 6×P2 + P3 | Codex · GPT-6.2 Sol · 高（新开对话） | Codex 周额度 86%→83%（老板 01:45 报，约 3%） | 约 10 分钟（01:30 → 01:40） | 初验通过（先红 9/6 → 15/0、543/0、集成 43+7、变异 8 条全被抓且命令全文入交付），待 R10-CGR |
| 11-28 | R10-CGR | R10-CG 只读短复核 | WorkBuddy 第二个号 · GLM-5.4（新建任务） | 126.99 积分（老板 02:05 报） | 约 15 分钟 | 完成（①–⑦ 全成立；另查出「找文件夹」负责人调用不过账本 P1（Muse 亲查属实）+ P2×2 + P3×3，开 R10-CH） |
| 11-28 | R10-CH | 修 R10-CGR 残留 P1 + 2×P2 + P3-1/P3-2（根上堵：v2 无账本即拒） | Codex · GPT-6.2 Sol · 高（新开对话） | Codex 周额度 83%→81%（老板 10:38 报，约 2%） | 约 10:00 → 10:26 | 初验通过（先红 15/2 → 17/0、545/0、集成 43+7、变异 6 条全被抓；Muse 亲查 leader.js:1555 根门禁），待 R10-CHR |
| 11-28 | R10-CHR | R10-CH 只读短复核 | WorkBuddy 第二个号 · GLM-5.4（新建任务） | 190.02 积分（老板 10:46 报） | 约 10:39 → 10:42 | 完成（①–⑤ 全成立，逐个列出负责人侧调用点无旁路；P0–P2 无，P3×3；P3-1/P3-3 并入 R10-D） |
| 11-28 | R10-D | 听懂需求 + 本机偏好 + 提示词上限 + 成员只交总结（含 CHR P3-1/P3-3） | Antigravity · Gemini 4 Neon + Hydrogen High（新开对话） | Gemini 周额度 50%→46%（老板 11:04 报，约 4%） | 约 10:47 → 11:03 | 初验通过（先红 0/7 → 7/0、552/0、集成 43+7、变异 4 条被抓），待 R10-DR（重点查 64KB 裁剪会不会截掉 system 规矩） |
| 11-28 | R10-DR | R10-D 只读复核 | Codex · GPT-6.2 Sol · 高（新开对话） | Codex 周额度 81%→79%（老板 11:14 报，约 2%） | 约 11:06 → 11:13 | 完成（R10-D 未完全达标：P1×1、P2×7、P3×1；P2-3 归 G 行，其余开 R10-DF） |
| 11-28 | R10-DF | 修 R10-DR 的 P1-1、P2-1/2/4–7、P3-1 | Antigravity · Gemini 4 Neon + Hydrogen High（新开对话） | Gemini 周额度 46%→40%（老板 11:39 报，约 6%） | 约 11:16 → 11:38 | 初验通过（先红 7/7 → 14/0、559/0、集成 43+7、变异 5 条全被抓且命令全文入交付；Muse 亲查关开关剥离 Skill 第 6 节），待 R10-DFR |

## 余额快照

| 时间 | 工具 | 余额 |
|---|---|---|
| 11-26 12:55 | WorkBuddy（体验版） | 2,283.1 积分（R9-I 后） |
| 11-26 14:00 | WorkBuddy | 约 2,010（推算，未截图核对） |
| 11-26 12:33 | Qoder CN | 38 Credits（每天 100） |
| 11-26 13:55 | Codex 周额度 | 剩 78%，约 11-27 19:24 重置 |
| 11-26 14:15 | Codex 周额度 | 剩 71%（R9-K Astra 中 + R9-L Astra 高 两行共约 7%） |

## 目前规律（样本少，仅供参考）

- WorkBuddy·Kimi 复核：小 57–98、大约 118 积分；跑探针的比纯读的贵。
- DSH Flash 修中小代码：¥0.2–0.5，最划算。
- Qoder 桌面 agent 自身开销大：一行小活约 60 Credits。
