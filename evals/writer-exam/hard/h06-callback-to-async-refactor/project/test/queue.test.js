'use strict';
const assert = require('assert');
const { createQueue } = require('../index');

const q = createQueue({ concurrency: 2, retries: 1, retryDelayMs: 5 });
const events = [];
q.on('start', (e) => events.push('start:' + e.id + '#' + e.attempt));
q.on('retry', (e) => events.push('retry:' + e.id + '#' + e.attempt));
q.on('done', (e) => events.push('done:' + e.id));

let flaked = false;
const results = [];
q.enqueue((done) => setTimeout(() => done(null, 'A'), 10), { id: 'A' }, (err, v) => {
  assert.ifError(err);
  results.push(v);
});
q.enqueue((done) => {
  if (!flaked) {
    flaked = true;
    return setTimeout(() => done(new Error('transient')), 5);
  }
  setTimeout(() => done(null, 'B'), 5);
}, { id: 'B' }, (err, v) => {
  assert.ifError(err);
  results.push(v);
});

q.on('drain', () => {
  assert.strictEqual(results.length, 2);
  assert.ok(events.includes('retry:B#1'));
  assert.ok(events.includes('done:B'));
  console.log('queue test ok');
});
