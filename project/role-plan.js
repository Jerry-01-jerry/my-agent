'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { reachable, normalizeContract, compareContracts } = require('./role-dependencies');
const { classifySensitiveName } = require('./files');
const { classifyExecutableConfigPath, matchProtectedPath } = require('./candidate-gate');

const DISPATCH_POLICY_VERSION = 'r11-plan-v1';
const LARGE_PROJECT_THRESHOLDS = Object.freeze({
  minModules: 3,
  minWritePaths: 12,
  minChangedCrossModuleInterfaces: 2,
});
const SMALL_CLI_MAX_PRODUCTION_PATHS = 3;

const LOCKFILE_AND_DEPENDENCY_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
]);

const DEFAULT_FRONTEND_EXTENSIONS = new Set([
  '.html', '.htm', '.css', '.scss', '.sass', '.less', '.styl',
  '.jsx', '.tsx', '.vue', '.svelte', '.astro',
]);

const DEFAULT_FRONTEND_PACKAGES = new Set([
  'react', 'react-dom', 'vue', 'svelte', 'solid-js', 'preact',
  'next', 'nuxt', 'vite', 'webpack', 'parcel', 'electron',
  'tailwindcss', 'astro', '@angular/core', 'angular',
]);

const DEFAULT_FRONTEND_CONFIG_PATTERNS = [
  /^vite\.config\./i,
  /^webpack\.config\./i,
  /^next\.config\./i,
  /^nuxt\.config\./i,
  /^svelte\.config\./i,
  /^astro\.config\./i,
  /^tailwind\.config\./i,
  /^postcss\.config\./i,
  /^index\.html$/i,
];

const DEFAULT_TEST_PATH_PATTERNS = [
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)(?:\/|$)/i,
  /\.(?:test|spec)\.[^/]+$/i,
  /^(?:jest|vitest|mocha|ava|playwright|cypress)\.config\.[^/]+$/i,
];

const RECOGNIZED_CONTRACT_KEYS = new Set([
  'args', 'params', 'inputs', 'exports', 'output', 'returns', 'returnType',
  'type', 'error', 'errors', 'errorProtocol', 'version', 'description', 'deprecated',
]);

const isPlainRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function toAliasMap(rawAliases) {
  if (!rawAliases) return new Map();
  if (rawAliases instanceof Map) return rawAliases;
  if (isPlainRecord(rawAliases)) return new Map(Object.entries(rawAliases));
  return new Map();
}

function normalizePosixLexical(raw, { caseInsensitive = false, unicodeNormalization = 'NFC' } = {}) {
  if (typeof raw !== 'string') return { ok: false, reason: 'non-string-path' };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) {
    return { ok: false, reason: 'invalid-path-chars' };
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed) || trimmed.endsWith('/')) {
    return { ok: false, reason: 'absolute-or-trailing-slash' };
  }
  if (/[*?[\]{}]/.test(trimmed)) {
    return { ok: false, reason: 'glob-not-allowed' };
  }
  const normalized = unicodeNormalization ? trimmed.normalize(unicodeNormalization) : trimmed;
  const parts = normalized.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    return { ok: false, reason: 'invalid-path-segment' };
  }
  const canonical = caseInsensitive ? normalized.toLowerCase() : normalized;
  return { ok: true, path: canonical, parts: canonical.split('/') };
}

function resolveAliasPath(raw, aliasMap) {
  if (typeof raw !== 'string' || !aliasMap || aliasMap.size === 0) return raw;
  const trimmed = raw.trim();
  if (aliasMap.has(trimmed)) {
    const entry = aliasMap.get(trimmed);
    return typeof entry === 'string' ? entry : (entry && typeof entry.target === 'string' ? entry.target : trimmed);
  }
  for (const [prefix, entry] of aliasMap.entries()) {
    if (!prefix.endsWith('/')) continue;
    const target = typeof entry === 'string' ? entry : (entry && typeof entry.target === 'string' ? entry.target : null);
    if (!target) continue;
    if (trimmed.startsWith(prefix)) {
      const base = target.endsWith('/') ? target : target + '/';
      return base + trimmed.slice(prefix.length);
    }
  }
  return trimmed;
}

function isProtectedOrSensitive(relPath) {
  const parts = relPath.split('/');
  for (const part of parts) {
    if (classifySensitiveName(part)) return true;
  }
  const match = matchProtectedPath(relPath);
  return Boolean(match && match.hit);
}

function isValidDependencyGraph(graph) {
  return Boolean(
    isPlainRecord(graph) &&
    graph.nodes instanceof Map &&
    graph.direct instanceof Map &&
    graph.reverse instanceof Map &&
    graph.opaque instanceof Map &&
    Array.isArray(graph.issues) &&
    typeof graph.keyOf === 'function'
  );
}

function makePathCanonicalizer({ graph, aliases, caseInsensitive = false, unicodeNormalization = 'NFC', baselineFiles }) {
  const aliasMap = toAliasMap(aliases);
  const effectiveCase = Boolean(caseInsensitive);
  const effectiveNorm = unicodeNormalization || 'NFC';

  const baselineMap = new Map();
  if (baselineFiles instanceof Set || Array.isArray(baselineFiles)) {
    for (const file of baselineFiles) {
      const lex = normalizePosixLexical(file, { caseInsensitive: effectiveCase, unicodeNormalization: effectiveNorm });
      if (!lex.ok) continue;
      let key = lex.path;
      if (graph) {
        try {
          key = graph.keyOf(lex.path);
        } catch {
          key = lex.path;
        }
      }
      baselineMap.set(key, lex.path);
    }
  }

  function canonicalize(raw) {
    if (typeof raw !== 'string') return { ok: false, reason: 'non-string-path' };
    const aliased = resolveAliasPath(raw, aliasMap);
    const lex = normalizePosixLexical(aliased, {
      caseInsensitive: effectiveCase,
      unicodeNormalization: effectiveNorm,
    });
    if (!lex.ok) return lex;
    if (isProtectedOrSensitive(lex.path)) {
      return { ok: false, reason: 'protected-or-sensitive-path', path: lex.path };
    }
    let key = lex.path;
    if (graph) {
      try {
        key = graph.keyOf(lex.path);
      } catch {
        return { ok: false, reason: 'graph-key-rejected', path: lex.path };
      }
    }
    return {
      ok: true,
      path: key,
      rawPath: lex.path,
      existsInBaseline: baselineMap.has(key),
    };
  }

  return {
    canonicalize,
    hasBaseline: baselineFiles instanceof Set || Array.isArray(baselineFiles),
    baselineSet: new Set(baselineMap.keys()),
  };
}

