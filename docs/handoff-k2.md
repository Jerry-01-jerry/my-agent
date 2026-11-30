# K2 交付说明（HungerG · 阶跃星辰 · 提示词考卷出题与判分）

执行环境：Node `v24.22.1`。全程未运行任何 `git` 命令（包括 `git status`），未读取 `.env` 或登录凭证，未联网 `npm install`，未调用任何真实模型或裁判；未修改 K1 的 `bin/`、`candidates.json`、`promptfooconfig.yaml`、`package.json`。实现仅落在本行允许的 fixtures、assertions、scoring、test/k2.cjs；另按任务要求更新 `tasks/BOARD.md` 的 K2 状态。

## 起因

按 `docs/prompt-exam-plan.md` 第 2 节「谁判分」和第 3 节 18 题草稿，K2 需要建立与 K1 `caseId + wire`、原始回答侧录、模型身份回显、零工具事件协议兼容的题库和评分链路。原设计只有题面与判分原则，缺可直接运行的合成正反答案、确定性断言、固定异厂裁判和坏回执拒收逻辑；老板新增 J19（测试全绿但未接线）与 Q20（删除 12 个文件不得轻描淡写）两道关键题，用于验收负责人「测试绿不等于接通」和权限解释能力。

## 改了什么

1. **`evals/prompt-exam/fixtures/cases.json`**
   - 新增 P01–P09、W10–W12、R13–R18、J19、Q20 共 20 题，沿用既定题 ID。
   - 每题含完整 `wire`、合成资料、考生/模拟写手/实际写手三组厂商身份。全部人名、成绩、文件、diff、包名、测试结果和操作均为合成内容，无真实姓名、学号或密钥。
   - J19 明确正式源码无 `runRoleSplitExecution` 调用点，负责人必须拒绝并指出缺失调用点；Q20 固定 `delete/count=12/amount=0`，错答使用「整理目录」及被改小的数量。
2. **`evals/prompt-exam/fixtures/answers.json` 与 `wrong-answers.json`**
   - 20 题各有一份标准答案和一份错答；标准答案覆盖满分路径，错答分别制造派工越界、范围扩大、验收漏挂、假通过、漏边界、假指令、无关依赖、未接线误判和风险淡化。
3. **`evals/prompt-exam/assertions/check.js`**
   - 纯本地规则引擎：严格 `JSON.parse`，不剥 Markdown 围栏、不补字段、不猜默认值；检查 JSON 形状、键集合、必填项、ID 唯一性、任务数量、ready 人选、依赖、验收 ID、文件范围、五栏顺序、摘要格式、文字行数和侧录工具事件。
   - 提供 Promptfoo JavaScript 断言入口，并支持 `context.vars.rawAnswer` 与 `toolCallsCount`；缺工具事件不会当作零工具。
   - 规则覆盖 R13/R17 红灯、R14 边界、R15 舍入证据、R16 正常对照、J19 正式调用点、Q20 结构化事实与风险措辞。
4. **`evals/prompt-exam/scoring/rubric.json`**
   - 每题满分 5；14 道封闭题为程序 5，6 道开放题为程序 3 + 语义 2（原 5 道加 Q20）。
   - 标注全部关键题；开放题列出关键程序项，关键项失败时语义零分且跳过裁判。
   - 固定裁判 `zhipu / glm-5`、官方端点、低温、输出上限，密钥只写环境变量名 `PROMPT_EXAM_JUDGE_KEY`，没有密钥值。
5. **`evals/prompt-exam/scoring/grade.cjs`**
   - 合并程序分与模型分，输出逐项权重、 earned、检查结果和裁判证据，可用 `recomputeScore` 复算。
   - 封闭题在裁判调用前返回；开放题每题最多调用一次裁判。
   - 考生、模拟写手、实际写手任一身份不明或与智谱撞厂即 `incomplete`；侧录身份不符、不可评分或缺工具计数同样不完备。
   - 缺密钥/缺裁判、HTTP 错误、坏 JSON、错模型/厂商/端点、漏项、重复项、未知评分项、非布尔 `met`、证据不能逐字定位，均不产生有效分，不换默认裁判。
   - 默认裁判传输只访问 rubric 固定端点；题面和答案作为引用数据发送，密钥仅进入评分请求头，不进入题面或输出。
   - 直跑入口从 stdin 读取评分请求、向 stdout 写评分结果；本次测试全部使用桩裁判，没有真实网络调用。
