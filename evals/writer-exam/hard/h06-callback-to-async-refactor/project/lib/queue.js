'use strict';

function createQueue(options) {
  const opts = options || {};
  const maxConcurrency = Math.max(1, Number(opts.concurrency || 2));
  const defaultRetries = Math.max(0, Number(opts.retries || 0));
  const retryDelayMs = Math.max(0, Number(opts.retryDelayMs || 10));

  const pending = [];
  const listeners = {};
  let active = 0;
  let paused = false;
  let seq = 0;

  function emit(ev, payload) {
    const arr = listeners[ev] || [];
    for (let i = 0; i < arr.length; i += 1) {
      arr[i](payload);
    }
  }

  function on(ev, fn) {
    if (!listeners[ev]) listeners[ev] = [];
    listeners[ev].push(fn);
  }

  function pump() {
    if (paused) return;
    while (active < maxConcurrency && pending.length > 0) {
      const job = pending.shift();
      active += 1;
      runJob(job);
    }
    if (active === 0 && pending.length === 0) {
      emit('drain', { active: 0 });
    }
  }

  function runJob(job) {
    job.attempt += 1;
    emit('start', { id: job.id, attempt: job.attempt });
    let finished = false;
    function finish(err, val) {
      if (finished) return;
      finished = true;
      active -= 1;
      if (err) {
        if (job.attempt <= job.retries) {
          emit('retry', { id: job.id, attempt: job.attempt, error: err });
          setTimeout(function () {
            pending.push(job);
            pump();
          }, retryDelayMs);
          return;
        }
        emit('fail', { id: job.id, attempt: job.attempt, error: err });
        if (job.cb) job.cb(err);
      } else {
        emit('done', { id: job.id, attempt: job.attempt, result: val });
        if (job.cb) job.cb(null, val);
      }
      pump();
    }
    try {
      job.fn(finish);
    } catch (syncErr) {
      finish(syncErr);
    }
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
      fn: fn,
      retries: o.retries !== undefined ? Math.max(0, Number(o.retries)) : defaultRetries,
      attempt: 0,
      cb: cb || null,
    };
    pending.push(job);
    setImmediate(pump);
    return job.id;
  }

  function pause() {
    paused = true;
  }

  function resume() {
    paused = false;
    pump();
  }

  return { enqueue, on, pause, resume };
}

module.exports = { createQueue };