function matchesAnyRule(relPath, rules) {
  if (!Array.isArray(rules) || rules.length === 0) return false;
  for (const rule of rules) {
    if (typeof rule === 'string') {
      const clean = rule.replace(/\/+$/, '').toLowerCase();
      const target = relPath.toLowerCase();
      if (target === clean || target.startsWith(clean + '/')) return true;
    } else if (rule instanceof RegExp) {
      if (rule.test(relPath)) return true;
    } else if (typeof rule === 'function') {
      if (rule(relPath)) return true;
    }
  }
  return false;
}

function createDefaultNodeAdapter(options = {}) {
  const caseInsensitive = Boolean(options.caseInsensitive);
  const unicodeNormalization = options.unicodeNormalization || 'NFC';
  const rawModules = Array.isArray(options.modules) ? options.modules : [];
  const norm = (p) => {
    const r = normalizePosixLexical(p, { caseInsensitive, unicodeNormalization });
    return r.ok ? r.path : null;
  };

  const modules = rawModules.map((mod) => {
    const dirs = [];
    for (const d of [mod.dir, mod.rootDir, ...(Array.isArray(mod.dirs) ? mod.dirs : [])]) {
      if (typeof d === 'string' && d.trim()) {
        const clean = norm(d.trim().replace(/\/+$/, ''));
        if (clean) dirs.push(clean);
      }
    }
    const entries = new Set(
      (Array.isArray(mod.entries) ? mod.entries : [])
        .map((e) => norm(e))
        .filter(Boolean)
    );
    return {
      id: typeof mod.id === 'string' ? mod.id.trim() : '',
      kind: mod.kind || 'lib',
      dirs,
      entries,
      contractIds: new Set(Array.isArray(mod.contractIds) ? mod.contractIds : []),
    };
  }).filter((m) => m.id);

  const cliEntries = new Set(
    (Array.isArray(options.cliEntries) ? options.cliEntries : [])
      .map((e) => norm(e))
      .filter(Boolean)
  );
  for (const mod of modules) {
    if (mod.kind === 'cli') {
      for (const entry of mod.entries) cliEntries.add(entry);
    }
  }

  const privateSubdirRoots = Array.isArray(options.privateSubdirRoots)
    ? options.privateSubdirRoots.map((r) => norm(String(r).replace(/\/+$/, ''))).filter(Boolean)
    : null;

  const allowNewPrivateSubdir = options.allowNewPrivateSubdir === true || Boolean(privateSubdirRoots && privateSubdirRoots.length > 0);
  const frontendRules = isPlainRecord(options.frontendRules) ? options.frontendRules : {};

  function resolveModule(canonicalPath, ctx = {}) {
    if (typeof options.resolveModule === 'function') {
      const custom = options.resolveModule(canonicalPath, ctx);
      if (custom) return custom;
    }
    const target = caseInsensitive ? canonicalPath.toLowerCase() : canonicalPath;
    for (const mod of modules) {
      if (mod.entries.has(target)) {
        return { id: mod.id, kind: mod.kind, isNewPrivateSubdir: false };
      }
    }
    let bestMod = null;
    let bestLen = -1;
    for (const mod of modules) {
      for (const dir of mod.dirs) {
        if (target === dir || target.startsWith(dir + '/')) {
          if (dir.length > bestLen) {
            bestLen = dir.length;
            bestMod = mod;
          }
        }
      }
    }
    if (bestMod) {
      return { id: bestMod.id, kind: bestMod.kind, isNewPrivateSubdir: false };
    }

    if (typeof options.resolveNewPrivateSubdir === 'function') {
      const customSubdir = options.resolveNewPrivateSubdir(canonicalPath, ctx);
      if (customSubdir) {
        return {
          id: `new-private:${customSubdir}`,
          kind: 'cli',
          isNewPrivateSubdir: true,
          subdir: customSubdir,
        };
      }
    }

    if (allowNewPrivateSubdir && ctx.existsInBaseline === false && ctx.baselineSet instanceof Set) {
      const parts = target.split('/');
      if (parts.length >= 2) {
        const baselineDirs = new Set();
        for (const baseFile of ctx.baselineSet) {
          const segs = baseFile.split('/');
          for (let i = 1; i < segs.length; i++) {
            baselineDirs.add(segs.slice(0, i).join('/'));
          }
        }
        let shallowestEmpty = null;
        for (let i = 1; i < parts.length; i++) {
          const candidateDir = parts.slice(0, i).join('/');
          if (privateSubdirRoots && privateSubdirRoots.includes(candidateDir)) continue;
          if (!baselineDirs.has(candidateDir)) {
            shallowestEmpty = candidateDir;
            break;
          }
        }
        if (shallowestEmpty) {
          const insideRoot = !privateSubdirRoots || privateSubdirRoots.some(
            (root) => shallowestEmpty.startsWith(root + '/') && shallowestEmpty.length > root.length + 1
          );
          if (insideRoot) {
            return {
              id: `new-private:${shallowestEmpty}`,
              kind: 'cli',
              isNewPrivateSubdir: true,
              subdir: shallowestEmpty,
            };
          }
        }
      }
    }

    return null;
  }

  function isCliEntry(canonicalPath, ctx = {}) {
    if (typeof options.isCliEntry === 'function') {
      return Boolean(options.isCliEntry(canonicalPath, ctx));
    }
    const target = caseInsensitive ? canonicalPath.toLowerCase() : canonicalPath;
    if (cliEntries.has(target)) return true;
    const mod = resolveModule(canonicalPath, ctx);
    return Boolean(mod && mod.isNewPrivateSubdir);
  }

  function isFrontendPath(relPath) {
    if (typeof frontendRules.isFrontendPath === 'function' && frontendRules.isFrontendPath(relPath)) {
      return true;
    }
    const ext = path.posix.extname(relPath).toLowerCase();
    if (DEFAULT_FRONTEND_EXTENSIONS.has(ext)) return true;
    if (Array.isArray(frontendRules.extensions) && frontendRules.extensions.includes(ext)) return true;
    const base = path.posix.basename(relPath);
    if (DEFAULT_FRONTEND_CONFIG_PATTERNS.some((re) => re.test(base))) return true;
    if (matchesAnyRule(base, frontendRules.configs)) return true;
    if (matchesAnyRule(relPath, frontendRules.pathPatterns)) return true;
    return false;
  }

  function isFrontendPackageSpecifier(specifier) {
    if (typeof specifier !== 'string' || !specifier) return false;
    if (typeof frontendRules.isFrontendImport === 'function' && frontendRules.isFrontendImport(specifier)) {
      return true;
    }
    const extraPkgs = Array.isArray(frontendRules.packages) ? new Set(frontendRules.packages) : null;
    const checkName = (name) => DEFAULT_FRONTEND_PACKAGES.has(name) || Boolean(extraPkgs && extraPkgs.has(name));
    if (checkName(specifier)) return true;
    if (specifier.startsWith('@')) {
      const parts = specifier.split('/');
      if (parts.length >= 2 && checkName(parts.slice(0, 2).join('/'))) return true;
    } else {
      const top = specifier.split('/')[0];
      if (checkName(top)) return true;
    }
    const nodeModMatch = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/.exec(specifier);
    if (nodeModMatch && checkName(nodeModMatch[1])) return true;
    return false;
  }

  return {
    name: options.name || 'node-default',
    supported: options.supported !== false,
    supportsFileListing: options.supportsFileListing !== false,
    supportsEntryRecognition: options.supportsEntryRecognition !== false,
    supportsTestExecution: options.supportsTestExecution !== false,
    riskVerifiable: options.riskVerifiable !== false,
    caseInsensitive,
    unicodeNormalization,
    pathAliases: options.pathAliases || new Map(),
    modules,
    resolveModule,
    isCliEntry,
    isFrontendPath,
    isFrontendPackageSpecifier,
    isPersistencePath: (p) => matchesAnyRule(p, options.persistencePaths),
    isPermissionPath: (p) => matchesAnyRule(p, options.permissionPaths),
    isBuildConfigPath: (p) => matchesAnyRule(p, options.buildConfigPaths),
    isTestPath: (p) => matchesAnyRule(p, options.testPaths) || DEFAULT_TEST_PATH_PATTERNS.some((re) => re.test(p)),
    isDependencyPath: (p) => matchesAnyRule(p, options.dependencyPaths) || LOCKFILE_AND_DEPENDENCY_BASENAMES.has(path.posix.basename(p).toLowerCase()),
    isProductionSource: options.isProductionSource,
    classifyRisks: options.classifyRisks,
    compareContractCompatibility: options.compareContractCompatibility,
  };
}

