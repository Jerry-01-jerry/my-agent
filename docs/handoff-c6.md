# C6 交接单：Mac `.dmg` ×2 + CLI npm 包（未签名版）

## 起因

按 `tasks/BOARD.md` 阶段 13 **C6**：用 electron-builder 出 Mac `.dmg`——Harness 主应用一个、聊天 App（B5）一个——并把终端 CLI（B4）打成 npm 包。老板 12-03 定：**先出未签名版**，正式签名 + 公证要 Apple Developer Program（$99/年），步骤写清等老板点头；Windows 另排。

本轮只写 `build/` 下的打包配置与产物、`package.json` 的 `build` 字段与 `dist:*` 脚本；`main.js`、`apps/chat/`、`cli/`、`providers/` 一行未改。

## 交付物

| 产物 | 路径 | 大小 | SHA-256 |
| --- | --- | --- | --- |
| Harness 主应用 | `build/dist/my-agent-1.0.0-mac-arm64.dmg` | 117 MB | `161947c666dbe9c28fcdd713b39222e18ac4d05c6bdb90f100b2a30eb477cb7a` |
| 聊天 App | `build/dist-chat/my-agent-chat-1.0.0-mac-arm64.dmg` | 114 MB | `43d032ef8783f1abfbca299a1f8657aab0f85429893d978aa52173e1c787f728` |
| CLI npm 包 | `build/dist-cli/my-agent-cli-1.0.0.tgz` | 970 KB | `npm pack` 每次重新生成，哈希会变（内容只含源码，无密钥） |

配套文件（都在 `build/`，属于线 C 的目录）：

- `build/electron-builder-chat.yml`：聊天 App 的完整打包配置（`--config` 指定该文件时 electron-builder **不合并** `package.json` 的 `build`，所以这里写全）。
- `build/after-pack.js`：ad-hoc 补签钩子。`identity: null` 时给 `.app` 做 `codesign --sign -` 并 `--verify --deep --strict`，失败即让整次打包失败；一旦配置了 Developer ID 证书（`mac.identity` 为字符串，或给了 `CSC_LINK` / `CSC_NAME`）自动跳过，不覆盖正式签名。
- `build/entitlements.mac.plist`：未来开 `hardenedRuntime` 用的模板（JIT / 未签名可执行内存 / dyld 环境变量），当前未启用。
- `build/make-cli-package.js`：把 `cli/` 及其运行时闭包（`providers/`、`workers/`、`project/`、`ipc/`、`toolbox/`、`skills/`、`auth/`、`scripts/sandbox/`、根部 `context.js` 等）按原相对路径放进 staging，生成 `package.json` 后用 `npm pack` 出 tgz。不改 `cli/` 一行，`require('../providers')` 这类相对路径原样成立。

`package.json` 新增：`scripts.dist:mac` / `dist:chat` / `dist:cli` / `dist:all`，`devDependencies.electron-builder: "26.0.12"`，以及顶层 `build` 字段（appId `com.myagent.harness`、productName `my-agent`、asar、`files` 白名单、`afterPack`、`mac.identity: null`、arm64 dmg、图标、DMG 布局）。

## 怎么重打

```bash
cd ~/Desktop/my-agent
# 依赖：本轮用 --no-save 装的，没写进 package-lock；重打环境先补这一条（MIT，锁 26.0.12）
npm i -D electron-builder@26.0.12

npm run dist:mac      # Harness → build/dist/
npm run dist:chat     # 聊天 App → build/dist-chat/
npm run dist:cli      # CLI → build/dist-cli/
npm run dist:all      # 依次三条
```

- 首次打包 electron-builder 会下载 Electron 45.3.2 arm64 zip（约 100 MB，本机走了 6 分 46 秒，之后有缓存约 1.5 分钟一个包）。
- 两个 App 都是 **arm64 单架构**；Intel Mac 需另加 `--x64` target。
- 环境里若带 `ELECTRON_RUN_AS_NODE=1`（DSH 的 bash 会带），直接跑 `.app/Contents/MacOS/<binary>` 会被当成 Node 执行、秒退。**验证启动必须 `env -u ELECTRON_RUN_AS_NODE` 或不带该变量**，双击不受影响。

## 包里装了什么

