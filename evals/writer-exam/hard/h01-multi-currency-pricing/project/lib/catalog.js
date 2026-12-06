'use strict';

const ITEMS = {
  notebook: { sku: 'notebook', name: '精装笔记本', priceCents: 2880 },
  pen: { sku: 'pen', name: '中性笔套装', priceCents: 1440 },
  lamp: { sku: 'lamp', name: '护眼台灯', priceCents: 15600 },
  bag: { sku: 'bag', name: '帆布书包', priceCents: 7800 },
};

function getItem(sku) {
  const item = ITEMS[sku];
  if (!item) throw new Error('未知商品: ' + sku);
  return item;
}

module.exports = { ITEMS, getItem };
