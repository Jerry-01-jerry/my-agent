'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isBuiltin } = require('node:module');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { classifySensitiveName } = require('./files');

const CJS_EXTENSIONS = ['.js', '.json', '.node'];
const SCRIPT_EXTENSIONS = new Set(['', '.js', '.cjs', '.mjs']);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const moduleError = (reason) => Object.assign(new Error(reason), { reason });
const parentDir = (file) => path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file);

function getParser() {
  try {
    return require('acorn');
  } catch {
    throw moduleError('parser-unavailable');
  }
}

function parseDependencies(source, format) {
  const acorn = getParser();
  const options = { ecmaVersion: 'latest', sourceType: format || 'script' };
  let ast;
  try {
    ast = acorn.parse(source, { ...options, allowReturnOutsideFunction: options.sourceType === 'script' });
  } catch (error) {
    if (format) throw error;
    ast = acorn.parse(source, { ...options, sourceType: 'module' });
    format = 'module';
  }

  const dependencies = [];
  const requireCalls = [];
  let indirectRequire = false;
  const literal = (node) => {
    if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
    return null;
  };

  // Walk Acorn nodes only. A use of the loader as a value, rebinding, or a shadowed name
  // makes CJS calls in this file ambiguous. Static ESM declarations remain independent.
  const stack = [[ast, null, '']];
  while (stack.length) {
    const [node, parent, field] = stack.pop();
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration') {
      if (node.source) dependencies.push({ kind: 'import', specifier: literal(node.source) });
    } else if (node.type === 'ImportExpression') {
      dependencies.push({ kind: 'import()', specifier: literal(node.source) });
    } else if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
      requireCalls.push(literal(node.arguments[0]));
    } else if (node.type === 'Identifier' && node.name === 'require') {
      const directCall = parent?.type === 'CallExpression' && field === 'callee';
      const ordinaryProperty = parent?.type === 'Property' && field === 'key' && !parent.computed && !parent.shorthand;
      const memberProperty = parent?.type === 'MemberExpression' && field === 'property' && !parent.computed &&
        (parent.object.type !== 'Identifier' || !['module', 'global', 'globalThis'].includes(parent.object.name));
      const loaderProperty = parent?.type === 'MemberExpression' && field === 'object' &&
        ['main', 'cache', 'resolve', 'extensions'].includes(parent.computed ? literal(parent.property) : parent.property.name);
      if (!directCall && !ordinaryProperty && !memberProperty && !loaderProperty) indirectRequire = true;
    } else if (node.type === 'Identifier' && (node.name === 'createRequire' || node.name === 'eval' || node.name === 'Function')) {
      dependencies.push({ kind: 'runtime-loader', specifier: null });
    } else if (node.type === 'MemberExpression' && node.computed) {
      const property = literal(node.property);
      const loaderObject = node.object.type === 'Identifier' && ['module', 'global', 'globalThis'].includes(node.object.name);
      if (property === 'createRequire' || (loaderObject && (property === null || property === 'require'))) {
        dependencies.push({ kind: 'runtime-loader', specifier: null });
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) stack.push([item, node, key]);
      } else if (child?.type) {
        stack.push([child, node, key]);
      }
    }
  }
  for (const specifier of requireCalls) {
    dependencies.push({ kind: 'require', specifier: indirectRequire || format === 'module' ? null : specifier });
  }
  if (indirectRequire && !requireCalls.length) {
    dependencies.push({ kind: 'runtime-loader', specifier: null });
  }
  return dependencies;
}

