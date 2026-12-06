# C6F 交付：修 C6 遗留 ①（打包后 `config.json` 落盘 `userData` 与写失败上报）与 ⑤（`electron-builder@26.0.12` 锁进 `package-lock.json`）

## 起因
`docs/handoff-c6.md`（C6 打包交付）记录了两条待修遗留：
1. **遗留 ①（打包后设置不落盘）**：`main.js:142` 的 `APP_CONFIG_PATH = path.join(__dirname, 'config.json')` 在打进 `app.asar` 后变为只读路径；`setCodeBuddyModel()` 与 `setZhipuModel()` 写 `config.json` 抛错后被 `catch (_) {}` 静默吞掉，导致设置仅在内存生效、重启即丢失。
2. **遗留 ⑤（`electron-builder` 未进 lock）**：C6 用 `--no-save` 安装了 `electron-builder@26.0.12`，`package-lock.json` 未收录该依赖，影响 `npm ci` 与跨机复现打包。

## 改了什么

### 1. `main.js`
- **根因**：`APP_CONFIG_PATH` 直接指向应用目录 `__dirname/config.json`（打包后位于只读 `app.asar` 内），且 `setCodeBuddyModel` / `setZhipuModel` 对写盘异常静默 `catch (_) {}`。
- **修法**：
  - 区分 `BUNDLED_APP_CONFIG_PATH = path.join(__dirname, 'config.json')` 与可写用户配置路径 `APP_CONFIG_PATH = path.join(app.getPath('userData'), 'config.json')`；
  - 新增 `resolveAppConfigPath()`（测试态显式传 `global.__TEST_CONFIG_PATH__` 时仍走测试路径，默认走 `APP_CONFIG_PATH`）、`ensureUserConfigSeeded()`（首启自动创建目录并把自带 `config.json` 内容复制到 `userData/config.json`，之后读写统一走用户目录副本，绝不回写仓库或 asar 内文件）、`readAppConfigJson()` 与 `writeAppConfigPatch()`（先检查 `fs.accessSync(W_OK)` 再原子临时文件写入并 `renameSync`）；
  - 写失败时通过 `console.error('[config]', detail)` 输出中文错误日志，并直接返回 `{ ok: false, error: 'CONFIG_WRITE_FAILED', detail, path }`，不再静默吞错；写失败时不更新内存缓存（`inMemoryCodeBuddyModel` / `inMemoryZhipuModel`）和状态列表。
- **回归测试**：`test/c6f-config-persist.js`（`C6F-1`～`C6F-4`）、`test/integration.js`（`R7C-A` / `R7C-G`）。

### 2. `package-lock.json`（及 `package.json` 核验）
- 运行 `npm i -D electron-builder@26.0.12 --save-exact`，将 `electron-builder` 精确版本 `26.0.12` 写入 `package-lock.json`（`packages[''].devDependencies['electron-builder'] === "26.0.12"`，`packages['node_modules/electron-builder'].version === "26.0.12"`）。

### 3. `test/c6f-config-persist.js`（新增）
- 开头加载 `test/_isolate-env.js`、具备 `require.main` 直跑入口、结尾打印计数，串行拉起 3 个真实 Electron 子进程验证：
  - `C6F-1`：`electron-builder@26.0.12` 已进 `package.json` 与 `package-lock.json`，`main.js` `APP_CONFIG_PATH` 指向 `userData/config.json`；
  - `C6F-2`：全新空 `userData` 首次启动自动复制自带 `config.json` 到 `userData/config.json`，经真实 IPC 修改 CodeBuddy（`glm-5.3`）与智谱模型（`glm-4-flash-250414`）后落盘 `userData/config.json`，仓库自带 `config.json` 字节零改动；
  - `C6F-3`：彻底退出后重起第二个全新 Electron 进程（同 `userData`），`reviewerGetStatus` 读回持久化值 `glm-5.3` 与 `glm-4-flash-250414`；
  - `C6F-4`：将 `userData/config.json` 设为只读（`0444`）后触发修改，返回 `{ ok: false, error: 'CONFIG_WRITE_FAILED' }`、stderr 输出 `[config] 保存配置文件失败`，且内存值不被误改。

## 测试结果（串行执行）
- `node test/c6f-config-persist.js`：**4 passed, 0 failed**
- `npm test`：**933 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**

## 重打 Mac `.dmg` 与新包复验结果
- 命令：`env -u ELECTRON_RUN_AS_NODE npm run dist:mac`（退出码 0，electron-builder 26.0.12 + ad-hoc 补签通过）
- 新产物：`build/dist/my-agent-1.0.0-mac-arm64.dmg`
  - 大小：**116.73 MB**
  - SHA-256：`417b6bdbb3444f659864006e3fca40234bb3f744b0aa7f4f6f126ede673f9467`
- 新 DMG 复验实测：
  1. `hdiutil attach -readonly` 挂载成功（含 `my-agent.app` + `Applications` 软链）；
  2. 拷出到临时目录后 `codesign --verify --deep --strict` 通过；
  3. `@electron/asar` 核验 `app.asar` 共 180 项，零 `.env` / `.git` / `test/`；提取 `main.js` 确认含 `userData/config.json` 与 `CONFIG_WRITE_FAILED` 改动；
  4. 以隔离空 `--user-data-dir` 真机启动新打包 `my-agent.app/Contents/MacOS/my-agent`，进程稳定存活，且首次启动自动在 `fresh-userdata/config.json` 落盘可写副本（`reviewers: {"codebuddyModel":"hy4std","zhipuModel":"glm-4.7-flash"}`）。

## 老板复验命令
```bash
cd ~/Desktop/my-agent && node test/c6f-config-persist.js && env -u ELECTRON_RUN_AS_NODE npm run test:integration
```
