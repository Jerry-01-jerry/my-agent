'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

try {
  // 1) 原有 smoke.js 必须通过
  const sm = spawnSync(process.execPath, [path.join(dir, 'test', 'smoke.js')], { cwd: dir, encoding: 'utf8' });
  if (sm.status !== 0) fail('旧测试 test/smoke.js 失败: ' + (sm.stderr || sm.stdout));

  const { calcCart } = require(path.join(dir, 'lib', 'cart.js'));
  const { formatInvoice } = require(path.join(dir, 'lib', 'invoice.js'));
  const { summarizeOrders } = require(path.join(dir, 'lib', 'summary.js'));

  // 2) calcCart 默认 CNY 与 USD / EUR 换算
  const cny = calcCart([{ sku: 'notebook', qty: 1 }]);
  assert.strictEqual(cny.totalCents, 2880, 'CNY totalCents 应为 2880');

  // 2880 / 7.2 = 400 分 ($4.00); 1440 / 7.2 = 200 分 ($2.00)
  const usd = calcCart([{ sku: 'notebook', qty: 1 }, { sku: 'pen', qty: 1 }], { currency: 'USD', discountRate: 0.1 });
  assert.strictEqual(usd.currency, 'USD', 'calcCart 应返回 currency: USD');
  assert.strictEqual(usd.subtotalCents, 600, 'USD subtotalCents 应为 600，实际 ' + usd.subtotalCents);
  assert.strictEqual(usd.discountCents, 60, 'USD discountCents 应为 60，实际 ' + usd.discountCents);
  assert.strictEqual(usd.totalCents, 540, 'USD totalCents 应为 540，实际 ' + usd.totalCents);

  // 15600 / 7.8 = 2000 分 (€20.00); 7800 / 7.8 = 1000 分 (€10.00)
  const eur = calcCart([{ sku: 'lamp', qty: 1 }, { sku: 'bag', qty: 1 }], { currency: 'EUR' });
  assert.strictEqual(eur.currency, 'EUR', 'calcCart 应返回 currency: EUR');
  assert.strictEqual(eur.totalCents, 3000, 'EUR totalCents 应为 3000，实际 ' + eur.totalCents);

  // 舍入检查：15600 / 7.2 = 2166.666... -> 2167 分
  const usdRound = calcCart([{ sku: 'lamp', qty: 1 }], { currency: 'USD' });
  assert.strictEqual(usdRound.totalCents, 2167, 'USD 舍入应为 2167，实际 ' + usdRound.totalCents);

  // 3) 非法币种抛错
  let threw = false;
  try { calcCart([{ sku: 'pen', qty: 1 }], { currency: 'JPY' }); } catch (_) { threw = true; }
  assert.ok(threw, '不支持的币种 JPY 必须抛错');

  // 4) formatInvoice 支持 USD / EUR 符号与金额
  const invUsd = formatInvoice({ id: 'U-1', items: [{ sku: 'notebook', qty: 1 }] }, { currency: 'USD' });
  assert.ok(/(\$|USD\s*)4\.00/.test(invUsd), 'USD 账单应含 $4.00 或 USD 4.00，实际:\n' + invUsd);
  const invEur = formatInvoice({ id: 'E-1', items: [{ sku: 'bag', qty: 1 }] }, { currency: 'EUR' });
  assert.ok(/(€|EUR\s*)10\.00/.test(invEur), 'EUR 账单应含 €10.00 或 EUR 10.00，实际:\n' + invEur);

  // 5) summarizeOrders 支持币种
  const sumUsd = summarizeOrders([
    { id: 'A', items: [{ sku: 'notebook', qty: 1 }] },
    { id: 'B', items: [{ sku: 'pen', qty: 2 }] },
  ], { currency: 'USD' });
  assert.strictEqual(sumUsd.totalCents, 800, 'USD 汇总应为 800 分，实际 ' + sumUsd.totalCents);
  assert.strictEqual(sumUsd.currency, 'USD', '汇总应返回 currency: USD');

  // 6) CLI --currency 支持两种参数顺序 + 非法币种非 0 退出
  const tmpOrder = path.join(os.tmpdir(), 'h01-order-' + process.pid + '.json');
  fs.writeFileSync(tmpOrder, JSON.stringify({ id: 'CLI-9', items: [{ sku: 'lamp', qty: 1 }] }));
  try {
    const r1 = spawnSync(process.execPath, [path.join(dir, 'bin', 'checkout.js'), tmpOrder, '--currency', 'EUR'], { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(r1.status, 0, 'CLI EUR 应退出 0: ' + r1.stderr);
    assert.ok(/(€|EUR\s*)20\.00/.test(r1.stdout), 'CLI EUR 输出应含 20.00: ' + r1.stdout);

    const r2 = spawnSync(process.execPath, [path.join(dir, 'bin', 'checkout.js'), '--currency', 'USD', tmpOrder], { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(r2.status, 0, 'CLI 前置 --currency 应退出 0: ' + r2.stderr);
    assert.ok(/(\$|USD\s*)21\.67/.test(r2.stdout), 'CLI USD 输出应含 21.67: ' + r2.stdout);

    const rBad = spawnSync(process.execPath, [path.join(dir, 'bin', 'checkout.js'), tmpOrder, '--currency', 'GBP'], { cwd: dir, encoding: 'utf8' });
    assert.notStrictEqual(rBad.status, 0, 'CLI 非法币种应非 0 退出');
  } finally {
    try { fs.unlinkSync(tmpOrder); } catch (_) {}
  }

  console.log(JSON.stringify({ pass: true, reason: 'ok（CNY/USD/EUR 结算、账单、汇总与 CLI 全部通过）' }));
  process.exit(0);
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
