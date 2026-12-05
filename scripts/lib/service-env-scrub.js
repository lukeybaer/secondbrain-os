'use strict';

// A `pm2 restart --update-env` copies the CALLER's environment into the live
// service. When a heal worker or controller child runs a release on EC2, that
// environment carries run-scoped state: the parent controller's delegation
// tokens, a pinned BRIEFING_DATE, the night-owner marker and the worker's
// Claude/Codex session markers. On 2026-09-30 a content_pipeline heal worker
// relanded at 04:13 CT; every PM2 service then launched controllers as
// delegated children of a night controller that died at 04:24 CT, so every
// repair for the rest of the day was refused with conflict-lease-held.
//
// 2026-10-16: a healer deploy pinned SECONDBRAIN_DEPLOY_EXPECTED_SHA for its
// own exact-SHA gate; the restart copied it into every service, and every
// later spine-worker code release was refused as an exact-SHA mismatch.
//
// Service configuration (secrets, feature flags, data roots) is never listed
// here. Only names that identify one run, one night, one release, or one
// agent session.
// scripts/lib/atomic-release.sh and scripts/ec2-release-rollback.sh carry the
// same list as a shell `case` pattern; service-env-scrub.test.js pins parity.
const RUN_SCOPED_ENV_PREFIXES = Object.freeze([
  'CARD_CONTROLLER_',
  'BRIEFING_CONTROLLER_',
  'BRIEFING_CARD_CONTROLLER_',
  'BRIEFING_NIGHT_',
  'CLAUDE_CODE_MESSAGING_',
  'CLAUDE_CODE_SESSION_',
]);

const RUN_SCOPED_ENV_NAMES = Object.freeze([
  'BRIEFING_DATE',
  'BRIEFING_HUMAN_ACTION_TOKEN',
  'AMY_NIGHT_OWNER',
  // 2026-11-08: the marker that a progress reader is watching this process. A
  // live server that kept it would silently run every short limit at 3 hours.
  'AMY_WATCHED_JOB_ID',
  'AMY_WATCHED_JOB_PROGRESS',
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CODEX_CI',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'SECONDBRAIN_DEPLOY_EXPECTED_SHA',
]);

function isRunScopedEnvName(name) {
  const key = String(name || '');
  return (
    RUN_SCOPED_ENV_NAMES.includes(key) ||
    RUN_SCOPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

// 2026-11-21: a voice task's spine worker points TMPDIR at its own per-task
// folder; a release run from it handed that folder to eight PM2 services as
// their temp folder, and later restarts kept it because `--update-env` merges
// and never drops a key. Removing the name is not enough, so every service
// restart pins the temp folder back to the system default.
const SERVICE_TEMP_ENV = Object.freeze({ TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp' });

function scrubServiceEnv(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (!isRunScopedEnvName(key)) clean[key] = value;
  }
  return { ...clean, ...SERVICE_TEMP_ENV };
}

module.exports = {
  RUN_SCOPED_ENV_PREFIXES,
  RUN_SCOPED_ENV_NAMES,
  SERVICE_TEMP_ENV,
  isRunScopedEnvName,
  scrubServiceEnv,
};
