# S8F-E 交付：打包保留负责人与技能库 SKILL.md

起因：S8 复审 P1-1 发现 Harness 的 `package.json` 白名单先写 `skills/**/*`、又用 `!**/*.md` 把全部 Markdown 排掉；`build/make-cli-package.js` 的 `SKIP_FILE` 同样含 `\.md$`。结果 `app.asar` 的 `skills/` 文件数为 0，负责人派发时必报 `SKILL_MISSING`，`skills/library/*/SKILL.md` 也全部丢失。

改了什么：
- `package.json` 的 `build.files`：在 `!**/*.md` 之后加 `skills/**/*.md`，只给运行时技能文档开例外，根 README、docs、tasks 等 Markdown 仍排除。
- `build/make-cli-package.js`：把 `SKIP_FILE` 里的 `.md` 拆成 `shouldSkipRel(rel)`，仅 `skills/**/*.md` 保留；导出 `shouldSkipRel/copyTree` 供回归测试；`main()` 改为 `require.main` 守卫，避免被测试 require 时误打包。
- `build/electron-builder-chat.yml`：同样在 `!**/*.md` 后加 `skills/**/*.md`，等 S8F-D 落地后聊天 dmg 一并生效。
- `test/s8f-e-package-skills.js`：按 electron-builder 真实 matcher、真实 `@electron/asar`、CLI 真实 `copyTree` 验证三条打包链都保留 8 个技能 Markdown。
- `test/s8f-e-leader-stub.js`：对任意包根跑一次负责人草稿（桩 provider），强制读取 `skills/leader/SKILL.md` 与技能库，验证不是“进程能启动”。

复验（一条命令，输出应为 8）：
```bash
node node_modules/@electron/asar/bin/asar.js list build/dist/mac-arm64/my-agent.app/Contents/Resources/app.asar | grep -c '^/skills/.*\.md$'
```

产物：
- Harness dmg：`build/dist/my-agent-1.0.0-mac-arm64.dmg`（117 MB，sha256 `3e9959877b4e596eee40cd79bbcb8fdc4e0d22298613915dd251930f74bd0e38`）
- CLI tgz：`build/dist-cli/my-agent-cli-1.0.0.tgz`（985 KB，sha256 `64abac8c7137509d3fad2a8d03f91e2aec199d694d2f929dd238b2467217477a`）
- asar 内 `skills/` 清单：`build/s8f-e-evidence/asar-skills.txt`（8 个 `.md`）
- CLI tgz 内 `skills/` 清单：`build/s8f-e-evidence/cli-tgz-skills.txt`（8 个 `.md`）
- 校验摘要：`build/s8f-e-evidence/checks.txt`

验收记录：
1. `node test/s8f-e-package-skills.js` → `5 passed, 0 failed`：Harness matcher 保留全部 8 个技能 md；聊天 yml 的加回顺序正确；CLI `shouldSkipRel` 只放行 `skills/**/*.md`；CLI `copyTree` 实拷 8 个；真实 asar 可列出并逐字节提取 `skills/leader/SKILL.md`。
2. `npm run dist:cli` 后 `tar tzf` → `package/skills/leader/SKILL.md` 与 6 本技能 + README 共 8 个，无其它 `.md`。
3. 临时前缀安装 CLI：`npm i --prefix /tmp/s8fe-cli-… ./build/dist-cli/my-agent-cli-1.0.0.tgz` → `added 2 packages`；`node <prefix>/node_modules/my-agent-cli/cli/my-agent.js -p "做一个显示今天日期的网页" --dir <tmp> --stub --yes` → 轮数 2、模型回显 `deepseek-cli-stub-v1`、写入 `index.html`。
4. 临时安装 CLI 跑负责人草稿：`node test/s8f-e-leader-stub.js --root <prefix>/node_modules/my-agent-cli` → `7 passed, 0 failed`。
5. 重打 Harness dmg 后挂载 dmg，直接用 App 自带 Electron 以 Node 模式读 `app.asar`：
   `ELECTRON_RUN_AS_NODE=1 /Volumes/.../my-agent.app/Contents/MacOS/my-agent test/s8f-e-leader-stub.js --root /Volumes/.../my-agent.app/Contents/Resources/app.asar`
   → `7 passed, 0 failed`（负责人 Skill、6 本技能、草稿、`project-draft-ready` 全过）。
6. 解包 `app.asar` 到临时目录再跑同一草稿脚本 → `7 passed, 0 failed`；`app.asar` 内 `skills/` 共 16 项、8 个 `.md`。
7. `env -u ELECTRON_RUN_AS_NODE npm test` → `933 passed, 0 failed`。
8. `env -u ELECTRON_RUN_AS_NODE npm run test:integration` → `47 passed, 0 failed, 7 skipped`。

边界：按本行要求只改了 `package.json` 的 build 字段、`build/` 与新增 `test/s8f-e-*.js`；未改业务代码，未读 `.env`，未执行任何 git 命令。聊天 App dmg 属 S8F-D，本轮未重打。
