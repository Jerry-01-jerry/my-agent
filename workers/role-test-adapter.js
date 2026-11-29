'use strict';

// R11-D 宿主侧适配器：把接口包变成一次可复现的测试运行环境。
//
// 职责边界：
// ① 校验宿主解析表：接口桩/公开入口/夹具的真实路径必须落在项目内、实体存在、
//    摘要一致（`verifyHostResolution`）；
// ② 只生成**接口桩**与入口映射表，写到 `test-support/<packDigest前 8 位>/` 下，
//    绝不改写实现路径，也绝不把实现源码塞给测试员（`planScratch`）；
// ③ 落盘前复查整份计划：摘要可重算、入口覆盖齐全、没有实现路径、没有路径/栈/外链
//    泄漏（`validateProposal`），再按"只新建、内容冲突即拒"的规则写盘
//    （`materializeScratch`）。
//
// 运行期：测试在冻结树副本里跑，接口桩按逻辑 specifier 由映射表指过去；未装弹的桩
// 抛 `STUB_NOT_ARMED`，不回落实现。本文件不发任何模型调用，也不执行测试。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ROLE_TESTS_VERSION, normalizeResolution, leaksIn, scrubText } = require('../project/role-tests');

const ADAPTER_VERSION = 'r11-test-adapter-v1';
const SCRATCH_PREFIX = 'test-support';
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import',
  'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true',
  'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'await',
  'implements', 'interface', 'package', 'private', 'protected', 'public', 'arguments', 'eval',
]);

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const toPosix = (value) => String(value).replace(/\\/g, '/');

function fail(code, detail, extra = {}) {
  return { ok: false, code, detail, ...extra };
}

function underPrefix(rel, prefix) {
  const normalized = toPosix(prefix).replace(/\/+$/, '');
  if (!normalized) return false;
  return rel === normalized || rel.startsWith(normalized + '/');
}

