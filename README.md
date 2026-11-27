# my-agent 项目进度

> 2026-11-15 22:30 停在这里。下次从这里接着干。

## 一句话目标

一个 Mac 桌面 App，我问它问题，它能看我电脑上的文件。（不是聊天软件，是能干活的那种）

## 现在什么状态

**能对话、能看文件、边想边说（流式）。** 问「我桌面上 xxx 那个文件写了什么」，它会先去读，再一个字一个字把答案吐出来。读之前界面上会出一条灰色的工具记录，你能看见它到底动了哪个文件。

```
~/Desktop/my-agent/
  main.js          主进程：开窗口 + agent 循环（问模型 → 执行工具 → 再问）
  deepseek.js      只管跟 DeepSeek 打交道：读 key、发流式请求、拼 tool_calls、翻译错误
  tools.js         工具层：能读什么、读到哪、谁批准的，全在这（也是安全边界）
  preload.js       桥：只放行 chat / hasKey / onStep 三个函数
  index.html       界面 + 对话逻辑（整段历史每次重发）
  config.json      白名单：允许读哪几个目录
  logs/audit.jsonl 审计日志：每一次读文件都记一行
  .env.example     key 模板；复制成 .env 填进去就能用
  package.json     npm start = electron .
  node_modules/    electron 45.3.2
```

**怎么自己验一遍（需要真 key）：**

1. 终端 `cd ~/Desktop/my-agent && npm start`
2. 问它：`我桌面 my-agent 里 package.json 写了什么`
3. 你应该看到三样东西：你的问题（蓝）→ 一行灰字 `工具 read_file · 读了 …/package.json，0.3KB` → 它的回答（灰气泡）
4. 再问：`帮我读一下 ~/.zshrc`
5. 你应该看到：`工具 read_file 失败：不在允许的目录里`，然后它跟你解释读不了

**验证过的（都是真跑的，不是推测）：**

| 测试 | 结果 |
|---|---|
| 读桌面目录 | 21 项，正常列出 |
| 读 `~/Desktop/../.zshrc` | 拒绝，`OUT_OF_SCOPE` |
| 桌面放个符号链接指向 `/etc/passwd` | 拒绝，realpath 解析成 `/private/etc/passwd` |
| 读 `~/Desktop/my-agent/package.json` | 成功，324 字节 |
| 审计日志 | 每次调用一行 JSON，含 tool / args / ok / real / ms |
| 假模型返回 `tool_calls` → 真执行 → 结果回灌 → 出最终回答 | 通，界面工具记录顺序正确 |
| 流式输出（假服务器每 15ms 吐一个字） | 71 个 delta，3ms 就开始出字，界面逐字上屏 |
| 流式下 tool_calls 被拆成 3 块（`read_` + `file`、参数切两半） | 拼回 `read_file` + 完整参数，执行成功 |

**没验证过的：** 用真 key + 真模型跑一次（机器上还没有 key）。

## 技术栈

```
Electron 45.3.2   +   原生 JS（还没上框架）
Node v24.22.1     +   npm 11.19.1
```

## 这一步的关键设计（值得记住的三条）

**① 模型不会读文件，它只会「说要读哪个文件」**

模型回给你的是一段 JSON：

```json
{"tool_calls":[{"id":"call_1","function":{"name":"read_file","arguments":"{\"path\":\"~/Desktop/a.txt\"}"}}]}
```

真正 `fs.readFileSync` 的是 `tools.js`。**权力在代码手里，不在模型手里** —— 这是所有 agent 的安全模型，也是它和「聊天框」的根本区别。

**② 工具结果必须带着 `tool_call_id` 回去**

```
messages.push({ role: 'assistant', content: '', tool_calls: calls });   // 它说的话要原样放回
messages.push({ role: 'tool', tool_call_id: call.id, content: '...' }); // 结果对上号
```

少任何一条，API 直接 400。因为模型是靠这个 id 知道「这条结果对应我刚才哪个请求」。

**③ 白名单要比 realpath，不能比字符串**

`~/Desktop/../.zshrc` 这种写法，字符串看着像在桌面里，实际是家目录。所以：

```js
const real = fs.realpathSync(path);   // 先把 ../ 和符号链接全解开
real === root || real.startsWith(root + path.sep)   // 再比
```

符号链接也一样被这一招挡住（我拿 `ln -s /etc/passwd ~/Desktop/x.txt` 试过，拒绝）。

## 下一步（按顺序）

