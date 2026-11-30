'use strict';

// R11-D：盲测（测试员只见接口）与厂商选择。
//
// 本模块只做宿主侧的判定，没有任何模型调用：
// ① buildInterfacePack / createTestRequest 生成**只有接口**的请求包，工具集为空，
//    剥离写手历史、原始日志、实现路径与外部链接，发出前再扫一遍；
// ② analyzeTestSource 对提交的测试源码做静态导入白名单（语法树，不加载源码），
//    只准测试框架、宿主生成的接口桩、已批准契约登记的公开入口；
// ③ createSubmission / reverifyAtFreeze 记录解析结果并在冻结树上重验，
//    同名入口被换掉、源码被改、新增不透明导入都会被抓；
// ④ selectRoleVendors 按实际模型家族（与工具外壳无关）核验写手集合、测试员、
//    复核员两两异厂，unknown / 未核实 / 冒充家族一律不放行；
// ⑤ 测试与夹具归属复用 R11-C2 的 project/role-scope.js 归属表，不另写一套。
//
// 已知残留（与架构第 4 节一致）：测试在含实现的冻结树副本里执行，测试源码仍可用
// 全局 `process`、定时器或间接读取实现；静态白名单只拦导入面。运行期残差由异厂
// 复核员核对断言与依赖，本模块不声称覆盖。
//
// 真机点（实装空会话、真模型回显、真 Electron）不在本行：本文件与
// workers/role-test-adapter.js 都不发真实模型调用，测试用假传输。

const crypto = require('node:crypto');
const path = require('node:path');
const { isBuiltin } = require('node:module');
const acorn = require('acorn');
const { buildDependencyGraph, compareContracts, normalizeContract } = require('./role-dependencies');
const { normalizeScopePath } = require('./role-scope');

const ROLE_TESTS_VERSION = 'r11-tests-v1';

// 测试框架自身可用的模块。运行期读写文件、起进程、动态装载的模块一律不在内。
const TEST_FRAMEWORK_MODULES = new Set([
  'node:test', 'node:assert', 'node:assert/strict', 'assert', 'assert/strict',
  'node:util', 'node:events', 'node:buffer', 'node:path', 'node:url', 'node:string_decoder',
]);

const FORBIDDEN_RUNTIME_MODULES = new Set([
  'node:fs', 'node:fs/promises', 'node:child_process', 'node:module', 'node:vm',
  'node:worker_threads', 'node:net', 'node:http', 'node:https', 'node:tls', 'node:dns',
  'node:os', 'node:process', 'node:inspector', 'node:repl', 'node:v8', 'node:cluster',
  'fs', 'fs/promises', 'child_process', 'module', 'vm', 'worker_threads', 'net',
  'http', 'https', 'os', 'process', 'inspector', 'cluster',
]);

// 接口包里不许出现的字段：实现源码、diff、写手历史、原始日志、项目目录、外部链接。
const FORBIDDEN_PACK_KEYS = new Map([
  ['source', '实现源码'], ['sources', '实现源码'], ['implementation', '实现内容'],
  ['implementationSource', '实现源码'], ['code', '实现源码'],
  ['diff', '实现差异'], ['diffs', '实现差异'], ['patch', '实现补丁'], ['patches', '实现补丁'],
  ['history', '写手历史'], ['messages', '会话历史'], ['transcript', '会话历史'], ['turns', '会话历史'],
  ['log', '原始运行日志'], ['logs', '原始运行日志'], ['stdout', '原始输出'], ['stderr', '原始输出'],
  ['rawOutput', '原始输出'], ['stack', '原始失败栈'], ['stackTrace', '原始失败栈'],
  ['projectRoot', '项目目录'], ['root', '项目目录'], ['cwd', '项目目录'],
  ['directory', '项目目录'], ['projectDir', '项目目录'], ['fileTree', '项目目录'],
  ['link', '外部链接'], ['links', '外部链接'], ['url', '外部链接'], ['urls', '外部链接'],
  ['authorization', '凭证'], ['token', '凭证'], ['secret', '凭证'],
]);

const DIAGNOSTIC_CATEGORIES = new Set([
  'test-syntax', 'assertion-failed', 'stub-contract-mismatch', 'framework-error',
  'timeout', 'import-rejected', 'case-mapping', 'unknown',
]);

const VENDOR_ROLE_SETS = ['writers', 'testers', 'reviewers'];
const IMPLEMENTATION_PREFIXES = ['project/', 'workers/', 'main.js', 'preload.js', 'index.html'];

