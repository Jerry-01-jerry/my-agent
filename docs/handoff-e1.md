# 线 E · E1 用户手册

## 起因

看板第十三阶段把「给学生看的中文手册」单列成 E1：仓库里只有给开发看的 `docs/architecture.md`、`docs/api-check.md`、`docs/handoff-*.md`，外加一个停在 11 月 15 日、只讲单模型读文件的 README。新同学拿到 App 后无法自答四个问题——key 去哪申请、第一次怎么点、负责人窗口里的卡是什么意思、报错码 `TOOLS_UNSUPPORTED` 该怪谁——只能去翻 `project/run.js`（14893 行）和 `main.js`（3488 行）。E1 要把这些落成一份可以照着走的手册，并明确标出「代码里还没有的东西」（圆桌 A2、档位 A3、决定记录 A1、设置页 C2、内置写手的界面入口），避免手册承诺不存在的功能。

素材来源：`tasks/BOARD.md`（行定义与基线）、`package.json`、`config.json`、`providers/*.js`、`project/run.js`、`main.js`、`index.html`、`leader.html`、`skills/leader/SKILL.md`、`docs/api-check.md`、`docs/handoff-k-aw.md`、`docs/dev-log.md`，以及 2026-12-03 当天打开的五家官方价格/文档页。

## 改了什么

新增 `docs/guide/` 目录与 8 个文件，全部为新增，未改任何既有文件、未改 `package.json`：

1. **`docs/guide/README.md`**（新增）——总入口。五分钟跑起来（`node -v` → `npm install` → `npm start`）、手册目录表、**现在能用 / 现在还没有**两张清单（后者列圆桌、档位、决定记录、设置页费用上限与 key 管理、内置写手界面入口、Windows 支持，逐条给替代做法）、读之前的三条约定（跟代码走、价格有核对日期、「待功能完成后核对」的意思）。

2. **`docs/guide/01-install.md`**（新增）——安装与第一次启动。要求 macOS + Node 22+（本机跑在 Node v24.22.2 上验过）；`npm install`、`npm start`；`.env` 必须放在 `my-agent/` 根目录（`providers/env.js` 的 `ENV_PATH` 写死，环境变量优先于 `.env`，每次调用重读不缓存）；项目目录白名单 `config.json:allowedDirs`（`~/Desktop`、`~/Documents`、`~/Downloads`）与 `maxFileKB: 200`；数据位置 `app.getPath('userData')`（`quota.json`、`identity-cards.json`、各群数据）与 `logs/audit.jsonl`；更新/卸载；跑测试的两个命令要**串行**。

3. **`docs/guide/02-keys-and-price.md`**（新增）——五家 key 与价格。逐家给：申请入口 URL、`.env` 变量名、默认模型、价格表、坑。核对日期写进文件头（2026-12-03）。要点：DeepSeek 控制台可充 ¥10 起、`deepseek-chat` 已退役、高峰/空闲价差一倍、缓存命中差 50 倍；Kimi 国内站 `api.moonshot.cn` 与国际站 key 不互通、K3 输出 ¥68/百万、缓存命中 ¥1.30；Gemini 有 `$0` 免费层、`gemini-3.8-flash` 促销价到 2026-12-31，2027-01-01 起翻倍；豆包须控制台开通或填 `ep-xxx`；智谱 `glm-4.7-flash` 免费但必须用「模型标准 API」的 key（Coding Plan key 不通用）；GPT 走本机 Codex CLI + ChatGPT 订阅（Plus $20/月，Pro $100/$200/$500），2026-12 起 Codex 与 ChatGPT 额度合并。末尾给「一个中等项目 8 轮大约 ¥1 量级」的估算口径，并说明这是估算不是报价。

4. **`docs/guide/03-first-project.md`**（新增）——第一个项目。从「+ 新建」选文件夹建项目群（遇到已归档的同目录群会问是否恢复）→ 勾成员 → 开负责人窗口 → 写需求 → 选「先聊清楚」或「直接出计划」→ 澄清卡（最多 3 问，每问 2–3 个选项、第一个是推荐项，可「跳过，按推荐项继续」）→ 草案四项检查（测试命令非空、边界与不准碰的文件、验收标准、目录绑定）→「确认派发」→ 读轮次状态标（草案／运行中／暂停待确认／暂停待决定／已还原至轮首快照／已完成／已达轮数上限）→ 一键撤销上一轮 → 收工检查。附负责人写的任务单长什么样、写手只认测试命令的退出码、复核为什么必须异厂。

5. **`docs/guide/04-roles.md`**（新增）——负责人／写手／测试员／复核员各是什么。负责人只读规划、无写文件工具、只交任务单或交付判定；写手在项目目录内改文件（写入是事后拦截：permissions profile 只圈项目目录 + 轮前快照对比，删/移/`.git`/敏感路径自动还原并暂停）；测试员的退出码就是唯一判据（零用例不算通过、改测试命令会触发确认卡）；复核必须是异厂（`REVIEWER_POOL_IDS` 顺序 kimi→qoder→doubao→deepseek→codebuddy→zhipu→kiro→copilot，openai 不可当复核、autoclaw 停用、gemini 候选，都不可用时弹 `no_independent_reviewer` 且不允许批准）。另讲三种协作模式（自动／群聊协作／各自独立）与「身份卡只管说话口吻、角色卡才管能看什么」（角色卡属 A1，未做）。