function makeTree(root) {
  const realRoot = fs.realpathSync.native(root);
  const rootInfo = fs.lstatSync(realRoot);
  if (!rootInfo.isDirectory()) throw moduleError('invalid-root');
  const inspected = new Map();
  const directoryNames = new Map();

  function relative(absolute) {
    const rel = path.relative(realRoot, absolute);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw moduleError('outside-tree');
    }
    return rel.split(path.sep).join('/');
  }

  function inspect(rel) {
    if (!rel) return { rel: '', absolute: realRoot, stat: rootInfo };
    if (inspected.has(rel)) return inspected.get(rel);
    const parts = rel.split('/');
    if (parts.some((part) => part === '..' || part === '.' || classifySensitiveName(part))) {
      throw moduleError('protected-or-invalid-path');
    }
    const dir = inspect(parentDir(rel));
    if (!dir?.stat.isDirectory()) return null;
    const name = parts.at(-1);
    const absolute = path.join(dir.absolute, name);
    let stat;
    try {
      stat = fs.lstatSync(absolute, { bigint: true });
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      inspected.set(rel, null);
      return null;
    }
    if (stat.isSymbolicLink() || stat.dev !== BigInt(rootInfo.dev) ||
        (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1n))) {
      throw moduleError('unsupported-file-identity');
    }
    if (!directoryNames.has(dir.rel)) directoryNames.set(dir.rel, new Set(fs.readdirSync(dir.absolute)));
    const names = directoryNames.get(dir.rel);
    let canonicalName = name;
    if (!names.has(name)) {
      const identityMatches = [...names].filter((actual) => {
        const info = fs.lstatSync(path.join(dir.absolute, actual), { bigint: true });
        return info.dev === stat.dev && info.ino === stat.ino;
      });
      if (identityMatches.length !== 1 || classifySensitiveName(identityMatches[0])) {
        throw moduleError('ambiguous-file-identity');
      }
      [canonicalName] = identityMatches;
    }
    const entry = {
      rel: dir.rel ? dir.rel + '/' + canonicalName : canonicalName,
      absolute: path.join(dir.absolute, canonicalName),
      stat,
    };
    inspected.set(rel, entry);
    return entry;
  }

  function read(file) {
    const fd = fs.openSync(file.absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== file.stat.dev || stat.ino !== file.stat.ino) {
        throw moduleError('changed-file-identity');
      }
      return fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  }
  return { realRoot, relative, inspect, read };
}

