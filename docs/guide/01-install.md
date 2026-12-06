# 安装与启动

## 1. 你需要什么

| 项 | 要求 | 说明 |
| --- | --- | --- |
| 系统 | macOS | 开发与真机验证都在 macOS 上做的。Windows / Linux 没验过，**⏳ 未验证** |
| Node.js | 建议 22 以上（开发机 24.22.1） | `node -v` 看一眼；没有就去 https://nodejs.org 装 LTS |
| npm | 随 Node 一起装 | `npm -v` |
| 磁盘 | 几百 MB | electron 本体占大头 |

不需要 Xcode，不需要 Python，不需要 Docker。

## 2. 装

```bash
cd ~/Desktop/my-agent      # 你放这份代码的目录
npm install
npm start
```

- `npm install` 只装两样：`electron`（跑界面的壳）和 `acorn`（复盘代码时解析 JS 用）。第一次会下载 electron，网慢就等。
- `npm start` 等价于 `electron .`，用 `package.json` 里的 `main: main.js` 启动。
- 第一次启动没有 key 是正常现象：左边群列表是空的，顶上一条黄条告诉你缺哪个环境变量。

不想装依赖也能先看看界面长什么样：`docs/ui-mockups/` 下有一批 HTML 设计稿（主界面、负责人窗口、设置页、3D 办公室）。**注意那是设计稿，不是能跑的功能**，按钮点了没用。

## 3. 第一次启动你会看到什么

```
┌ 项目 / 群 ────┐ ┌──────────── 主区 ────────────┐
│ + 新建        │ │ 身份卡   清空上下文            │
│ 已归档 (0)    │ ├──────────────────────────────┤
│               │ │ 黄条：还没有可用的 AI ……      │
│ 负责人  ←──── │ │                              │
│ 重新检查      │ │  （群聊 / 单聊消息区）        │
└───────────────┘ └──────────────────────────────┘
```

三件事按顺序做：

1. 在**和 `package.json` 同一层**建 `.env`，填至少一个 key（下一节）。
2. 点左侧 **重新检查**。
3. 黄条消失后，点 **+ 新建** 建第一个项目群。

## 4. `.env` 放哪里（最容易搞错的一件事）

key 只从两个地方读，按优先级：

1. 进程环境变量（`DEEPSEEK_API_KEY=... npm start` 这种）
2. **`providers/` 的上一级目录**（也就是 `my-agent/`，和 `package.json`、`main.js` 同层）的 `.env` 文件

所以放在你的**项目文件夹**里是读不到的。`.env` 路径写死在 `providers/env.js` 的 `ENV_PATH`，每次调用都重读、不缓存——改完 `.env` 点「重新检查」立刻生效，不用重启。

```bash
cd ~/Desktop/my-agent
cp .env.example .env
open -e .env        # 填 DEEPSEEK_API_KEY=sk-xxxx
```

`.env.example` 里每一项都有注释，包含可选覆盖项（换模型、换请求地址）。具体每个 key 去哪申请、多少钱，看 [02-keys-and-price.md](02-keys-and-price.md)。

## 5. 哪些目录它能碰

`config.json` 是白名单：

```json
{
  "allowedDirs": ["~/Desktop", "~/Documents", "~/Downloads"],
  "maxFileKB": 200
}
```

- 单聊 / 自动分派读文件时，只允许读这三个目录里的东西；`~/Desktop/../.zshrc` 这种绕路写法会被 `realpath` 解析后拒绝。
- `maxFileKB: 200` 是单文件读取上限，超过就拒绝，避免把大文件塞进上下文烧钱。
- 建项目群时选的文件夹，等于给这个项目单独划了一块地，写手只能在这块地里写。

要放开到别的目录，自己往 `allowedDirs` 里加，加完重启 App。

## 6. 数据存在哪

| 内容 | 位置 |
| --- | --- |
| 每个群的聊天、成员设置、计划与运行记录 | `~/Library/Application Support/my-agent/`（Electron 的 userData 目录，按 `package.json` 的 name 命名） |
| 额度缓存（余额、Codex 额度、冷却） | 同上，`quota.json` |
| 身份卡（说话口吻） | 同上，`identity-cards.json` |
| 审计日志（每次读文件一行） | 代码目录下 `logs/audit.jsonl` |
| 项目内的进度文件 | 你选的项目文件夹里的 `PROJECT.md`（程序维护的「管理段」+ 你可以手写的「手写段」） |

想「从干净状态重来」：退出 App，把 `~/Library/Application Support/my-agent/` 整个挪走（别直接删，先改名备份），再启动。**这会丢所有群的聊天记录**，但项目文件夹里的文件不会动。

## 7. 更新与卸载

更新：用新代码覆盖目录 → `npm install` → `npm start`。`.env` 和 userData 目录都保留。

卸载：删掉代码目录；再删 `~/Library/Application Support/my-agent/`。你的项目文件夹和里面的文件一直是你自己的，程序不会替你删。

## 8. 自测（可选，给想确认代码没坏的人）

```bash
npm test                 # 单测
npm run test:integration # 集成（会开真的 Electron）
```

两个命令**要串行跑**，别同时开：集成测试会启 Electron 实例、抢端口。基线见 `tasks/BOARD.md` 第 27 行（2026-12-03：单测 933 通过 / 0 失败，集成 47 通过 + 7 跳过）。