function normalizeAcceptanceItems(draft) {
  if (!isPlainRecord(draft)) return [];
  const rawList = Array.isArray(draft.acceptanceItems)
    ? draft.acceptanceItems
    : Array.isArray(draft.acceptances)
      ? draft.acceptances
      : Array.isArray(draft.acceptanceCriteria)
        ? draft.acceptanceCriteria
        : Array.isArray(draft.acceptance)
          ? draft.acceptance
          : [];
  const items = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      items.push({ id: item.trim(), text: '' });
      continue;
    }
    if (!isPlainRecord(item)) {
      items.push({ id: '', text: '' });
      continue;
    }
    const rawId = item.id !== undefined ? item.id : item.acceptanceId;
    const rawText = item.text !== undefined
      ? item.text
      : item.description !== undefined
        ? item.description
        : item.summary;
    items.push({
      id: typeof rawId === 'string' ? rawId.trim() : '',
      text: typeof rawText === 'string' ? rawText : '',
    });
  }
  return items;
}

function getTaskAcceptanceIds(task) {
  const ids = [];
  if (typeof task.acceptanceId === 'string' && task.acceptanceId.trim()) {
    ids.push(task.acceptanceId.trim());
  }
  if (Array.isArray(task.acceptanceIds)) {
    for (const id of task.acceptanceIds) {
      if (typeof id === 'string' && id.trim()) ids.push(id.trim());
    }
  }
  return [...new Set(ids)];
}

function getTaskWriters(task) {
  const writers = [];
  for (const field of ['writer', 'writerId', 'providerId', 'assignee', 'owner']) {
    if (typeof task[field] === 'string' && task[field].trim()) {
      writers.push(task[field].trim());
      break;
    }
  }
  if (Array.isArray(task.writers)) {
    for (const w of task.writers) {
      if (typeof w === 'string' && w.trim()) writers.push(w.trim());
    }
  }
  return [...new Set(writers)];
}

function isInputEntryRequired(entry) {
  return Boolean(isPlainRecord(entry) && entry.required === true);
}

function inputEntryKey(entry, index) {
  if (isPlainRecord(entry) && typeof entry.name === 'string' && entry.name.trim()) {
    return `name:${entry.name.trim()}`;
  }
  return `idx:${index}`;
}

function isSignatureStructuredSchema(sig) {
  if (!isPlainRecord(sig)) return false;
  const keys = Object.keys(sig);
  return keys.length > 0 && keys.every((k) => RECOGNIZED_CONTRACT_KEYS.has(k));
}