- Harness `app.asar` 180 项、聊天 App 134 项，白名单只含运行必需：`main.js` / `preload.js` / `index.html` / `config.json` / `providers/` / `workers/` / `project/` / `ui/` / `apps/chat/`（聊天包）等；`node_modules` 只打进了 `acorn`（workers 解析 JS 用）。
- 明确排除：`.env` 与 `.env.*`、`test/`、`docs/`、`tasks/`、`.git`、`*.md`、`*.map`、`__pycache__`。已用 `asar listPackage` 逐项核对，零命中。
- CLI tgz 同样不含 `.env`、`node_modules`、测试与文档；凭据仍走 `providers/` 正常读法（`~/.my-agent/` 或用户自己的 config），包里没有任何 key。

## 签名状态：ad-hoc，不是「已签名可分发」

- `electron-builder` 侧 `identity: null` 跳过正式签名 → `afterPack` 用 `codesign --force --deep --sign -` 补本地临时签名 → `codesign --verify --deep --strict` 通过（实测 `Signature=adhoc`、`TeamIdentifier=not set`）。
- 这保证 **本机双击能开、DMG 拷出来也能开**；`spctl -a` 仍会 `rejected`（未公证），别人机器首次要右键 →「打开」，或：

```bash
xattr -dr com.apple.quarantine "/Applications/my-agent.app"
xattr -dr com.apple.quarantine "/Applications/my-agent Chat.app"
```

- 首启会弹一次钥匙串授权：「my-agent 想要使用…my-agent Safe Storage 中的机密信息」。原因：ad-hoc 签名每次重打都变，钥匙串 ACL 认签名不认人；点「始终允许」即可，**正式签名后 Team ID 稳定，这个弹窗消失**。聊天 App 同理（也用 safeStorage 读 key）。实测两个包首次启动都出现该弹窗，属预期。

## 安装 / 首次运行

1. 双击 dmg，把 `my-agent.app` / `my-agent Chat.app` 拖进 `Applications`。
2. 首次打开：右键 →「打开」→ 再点「打开」（或在终端跑上面的 `xattr` 两条）。
3. 主应用会自动带出已有项目（实测载入了 `c1f-proj-qyd36s`、左侧项目树、负责人私聊、花费条）；聊天 App 显示「已就绪 1 / 6 个模型」（已配置的那家），历史写 `~/.my-agent-chat`。
4. CLI：

```bash
npm i -g ~/Desktop/my-agent/build/dist-cli/my-agent-cli-1.0.0.tgz
my-agent --help
# 无 key 自检（桩模型跑完整条交付链，不联网）：
mkdir -p /tmp/cli-demo && my-agent -p "写个输出 hello 的 node 脚本" --dir /tmp/cli-demo --stub --yes
```

## 本轮实测记录（可直接复现）

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 单元/桩测试 | `npm test` | **933 passed, 0 failed**（2m46s） |
| Electron 集成 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **47 passed, 0 failed, 7 skipped**（跳过项均为需真 key/真 CLI 的默认关闭用例） |
| DMG 完整性 | `hdiutil attach -readonly` 两个 dmg | 均挂载成功，内含 `.app` + `Applications` 链接；拷出后 `codesign --verify --deep --strict` 通过 |
| DMG 启动 | 从挂载卷拷贝到 `/tmp` 后启动 | Harness 与聊天 App 进程存活、窗口渲染正常（截图见 `build/c6-evidence/`：`harness-launch.png`、`chat-launch.png`、`dmg-mount-launch.png`） |
| CLI 包安装 | `npm i <tgz>` 到临时目录 | `my-agent --help` 正常；`--stub --yes` 全链路跑通，生成 `index.html`，估算花费 ¥0.0021，退出码 0 |
| 安全 | `tar -tzf` / `asar listPackage` | 无 `.env`、无 `node_modules`、无 `.git`、无测试与文档 |

> 说明：本轮未读 `.env`，未跑任何 `git` 命令。测试与打包期间线 C1F 的 Electron 测试在并行跑，打包完成后再跑的集成测试，结果干净。

## 已知问题与遗留（按影响排序）