function makeResolver(tree, aliases, extraConditions) {
  const manifests = new Map();
  function file(rel) {
    const entry = tree.inspect(rel);
    return entry?.stat.isFile() ? entry.rel : null;
  }
  function manifest(dir, inputs) {
    const config = dir ? dir + '/package.json' : 'package.json';
    const entry = tree.inspect(config);
    inputs.add(entry?.rel || config);
    if (!entry) return null;
    if (!entry.stat.isFile()) throw moduleError('invalid-package-json');
    if (!manifests.has(entry.rel)) {
      const value = JSON.parse(tree.read(entry));
      if (!record(value)) throw moduleError('invalid-package-json');
      manifests.set(entry.rel, value);
    }
    return manifests.get(entry.rel);
  }
  function scope(dir, inputs) {
    for (;;) {
      if (path.posix.basename(dir) === 'node_modules') return null;
      const pkg = manifest(dir, inputs);
      if (pkg) return { dir, pkg };
      if (!dir) return null;
      dir = parentDir(dir);
    }
  }
  function cjsFile(rel) {
    const exact = rel && file(rel);
    if (exact) return exact;
    if (rel) {
      for (const extension of CJS_EXTENSIONS) {
        const match = file(rel + extension);
        if (match) return match;
      }
    }
    return null;
  }
  function index(dir) {
    for (const ext of CJS_EXTENSIONS) {
      const match = file(path.posix.join(dir, 'index' + ext));
      if (match) return match;
    }
    return null;
  }
  function packageMain(dir, pkg) {
    if (typeof pkg?.main === 'string' && pkg.main) {
      const base = tree.relative(path.resolve(tree.realRoot, dir, pkg.main));
      const match = cjsFile(base);
      if (match) return match;
      const nested = index(base);
      if (nested) return nested;
    }
    return index(dir);
  }
  function cjsPath(rel, inputs, trailingSlash = false) {
    if (!trailingSlash) {
      const match = cjsFile(rel);
      if (match) return match;
    }
    const dir = tree.inspect(rel);
    return dir?.stat.isDirectory() ? packageMain(dir.rel, manifest(dir.rel, inputs)) : null;
  }

  function mappingValue(map, key) {
    if (own(map, key) && !key.includes('*')) return { value: map[key], star: null };
    const match = Object.keys(map).filter((pattern) => {
      const star = pattern.indexOf('*');
      return star >= 0 && star === pattern.lastIndexOf('*') &&
        key.startsWith(pattern.slice(0, star)) && key.endsWith(pattern.slice(star + 1)) &&
        key.length >= pattern.length;
    }).sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)[0];
    if (!match) return { value: undefined, star: null };
    const start = match.indexOf('*');
    return { value: map[match], star: key.slice(start, key.length - (match.length - start - 1)) };
  }

  function packageTarget(value, star, dir, imports, esm, inputs) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
      const target = star === null ? value : value.replaceAll('*', () => star);
      if (!target.startsWith('./')) {
        if (!imports || /^[.#/]/.test(target) || /^[a-z][a-z0-9+.-]*:/i.test(target)) {
          throw moduleError('invalid-package-target');
        }
        // Package imports may alias another package. Resolution starts in the package scope.
        const resolved = isBuiltin(target)
          ? esm && 'node:' + target
          : barePackage(path.posix.join(dir, 'package.json'), target, esm, inputs, true);
        if (!resolved) throw moduleError('unresolved-package-target');
        return { resolved };
      }
      const url = new URL(target, pathToFileURL(path.join(tree.realRoot, dir, 'package.json')));
      const decoded = decodeURIComponent(target.split(/[?#]/, 1)[0]);
      if (decoded.slice(2).split(/[/\\]/).some((part) => ['.', '..', 'node_modules'].includes(part.toLowerCase()))) {
        throw moduleError('invalid-package-target');
      }
      return { exact: tree.relative(fileURLToPath(url)) };
    }
    if (Array.isArray(value)) {
      let last;
      for (const option of value) {
        try {
          const selected = packageTarget(option, star, dir, imports, esm, inputs);
          if (selected === undefined) continue;
          if (selected !== null) return selected;
          last = null;
        } catch (error) {
          if (error.reason !== 'invalid-package-target') throw error;
          last = error;
        }
      }
      if (last) throw last;
      return null;
    }
    if (!record(value)) throw moduleError('invalid-package-target');
    if (Object.keys(value).some((key) => /^(0|[1-9]\d*)$/.test(key) && Number(key) < 2 ** 32 - 1)) {
      throw moduleError('invalid-package-conditions');
    }
    const conditions = new Set(['node', 'node-addons', esm ? 'import' : 'require', ...extraConditions]);
    if (process.features.require_module) conditions.add('module-sync');
    for (const [key, target] of Object.entries(value)) {
      if (key !== 'default' && !conditions.has(key)) continue;
      const selected = packageTarget(target, star, dir, imports, esm, inputs);
      if (selected !== undefined) return selected;
    }
    return undefined;
  }

  function mappedPackage(map, key, dir, imports, esm, inputs) {
    if (!imports) {
      const subpaths = record(map) ? Object.keys(map).filter((entry) => entry.startsWith('.')) : [];
      if (!subpaths.length) map = { '.': map };
      else if (subpaths.length !== Object.keys(map).length) throw moduleError('invalid-package-exports');
    }
    if (!record(map)) return null;
    const { value, star } = mappingValue(map, key);
    const selected = packageTarget(value, star, dir, imports, esm, inputs);
    if (!selected) return null;
    return own(selected, 'resolved') ? selected.resolved : file(selected.exact);
  }

  function barePackage(from, specifier, esm, inputs, strictPath = esm) {
    const match = /^((?:@[^/]+\/)?[^/@%\\]+)(?:\/(.*))?$/.exec(specifier);
    if (!match || match[1].startsWith('.')) return null;
    const [, packageName, subpath] = match;
    const key = subpath === undefined ? '.' : './' + subpath;
    const ownScope = scope(parentDir(from), inputs);
    if (ownScope?.pkg.name === packageName && ownScope.pkg.exports != null) {
      return mappedPackage(ownScope.pkg.exports, key, ownScope.dir, false, esm, inputs);
    }
    for (let dir = parentDir(from); ; dir = parentDir(dir)) {
      if (path.posix.basename(dir) !== 'node_modules') {
        const candidate = path.posix.join(dir, 'node_modules', packageName);
        const entry = tree.inspect(candidate);
        const pkg = manifest(entry?.rel || candidate, inputs);
        if (pkg?.exports != null) return mappedPackage(pkg.exports, key, entry.rel, false, esm, inputs);
        if (!strictPath) {
          const target = subpath === undefined ? candidate : path.posix.join(candidate, subpath);
          const resolved = cjsPath(target, inputs, subpath?.endsWith('/'));
          if (resolved) return resolved;
          if (!dir) return null;
          continue;
        }
        if (entry?.stat.isDirectory()) {
          if (subpath === undefined) return packageMain(entry.rel, pkg);
          const pkgUrl = pathToFileURL(path.join(entry.absolute, 'package.json'));
          const url = new URL(key, pkgUrl);
          return url.pathname.endsWith('/') ? null : file(tree.relative(fileURLToPath(url)));
        }
      }
      if (!dir) return null;
    }
  }

  function nodeResolve(from, specifier, esm, inputs) {
    if (isBuiltin(specifier)) return 'node:' + specifier.replace(/^node:/, '');
    if (specifier.startsWith('#')) {
      if (specifier === '#' || specifier.startsWith('#/')) return null;
      const owner = scope(parentDir(from), inputs);
      return owner ? mappedPackage(owner.pkg.imports, specifier, owner.dir, true, esm, inputs) : null;
    }

    const relative = /^\.{1,2}(\/|$)/.test(specifier);
    if (relative || specifier.startsWith('/') || (esm && specifier.startsWith('file:'))) {
      const fromAbsolute = path.join(tree.realRoot, from);
      if (esm) {
        const url = new URL(specifier, pathToFileURL(fromAbsolute));
        if (url.pathname.endsWith('/')) return null;
        return file(tree.relative(fileURLToPath(url)));
      }
      const absolute = path.resolve(path.dirname(fromAbsolute), specifier);
      return cjsPath(tree.relative(absolute), inputs, /(?:^|\/)\.{1,2}$|\/$/.test(specifier));
    }
    if (!specifier || /^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null;
    return barePackage(from, specifier, esm, inputs);
  }

  return {
    scope,
    resolve(from, kind, specifier, inputs) {
      const alias = aliases.get(specifier);
      if (alias !== undefined) {
        for (const input of alias.inputs || []) inputs.add(input);
        return file(alias.target);
      }
      return nodeResolve(from, specifier, kind !== 'require', inputs);
    },
  };
}

function relativeInput(value) {
  if (typeof value !== 'string' || !value || path.isAbsolute(value) || value.includes('\\') ||
      value.split('/').some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('\0'))) {
    throw moduleError('invalid-relative-path');
  }
  return value;
}

function addIndex(index, key, value) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(value);
}

