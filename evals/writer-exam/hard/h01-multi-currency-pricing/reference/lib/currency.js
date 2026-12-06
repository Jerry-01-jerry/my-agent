'use strict';

const RATES_TO_CNY = {
  CNY: 1,
  USD: 7.2,
  EUR: 7.8,
};

const SYMBOLS = {
  CNY: '¥',
  USD: '$',
  EUR: '€',
};

function normalizeCurrency(code) {
  const c = code == null || code === '' ? 'CNY' : String(code).trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(RATES_TO_CNY, c)) {
    const err = new Error('不支持的币种: ' + code);
    err.code = 'UNSUPPORTED_CURRENCY';
    throw err;
  }
  return c;
}

function convertFromCnyCents(cnyCents, currency = 'CNY') {
  const code = normalizeCurrency(currency);
  const rate = RATES_TO_CNY[code];
  if (rate === 1) return Math.round(cnyCents);
  return Math.round(cnyCents / rate);
}

function formatMoney(cents, currency = 'CNY') {
  const code = normalizeCurrency(currency);
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.round(cents));
  return sign + SYMBOLS[code] + (abs / 100).toFixed(2);
}

module.exports = { RATES_TO_CNY, SYMBOLS, normalizeCurrency, convertFromCnyCents, formatMoney };