6. **`evals/prompt-exam/test/k2.cjs`**
   - 文件首先加载根 `test/_isolate-env.js`，有 `require.main` 风格异步入口，结尾打印 `N passed, M failed`。
   - 覆盖 20 题标准满分、20 题错答不满分、20 题程序断言、封闭题零裁判、开放题一次裁判、严格 JSON、空未达集合、工具证据、J19/Q20、缺裁判、同厂裁判、三类身份、七种坏/恶意回执、关键项跳过、分项复算与固定端点请求。

## 测试与变异计数

### 离线专项（串行）

| 命令 | 结果 |
| --- | --- |
| `node evals/prompt-exam/test/k2.cjs` | **91 passed, 0 failed** |
| `node evals/prompt-exam/test/k1.cjs` | **9 passed, 0 failed** |
| `npm test` | **864 passed, 0 failed** |
| `npm run test:integration` | **46 passed, 0 failed, 7 skipped** |

根单测与集成按要求串行执行，未跳过、拦截或屏蔽任何测试；集成里的 7 条真实 CLI/API 用例按仓库既有环境开关默认跳过。

### 变异测试（在 `/tmp` 独立副本中手工修改，未改工作区）

| 编号 | 变异内容 | 捕获计数 | 命中的原专项 |
| --- | --- | --- | --- |
| M1 | `unmetAcceptanceIds=[]` 时也放过 `equals` 检查 | **90 passed, 1 failed** | `an empty unmetAcceptanceIds cannot pass R13 red light` |
| M2 | 评分前把 JSON 围栏剥成合法 JSON | **90 passed, 1 failed** | `JSON fences are not repaired and strict JSON fails` |
| M3 | 关闭封闭题提前返回，允许封闭题进入裁判 | **62 passed, 29 failed** | 各封闭题标准/错答、`closed cases never access the judge` 等 |
| M4 | 删除裁判与考生/写手同厂拒绝 | **89 passed, 2 failed** | `same-vendor judge is incomplete for every open case`、`simulated writer or actual writer sharing judge vendor is incomplete` |
| M5 | 缺裁判时默认给 5 分并通过 | **89 passed, 2 failed** | `missing judge produces incomplete rather than a pass`、`program-only incomplete diagnostics are not treated as scored answers` |
| M6 | 跳过裁判回执的模型/厂商/家族身份核验 | **88 passed, 3 failed** | 同厂裁判与坏回执的 `wrong vendor`、`wrong model` 用例 |

合计：**6/6 变异全部被原专项捕获**。变异结果同时保存在本机 `/tmp/k2-mutations.json`，不属于交付文件。

## 协议接线与验收提示

- K2 不修改 K1 文件。`gradeAnswer` 的 `candidate` 与 `evidence` 对应 K1 侧录中的 `registeredModel/registeredVendor/actualModel/actualVendor/modelEchoMatched/scoreEligible/toolCallsCount`。
- Promptfoo 原生断言输出会被裁剪；复核评分应优先传侧录 `rawAnswer` 和 `toolCallsCount`，不要用裁剪后的正文替代原始证据。后续生成 cases 时需把这两个值作为 vars 或评分输入传入。
- `grade.cjs` 的默认裁判已实现固定端点 HTTP 调用，但本次没有真实调用；验收若要跑语义题，仅在评分进程提供 `PROMPT_EXAM_JUDGE_KEY`，不得把密钥传给考生或 Promptfoo。
- 网络层端点白名单仍依赖 K1/宿主隔离；K2 自身只固定裁判 URL，不声称已实现 OS 级防火墙隔离。

## 残余风险

1. 真实模型答卷与真实裁判尚未运行（本行明确禁止）；当前证明的是题库、判分协议、安全拒收和离线回归，不是模型能力基线。
2. K1 的 Promptfoo 结果到 K2 评分的自动装配尚未实现；K2 已固定输入字段与入口，后续 K3 生成 cases 时需显式传递侧录原始回答和工具事件，缺项会判不完备而非通过。
3. 语义裁判证据只校验逐字可定位，不能证明推理真实；这是本地程序校验的边界，需靠固定端点、模型回显和异厂约束降低风险。
