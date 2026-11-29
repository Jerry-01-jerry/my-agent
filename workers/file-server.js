// 受控本地 stdio 文件工具服务（MCP 风格 JSON-RPC 2.0）与进程内处理器。
// 遵循 docs/round6-arch.md 与 Muse R6 修正 1/2：
// - 只放行绑定根内普通文件（经 project/files.js 校验：排除 .env*、凭证目录、私钥、.git、符号链接、多硬链接、特殊文件、跨卷）
// - read-only 仅开放 list/read；workspace-write 增加 create/replace（带原哈希）/requestAction（零副作用）
// - PROJECT.md 由宿主单独维护，文件服务拒绝写入。
// R11-C2 写前代理（docs/round11-role-split-arch.md 第 3 节）：
// - 写模式必须显式给出 allowedPaths（精确项目相对路径）；缺失/空数组/非数组一律拒绝，不再回落为全根
// - 每次写入前核对精确路径（含磁盘大小写）、租约与代次、阶段、操作与基线哈希；不符即拒绝，越界当场关闭租约
const readline = require('readline');
const {
  revalidateBinding,
  enumerateProjectFiles,
  readSafeFile,
  writeSafeFileAtomic,
} = require('../project/files');
const {
  normalizeScopePath,
  verifyExactPath,
  createWriteAuthorizer,
} = require('../project/role-scope');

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

// 编译显式写授权：只接受精确的项目相对路径，不接受目录、glob、前缀与受保护路径。
function compileAllowedPaths(rawAllowed, { required }) {
  const issue = (error, detail) => ({ ok: false, keys: null, issue: { error, detail } });
  if (rawAllowed === null || rawAllowed === undefined) {
    if (!required) return { ok: true, keys: null, issue: null };
    return issue('WRITE_SCOPE_REQUIRED', '写模式必须显式给出 allowedPaths（精确项目相对路径），缺失时不授予任何写权限。');
  }
  if (!Array.isArray(rawAllowed)) {
    return issue(required ? 'WRITE_SCOPE_REQUIRED' : 'INVALID_WRITE_SCOPE', 'allowedPaths 必须是字符串数组，空表与缺省都不回落为项目全根。');
  }
  if (rawAllowed.length === 0) {
    return issue(required ? 'WRITE_SCOPE_REQUIRED' : 'INVALID_WRITE_SCOPE', 'allowedPaths 为空数组：空表不授予任何路径访问。');
  }
  const keys = new Set();
  for (const item of rawAllowed) {
    if (typeof item !== 'string' || !item.trim()) {
      return issue('INVALID_WRITE_SCOPE', `allowedPaths 含非字符串或空项：${JSON.stringify(item)}`);
    }
    const normalized = normalizeScopePath(item);
    if (!normalized.ok) {
      return issue('INVALID_WRITE_SCOPE', `allowedPaths 含不能作为精确写路径的项（${normalized.error}）：${item}`);
    }
    if (normalized.protected) {
      return issue('INVALID_WRITE_SCOPE', `allowedPaths 不能包含受保护路径：${item}`);
    }
    keys.add(normalized.path);
  }
  return { ok: true, keys, issue: null };
}

function createFileToolHandler(
  binding,
  { mode = 'read-only', maxCalls = 12, allowedPaths = null, writeLease = null, stage = null, onActionRequest = null } = {}
) {
  let callCount = 0;
  const schemas = getToolSchemas(mode);
  const allowedTools = new Set(schemas.map((t) => t.name));
  const pendingActions = [];
  const scope = compileAllowedPaths(allowedPaths, { required: mode === 'workspace-write' });

  // 写前代理：给了租约就必须过租约/代次/阶段/精确路径/基线哈希五道校验。
  let authorizer = null;
  let leaseIssue = null;
  if (writeLease) {
    try {
      authorizer = typeof writeLease.authorize === 'function'
        ? writeLease
        : createWriteAuthorizer({
          ledger: writeLease.ledger,
          leaseId: writeLease.leaseId,
          generation: writeLease.generation,
          stage: writeLease.stage === undefined ? stage : writeLease.stage,
        });
    } catch (error) {
      leaseIssue = { error: 'INVALID_LEASE', detail: error && error.message ? error.message : String(error) };
    }
  }

  function matchPath(relPath, { exact = false } = {}) {
    if (!scope.ok) return scope.issue;
    if (!scope.keys) return { ok: true };
    if (typeof relPath !== 'string' || !relPath.trim()) {
      return { ok: false, error: 'INVALID_ARGS', detail: '缺少 path 参数。' };
    }
    const normalized = normalizeScopePath(String(relPath).replace(/^\/+/, ''));
    if (!normalized.ok) return { ok: false, error: normalized.error, detail: normalized.detail };
    if (scope.keys.has(normalized.path)) return { ok: true, path: normalized.path };
    if (!exact) {
      for (const allowed of scope.keys) {
        if (normalized.path.startsWith(allowed + '/')) return { ok: true, path: normalized.path };
      }
    }
    return {
      ok: false,
      error: 'PATH_NOT_IN_SCOPE',
      detail: exact ? `精确路径不在本任务写授权内：${normalized.path}` : `路径不在本任务允许范围内：${normalized.path}`,
    };
  }

  // 写入前的完整门禁：精确路径 → 磁盘大小写 → 租约/代次/阶段/操作/基线哈希。
  function gateWrite(relPath, { operation, expectedSha256 = null, allowMissingLeaf = false }) {
    if (!scope.ok) return scope.issue;
    if (leaseIssue) return leaseIssue;
    const matched = matchPath(relPath, { exact: true });
    if (!matched.ok) return matched;
    if (typeof binding.realPath === 'string') {
      const exact = verifyExactPath(binding.realPath, matched.path, { allowMissingLeaf });
      if (!exact.ok) return { ok: false, error: exact.error, detail: exact.detail };
    }
    if (authorizer) {
      const verdict = authorizer.authorize({ path: matched.path, operation, expectedSha256 });
      if (!verdict.ok) return verdict;
    }
    return { ok: true, path: matched.path };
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
      if (!scope.ok) return scope.issue;
      const listed = enumerateProjectFiles(binding, { includeProjectMd: true });
      if (!listed.ok) return listed;
      const prefix = typeof a.prefix === 'string' ? a.prefix.replace(/\\/g, '/').replace(/^\/+/, '') : '';
      const files = listed.files
        .filter((f) => (!prefix || f.relPath.startsWith(prefix)) && matchPath(f.relPath).ok)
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
      const matched = matchPath(a.path);
      if (!matched.ok) return matched;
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
      const gate = gateWrite(a.path, { operation: 'create', allowMissingLeaf: true });
      if (!gate.ok) return gate;
      return writeSafeFileAtomic(binding, a.path, a.content, {
        mustNotExist: true,
        allowProjectMd: false,
      });
    }

    if (toolName === 'replace') {
      if (typeof a.path !== 'string' || typeof a.content !== 'string' || typeof a.expectedSha256 !== 'string' || !a.expectedSha256) {
        return { ok: false, error: 'INVALID_ARGS', detail: 'replace 必须提供 path、expectedSha256 与 content。' };
      }
      const gate = gateWrite(a.path, { operation: 'replace', expectedSha256: a.expectedSha256 });
      if (!gate.ok) return gate;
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
    getScope: () => ({
      ok: scope.ok,
      issue: scope.issue,
      allowed: scope.keys ? [...scope.keys] : null,
      lease: authorizer ? { leaseId: authorizer.leaseId, generation: authorizer.generation, stage: authorizer.stage || null } : null,
    }),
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
