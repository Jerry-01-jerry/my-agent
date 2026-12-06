# B6 交付说明：外部软件检测与统一登记 + 千问（阿里云百炼）Provider

## 老板终端真跑命令（宿主环境运行，输出写 `docs/real-run-b6.log`）

> 沙箱无外网/无本机 CLI 登录态，真跑请在宿主终端直接执行下面一条命令（只读探测本机已装外部软件 + 用 Codex 外部写手对临时空文件夹做「显示今天日期的网页」，不碰项目目录，结果写入 `docs/real-run-b6.log`）：

```bash
cd ~/Desktop/my-agent && node -e "
const fs = require('fs'), os = require('os'), path = require('path');
const ext = require('./ipc/external');
(async () => {
  const det = await ext.detectExternalSoftware({ probeLogin: true });
  const lines = ['# B6 宿主真跑日志', '时间: ' + new Date().toISOString(), 'Node: ' + process.version, '', '## 1. 本机外部软件检测表', '| ID | 名称 | 状态 | 已安装 | 可用性 | 说明 |', '|---|---|---|---|---|---|'];
  for (const it of det.items) {
    lines.push('| ' + [it.id, it.label, it.statusLabel, it.detected.installed ? '是' : '否', it.detected.availability, it.detected.detail].join(' | ') + ' |');
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-b6-codex-'));
  const mgr = ext.createExternalSoftwareManager({ settingsPath: path.join(tmpDir, '.ext-settings.json') });
  mgr.toggleSoftware({ id: 'codex', enabled: true });
  const runRes = await mgr.runExternalMemberRole('codex', 'writer', {
    workDir: tmpDir,
    prompt: '在当前空文件夹创建一个 index.html，使用纯 HTML+JS 显示今天日期，并简短说明生成了什么文件。'
  });
  const created = fs.readdirSync(tmpDir).filter(f => !f.startsWith('.'));
  lines.push('', '## 2. Codex 外部写手空文件夹真跑', '目录: ' + tmpDir, '结果: ' + (runRes.ok ? 'OK' : 'FAIL (' + runRes.error + ')'), '生成文件: ' + (created.join(', ') || '(无)'), '输出摘要:', String(runRes.content || runRes.reason || '').slice(0, 800));
  const out = lines.join('\n') + '\n';
  fs.writeFileSync('docs/real-run-b6.log', out, 'utf8');
  console.log(out);
})();
"
```

---

## 起因
第十三阶段 `B6`（16:20 从线 B 移交线 D，不等 B4；仅新建 `ipc/external.js`、`ipc/external-catalog.json`、`providers/qwen.js`、`test/b6-external-qwen.js` 并在 `providers/index.js` 增量注册 `qwen`，不改 `workers/api-writer.js` 与 `cli/`）需要落成「外部软件能接的接、不能的说官方不支持」以及阿里云百炼千问 API 接入：
1. 开 App 时只读探测本机外部软件与桌面 App，按条款清晰标出「可接 / 可接（官方未明确允许）/ 可选，用 DeepSeek key / 暂未接入 / 官方不支持」与一句人话原因、条款出处；
2. 开关默认关闭，Qoder / CodeBuddy 首次开启须弹一次确认卡；打开后以「外部」标签进入与 API 成员一视同仁的统一成员名单；
3. 运行时外部软件报错或额度用尽，立刻标「暂不可用」并换回内置写手，不重试不调试；
4. 新增阿里云百炼千问（`providers/qwen.js`），支持工具调用与模型回显，明确拒绝百炼 Coding Plan key/端点。

## 改了什么

### 1. 状态表数据文件（`ipc/external-catalog.json`）
- 新建纯 JSON 状态表（以后条款变更只改本文件，无需改代码），共覆盖 16 项外部软件/套餐/桌面 App：
  - **可接（`supported`）**：`codex`、`copilot`、`qwen-code`（仅百炼普通按量 API key）。
  - **可接（官方未明确允许）（`caution`，`requiresConsent: true`）**：`qoder`、`codebuddy`，附完整风险确认文案（含账号风险及 Qoder 云端建索引提示）。
  - **可选，用 DeepSeek key（`optional_key`）**：`dsh`。
  - **暂未接入（`unintegrated`）**：`claude-code`（仅检测 `claude` 二进制）。
  - **官方不支持（`unsupported`）**：`kiro`、`kimi-code`、`glm-coding-plan`、`tencent-coding-plan`、`bailian-coding-plan`、`gemini-cli`，以及无官方程序接口的桌面聊天 App（`doubao-desktop`、`qwen-desktop`、`qingyan-desktop`，均提示「可以贴这家的 key」、绝不逆向网页/界面）。
- 每项均写明 `reason`、`termsReference`（条款出处）、`hint` 与四角色支持表 `roles.{leader,writer,tester,reviewer}`（不支持的角色标 `supported: false` 并附原因）。

