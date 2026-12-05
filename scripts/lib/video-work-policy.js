'use strict';

// Owner pause on new scheduled video builds, set 2026-11-17. While true, the
// cron installer (scripts/install-ec2-viral-precut-cron.sh) writes the
// 30-minute builder line commented out on every deploy, and the paused queue
// card reads grey (the board's informational state), never yellow or red
// (owner decision: "paused on purpose = grey/disabled"). Approved builds and
// rebuilds from a rejection note still run. Set false only on an explicit
// resume, and update memory/feedback_video_work_owner_paused.md in the same
// commit.
const VIDEO_WORK_OWNER_PAUSED = true;
const VIDEO_WORK_PAUSE_REASON =
  'New scheduled video builds are paused since 2026-11-17 until the format improves; approved builds still run.';

// Only the queue card pauses. The stuck-videos check keeps running through a
// pause and clears stuck rows itself (owner decision,
// scripts/lib/video-stuck-auto-clear.js).
const VIDEO_WORK_IDS = new Set([
  'video_approval_queue',
]);

function normalizeVideoWorkId(value) {
  return String(value || '').trim().toLowerCase();
}

function isOwnerPausedVideoWork(value, { ownerPaused = VIDEO_WORK_OWNER_PAUSED } = {}) {
  return Boolean(ownerPaused) && VIDEO_WORK_IDS.has(normalizeVideoWorkId(value));
}

module.exports = {
  VIDEO_WORK_IDS,
  VIDEO_WORK_OWNER_PAUSED,
  VIDEO_WORK_PAUSE_REASON,
  isOwnerPausedVideoWork,
};