function detectSchemaIncompatibility(beforeSig, afterSig) {
  if (!isSignatureStructuredSchema(beforeSig) || !isSignatureStructuredSchema(afterSig)) {
    return { decided: false, reasons: [] };
  }
  const reasons = [];

  for (const inputField of ['args', 'params', 'inputs']) {
    const prev = beforeSig[inputField];
    const next = afterSig[inputField];
    if (prev === undefined && next === undefined) continue;
    if (!Array.isArray(prev) && prev !== undefined) return { decided: false, reasons: [] };
    if (!Array.isArray(next) && next !== undefined) return { decided: false, reasons: [] };
    const prevList = prev || [];
    const nextList = next || [];
    const prevMap = new Map(prevList.map((e, i) => [inputEntryKey(e, i), e]));
    const nextMap = new Map(nextList.map((e, i) => [inputEntryKey(e, i), e]));

    for (const [key, prevItem] of prevMap.entries()) {
      if (!nextMap.has(key)) {
        reasons.push(`removed-input:${key}`);
        continue;
      }
      const nextItem = nextMap.get(key);
      if (!isInputEntryRequired(prevItem) && isInputEntryRequired(nextItem)) {
        reasons.push(`optional-to-required-input:${key}`);
      }
      if (JSON.stringify(prevItem?.type) !== JSON.stringify(nextItem?.type)) {
        reasons.push(`changed-input-type:${key}`);
      }
    }
    for (const [key, nextItem] of nextMap.entries()) {
      if (!prevMap.has(key) && isInputEntryRequired(nextItem)) {
        reasons.push(`added-required-input:${key}`);
      }
    }
  }

  if (beforeSig.exports !== undefined || afterSig.exports !== undefined) {
    const prevExports = Array.isArray(beforeSig.exports) ? beforeSig.exports : [];
    const nextExports = Array.isArray(afterSig.exports) ? afterSig.exports : [];
    const nextSet = new Set(nextExports.map((e) => JSON.stringify(e)));
    for (const exp of prevExports) {
      if (!nextSet.has(JSON.stringify(exp))) {
        reasons.push('removed-export');
        break;
      }
    }
  }

  for (const outField of ['output', 'returns', 'returnType', 'type']) {
    if (JSON.stringify(beforeSig[outField]) !== JSON.stringify(afterSig[outField])) {
      reasons.push(`changed-${outField}`);
    }
  }

  for (const errField of ['error', 'errors', 'errorProtocol']) {
    if (JSON.stringify(beforeSig[errField]) !== JSON.stringify(afterSig[errField])) {
      reasons.push(`changed-${errField}`);
    }
  }

  return { decided: true, reasons };
}

