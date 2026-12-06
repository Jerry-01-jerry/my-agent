'use strict';

const items = new Map();

function add(key, value) {
  items.set(String(key), value);
}

function get(key) {
  return items.get(String(key));
}

function size() {
  return items.size;
}

module.exports = { add, get, size };
