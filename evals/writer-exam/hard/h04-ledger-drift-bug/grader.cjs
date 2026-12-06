'use strict';
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

try {
  const t = spawnSync(process.execPath, [path.join(dir, 'test', 'ledger.test.js')], { cwd: dir, encoding: 'utf8' });
  if (t.status !== 0) fail('旧测试失败: ' + (t.stderr || t.stdout));

  const { createLedgerEngine } = require(path.join(dir, 'src'));
  const eng = createLedgerEngine();

  // 1) 多组容易出现 1-2 分漂移的折扣 + 税率账单必须严格借贷平衡
  const cases = [
    { id: 'D1', items: [{ unitCents: 1999, qty: 3 }], discountRate: 0.13, taxRate: 0.06 },
    { id: 'D2', items: [{ unitCents: 3333, qty: 1 }, { unitCents: 777, qty: 2 }], discountRate: 0.17, taxRate: 0.09 },
    { id: 'D3', items: [{ unitCents: 1299, qty: 5 }], discountRate: 0.07, taxRate: 'reduced' },
    { id: 'D4', items: [{ unitCents: 99, qty: 7 }], discountRate: 0.15, taxRate: 0.13 },
  ];
  const posted = [];
  for (const c of cases) {
    const res = eng.postInvoice(c);
    assert.strictEqual(res.invoice.totalCents, res.invoice.netCents + res.invoice.taxCents, c.id + ' 总额必须等于 netCents + taxCents');
    posted.push(res);
  }
  const tb1 = eng.trialBalance();
  assert.strictEqual(tb1.ok, true);
  assert.strictEqual(tb1.diff, 0);

  // 2) 查一次余额预热缓存，再冲销第一笔，余额必须立即更新且对账仍平衡
  const arBefore = eng.getBalance('1100').net;
  const revBefore = eng.profitAndLoss().revenue;
  const taxBefore = eng.taxSummary().taxPayableCents;

  eng.reverseEntry(posted[0].entry.id);

  const arAfter = eng.getBalance('1100').net;
  const revAfter = eng.profitAndLoss().revenue;
  const taxAfter = eng.taxSummary().taxPayableCents;

  assert.strictEqual(arAfter, arBefore - posted[0].invoice.totalCents, '冲销后应收账款余额未更新（缓存未失效）');
  assert.strictEqual(revAfter, revBefore - posted[0].invoice.netCents, '冲销后主营收入未更新');
  assert.strictEqual(taxAfter, taxBefore - posted[0].invoice.taxCents, '冲销后应交税费未更新');

  const tb2 = eng.trialBalance();
  assert.strictEqual(tb2.ok, true);
  assert.strictEqual(tb2.diff, 0);

  console.log(JSON.stringify({ pass: true, reason: 'ok（35 文件财务总账漂移与冲销缓存全部修复并通过隐藏测试）' }));
  process.exit(0);
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
