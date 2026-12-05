'use strict';

// video-stuck-auto-clear.js
//
// owner decision: "Stuck videos just clear the stuck videos delete them."
// A video the stuck-videos check finds stuck past the shared 24-hour grace
// (video-stuck-grace.js) is soft-deleted the same way the dashboard Delete
// button does it: applyVideoDelete on the manifest row, written under the
// manifest lock, then a tombstone so no rebuild or manifest rebuild brings it
// back (video-generation invariant 7). Files stay on disk, so it is
// reversible. A row still inside grace is left alone: a fresh rejection may
// still rebuild. Each clear is appended to a receipt so the row can name what
// it cleared.

const fs = require('fs');
const path = require('path');
const { applyVideoDelete, recordVideoDeleteTombstone } = require('./video-delete-state.js');
const { commitVideoRowChange, movedOwnerFields } = require('./video-manifest-status.js');
const {
  DEFAULT_GRACE_HOURS,
  describeStuckAge,
  videoStuckBeyondGrace,
} = require('./video-stuck-grace.js');

const AUTO_CLEAR_SOURCE = 'stuck-auto-clear';

function label(row) {
  return String((row && (row.title || row.id)) || 'video');
}

function clearStuckVideosBeyondGrace({
  manifestPath,
  stuckVideos,
  tombstoneFile,
  receiptFile,
  now = Date.now(),
  graceHours = DEFAULT_GRACE_HOURS,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const nowIso = new Date(nowMs).toISOString();
  const cleared = [];
  const failed = [];
  const inGrace = [];
  for (const row of Array.isArray(stuckVideos) ? stuckVideos : []) {
    const id = String((row && row.id) || '').trim();
    const stuckFor = describeStuckAge(row, { now: nowMs });
    if (!id) {
      failed.push({ id: '', title: label(row), error: 'the manifest row has no id' });
      continue;
    }
    if (!videoStuckBeyondGrace(row, { now: nowMs, graceHours })) {
      inGrace.push({ id, title: label(row), stuckFor });
      continue;
    }
    const next = JSON.parse(JSON.stringify(row));
    applyVideoDelete(next, nowIso);
    next.deleted_by = AUTO_CLEAR_SOURCE;
    next.deleted_reason = `stuck ${stuckFor}, past the ${graceHours}-hour grace`;
    try {
      // Refuse when the owner or another writer changed the row since it was read.
      const result = commitVideoRowChange(manifestPath, id, row, next, {
        guard: (diskRow) => {
          const moved = movedOwnerFields(row, diskRow);
          return moved.length
            ? { code: 'owner_decision_moved', message: `${id}: ${moved.join(', ')} changed while clearing` }
            : null;
        },
      });
      if (!result || !result.ok) {
        failed.push({ id, title: label(row), error: (result && (result.message || result.code)) || 'manifest write refused' });
        continue;
      }
      recordVideoDeleteTombstone({ videoId: id, ledgerFile: tombstoneFile, deletedAt: nowIso, source: AUTO_CLEAR_SOURCE });
      cleared.push({ id, title: label(row), stuckFor });
    } catch (error) {
      failed.push({ id, title: label(row), error: String((error && error.message) || error) });
    }
  }
  if (receiptFile && (cleared.length || failed.length)) {
    fs.mkdirSync(path.dirname(receiptFile), { recursive: true });
    fs.appendFileSync(
      receiptFile,
      `${JSON.stringify({ kind: 'video-stuck-auto-clear', at: nowIso, graceHours, cleared, failed })}\n`,
      'utf8',
    );
  }
  return { cleared, failed, inGrace };
}

module.exports = { AUTO_CLEAR_SOURCE, clearStuckVideosBeyondGrace };
