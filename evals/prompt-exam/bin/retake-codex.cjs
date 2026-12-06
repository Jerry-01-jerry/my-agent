#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EXAM_ROOT } = require('./candidate.cjs');

function run(script, args) {
  const result = spawnSync(process.execPath, [path.join(__dirname, script), ...args], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(script + ' 未完成');
}

function main(args) {
  if (args.length > 1) throw Error('用法：retake-codex.cjs [单题 ID]');
  const onlyCase = args[0];
  if (!process.env.PROMPT_EXAM_CODEX_KEYRING_HOME) throw Error('请指定已登录的 PROMPT_EXAM_CODEX_KEYRING_HOME。');
  const dir = fs.mkdtempSync(path.join(EXAM_ROOT, 'runs', 'k4-codex-'));
  console.log(dir);
  run('baseline.cjs', ['prepare', dir, ...args]);
  run('run.cjs', ['--vendor', 'codex', '--repeat', onlyCase ? '1' : '3',
    '--cases', path.join(dir, 'cases.yaml'), '--report', dir]);
  run('baseline.cjs', ['score', dir]);
  const { total, groups } = JSON.parse(fs.readFileSync(path.join(dir, 'scores.json'), 'utf8'));
  if (total.aggregateScore === null || total.scored !== (onlyCase ? 1 : 60)) {
    throw Error('样本未全部结算，请检查 scores.json。已采集的答卷可单独重新评分。');
  }
  if (!onlyCase) {
    const floors = { P: 92, W: 39, R: 58, J: 13, Q: 14 };
    for (const [id, floor] of Object.entries(floors)) {
      console.log(id, groups[id]?.aggregateScore, '基线', floor);
    }
    if (total.aggregateScore < 216 || Object.entries(floors).some(([id, floor]) =>
      !groups[id] || groups[id].aggregateScore < floor)) throw Error('未达到 K4 全卷或分组基线。');
  }
}

try { main(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