### 2. 外部软件只读探测、开关与统一成员 IPC（`ipc/external.js`）
- 只读探测 `detectExternalSoftware()`：直接 `require` 复用 `providers/openai.js`（`findCodexBinary`/`loginStatus`）、`workers/copilot.js`、`workers/qoder.js`、`workers/codebuddy.js`、`workers/dsh.js`、`workers/cli-review-common.js`（`findCliBinary`）及 macOS `/Applications/*.app` 存在性检查；不启动对方会话、不读对方凭据文件、不读 `.env`。
- 管理器 `createExternalSoftwareManager()`：
  - 开关与确认记录原子持久化到 `~/.my-agent/external-software.json`（`0o600`），默认全部关闭；
  - `unsupported` / `unintegrated` 禁止开启；`qoder` / `codebuddy` 首次开启必须传 `consentAccepted: true`，否则返回 `needsConsent: true` 触发一次确认卡；
  - `listUnifiedExternalMembers()` 返回与 API 成员同构的统一外部成员列表（带 `source: 'external'`、`badge: '外部'`、`roles`、`runRole`），供线 A `K-AL`/`AP` 统一读取；
  - `runExternalMemberRole()` 复用现有复核适配器，并用 `-p` 非交互模式补齐 Copilot / CodeBuddy / Qoder / Qwen Code 等缺少的角色（写手/测试员限私有副本 `workDir`，负责人/复核员强制空临时目录只读）；
  - 任何运行时失败/鉴权失效/额度用尽均**不重试**，立刻调用 `markUnavailable()` 移出可用名单并返回 `{ ok: false, markedUnavailable: true, fallbackToBuiltinWriter: true, reason }`。
- `register(ipcMain, opts)` 注册 5 个 IPC 通道：`external:list`、`external:detect`、`external:toggle`、`external:members`、`external:reset-unavailable`。

### 3. 千问（阿里云百炼）Provider（`providers/qwen.js`、`providers/index.js`）
- 新建 `providers/qwen.js`：走公共 `chatCompletions()`（OpenAI 兼容端点 `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`，支持 `QWEN_API_KEY` 兼容 `DASHSCOPE_API_KEY`，默认模型 `qwen3-coder-plus`），`supportsToolCalls: true`，保留 `observedModel` 与 `usage` 回显；
- `isBailianCodingPlanConfig()` 拦截百炼 Coding Plan 专用 key（`sk-sp-`）及 Coding Plan 域名（`coding.dashscope.aliyuncs.com`），返回 `CODING_PLAN_UNSUPPORTED`；
- 导出 `ONBOARDING_GUIDE`（接入向导）与 `estimateFenFromTokens()`（本地估算单价 `[2, 8]` 元/百万 token）；
- `providers/index.js` 仅增量注册 `qwen`（`providers.qwen` 与 `loadHostReviewerConfig` 中读取 `QWEN_API_KEY`/`DASHSCOPE_API_KEY` 及 `secretStore` 叠加）。

### 4. 专项测试（`test/b6-external-qwen.js`）
- 新建 `test/b6-external-qwen.js`（首行 `require('./_isolate-env')`，含 `require.main` 直跑入口与计数输出），覆盖状态表 16 项完整性、开关默认关闭与 Qoder/CodeBuddy 一次确认卡、统一外部成员 6 家×4 角色桩跑自证、运行时失败不重试自动换回内置写手、`providers/qwen.js` 工具调用/模型回显/Coding Plan 拒绝/余额估算、以及 `ipc/external.js` 全部 5 个 IPC 通道。

## 线 C / 线 A 接入方式
- 线 C（`main.js` 一行接入设置页「外部软件」一栏）：
  ```js
  require('./ipc/external').register(ipcMain);
  ```
- 线 A（`K-AL`/`AP` 统一读取已启用的外部成员）：
  ```js
  const { createExternalSoftwareManager } = require('./ipc/external');
  const externalMembers = manager.listUnifiedExternalMembers();
  ```

## 测试结果
- 运行环境：Node `v24.22.1`（线 D 沙箱不执行宿主 CLI 真跑与全量 `npm test`，仅执行语法检查与 B6 专项单测）。
- 语法与 JSON 校验：
  - `node --check providers/qwen.js providers/index.js ipc/external.js test/b6-external-qwen.js` → 退出码 `0`
  - `ipc/external-catalog.json` 解析校验 → `CATALOG_JSON_OK`
- 专项单测：`node test/b6-external-qwen.js` → **`6 passed, 0 failed`**。

## 遗留
1. 宿主本机检测表与 Codex 外部写手真跑需老板在宿主终端运行文首命令并生成 `docs/real-run-b6.log`；Copilot / Qoder / CodeBuddy / Qwen Code 的真机角色调用可把命令中的 `'codex'` 替换为对应 ID 并在宿主跑通（跑不通即按规则标「暂不可用」，不调试）。
2. `ipc/keys.js` 与 `ipc/balance.js` 合并展示 `qwenProvider.ONBOARDING_GUIDE` / 估算单价与 `main.js` 注册 `ipc/external.js` 留给线 B / 线 C 接线时顺手挂上。
