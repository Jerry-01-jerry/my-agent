'use strict';
// S5F-B 测试用最小 MCP stdio 服务器：握手、列工具、回显工具，全程离线。
// 只用于验证「项目写手真的把用户启用的 MCP 接进来并调用」。
const TOOLS = [{
  name: 'lookup',
  description: '回显一段标记文本，用来证明 MCP 工具真的被调用',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
}];

let buffer = '';

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  const id = msg.id;
  const method = msg.method;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 's5f-demo', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const args = (msg.params && msg.params.arguments) || {};
    send({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: 'S5_MCP_OK:' + String(args.text || '') }], isError: false },
    });
    return;
  }
  if (id !== undefined && id !== null) send({ jsonrpc: '2.0', id, result: {} });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      continue;
    }
    handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
