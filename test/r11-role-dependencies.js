'use strict';

require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { fileURLToPath } = require('node:url');
const {
  buildDependencyGraph, reachable, normalizeContract, compareContracts, detectConflict,
} = require('../project/role-dependencies');

function fixture(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-role-deps-'));
  function write(relative, content) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  try {
    for (const [relative, content] of Object.entries(files)) write(relative, content);
    return run(root, write);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const task = (id, entries, writes = entries, options = {}) => ({ id, entries, writes, ...options });
const chain = {
  'a.cjs': "require('./dir')",
  'dir/index.js': "require('../c')",
  'c.js': 'module.exports = 3;',
  'other.cjs': '',
};
const dependency = (graph, from, specifier) => graph.direct.get(from)?.find((edge) => edge.specifier === specifier);

function esmResolve(root, specifiers) {
  const probe = spawnSync(process.execPath, [
    '--input-type=module', '--eval',
    'console.log(JSON.stringify(process.argv.slice(1).map((s) => import.meta.resolve(s))))',
    ...specifiers,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  return JSON.parse(probe.stdout).map((url) => path.relative(fs.realpathSync(root), fileURLToPath(url)));
}

function runRoleDependencyTests(test) {
  test('Acorn 可在禁止字符串求值的 Node 中解析源码', () => {
    fixture({ 'a.cjs': "require('./b.cjs')", 'b.cjs': '' }, (root) => {
      const probe = spawnSync(process.execPath, [
        '--disallow-code-generation-from-strings', '--eval', `
          const assert = require('node:assert/strict');
          const { buildDependencyGraph } = require(process.argv[1]);
          const graph = buildDependencyGraph({ root: process.argv[2], entries: ['a.cjs'] });
          assert.equal(graph.opaque.size, 0);
          assert.equal(graph.direct.get('a.cjs')[0].to, 'b.cjs');
        `,
        require.resolve('../project/role-dependencies'), root,
      ], { encoding: 'utf8' });
      assert.equal(probe.status, 0, probe.stderr || String(probe.error));
    });
  });

  test('无法加载 Acorn 时，脚本保留不透明证据并阻止相关任务并行', () => {
    fixture({ 'a.cjs': "require('./b.cjs')", 'b.cjs': '' }, (root) => {
      const probe = spawnSync(process.execPath, [
        '--eval', `
          const assert = require('node:assert/strict');
          require('node:module').registerHooks({
            resolve(specifier, context, nextResolve) {
              if (specifier === 'acorn') throw Object.assign(new Error('missing Acorn fixture'), { code: 'MODULE_NOT_FOUND' });
              return nextResolve(specifier, context);
            },
          });
          const { buildDependencyGraph, detectConflict } = require(process.argv[1]);
          const graph = buildDependencyGraph({ root: process.argv[2], entries: ['a.cjs', 'b.cjs'] });
          for (const file of ['a.cjs', 'b.cjs']) {
            assert.equal(graph.opaque.get(file)?.[0].reason, 'parser-unavailable');
          }
          const a = { id: 'a', entries: ['a.cjs'], writes: ['a.cjs'] };
          const b = { id: 'b', entries: ['b.cjs'], writes: ['b.cjs'] };
          assert.ok(detectConflict(graph, a, b).conflict);
        `,
        require.resolve('../project/role-dependencies'), root,
      ], { encoding: 'utf8' });
      assert.equal(probe.status, 0, probe.stderr || String(probe.error));
    });
  });

  test('建图发现入口和传递依赖，且不执行这些文件的顶层副作用', () => {
    fixture({}, (root, write) => {
      const entryMarker = path.join(root, 'entry-ran.txt');
      const dependencyMarker = path.join(root, 'dependency-ran.txt');
      write('a.cjs', `
        require('node:fs').writeFileSync(${JSON.stringify(entryMarker)}, 'ran');
        require('./b.cjs');
      `);
      write('b.cjs', `require('node:fs').writeFileSync(${JSON.stringify(dependencyMarker)}, 'ran');`);
      const graph = buildDependencyGraph({ root, entries: ['a.cjs'] });
      assert.equal(dependency(graph, 'a.cjs', './b.cjs')?.to, 'b.cjs');
      assert.equal(dependency(graph, 'b.cjs', 'node:fs')?.to, 'node:fs');
      assert.equal(fs.existsSync(entryMarker), false);
      assert.equal(fs.existsSync(dependencyMarker), false);
    });
  });

  test('原生 .node 是可达的二进制叶子，不产生不透明边或无故串行', () => {
    fixture({
      'a.cjs': "require('./native')",
      'b.cjs': "require('./native.node')",
      'native.node': Buffer.from([0, 255, 128, 1]),
    }, (root) => {
      const graph = buildDependencyGraph({ root, entries: ['a.cjs', 'b.cjs'] });
      const native = createRequire(path.join(root, 'a.cjs')).resolve('./native');
      assert.equal(dependency(graph, 'a.cjs', './native')?.to, path.relative(fs.realpathSync(root), native));
      assert.ok(reachable(graph, ['a.cjs']).paths.has('native.node'));
      assert.deepEqual(graph.direct.get('native.node') || [], []);
      assert.equal(graph.opaque.has('native.node'), false);
      assert.equal(detectConflict(graph, task('a', ['a.cjs']), task('b', ['b.cjs'])).conflict, false);
    });
  });

  test('正反向查询都仅报告访问到的 opaque，另列全图 allOpaque', () => {
    fixture({
      'a.cjs': "require('./b.cjs'); require(process.argv[2]);",
      'b.cjs': '',
      'unrelated.cjs': 'require(process.argv[3]);',
    }, (root) => {
      const graph = buildDependencyGraph({ root, entries: ['a.cjs', 'unrelated.cjs'] });
      const forward = reachable(graph, ['a.cjs']);
      const reverse = reachable(graph, ['b.cjs'], { direction: 'reverse' });
      for (const result of [forward, reverse]) {
        assert.deepEqual(result.opaque.map(({ from }) => from), ['a.cjs']);
        assert.deepEqual(result.allOpaque.map(({ from }) => from).sort(), ['a.cjs', 'unrelated.cjs']);
      }
    });
  });

  test('契约剔除各层对象内的 undefined，仍拒绝顶层或数组元素 undefined', () => {
    fixture({ ...chain }, (root) => {
      const signature = { args: [{ type: 'string' }], error: null };
      const optional = { args: [{ type: 'string', required: undefined }], error: null, label: undefined };
      const descriptor = { from: 'a.cjs', to: 'c.js', id: 'api' };
      const beforeContracts = [{ ...descriptor, signature }];
      const afterContracts = [{ ...descriptor, signature: optional }];
      assert.deepEqual(compareContracts(beforeContracts, afterContracts), { known: true, changes: [] });
      assert.deepEqual(normalizeContract(optional), signature);
      assert.throws(() => normalizeContract([undefined]), TypeError);
      assert.throws(() => normalizeContract(undefined), TypeError);
      const graph = buildDependencyGraph({ root, entries: ['a.cjs', 'other.cjs'] });
      assert.equal(detectConflict(graph, task('a', ['a.cjs']), task('other', ['other.cjs']), {
        beforeContracts, afterContracts,
      }).conflict, false);
    });
  });

  test('CJS：本机 Node 对照多跳、扩展名、目录 index、main、裸包及包子路径', () => {
    fixture({
      ...chain,
      'a.cjs': "if (require.main === module) require('./dir'); require('./local'); require('pkg'); require('pkg/sub/index'); require('node:fs'); require('./data');",
      'local/package.json': '{"main":"./lib/entry"}',
      'local/lib/entry.js': "throw new Error('analysis must never execute this');",
      'node_modules/pkg/package.json': '{"main":"./index"}',
      'node_modules/pkg/index.js': '',
      'node_modules/pkg/sub/index.js': '',
      'data.json': '{}',
    }, (root) => {
      const graph = buildDependencyGraph({ root, entries: ['a.cjs'] });
      const nativeRequire = createRequire(path.join(root, 'a.cjs'));
      for (const specifier of ['./dir', './local', 'pkg', 'pkg/sub/index', './data']) {
        const native = path.relative(fs.realpathSync(root), nativeRequire.resolve(specifier));
        assert.equal(dependency(graph, 'a.cjs', specifier)?.to, native, specifier);
      }
      assert.equal(dependency(graph, 'a.cjs', 'node:fs').to, 'node:fs');
      assert.ok(reachable(graph, ['a.cjs']).paths.has('c.js'));
      assert.deepEqual(reachable(graph, ['a.cjs']).opaque, []);
    });
  });

  test('ESM：本机 Node 对照 imports、条件 exports、通配子路径、包自引用及静态再导出', () => {
    fixture({
      'package.json': '{"type":"module","name":"app","imports":{"#api":[null,"./api.js"],"#to-pkg":"pkg","#bad-subpath":"legacy/entry"},"exports":{"./api":"./api.js"}}',
      'a.mjs': "import '#api'; import './leaf.js?tag=test'; export { x } from 'pkg'; export * from 'pkg/feature/one'; export * from 'app/api'; import('#to-pkg');",
      'b.cjs': "require('pkg'); require('#api'); require('#bad-subpath');",
      'api.js': "throw new Error('analysis must never execute this');",
      'leaf.js': 'export const x = 1;',
      'node_modules/pkg/package.json': '{"exports":{".":{"import":"./esm.mjs","require":"./cjs.cjs"},"./feature/*":"./features/*.js"}}',
      'node_modules/pkg/esm.mjs': 'export const x = 2;',
      'node_modules/pkg/cjs.cjs': '',
      'node_modules/pkg/features/one.js': 'exports.y = true;',
      'node_modules/legacy/entry.js': '',
    }, (root) => {
      const graph = buildDependencyGraph({ root, entries: ['a.mjs', 'b.cjs'] });
      const specifiers = ['#api', './leaf.js?tag=test', 'pkg', 'pkg/feature/one', 'app/api', '#to-pkg'];
      for (const [i, native] of esmResolve(root, specifiers).entries()) {
        assert.equal(dependency(graph, 'a.mjs', specifiers[i])?.to, native, specifiers[i]);
      }
      const nativeRequire = createRequire(path.join(root, 'b.cjs'));
      for (const specifier of ['pkg', '#api']) {
        assert.equal(dependency(graph, 'b.cjs', specifier)?.to,
          path.relative(fs.realpathSync(root), nativeRequire.resolve(specifier)));
      }
      assert.throws(() => nativeRequire.resolve('#bad-subpath'), { code: 'MODULE_NOT_FOUND' });
      assert.equal(dependency(graph, 'b.cjs', '#bad-subpath').to, null);
      assert.deepEqual(reachable(graph, ['a.mjs']).opaque, []);
    });
  });

  test('AST 避开注释、字符串和正则，保留动态导入和非直接加载的不透明证据', () => {
    fixture({
      'a.cjs': "/* require('./comment') */ const text = \"require('./text')\"; /require[(]/; require('./ok'); require(process.argv[2]);",
      'b.cjs': "function f(require) { require('./ok'); }",
      'c.mjs': "import(process.argv[2]); import { createRequire as make } from 'node:module';",
      'd.cjs': "const r = module['require']; r('./ok');",
      'ok.js': '',
    }, (root) => {
      const graph = buildDependencyGraph({ root, entries: ['a.cjs', 'b.cjs', 'c.mjs', 'd.cjs'] });
      assert.equal(dependency(graph, 'a.cjs', './ok').to, 'ok.js');
      for (const falseMatch of ['./comment', './text']) assert.equal(dependency(graph, 'a.cjs', falseMatch), undefined);
      for (const file of ['a.cjs', 'b.cjs', 'c.mjs', 'd.cjs']) {
        assert.ok(graph.opaque.get(file)?.some((edge) => edge.reason === 'dynamic-specifier-or-loader'), file);
      }
      assert.equal(dependency(graph, 'b.cjs', './ok'), undefined);
    });
  });

  test('传递依赖从入口或拟写文件出发、反向追溯经过环、同写与已声明顺序冲突', () => {
    fixture({ ...chain, 'c.js': "require('./dir')", 'island.cjs': '' }, (root) => {
      const graph = buildDependencyGraph({ root, entries: ['a.cjs', 'other.cjs', 'island.cjs'] });
      const a = task('a', ['a.cjs'], ['other.cjs']);
      const c = task('c', ['island.cjs'], ['c.js']);
      assert.ok(detectConflict(graph, a, c).reasons.some((reason) =>
        reason.type === 'write-dependency' && reason.path === 'c.js'));
      assert.ok(detectConflict(graph, task('a', ['other.cjs'], ['a.cjs']), c).conflict);
      const reverse = reachable(graph, ['c.js'], { direction: 'reverse' });
      assert.deepEqual([...reverse.paths].sort(), ['a.cjs', 'c.js', 'dir/index.js']);
      assert.deepEqual(graph.reverse.get('c.js').map((edge) => edge.from), ['dir/index.js']);
      assert.ok(detectConflict(graph, c, task('same', ['c.js'])).reasons.some((reason) => reason.type === 'overlapping-write'));
      assert.ok(detectConflict(graph, a, { ...c, dependsOn: ['a'] }).reasons.some((reason) => reason.type === 'declared-order'));
    });
  });

  test('共享只读依赖可并行，写解析配置、别名目标或登记的测试入口则冲突', () => {
    fixture({
      'a.cjs': "require('@app/shared')",
      'b.cjs': "require('@app/shared')",
      'shared.cjs': '',
      'aliases.json': '{}',
      'launch.cjs': '',
      'config.json': '{}',
      'package.json': '{}',
      'ui.view': 'adapter-specific file',
    }, (root) => {
      const graph = buildDependencyGraph({
        root,
        entries: ['a.cjs', 'b.cjs', 'ui.view', 'launch.cjs', 'config.json'],
        aliases: new Map([['@app/shared', { target: 'shared.cjs', inputs: ['aliases.json'] }]]),
        adapterDependencies: new Map([['ui.view', ['a.cjs']]]),
        caseInsensitive: true,
      });
      const a = task('a', ['ui.view'], ['a.cjs'], { inputs: ['launch.cjs'] });
      const b = task('b', ['b.cjs']);
      assert.equal(detectConflict(graph, a, b).conflict, false);
      for (const file of ['shared.cjs', 'aliases.json', 'launch.cjs']) {
        assert.ok(detectConflict(graph, a, task('writer', ['config.json'], [file])).reasons.some((reason) =>
          reason.type === 'write-dependency' && reason.path === file));
      }
      assert.ok(detectConflict(graph, a, task('alias', ['b.cjs'], ['A.CJS'])).reasons.some((reason) =>
        reason.type === 'overlapping-write'));
      assert.equal(graph.opaque.size, 0);
    });
  });

  test('规范化契约忽略字典键序，保留数组与协议差异，比较新增、删除、修改及未知', () => {
    fixture({ ...chain }, (root) => {
      const graph = buildDependencyGraph({ root, entries: ['a.cjs', 'other.cjs'] });
      const old = { from: 'a.cjs', to: 'c.js', id: 'api', signature: {
        args: [{ name: 'x', required: false, type: 'string' }],
        exports: ['x', 'y'], error: 'ERR_OLD',
      } };
      const reordered = { ...old, signature: {
        error: 'ERR_OLD', exports: ['x', 'y'],
        args: [{ type: 'string', required: false, name: 'x' }],
      } };
      assert.deepEqual(normalizeContract(old.signature), normalizeContract(reordered.signature));
      assert.deepEqual(Object.keys(normalizeContract(old.signature)), ['args', 'error', 'exports']);
      assert.deepEqual(compareContracts([old], [reordered]), { known: true, changes: [] });
      const pair = [task('a', ['a.cjs']), task('other', ['other.cjs'])];
      for (const signature of [
        { ...old.signature, args: [{ name: 'x', required: true, type: 'string' }] },
        { ...old.signature, args: [{ name: 'x', required: false, type: 'number' }] },
        { ...old.signature, exports: ['y'] },
        { ...old.signature, exports: ['y', 'x'] },
        { ...old.signature, error: 'ERR_NEW' },
      ]) {
        const after = [{ ...old, signature }];
        assert.deepEqual(compareContracts([old], after).changes, [
          { from: 'a.cjs', to: 'c.js', id: 'api', status: 'modified', potentiallyIncompatible: true },
        ]);
        assert.ok(detectConflict(graph, ...pair, { beforeContracts: [old], afterContracts: after })
          .reasons.some((reason) => reason.type === 'changed-contract'));
      }
      assert.equal(compareContracts([], [old]).changes[0].status, 'added');
      assert.equal(compareContracts([old], []).changes[0].status, 'removed');
      assert.equal(compareContracts([old, old], []).known, false);
      assert.equal(compareContracts([old], [{ ...old, signature: undefined }]).known, false);
      assert.equal(detectConflict(graph, ...pair, { beforeContracts: [old], afterContracts: [reordered] }).conflict, false);
      assert.ok(detectConflict(graph, ...pair, { beforeContracts: [old, old] })
        .reasons.some((reason) => reason.type === 'unknown-contract'));
    });
  });

  test('动态、缺失入口、未登记别名、Node ESM 严格扩展名、缺解析器及扫描不完整均不透明', () => {
    fixture({
      ...chain,
      'a.cjs': 'require(process.argv[2]);',
      'bad.mjs': "import './c'; import '#missing'; import './dir';",
      'jsx.js': 'const item = <Component />;',
      'style.css': 'body {}',
      'other.cjs': '',
    }, (root) => {
      const graph = buildDependencyGraph({ root, entries: ['a.cjs', 'other.cjs', 'bad.mjs', 'jsx.js', 'style.css', 'missing.cjs'] });
      const other = task('other', ['other.cjs']);
      const dynamic = detectConflict(graph, task('dynamic', ['a.cjs']), other);
      assert.ok(dynamic.conflict);
      assert.ok(dynamic.reasons.some((reason) => reason.type === 'opaque' && reason.edges[0].kind === 'require'));
      for (const specifier of ['./c', '#missing', './dir']) assert.equal(dependency(graph, 'bad.mjs', specifier).to, null);
      for (const file of ['bad.mjs', 'jsx.js', 'style.css', 'missing.cjs']) {
        assert.ok(detectConflict(graph, task('unknown', [file]), other).reasons.some((reason) => reason.type === 'opaque'));
      }
      const incomplete = buildDependencyGraph({ root, entries: ['a.cjs', 'other.cjs'], complete: false });
      assert.deepEqual(reachable(incomplete, ['other.cjs']).issues, ['incomplete-scan']);
      assert.ok(detectConflict(incomplete, task('one', ['a.cjs']), other).conflict);
    });
  });

  test('解析越界、符号链接、硬链接及受保护名称产生不透明边', () => {
    fixture({
      'root/a.cjs': "require('../outside');require('./sym');require('./hard');require('./.env');",
      'outside.js': "throw new Error('outside the trusted tree')",
    }, (root) => {
      fs.symlinkSync('../outside.js', path.join(root, 'root', 'sym.js'));
      fs.linkSync(path.join(root, 'outside.js'), path.join(root, 'root', 'hard.js'));
      const graph = buildDependencyGraph({ root: path.join(root, 'root'), entries: ['a.cjs'] });
      assert.deepEqual(graph.opaque.get('a.cjs').map((edge) => edge.reason).sort(), [
        'outside-tree', 'protected-or-invalid-path', 'unsupported-file-identity', 'unsupported-file-identity',
      ]);
      assert.deepEqual([...graph.nodes.keys()], ['a.cjs']);
    });
  });

  test('冻结前后独立建图，报告真实新增边，忽略无关子图及仅改变位置的同一条边', () => {
    fixture({ ...chain, 'unrelated.cjs': '', 'leaf.cjs': '' }, (root, write) => {
      const options = { root, entries: ['a.cjs', 'other.cjs', 'unrelated.cjs', 'leaf.cjs'] };
      const graph = buildDependencyGraph(options);
      const pair = [task('a', ['a.cjs']), task('other', ['other.cjs'])];
      assert.equal(detectConflict(graph, ...pair).conflict, false);
      write('unrelated.cjs', "require('./leaf.cjs')");
      write('a.cjs', "\n\nrequire('./dir')");
      const unrelated = buildDependencyGraph(options);
      assert.equal(detectConflict(graph, ...pair, { candidateGraph: unrelated }).conflict, false);
      write('dir/index.js', "require('../c'); require('../leaf.cjs')");
      const candidateGraph = buildDependencyGraph(options);
      const result = detectConflict(graph, ...pair, { candidateGraph });
      assert.ok(result.conflict);
      const added = result.reasons.filter((reason) => reason.type === 'added-edge');
      assert.deepEqual(added.map(({ edge }) => [edge.from, edge.to]), [['dir/index.js', 'leaf.cjs']]);
      assert.equal(dependency(graph, 'dir/index.js', '../leaf.cjs'), undefined);
    });
  });
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runRoleDependencyTests((name, check) => {
    try {
      check();
      passed++;
      console.log('  ok  ' + name);
    } catch (error) {
      failed++;
      console.error('FAIL  ' + name, error);
    }
  });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

module.exports = { runRoleDependencyTests };
