#!/usr/bin/env node
'use strict';

/**
 * C6：把 terminal CLI（cli/ + 它依赖的运行时目录）打成一个可发布的 npm 包。
 *
 * 产物：build/dist-cli/my-agent-cli-<version>.tgz
 * 用法：node build/make-cli-package.js
 *
 * 设计说明：
 * - 不改 cli/ 一行代码：staging 目录保持 cli/、providers/、workers/ … 的相对位置不变，
 *   cli/my-agent.js 里的 require('../providers') 等相对路径因此原样成立。
 * - 不打包 .env / .git / node_modules / 测试 / 一般文档；skills 下的 .md 是运行时资产
 *   （负责人 SKILL.md 与技能库 SKILL.md），例外保留。凭据仍由用户自己放在 ~/.my-agent 或
 *   项目里的 config.json，包内绝不含任何密钥。
 * - 依赖只有 acorn（workers 里解析 JS 用），声明在 dependencies，安装时由 npm 拉取。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'build', 'dist-cli');
const STAGE = path.join(OUT_DIR, 'stage');
const pkg = require(path.join(ROOT, 'package.json'));

// 相对仓库根、需要进包的目录/文件（CLI 运行时闭包）
const INCLUDE_DIRS = [
  'cli',
  'providers',
  'workers',
  'project',
  'ipc',
  'toolbox',
  'skills',
  'auth',
  path.join('scripts', 'sandbox'),
];
const INCLUDE_FILES = [
  'context.js',
  'router.js',
  'deepseek.js',
  'tools.js',
  'agent-tools.js',
  'ui/settings/state.js',
];

const SKIP_DIR = new Set(['node_modules', '.git', '.my-agent', '__pycache__', '.DS_Store']);
const SKIP_FILE = /(^|\/)\.env(\.|$)|\.map$|\.pyc$/;
// skills 下的 Markdown 是运行时资产（负责人 SKILL.md / 技能库 SKILL.md），不能被通用 .md 规则排掉。
const KEEP_SKILL_MD = /^skills\/.*\.md$/;

function shouldSkipRel(rel) {
  if (SKIP_FILE.test(rel)) return true;
  if (/\.md$/i.test(rel) && !KEEP_SKILL_MD.test(rel)) return true;
  return false;
}

function copyTree(src, dest) {
  const st = fs.statSync(src, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isDirectory()) {
    if (SKIP_DIR.has(path.basename(src))) return;
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (SKIP_DIR.has(name)) continue;
      copyTree(path.join(src, name), path.join(dest, name));
    }
    return;
  }
  const rel = path.relative(ROOT, src).split(path.sep).join('/');
  if (shouldSkipRel(rel)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  // 保留可执行位（bin 入口）
  if (src.startsWith(path.join(ROOT, 'cli') + path.sep)) fs.chmodSync(dest, 0o755);
}

function main() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });

  for (const dir of INCLUDE_DIRS) copyTree(path.join(ROOT, dir), path.join(STAGE, dir));
  for (const file of INCLUDE_FILES) copyTree(path.join(ROOT, file), path.join(STAGE, file));

  const cliPkg = {
    name: 'my-agent-cli',
    version: pkg.version,
    description: 'my-agent 终端 CLI：一句话起一个 AI 写作/改代码任务（多模型、临时副本、敏感操作先确认）',
    license: 'ISC',
    type: 'commonjs',
    bin: { 'my-agent': 'cli/my-agent' },
    files: [...INCLUDE_DIRS.map((d) => d.split(path.sep).join('/')), ...INCLUDE_FILES],
    dependencies: { acorn: pkg.dependencies.acorn },
    engines: { node: '>=18' },
    repository: { type: 'git', url: 'https://example.invalid/my-agent.git' },
    keywords: ['cli', 'ai', 'agent', 'deepseek', 'kimi'],
  };
  fs.writeFileSync(path.join(STAGE, 'package.json'), JSON.stringify(cliPkg, null, 2) + '\n');

  const out = execFileSync('npm', ['pack', '--silent', '--pack-destination', OUT_DIR], {
    cwd: STAGE,
    encoding: 'utf8',
    env: { ...process.env, npm_config_ignore_scripts: 'true' },
  }).trim();
  const tgz = path.join(OUT_DIR, out.split('\n').pop());
  if (!fs.existsSync(tgz)) throw new Error(`npm pack 未产出包：${out}`);
  const size = (fs.statSync(tgz).size / 1024).toFixed(0);
  console.log(`[c6] CLI 包已生成 ${path.relative(ROOT, tgz)} (${size} KB)`);
  console.log(`[c6] 安装：npm i -g ${path.relative(ROOT, tgz)}  →  运行：my-agent --help`);
}

if (require.main === module) main();

module.exports = { INCLUDE_DIRS, INCLUDE_FILES, shouldSkipRel, copyTree, main };
