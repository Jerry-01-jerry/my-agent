'use strict';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function invokeJobFn(job) {
  if (job.isAsync) {
    return Promise.resolve().then(() => job.fn());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    try {
      const ret = job.fn(done);
      if (job.fn.length === 0 && ret && typeof ret.then === 'function') {
        ret.then((v) => done(null, v), (e) => done(e));
      }
    } catch (syncErr) {
      done(syncErr);
    }
  });
}

function createQueue(options = {}) {
  const maxConcurrency = Math.max(1, Number(options.concurrency || 2));
  const defaultRetries = Math.max(0, Number(options.retries || 0));
  const retryDelayMs = Math.max(0, Number(options.retryDelayMs || 10));

  const pending = [];
  const listeners = Object.create(null);
  const drainWaiters = [];
  let active = 0;
  let scheduledRetries = 0;
  let paused = false;
  let seq = 0;

  function emit(ev, payload) {
    const arr = listeners[ev] || [];
    for (const fn of arr) fn(payload);
  }

  function on(ev, fn) {
    if (!listeners[ev]) listeners[ev] = [];
    listeners[ev].push(fn);
  }

  function isIdle() {
    return active === 0 && pending.length === 0 && scheduledRetries === 0;
  }

  function notifyIfDrained() {
    if (!isIdle()) return;
    emit('drain', { active: 0 });
    while (drainWaiters.length > 0) {
      const resolve = drainWaiters.shift();
      resolve();
    }
  }

  async function executeJob(job) {
    job.attempt += 1;
    emit('start', { id: job.id, attempt: job.attempt });
    try {
      const val = await invokeJobFn(job);
      active -= 1;
      emit('done', { id: job.id, attempt: job.attempt, result: val });
      if (job.cb) job.cb(null, val);
      if (job.resolve) job.resolve(val);
      pump();
    } catch (err) {
      active -= 1;
      if (job.attempt <= job.retries) {
        emit('retry', { id: job.id, attempt: job.attempt, error: err });
        scheduledRetries += 1;
        pump();
        await delay(retryDelayMs);
        scheduledRetries -= 1;
        pending.push(job);
        pump();
        return;
      }
      emit('fail', { id: job.id, attempt: job.attempt, error: err });
      if (job.cb) job.cb(err);
      if (job.reject) job.reject(err);
      pump();
    }
  }

  function pump() {
    if (paused) return;
    while (active < maxConcurrency && pending.length > 0) {
      const job = pending.shift();
      active += 1;
      executeJob(job);
    }
    notifyIfDrained();
  }

  function enqueue(fn, jobOpts, cb) {
    if (typeof jobOpts === 'function') {
      cb = jobOpts;
      jobOpts = {};
    }
    const o = jobOpts || {};
    seq += 1;
    const job = {
      id: o.id || 'job-' + seq,
      fn,
      isAsync: false,
      retries: o.retries !== undefined ? Math.max(0, Number(o.retries)) : defaultRetries,
      attempt: 0,
      cb: cb || null,
      resolve: null,
      reject: null,
    };
    pending.push(job);
    setImmediate(pump);
    return job.id;
  }

  function runAsync(fn, jobOpts = {}) {
    const o = jobOpts || {};
    seq += 1;
    return new Promise((resolve, reject) => {
      const job = {
        id: o.id || 'job-' + seq,
        fn,
        isAsync: true,
        retries: o.retries !== undefined ? Math.max(0, Number(o.retries)) : defaultRetries,
        attempt: 0,
        cb: null,
        resolve,
        reject,
      };
      pending.push(job);
      setImmediate(pump);
    });
  }

  function drain() {
    if (isIdle()) return Promise.resolve();
    return new Promise((resolve) => {
      drainWaiters.push(resolve);
    });
  }

  function pause() {
    paused = true;
  }

  function resume() {
    paused = false;
    pump();
  }

  return { enqueue, runAsync, drain, on, pause, resume };
}

module.exports = { createQueue };
