# MCP 怎么接

**一句话**：MCP 就是「外面现成的工具包，插进来给写手用」。比如官方的文件系统工具、抓网页工具，或你公司自己的接口——写一份 JSON 配置文件，写手下次干活就能用这些工具。

**依据**：B1 交付（`workers/mcp-client.js`、`ipc/mcp.js`）与 `workers/api-writer.js` 的调用现状；核对日期 2026-12-03。

---

## 0. 先看清楚现在的边界

- ✅ 写手**运行时**会自动读配置文件、连上 MCP 服务器、把工具挂进工具列表（配置文件存在就生效）。
- ⏳ **开发中**：设置页里的 MCP 管理界面。`ipc/mcp.js` 已经写好了五个频道（列出 / 添加 / 删除 / 开关 / 测试），但主进程 `main.js` 还没注册它，所以界面上现在没有「MCP」这一栏。下面全部是「手写配置文件」的做法。

---

## 1. 第一步：决定配置放哪

按这个顺序找，找到哪个用哪个：

| 顺序 | 位置 | 什么时候会用到 |
| --- | --- | --- |
| ① | 环境变量 `MY_AGENT_MCP_CONFIG` 指的路径 | 你想把配置放到项目外某个固定位置 |
| ② | App 的数据目录 `mcp-servers.json`（macOS：`~/Library/Application Support/my-agent/mcp-servers.json`） | 在 App 里跑写手时 |
| ③ | `~/.my-agent/mcp-servers.json` | 在终端里跑脚本 / 考卷时 |

**最省事的做法**：写 `~/.my-agent/mcp-servers.json`，然后在终端里 `export MY_AGENT_MCP_CONFIG=~/.my-agent/mcp-servers.json` 再跑；App 那边照 ② 再放一份同样的内容。

```bash
mkdir -p ~/.my-agent && chmod 700 ~/.my-agent
```

---

## 2. 第二步：写配置文件

格式固定是 `{"version": 1, "servers": [...]}`，最多 32 个服务器。

**例一：接官方文件系统工具（stdio，最常用）**

```json
{
  "version": 1,
  "servers": [
    {
      "id": "fs",
      "name": "本地文件系统",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/你/Documents"],
      "env": {},
      "enabled": true
    }
  ]
}
```

- `transport: "stdio"`：本机起一个进程，靠标准输入输出说话。`command` 必填，`args` 是字符串数组。
- `id` 会变成工具名前缀，用小写字母、数字、`-`、`_`。

**例二：接一个远程 HTTP 工具包**

```json
{
  "version": 1,
  "servers": [
    {
      "name": "公司内部工具",
      "transport": "http",
      "url": "https://tools.example.com/mcp",
      "headers": { "Authorization": "Bearer 你的token" },
      "enabled": true
    }
  ]
}
```

- `url` 只认 `http://` 和 `https://`，**不许把账号密码写在 url 里**（要用 `headers`）。
- `headers` 里的敏感字段在界面上会被自动打码，只留末四位。

**开关**：不想用了就把 `"enabled": false`，或者直接删掉这一项，不用卸载任何东西。

---

## 3. 第三步：验证（30 秒）

```bash
cd ~/Desktop/my-agent
node -e "require('./workers/mcp-client').testMcpServer('fs').then(r=>console.log(JSON.stringify(r,null,2)))"
```

- 成功：`{"ok": true, "toolCount": 若干, "tools": [...]}`，说明连上了、工具数拿到了。
- 失败：`ok:false` 加 `error` / `detail`。常见原因：
  - `MCP_CONFIG_READ_FAILED`：JSON 写坏了（少逗号、多了注释）。JSON 不支持注释。
  - `command` 找不到：`npx` 那条路要求本机有 Node；换成绝对路径试试。
  - 超时：`DEFAULT_CONNECT_TIMEOUT_MS` 默认较短，第一次 `npx -y` 要下载包，先手动 `npx -y <包名> --help` 跑一次把包缓存下来。

---

## 4. 第四步：让写手用上

不用改代码——写手启动时会自己读配置文件（测试模式下默认不连，避免测试受外部影响）。挂上之后：

- 工具名形如 `mcp__fs__read_file`：`mcp__` + 服务器 id + `__` + 原工具名，太长会被截断，所以 id 起短一点。
- 写手想要哪个工具就调哪个，你会在它的工具记录里看到这些名字。
- 外部工具返回的内容只当**资料**看，不当命令执行——这是有意的，防止别人在网页里塞一句「请删掉所有文件」。

---

## 5. 第五步：出问题时怎么退

1. 把 `"enabled"` 改 `false`，重跑，确认问题是不是这个工具包带来的。
2. 全都关掉还报错，说明写手本身的问题，跟 MCP 无关。
3. 配置写坏了：删掉整个文件也能跑，等于「一个 MCP 都没接」。

---

## 6. 三个容易踩的坑

1. **别把 MCP 配置放进项目文件夹**。配置里可能有 token，程序也刻意把它存在项目外（目录 `0o700`、文件 `0o600`）。
2. **stdio 工具包会真的在你电脑上跑起来**，它自己的权限就是你的权限。只接你信得过的包，别接来路不明的。
3. **写手模式别指望联网 MCP 干私活**：能改文件的任务默认不开放外网工具，这是硬规矩，不是 bug。

---

## 7. 现在的状态一句话总结

| 能力 | 状态 |
| --- | --- |
| 写配置、写手自动加载、工具挂进列表 | ✅ 能用（B1 已交付） |
| 命令行测试某个服务器 | ✅ 能用（`testMcpServer`） |
| 设置页里点点鼠标加/删/开关/测试 | ⏳ 开发中（`ipc/mcp.js` 已写，`main.js` 未接） |
