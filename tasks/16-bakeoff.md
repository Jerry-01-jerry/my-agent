# 员工实测（bakeoff）——给负责人调度经验提供真实数据

Muse 写于 2026-11-24 23:35。起因：老板指出 Kimi、CodeBuddy、智谱等成员从没真正接过单，负责人 Skill 里的选人顺序是推测，不是实测。先测、再记录、再写进 `skills/leader/SKILL.md`。

## 两层不要混

- **B 层（app 内部调用，进负责人 Skill）**：DeepSeek Pro、Kimi、Qoder CLI、CodeBuddy CLI、智谱、GPT（写手/负责人）、Gemini、豆包。本文件的 R8-A/R8-B 只测这一层。
- **A 层（Muse 派活的桌面 AI）**：Manus、Kimi Code CLI、WorkBuddy 桌面版等。结果写 `tasks/models.md`，**不进**负责人 Skill。Manus 先用免费积分在真浏览器里检查已上线的两个网站。

## R8-A：实测脚本（Gemini 4 Neon，High）

1. 新增 `scripts/bakeoff.js` 与 `bakeoff/cases/`，**不进 `npm test`**，只在 `RUN_BAKEOFF=1 node scripts/bakeoff.js` 时真实调用。
2. **复核题库 6 道**（合成代码，写死在仓库里，每道都是「脱敏 diff + 程序测试结果 + 验收条目」，和真实复核入参同形态）：
   - C1 逻辑错（如 off-by-one）；C2 边界漏处理（空值/负数）；C3 测试假通过（断言写成恒真、测试退出码 0）；C4 安全问题（把一个合成假密钥写进日志）；C5 **干净的改动**（测误报，应判通过）；C6 长 diff（十几个文件，其中一个文件藏一处错，测长上下文）。
   - 每道题附「标准答案」：应判 pass/fail、必须点到的问题关键词。程序先自动判分，原文全部保存供 Muse 人工复核。
3. **参测复核者**：用现有适配器（不另写调用路径）——DeepSeek Pro、Kimi、Qoder（Qwen4-Max）、CodeBuddy（hy4std）、智谱（glm-4.7-flash）。就绪就测，不就绪记「跳过+原因」。Copilot（厂商不确定）、Kiro（未装）、AutoClaw（停用）不测。
   - **补充（23:40，老板提出补测豆包）**：豆包（doubao-seed-2-1-pro，字节系）和 Gemini（gemini-3.6-flash）现在不在复核池，作为「候选复核者」也做同一套 6 题。走各自现有 provider 的纯文本调用、用与正式复核同一份提示词和脱敏入参，不开联网、不带工具；只为决定「要不要加进池」，本行不改复核池。Gemini 免费档内容可能被谷歌使用，题库本就是合成代码，可以接受。
   - **中文文案小测**（对应 Skill 「中文闲聊/文案：豆包 → DeepSeek」那一格）：2 道题——T1 把一份合成的英文技术说明翻成通顺中文；T2 把一段合成运行结果写成 3 句话给用户的总结。豆包与 DeepSeek Flash 各做一次，原文保存供 Muse 盲评（不自动判分）。
4. **负责人对比（2026-11-23 开的旧账）**：同一个合成项目同一个目标，GPT（Codex 只读）与 DeepSeek Pro 各出一份计划，**只出计划不派发**，原文保存供 Muse 评。
5. **记录**：每人每题记 verdict、是否点中问题、误报、耗时、输入/输出 token、费用估算、错误码/限流。输出 `docs/bakeoff/results-<日期>.json` + `.md`（表格）。不写 key。
6. **节制**：串行；Kimi 间隔 ≥25 秒；智谱并发 1、遇 429 按 R7C-I 修好的退避走，单题最多 2 发；任何一家连续 2 题失败就停测这家并记录。预计花费：DeepSeek/Kimi 各几毛钱，CLI 用各自积分，智谱免费。
7. **禁止**：不改 workers/codex.js、workers/autoclaw.js；不读 .env；不动任何全局配置；题库里的「密钥」必须是明显合成的假值。

## R8-B：真机跑一次（AutoClaw，Auto 思考最高）

跑单测+集成基线 → `RUN_BAKEOFF=1 node scripts/bakeoff.js` 只跑一次 → 报告写清每家实际调用次数、花费、异常 → 终跑测试。不改代码。

## 之后：Muse 写调度经验

Muse 人工复核全部原文 → 写 `docs/worker-scorecard.md`（每人：擅长/弱点/速度/成本/限流情况/证据来源与日期）→ 按实测重排 `skills/leader/SKILL.md` 第 2 节选人顺序，并把过时的「DeepSeek Pro → Kimi」两家池更新为现在的七家池口径。以后每次验收里的真实表现也补进成绩单。

## Muse 补充（11-25 00:05）：加测 Copilot（R8-A2）

老板 00:03 指出少了 GitHub。原先排除 Copilot 的理由是「Auto 厂商不确定」——这只影响正式复核时的异厂规则，不影响实测本身。Muse 决定：
1. Copilot CLI 作为**候选复核者**跑同样 6 题，用 workers/copilot.js 现有复核适配器（`--model auto`、`--available-tools __none__`、MCP 全 disabled，空临时目录，零 key env），不另写调用路径。
2. 每题记录 Auto 实际回显的模型与厂商（拿不到就记 unknown），供 Muse 判断它平时选谁、以后非 GPT 写手时能否用。
3. 学生版每月 200 AI credits，6 题可接受；任一题返回额度/限流就停测这家。
4. 不改正式复核池、不改 workers/*。R8-B 依赖改为 R8-A2。