const ABSOLUTE_PATH_RE = /(^|[\s"'(=:,[])(\/(?:Users|home|var|private|opt|etc|tmp|Applications|System)\/|[A-Za-z]:[\\/])/;
const STACK_FRAME_RE = /(^|\n)\s+at\s+[^\n]*\(?[^\n)]*:\d+:\d+\)?/;
const URL_RE = /\b(?:https?|file|ftp):\/\/[^\s"']+/gi;

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const canonical = (value) => JSON.stringify(normalizeContract(value));
const toPosix = (value) => String(value).replace(/\\/g, '/');

function fail(code, detail, extra = {}) {
  return { ok: false, code, detail, ...extra };
}

function underPrefix(rel, prefix) {
  const normalized = toPosix(prefix).replace(/\/+$/, '');
  if (!normalized) return false;
  return rel === normalized || rel.startsWith(normalized + '/');
}

// ---------------------------------------------------------------- 路径与泄漏

function normalizeRelPath(raw, options = {}) {
  const normalized = normalizeScopePath(raw, options);
  if (!normalized.ok) return { ok: false, code: normalized.error, detail: normalized.detail };
  if (normalized.protected) {
    return { ok: false, code: 'PROTECTED_PATH', detail: `受保护路径：${normalized.path}` };
  }
  return { ok: true, path: normalized.path, key: normalized.key };
}

/**
 * 扫描一段即将发出/留存的文本：绝对路径、原始失败栈、node_modules、.git、URL。
 * 返回命中列表；空数组表示可以发出。
 */
function leaksIn(text) {
  if (typeof text !== 'string' || !text) return [];
  const findings = [];
  const absolute = text.match(ABSOLUTE_PATH_RE);
  if (absolute) findings.push({ code: 'ABSOLUTE_PATH', sample: absolute[0].trim().slice(0, 80) });
  const frame = text.match(STACK_FRAME_RE);
  if (frame) findings.push({ code: 'RAW_STACK', sample: frame[0].trim().slice(0, 80) });
  if (text.includes('node_modules/')) findings.push({ code: 'NODE_MODULES_PATH', sample: 'node_modules/' });
  if (text.includes('.git/')) findings.push({ code: 'GIT_DIR', sample: '.git/' });
  const urls = text.match(URL_RE);
  if (urls) findings.push({ code: 'EXTERNAL_LINK', sample: urls[0].slice(0, 80) });
  return findings;
}

function scrubText(value, limit = 240) {
  let text = String(value == null ? '' : value);
  text = text.replace(/\r\n?/g, '\n');
  text = text.split('\n').filter((line) => !/^\s+at\s/.test(line)).join(' ');
  text = text.replace(URL_RE, '<link>');
  text = text.replace(ABSOLUTE_PATH_RE, '$1<path>');
  text = text.replace(/[^\s"'(]*\/[^\s"')]*/g, '<path>');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > limit) text = text.slice(0, limit) + '…';
  return text;
}

// ---------------------------------------------------------------- 接口包

/**
 * 校验并归一化宿主侧的解析表。它**不进入**发给测试员的请求：
 * 测试员只看到逻辑 specifier（接口桩/公开入口），真实文件路径留在宿主侧。
 */
function normalizeResolution(resolution = {}) {
  const list = (value) => (Array.isArray(value) ? value : []);
  const stubs = [];
  const publicEntries = [];
  const fixtures = [];
  const aliases = new Map();

  for (const raw of list(resolution.stubs)) {
    if (!isRecord(raw)) return fail('INVALID_RESOLUTION', '接口桩条目必须是对象。');
    const specifier = String(raw.specifier || '').trim();
    if (!specifier) return fail('INVALID_RESOLUTION', '接口桩必须写明 specifier。');
    const target = normalizeRelPath(raw.path);
    if (!target.ok) return fail('INVALID_RESOLUTION', `接口桩路径非法：${raw.path}（${target.detail}）`);
    stubs.push({
      specifier,
      path: target.path,
      exports: Array.isArray(raw.exports) ? raw.exports.map(String) : [],
      digest: typeof raw.digest === 'string' ? raw.digest : null,
    });
  }
  for (const raw of list(resolution.publicEntries)) {
    if (!isRecord(raw)) return fail('INVALID_RESOLUTION', '公开入口条目必须是对象。');
    const specifier = String(raw.specifier || '').trim();
    if (!specifier) return fail('INVALID_RESOLUTION', '公开入口必须写明 specifier。');
    const target = normalizeRelPath(raw.path);
    if (!target.ok) return fail('INVALID_RESOLUTION', `公开入口路径非法：${raw.path}（${target.detail}）`);
    publicEntries.push({
      specifier,
      path: target.path,
      exports: Array.isArray(raw.exports) ? raw.exports.map(String) : [],
      contractId: raw.contractId ? String(raw.contractId) : null,
      digest: typeof raw.digest === 'string' ? raw.digest : null,
    });
  }
  for (const raw of list(resolution.fixtures)) {
    if (!isRecord(raw)) return fail('INVALID_RESOLUTION', '夹具条目必须是对象。');
    const target = normalizeRelPath(raw.path);
    if (!target.ok) return fail('INVALID_RESOLUTION', `夹具路径非法：${raw.path}（${target.detail}）`);
    fixtures.push({ path: target.path, digest: typeof raw.digest === 'string' ? raw.digest : null });
  }
  const rawAliases = resolution.aliases instanceof Map
    ? [...resolution.aliases.entries()]
    : Object.entries(resolution.aliases || {});
  for (const [specifier, target] of rawAliases) {
    const key = String(specifier || '').trim();
    if (!key) return fail('INVALID_RESOLUTION', '别名不能为空。');
    aliases.set(key, toPosix(String(target)));
  }
  const implementationPaths = (Array.isArray(resolution.implementationPaths) && resolution.implementationPaths.length
    ? resolution.implementationPaths
    : IMPLEMENTATION_PREFIXES
  ).map((item) => toPosix(String(item)));

  return { ok: true, stubs, publicEntries, fixtures, aliases, implementationPaths };
}

function collectForbiddenKeys(value, trail = [], found = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectForbiddenKeys(item, trail.concat(String(index)), found));
    return found;
  }
  if (!isRecord(value)) return found;
  for (const [key, child] of Object.entries(value)) {
    const reason = FORBIDDEN_PACK_KEYS.get(key);
    if (reason) found.push({ key, trail: trail.concat(key).join('.'), reason });
    collectForbiddenKeys(child, trail.concat(key), found);
  }
  return found;
}

/**
 * 生成接口包：契约（用模块 ID，不用项目路径）、输入输出样例、验收 ID、测试框架约定、
 * 允许创建的测试路径、接口桩与公开入口的**逻辑** specifier。
 */
function buildInterfacePack(input = {}) {
  const acceptanceIds = (Array.isArray(input.acceptanceIds) ? input.acceptanceIds : [])
    .map((item) => String(item == null ? '' : item).trim())
    .filter(Boolean);
  if (acceptanceIds.length === 0) return fail('EMPTY_ACCEPTANCE', '接口包必须带至少一个验收 ID。');
  if (new Set(acceptanceIds).size !== acceptanceIds.length) return fail('DUPLICATE_ACCEPTANCE', '验收 ID 不能重复。');

  const allowedTestPaths = [];
  for (const raw of Array.isArray(input.allowedTestPaths) ? input.allowedTestPaths : []) {
    const normalized = normalizeRelPath(raw);
    if (!normalized.ok) return fail('INVALID_TEST_PATH', `允许创建的测试路径非法：${raw}（${normalized.detail}）`);
    if (!/^(test|tests)\//.test(normalized.path) && !/\.(test|spec)\.[cm]?js$/.test(normalized.path)) {
      return fail('TEST_PATH_NOT_TEST', `允许创建的路径不像测试文件：${normalized.path}`);
    }
    allowedTestPaths.push(normalized.path);
  }
  if (allowedTestPaths.length === 0) return fail('EMPTY_TEST_PATHS', '没有允许创建的测试路径，测试员无处落盘。');

  const contracts = [];
  for (const raw of Array.isArray(input.contracts) ? input.contracts : []) {
    if (!isRecord(raw)) return fail('INVALID_CONTRACT', '契约条目必须是对象。');
    const id = String(raw.id || '').trim();
    const from = String(raw.fromModule || raw.from || '').trim();
    const to = String(raw.toModule || raw.to || '').trim();
    if (!id || !from || !to) return fail('INVALID_CONTRACT', '契约必须写明 id、fromModule 与 toModule。');
    let signature;
    try {
      signature = normalizeContract(raw.signature === undefined ? {} : raw.signature);
    } catch {
      return fail('INVALID_CONTRACT', `契约签名必须是 JSON 数据：${id}`);
    }
    contracts.push({ id, fromModule: from, toModule: to, signature, digest: sha256(canonical(signature)) });
  }

  const framework = input.framework && typeof input.framework === 'object'
    ? {
      name: String(input.framework.name || 'node:test'),
      runner: String(input.framework.runner || 'node --test'),
      packages: (Array.isArray(input.framework.packages) ? input.framework.packages : ['node:test', 'node:assert'])
        .map(String),
      conventions: Array.isArray(input.framework.conventions) ? input.framework.conventions.map(String) : [],
    }
    : { name: 'node:test', runner: 'node --test', packages: ['node:test', 'node:assert'], conventions: [] };

  const examples = (Array.isArray(input.examples) ? input.examples : []).map((raw) => ({
    acceptanceId: String(raw && raw.acceptanceId || '').trim(),
    input: raw ? raw.input : undefined,
    output: raw ? raw.output : undefined,
    error: raw && raw.error !== undefined ? String(raw.error) : undefined,
  }));
  for (const example of examples) {
    if (!acceptanceIds.includes(example.acceptanceId)) {
      return fail('UNKNOWN_ACCEPTANCE', `样例引用了未登记的验收 ID：${example.acceptanceId || '(空)'}`);
    }
  }

  const resolution = normalizeResolution(input.resolution || {});
  if (!resolution.ok) return resolution;
  if (resolution.stubs.length + resolution.publicEntries.length === 0) {
    return fail('EMPTY_RESOLUTION', '既没有接口桩也没有公开入口，测试员无法离线断言。');
  }
  for (const entry of [...resolution.stubs, ...resolution.publicEntries]) {
    const specifier = entry.specifier;
    const relative = specifier.startsWith('./') || specifier.startsWith('../');
    const logical = /^@?[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/i.test(specifier);
    if (!relative && !logical) {
      return fail('INVALID_SPECIFIER', `接口桩/公开入口的 specifier 只能是相对路径或逻辑模块名：${specifier}`);
    }
  }

  // 调用方可附加元数据（如运维备注、工单号），但合并后仍要过禁止字段与泄漏扫描。
  const extras = input.extraPack && typeof input.extraPack === 'object' && !Array.isArray(input.extraPack)
    ? input.extraPack
    : {};
  const pack = {
    ...extras,
    version: ROLE_TESTS_VERSION,
    kind: 'tester-interface-pack',
    acceptanceIds,
    contracts,
    examples,
    framework,
    allowedTestPaths,
    stubs: resolution.stubs.map((entry) => ({
      specifier: entry.specifier,
      exports: entry.exports.slice(),
      stubSource: typeof input.stubSources?.[entry.specifier] === 'string'
        ? String(input.stubSources[entry.specifier])
        : null,
    })),
    publicEntries: resolution.publicEntries.map((entry) => ({
      specifier: entry.specifier,
      exports: entry.exports.slice(),
      contractId: entry.contractId,
    })),
    notices: (Array.isArray(input.notices) ? input.notices : []).map((item) => scrubText(item, 300)),
  };

  const forbidden = collectForbiddenKeys(pack);
  if (forbidden.length) {
    return fail('PACK_FIELD_FORBIDDEN', '接口包里出现了禁止字段：' +
      forbidden.map((item) => `${item.trail}（${item.reason}）`).join('、'), { forbidden });
  }
  const serialized = JSON.stringify(pack);
  const leaks = leaksIn(serialized);
  if (leaks.length) {
    return fail('PACK_LEAK', '接口包含有绝对路径/结果栈/外链：' + leaks.map((item) => item.code).join('、'), { leaks });
  }
  pack.digest = sha256(canonical({ ...pack, digest: undefined }));
  return { ok: true, pack, resolution };
}

/**
 * 组装发给测试员的请求：工具集必须为空，历史必须为空，会话是测试员私有会话，
 * 发出的文本（wire）只含接口包与响应格式。
 */
function createTestRequest({ pack, resolution, session, tools, history } = {}) {
  if (!isRecord(pack) || pack.kind !== 'tester-interface-pack') return fail('INVALID_PACK', '缺少接口包。');
  if (Array.isArray(tools) && tools.length > 0) {
    return fail('TOOLS_NOT_EMPTY', '测试员适配器必须以空工具集调用，不能携带任何工具。', { tools });
  }
  if (tools !== undefined && tools !== null && !Array.isArray(tools)) {
    return fail('TOOLS_NOT_EMPTY', '工具集必须是数组，且只能为空数组。');
  }
  if (Array.isArray(history) && history.length > 0) {
    return fail('HISTORY_PRESENT', '测试员请求不能携带写手/宿主会话历史。');
  }
  if (history !== undefined && history !== null && !Array.isArray(history)) {
    return fail('HISTORY_PRESENT', '历史必须是数组，且只能为空数组。');
  }
  if (!isRecord(session) || !session.roleId || !session.vendor || !session.privateSessionId) {
    return fail('MISSING_SESSION', '测试员请求必须绑定私有会话（roleId / vendor / privateSessionId）。');
  }
  const normalized = normalizeResolution(resolution || {});
  if (!normalized.ok) return normalized;

  const stubSpecifiers = new Set(pack.stubs.map((entry) => entry.specifier));
  const publicSpecifiers = new Set(pack.publicEntries.map((entry) => entry.specifier));
  for (const entry of normalized.stubs) {
    if (!stubSpecifiers.has(entry.specifier)) {
      return fail('RESOLUTION_MISMATCH', `宿主解析表里的接口桩不在接口包内：${entry.specifier}`);
    }
  }
  for (const entry of normalized.publicEntries) {
    if (!publicSpecifiers.has(entry.specifier)) {
      return fail('RESOLUTION_MISMATCH', `宿主解析表里的公开入口不在接口包内：${entry.specifier}`);
    }
  }
  for (const specifier of stubSpecifiers) {
    if (!normalized.stubs.some((entry) => entry.specifier === specifier)) {
      return fail('RESOLUTION_MISMATCH', `接口包里的接口桩没有宿主解析：${specifier}`);
    }
  }
  for (const specifier of publicSpecifiers) {
    if (!normalized.publicEntries.some((entry) => entry.specifier === specifier)) {
      return fail('RESOLUTION_MISMATCH', `接口包里的公开入口没有宿主解析：${specifier}`);
    }
  }

  const responseSchema = {
    type: 'json',
    fields: { files: 'array<{ path, source, acceptanceId, cases }>', cases: 'array<{ id, name, acceptanceId, contractIds? }>' },
  };
  const wireObject = { interfacePack: pack, responseSchema };
  const wire = JSON.stringify(wireObject, null, 2);
  const leaks = leaksIn(wire);
  if (leaks.length) {
    return fail('REQUEST_LEAK', '请求文本泄漏路径/栈/外链，拒绝发出：' + leaks.map((item) => item.code).join('、'), { leaks });
  }

  const request = {
    version: ROLE_TESTS_VERSION,
    kind: 'tester-request',
    session: { roleId: String(session.roleId), vendor: String(session.vendor), privateSessionId: String(session.privateSessionId) },
    tools: [],
    history: [],
    pack,
    resolution: normalized,
    digest: sha256(wire),
  };
  return { ok: true, request, wire, digest: request.digest };
}

// ---------------------------------------------------------------- 静态导入白名单

function importLiterals(source, format) {
  if (typeof source !== 'string' || !source.trim()) {
    return fail('EMPTY_SOURCE', '测试源码为空。');
  }
  const parse = (sourceType) => acorn.parse(source, {
    ecmaVersion: 'latest',
    sourceType,
    allowReturnOutsideFunction: sourceType === 'script',
    allowHashBang: false,
  });
  let ast;
  let resolvedFormat = format;
  try {
    ast = parse(format || 'script');
  } catch (error) {
    if (format) return fail('SYNTAX_ERROR', `语法错误：${error.message.slice(0, 120)}`);
    try {
      ast = parse('module');
      resolvedFormat = 'module';
    } catch (moduleError) {
      return fail('SYNTAX_ERROR', `语法错误：${moduleError.message.slice(0, 120)}`);
    }
  }
  resolvedFormat = resolvedFormat || 'script';

  const literal = (node) => {
    if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
    return null;
  };
  const imports = [];
  const runtimeLoaders = [];
  const requireCalls = [];
  let indirect = false;
  const stack = [[ast, null, '']];
  while (stack.length) {
    const [node, parent, field] = stack.pop();
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration') {
      imports.push({ kind: 'import', specifier: literal(node.source), names: [] });
    } else if (node.type === 'ExportNamedDeclaration' && node.source) {
      imports.push({ kind: 'import', specifier: literal(node.source), names: [] });
    } else if (node.type === 'ImportExpression') {
      imports.push({ kind: 'import()', specifier: literal(node.source), names: [] });
    } else if (node.type === 'VariableDeclarator' && node.init?.type === 'CallExpression' &&
      node.init.callee.type === 'Identifier' && node.init.callee.name === 'require') {
      imports.push({ kind: 'require', specifier: literal(node.init.arguments[0]), names: destructuredNames(node.id) });
    } else if (node.type === 'ExpressionStatement' && node.expression?.type === 'CallExpression' &&
      node.expression.callee.type === 'Identifier' && node.expression.callee.name === 'require') {
      imports.push({ kind: 'require', specifier: literal(node.expression.arguments[0]), names: [] });
    } else if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'require') {
      // require('x').foo() / require('x') 作为实参：说明符不在声明语句里，单独收一次。
      const handledParent = (parent?.type === 'VariableDeclarator' && field === 'init') ||
        parent?.type === 'ExpressionStatement';
      if (!handledParent) {
        imports.push({ kind: 'require', specifier: literal(node.arguments[0]), names: [] });
      }
    } else if (node.type === 'Identifier' && node.name === 'require') {
      const directCall = parent?.type === 'CallExpression' && field === 'callee';
      const ordinaryProperty = parent?.type === 'Property' && field === 'key' && !parent.computed && !parent.shorthand;
      const memberProperty = parent?.type === 'MemberExpression' && field === 'property' && !parent.computed;
      const loaderProperty = parent?.type === 'MemberExpression' && field === 'object' &&
        ['main', 'cache', 'resolve', 'extensions'].includes(parent.computed ? literal(parent.property) : parent.property.name);
      if (!directCall && !ordinaryProperty && !memberProperty && !loaderProperty) indirect = true;
    } else if (node.type === 'Identifier' && ['createRequire', 'eval', 'Function'].includes(node.name)) {
      runtimeLoaders.push(node.name);
    } else if (node.type === 'MemberExpression' && node.computed) {
      const property = literal(node.property);
      if (property === 'createRequire') runtimeLoaders.push('createRequire');
    }
    for (const [key, child] of Object.entries(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) stack.push([item, node, key]);
      } else if (child?.type) {
        stack.push([child, node, key]);
      }
    }
  }
  if (indirect) runtimeLoaders.push('require-as-value');
  return { ok: true, format: resolvedFormat, imports, runtimeLoaders };
}