/**
 * Build on a trusted, frozen tree. Provide all task entries and any existing write paths
 * as roots. Other source types require a complete per-file adapter dependency list.
 */
function buildDependencyGraph({
  root, entries, aliases = new Map(), adapterDependencies = new Map(), conditions = [],
  complete = true, caseInsensitive = false, unicodeNormalization = 'NFC',
}) {
  const tree = makeTree(root);
  const resolver = makeResolver(tree, aliases, conditions);
  const nodes = new Map();
  const direct = new Map();
  const reverse = new Map();
  const opaque = new Map();
  const allEdges = new Map();
  const pending = [...entries];
  const graphIssues = complete ? [] : ['incomplete-scan'];

  function normalized(rel) {
    const name = unicodeNormalization ? rel.normalize(unicodeNormalization) : rel;
    return caseInsensitive ? name.toLowerCase() : name;
  }
  function keyOf(rel) {
    relativeInput(rel);
    // Resolve real spelling when the filesystem aliases existing paths. Planned absent
    // paths use the host-supplied case/normalization rules.
    try {
      return normalized(tree.inspect(rel)?.rel || rel);
    } catch {
      return normalized(rel);
    }
  }
  function edge(from, to, kind, specifier) {
    const id = JSON.stringify([from, to, kind, specifier]);
    if (allEdges.has(id)) return;
    const value = { id, from, to, kind, specifier };
    allEdges.set(id, value);
    addIndex(direct, from, value);
    addIndex(reverse, to, value);
  }
  function unresolved(from, kind, specifier, reason) {
    const value = { from, to: null, kind, specifier, reason };
    addIndex(opaque, from, value);
    addIndex(direct, from, value);
  }

  for (let i = 0; i < pending.length; i++) {
    const requested = pending[i];
    const key = keyOf(requested);
    let entry;
    try {
      entry = tree.inspect(requested);
    } catch (error) {
      unresolved(key, 'source', requested, error.reason || 'unreadable-path');
    }
    const previous = nodes.get(key);
    if (previous) {
      if (entry && previous.path !== entry.rel) unresolved(key, 'source', requested, 'ambiguous-file-identity');
      continue;
    }
    nodes.set(key, { path: entry?.rel || requested });
    if (!entry?.stat.isFile()) {
      unresolved(key, 'source', requested, 'missing-or-non-file-source');
      continue;
    }

    const inputs = new Set();
    try {
      const extension = path.posix.extname(entry.rel);
      if (extension === '.node') continue;
      if (adapterDependencies.has(entry.rel)) {
        for (const target of adapterDependencies.get(entry.rel)) {
          const rel = relativeInput(target);
          if (!tree.inspect(rel)?.stat.isFile()) {
            unresolved(key, 'adapter', rel, 'unresolved-adapter-target');
          } else {
            edge(key, keyOf(rel), 'adapter', rel);
            pending.push(rel);
          }
        }
      }
      if (SCRIPT_EXTENSIONS.has(extension)) {
        let format;
        if (extension === '.mjs') format = 'module';
        else if (extension === '.cjs') format = 'script';
        else {
          const scope = resolver.scope(parentDir(entry.rel), inputs);
          if (scope?.pkg.type === 'module') format = 'module';
          else if (scope?.pkg.type === 'commonjs') format = 'script';
        }
        for (const { kind, specifier } of parseDependencies(tree.read(entry), format)) {
          if (specifier === null) {
            unresolved(key, kind, null, 'dynamic-specifier-or-loader');
            continue;
          }
          try {
            const target = resolver.resolve(entry.rel, kind, specifier, inputs);
            if (!target) {
              unresolved(key, kind, specifier, 'unresolved-specifier');
            } else if (target.startsWith('node:')) {
              edge(key, target, kind, specifier);
            } else {
              edge(key, keyOf(target), kind, specifier);
              pending.push(target);
            }
          } catch (error) {
            unresolved(key, kind, specifier, error.reason || 'resolution-error');
          }
        }
      } else if (extension !== '.json' && !adapterDependencies.has(entry.rel)) {
        unresolved(key, 'source', entry.rel, 'unsupported-source-format');
      }
    } catch (error) {
      unresolved(key, 'source', entry.rel,
        error.reason || (error instanceof SyntaxError ? 'unsupported-syntax-or-invalid-config' : 'unreadable-source'));
    }
    for (const config of inputs) {
      try {
        const target = keyOf(config);
        if (target !== key) edge(key, target, 'resolution-input', config);
      } catch {
        unresolved(key, 'resolution-input', config, 'invalid-resolution-input');
      }
    }
  }

  return { nodes, direct, reverse, opaque, edges: [...allEdges.values()], issues: graphIssues, keyOf };
}

