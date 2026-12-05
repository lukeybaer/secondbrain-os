'use strict';

// The phone process sits idle between calls, and the kernel swaps idle memory
// out while agent searches flood the page cache; paging the request path back
// in from a saturated disk cost seconds (one call). Every 30 seconds this
// walks the path a call takes: a loopback request through the HTTP stack and
// router to the phone routes, then an owner and a stranger build. Each build
// gets a fresh call UUID, as a live call does: the first release passed a
// placeholder, the build's call-ID guard threw, and half the path stayed cold.
// It builds from memory and sends nothing anywhere.

const http = require('node:http');
const crypto = require('node:crypto');

const VOICE_KEEP_WARM_MS = 30_000;
const STRANGER_PHONE = '+15555550100';

function rehearseVoiceCallPath({
  port,
  build,
  ownerPhone = '',
  get = http.get,
  newCallId = crypto.randomUUID,
  log = console,
} = {}) {
  if (port) {
    const ping = get({ host: '127.0.0.1', port, path: '/vapi/warm', agent: false, timeout: 5000 }, (res) => res.resume());
    ping.on('timeout', () => ping.destroy());
    ping.on('error', () => {});
  }
  let built = 0;
  for (const phone of [ownerPhone, STRANGER_PHONE]) {
    try {
      build(phone, newCallId());
      built += 1;
    } catch (error) {
      log.warn('[caller-id] keep-warm build failed:', error.message);
    }
  }
  return built;
}

function startVoiceKeepWarm(opts = {}) {
  const timer = setInterval(() => rehearseVoiceCallPath(opts), opts.intervalMs || VOICE_KEEP_WARM_MS);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { rehearseVoiceCallPath, startVoiceKeepWarm, VOICE_KEEP_WARM_MS, STRANGER_PHONE };
