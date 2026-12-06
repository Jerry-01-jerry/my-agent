'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { buildDependencyGraph, reachable } = require('./role-dependencies');
const { diffTrees } = require('./candidate-gate');

const writerLimits = Object.freeze({ economy: 1, default: 3, best: 5 });
const key = value => value.normalize('NFC').toLowerCase();
const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function planFeatureLines(tasks, order, root, tier = 'default') {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const ordered = order.map(id => byId.get(id));
  const entries = tasks.flatMap(task => task.writeScope);
  const assets = entries.filter(p => /\.(?:txt|png|jpe?g|webp|woff2?)$/i.test(p));
  const graph = buildDependencyGraph({ root, entries, caseInsensitive: true,
    adapterDependencies: new Map(assets.map(p => [p, []])) });
  const parents = new Map(order.map(id => [id, id]));
  const rootOf = id => {
    while (parents.get(id) !== id) id = parents.get(id);
    return id;
  };
  const uses = new Map(ordered.map(task => {
    const reach = reachable(graph, task.writeScope);
    // A planned new file has no baseline imports. Other unresolved loaders preclude independent lines.
    const unknown = reach.issues.length || reach.opaque.some(edge =>
      edge.reason !== 'missing-or-non-file-source' || !task.writeScope.some(p => key(p) === edge.from)
      || fs.existsSync(path.join(root, edge.specifier)));
    return [task.id, { paths: [...reach.paths], unknown }];
  }));
  const lines = new Map();
  const features = new Map();
  for (const [i, task] of ordered.entries()) {
    for (const other of ordered.slice(0, i)) {
      const a = uses.get(task.id), b = uses.get(other.id);
      if (a.unknown || b.unknown || task.dependsOn.includes(other.id)
        || task.writeScope.some(p => b.paths.some(q => overlaps(key(p), q)))
        || other.writeScope.some(p => a.paths.some(q => overlaps(key(p), q)))) {
        parents.set(rootOf(task.id), rootOf(other.id));
      }
    }
  }
  for (const task of ordered) {
    const parent = rootOf(task.id);
    if (!lines.has(parent)) lines.set(parent, { id: 'L' + (lines.size + 1), taskIds: [], members: [] });
    const line = lines.get(parent);
    line.taskIds.push(task.id);
    if (!line.members.includes(task.providerId)) line.members.push(task.providerId);
    if (!features.has(task.feature)) features.set(task.feature, { name: task.feature, taskIds: [], after: new Set() });
    features.get(task.feature).taskIds.push(task.id);
  }
  // A line's snapshots must be published in the order in which they were produced.
  for (const line of lines.values()) {
    for (let i = 1; i < line.taskIds.length; i++) {
      const prev = byId.get(line.taskIds[i - 1]).feature, next = byId.get(line.taskIds[i]).feature;
      if (prev !== next) features.get(next).after.add(prev);
    }
  }
  const sorted = [];
  const pending = new Map(features);
  while (pending.size) {
    const next = [...pending.values()].find(f => [...f.after].every(name => !pending.has(name)));
    if (!next) throw new Error('功能之间的交付顺序成环，请把互相依赖的功能合并后再出计划。');
    sorted.push({ name: next.name, taskIds: next.taskIds });
    pending.delete(next.name);
  }
  const selectedTier = Object.hasOwn(writerLimits, tier) ? tier : 'default';
  return { tier: selectedTier, limit: writerLimits[selectedTier], lines: [...lines.values()], features: sorted };
}

function describeLines(plan) {
  return [plan.lines.length + ' 条线，同时最多 ' + plan.limit + ' 名写手',
    ...plan.lines.map(line => line.id + ' ' + line.members.join('、') + ' 负责 ' + line.taskIds.join(' → ')),
    ...plan.features.map(feature => feature.name + ' 在 ' + feature.taskIds.join('、') + ' 完成后审一次')].join('\n');
}

async function runLines(lines, limit, work, onFailure) {
  let cursor = 0, failure;
  async function consume() {
    while (!failure && cursor < lines.length) {
      const line = lines[cursor++];
      try { await work(line, () => Boolean(failure)); }
      catch (error) {
        if (!failure) { failure = error; onFailure?.(error); }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, lines.length) }, consume));
  if (failure) throw failure;
}

function captureChanges(before, after, scope, { publishOnly } = {}) {
  const diff = diffTrees(before, after);
  if (!diff.scanIntegrity.candidate.complete || !diff.scanIntegrity.baseline.complete) throw Error('工作副本含无法验证的文件。');
  return diff.files.filter(file => file.status !== 'unchanged' && (!publishOnly || (file.status !== 'deleted' && publishOnly.includes(file.path)))).map(file => {
    if (!scope.includes(file.path)) throw Error('写手修改了任务单以外的文件 ' + file.path);
    const content = file.status === 'deleted' ? null : fs.readFileSync(path.join(after, file.path));
    return { path: file.path, beforeHash: file.baselineHash, content, afterHash: file.candidateHash };
  });
}

function applyChanges(root, changes) {
  const hash = require('node:crypto').createHash;
  for (const change of changes) {
    const dest = path.join(root, change.path);
    const priorHash = fs.existsSync(dest) ? hash('sha256').update(fs.readFileSync(dest)).digest('hex') : null;
    if (priorHash !== change.beforeHash) throw Error('上游版本已变化，需要重新计划 ' + change.path);
    if (change.content === null) fs.unlinkSync(dest);
    else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, change.content);
    }
  }
}

module.exports = { planFeatureLines, describeLines, runLines, captureChanges, applyChanges, writerLimits };
