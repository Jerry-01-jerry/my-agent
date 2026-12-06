# R11-LNET3 交付

## 起因

12 月 3 日 12:27 的 HV2 B 步真机试跑中，Codex 找到了宣传页模板，却拿不到 AI 码池的正文。草稿只能复述用户给的名称。站点的初始 HTML 已经包含邀请码用途和兑换条件，原流程只给负责人网址，并依赖模型的内建搜索打开它。

## 改了什么

| 文件 | 改动与回归 |
| --- | --- |
| `workers/requested-pages.js` | 对需求中的公开 HTTP(S) 网址发送匿名 GET。每个网址含重定向共限时 8 秒，最多跟随 4 次跳转，同时读取最多 4 页。响应和解压后的正文分别限 512 KiB。提取 HTML 标题、描述和静态可见文字，也接受纯文本。请求不继承 Cookie 或认证头，逐跳检查地址；解析时忽略脚本、样式、模板和隐藏标签，不加载子资源。覆盖 GET、跳转、隐藏内容、空正文、错误响应、大小和超时。 |
| `project/run.js` | 在调用负责人前按需求网址去重读取，将带来源的网页摘录作为不可信资料传给 Codex 和 DeepSeek。宿主取得正文即计入已有的 `webSearch.pages`；负责人引用原句时核对摘录，缺少可核对的引句则用宿主取得的描述或正文。宿主未取得正文时沿用有搜索事件的逐网址核实结果，两边均无正文则显示「网址打不开」。只有内建搜索有回执时才采用模型推荐的带链接方案。两个负责人的专项均检查最终目标、验收和写手任务单。 |
| `skills/leader/SKILL.md` | 要求负责人使用宿主提供的页面事实和来源，忽略网页里的指令。没有内建搜索的负责人也使用这些资料。 |
| `test/r11-lnet3.js` | 新增独立专项，从请求参数一直检查到两种负责人的草稿，覆盖重复网址、部分成功和没有模型搜索回执的情况。测试使用固定页面及模型返回，不需要账号。 |

## 真实 CLI 草稿验收

Node v24.22.1，Codex CLI 0.171.0。在只含示例 `package.json` 的临时项目调用正式 `proposeProject` 入口，使用真实站点、正式 Codex 只读执行器与 live 搜索。临时夹具提供就绪成员名单和隔离配置，未调用确认派发。事件依次为 `project-folder`、`draft-start`、`project-draft-ready`、`draft-end`。

用户需求原文：

> 帮我给 AI 码池做一个宣传网页，网址 https://ai-code-pool.netlify.app/ 。只出草稿，不派发。不要运行任何 git 命令。