1. **主应用设置不落盘（真问题，属 A 线代码，本行只记录）**：`main.js:142` 的 `APP_CONFIG_PATH = path.join(__dirname, 'config.json')` 在打包后指向 asar 内部（只读）。`main.js:174-190` 写 `reviewers.codebuddyModel` 时 `fs.writeFileSync` 抛错被 `catch (_) {}` 吞掉，设置只在内存生效，重启即丢。聊天 App 不受影响（`apps/chat/store.js` 写 `~/.my-agent-chat`）。
   - 建议下一轮由线 A 改成：首启把 asar 内 `config.json` 复制到 `app.getPath('userData')/config.json`，之后读写 userData 那份；或 `APP_CONFIG_PATH` 直接指 userData。**本行没动 `main.js`，避免越权。**
2. **钥匙串每次重打都问一次**（见上，正式签名后消失）。
3. **未公证**：他机需右键打开/去隔离；对外分发（尤其给同学批量装）体验差，公证后解决。
4. **Windows 未做**：按看板「另排」。真要出时加 `win` target + NSIS，`afterPack` 里对 win 直接 return（已写），无需签名即可用但 SmartScreen 会拦。
5. **electron-builder 未进 lock**：本轮 `--no-save` 安装；`package.json` 已锁 `26.0.12`，重装会拿到同版本，但 `package-lock.json` 未更新，CI 用 `npm ci` 会缺包——下一轮跑一次 `npm i` 让它进 lock 即可。
6. **架构单一**：只 arm64。要兼容 Intel 在 `mac.target` 里加 `{target:'dmg', arch:['x64']}`，产物名会自动带 `-x64`。
7. **体积**：Harness asar 带了 `ui/`、`workers/` 全量；聊天 App 为了 provider 依赖也带了 `workers/project/toolbox` 等（134 项 / 114 MB）。可接受，后续要瘦身再按 require 闭包裁剪。

## 正式签名 + 公证步骤（等老板点头，$99/年）

**费用**：Apple Developer Program 个人 $99/年（中国区约 ¥688/年）；公司账号需 D-U-N-S 编号，审核 1–2 周。个人账号即可签 Developer ID 并公证。

1. **建证书**：developer.apple.com → Certificates, Identifiers & Profiles → Certificates → **Developer ID Application** → 本机生成 CSR 上传 → 下载 `.cer` 双击进钥匙串（出现在「我的证书」，带私钥）。
2. **准备公证凭据**（二选一）：
   - Apple ID 方式：appleid.apple.com 生成 **App 专用密码**；
   - 或 App Store Connect → Users and Access → Integrations 生成 **API Key**（`.p8` + Key ID + Issuer ID）。
3. **改配置**（`package.json` 的 `build.mac`，聊天配置同理）：

```json
"mac": {
  "identity": "Developer ID Application: <你的名字> (TEAMID)",
  "hardenedRuntime": true,
  "entitlements": "build/entitlements.mac.plist",
  "entitlementsInherit": "build/entitlements.mac.plist",
  "gatekeeperAssess": false,
  "notarize": { "teamId": "TEAMID" }
}
```

   `afterPack` 检测到 `identity` 是字符串会自动跳过 ad-hoc 补签（已实现），不会把正式签名盖掉。
4. **跑打包**（凭据走环境变量，别写进仓库）：

```bash
export APPLE_ID="you@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
export APPLE_TEAM_ID="TEAMID"
npm run dist:mac
```

   CI 里用 `CSC_LINK`（p12 的 base64）+ `CSC_KEY_PASSWORD` 代替钥匙串证书。
5. **验收**（三件套都要过）：

```bash
codesign --verify --deep --strict --verbose=2 "/Applications/my-agent.app"   # 应显示 Developer ID Application
spctl -a -vv "/Applications/my-agent.app"                                     # 应 accepted / source=Notarized Developer ID
xcrun stapler validate "/Applications/my-agent.app"                           # 应 The validate action worked
```

   公证本身 5–15 分钟；electron-builder 会自动 `notarize` + `staple`，失败会打印 notarytool 日志。
6. **回滚**：把 `identity` 改回 `null`、`hardenedRuntime` 去掉，即回到本轮的 ad-hoc 可运行版。

## 回滚本行改动

删掉 `build/dist*`、`build/make-cli-package.js`、`build/after-pack.js`、`build/electron-builder-chat.yml`、`build/entitlements.mac.plist`，再从 `package.json` 移除 `build` 字段与 `dist:*` 脚本、`devDependencies.electron-builder` 即可；应用源码零改动，`npm start` 行为不变。