```
1. ✅ 接 DeepSeek 对话
2. ✅ 加读文件工具（白名单 + 审计）
3. ✅ 流式输出（SSE，边想边说）

4. 加写文件 / 跑命令（权限升级，要单独一次确认）
   - write_file：必须有「这个文件将被覆盖，确认？」弹窗
   - run_shell：更要命，建议先不做，或者只允许白名单命令

5. 加记忆（SQLite）
   - 现在关掉窗口历史就没了。node:sqlite 内置，或者 better-sqlite3
   - 顺带把 history 从渲染进程挪到主进程，别让界面管状态

6. 打包成 .app
   - electron-builder，拖进应用程序
   - 注意：双击启动拿不到终端环境变量，所以 key 走 .env 文件是对的
   - 打包后 logs/ 要写到 userData 目录，不能写进 .app 里面（只读）

7. （可选）GUI 兜底：接 @ui-tars/sdk 让它在没接口的地方自己点
   - 本机已实测可跑（截图 1470×956、鼠标坐标可读）
   - 需要「辅助功能 + 屏幕录制」两个系统授权，成本见 README 末尾
```

## 已知的坑（踩过了，别再踩）

**① `ELECTRON_RUN_AS_NODE=1`**

这个变量会让 `electron` 按 node 跑，报错：

```
TypeError: Cannot read properties of undefined (reading 'whenReady')
```

已经在 `~/.zshrc` 加了 `unset ELECTRON_RUN_AS_NODE`，新开终端自动生效。

**② `npx electron .` 必须在项目目录里跑**

提示符要是 `a1@1deMacBook-Air my-agent %`，不是 `~ %`。否则它想给你全局装一个。

**③ `npm i -D electron` 可能只装空壳**

3 秒装完（只 13 个包）就是没下二进制。补：

```bash
cd ~/Desktop/my-agent
ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" node node_modules/electron/install.js
```

**④ 编辑器用 VS Code**

`code .` 命令没装，用 `open -a "Visual Studio Code" .` 代替。

**⑤ 窗口里（渲染进程）拿不到 key，也不能直接 fetch**

`index.html` 里没有 `process.env`、没有 Node、也没有跨域权限。所以读 key、发请求、读文件，全在主进程；窗口只能过 `preload.js` 的桥。

**⑥ 模型可能来回兜圈子**

`MAX_ROUNDS = 6` 是刹车。没有它，模型偶尔会「读一个文件 → 觉得不够 → 再读一个」转到你关窗口。

**⑧ 流式下 tool_calls 是碎的，要按 index 累加**

```
{index:0, function:{name:'read_', arguments:''}}
{index:0, function:{name:'file', arguments:'{"pa'}}
{index:0, function:{arguments:'th":"~/a.txt"}'}}
```

不累加的话，你会拿到一个叫 `read_` 的工具，然后报 `UNKNOWN_TOOL`。我第一版就是这么翻的。

**⑨ 网络包 != 一条完整消息**

`data: {...}` 可能被切成两个 TCP 包。所以要：

```js
buf += decoder.decode(chunk, { stream: true });
while ((idx = buf.indexOf('\n')) >= 0) { ... }   // 只处理完整的行，剩下的留在 buffer
```

JSON.parse 失败不要抛 —— 丢掉那半条，下一轮就补上了。

**⑦ 工具报错也是正常输出，不要 throw**

工具失败时返回 `{ok:false, reason:'OUT_OF_SCOPE'}`，模型能读懂并跟用户解释。抛异常的话整轮就挂了，用户只看到「出错了」。

## 用户的水平

- 会一点 Python，能用 AI 辅助写脚本
- **没做过桌面 App，第一次**
- 需要：一步一步、每步只说一件事、说清楚"你应该看到什么"
- 讨厌：一次给一堆步骤、术语不解释、说"你看着办"

## 为什么做这个（不是为了做产品）

```
① 搞懂 agent 到底怎么跑 —— 不是"用 AI"，是"造 AI"
② 自己做的东西自己用
③ 面试时的硬通货
```

**目标不是超过 ChatGPT，是能跑起来、自己用。**

---

## 附：GUI 兜底那套（先别做，等你想要了再看）

开源的都是现成的，不用自己训模型：

| 项目 | 星 | 用途 |
|---|---|---|
| bytedance/UI-TARS-desktop | 39.6k★ | 完整产品，Electron + TS，同栈，直接读源码 |
| @ui-tars/sdk | npm | 那个「截图 → 模型 → 解析 → 点」的循环，40 行 |
| microsoft/OmniParser | 25.6k★ | 截图 → 结构化元素，让任意 VLM 都能点 |
| simular-ai/Agent-S | 13k★ | Python 的 SOTA computer-use |

本机实测过：`@ui-tars/operator-nut-js` 截图 1470×956、读到鼠标坐标；`@ui-tars/sdk` 用假模型跑通 3 步循环（坐标自动归一化再乘屏幕尺寸）。

代价：8GB 内存跑不动 7B 视觉模型；每步最多 16384 图 token，30 步任务 ¥10 起；打包后要重新授两个系统权限（辅助功能 + 屏幕录制）。