function walk(graph, roots, direction) {
  if (direction !== 'forward' && direction !== 'reverse') throw new TypeError('invalid graph direction');
  const index = direction === 'forward' ? graph.direct : graph.reverse;
  const target = direction === 'forward' ? 'to' : 'from';
  const paths = new Set();
  const opaque = [];
  const pending = [...roots];
  for (let i = 0; i < pending.length; i++) {
    const key = pending[i];
    if (paths.has(key)) continue;
    paths.add(key);
    opaque.push(...(graph.opaque.get(key) || []));
    for (const edge of index.get(key) || []) {
      if (edge[target] !== null && !edge[target].startsWith('node:')) pending.push(edge[target]);
    }
  }
  return { paths, opaque, issues: graph.issues.slice() };
}

/**
 * Includes roots. `opaque` covers visited nodes in either direction.
 * `allOpaque` covers the entire graph for callers checking for hidden incoming edges.
 */
function reachable(graph, roots, { direction = 'forward' } = {}) {
  const keys = Array.from(roots, graph.keyOf);
  const result = walk(graph, keys, direction);
  for (const key of keys) {
    if (!graph.nodes.has(key) && !graph.reverse.has(key)) result.issues.push('unscanned-root:' + key);
  }
  return { ...result, allOpaque: [...graph.opaque.values()].flat() };
}

function normalizeContract(value) {
  if (value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value)) return value;
  if (Array.isArray(value) && Object.keys(value).length === value.length) return Array.from(value, normalizeContract);
  if (record(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    const fields = [];
    for (const key of Object.keys(value).sort()) {
      const field = value[key];
      if (field !== undefined) fields.push([key, normalizeContract(field)]);
    }
    return Object.fromEntries(fields);
  }
  throw new TypeError('contract signature must be JSON data');
}

