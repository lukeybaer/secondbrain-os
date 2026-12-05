'use strict';

// Everything else an inbound call's assistant reads from disk, kept in memory
// off the call path (Owner decision: his Quo-forwarded call, 01a2201f, ended
// "assistant-request-returned-error"). Agent-session searches were reading the
// EC2 disk at about 290 MB/s and the phone process was mostly swapped out, so
// the handler's file reads (briefing, Now card, recent call context, contacts)
// and its ledger writes queued behind them: 8 seconds from receipt to reply,
// past voice provider's 7.5 second limit. A worker thread now does those reads every
// minute and the call path reads memory only. The session list has its own
// worker cache (owner-voice-sessions-cache.js).

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const WORKER_FILE = path.join(__dirname, 'voice-call-inputs-worker.js');
const REFRESH_MS = 60_000;
const MAX_AGE_MS = 30 * 60_000;
const WORKER_TIMEOUT_MS = 60_000;
const WORKER_HEAP_MB = 512;

function runInputsWorker(workerData, { timeoutMs = WORKER_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_FILE, {
      workerData,
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
    let settled = false;
    let timer = null;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      settle(value);
    };
    timer = setTimeout(() => finish(reject, new Error(`worker timed out after ${timeoutMs} ms`)), timeoutMs);
    worker.once('message', (inputs) => finish(resolve, inputs));
    worker.once('error', (error) => finish(reject, error));
    worker.once('exit', (code) => finish(reject, new Error(`worker exited with code ${code}`)));
  });
}

function createVoiceCallInputsCache({
  workerData = () => ({}),
  runWorker = runInputsWorker,
  now = Date.now,
  log = console,
  refreshMs = REFRESH_MS,
  maxAgeMs = MAX_AGE_MS,
} = {}) {
  let inputs = null;
  let builtAt = 0;
  let inflight = null;
  let rerun = false;
  let timer = null;

  function refresh() {
    if (inflight) return inflight;
    const startedAt = now();
    inflight = Promise.resolve()
      .then(() => runWorker({ ...workerData(), nowMs: startedAt }))
      .then((next) => {
        if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('worker returned no inputs');
        inputs = next;
        builtAt = startedAt;
        return true;
      })
      .catch((error) => {
        log.warn('[voice-inputs] refresh failed; keeping the last inputs:', error.message);
        return false;
      })
      .finally(() => {
        inflight = null;
        if (rerun) {
          rerun = false;
          refresh();
        }
      });
    return inflight;
  }

  // After a write the next call must see (the context row of a call that just
  // ended, so an immediate callback still has it): a read already under way
  // may have missed the write, so one more runs after it. A cache that was
  // never started (the main role) does nothing.
  function refreshAfterWrite() {
    if (!timer) return Promise.resolve(false);
    if (inflight) rerun = true;
    return refresh();
  }

  // The call path: memory only, never the disk. Null before the first read
  // lands and once the last one is too old to trust.
  function get() {
    return inputs && now() - builtAt <= maxAgeMs ? inputs : null;
  }

  function start() {
    if (timer) return;
    refresh();
    timer = setInterval(() => refresh(), refreshMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    get,
    refresh,
    refreshAfterWrite,
    start,
    stop,
    state: () => ({ builtAt, ready: Boolean(inputs), refreshing: Boolean(inflight) }),
  };
}

module.exports = { createVoiceCallInputsCache, runInputsWorker };