function slugFor(specifier) {
  const digest = sha256(String(specifier)).slice(0, 8);
  const head = toPosix(String(specifier)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return `${head || 'stub'}-${digest}`;
}

/**
 * 建议的暂存目录：只由接口包的稳定内容（验收 ID、契约 ID、获批测试路径）决定，
 * 同一份接口重复构建得到同一目录，便于复现与清理。适配器不强制目录名，
 * 但要求所有桩与入口表都落在 `test-support/` 下。
 */
function scratchDirFor(pack) {
  const seed = JSON.stringify([
    (pack?.acceptanceIds || []).slice().sort(),
    (pack?.contracts || []).map((contract) => contract.id).slice().sort(),
    (pack?.allowedTestPaths || []).slice().sort(),
  ]);
  return `${SCRATCH_PREFIX}/${sha256(seed).slice(0, 8)}`;
}

// ---------------------------------------------------------------- 宿主解析表

/**
 * 校验宿主解析表并补齐摘要。接口桩是**待生成**的，不要求实体存在；
 * 公开入口与夹具必须真实存在，给了 digest 就必须一致。
 */
function verifyHostResolution({ root, resolution } = {}) {
  if (typeof root !== 'string' || !root) return fail('INVALID_ROOT', '缺少冻结树根目录。');
  const normalized = normalizeResolution(resolution || {});
  if (!normalized.ok) return normalized;

  const seenPaths = new Map();
  const stubs = [];
  const publicEntries = [];
  const fixtures = [];
  const readDigest = (rel) => {
    const absolute = path.join(root, ...rel.split('/'));
    let content;
    try {
      content = fs.readFileSync(absolute);
    } catch {
      return fail('MISSING_TARGET', `冻结树里找不到 ${rel}。`, { path: rel });
    }
    return { ok: true, digest: crypto.createHash('sha256').update(content).digest('hex') };
  };
  const registerPath = (rel, specifier, { allowImplementation = false } = {}) => {
    if (seenPaths.has(rel)) {
      return fail('DUPLICATE_TARGET', `${specifier} 与 ${seenPaths.get(rel)} 指向同一个文件：${rel}`, { path: rel });
    }
    seenPaths.set(rel, specifier);
    // 已登记的公开入口就是被测接口本身，允许在实现树里；桩与夹具不许。
    if (!allowImplementation && normalized.implementationPaths.some((prefix) => underPrefix(rel, prefix))) {
      return fail('TARGET_IS_IMPLEMENTATION', `${specifier} 的实体落在实现路径里：${rel}`, { path: rel });
    }
    return { ok: true };
  };

  for (const entry of normalized.stubs) {
    const placed = registerPath(entry.path, entry.specifier);
    if (!placed.ok) return placed;
    for (const name of entry.exports) {
      if (!IDENTIFIER_RE.test(name) || RESERVED.has(name)) {
        return fail('INVALID_EXPORT_NAME', `接口桩 ${entry.specifier} 的导出名不能直接生成代码：${name}`);
      }
    }
    stubs.push({ ...entry });
  }
  for (const entry of normalized.publicEntries) {
    const placed = registerPath(entry.path, entry.specifier, { allowImplementation: true });
    if (!placed.ok) return placed;
    const digest = readDigest(entry.path);
    if (!digest.ok) return digest;
    if (entry.digest && entry.digest !== digest.digest) {
      return fail('DIGEST_MISMATCH', `${entry.specifier} 的摘要与冻结树不一致。`, { path: entry.path });
    }
    publicEntries.push({ ...entry, digest: digest.digest });
  }
  for (const entry of normalized.fixtures) {
    const placed = registerPath(entry.path, entry.path);
    if (!placed.ok) return placed;
    const digest = readDigest(entry.path);
    if (!digest.ok) return digest;
    if (entry.digest && entry.digest !== digest.digest) {
      return fail('DIGEST_MISMATCH', `夹具 ${entry.path} 的摘要与冻结树不一致。`, { path: entry.path });
    }
    fixtures.push({ ...entry, digest: digest.digest });
  }
  for (const [alias, target] of normalized.aliases) {
    const known = stubs.some((entry) => entry.path === target) ||
      publicEntries.some((entry) => entry.path === target) ||
      fixtures.some((entry) => entry.path === target);
    if (!known) {
      return fail('ALIAS_UNRESOLVED', `别名 ${alias} 指向未登记的实体：${target}`, { path: target });
    }
  }

  return {
    ok: true,
    root,
    resolution: { stubs, publicEntries, fixtures, aliases: normalized.aliases, implementationPaths: normalized.implementationPaths },
  };
}

// ---------------------------------------------------------------- 接口桩生成

function stubModuleSource({ specifier, exports: names }) {
  const lines = [
    "'use strict';",
    '// 由 R11-D 适配器生成的接口桩：只把调用转发到已装弹的行为表，',
    '// 未装弹时抛 STUB_NOT_ARMED，绝不回落到实现内部。',
    'function __dispatch(name, args) {',
    '  const table = globalThis.__DSH_ROLE_STUBS__;',
    '  const handler = table && typeof table === "object" ? table[name] : undefined;',
    '  if (typeof handler !== "function") {',
    '    const error = new Error("STUB_NOT_ARMED:" + name);',
    '    error.code = "STUB_NOT_ARMED";',
    '    throw error;',
    '  }',
    '  return handler.apply(null, args);',
    '}',
  ];
  for (const name of names) {
    lines.push(`function ${name}(...args) {`);
    lines.push(`  return __dispatch(${JSON.stringify(name)}, args);`);
    lines.push('}');
  }
  lines.push('module.exports = {');
  for (const name of names) lines.push(`  ${name},`);
  lines.push('};');
  lines.push(`module.exports.__specifier = ${JSON.stringify(specifier)};`);
  return lines.join('\n') + '\n';
}

function stubFilesFor({ pack, resolution }) {
  const files = [];
  for (const entry of resolution.stubs) {
    if (!entry.path.startsWith(SCRATCH_PREFIX + '/')) {
      return fail('STUB_PATH_OUTSIDE_SCRATCH', `接口桩必须落在 ${SCRATCH_PREFIX}/ 下：${entry.path}`, { path: entry.path });
    }
    files.push({
      path: entry.path,
      kind: 'stub',
      specifier: entry.specifier,
      source: stubModuleSource(entry),
    });
  }
  const dirs = new Set(files.map((file) => path.posix.dirname(file.path)));
  const dir = dirs.size === 1 ? [...dirs][0] : SCRATCH_PREFIX;
  return { ok: true, files, dir };
}

// ---------------------------------------------------------------- 运行计划

function normalizeSubmissionFiles({ pack, submission } = {}) {
  if (!submission || typeof submission !== 'object' || !Array.isArray(submission.files)) {
    return fail('INVALID_SUBMISSION', '缺少验收过的测试提交。');
  }
  const allowed = new Set(pack.allowedTestPaths || []);
  const files = [];
  for (const file of submission.files) {
    const rel = toPosix(String(file.path || ''));
    if (!allowed.has(rel)) {
      return fail('TEST_PATH_NOT_ALLOWED', `测试路径不在获批清单内：${rel}`, { path: rel });
    }
    const source = submission.sources && own(submission.sources, rel) ? submission.sources[rel] : null;
    if (typeof source !== 'string') {
      return fail('SOURCE_MISSING', `提交里没有 ${rel} 的源码。`, { path: rel });
    }
    if (sha256(source) !== file.digest) {
      return fail('SOURCE_DIGEST_MISMATCH', `${rel} 的源码与验收摘要不一致。`, { path: rel });
    }
    files.push({ path: rel, source, digest: file.digest, acceptanceId: file.acceptanceId || null });
  }
  return { ok: true, files };
}

/**
 * 生成运行计划（纯数据，不落盘）：接口桩、入口映射表、测试文件副本。
 * 计划里出现实现路径、摘要不可重算、入口覆盖不全、泄漏路径/栈/外链，一律拒。
 */
function planScratch({ pack, resolution, submission } = {}) {
  if (!pack || pack.kind !== 'tester-interface-pack') return fail('INVALID_PACK', '缺少接口包。');
  if (!resolution || !Array.isArray(resolution.stubs)) return fail('INVALID_RESOLUTION', '缺少宿主解析表。');
  const implementationPaths = (resolution.implementationPaths || []).map(toPosix);

  const stubPlan = stubFilesFor({ pack, resolution });
  if (!stubPlan.ok) return stubPlan;
  const dir = stubPlan.dir;

  const tests = normalizeSubmissionFiles({ pack, submission });
  if (!tests.ok) return tests;

  const entries = [
    ...stubPlan.files.map((file) => ({
      specifier: file.specifier,
      kind: 'stub',
      target: file.path,
    })),
    ...resolution.publicEntries.map((entry) => ({
      specifier: entry.specifier,
      kind: 'public',
      target: entry.path,
    })),
    ...resolution.fixtures.map((entry) => ({
      specifier: entry.path,
      kind: 'fixture',
      target: entry.path,
    })),
  ];
  const mapped = new Set(entries.map((entry) => entry.specifier));
  const expected = [
    ...pack.stubs.map((entry) => entry.specifier),
    ...pack.publicEntries.map((entry) => entry.specifier),
  ];
  for (const specifier of expected) {
    if (!mapped.has(specifier)) {
      return fail('ENTRY_UNMAPPED', `接口包里的 ${specifier} 没有对应的桩或公开入口。`, { specifier });
    }
  }
  for (const specifier of mapped) {
    if (!expected.includes(specifier) && !resolution.fixtures.some((entry) => entry.path === specifier)) {
      return fail('ENTRY_UNKNOWN', `映射表多出接口包之外的入口：${specifier}`, { specifier });
    }
  }

  const files = [];
  for (const file of stubPlan.files) files.push({ path: file.path, source: file.source, kind: 'stub' });
  for (const file of tests.files) files.push({ path: file.path, source: file.source, kind: 'test' });
  files.push({
    path: `${dir}/entries.json`,
    kind: 'entries',
    source: JSON.stringify({
      version: ADAPTER_VERSION,
      packDigest: pack.digest || null,
      implementationPaths,
      entries: entries.map((entry) => ({ ...entry, digest: sha256(JSON.stringify(entry)) })),
    }, null, 2) + '\n',
  });

  for (const file of files) {
    if (implementationPaths.some((prefix) => underPrefix(file.path, prefix))) {
      return fail('IMPLEMENTATION_PATH', `运行计划试图写入实现路径：${file.path}`, { path: file.path });
    }
    const leaks = leaksIn(file.source);
    if (leaks.length) {
      return fail('SCRATCH_LEAK', `${file.path} 里含有路径/栈/外链，拒绝落盘：${leaks.map((item) => item.code).join('、')}`, {
        path: file.path,
        leaks,
      });
    }
  }
  const duplicates = new Set();
  for (const file of files) {
    if (duplicates.has(file.path)) return fail('DUPLICATE_SCRATCH_PATH', `计划里重复写入 ${file.path}`, { path: file.path });
    duplicates.add(file.path);
  }

  return validateProposal({
    plan: {
      version: ADAPTER_VERSION,
      packVersion: pack.version || ROLE_TESTS_VERSION,
      packDigest: pack.digest || null,
      root: dir,
      files,
      entries: entries.map((entry) => ({ ...entry, digest: sha256(JSON.stringify(entry)) })),
      manifest: files.map((file) => ({ path: file.path, sha256: sha256(file.source) })),
    },
    pack,
    resolution,
  });
}

/**
 * 落盘前复查：摘要可重算、文件集只有桩/测试/入口表、入口覆盖齐全、测试路径获批、
 * 不碰实现路径。
 */
function assertPlanShape(plan) {
  if (!plan || plan.version !== ADAPTER_VERSION) return fail('INVALID_PLAN', '运行计划版本不符。');
  if (!Array.isArray(plan.files) || plan.files.length === 0) return fail('EMPTY_PLAN', '运行计划没有文件。');
  const seen = new Set();
  const manifest = new Map((Array.isArray(plan.manifest) ? plan.manifest : []).map((item) => [item.path, item.sha256]));
  for (const file of plan.files) {
    const rel = toPosix(String(file.path || ''));
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..') || /^[A-Za-z]:/.test(rel)) {
      return fail('PLAN_PATH_ESCAPE', `运行计划里出现越界路径：${file.path}`, { path: rel });
    }
    if (seen.has(rel)) return fail('DUPLICATE_SCRATCH_PATH', `计划里重复写入 ${rel}`, { path: rel });
    seen.add(rel);
    if (!manifest.has(rel) || manifest.get(rel) !== sha256(String(file.source))) {
      return fail('MANIFEST_MISMATCH', `${rel} 的摘要与清单不一致，计划被改过。`, { path: rel });
    }
  }
  return { ok: true };
}