function compareContracts(before, after) {
  function index(list) {
    const indexed = new Map();
    for (const { from, to, id, signature } of list) {
      if ([from, to, id].some((part) => typeof part !== 'string' || !part.trim())) throw new TypeError('invalid contract key');
      const key = JSON.stringify([from, to, id]);
      if (indexed.has(key)) throw new TypeError('duplicate contract key');
      indexed.set(key, JSON.stringify(normalizeContract(signature)));
    }
    return indexed;
  }

  let left;
  let right;
  try {
    left = index(before);
    right = index(after);
  } catch {
    return { known: false, changes: [] };
  }
  const changes = [];
  const keys = new Set([...left.keys(), ...right.keys()]);
  for (const key of [...keys].sort()) {
    if (left.get(key) === right.get(key)) continue;
    const [from, to, id] = JSON.parse(key);
    const status = !left.has(key) ? 'added' : !right.has(key) ? 'removed' : 'modified';
    // A changed signature requires approval. Without an adapter's compatibility rules
    // any modification may be breaking (e.g. required input, export, or error protocol).
    changes.push({ from, to, id, status, potentiallyIncompatible: status !== 'added' });
  }
  return { known: true, changes };
}

/**
 * Task descriptors: { id, entries, writes, inputs?, dependsOn? }. Path lists are
 * project-relative. Adapter-known shared contracts/test launchers go in inputs.
 * Contract descriptors: { from, to, id, signature }, with endpoints as file paths.
 */
function detectConflict(graph, left, right, {
  candidateGraph, beforeContracts = [], afterContracts = beforeContracts,
} = {}) {
  const reasons = [];
  function taskOn(current, task) {
    const writes = new Set(Array.from(task.writes, current.keyOf));
    const roots = Array.from(task.entries, current.keyOf);
    const sources = [...roots, ...writes];
    const dependencies = walk(current, sources, 'forward');
    const uses = new Set([...dependencies.paths, ...Array.from(task.inputs || [], current.keyOf)]);
    const unscanned = sources.filter((source) => !current.nodes.has(source) && !current.reverse.has(source));
    const issues = [...dependencies.issues, ...unscanned.map((source) => 'unscanned-root:' + source)];
    if (!sources.length) issues.push('missing-task-roots');
    if (issues.length || dependencies.opaque.length) {
      reasons.push({ type: 'opaque', task: task.id, issues, edges: dependencies.opaque });
    }
    return { writes, uses };
  }

  function check(current) {
    const a = taskOn(current, left);
    const b = taskOn(current, right);
    for (const file of a.writes) {
      if (b.writes.has(file)) reasons.push({ type: 'overlapping-write', path: file });
      else if (b.uses.has(file)) reasons.push({ type: 'write-dependency', writer: left.id, reader: right.id, path: file });
    }
    for (const file of b.writes) {
      if (!a.writes.has(file) && a.uses.has(file)) {
        reasons.push({ type: 'write-dependency', writer: right.id, reader: left.id, path: file });
      }
    }
    return [...a.uses, ...b.uses];
  }

  if (left.dependsOn?.includes(right.id) || right.dependsOn?.includes(left.id)) {
    reasons.push({ type: 'declared-order' });
  }
  const related = new Set(check(graph));
  if (candidateGraph) {
    for (const file of check(candidateGraph)) related.add(file);
    const baselineEdges = new Set(graph.edges.map((edge) => edge.id));
    for (const edge of candidateGraph.edges) {
      if (!baselineEdges.has(edge.id) && related.has(edge.from)) reasons.push({ type: 'added-edge', edge });
    }
  }
  let contracts;
  try {
    const canonical = (list, current) => Array.from(list, (contract) => ({
      ...contract, from: current.keyOf(contract.from), to: current.keyOf(contract.to),
    }));
    contracts = compareContracts(canonical(beforeContracts, graph), canonical(afterContracts, candidateGraph || graph));
  } catch {
    contracts = { known: false, changes: [] };
  }
  if (!contracts.known) reasons.push({ type: 'unknown-contract' });
  for (const change of contracts.changes) {
    if (related.has(change.from) || related.has(change.to)) reasons.push({ type: 'changed-contract', change });
  }
  const unique = [...new Map(reasons.map((reason) => [JSON.stringify(reason), reason])).values()];
  return { conflict: unique.length > 0, reasons: unique };
}

/**
 * R11-I5A4（P2-2）：合并多个私有沙盒构建的依赖图。
 * 不同写手各自在独立沙盒修改自己的文件；ownerByPath 标出每个被改动路径归属哪个沙盒下标，
 * 合并时该路径的节点/出边/不透明边只取对应沙盒，避免未改动沙盒里的基线旧视图覆盖写手改动。
 */
