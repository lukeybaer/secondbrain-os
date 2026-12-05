'use strict';

// Owner decision: work gets a 3 hour outer limit instead of a guessed one, because a
// model reads its progress every five minutes and restarts it when it has gone wrong.
// A job's own scheduled cutoffs still apply on top of this.

const WATCHED_WORK_LIMIT_MS = 3 * 60 * 60 * 1000;
const WATCHED_JOB_ENV = 'AMY_WATCHED_JOB_ID';
const WATCHED_JOB_PROGRESS_ENV_NAME = 'AMY_WATCHED_JOB_PROGRESS';

function isWatchedWork(env = process.env) {
  return Boolean(env && env[WATCHED_JOB_ENV]);
}

// Use in place of a guessed limit on work that can run under a watched job. Outside a
// watched job nothing reads the progress, so the caller's own limit still stands.
function watchedLimitMs(unwatchedMs, env = process.env) {
  return isWatchedWork(env) ? WATCHED_WORK_LIMIT_MS : unwatchedMs;
}

// The env for a child that outlives its launcher. The launcher drops its registration when
// it exits, so no reader can see that child; it keeps its own short limits instead of a
// 3 hour limit nobody supervises (owner decision).
//
// A launcher may also own its temp folder and remove it the moment it returns (the card
// controller gives every source job one). A child that outlives the launcher would lose
// its scratch files mid-run, so on the server it starts from the host's own temp root.
// 2026-11-21: the Saturday public mirror publish lost its payload build this way.
function detachedChildEnv(env = process.env, { platform = process.platform } = {}) {
  const next = { ...env };
  delete next[WATCHED_JOB_ENV];
  delete next[WATCHED_JOB_PROGRESS_ENV_NAME];
  if (platform !== 'win32') for (const name of ['TMPDIR', 'TMP', 'TEMP']) delete next[name];
  return next;
}

module.exports = {
  detachedChildEnv,
  WATCHED_JOB_ENV,
  WATCHED_WORK_LIMIT_MS,
  isWatchedWork,
  watchedLimitMs,
};