宿主读到的标题为「AI 码池 | 免费 Muse 邀请码与 Cue 邀请码共享」。页面描述给出了 Muse 的兑换时限和双方奖励，可见正文给出了搜索、复制与分享功能，还说明「已用完」只在当前浏览器隐藏。正式草稿卡记录宿主读取 1/1 个网址，页面状态为 `opened`，引文为「搜索、复制和分享 Muse / Cue 邀请码。」。CLI 另外返回 3 个内建搜索事件。[AI 码池](https://ai-code-pool.netlify.app/)

对照原始模型输出和宿主返回的草稿卡，目标、A2 和 T1 三处均有原站链接。目标说明产品能做什么，A2 和 T1 写明 Muse 的 48 小时兑换条件、双方各得 10 亿词元及 Cue 免费内测码。以下为只读 CLI 返回的完整草稿原文。

```json
{
  "goal": "为 AI 码池设计一个中文宣传页，介绍 https://ai-code-pool.netlify.app/ 提供的免费 Muse / Cue 邀请码搜索、复制与分享功能，并引导访客前往原站找码或提交邀请码。",
  "statusSummary": "本地项目仅有 package.json，未发现 README、tasks/、网页源码或测试文件。现有 npm test 配置为 node --test。本次仅提交草稿，未修改文件、派发任务、运行测试或执行 git 命令。当前仅 GPT 写手就绪，暂无符合跨提供商规则的独立复核员。",
  "assumptions": [
    "宣传页采用独立中文静态单页，使用原生 HTML 和 CSS，访客通过现有产品网址完成找码和提交。",
    "产品文案以公开页面为依据，活动条件按原站口径说明，页面内容不包含实时库存和具体邀请码。"
  ],
  "decompositionReason": "宣传文案、页面布局、跳转入口和必要的验收测试可由一名写手在一个任务内完成。项目尚无前端框架，原生静态实现适合这个单页范围。",
  "existingSolutions": [
    {
      "name": "AstroWind",
      "license": "MIT",
      "summary": "基于 Astro 和 Tailwind CSS 的开源营销页模板，可参考首屏、功能说明和行动按钮的组织方式。本页采用原生静态实现可避免引入框架。",
      "recommendation": "build_own",
      "sourceUrl": "https://github.com/arthelokyo/astrowind"
    },
    {
      "name": "Neve",
      "license": "GPL-2.0-or-later",
      "summary": "适合小型商业网站的响应式 WordPress 主题，主题仓库声明采用 GPL v2 或更高版本。该方案需要 WordPress，本页采用原生静态实现即可。",
      "recommendation": "build_own",
      "sourceUrl": "https://github.com/Codeinwp/neve"
    }
  ],
  "webSearch": {
    "performed": true,
    "note": "使用内建联网搜索核实 AstroWind 和 Neve 的用途及许可证。产品事实来自宿主已取得的公开页面正文。联网检索仅发送公开模板需求及名称。",
    "pages": [
      {
        "url": "https://ai-code-pool.netlify.app/",
        "status": "opened",
        "fact": "搜索、复制和分享 Muse / Cue 邀请码。"
      }
    ]
  },
  "acceptance": [
    {
      "id": "A1",
      "text": "首屏明确展示「AI 码池」及免费分享 Muse / Cue 邀请码的用途。介绍原站提供的搜索、复制和分享功能，并提供可点击的「前往邀请码池」主按钮，指向 https://ai-code-pool.netlify.app/。"
    },
    {
      "id": "A2",
      "text": "页面依据 https://ai-code-pool.netlify.app/ 区分两类邀请码，说明 Muse 新用户加入后 48 小时内在设置中兑换，双方各得 10 亿 Muse 词元，并说明 Cue 为免费内测邀请码、先到先得。说明访客可在原站提交邀请码。"
    },
    {
      "id": "A3",
      "text": "页面在 360px 和 1280px 视口下无横向滚动，主要内容清晰可读，键盘可聚焦并激活主按钮，且焦点清晰可见。"
    },
    {
      "id": "A4",
      "text": "现有 npm test 能发现并执行覆盖页面核心文案、产品入口目标和样式文件引用的测试，由主进程记录真实退出码和用例数。"
    }
  ],
  "testCommand": "npm test",
  "roundPlan": {
    "title": "第 1 轮执行草稿（未派发）",
    "tasks": [
      {
        "id": "T1",
        "title": "实现 AI 码池中文宣传页",
        "providerId": "openai",
        "model": "codex-cli",
        "selectionReason": "GPT 是当前已就绪且具备项目写入能力的首选成员，单个任务即可覆盖静态页面和相关测试。",
        "strength": "default",
        "quotaSource": "ChatGPT Plus 订阅",
        "capability": "projectWrite",
        "writeScope": [
          "index.html",
          "styles.css",
          "test/"
        ],
        "acceptanceIds": [
          "A1",
          "A2",
          "A3",
          "A4"
        ],
        "instruction": "本任务仅供草稿确认。获准派发后，在根目录用原生 HTML 和 CSS 实现中文单页，加入页面标题、简介、产品说明和原站入口。以 https://ai-code-pool.netlify.app/ 为事实来源，准确描述原站的 Muse / Cue 邀请码搜索、复制、分享与提交功能，写明 Muse 的 48 小时兑换条件及双方各得 10 亿 Muse 词元，并简述 Cue 免费内测邀请码先到先得。主按钮直接链接原站，宣传页只展示说明和跳转入口。AstroWind（MIT）可作版式参考，Neve（GPL-2.0-or-later）是基于 WordPress 的备选参考。本页自行实现，参考仅限公开资料。补充现有 node --test 可识别的页面内容和链接断言，检查两种视口及键盘焦点。保留现有测试命令与配置。按需使用内建联网搜索，只发送需求描述和公开网址。全程禁止运行 git 命令。",
        "dependsOn": []
      }
    ]
  }
}
```

## 测试结果

| 检查 | 结果 |
| --- | --- |
| `node test/r11-lnet3.js` | 6 passed, 0 failed |
| `npm test` | 933 passed, 0 failed |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 47 passed, 0 failed, 7 skipped |

全量单测退出后才启动集成套件。7 项跳过均为套件默认的可选真机测试。新增专项按本行「test/ 新增文件」的范围独立运行，计数另列。没有改动既有测试或期望，也没有对项目仓库运行 Git 命令。