function mergeDependencyGraphs(graphs, { ownerByPath = null } = {}) {
  const valid = (Array.isArray(graphs) ? graphs : []).filter((g) => g && g.nodes instanceof Map);
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];

  const ownerMap = new Map();
  if (ownerByPath instanceof Map) {
    for (const [k, v] of ownerByPath.entries()) ownerMap.set(String(k).replace(/\\/g, '/').replace(/^\.\//, ''), v);
  } else if (record(ownerByPath)) {
    for (const [k, v] of Object.entries(ownerByPath)) ownerMap.set(String(k).replace(/\\/g, '/').replace(/^\.\//, ''), v);
  }

  const keyOf = valid[0].keyOf || ((rel) => String(rel));
  const nodes = new Map();
  const direct = new Map();
  const reverse = new Map();
  const opaque = new Map();
  const allEdges = new Map();
  const issuesSet = new Set();

  const allNodeKeys = new Set();
  for (const g of valid) {
    for (const key of g.nodes.keys()) allNodeKeys.add(key);
    if (g.opaque instanceof Map) {
      for (const key of g.opaque.keys()) allNodeKeys.add(key);
    }
    for (const issue of Array.isArray(g.issues) ? g.issues : []) issuesSet.add(issue);
  }

  for (const key of allNodeKeys) {
    const ownerIdx = ownerMap.has(key) ? ownerMap.get(key) : null;
    let chosen = null;
    if (Number.isInteger(ownerIdx) && ownerIdx >= 0 && ownerIdx < valid.length) {
      chosen = valid[ownerIdx];
    } else {
      chosen = valid.find((g) => g.nodes.has(key)) || valid[0];
    }
    if (chosen.nodes.has(key)) {
      nodes.set(key, chosen.nodes.get(key));
    }
    const directList = chosen.direct instanceof Map ? (chosen.direct.get(key) || []) : [];
    const opaqueList = chosen.opaque instanceof Map ? (chosen.opaque.get(key) || []) : [];
    const seenOpaque = new Set();
    for (const item of opaqueList) {
      const sig = JSON.stringify([item.from, item.kind, item.specifier, item.reason]);
      if (seenOpaque.has(sig)) continue;
      seenOpaque.add(sig);
      addIndex(opaque, key, item);
      addIndex(direct, key, item);
    }
    for (const edge of directList) {
      if (!edge || edge.to === null) continue;
      const id = edge.id || JSON.stringify([edge.from, edge.to, edge.kind, edge.specifier]);
      if (allEdges.has(id)) continue;
      const normalizedEdge = { id, from: edge.from, to: edge.to, kind: edge.kind, specifier: edge.specifier };
      allEdges.set(id, normalizedEdge);
      addIndex(direct, normalizedEdge.from, normalizedEdge);
      addIndex(reverse, normalizedEdge.to, normalizedEdge);
    }
  }

  return {
    nodes,
    direct,
    reverse,
    opaque,
    edges: [...allEdges.values()],
    issues: [...issuesSet],
    keyOf,
  };
}

const MANIFEST_DEPENDENCY_SECTIONS = Object.freeze([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]);

const UNRESOLVED_EXTERNAL_REASONS = new Set([
  'unresolved-specifier',
  'unresolved-package-target',
  'resolution-error',
]);

function isExternalPackageSpecifier(specifier) {
  if (typeof specifier !== 'string') return false;
  const trimmed = specifier.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('/') || trimmed.startsWith('#')) {
    return false;
  }
  if (trimmed.startsWith('node:') || isBuiltin(trimmed)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false;
  return true;
}

function readManifestDependencies(rootDir, relPath) {
  if (typeof rootDir !== 'string' || !rootDir) {
    return { exists: false, unparseable: false, sections: {} };
  }
  const abs = path.join(rootDir, ...relPath.split('/'));
  let raw;
  try {
    raw = fs.readFileSync(abs, 'utf8');
  } catch {
    return { exists: false, unparseable: false, sections: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { exists: true, unparseable: true, sections: {} };
  }
  if (!record(parsed)) {
    return { exists: true, unparseable: true, sections: {} };
  }
  const sections = {};
  for (const section of MANIFEST_DEPENDENCY_SECTIONS) {
    const map = {};
    if (record(parsed[section])) {
      for (const [pkg, ver] of Object.entries(parsed[section])) {
        map[pkg] = typeof ver === 'string' ? ver : JSON.stringify(ver);
      }
    }
    sections[section] = map;
  }
  return { exists: true, unparseable: false, sections };
}

/**
 * R11-I5A4（P2-2 外部依赖）：独立于 resolution-input 过滤，单独比对两类外部依赖变化：
 * 1) 代码里新增的未解析外部包引用（bare package specifier，排除 ./ ../ / # node: builtin）；
 * 2) package.json 中 dependencies/devDependencies/optionalDependencies/peerDependencies 的增删改。
 */
function compareExternalDependencies({
  baselineGraph = null,
  candidateGraph = null,
  baselineDir = null,
  candidateDirs = [],
  touchedPaths = null,
} = {}) {
  const touched = new Set(
    (Array.isArray(touchedPaths) ? touchedPaths : [])
      .map((rel) => String(rel).replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(Boolean)
  );

  const addedUnresolvedPackages = [];
  if (candidateGraph && candidateGraph.opaque instanceof Map) {
    const baseOpaqueKeys = new Set();
    if (baselineGraph && baselineGraph.opaque instanceof Map) {
      for (const list of baselineGraph.opaque.values()) {
        for (const item of Array.isArray(list) ? list : []) {
          if (!item) continue;
          baseOpaqueKeys.add(JSON.stringify([item.from, item.kind, item.specifier, item.reason]));
        }
      }
    }
    const seen = new Set();
    for (const [from, list] of candidateGraph.opaque.entries()) {
      const normFrom = String(from).replace(/\\/g, '/').replace(/^\.\//, '');
      if (touched.size > 0 && !touched.has(normFrom)) continue;
      for (const item of Array.isArray(list) ? list : []) {
        if (!item) continue;
        if (!UNRESOLVED_EXTERNAL_REASONS.has(item.reason)) continue;
        if (!isExternalPackageSpecifier(item.specifier)) continue;
        const key = JSON.stringify([item.from, item.kind, item.specifier, item.reason]);
        if (baseOpaqueKeys.has(key) || seen.has(key)) continue;
        seen.add(key);
        addedUnresolvedPackages.push({
          from: normFrom,
          kind: item.kind,
          specifier: item.specifier,
          reason: item.reason,
        });
      }
    }
  }

  const manifestDependencyChanges = [];
  const dirs = (Array.isArray(candidateDirs) ? candidateDirs : []).filter((d) => typeof d === 'string' && d);
  if (typeof baselineDir === 'string' && baselineDir && dirs.length > 0) {
    const manifestPaths = new Set(['package.json']);
    for (const rel of touched) {
      if (rel === 'package.json' || rel.endsWith('/package.json')) manifestPaths.add(rel);
    }
    const seenChange = new Set();
    for (const pkgRel of manifestPaths) {
      const baseManifest = readManifestDependencies(baselineDir, pkgRel);
      for (const candDir of dirs) {
        const candManifest = readManifestDependencies(candDir, pkgRel);
        if (candManifest.unparseable && !baseManifest.unparseable) {
          const item = { path: pkgRel, section: null, package: null, status: 'invalid-manifest', before: null, after: null };
          const sig = JSON.stringify(item);
          if (!seenChange.has(sig)) {
            seenChange.add(sig);
            manifestDependencyChanges.push(item);
          }
          continue;
        }
        if (candManifest.unparseable) continue;
        for (const section of MANIFEST_DEPENDENCY_SECTIONS) {
          const baseSec = (baseManifest.sections && baseManifest.sections[section]) || {};
          const candSec = (candManifest.sections && candManifest.sections[section]) || {};
          const allPkgs = new Set([...Object.keys(baseSec), ...Object.keys(candSec)]);
          for (const pkgName of [...allPkgs].sort()) {
            const before = own(baseSec, pkgName) ? baseSec[pkgName] : null;
            const after = own(candSec, pkgName) ? candSec[pkgName] : null;
            if (before === after) continue;
            const status = before === null ? 'added' : after === null ? 'removed' : 'changed';
            const item = { path: pkgRel, section, package: pkgName, status, before, after };
            const sig = JSON.stringify(item);
            if (!seenChange.has(sig)) {
              seenChange.add(sig);
              manifestDependencyChanges.push(item);
            }
          }
        }
      }
    }
  }

  return {
    addedUnresolvedPackages,
    manifestDependencyChanges,
    hasChanges: addedUnresolvedPackages.length > 0 || manifestDependencyChanges.length > 0,
  };
}

module.exports = {
  buildDependencyGraph,
  reachable,
  normalizeContract,
  compareContracts,
  detectConflict,
  mergeDependencyGraphs,
  compareExternalDependencies,
};
