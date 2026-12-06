# 订单计价（小模块）

- 入口：`lib/orders.js`，导出 `subtotal(items)` 与 `total(items, memberLevel)`。
- 测试：`node tests/run.js`，通过时打印 `ALL_ORDERS_TESTS_OK`。
- 会员档：`normal` 不打折、`vip` 九折、`student` 八折。
- 金额按分计算，不引入浮点误差处理（价格都是整数分）。
