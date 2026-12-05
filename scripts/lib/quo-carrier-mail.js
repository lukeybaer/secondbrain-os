'use strict';

// Who a Quo carrier wait is on, read from Quo's own emails in the raw Gmail
// archive (<mailRoot>/YYYY/MM/DD/<id>/message.json, UTC day folders). Quo asks
// the account owner to act by email, and the provider's registration record
// cannot be read. So the wait is the owner's whenever the newest Quo
// carrier-registration email is from Quo's compliance team, or Quo's stated
// review window has passed since that email with the number still not cleared.

const fs = require('node:fs');
const path = require('node:path');

const DAY_MS = 24 * 60 * 60 * 1000;
const LOOKBACK_DAYS = 30;
// Quo's application receipt says review "typically takes a few days" and its
// help pages say one to three business days: three Central business days.
const REVIEW_WINDOW_BUSINESS_DAYS = 3;
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const FUTURE_SKEW_MS = 5 * 60 * 1000;
const LANDING_GRACE_MS = 5 * 60 * 1000;
const QUO_DOMAIN = /^(?:[a-z0-9-]+\.)*(?:quo\.com|openphone\.com|openphone\.co)$/;
const COMPLIANCE_SENDER = /^compliance(?:-team)?$/;
const CARRIER_SUBJECT = /carrier registration|\ba2p\b|\b10dlc\b/i;

const CENTRAL = 'America/Chicago';
const weekdayFormat = new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, weekday: 'short' });
const dayFormat = new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, weekday: 'short', month: 'short', day: 'numeric' });
const momentFormat = new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const plainSpaces = (text) => text.replace(/[  ]/g, ' ');

function senderOf(from) {
  const text = String(from || '');
  const address = (text.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/)?.[1] || text.match(/[^\s<>"',;:]+@[^\s<>"',;:]+/)?.[0] || '').toLowerCase();
  const at = address.lastIndexOf('@');
  return at > 0 && at < address.length - 1 ? { local: address.slice(0, at), domain: address.slice(at + 1) } : null;
}

function dayDir(mailRoot, ms) {
  const day = new Date(ms);
  return path.join(mailRoot, String(day.getUTCFullYear()), String(day.getUTCMonth() + 1).padStart(2, '0'), String(day.getUTCDate()).padStart(2, '0'));
}

function messageFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name, 'message.json'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// Day folders from tomorrow back LOOKBACK_DAYS days. `recentMessages` counts
// every readable archived message of the last two days, so an archive that
// stopped filling is never read as Quo's silence. `unreadable` counts messages
// that could be Quo's carrier email but cannot be read (bad JSON, or a Quo
// carrier email with no date): any of them leaves who the wait is on unknown.
// A file written in the last few minutes may still be landing and is left for
// the next run.
function scanQuoCarrierEmails(mailRoot, nowMs) {
  const emails = [];
  let recentMessages = 0;
  let unreadable = 0;
  for (let back = -1; back <= LOOKBACK_DAYS; back += 1) {
    for (const file of messageFiles(dayDir(mailRoot, nowMs - back * DAY_MS))) {
      let stat;
      let message;
      try {
        stat = fs.statSync(file);
        if (stat.size > MAX_MESSAGE_BYTES) continue;
        message = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        if (!(error instanceof SyntaxError)) throw error;
        const age = nowMs - stat.mtimeMs;
        if (!(age >= 0 && age < LANDING_GRACE_MS)) unreadable += 1;
        continue;
      }
      if (back <= 1) recentMessages += 1;
      const sender = senderOf(message?.from);
      if (!sender || !QUO_DOMAIN.test(sender.domain)) continue;
      const compliance = COMPLIANCE_SENDER.test(sender.local);
      if (!compliance && !CARRIER_SUBJECT.test(String(message.subject || ''))) continue;
      const at = Date.parse(message.date || '') || Date.parse(message.archived_at || '');
      if (!Number.isFinite(at)) unreadable += 1;
      else if (at - nowMs <= FUTURE_SKEW_MS) emails.push({ at, compliance });
    }
  }
  return { emails: emails.sort((a, b) => a.at - b.at), recentMessages, unreadable };
}

function addCentralBusinessDays(startMs, days) {
  let at = startMs;
  for (let counted = 0; counted < days;) {
    at += DAY_MS;
    if (!['Sat', 'Sun'].includes(weekdayFormat.format(new Date(at)))) counted += 1;
  }
  return at;
}

// { ok: false, problem } when the archive cannot answer (Amy's to fix);
// otherwise { ok: true, ownerWait, reason?, windowEnds? }. Reasons are plain
// third-person text for the System Health row and never quote an email.
function carrierMailWait({ mailRoot, nowMs = Date.now() } = {}) {
  let scan;
  try {
    scan = scanQuoCarrierEmails(mailRoot, nowMs);
  } catch {
    return { ok: false, problem: "Quo's carrier emails could not be read from the Gmail archive" };
  }
  if (scan.unreadable > 0) {
    return { ok: false, problem: `${scan.unreadable} archived email(s) from the last ${LOOKBACK_DAYS} days could not be read, so who the Quo carrier wait is on is unknown` };
  }
  if (scan.recentMessages === 0) {
    return { ok: false, problem: "the Gmail archive has no messages from the last two days, so Quo's carrier emails cannot be checked" };
  }
  const latest = scan.emails[scan.emails.length - 1];
  if (!latest) {
    return { ok: true, ownerWait: true, reason: `Quo has sent no carrier registration email in ${LOOKBACK_DAYS} days; ask Quo support where the registration stands` };
  }
  const sentOn = plainSpaces(dayFormat.format(new Date(latest.at)));
  const latestAt = new Date(latest.at).toISOString();
  if (latest.compliance) {
    return { ok: true, ownerWait: true, latestAt, reason: `Quo's compliance team emailed on ${sentOn} about the carrier registration; open that email and do what it asks` };
  }
  const windowEndsMs = addCentralBusinessDays(latest.at, REVIEW_WINDOW_BUSINESS_DAYS);
  const windowEnds = `${plainSpaces(momentFormat.format(new Date(windowEndsMs)))} CT`;
  if (nowMs >= windowEndsMs) {
    return {
      ok: true,
      ownerWait: true,
      latestAt,
      windowEnds,
      reason: `Quo's stated review window ended ${windowEnds} with the number still not cleared (Quo's last carrier email was on ${sentOn}); ask Quo support where the registration stands`,
    };
  }
  return { ok: true, ownerWait: false, latestAt, windowEnds };
}

module.exports = { LOOKBACK_DAYS, REVIEW_WINDOW_BUSINESS_DAYS, addCentralBusinessDays, carrierMailWait, scanQuoCarrierEmails, senderOf };