function hashContractList(list) {
  const normalized = list.map((c) => ({
    from: c.from,
    to: c.to,
    id: c.id,
    signature: normalizeContract(c.signature),
  })).sort((a, b) => {
    const ka = JSON.stringify([a.from, a.to, a.id]);
    const kb = JSON.stringify([b.from, b.to, b.id]);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function evaluateContracts(beforeContracts = [], afterContracts = beforeContracts, options = {}) {
  const {
    canonicalizePath = (p) => ({ ok: true, path: p }),
    resolveModule = () => null,
    adapter = null,
  } = options;

  if (!Array.isArray(beforeContracts) || !Array.isArray(afterContracts)) {
    return {
      known: false,
      changes: [],
      crossModuleChanges: [],
      changedCrossModuleInterfaceCount: 0,
      hasIncompatiblePublicInterface: false,
      beforeHash: null,
      afterHash: null,
      hashChanged: false,
    };
  }

  const canonicalizeList = (list) => {
    const out = [];
    for (const item of list) {
      if (!isPlainRecord(item)) return null;
      const fromRes = canonicalizePath(item.from);
      const toRes = canonicalizePath(item.to);
      if (!fromRes.ok || !toRes.ok) return null;
      out.push({
        ...item,
        from: fromRes.path,
        to: toRes.path,
      });
    }
    return out;
  };

  const canBefore = canonicalizeList(beforeContracts);
  const canAfter = canonicalizeList(afterContracts);
  if (!canBefore || !canAfter) {
    return {
      known: false,
      changes: [],
      crossModuleChanges: [],
      changedCrossModuleInterfaceCount: 0,
      hasIncompatiblePublicInterface: false,
      beforeHash: null,
      afterHash: null,
      hashChanged: false,
    };
  }

  const cmp = compareContracts(canBefore, canAfter);
  if (!cmp.known) {
    return {
      known: false,
      changes: [],
      crossModuleChanges: [],
      changedCrossModuleInterfaceCount: 0,
      hasIncompatiblePublicInterface: false,
      beforeHash: null,
      afterHash: null,
      hashChanged: false,
    };
  }

  let beforeHash;
  let afterHash;
  try {
    beforeHash = hashContractList(canBefore);
    afterHash = hashContractList(canAfter);
  } catch {
    return {
      known: false,
      changes: [],
      crossModuleChanges: [],
      changedCrossModuleInterfaceCount: 0,
      hasIncompatiblePublicInterface: false,
      beforeHash: null,
      afterHash: null,
      hashChanged: false,
    };
  }

  const indexSignatures = (list) => {
    const map = new Map();
    for (const c of list) {
      map.set(JSON.stringify([c.from, c.to, c.id]), c);
    }
    return map;
  };
  const beforeMap = indexSignatures(canBefore);
  const afterMap = indexSignatures(canAfter);

  const detailedChanges = [];
  const crossModuleSet = new Map();
  let known = true;

  for (const change of cmp.changes) {
    const key = JSON.stringify([change.from, change.to, change.id]);
    const beforeEntry = beforeMap.get(key);
    const afterEntry = afterMap.get(key);
    const fromMod = resolveModule(change.from);
    const toMod = resolveModule(change.to);
    if (!fromMod || !toMod) {
      known = false;
      continue;
    }
    const isCrossModule = fromMod.id !== toMod.id;
    const isPublic = (afterEntry && afterEntry.public !== undefined ? afterEntry.public : beforeEntry?.public) !== false;

    let incompatible = false;
    let breakingReasons = [];
    if (adapter && typeof adapter.compareContractCompatibility === 'function') {
      const verdict = adapter.compareContractCompatibility(beforeEntry?.signature, afterEntry?.signature, change);
      if (verdict === 'unknown' || verdict?.unknown) {
        known = false;
        continue;
      }
      incompatible = Boolean(verdict && verdict.incompatible);
      breakingReasons = Array.isArray(verdict?.reasons) ? verdict.reasons : [];
    } else if (change.status === 'removed') {
      incompatible = true;
      breakingReasons = ['removed-contract'];
    } else if (change.status === 'added') {
      incompatible = false;
    } else {
      const compat = detectSchemaIncompatibility(
        normalizeContract(beforeEntry.signature),
        normalizeContract(afterEntry.signature)
      );
      if (compat.decided) {
        incompatible = compat.reasons.length > 0;
        breakingReasons = compat.reasons;
      } else {
        incompatible = Boolean(change.potentiallyIncompatible);
        if (incompatible) breakingReasons = ['potentially-incompatible-modification'];
      }
    }

    const enriched = {
      ...change,
      fromModule: fromMod.id,
      toModule: toMod.id,
      isCrossModule,
      isPublic,
      incompatible,
      breakingReasons,
    };
    detailedChanges.push(enriched);

    if (isCrossModule) {
      const dedupKey = JSON.stringify([fromMod.id, toMod.id, change.id]);
      if (!crossModuleSet.has(dedupKey)) {
        crossModuleSet.set(dedupKey, enriched);
      }
    }
  }

  const crossModuleChanges = [...crossModuleSet.values()];
  return {
    known,
    changes: detailedChanges,
    crossModuleChanges,
    changedCrossModuleInterfaceCount: crossModuleChanges.length,
    hasIncompatiblePublicInterface: detailedChanges.some((c) => c.incompatible && (c.isCrossModule || c.isPublic)),
    beforeHash,
    afterHash,
    hashChanged: beforeHash !== afterHash,
  };
}

function normalizeWrites(rawWrites) {
  const entries = [];
  let valid = true;
  if (!Array.isArray(rawWrites)) return { valid: false, entries: [] };
  for (const w of rawWrites) {
    if (typeof w === 'string') {
      entries.push({ op: 'modify', path: w });
      continue;
    }
    if (!isPlainRecord(w)) {
      valid = false;
      continue;
    }
    const op = typeof w.op === 'string' ? w.op.trim().toLowerCase() : 'modify';
    if (op === 'move' || op === 'rename') {
      const from = w.fromPath || w.from || w.oldPath;
      const to = w.toPath || w.to || w.newPath || w.path;
      if (typeof from !== 'string' || typeof to !== 'string' || !from.trim() || !to.trim()) {
        valid = false;
        continue;
      }
      entries.push({ op: 'move', from, to });
    } else if (op === 'delete' || op === 'remove') {
      const target = w.path || w.fromPath || w.from;
      if (typeof target !== 'string' || !target.trim()) {
        valid = false;
        continue;
      }
      entries.push({ op: 'delete', path: target });
    } else if (op === 'create' || op === 'add' || op === 'modify' || op === 'update') {
      if (typeof w.path !== 'string' || !w.path.trim()) {
        valid = false;
        continue;
      }
      entries.push({ op, path: w.path });
    } else {
      valid = false;
    }
  }
  return { valid, entries };
}

function isDocPath(relPath) {
  const lower = relPath.toLowerCase();
  const ext = path.posix.extname(lower);
  return lower.startsWith('docs/') || ext === '.md' || ext === '.markdown' || ext === '.txt' || ext === '.rst';
}

function classifyProjectPlan(input = {}) {
  if (!isPlainRecord(input)) {
    return {
      policyVersion: DISPATCH_POLICY_VERSION,
      tier: 'large',
      fastTrackKind: null,
      dispatchAllowed: false,
      needsCompletion: true,
      requiresSerialByOpaqueDependency: false,
      unverifiableIssues: ['invalid-input'],
      largeReasons: ['unverifiable-requires-completion'],
      counts: { modules: 0, writePaths: 0, changedCrossModuleInterfaces: 0, tasks: 0, acceptanceItems: 0, writers: 0 },
      verifiedModules: [],
      writePaths: [],
      contracts: { known: false, changes: [], crossModuleChanges: [], changedCrossModuleInterfaceCount: 0, hasIncompatiblePublicInterface: false, beforeHash: null, afterHash: null, hashChanged: false },
      risks: { hasPersistenceMigration: false, hasPermissionBoundaryChange: false, hasDependencyOrLockfileChange: false, hasBuildConfigChange: false, hasTestEntryChange: false, hasDelete: false, hasMove: false, hasOutOfScope: false, hitsFrontendRule: false },
      graphSummary: { valid: false, issues: ['invalid-input'], opaqueEdges: [], hasGraphEdgeDelta: false },
    };
  }

  const {
    draft = {},
    baselineFiles,
    dependencyGraph,
    candidateGraph,
    beforeContracts = [],
    afterContracts = beforeContracts,
    adapter = null,
    testFingerprint = null,
    aliases,
  } = input;

  const unverifiableIssues = [];
  const adapterVerifiable = Boolean(
    isPlainRecord(adapter) &&
    adapter.supported === true &&
    adapter.supportsFileListing !== false &&
    adapter.supportsEntryRecognition !== false &&
    adapter.supportsTestExecution !== false
  );
  if (!adapterVerifiable) unverifiableIssues.push('unsupported-or-missing-adapter');

  const riskVerifiable = Boolean(adapter && adapter.riskVerifiable !== false);
  if (adapterVerifiable && !riskVerifiable) unverifiableIssues.push('unverifiable-risks');

  const graphValid = isValidDependencyGraph(dependencyGraph);
  if (!graphValid) unverifiableIssues.push('missing-or-invalid-dependency-graph');
  else if (dependencyGraph.issues.length > 0) unverifiableIssues.push(...dependencyGraph.issues);

  const candidateGraphValid = candidateGraph === undefined || candidateGraph === null ? true : isValidDependencyGraph(candidateGraph);
  if (!candidateGraphValid) unverifiableIssues.push('invalid-candidate-dependency-graph');
  else if (candidateGraph && candidateGraph.issues.length > 0) unverifiableIssues.push(...candidateGraph.issues);

  const hasBaseline = baselineFiles instanceof Set || Array.isArray(baselineFiles);
  if (!hasBaseline) unverifiableIssues.push('missing-baseline-files');

  const canon = makePathCanonicalizer({
    graph: graphValid ? dependencyGraph : null,
    aliases: aliases !== undefined ? aliases : adapter?.pathAliases,
    caseInsensitive: Boolean(adapter?.caseInsensitive),
    unicodeNormalization: adapter?.unicodeNormalization || 'NFC',
    baselineFiles,
  });

  const testFingerprintVerifiable = Boolean(
    isPlainRecord(testFingerprint) &&
    testFingerprint.supportedCommand === true &&
    typeof testFingerprint.command === 'string' &&
    testFingerprint.command.trim().length > 0 &&
    typeof (testFingerprint.fingerprint ?? testFingerprint.hash) === 'string' &&
    (testFingerprint.fingerprint ?? testFingerprint.hash).trim().length > 0
  );

  const tasks = isPlainRecord(draft) && Array.isArray(draft.tasks) ? draft.tasks : [];
  const acceptanceItems = normalizeAcceptanceItems(draft);

  const writePathsSet = new Set();
  const writeOps = [];
  const taskEntriesSet = new Set();
  const writersSet = new Set();
  const createdPathsSet = new Set();

  let exactWriteSetVerifiable = tasks.length > 0;
  let ownershipVerifiable = true;
  let hasDelete = false;
  let hasDeleteOnlyTask = false;
  let hasMove = false;
  let hasOutOfScope = false;
  let allTaskWritersSingle = tasks.length > 0;

  for (const task of tasks) {
    if (!isPlainRecord(task)) {
      exactWriteSetVerifiable = false;
      allTaskWritersSingle = false;
      continue;
    }
    const taskWriters = getTaskWriters(task);
    if (taskWriters.length !== 1) allTaskWritersSingle = false;
    for (const w of taskWriters) writersSet.add(w);

    const parsedWrites = task.writes === undefined && Array.isArray(task.deletes)
      ? { valid: true, entries: [] }
      : normalizeWrites(task.writes);
    const parsedDeletes = (() => {
      if (task.deletes === undefined) return { valid: true, entries: [] };
      if (!Array.isArray(task.deletes)) return { valid: false, entries: [] };
      const entries = [];
      let valid = true;
      for (const item of task.deletes) {
        if (typeof item === 'string' && item.trim()) {
          entries.push({ op: 'delete', path: item });
        } else if (isPlainRecord(item) && typeof (item.path || item.fromPath || item.from) === 'string' && String(item.path || item.fromPath || item.from).trim()) {
          entries.push({ op: 'delete', path: String(item.path || item.fromPath || item.from) });
        } else {
          valid = false;
        }
      }
      return { valid, entries };
    })();
    // R11-I5A10：首版不支持只删除文件的任务（有删除项且无非删除写入项），在分类阶段直接拒派。
    const hasNonDeleteWrite = parsedWrites.entries.some((e) => e.op !== 'delete');
    const hasAnyDeleteEntry = parsedDeletes.entries.length > 0 || parsedWrites.entries.some((e) => e.op === 'delete');
    if (hasAnyDeleteEntry && !hasNonDeleteWrite) {
      hasDeleteOnlyTask = true;
    }
    const combinedWriteEntries = [...parsedWrites.entries, ...parsedDeletes.entries];
    if (!parsedWrites.valid || !parsedDeletes.valid || combinedWriteEntries.length === 0) {
      exactWriteSetVerifiable = false;
    }
    for (const entry of combinedWriteEntries) {
      if (entry.op === 'move') {
        hasMove = true;
        const fromC = canon.canonicalize(entry.from);
        const toC = canon.canonicalize(entry.to);
        if (!fromC.ok || !toC.ok) {
          exactWriteSetVerifiable = false;
          if (fromC.reason === 'protected-or-sensitive-path' || toC.reason === 'protected-or-sensitive-path') {
            hasOutOfScope = true;
          }
          continue;
        }
        writePathsSet.add(fromC.path);
        writePathsSet.add(toC.path);
        writeOps.push({ op: 'move', from: fromC, to: toC });
        if (hasBaseline && !toC.existsInBaseline) {
          createdPathsSet.add(toC.path);
        }
      } else {
        if (entry.op === 'delete') hasDelete = true;
        const pC = canon.canonicalize(entry.path);
        if (!pC.ok) {
          exactWriteSetVerifiable = false;
          if (pC.reason === 'protected-or-sensitive-path') hasOutOfScope = true;
          continue;
        }
        writePathsSet.add(pC.path);
        writeOps.push({ op: entry.op, file: pC });
        if (entry.op === 'create' || (hasBaseline && !pC.existsInBaseline && entry.op !== 'delete')) {
          createdPathsSet.add(pC.path);
        }
      }
    }

    if (Array.isArray(task.entries)) {
      for (const e of task.entries) {
        const eC = canon.canonicalize(e);
        if (!eC.ok) {
          exactWriteSetVerifiable = false;
          if (eC.reason === 'protected-or-sensitive-path') hasOutOfScope = true;
          continue;
        }
        taskEntriesSet.add(eC.path);
      }
    }
  }

  if (writePathsSet.size === 0) exactWriteSetVerifiable = false;
  if (!exactWriteSetVerifiable) unverifiableIssues.push('unverifiable-write-set');

  const resolveModuleForPath = (canonicalPath) => {
    if (!adapterVerifiable || typeof adapter.resolveModule !== 'function') return null;
    return adapter.resolveModule(canonicalPath, {
      existsInBaseline: canon.baselineSet.has(canonicalPath),
      baselineSet: canon.baselineSet,
    });
  };

  const verifiedModulesMap = new Map();
  for (const relPath of writePathsSet) {
    const mod = resolveModuleForPath(relPath);
    if (!mod || !mod.id) {
      ownershipVerifiable = false;
      unverifiableIssues.push(`unowned-path:${relPath}`);
    } else {
      verifiedModulesMap.set(mod.id, mod);
    }
  }
  for (const entryPath of taskEntriesSet) {
    const mod = resolveModuleForPath(entryPath);
    if (!mod || !mod.id) {
      ownershipVerifiable = false;
      unverifiableIssues.push(`unowned-entry:${entryPath}`);
    } else {
      verifiedModulesMap.set(mod.id, mod);
    }
  }

  // Query C1 dependency graph only through its exported functions (`reachable`).
  const baselineRoots = [];
  for (const relPath of [...taskEntriesSet, ...writePathsSet]) {
    const isNewFile = createdPathsSet.has(relPath) && !canon.baselineSet.has(relPath);
    if (!isNewFile || (graphValid && dependencyGraph.nodes.has(relPath))) {
      baselineRoots.push(relPath);
    }
  }
  const uniqueBaselineRoots = [...new Set(baselineRoots)];
  const allRoots = [...new Set([...taskEntriesSet, ...writePathsSet])];

  let graphCoverageVerifiable = graphValid && dependencyGraph.issues.length === 0 && candidateGraphValid && (!candidateGraph || candidateGraph.issues.length === 0);
  const graphIssues = graphValid ? [...dependencyGraph.issues] : ['missing-or-invalid-dependency-graph'];
  const reachablePaths = new Set();
  const opaqueEdges = [];
  let hasGraphEdgeDelta = false;

  if (graphValid) {
    let reachRes;
    try {
      reachRes = reachable(dependencyGraph, uniqueBaselineRoots, { direction: 'forward' });
    } catch {
      graphCoverageVerifiable = false;
      graphIssues.push('graph-reachable-failed');
      reachRes = null;
    }
    if (reachRes) {
      for (const p of reachRes.paths) reachablePaths.add(p);
      for (const issue of reachRes.issues) {
        graphCoverageVerifiable = false;
        graphIssues.push(issue);
      }
      opaqueEdges.push(...reachRes.opaque);
    }

    if (candidateGraph && candidateGraphValid) {
      let candReach;
      try {
        candReach = reachable(candidateGraph, allRoots, { direction: 'forward' });
      } catch {
        graphCoverageVerifiable = false;
        graphIssues.push('candidate-graph-reachable-failed');
        candReach = null;
      }
      if (candReach) {
        for (const p of candReach.paths) reachablePaths.add(p);
        for (const issue of candReach.issues) {
          graphCoverageVerifiable = false;
          graphIssues.push(issue);
        }
        opaqueEdges.push(...candReach.opaque);
      }
      const edgeIds = (g, nodes) => {
        const ids = new Set();
        for (const n of nodes) {
          for (const e of g.direct.get(n) || []) ids.add(e.id || JSON.stringify([e.from, e.to, e.kind, e.specifier]));
        }
        return ids;
      };
      const baseIds = edgeIds(dependencyGraph, reachablePaths);
      const candIds = edgeIds(candidateGraph, reachablePaths);
      if (baseIds.size !== candIds.size || [...candIds].some((id) => !baseIds.has(id))) {
        hasGraphEdgeDelta = true;
      }
    }
  }

  for (const issue of graphIssues) {
    if (!unverifiableIssues.includes(issue)) unverifiableIssues.push(issue);
  }
  const requiresSerialByOpaqueDependency = graphCoverageVerifiable && opaqueEdges.length > 0;

  const contractResult = evaluateContracts(beforeContracts, afterContracts, {
    canonicalizePath: canon.canonicalize,
    resolveModule: resolveModuleForPath,
    adapter,
  });
  if (!contractResult.known) unverifiableIssues.push('unknown-contracts');

  let hasPersistenceMigration = false;
  let hasPermissionBoundaryChange = false;
  let hasDependencyOrLockfileChange = hasGraphEdgeDelta;
  let hasBuildConfigChange = false;
  let hasTestEntryChange = false;
  let hitsFrontendRule = false;
  let allWritesAreProductionSource = writePathsSet.size > 0;

  for (const relPath of writePathsSet) {
    if (adapterVerifiable && adapter.isPersistencePath(relPath)) hasPersistenceMigration = true;
    if (adapterVerifiable && adapter.isPermissionPath(relPath)) hasPermissionBoundaryChange = true;
    if ((adapterVerifiable && adapter.isDependencyPath(relPath)) || LOCKFILE_AND_DEPENDENCY_BASENAMES.has(path.posix.basename(relPath).toLowerCase())) {
      hasDependencyOrLockfileChange = true;
    }
    const execClass = classifyExecutableConfigPath(relPath);
    if ((execClass && execClass !== 'package-management') || (adapterVerifiable && adapter.isBuildConfigPath(relPath))) {
      hasBuildConfigChange = true;
    }
    const isTest = adapterVerifiable
      ? adapter.isTestPath(relPath)
      : DEFAULT_TEST_PATH_PATTERNS.some((re) => re.test(relPath));
    if (isTest) hasTestEntryChange = true;

    if (adapterVerifiable && adapter.isFrontendPath(relPath)) hitsFrontendRule = true;

    const customProd = adapterVerifiable && typeof adapter.isProductionSource === 'function'
      ? adapter.isProductionSource(relPath)
      : null;
    const isProd = customProd !== null
      ? Boolean(customProd)
      : (!isTest && !execClass && !isDocPath(relPath) && !hasPersistenceMigration && !hasPermissionBoundaryChange);
    if (!isProd) allWritesAreProductionSource = false;
  }

  if (adapterVerifiable && typeof adapter.classifyRisks === 'function') {
    const customRisks = adapter.classifyRisks({
      writePaths: [...writePathsSet],
      writeOps,
      baselineSet: canon.baselineSet,
      draft,
    });
    if (customRisks === 'unknown' || customRisks?.verifiable === false) {
      unverifiableIssues.push('unverifiable-custom-risks');
    } else if (isPlainRecord(customRisks)) {
      if (customRisks.hasPersistenceMigration) hasPersistenceMigration = true;
      if (customRisks.hasPermissionBoundaryChange) hasPermissionBoundaryChange = true;
      if (customRisks.hasDependencyOrLockfileChange) hasDependencyOrLockfileChange = true;
      if (customRisks.hasBuildConfigChange) hasBuildConfigChange = true;
      if (customRisks.hasTestEntryChange) hasTestEntryChange = true;
      if (customRisks.hasOutOfScope) hasOutOfScope = true;
      if (customRisks.hitsFrontendRule) hitsFrontendRule = true;
    }
  }

  if (isPlainRecord(testFingerprint)) {
    for (const tp of [...(testFingerprint.entryPaths || []), ...(testFingerprint.testPaths || [])]) {
      const c = canon.canonicalize(tp);
      if (c.ok && writePathsSet.has(c.path)) hasTestEntryChange = true;
    }
  }

  if (adapterVerifiable) {
    const graphsToCheck = [graphValid ? dependencyGraph : null, candidateGraphValid ? candidateGraph : null].filter(Boolean);
    for (const p of reachablePaths) {
      if (adapter.isFrontendPath(p)) hitsFrontendRule = true;
      for (const g of graphsToCheck) {
        for (const edge of [...(g.direct.get(p) || []), ...(g.opaque.get(p) || [])]) {
          if (edge.specifier && adapter.isFrontendPackageSpecifier(edge.specifier)) hitsFrontendRule = true;
          if (edge.to && (adapter.isFrontendPath(edge.to) || adapter.isFrontendPackageSpecifier(edge.to))) {
            hitsFrontendRule = true;
          }
        }
      }
    }
    for (const baseFile of canon.baselineSet) {
      if (!baseFile.includes('/') && adapter.isFrontendPath(baseFile)) {
        hitsFrontendRule = true;
      }
    }
  }

  const dedupUnverifiable = [...new Set(unverifiableIssues)];
  const needsCompletion = dedupUnverifiable.length > 0;
  const counts = {
    modules: verifiedModulesMap.size,
    writePaths: writePathsSet.size,
    changedCrossModuleInterfaces: contractResult.changedCrossModuleInterfaceCount,
    tasks: tasks.length,
    acceptanceItems: acceptanceItems.length,
    writers: writersSet.size,
  };

  const largeReasons = [];
  if (counts.modules >= LARGE_PROJECT_THRESHOLDS.minModules) largeReasons.push('module-threshold');
  if (counts.writePaths >= LARGE_PROJECT_THRESHOLDS.minWritePaths) largeReasons.push('write-path-threshold');
  if (counts.changedCrossModuleInterfaces >= LARGE_PROJECT_THRESHOLDS.minChangedCrossModuleInterfaces) {
    largeReasons.push('cross-module-interface-threshold');
  }
  if (contractResult.hasIncompatiblePublicInterface) largeReasons.push('incompatible-public-interface');
  if (hasPersistenceMigration) largeReasons.push('persistence-migration');
  if (hasPermissionBoundaryChange) largeReasons.push('permission-boundary-change');
  if (needsCompletion) largeReasons.push('unverifiable-requires-completion');

  let tier = 'architecture';
  let fastTrackKind = null;
  // R11-I5A10：首版拒派只删除任务（DELETE_ONLY_UNSUPPORTED_V1），保持原有分级口径不误报大项目。
  let dispatchAllowed = !needsCompletion && !hasDeleteOnlyTask;

  if (largeReasons.length > 0) {
    tier = 'large';
  } else {
    const singleTask = tasks.length === 1 ? tasks[0] : null;
    const singleAcceptance = acceptanceItems.length === 1 ? acceptanceItems[0] : null;
    const taskAcceptanceIds = singleTask ? getTaskAcceptanceIds(singleTask) : [];
    const commonFastTrackOk = Boolean(
      singleTask &&
      singleAcceptance &&
      singleAcceptance.id.length > 0 &&
      singleAcceptance.text.trim().length > 0 &&
      taskAcceptanceIds.length === 1 &&
      taskAcceptanceIds[0] === singleAcceptance.id &&
      counts.modules === 1 &&
      counts.writers === 1 &&
      allTaskWritersSingle &&
      counts.changedCrossModuleInterfaces === 0 &&
      contractResult.known &&
      !hasDependencyOrLockfileChange &&
      !hasPersistenceMigration &&
      !hasPermissionBoundaryChange &&
      !hasBuildConfigChange &&
      !hasTestEntryChange &&
      !hasDelete &&
      !hasMove &&
      !hasOutOfScope &&
      exactWriteSetVerifiable &&
      adapterVerifiable &&
      testFingerprintVerifiable &&
      hasBaseline &&
      graphCoverageVerifiable &&
      !requiresSerialByOpaqueDependency &&
      allWritesAreProductionSource
    );

    if (commonFastTrackOk) {
      const onlyMod = [...verifiedModulesMap.values()][0];
      const cond1SingleExistingFix = Boolean(
        writePathsSet.size === 1 &&
        writeOps.length === 1 &&
        (writeOps[0].op === 'modify' || writeOps[0].op === 'update') &&
        writeOps[0].file.existsInBaseline &&
        contractResult.changes.length === 0 &&
        !contractResult.hashChanged
      );

      const cliCheckPaths = taskEntriesSet.size > 0 ? [...taskEntriesSet] : [...writePathsSet];
      const confirmedCliEntries = cliCheckPaths.filter((p) => adapter.isCliEntry(p, {
        existsInBaseline: canon.baselineSet.has(p),
        baselineSet: canon.baselineSet,
      }));
      const hasNonCliEntry = taskEntriesSet.size > 0 && [...taskEntriesSet].some((p) => !confirmedCliEntries.includes(p));

      const cond2PureCli = Boolean(
        writePathsSet.size >= 1 &&
        writePathsSet.size <= SMALL_CLI_MAX_PRODUCTION_PATHS &&
        (onlyMod.kind === 'cli' || onlyMod.isNewPrivateSubdir === true) &&
        confirmedCliEntries.length === 1 &&
        !hasNonCliEntry &&
        !hitsFrontendRule &&
        testFingerprint.supportedCommand === true
      );

      if (cond1SingleExistingFix) {
        tier = 'small_fast_track';
        fastTrackKind = 'existing_single_file_fix';
      } else if (cond2PureCli) {
        tier = 'small_fast_track';
        fastTrackKind = 'pure_cli';
      }
    }
  }

  return {
    policyVersion: DISPATCH_POLICY_VERSION,
    ...(hasDeleteOnlyTask ? { code: 'DELETE_ONLY_UNSUPPORTED_V1', detail: '首版不支持只删除文件的任务，请手动删除。' } : {}),
    tier,
    fastTrackKind,
    dispatchAllowed,
    needsCompletion,
    requiresSerialByOpaqueDependency,
    unverifiableIssues: dedupUnverifiable,
    largeReasons,
    counts,
    verifiedModules: [...verifiedModulesMap.keys()],
    writePaths: [...writePathsSet],
    contracts: contractResult,
    risks: {
      hasPersistenceMigration,
      hasPermissionBoundaryChange,
      hasDependencyOrLockfileChange,
      hasBuildConfigChange,
      hasTestEntryChange,
      hasDelete,
      hasMove,
      hasOutOfScope,
      hitsFrontendRule,
    },
    graphSummary: {
      valid: graphValid && candidateGraphValid,
      issues: [...new Set(graphIssues)],
      opaqueEdges,
      hasGraphEdgeDelta,
    },
  };
}

module.exports = {
  DISPATCH_POLICY_VERSION,
  LARGE_PROJECT_THRESHOLDS,
  SMALL_CLI_MAX_PRODUCTION_PATHS,
  normalizeAcceptanceItems,
  evaluateContracts,
  classifyProjectPlan,
  createDefaultNodeAdapter,
};