function destructuredNames(pattern) {
  if (!pattern || pattern.type !== 'ObjectPattern') return [];
  return pattern.properties
    .filter((property) => property.type === 'Property' && property.key.type === 'Identifier' && !property.computed)
    .map((property) => property.key.name);
}

function resolveRelativeSpecifier(fromFile, specifier) {
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  if (joined === '..' || joined.startsWith('../') || path.posix.isAbsolute(joined)) {
    return fail('PATH_ESCAPE', `相对导入越出项目根：${specifier}`);
  }
  return { ok: true, base: joined };
}

function candidateTargets(base) {
  const list = [base, `${base}.js`, `${base}.json`, `${base}.cjs`, `${base}.mjs`, `${base}/index.js`];
  return [...new Set(list)];
}

const BARE_NAME_RE = /^@?[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/i;

/**
 * 逐条判定导入。返回 { ok, imports, rejections }；`ok` 为假时宿主拒收整份提交。
 */
function analyzeTestSource({ source, path: testPath, resolution, pack, format } = {}) {
  const normalizedPath = normalizeRelPath(testPath);
  if (!normalizedPath.ok) return fail('INVALID_TEST_PATH', normalizedPath.detail);
  const host = normalizeResolution(resolution || {});
  if (!host.ok) return host;
  const frameworkPackages = new Set(pack?.framework?.packages || ['node:test', 'node:assert']);

  const parsed = importLiterals(source, format);
  if (!parsed.ok) return { ok: false, code: parsed.code, detail: parsed.detail, imports: [], rejections: [{ code: parsed.code, detail: parsed.detail }] };

  const bySpecifier = new Map();
  for (const entry of host.stubs) bySpecifier.set(entry.specifier, { ...entry, kind: 'stub' });
  for (const entry of host.publicEntries) {
    bySpecifier.set(entry.specifier, { ...entry, kind: 'public' });
  }
  const targetIndex = new Map();
  for (const entry of host.stubs) targetIndex.set(entry.path, { path: entry.path, kind: 'stub', specifier: entry.specifier, exports: entry.exports });
  for (const entry of host.publicEntries) targetIndex.set(entry.path, { path: entry.path, kind: 'public', specifier: entry.specifier, exports: entry.exports });
  for (const entry of host.fixtures) targetIndex.set(entry.path, { path: entry.path, kind: 'fixture', specifier: entry.path, exports: [] });

  const rejections = [];
  const imports = [];
  const note = (imported, verdict, extra = {}) => {
    imports.push({ specifier: imported.specifier, kind: imported.kind, verdict, ...extra });
  };

  for (const imported of parsed.imports) {
    if (imported.specifier === null || imported.specifier === undefined) {
      rejections.push({ code: 'NON_STATIC_IMPORT', specifier: null, detail: '导入说明符不是静态字符串，无法核对。' });
      note(imported, 'rejected');
      continue;
    }
    const specifier = String(imported.specifier);
    if (path.isAbsolute(specifier) || /^[A-Za-z]:[\\/]/.test(specifier)) {
      rejections.push({ code: 'ABSOLUTE_PATH', specifier, detail: '测试不能按绝对路径导入。' });
      continue;
    }
    if (specifier.includes('\\')) {
      rejections.push({ code: 'INVALID_SPECIFIER', specifier, detail: '导入说明符不允许反斜杠。' });
      continue;
    }
    if (TEST_FRAMEWORK_MODULES.has(specifier) || frameworkPackages.has(specifier)) {
      if (FORBIDDEN_RUNTIME_MODULES.has(specifier)) {
        rejections.push({ code: 'FORBIDDEN_RUNTIME_MODULE', specifier, detail: `${specifier} 能让测试读到实现或起进程。` });
        continue;
      }
      note(imported, 'framework', { target: specifier });
      continue;
    }
    if (FORBIDDEN_RUNTIME_MODULES.has(specifier) || (isBuiltin(specifier) && !TEST_FRAMEWORK_MODULES.has(specifier))) {
      rejections.push({ code: 'FORBIDDEN_RUNTIME_MODULE', specifier, detail: `${specifier} 不在测试框架白名单内。` });
      continue;
    }
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const relative = resolveRelativeSpecifier(normalizedPath.path, specifier);
      if (!relative.ok) {
        rejections.push({ code: relative.code, specifier, detail: relative.detail });
        continue;
      }
      const match = candidateTargets(relative.base).find((candidate) => targetIndex.has(candidate));
      if (match) {
        const target = targetIndex.get(match);
        const names = imported.names || [];
        const unknown = names.filter((name) => target.exports.length > 0 && !target.exports.includes(name));
        if (unknown.length) {
          rejections.push({
            code: 'UNREGISTERED_EXPORT',
            specifier,
            detail: `公开入口/接口桩没有登记导出：${unknown.join(', ')}`,
          });
          continue;
        }
        note(imported, target.kind, { target: target.path });
        continue;
      }
      const hitsImplementation = candidateTargets(relative.base)
        .some((candidate) => host.implementationPaths.some((prefix) => underPrefix(candidate, prefix)));
      if (hitsImplementation) {
        rejections.push({ code: 'INTERNAL_PATH', specifier, detail: `测试不能导入实现内部路径：${relative.base}` });
        continue;
      }
      rejections.push({ code: 'UNLISTED_IMPORT', specifier, detail: `导入未在接口桩/公开入口/夹具清单内：${relative.base}` });
      continue;
    }
    // 别名/包名
    let aliasTarget = null;
    let aliasSpecifier = null;
    if (host.aliases.has(specifier)) {
      aliasTarget = host.aliases.get(specifier);
      aliasSpecifier = specifier;
    } else {
      for (const [prefix, target] of host.aliases) {
        if (specifier.startsWith(prefix.replace(/\/+$/, '') + '/')) {
          aliasTarget = target.replace(/\/+$/, '') + '/' + specifier.slice(prefix.replace(/\/+$/, '').length + 1);
          aliasSpecifier = prefix;
          break;
        }
      }
    }
    if (aliasTarget) {
      const targetPath = path.posix.normalize(aliasTarget);
      const registered = targetIndex.get(targetPath);
      if (!registered) {
        const inside = path.posix.isAbsolute(targetPath) ||
          host.implementationPaths.some((prefix) => underPrefix(targetPath, prefix));
        rejections.push({
          code: 'DEEP_ALIAS',
          specifier,
          detail: inside
            ? `别名 ${aliasSpecifier} 指向实现内部，深别名不放行：${targetPath}`
            : `别名没有登记为公开入口/接口桩：${targetPath}`,
        });
        continue;
      }
      const aliasNames = imported.names || [];
      const unknownAlias = aliasNames.filter((name) => registered.exports.length > 0 && !registered.exports.includes(name));
      if (unknownAlias.length) {
        rejections.push({
          code: 'UNREGISTERED_EXPORT',
          specifier,
          detail: `公开入口/接口桩没有登记导出：${unknownAlias.join(', ')}`,
        });
        continue;
      }
      note(imported, registered.kind, { target: targetPath });
      continue;
    }
    if (BARE_NAME_RE.test(specifier) && !specifier.startsWith('.')) {
      rejections.push({ code: 'UNLISTED_PACKAGE', specifier, detail: `包 ${specifier} 不在测试框架白名单内。` });
      continue;
    }
    rejections.push({ code: 'UNLISTED_IMPORT', specifier, detail: `无法静态归类的导入：${specifier}` });
  }

  for (const loader of parsed.runtimeLoaders) {
    rejections.push({ code: 'NON_STATIC_IMPORT', specifier: null, detail: `使用了运行期装载器：${loader}` });
  }

  const assertion = checkAssertionQuality(source);
  return {
    ok: rejections.length === 0 && assertion.findings.length === 0,
    format: parsed.format,
    imports,
    rejections,
    assertions: assertion,
  };
}