function validateProposal({ plan, pack, resolution } = {}) {
  const shape = assertPlanShape(plan);
  if (!shape.ok) return shape;
  if (!pack || pack.kind !== 'tester-interface-pack') return fail('INVALID_PACK', '缺少接口包。');
  if (pack.digest && plan.packDigest !== pack.digest) {
    return fail('PACK_MISMATCH', '运行计划的接口包与当前接口包不一致。');
  }
  const implementationPaths = (resolution?.implementationPaths || []).map(toPosix);
  const allowedTests = new Set(pack.allowedTestPaths || []);

  for (const file of plan.files) {
    const rel = toPosix(String(file.path || ''));
    if (implementationPaths.some((prefix) => underPrefix(rel, prefix))) {
      return fail('IMPLEMENTATION_PATH', `运行计划试图写入实现路径：${rel}`, { path: rel });
    }
    if (!['stub', 'test', 'entries'].includes(file.kind)) {
      return fail('PLAN_FILE_KIND', `运行计划不接受 ${file.kind} 类型的文件：${rel}`, { path: rel });
    }
    if (file.kind === 'test' && !allowedTests.has(rel)) {
      return fail('TEST_PATH_NOT_ALLOWED', `测试路径不在获批清单内：${rel}`, { path: rel });
    }
    const leaks = leaksIn(String(file.source));
    if (leaks.length) {
      return fail('SCRATCH_LEAK', `${rel} 里含有路径/栈/外链：${leaks.map((item) => item.code).join('、')}`, {
        path: rel,
        leaks,
      });
    }
  }

  const expected = [
    ...pack.stubs.map((entry) => entry.specifier),
    ...pack.publicEntries.map((entry) => entry.specifier),
  ];
  const mapped = new Set((plan.entries || []).map((entry) => entry.specifier));
  for (const specifier of expected) {
    if (!mapped.has(specifier)) return fail('ENTRY_UNMAPPED', `接口包里的 ${specifier} 没有映射。`, { specifier });
  }
  for (const stub of pack.stubs) {
    const target = (plan.entries || []).find((entry) => entry.specifier === stub.specifier && entry.kind === 'stub');
    if (!target || !plan.files.some((file) => file.path === target.target && file.kind === 'stub')) {
      return fail('ENTRY_UNMAPPED', `接口桩 ${stub.specifier} 没有生成对应的桩文件。`, { specifier: stub.specifier });
    }
  }
  return { ok: true, plan };
}

