# K4 负责人说明书与真机草稿

## 起因

12 月 3 日 HV2 B 步的宣传页草稿只派了一项任务，省略了风格选择和测试命令，原站有条件的时限与奖励也没进文案。K3 Codex 的正式基线为 216/300，P03 三次均为 2/5。旧说明书把 GPT 写成唯一写手，普通项目草稿模板又向负责人提示没有候选命令就让用户填写。

## 改了什么

| 文件 | 修改及验证 |
|---|---|
| `skills/leader/SKILL.md` | 以成果拆任务，按能力与授权选人。口味收敛为一轮选择，事实连同条件及出处交给文案。按字段协议区分项目草稿、成员版计划与二期提案。复核派活与验收都核正式调用点和延期事项归属。 |
| `project/run.js` | `proposeProject` 的只读提示同时要求风格选项、文案与视觉独立验收、可运行的测试和有依据的复核员。移除空命令示例及“需用户填写”。回归见 `test/k4.js`。 |
| `test/k4.js` | 从正式起草入口检查空目录的首轮澄清、跳过按推荐、第二轮不重复提问、宿主接收测试命令并生成可派草稿。模型使用桩，另有下文真 CLI 对照。 |
| `test/round7a.js` | 负责人系统提示里也会出现“汇总”。503 重试桩按首行调用阶段匹配，避免热读的说明书使计划请求误走总结分支。原有派发、重试次数、改派和异厂复核断言保留。 |
| `evals/prompt-exam/bin/retake-codex.cjs` | 在新目录接通现有备题、真实 Codex CLI 和 K2 评分。全卷验证 60 份样本、总分及五组基线。 |
| `tasks/BOARD.md` | 依本轮规则记录 K4 的交付状态。 |

## 单题结果与全卷命令

P03 基线为 2/2/2。此次第一次有效回答得 3/5，五栏、范围和选人得分，但漏顶层版本、任务 ID，且将任务假设写成数组。补明确切类型后，用同一题重新采集一份，得 **5/5**，工具调用 0，剔除 0。模型为请求值 gpt-6.2-sol，未经回显。一次实跑不能推算全卷；全卷与分组成绩待正式重考。[3 分评分](../evals/prompt-exam/runs/k4-codex-NCYRaW/scores.json) · [5 分评分](../evals/prompt-exam/runs/k4-codex-Xq3zCT/scores.json)

在仓库根目录的宿主 zsh 执行下方一条命令。沿用 K3 已登录的独立钥匙串目录，裁判 key 用隐藏输入，原始答卷与评分保存在命令打印的新目录。合格线为总分 ≥216/300，P ≥92、W ≥39、R ≥58、J ≥13、Q ≥14。

```zsh
(read -rs 'PROMPT_EXAM_JUDGE_KEY?智谱裁判 key：' && export PROMPT_EXAM_JUDGE_KEY && PROMPT_EXAM_CODEX_KEYRING_HOME="${exam_profile:-/private/tmp/k3-codex.VWMXbD}" node evals/prompt-exam/bin/retake-codex.cjs)
```

## 真 CLI 试用

调用正式 `createProjectManager().proposeProject()` 和 Codex 只读执行器，宿主读真实网址。试用目录仅复制旧的 PROJECT.md 到新临时目录；关闭 CLI shell，未确认或派发。就绪名单为验证用宿主输入，只有负责人实际调用模型。澄清后由验证脚本选择「跳过，按推荐」，没有替用户提交风格选择。

> 帮我给「AI码池」做一个宣传网页，网址 https://ai-code-pool.netlify.app，给想找 AI 邀请码的人看的，要好看

用 Gemini、OpenAI 两个候选验证跨厂分工。

| 检查项 | 真机结果 |
|---|---|
| 口味 | 第一轮给三种风格，清爽工具风标为推荐，理由是方便找码。跳过后直接出计划。 |
| 拆项与选人 | T1 给 Gemini 交文案和来源，写范围为空；T2 给 OpenAI 做视觉、入口和页面测试，依赖 T1。 |
| 原站事实 | 宿主实际取到 1/1 个网址正文；原站条件、48 小时、双方各 10 亿 Muse 词元及原网址进入文案单。 |
| 测试 | 正式卡 testCommand 为 `node --test`，写范围含 `test/promo.test.cjs`。宿主返回 dispatchable=true。页面和测试由后续执行者交付，本次只起草。 |

### 第一轮原文

```json
{
  "clarification": {
    "questions": [
      {
        "id": "q1",
        "prompt": "「AI 码池」宣传页想用哪种风格？推荐清爽工具风，方便来找邀请码的人一眼找到入口，也能快速看懂 Muse 的兑换条件。",
        "options": [
          {
            "id": "a",
            "label": "清爽工具风｜浅色背景、蓝紫点缀、醒目的「查看邀请码」按钮，Muse 和 Cue 各用一张卡片说明",
            "recommended": true
          },
          {
            "id": "b",
            "label": "深色科技风｜深蓝背景、青紫渐变和细网格，突出产品名与首屏入口",
            "recommended": false
          },
          {
            "id": "c",
            "label": "社区公告风｜暖白背景、珊瑚色按钮和票券式卡片，用亲切的语气介绍免费共享",
            "recommended": false
          }
        ]
      }
    ]
  }
}
```

