'use strict';

// Worker thread for owner-voice-sessions-cache.js. It parses the voice session
// projection off the phone process's main thread and posts back only the owner
// session records the call brief uses. It reads the voice copy only, never the
// full projection (hundreds of MB), so a stale or missing voice copy gives an
// older or empty list instead of a huge parse.

const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const { sessionCloudPaths } = require('./session-cloud-plane');
const { readVoiceSessionCloudRecords } = require('./voice-session-cloud-records');

function ownerSessionRecords({ dataDirs = [], nowMs = Date.now() } = {}) {
  for (const dataDir of dataDirs) {
    let projection;
    try {
      projection = JSON.parse(fs.readFileSync(sessionCloudPaths(dataDir).voiceProjection, 'utf8'));
    } catch {
      continue;
    }
    const records = readVoiceSessionCloudRecords({ projection, nowMs, include: 'owner' });
    if (records.length) return records;
  }
  return [];
}

if (parentPort) parentPort.postMessage(ownerSessionRecords(workerData || {}));

module.exports = { ownerSessionRecords };