const WEAK_ASSERTION_PATTERNS = [
  { re: /(^|[^\w.])test\.(skip|todo)\s*\(/m, code: 'SKIPPED_CASE', detail: '提交了被跳过的用例。' },
  { re: /(^|[^\w.])it\.(skip|todo)\s*\(/m, code: 'SKIPPED_CASE', detail: '提交了被跳过的用例。' },
  { re: /(^|[^\w.])describe\.(skip|todo)\s*\(/m, code: 'SKIPPED_CASE', detail: '提交了被跳过的用例组。' },
  { re: /\bx(it|describe)\s*\(/m, code: 'SKIPPED_CASE', detail: '提交了被跳过的用例。' },
  { re: /assert\.ok\(\s*true\s*[,)]/m, code: 'WEAK_ASSERTION', detail: 'assert.ok(true) 不验证任何东西。' },
  { re: /assert\.equal\(\s*(true\s*,\s*true|1\s*,\s*1|0\s*,\s*0)\s*\)/m, code: 'WEAK_ASSERTION', detail: '常量自比的断言恒真。' },
  { re: /catch\s*\([^)]*\)\s*\{\s*\}/m, code: 'WEAK_ASSERTION', detail: '空 catch 吞掉了错误。' },
  { re: /catch\s*\{\s*\}/m, code: 'WEAK_ASSERTION', detail: '空 catch 吞掉了错误。' },
];

function checkAssertionQuality(source) {
  const findings = [];
  for (const pattern of WEAK_ASSERTION_PATTERNS) {
    if (pattern.re.test(source)) findings.push({ code: pattern.code, detail: pattern.detail });
  }
  if (!/\bassert\b|\.assert\b|t\.assert\b/.test(source)) {
    findings.push({ code: 'NO_ASSERTION', detail: '源码里没有任何断言。' });
  }
  return { findings };
}

// ---------------------------------------------------------------- 提交与冻结重验

function normalizeCases(cases, acceptanceIds) {
  if (!Array.isArray(cases) || cases.length === 0) {
    return fail('NO_CASES', '测试文件必须列出可映射到验收 ID 的用例。');
  }
  const normalized = [];
  const ids = new Set();
  for (const raw of cases) {
    if (!isRecord(raw)) return fail('INVALID_CASE', '用例必须是对象。');
    const id = String(raw.id || '').trim();
    const name = String(raw.name || raw.testName || '').trim();
    const acceptanceId = String(raw.acceptanceId || '').trim();
    if (!id || !name) return fail('INVALID_CASE', '用例必须写明 id 与 name。');
    if (ids.has(id)) return fail('DUPLICATE_CASE', `用例 ID 重复：${id}`);
    ids.add(id);
    if (!acceptanceIds.includes(acceptanceId)) {
      return fail('UNKNOWN_ACCEPTANCE', `用例 ${id} 引用了未登记的验收 ID：${acceptanceId || '(空)'}`);
    }
    const contractIds = Array.isArray(raw.contractIds) ? raw.contractIds.map(String) : [];
    normalized.push({ id, name, acceptanceId, contractIds });
  }
  return { ok: true, cases: normalized };
}

/**
 * 宿主验收一份测试提交：路径必须在获批清单、源码过白名单、用例映射到验收 ID、
 * 用例名要真出现在源码里、发现规则与归属表都要核。
 */
function createSubmission({ pack, request, resolution, files, aliases, discovery, table, stage = null } = {}) {
  if (!isRecord(pack) || pack.kind !== 'tester-interface-pack') return fail('INVALID_PACK', '缺少接口包。');
  if (request && request.digest && pack.digest && request.pack?.digest !== pack.digest) {
    return fail('PACK_MISMATCH', '提交绑定的接口包与当前接口包不一致。');
  }
  const host = normalizeResolution(resolution || {});
  if (!host.ok) return host;
  if (!Array.isArray(files) || files.length === 0) return fail('EMPTY_SUBMISSION', '提交没有任何文件。');
  if (files.length > 32) return fail('TOO_MANY_FILES', '单次提交文件过多。');

  const allowed = new Set(pack.allowedTestPaths);
  const submissionFiles = [];
  const blockers = [];
  for (const raw of files) {
    if (!isRecord(raw)) return fail('INVALID_SUBMISSION', '提交的文件必须是对象。');
    const normalizedPath = normalizeRelPath(raw.path);
    if (!normalizedPath.ok) return fail(normalizedPath.code, normalizedPath.detail, { path: raw.path });
    if (!allowed.has(normalizedPath.path)) {
      blockers.push({ code: 'PATH_NOT_ALLOWED', path: normalizedPath.path, detail: '测试文件不在获批路径清单内。' });
      continue;
    }
    const analyzed = analyzeTestSource({
      source: raw.source,
      path: normalizedPath.path,
      resolution: host,
      pack,
    });
    if (!analyzed.ok) {
      const codes = [...analyzed.rejections.map((item) => item.code), ...analyzed.assertions.findings.map((item) => item.code)];
      blockers.push({
        code: 'SOURCE_REJECTED',
        path: normalizedPath.path,
        detail: `静态导入/断言检查未通过：${[...new Set(codes)].join(', ')}`,
        rejections: analyzed.rejections,
        assertions: analyzed.assertions.findings,
      });
      continue;
    }
    const acceptanceId = String(raw.acceptanceId || '').trim();
    if (!pack.acceptanceIds.includes(acceptanceId)) {
      blockers.push({ code: 'UNKNOWN_ACCEPTANCE', path: normalizedPath.path, detail: `验收 ID 未登记：${acceptanceId || '(空)'}` });
      continue;
    }
    const cases = normalizeCases(raw.cases, pack.acceptanceIds);
    if (!cases.ok) {
      blockers.push({ code: cases.code, path: normalizedPath.path, detail: cases.detail });
      continue;
    }
    const caseBlocks = cases.cases.filter((item) => item.acceptanceId !== acceptanceId);
    if (caseBlocks.length) {
      blockers.push({
        code: 'CASE_ACCEPTANCE_MISMATCH',
        path: normalizedPath.path,
        detail: `文件验收 ID ${acceptanceId} 与用例 ${caseBlocks.map((item) => item.id).join(',')} 不一致。`,
      });
      continue;
    }
    const missing = cases.cases.filter((item) => !String(raw.source).includes(item.name));
    if (missing.length) {
      blockers.push({
        code: 'CASE_NOT_IN_SOURCE',
        path: normalizedPath.path,
        detail: `用例名没有出现在源码里：${missing.map((item) => item.name).join(', ')}`,
      });
      continue;
    }
    const resolved = {};
    for (const item of analyzed.imports) {
      resolved[item.specifier] = item.target || item.specifier;
    }
    submissionFiles.push({
      path: normalizedPath.path,
      digest: sha256(String(raw.source)),
      source: String(raw.source),
      acceptanceId,
      cases: cases.cases,
      contractIds: [...new Set(cases.cases.flatMap((item) => item.contractIds))],
      imports: analyzed.imports,
      resolved,
    });
  }

  if (blockers.length === 0) {
    const discovered = checkTestDiscovery({ files: submissionFiles.map((item) => item.path), discovery });
    if (!discovered.ok) blockers.push(...discovered.blockers);
  }
  if (blockers.length === 0 && table) {
    for (const item of submissionFiles) {
      const ownership = attributeTestArtifact({ table, path: item.path, stage, acceptanceIds: pack.acceptanceIds });
      if (!ownership.ok) {
        blockers.push({ code: ownership.code, path: item.path, detail: ownership.detail });
      }
    }
  }
  if (blockers.length > 0) return { ok: false, code: blockers[0].code, detail: blockers[0].detail, blockers };

  return {
    ok: true,
    submission: {
      version: ROLE_TESTS_VERSION,
      packDigest: pack.digest || null,
      requestDigest: request?.digest || null,
      contractDigests: Object.fromEntries(pack.contracts.map((contract) => [contract.id, contract.digest])),
      files: submissionFiles.map(({ source, ...rest }) => rest),
      sources: Object.fromEntries(submissionFiles.map((item) => [item.path, item.source])),
      aliases: [...host.aliases.entries()],
      implementationPaths: host.implementationPaths,
      createdAt: null,
    },
  };
}

function checkTestDiscovery({ files, discovery } = {}) {
  if (!isRecord(discovery)) {
    return { ok: false, code: 'DISCOVERY_UNKNOWN', detail: '没有冻结的测试发现规则，不能判定新增测试会被跑到。', blockers: [{ code: 'DISCOVERY_UNKNOWN', detail: '发现规则缺失。' }] };
  }
  if (discovery.frozen !== true) {
    return {
      ok: false,
      code: 'DISCOVERY_UNFROZEN',
      detail: '测试发现规则未被冻结；候选不得改测试命令或发现规则。',
      blockers: [{ code: 'DISCOVERY_UNFROZEN', detail: '发现规则未冻结。' }],
    };
  }
  const discovered = new Set((Array.isArray(discovery.discovered) ? discovery.discovered : []).map(toPosix));
  const entry = isRecord(discovery.entry) ? discovery.entry : null;
  const results = [];
  const blockers = [];
  for (const file of files) {
    const normalized = normalizeRelPath(file);
    if (!normalized.ok) {
      blockers.push({ code: normalized.code, path: String(file), detail: normalized.detail });
      continue;
    }
    if (discovered.has(normalized.path)) {
      results.push({ path: normalized.path, discovered: true, separate: false });
      continue;
    }
    if (entry && entry.approved === true && toPosix(entry.path || '') === normalized.path) {
      results.push({ path: normalized.path, discovered: false, separate: true });
      continue;
    }
    blockers.push({
      code: 'TEST_NOT_DISCOVERED',
      path: normalized.path,
      detail: '冻结的测试命令发现不到该文件，且没有获批的固定入口单独执行。',
    });
  }
  return { ok: blockers.length === 0, files: results, blockers };
}

function isTestArtifactPath(relPath) {
  const rel = toPosix(relPath);
  if (/(^|\/)(test|tests|__tests__)\//.test(rel)) return true;
  if (/\.(test|spec)\.[cm]?js$/.test(rel)) return true;
  return false;
}

/**
 * 测试与夹具归属：只查 R11-C2 的归属表（buildScopeTable 的结果）。
 * 测试员只拥有自己的测试路径；公共测试入口与既有保护路径不在表里，自然读不到写权。
 */
function attributeTestArtifact({ table, path: relPath, stage = null, acceptanceIds = null } = {}) {
  if (!table || table.ok !== true || !(table.byKey instanceof Map)) {
    return fail('INVALID_TABLE', '归属表不可用（请用 project/role-scope.js 的 buildScopeTable）。');
  }
  const profile = table.profile || {};
  const normalized = normalizeScopePath(relPath, profile);
  if (!normalized.ok) return fail(normalized.error, normalized.detail);
  const entry = table.byKey.get(normalized.key);
  if (!entry) {
    return fail('NOT_IN_SCOPE', `${normalized.path} 不在归属表内：公共测试入口与既有保护路径保持只读。`, { path: normalized.path });
  }
  if (entry.role !== 'tester') {
    return fail('NOT_TESTER', `${normalized.path} 归属 ${entry.taskId}（${entry.role}），测试员不能接管。`, {
      path: normalized.path,
      owner: entry.taskId,
      role: entry.role,
    });
  }
  if (stage && entry.stage !== stage) {
    return fail('STAGE_MISMATCH', `${normalized.path} 归属阶段 ${entry.stage}，不是 ${stage}。`, { path: normalized.path });
  }
  if (Array.isArray(acceptanceIds) && !acceptanceIds.includes(entry.acceptanceId)) {
    return fail('UNKNOWN_ACCEPTANCE', `${normalized.path} 的验收 ID ${entry.acceptanceId} 未登记。`, { path: normalized.path });
  }
  return { ok: true, kind: isTestArtifactPath(entry.path) ? 'test' : 'fixture', entry };
}

/**
 * 接口重签：契约签名变了，用旧契约写的测试一律作废，必须重新审查与生成。
 * 只读调用 R11-C1 的 compareContracts。
 */
function invalidateTestsOnContractChange({ pack, contractsAfter, submission } = {}) {
  if (!isRecord(pack)) return fail('INVALID_PACK', '缺少接口包。');
  const before = pack.contracts.map((contract) => ({
    from: contract.fromModule, to: contract.toModule, id: contract.id, signature: contract.signature,
  }));
  const after = (Array.isArray(contractsAfter) ? contractsAfter : []).map((contract) => ({
    from: String(contract.fromModule || contract.from || ''),
    to: String(contract.toModule || contract.to || ''),
    id: String(contract.id || ''),
    signature: contract.signature === undefined ? {} : contract.signature,
  }));
  const compared = compareContracts(before, after);
  if (!compared.known) {
    return { ok: false, code: 'CONTRACT_UNKNOWN', detail: '契约无法确定性比较，全部测试按失效处理。', changes: [], invalidated: (submission?.files || []).map((file) => file.path) };
  }
  if (compared.changes.length === 0) return { ok: true, changes: [], invalidated: [] };

  const changed = new Set(compared.changes.map((change) => change.id));
  const invalidated = [];
  for (const file of submission?.files || []) {
    const bound = file.contractIds && file.contractIds.length ? file.contractIds : [...changed];
    if (bound.some((id) => changed.has(id))) invalidated.push(file.path);
  }
  return {
    ok: false,
    code: 'TEST_STALE_CONTRACT',
    detail: '接口已重签，旧契约下生成的测试失效：' + compared.changes.map((change) => `${change.id}:${change.status}`).join('、'),
    changes: compared.changes,
    invalidated,
  };
}

/**
 * 冻结后在**实际**冻结树上重验：源码哈希、每个说明符的解析目标、接口桩/公开入口内容、
 * 发现规则、契约、归属。同名入口被换掉（解析目标变了）会被抓。
 */
function reverifyAtFreeze({
  submission, root, resolution, pack, discovery, table, contractsAfter,
  stage = null, caseInsensitive = false, manifest = null,
} = {}) {
  if (!isRecord(submission) || !Array.isArray(submission.files)) return fail('INVALID_SUBMISSION', '缺少提交记录。');
  if (typeof root !== 'string' || !root) return fail('INVALID_ROOT', '缺少冻结树根目录。');
  const host = normalizeResolution(resolution || {});
  if (!host.ok) return host;
  const blockers = [];
  const fs = require('node:fs');

  for (const file of submission.files) {
    const source = submission.sources?.[file.path];
    let disk;
    try {
      disk = fs.readFileSync(path.join(root, ...file.path.split('/')), 'utf8');
    } catch {
      blockers.push({ code: 'SOURCE_MISSING', path: file.path, detail: '冻结树里找不到提交的测试文件。' });
      continue;
    }
    if (sha256(disk) !== file.digest || (typeof source === 'string' && disk !== source)) {
      blockers.push({ code: 'SOURCE_CHANGED', path: file.path, detail: '冻结树里的测试源码与验收过的字节不一致。' });
    }
  }

  const aliases = new Map(submission.aliases || []);
  let graph = null;
  try {
    graph = buildDependencyGraph({
      root,
      entries: submission.files.map((file) => file.path),
      aliases: new Map([...aliases].map(([specifier, target]) => [
        specifier,
        typeof target === 'string' ? { target } : target,
      ])),
      complete: true,
      caseInsensitive,
    });
  } catch (error) {
    blockers.push({ code: 'RESOLUTION_UNSTABLE', detail: `冻结树依赖解析失败：${error.reason || error.message}` });
  }

  if (graph) {
    for (const file of submission.files) {
      const key = graph.keyOf(file.path);
      const edges = graph.direct.get(key) || [];
      const opaque = graph.opaque.get(key) || [];
      if (opaque.length) {
        blockers.push({
          code: 'RESOLUTION_UNSTABLE',
          path: file.path,
          detail: '冻结时出现不能静态确定的导入：' + opaque.map((edge) => edge.specifier || edge.kind).join('、'),
        });
      }
      const resolvedNow = new Map();
      for (const edge of edges) {
        if (!['import', 'require', 'import()'].includes(edge.kind)) continue;
        resolvedNow.set(edge.specifier, edge.to);
      }
      const recorded = file.resolved || {};
      for (const [specifier, target] of Object.entries(recorded)) {
        if (!resolvedNow.has(specifier)) {
          blockers.push({ code: 'RESOLUTION_CHANGED', path: file.path, detail: `说明符 ${specifier} 冻结后不再被解析。` });
          continue;
        }
        const now = resolvedNow.get(specifier);
        const expected = target === specifier && specifier.startsWith('node:') ? specifier : target;
        if (now !== expected) {
          blockers.push({
            code: 'RESOLUTION_CHANGED',
            path: file.path,
            detail: `说明符 ${specifier} 提交时解析到 ${expected}，冻结时解析到 ${now}（同名入口被换掉）。`,
          });
        }
      }
      for (const specifier of resolvedNow.keys()) {
        if (!own(recorded, specifier)) {
          blockers.push({ code: 'RESOLUTION_CHANGED', path: file.path, detail: `冻结时多出未验收的导入：${specifier}` });
        }
      }
    }
  }

  for (const target of [...host.stubs, ...host.publicEntries]) {
    if (!target.digest) continue;
    let content = null;
    try {
      content = fs.readFileSync(path.join(root, ...target.path.split('/')), 'utf8');
    } catch {
      blockers.push({ code: 'TARGET_MISSING', path: target.path, detail: `冻结树里缺少 ${target.specifier} 的实体。` });
      continue;
    }
    if (sha256(content) !== target.digest) {
      blockers.push({ code: 'TARGET_CONTENT_CHANGED', path: target.path, detail: `${target.specifier} 的承诺内容被换掉。` });
    }
  }

  for (const item of Array.isArray(manifest) ? manifest : []) {
    const rel = toPosix(String(item && item.path || ''));
    const expected = item && (item.sha256 || item.digest);
    if (!rel || typeof expected !== 'string') {
      blockers.push({ code: 'MANIFEST_INVALID', detail: '运行清单条目缺少路径或摘要。' });
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(path.join(root, ...rel.split('/')));
    } catch {
      blockers.push({ code: 'SCRATCH_MISSING', path: rel, detail: `冻结树里缺少适配器生成的 ${rel}。` });
      continue;
    }
    if (crypto.createHash('sha256').update(content).digest('hex') !== expected) {
      blockers.push({ code: 'SCRATCH_CHANGED', path: rel, detail: `${rel} 与适配器生成时的字节不一致。` });
    }
  }

  if (discovery) {
    const found = checkTestDiscovery({ files: submission.files.map((file) => file.path), discovery });
    if (!found.ok) blockers.push(...found.blockers);
  }
  if (table) {
    for (const file of submission.files) {
      const ownership = attributeTestArtifact({ table, path: file.path, stage, acceptanceIds: pack?.acceptanceIds });
      if (!ownership.ok) blockers.push({ code: ownership.code, path: file.path, detail: ownership.detail });
    }
  }
  if (pack && Array.isArray(contractsAfter)) {
    const stale = invalidateTestsOnContractChange({ pack, contractsAfter, submission });
    if (!stale.ok) {
      blockers.push({ code: stale.code, detail: stale.detail, invalidated: stale.invalidated });
    }
  }

  return {
    ok: blockers.length === 0,
    code: blockers[0]?.code || null,
    detail: blockers[0]?.detail || null,
    blockers,
  };
}

// ---------------------------------------------------------------- 诊断脱敏

function categorize(input) {
  const explicit = String(input?.category || '').trim();
  if (DIAGNOSTIC_CATEGORIES.has(explicit)) return explicit;
  const error = input?.error;
  const code = String((error && (error.code || error.name)) || input?.code || '');
  if (/SyntaxError/i.test(code) || /SYNTAX/.test(code)) return 'test-syntax';
  if (/TimeoutError|ETIMEDOUT|TIMEOUT/i.test(code)) return 'timeout';
  if (/^IMPORT_|SOURCE_REJECTED|DEEP_ALIAS|INTERNAL_PATH|UNLISTED_|NON_STATIC/.test(code)) return 'import-rejected';
  if (/AssertionError|ERR_ASSERTION/i.test(code)) return 'assertion-failed';
  if (/CASE_|NO_CASES/.test(code)) return 'case-mapping';
  if (/stub|STUB/.test(code)) return 'stub-contract-mismatch';
  if (/FAIL|ERROR/i.test(code)) return 'framework-error';
  return 'unknown';
}

/**
 * 回传给测试员的诊断：固定类别 + 用例 ID + 脱敏后的一行说明。
 * 绝不带原始失败栈、源码、真实输出、实现路径。
 */
function sanitizeDiagnostic(input = {}) {
  const category = categorize(input);
  const caseIds = Array.isArray(input.caseIds) ? input.caseIds.map(String) : [];
  const source = input.detail !== undefined ? input.detail
    : input.message !== undefined ? input.message
      : input.error ? String(input.error.message || '') : '';
  return {
    category,
    caseIds,
    detail: scrubText(source),
    stubReproducible: category !== 'unknown',
  };
}

// ---------------------------------------------------------------- 厂商选择

function normalizeVendorId(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function makeVendorRegistry(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return fail('EMPTY_REGISTRY', '厂商注册表为空。');
  const registry = new Map();
  const byAlias = new Map();
  for (const raw of entries) {
    if (!isRecord(raw)) return fail('INVALID_REGISTRY', '厂商条目必须是对象。');
    const id = normalizeVendorId(raw.id || raw.vendor);
    if (!id) return fail('INVALID_REGISTRY', '厂商条目必须写明 id。');
    // R11-I4H ①：uncertain 与 unknown 一样不能当厂商登记——未核实的家族没有资格参与选角。
    if (id === 'unknown' || id === 'uncertain') return fail('INVALID_REGISTRY', `${id} 不能登记成厂商。`);
    if (registry.has(id)) return fail('DUPLICATE_VENDOR', `厂商重复登记：${id}`);
    const family = normalizeVendorId(raw.family || raw.modelFamily);
    if (!family) return fail('INVALID_REGISTRY', `厂商 ${id} 没有模型家族。`);
    if (family === 'unknown' || family === 'uncertain') {
      return fail('INVALID_REGISTRY', `厂商 ${id} 的模型家族未经核实（${family}），不能登记。`);
    }
    const entry = {
      id,
      family,
      familyAliases: (Array.isArray(raw.familyAliases) ? raw.familyAliases : []).map(normalizeVendorId),
      label: raw.label ? String(raw.label) : id,
      verified: raw.verified !== false,
    };
    registry.set(id, entry);
    // 家族名不进别名表：同家族可以有多个外壳/厂商，家族只在冲突判定里比较。
    for (const alias of [id, ...(Array.isArray(raw.aliases) ? raw.aliases : []), ...entry.familyAliases]) {
      const key = normalizeVendorId(alias);
      if (!key) continue;
      const existing = byAlias.get(key);
      if (existing && existing !== id) return fail('VENDOR_ALIAS_COLLISION', `别名 ${key} 同时指向 ${existing} 与 ${id}`);
      byAlias.set(key, id);
    }
  }
  return { ok: true, registry, byAlias };
}

function resolveVendor(registry, raw) {
  if (!registry || !(registry.registry instanceof Map)) return fail('INVALID_REGISTRY', '注册表不可用。');
  if (raw === null || raw === undefined || raw === '') return fail('UNKNOWN_VENDOR', '没有给出厂商。');
  const declared = isRecord(raw) ? raw : { vendor: raw };
  const key = normalizeVendorId(declared.vendor || declared.id || declared.vendorId);
  if (!key || key === 'unknown' || key === 'uncertain') return fail('UNKNOWN_VENDOR', `厂商不明：${key || '(空)'}`);
  const id = registry.byAlias.get(key) || (registry.registry.has(key) ? key : null);
  if (!id) return fail('UNKNOWN_VENDOR', `厂商未登记：${key}`);
  const entry = registry.registry.get(id);
  if (!entry || entry.verified !== true || !entry.family) {
    return fail('UNKNOWN_VENDOR', `厂商 ${id} 的模型家族未经核实。`);
  }
  if (entry.family === 'unknown' || entry.family === 'uncertain') {
    return fail('UNKNOWN_VENDOR', `厂商 ${id} 的模型家族未经核实（${entry.family}）。`);
  }
  const declaredFamily = normalizeVendorId(declared.modelFamily || declared.family);
  if (declaredFamily && declaredFamily !== entry.family && !entry.familyAliases.includes(declaredFamily)) {
    return fail('VENDOR_FAMILY_MISMATCH', `${declared.roleId || id} 自称家族 ${declaredFamily}，注册表登记的是 ${entry.family}。`);
  }
  return { ok: true, vendor: id, family: entry.family };
}

/**
 * 写手集合 W、测试员 T、复核员 R 两两异厂；unknown 与未核实厂商直接拒绝；
 * 单一实现写手的分工项目也至少需要三家可核实厂商。
 */
function selectRoleVendors({ writers, testers, reviewers, contributors = [], registry } = {}) {
  const resolvedRegistry = registry && registry.registry instanceof Map ? registry : makeVendorRegistry(registry);
  if (!resolvedRegistry.ok) return resolvedRegistry;

  // 候选池本身就得攒够三家可核实的模型家族；只登记两家的项目连排班都排不开。
  const verifiedFamilies = new Set();
  for (const entry of resolvedRegistry.registry.values()) {
    if (entry.verified === true && entry.family) verifiedFamilies.add(entry.family);
  }
  if (verifiedFamilies.size < 3) {
    return fail('INSUFFICIENT_VENDORS', `异厂分工至少需要三家可核实的模型家族，注册表里只有 ${verifiedFamilies.size} 家。`, {
      families: [...verifiedFamilies].sort(),
    });
  }

  const groups = { writers, testers, reviewers };
  for (const name of VENDOR_ROLE_SETS) {
    if (!Array.isArray(groups[name]) || groups[name].length === 0) {
      return fail('MISSING_ROLE', `缺少${name === 'writers' ? '实现写手' : name === 'testers' ? '测试员' : '复核员'}。`);
    }
  }

  // R11-I4G ①：选角侧的自有 toolId 必须**规范化前**按原始字段校验，与实装侧同口径——
  // 只有键真的不存在才算「没点名」；显式 undefined / 空串 / 纯空白 / 数字 / null 一律拒，
  // 不能悄悄归一成缺省，否则「点位工具」与「没点名」在绑定层看起来一模一样。
  const readPartyToolId = (party, roleId) => {
    if (!Object.hasOwn(party, 'toolId')) return { ok: true, present: false, value: null };
    const raw = party.toolId;
    if (typeof raw !== 'string' || !raw.trim()) {
      return fail('INVALID_PARTY', `${roleId} 的 toolId 必须是点了名的工具 ID；要按模型匹配请把该字段整个去掉。`, {
        reason: 'PARTY_TOOL_ID_INVALID',
        roleId,
        toolIdType: raw === null ? 'null' : typeof raw,
        toolIdValue: typeof raw === 'string' ? raw : null,
      });
    }
    return { ok: true, present: true, value: raw.trim() };
  };

  const resolved = { writers: [], testers: [], reviewers: [], contributors: [] };
  const roleIds = new Set();
  const resolveGroup = (name, list) => {
    for (const party of list) {
      if (!isRecord(party)) return fail('INVALID_PARTY', `${name} 的成员必须是对象。`);
      const roleId = String(party.roleId || party.id || '').trim();
      if (!roleId) return fail('MISSING_ROLE_ID', `${name} 的成员必须写明 roleId。`);
      if (roleIds.has(roleId)) return fail('DUPLICATE_ROLE', `角色重复登记：${roleId}`);
      roleIds.add(roleId);
      const toolIdRead = readPartyToolId(party, roleId);
      if (!toolIdRead.ok) return toolIdRead;
      const vendor = resolveVendor(resolvedRegistry, { ...party, roleId });
      if (!vendor.ok) return vendor;
      const partyOut = {
        roleId,
        vendor: vendor.vendor,
        family: vendor.family,
        toolShell: party.toolShell ? String(party.toolShell) : null,
      };
      // R11-I4F ③：选角规范化必须保留点名的工具。过去这里只留家族，绑定就退化成
      // 「同一家族里随便哪个工具都算对上」，同家族点名 tool-A、实装选中 tool-B 也过。
      // R11-I4G ①：规范化结果里**不能**写 toolId: null——那会被下一次校验当成「显式无效值」而自锁；
      // 没点名就直接不带这个键（缺省 = 按模型匹配）。
      if (toolIdRead.present) partyOut.toolId = toolIdRead.value;
      resolved[name].push(partyOut);
    }
    return { ok: true };
  };
  for (const name of VENDOR_ROLE_SETS) {
    const group = resolveGroup(name, groups[name]);
    if (!group.ok) return group;
  }
  for (const party of contributors) {
    if (!isRecord(party)) return fail('INVALID_PARTY', 'contributors 的成员必须是对象。');
    const roleId = String(party.roleId || party.id || '').trim();
    if (!roleId) return fail('MISSING_ROLE_ID', 'contributors 的成员必须写明 roleId。');
    if (roleIds.has(roleId)) return fail('DUPLICATE_ROLE', `角色重复登记：${roleId}`);
    roleIds.add(roleId);
    const scope = String(party.contributesTo || '').trim();
    if (scope !== 'implementation' && scope !== 'tests') {
      return fail('CONTRIBUTOR_SCOPE_UNKNOWN', `${roleId} 必须写明 contributesTo（implementation / tests）。`);
    }
    const toolIdRead = readPartyToolId(party, roleId);
    if (!toolIdRead.ok) return toolIdRead;
    const vendor = resolveVendor(resolvedRegistry, { ...party, roleId });
    if (!vendor.ok) return vendor;
    const contributorOut = { roleId, vendor: vendor.vendor, family: vendor.family, contributesTo: scope };
    if (toolIdRead.present) contributorOut.toolId = toolIdRead.value;
    resolved.contributors.push(contributorOut);
  }

  // 判定一律按**实际模型家族**：工具外壳、厂商名、自报家族都不能改变这一层。
  const implementationParties = [
    ...resolved.writers,
    ...resolved.contributors.filter((party) => party.contributesTo === 'implementation'),
  ];
  const testParties = [
    ...resolved.testers,
    ...resolved.contributors.filter((party) => party.contributesTo === 'tests'),
  ];
  const reviewParties = [...resolved.reviewers];
  const familiesOf = (parties) => new Set(parties.map((party) => party.family));
  const vendorsOf = (parties) => new Set(parties.map((party) => party.vendor));
  const roleGroups = [
    { name: '实现侧', parties: implementationParties },
    { name: '测试侧', parties: testParties },
    { name: '复核侧', parties: reviewParties },
  ];

  const conflicts = [];
  for (let left = 0; left < roleGroups.length; left += 1) {
    for (let right = left + 1; right < roleGroups.length; right += 1) {
      const leftGroup = roleGroups[left];
      const rightGroup = roleGroups[right];
      const leftFamilies = familiesOf(leftGroup.parties);
      const rightFamilies = familiesOf(rightGroup.parties);
      for (const family of leftFamilies) {
        if (!rightFamilies.has(family)) continue;
        const a = leftGroup.parties.find((party) => party.family === family);
        const b = rightGroup.parties.find((party) => party.family === family);
        conflicts.push({
          code: 'SAME_VENDOR',
          family,
          vendors: [...new Set([a?.vendor, b?.vendor].filter(Boolean))],
          roles: [a?.roleId, b?.roleId].filter(Boolean),
          detail: `${a?.roleId}（${leftGroup.name}）与 ${b?.roleId}（${rightGroup.name}）同属模型家族 ${family}，异厂约束被规避。`,
        });
      }
    }
  }
  if (conflicts.length) {
    return fail(conflicts[0].code, conflicts[0].detail, { conflicts });
  }

  // 冲突为空意味着三组角色的家族集合两两不相交，候选池又已核实过三家，故此处不必再兜底。
  const implementationFamilies = familiesOf(implementationParties);
  const testFamilies = familiesOf(testParties);
  const reviewFamilies = familiesOf(reviewParties);
  const distinctFamilies = new Set([...implementationFamilies, ...testFamilies, ...reviewFamilies]);
  return {
    ok: true,
    version: ROLE_TESTS_VERSION,
    selection: {
      writers: resolved.writers,
      testers: resolved.testers,
      reviewers: resolved.reviewers,
      contributors: resolved.contributors,
      implementationVendors: [...vendorsOf(implementationParties)],
      testVendors: [...vendorsOf(testParties)],
      reviewVendors: [...vendorsOf(reviewParties)],
      implementationFamilies: [...implementationFamilies],
      testFamilies: [...testFamilies],
      reviewFamilies: [...reviewFamilies],
      distinctFamilies: [...distinctFamilies],
    },
  };
}

module.exports = {
  ROLE_TESTS_VERSION,
  TEST_FRAMEWORK_MODULES,
  FORBIDDEN_RUNTIME_MODULES,
  DIAGNOSTIC_CATEGORIES,
  leaksIn,
  scrubText,
  normalizeResolution,
  buildInterfacePack,
  createTestRequest,
  analyzeTestSource,
  checkAssertionQuality,
  createSubmission,
  checkTestDiscovery,
  isTestArtifactPath,
  attributeTestArtifact,
  invalidateTestsOnContractChange,
  reverifyAtFreeze,
  sanitizeDiagnostic,
  makeVendorRegistry,
  resolveVendor,
  selectRoleVendors,
};