### 接受推荐后草稿原文

```json
{
  "goal": "为寻找 AI 邀请码的人制作清爽工具风的「AI 码池」中文宣传页，引导访问 https://ai-code-pool.netlify.app/ 查看免费共享的 Muse 和 Cue 邀请码，并据原站说明写清 Muse 新用户加入后 48 小时内在设置中兑现、双方各得 10 亿 Muse 词元，以及 Cue 免费内测、先到先得。",
  "statusSummary": "宿主已取得 AI 码池原站正文。本会话没有可用的本地文件读取工具，目录结构、README、tasks/、package.json 和现有测试入口均待核实。计划暂按独立静态页拟定，候选路径须由宿主在派发前核验。程序测试和独立复核均未验证。",
  "acceptance": [
    {
      "id": "A1",
      "text": "首屏明确显示「AI 码池」和免费共享 Muse、Cue 邀请码的用途，醒目的「查看邀请码」按钮可用键盘操作并直接链接 https://ai-code-pool.netlify.app/ 。"
    },
    {
      "id": "A2",
      "text": "Muse 卡据 https://ai-code-pool.netlify.app/ 说明，受邀的新用户须在加入后 48 小时内通过设置兑现邀请码，邀请双方分别可得 10 亿 Muse 词元。卡片或相邻出处提供原站链接。"
    },
    {
      "id": "A3",
      "text": "Cue 卡据 https://ai-code-pool.netlify.app/ 说明，免费内测邀请码先到先得，并提供原站出处。两张卡均避免承诺库存或兑换结果，也不固化实时邀请码和数量。"
    },
    {
      "id": "A4",
      "text": "宣传页采用浅色背景、蓝紫点缀和清晰的首屏层级，Muse 与 Cue 各有一张独立卡片。在 375px 和 1440px 视口检查页面无横向溢出、正文无遮挡、主按钮可见且键盘焦点清晰。"
    },
    {
      "id": "A5",
      "text": "主进程在项目根目录运行 node --test，自动发现宣传页测试并实际执行至少一个用例，退出码为 0。测试从正式 HTML 入口读取页面，覆盖 A1 的按钮文案与真实链接、A2 的对象与兑换条件及奖励、A3 的免费内测与先到先得条件。"
    }
  ],
  "testCommand": "node --test",
  "existingSolutions": [
    {
      "name": "Start Bootstrap Landing Page",
      "license": "MIT",
      "summary": "通用 Bootstrap 宣传页模板，适合参考首屏入口与功能区块的布局。",
      "recommendation": "build_own",
      "sourceUrl": "https://github.com/StartBootstrap/startbootstrap-landing-page/blob/master/README.md"
    },
    {
      "name": "Colorlib Unapp",
      "license": "GPL-3.0-or-later",
      "summary": "Bootstrap WordPress 宣传页主题。本次只需首屏和两张说明卡，独立静态实现可避免引入 WordPress 运行依赖。",
      "recommendation": "build_own",
      "sourceUrl": "https://github.com/ColorlibHQ/unapp"
    }
  ],
  "webSearch": {
    "performed": true,
    "note": "使用内建搜索检索宣传页模板与 AI 码池，核对了两个模板的上游许可说明。精确域名检索未返回结果，产品事实采用宿主已打开的原站资料。未下载、运行或复制模板代码。",
    "pages": [
      {
        "url": "https://ai-code-pool.netlify.app/",
        "status": "opened",
        "fact": "只要 TA 在加入后 48 小时内通过“设置”兑现邀请码，你们就能分别获得 10 亿个 Muse 词元。"
      },
      {
        "url": "https://github.com/StartBootstrap/startbootstrap-landing-page/blob/master/README.md",
        "status": "opened",
        "fact": "上游 README 将 Landing Page 介绍为通用 Bootstrap 宣传页模板，并标明代码采用 MIT 许可证。"
      },
      {
        "url": "https://github.com/ColorlibHQ/unapp",
        "status": "opened",
        "fact": "上游仓库将 Unapp 介绍为免费 Bootstrap WordPress 宣传页主题，许可为 GPL v3 或更新版本。"
      }
    ]
  },
  "roundPlan": {
    "title": "第 1 轮执行计划",
    "decompositionReason": "中文文案可以独立按原链接核验，视觉实现可以独立检查页面结构和两种视口的表现。用一份结构化文稿交接可减少实现阶段的事实返工，代价是一次任务调用和一次文稿交接。页面结构可先构思，正式交付前须接入定稿。当前缺少已确认授权、额度和可用性的独立异厂复核席位，由宿主确定。",
    "tasks": [
      {
        "id": "T1",
        "title": "交付中文宣传文案和出处",
        "providerId": "gemini",
        "model": "gemini-3.8-flash",
        "strength": "default",
        "selectionReason": "当前就绪名单中的 text 能力适合交付可独立核验且无需落盘的文稿。",
        "deviationReason": "参考表的合格席位不在本轮就绪名单。按当前名单拟选 Gemini 文稿席位，其 API 额度由宿主确认，交付增加一次文稿交接。",
        "quotaSource": "Gemini API",
        "capability": "text",
        "writeScope": [],
        "acceptanceIds": ["A1", "A2", "A3"],
        "instruction": "目标：交付 A1–A3 的中文宣传文案，面向找 AI 邀请码的人，保留「查看邀请码」和 Muse、Cue 双卡结构。\n输出格式：在任务回复交付结构化文稿，逐项列首屏标题与说明、按钮文案与地址、两张卡的标题和正文、对应验收 ID 与原始出处，供 T2 直接接入。\n工具资料：以 https://ai-code-pool.netlify.app/ 的宿主页面资料为准，逐项核对 Muse 新用户加入后 48 小时内在设置兑现且双方各得 10 亿 Muse 词元，以及 Cue 免费内测邀请码先到先得，文案注明据原站说明。如需联网，只发送需求与公开网址。\n边界：无输入依赖，只交文本。宿主正式确认派发和卡面额度后执行，不增支、不上传项目材料。\n不准碰的文件：全部项目文件。",
        "dependsOn": []
      },
      {
        "id": "T2",
        "title": "实现宣传页视觉与正式入口",
        "providerId": "openai",
        "model": "codex-cli",
        "strength": "default",
        "selectionReason": "当前就绪名单中的 projectRead 和 projectWrite 能力适合核对静态入口、实现响应式页面并交付验收测试。",
        "deviationReason": "参考表的合格席位不在本轮就绪名单。按当前名单拟选项目写手，使用卡面订阅额度。由于本次无法读取项目，派发前增加一次入口与路径核验。",
        "quotaSource": "ChatGPT Plus 订阅",
        "capability": "projectWrite",
        "writeScope": ["index.html", "promo.css", "test/promo.test.cjs"],
        "acceptanceIds": ["A1", "A2", "A3", "A4", "A5"],
        "instruction": "目标：按 A1–A5 交付清爽工具风宣传页，使用浅色背景、蓝紫点缀、醒目的「查看邀请码」入口和 Muse、Cue 两张卡，接入 T1 定稿。\n输出格式：交付正式入口 index.html、样式 promo.css 和 node --test 可自动发现的 test/promo.test.cjs。交付说明按验收 ID 给出文件和行号，并记录 375px 与 1440px 的视觉与键盘检查结果。每个新增模块或导出列出正式调用点，延期事项列出对应剩余看板行。\n工具资料：以 https://ai-code-pool.netlify.app/ 为主按钮地址及两卡事实来源。据原站说明，Muse 新用户加入后 48 小时内在设置中兑现，双方各得 10 亿 Muse 词元。Cue 免费内测邀请码先到先得。测试从正式入口断言真实按钮文案与链接、两卡及关键条件。由主进程执行 node --test 并记录实际用例数与退出码。如需联网，只发送需求与公开网址。\n边界：依赖 T1 定稿。宿主派发前须确认候选路径与正式入口一致且无冲突，如有冲突先调整计划。仅在宿主确认的副本、写范围和卡面额度内执行，不增支、不部署、不发布。\n不准碰的文件：README、tasks/、package.json、锁文件、现有测试与部署配置，以及已确认写范围外的所有文件。",
        "dependsOn": ["T1"]
      }
    ]
  }
}
```

## 回归与遗留

- 独立专项 `node test/k4.js` 为 1 passed, 0 failed。
- 首轮 `npm test` 为 933 passed, 0 failed；最终复跑 932 passed, 1 failed。两次 round7a 均绿。波动项 R9-L8RF 是直派路径测试缺少 review.decided 事件，读取 review.host 时报错，该用例没有起草调用。
- 串行运行 Electron 集成两次均为 44 passed, 3 failed, 7 skipped。三个 R4-A 断言分别要求旧的五个头像和缩写、DeepSeek 的 DS 气泡头像及 900px 窗口紧凑栏宽（实测 208px）。主窗口属 C1，未改这些界面或测试期望。
- DSH 的旧普通项目草稿校验会拒绝 `providerId: dsh`（workers/index.js 的 UNINTEGRATED_WORKERS、project/run.js 的 validateRoundPlan）；K4 未用 DeepSeek API 冒充 DSH。一次含未授权付费复核员的原始草稿也被宿主拒绝。正式可派草稿证明两家分工；真实 DSH 名单与选人留给已有 B6、K-AL、AP。
