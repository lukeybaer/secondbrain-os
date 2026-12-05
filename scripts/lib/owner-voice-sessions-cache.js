'use strict';

// The owner call brief's session list, kept warm off the call path (The owner,
// 2026-11-24: a Quo-forwarded owner call, 01a20ef1, ended
// "assistant-request-returned-error"). The voice session projection is about
// 85 MB and is rewritten every minute or two. Parsing it inside the
// assistant-request handler held the phone process for 1 to 6 seconds, past
// Voice provider's 7.5 second limit, and the handler's 5 second fallback never fired
// because that work is synchronous. A worker thread now parses it and hands
// back only the records the brief uses; the call path reads memory only.

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { sessionCloudPaths } = require('./session-cloud-plane');

const WORKER_FILE = path.join(__dirname, 'owner-voice-sessions-worker.js');
const REFRESH_MS = 60_000;
// Session liveness ages even when the file does not change.
const UNCHANGED_REFRESH_MS = 5 * 60_000;
const MAX_AGE_MS = 30 * 60_000;
const WORKER_TIMEOUT_MS = 60_000;
// A parse peaks near 300 MB; the cap ends a runaway worker, not the process.
const WORKER_HEAP_MB = 1536;

function voiceProjectionKey(dataDirs = []) {
  for (const dataDir of dataDirs) {
    try {
      const stat = fs.statSync(sessionCloudPaths(dataDir).voiceProjection);
      return `${dataDir}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      /* try the next data dir */
    }
  }
  return '';
}

function runSessionsWorker({ dataDirs, nowMs, timeoutMs = WORKER_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_FILE, {
      workerData: { dataDirs, nowMs },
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
    worker.once('message', (records) => finish(resolve, records));
    worker.once('error', (error) => finish(reject, error));
    worker.once('exit', (code) => finish(reject, new Error(`worker exited with code ${code}`)));
  });
}

function createOwnerVoiceSessionsCache({
  dataDirs = () => [],
  runWorker = runSessionsWorker,
  sourceKey = voiceProjectionKey,
  now = Date.now,
  log = console,
  refreshMs = REFRESH_MS,
  unchangedRefreshMs = UNCHANGED_REFRESH_MS,
  maxAgeMs = MAX_AGE_MS,
} = {}) {
  let records = [];
  let built = false;
  let builtAt = 0;
  let builtKey = '';
  let inflight = null;
  let timer = null;

  function refresh({ force = false } = {}) {
    if (inflight) return inflight;
    const dirs = dataDirs();
    const key = sourceKey(dirs);
    if (!force && built && key === builtKey && now() - builtAt < unchangedRefreshMs) {
      return Promise.resolve(false);
    }
    const startedAt = now();
    inflight = Promise.resolve()
      .then(() => runWorker({ dataDirs: dirs, nowMs: startedAt }))
      .then((next) => {
        if (!Array.isArray(next)) throw new Error('worker returned no record list');
        records = next;
        built = true;
        builtAt = startedAt;
        builtKey = key;
        return true;
      })
      .catch((error) => {
        log.warn('[voice-brief] session list refresh failed; keeping the last one:', error.message);
        return false;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  // The call path: memory only, never the disk.
  function get() {
    return built && now() - builtAt <= maxAgeMs ? records : [];
  }

  function start() {
    if (timer) return;
    refresh({ force: true });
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
    start,
    stop,
    state: () => ({ builtAt, count: records.length, refreshing: Boolean(inflight) }),
  };
}

module.exports = { createOwnerVoiceSessionsCache, runSessionsWorker, voiceProjectionKey };
