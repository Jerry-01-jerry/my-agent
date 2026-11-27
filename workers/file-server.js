// 受控本地 stdio 文件工具服务（MCP 风格 JSON-RPC 2.0）与进程内处理器。
// 遵循 docs/round6-arch.md 与 Muse R6 修正 1/2：
// - 只放行绑定根内普通文件（经 project/files.js 校验：排除 .env*、凭证目录、私钥、.git、符号链接、多硬链接、特殊文件、跨卷）
// - read-only 仅开放 list/read；workspace-write 增加 create/replace（带原哈希）/requestAction（零副作用）
// - PROJECT.md 由宿主单独维护，文件服务拒绝写入。
const readline = require('readline');
const {
  revalidateBinding,
  enumerateProjectFiles,
  readSafeFile,
  writeSafeFileAtomic,
} = require('../project/files');

const VALID_ACTION_TYPES = new Set([
  'delete',
  'git_merge_push',
  'paid_call',
  'outside_folder',
  'test_command_change',
]);

function getToolSchemas(mode = 'read-only') {
  const base = [
    {
      name: 'list',
      description: 'List safe files inside the bound project folder.',
      inputSchema: {
        type: 'object',
        properties: {
          prefix: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'read',
      description: 'Read a safe regular file inside the bound project folder and return its content and sha256.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  ];

  if (mode === 'workspace-write') {
    base.push(
      {
        name: 'create',
        description: 'Create a new regular file inside the bound project folder.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      },
      {
        name: 'replace',
        description: 'Atomically replace an existing regular file; requires expectedSha256 from prior read.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            expectedSha256: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['path', 'expectedSha256', 'content'],
          additionalProperties: false,
        },
      },
      {
        name: 'requestAction',
        description: 'Request user approval for a sensitive action (no side effects until approved by host).',
        inputSchema: {
          type: 'object',
          properties: {
            actionType: { type: 'string' },
            path: { type: 'string' },
            expectedSha256: { type: 'string' },
            reason: { type: 'string' },
            newCommand: { type: 'string' },
            estimatedCost: { type: 'string' },
          },
          required: ['actionType', 'reason'],
          additionalProperties: false,
        },
      }
    );
  }
  return base;
}

function createFileToolHandler(
  binding,
  { mode = 'read-only', maxCalls = 12, allowedPaths = null, onActionRequest = null } = {}
) {
  let callCount = 0;
  const schemas = getToolSchemas(mode);
  const allowedTools = new Set(schemas.map((t) => t.name));
  const pendingActions = [];

  function checkAllowedPath(relPath) {
    if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) return true;
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    return allowedPaths.some((p) => {
      const base = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
      if (!base || base === '.') return true;
      return norm === base || norm.startsWith(base + '/');
    });
  }

  function invoke(toolName, args = {}) {
    if (!allowedTools.has(toolName)) {
      return { ok: false, error: 'TOOL_FORBIDDEN', detail: `当前模式（${mode}）不允许调用工具：${toolName}` };
    }
    if (callCount >= maxCalls) {
      return { ok: false, error: 'TOOL_BUDGET_EXCEEDED', detail: `文件工具调用已达上限（${maxCalls} 次）。` };
    }
    const reval = revalidateBinding(binding);
    if (!reval.ok) return reval;

    callCount++;
    const a = args && typeof args === 'object' ? args : {};

    if (toolName === 'list') {
      const listed = enumerateProjectFiles(binding, { includeProjectMd: true });
      if (!listed.ok) return listed;
      const prefix = typeof a.prefix === 'string' ? a.prefix.replace(/\\/g, '/').replace(/^\/+/, '') : '';
      const files = listed.files
        .filter((f) => (!prefix || f.relPath.startsWith(prefix)) && checkAllowedPath(f.relPath))
        .map((f) => ({ path: f.relPath, size: f.size, mode: f.mode }));
      return {
        ok: true,
        files,
        sensitiveExcluded: listed.sensitiveHits.map((h) => ({ category: h.category })),
      };
    }

    if (toolName === 'read') {
      if (typeof a.path !== 'string' || !a.path.trim()) {
        return { ok: false, error: 'INVALID_ARGS', detail: '缺少 path 参数。' };
      }
      if (!checkAllowedPath(a.path)) {
        return { ok: false, error: 'PATH_NOT_IN_SCOPE', detail: `路径不在本任务允许范围内：${a.path}` };
      }
      const res = readSafeFile(binding, a.path, { allowProjectMd: true });
      if (!res.ok) return res;
      return {
        ok: true,
        path: res.relPath,
        sha256: res.sha256,
        size: res.size,
        content: res.content,
      };
    }

    if (toolName === 'create') {
      if (typeof a.path !== 'string' || typeof a.content !== 'string') {
        return { ok: false, error: 'INVALID_ARGS', detail: 'create 需要 path 与 content 字符串。' };
      }
      if (!checkAllowedPath(a.path)) {
        return { ok: false, error: 'PATH_NOT_IN_SCOPE', detail: `路径不在本任务允许范围内：${a.path}` };
      }
      return writeSafeFileAtomic(binding, a.path, a.content, {
        mustNotExist: true,
        allowProjectMd: false,
      });
    }

    if (toolName === 'replace') {
      if (typeof a.path !== 'string' || typeof a.content !== 'string' || typeof a.expectedSha256 !== 'string' || !a.expectedSha256) {
        return { ok: false, error: 'INVALID_ARGS', detail: 'replace 必须提供 path、expectedSha256 与 content。' };
      }
      if (!checkAllowedPath(a.path)) {
        return { ok: false, error: 'PATH_NOT_IN_SCOPE', detail: `路径不在本任务允许范围内：${a.path}` };
      }
      return writeSafeFileAtomic(binding, a.path, a.content, {
        expectedSha256: a.expectedSha256,
        allowProjectMd: false,
      });
    }

    if (toolName === 'requestAction') {
      const actionType = typeof a.actionType === 'string' ? a.actionType.trim() : '';
      const reason = typeof a.reason === 'string' ? a.reason.trim() : '';
      if (!VALID_ACTION_TYPES.has(actionType) || !reason) {
        return { ok: false, error: 'INVALID_ARGS', detail: 'requestAction 缺少合法 actionType 或 reason。' };
      }
      const req = {
        actionType,
        path: typeof a.path === 'string' ? a.path.trim() : null,
        expectedSha256: typeof a.expectedSha256 === 'string' ? a.expectedSha256.trim() : null,
        reason,
        newCommand: typeof a.newCommand === 'string' ? a.newCommand.trim() : null,
        estimatedCost: typeof a.estimatedCost === 'string' ? a.estimatedCost.trim() : null,
        createdAt: Date.now(),
      };
      pendingActions.push(req);
      if (typeof onActionRequest === 'function') {
        try { onActionRequest(req); } catch (_) {}
      }
      return {
        ok: true,
        queued: true,
        detail: '已提交敏感操作审批请求，等待用户确认前不会产生副作用。',
      };
    }

    return { ok: false, error: 'UNKNOWN_TOOL', detail: `未知工具：${toolName}` };
  }

  return {
    mode,
    schemas,
    invoke,
    getCallCount: () => callCount,
    getPendingActions: () => pendingActions.slice(),
  };
}

// 作为独立 stdio MCP 服务运行（供显式注册时使用）
function runStdioServer(binding, opts = {}) {
  const handler = createFileToolHandler(binding, opts);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => {
    try {
      process.stdout.write(JSON.stringify(obj) + '\n');
    } catch (_) {}
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (_) {
      return;
    }
    const id = msg.id;
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'my-agent-file-server', version: '1.0.0' },
        },
      });
      return;
    }
    if (msg.method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: handler.schemas } });
      return;
    }
    if (msg.method === 'tools/call') {
      const name = msg.params && msg.params.name;
      const args = (msg.params && msg.params.arguments) || {};
      const res = handler.invoke(name, args);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: !res.ok,
          content: [{ type: 'text', text: JSON.stringify(res) }],
        },
      });
      return;
    }
    if (id !== undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    }
  });
}

module.exports = {
  VALID_ACTION_TYPES,
  getToolSchemas,
  createFileToolHandler,
  runStdioServer,
};