6. **`docs/guide/05-roundtable-and-tier.md`**（新增）——圆桌（A2）、质量档位（A3）、决定记录（A1）三节**整节标「待功能完成后核对」**，先把设计意图讲清（盲写→互批最多 2 轮→负责人定→关键结论另一家独立复现、永不多数票；档位最好/均衡/省钱与「另一家审计划」的触发条件；决定记录记用户原话+时间、新决定标「替换了第 N 条」），再给「现在可以怎么替代」（手动开两个群分别问、把偏好写进需求里、用 `PROJECT.md` 手写段记决定），最后给「等这三行做完，本文件要重写」的清单。

7. **`docs/guide/06-redline-cards.md`**（新增）——红线卡什么时候弹。按 `project/run.js` 的 `sanitizeAction` 与 `leader.html` 的标题映射逐类列表：`delete`、`git_merge_push`、`paid_call`、`outside_folder`、`test_command_change`、`stuck`、`plan_delta`、`no_independent_reviewer`、`paused_quota`、`rollback_conflict`、`candidate_gate_approval`，每类写「什么时候弹／卡上写什么／按钮有哪些／能不能批／批了会发生什么」。特别标出 `allowApprove === false` 的三类（`outside_folder`、`no_independent_reviewer`、`rollback_conflict`）与 `terminal` 卡片没有批准按钮，以及「拒绝」被隐藏的 `no_independent_reviewer`／`paused_quota`。

8. **`docs/guide/07-faq.md`**（新增）——常见问题。前半是错误码对照表（`NO_KEY`/`AUTH`/`QUOTA`/`RATE_LIMIT`/`OVERLOADED`/`TIMEOUT`/`NETWORK`/`HTTP`/`BAD_RESPONSE`/`WEB_UNAVAILABLE`/`CLI_NOT_FOUND`/`CLI_FAILED`/`TOOLS_UNSUPPORTED`/`CANCELLED`，对齐 `main.js:84` 的 `ERROR_TEXT` 与 `index.html:1048` 的 `ERROR_LABELS`），后半是 18 个 Q&A：key 填了还说未配置（三个高频原因）、界面不能粘 key、余额面板谁准谁不准、`确认派发` 灰掉的四种原因、测试命令写什么、轮数用完、改坏文件怎么撤销、群聊为什么读不了文件、身份卡不改变能力、换负责人何时生效、删群不删文件、`PROJECT.md` 手写段能不能改、一次花多少、缓存为什么便宜、Kimi 为什么慢、卡住了怎么自救。

## 测试结果

按规则 5 串行执行：

- `npm test` → **933 passed, 0 failed**（与看板基线一致）。
- `npm run test:integration` → 首次直接跑崩在启动，原因是本机 shell 里有 `ELECTRON_RUN_AS_NODE=1`，Electron 被当成 node 执行：
  `test/integration.js:15 app.setPath('userData', TEST_USER_DATA)` → `TypeError: Cannot read properties of undefined (reading 'setPath')`（`Node.js v24.22.2`）。用 `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 重跑得 **44 passed, 3 failed, 7 skipped**（共 54 条）。
- 3 条失败全在 R4-A，与本行无关（本行只新增 `docs/` 文件，未碰任何代码）：
  1. 「R4-A 左侧成员栏：5 个头像与缩写正确…」——`#sidebar-members .member-item .avatar` 的 textContent 对 deepseek/openai/kimi/gemini 取到空串（doubao 正常为 `豆`），期望 `DS`/`G`/`K`/`Ge`；
  2. 「R4-A 气泡头像…」——同因，单聊 DeepSeek 回复取不到 `DS`；
  3. 「R4-A 窄窗口布局（900px）…」——侧栏实测宽度 208px，被判「应紧凑合理」。
- 与看板第 27 行基线（集成 47 passed + 7 skipped）相比是既有偏移，需另开 UI 行处理（修实现或修断言），不在线 E 范围。线索：`index.html:1047` 的 `AVATAR_TEXT` 与 `index.html:1216` 的 `avatarText()` 都在，`setAvatarProvider()` 会写 textContent，而侧栏成员是 `index.html:659-705` 的静态节点——点「重新检查」或切模式后被某处重渲染替换掉了文本。

## 写作时确认过的、与旧文档不一致的地方（供后续行注意）

- 根 `README.md` 内容停在 11-15，仍写「单模型读文件」，**不能当现状**；本手册以代码为准。
- `docs/architecture.md` 是早期五模型聊天架构，项目编排以 `project/run.js` 为准。
- `docs/api-check.md`（11-22）里 `deepseek-flash` 的价格与限流已被 12-03 官方价格页刷新；手册用 12-03 的数字。
- 内置写手（K-AW）已注册进 `workers/index.js`、也已接进 `project/run.js` 派发路径，但主界面「可派写手」列表仍以 CLI 为主——手册写「待界面接上后核对」。

## 待功能完成后核对

- 圆桌（A2）、质量档位（A3）、决定记录（A1）三节整节待核对，见 `docs/guide/05-roundtable-and-tier.md` 文末清单。
- 设置页的费用上限（每轮/每月）与界面内 key 管理属 `C2`；余额面板之外的费用统计属 `C2`。
- 内置写手在主界面的可派入口（`K-AW` 已做内核，未接界面）。
- Windows 支持未验证，手册标注未验证而非给出步骤。