/**
 * 落盘：只新建。目标已存在且内容不同 → SCRATCH_CONFLICT（不覆盖、不删除别人的文件）。
 * 根目录由调用方给出，路径解析后必须仍在该根目录内。
 */
function materializeScratch({ plan, root, pack, resolution } = {}) {
  if (typeof root !== 'string' || !root) return fail('INVALID_ROOT', '缺少暂存根目录。');
  const shape = assertPlanShape(plan);
  if (!shape.ok) return shape;
  if (pack) {
    const validated = validateProposal({ plan, pack, resolution });
    if (!validated.ok) return validated;
  }
  const base = path.resolve(root);
  const written = [];
  const skipped = [];
  for (const file of plan.files) {
    const target = path.resolve(base, ...String(file.path).split('/'));
    if (target !== base && !target.startsWith(base + path.sep)) {
      return fail('PLAN_PATH_ESCAPE', `落盘路径越出暂存根目录：${file.path}`, { path: file.path });
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.existsSync(target)) {
      const existing = fs.readFileSync(target, 'utf8');
      if (existing !== file.source) {
        return fail('SCRATCH_CONFLICT', `暂存目录里已有不同内容：${file.path}`, { path: file.path });
      }
      skipped.push(file.path);
      continue;
    }
    fs.writeFileSync(target, file.source, { flag: 'wx' });
    written.push(file.path);
  }
  return { ok: true, root: base, written, skipped };
}

/**
 * 回传给测试员的失败摘要：只给类别、用例 ID 与脱敏后的一行说明。
 */
function describeFailure({ category, caseIds, message } = {}) {
  return {
    category: String(category || 'unknown'),
    caseIds: Array.isArray(caseIds) ? caseIds.map(String) : [],
    detail: scrubText(message || ''),
  };
}

module.exports = {
  ADAPTER_VERSION,
  SCRATCH_PREFIX,
  verifyHostResolution,
  stubModuleSource,
  scratchDirFor,
  planScratch,
  validateProposal,
  materializeScratch,
  describeFailure,
};
