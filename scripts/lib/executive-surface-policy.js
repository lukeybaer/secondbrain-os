#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const { isCliFailureOutput, isRawProviderError } = require('./cli-output-guard.js');

const RAW_OPERATIONAL_PATTERNS = [
  // Match failure-shaped output, never a bare vendor or runtime name. Amy must
  // be able to explain a provider status in plain language without suppressing
  // the entire reply.
  /HTTP\s+[45]\d\d/i,
  /\b404\s+Not\s+Found\b/i,
  /\bnot_found_error\b/i,
  /\binvalid_request_error\b/i,
  /\boverloaded_error\b/i,
  /\bbackend\s*:?\s*3001\b/i,
  /\bpm2\b/i,
  /\bclaude\s+exit\s+\d+\b/i,
  /\bstack\s+trace\b/i,
  /\btraceback\b/i,
  /\bagentic-dev-session\b/i,
  /\bprovider process\b/i,
  /\braw command(?: output)?\b/i,
  /\bapi\.telegram\.org\b/i,
  /\btelegram_error\b/i,
  /\bBad Request:\s*message is too long\b/i,
];

const SELF_TALK_PATTERNS = [
  /\bI will now\b/i,
  /\blet me\b/i,
  /\bwhat I tried\b/i,
  /\braw logs?\b/i,
  /\bPlan \+ ETA\b/i,
  /\bOwner:\s*Amy\b/i,
  /\bAmy owns\b/i,
  /\bAmy must\b/i,
  /\bAmy will\b/i,
];

function firstMatch(patterns, text) {
  const s = String(text || '');
  for (const re of patterns) {
    const m = s.match(re);
    if (m) return m[0];
  }
  return '';
}

// The egress screen: hard signatures plus the failed-model-call screen. It
// guards text leaving the house (Chat, email, worker summaries).
function containsRawOperationalLeak(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  return (
    isCliFailureOutput(s) ||
    isRawProviderError(s) ||
    RAW_OPERATIONAL_PATTERNS.some((re) => re.test(s))
  );
}

function containsExecutiveSelfTalk(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  return SELF_TALK_PATTERNS.some((re) => re.test(s));
}

function scrubExecutiveText(text) {
  const s = scrubLeakPatterns(text);
  if (containsRawOperationalLeak(s)) {
    return 'Amy service status changed. Impact: the request was saved, but delivery may be delayed. Next action: No action needed from the owner right now.';
  }
  return s;
}

const OWNER_REPLY_SCRUB_FALLBACK =
  'The answer to this turn held internal service detail and was not sent. Reply "retry" to run it again.';

// Aug 20: one owner answer tripped the leak guard and was dropped four times.
// An owner-session answer is scrubbed in place; if it is still unsafe, the
// fixed sentence goes instead. isUnsafe is the caller's full egress check.
function scrubOwnerReplyText(text, isUnsafe = containsRawOperationalLeak) {
  const scrubbed = scrubLeakPatterns(text).replace(
    /(internal service detail)(?:[\s,;:]+internal service detail)+/gi,
    '$1',
  );
  const safe = scrubbed && !isUnsafe(scrubbed) ? scrubbed : OWNER_REPLY_SCRUB_FALLBACK;
  return `${safe.replace(/\s+$/, '')} Details saved internally.`;
}

// Chat transport errors read as an answer but are infrastructure detail.
function isTelegramInfraLeak(text) {
  const head = String(text || '').trim().slice(0, 1000);
  if (!head) return false;
  return (
    /Bad Request:\s*message is too long/i.test(head) ||
    /\btelegram_error\b/i.test(head) ||
    /\bETELEGRAM\b/i.test(head) ||
    /\b404 Not Found\b/i.test(head)
  );
}

// The one egress check for owner chat text, shared by the session runner
// and sendMessage so a turn is never "answered" with text egress replaces.
function ownerEgressUnsafe(text) {
  const s = String(text || '');
  return containsRawOperationalLeak(s) || isCliFailureOutput(s) || isTelegramInfraLeak(s);
}

// True when scrubbing cannot make an owner answer safe to send, so the turn
// is blocked and retryable instead of reported as answered.
function ownerReplyUnsendable(text, isUnsafe = containsRawOperationalLeak) {
  const scrubbed = scrubLeakPatterns(text).trim();
  return !scrubbed || isUnsafe(scrubbed);
}

function scrubLeakPatterns(text) {
  let s = String(text || '');
  for (const re of RAW_OPERATIONAL_PATTERNS) {
    const gRe = re.flags.includes('g') ? re : new RegExp(re.source, re.flags + 'g');
    s = s.replace(gRe, 'internal service detail');
  }
  for (const re of SELF_TALK_PATTERNS) {
    const gRe = re.flags.includes('g') ? re : new RegExp(re.source, re.flags + 'g');
    s = s.replace(gRe, '');
  }
  s = s
    .replace(/\binternal service detail(?:[,;:]?\s*){2,}/gi, 'internal service detail ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
  return s;
}

// The own-voice check for text Amy writes onto a card: hard error signatures
// and self-talk. A failed model call is screened once, where the call returns
// (cli-output-guard.js in every model wrapper), so this check does not re-read
// card content as a model reply. On 2026-11-20 that re-read took a show titled
// "Error 404: Christmas Not Found" for a provider error and held a good card red.
function assertExecutiveText(text, { surface = 'user-facing' } = {}) {
  const failures = [];
  const s = String(text || '');
  if (!s.trim()) failures.push(`${surface}: empty text`);
  if (firstMatch(RAW_OPERATIONAL_PATTERNS, s))
    failures.push(`${surface}: raw operational detail leaked`);
  const selfTalk = firstMatch(SELF_TALK_PATTERNS, s);
  if (selfTalk) failures.push(`${surface}: self-talk leaked`);
  return { ok: failures.length === 0, failures };
}

function cleanFragment(value, fallback) {
  const s = scrubExecutiveText(value || '').replace(/[. \t]+$/g, '');
  return s || fallback;
}

function toExecutiveServiceStatus({
  service = 'Amy service',
  state = 'degraded',
  impact = 'Some requests may be delayed.',
  nextAction = 'No action needed from the owner right now.',
} = {}) {
  const serviceText = cleanFragment(service, 'Amy service');
  const stateText = cleanFragment(state, 'degraded').toLowerCase();
  const impactText = cleanFragment(impact, 'Some requests may be delayed');
  const nextActionText = cleanFragment(nextAction, 'No action needed from the owner right now');
  return `${serviceText} is ${stateText}.\nImpact: ${impactText}.\nNext action: ${nextActionText}.`;
}

function internalFailureToExecutiveStatus(raw, fallback = {}) {
  return toExecutiveServiceStatus({
    service: fallback.service || 'Amy execution',
    state: fallback.state || 'temporarily delayed',
    impact:
      fallback.impact ||
      'Chat and phone requests are saved, but some replies may wait for the cloud retry loop',
    nextAction: fallback.nextAction || 'No action needed from the owner right now',
  });
}

// ---------------------------------------------------------------------------
// Internal-id face leak filter (The owner wave 3a, 2026-07-12, D1+D7).
//
// The live render QC (scripts/verify-dashboard-cards-live.js FACE_DENYLIST)
// hard-fails any card face that carries an internal id: a spine-session task
// id, a dispatch-N ledger id, or a bare UUID prefix. On 2026-07-12 both the
// BLOCKERS and MEMORY.MD CHANGES faces leaked "spine-session-..." because the
// filter only existed at the QC layer, not at card CREATION. This block is the
// ONE shared filter every face builder routes copy through when the card is
// created: spine-session ids are mapped to their human task titles from the
// spine store, everything else internal is removed. The QC then merely
// verifies creation did its job (and a failed check triggers ONE regeneration
// attempt before flagging -- see enforceFaceCopyGate).
//
// The patterns MUST stay category-equivalent with the render QC's internal-id
// denylist entries; scripts/__tests__/face-internal-id-leak-gate.test.js locks
// the two sets together.
// ---------------------------------------------------------------------------

const INTERNAL_ID_FACE_PATTERNS = [
  // Bare UUID prefix (8-4-) with at least one hex letter in the window, so an
  // all-decimal datetime stamp can never be misread as a UUID.
  { re: /\b(?=[0-9a-f]{0,17}[a-f])[0-9a-f]{8}-[0-9a-f]{4}-/i, label: 'uuid' },
  // Bare prefix on purpose: the render QC flags "spine-session-" even with no
  // id after it (a quoted prefix in defect evidence is exactly how the leak
  // self-perpetuated on 2026-07-12), so creation-time QC must match the same.
  { re: /\bspine-session-/i, label: 'spine-session' },
  { re: /\bdispatch-\d+\b/i, label: 'dispatch-id' },
];

// Candidate spine task store directories, most authoritative first. Mirrors
// the documented spine topology: SB_SPINE_DIR override, the build's data dir,
// the EC2 runtime store, the desktop Electron store, then the repo-relative
// store used only when env points there.
function spineTaskDirCandidates(opts = {}) {
  const dirs = [];
  const add = (d) => {
    if (d && !dirs.includes(path.resolve(d))) dirs.push(path.resolve(d));
  };
  for (const d of opts.taskDirs || []) add(d);
  add(process.env.SB_SPINE_DIR);
  if (process.env.SECONDBRAIN_DATA_DIR) add(path.join(process.env.SECONDBRAIN_DATA_DIR, 'tasks'));
  if (process.platform === 'linux') add('/opt/secondbrain/data/tasks');
  if (process.env.APPDATA) add(path.join(process.env.APPDATA, 'secondbrain', 'data', 'tasks'));
  add(path.join(__dirname, '..', '..', 'data', 'tasks'));
  return dirs;
}

// Resolve a spine-session id (the part after "spine-session-") to the human
// task title recorded in the spine store. Returns '' when no title is found;
// the caller then removes the id instead of leaving it on the face.
function resolveSpineSessionTitle(sessionId, opts = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return '';
  for (const dir of spineTaskDirCandidates(opts)) {
    const file = path.join(dir, `spine-session-${id}.json`);
    try {
      if (!fs.existsSync(file)) continue;
      const task = JSON.parse(fs.readFileSync(file, 'utf8'));
      const title = String((task && (task.title || task.name)) || '').trim();
      if (title) return title;
    } catch {
      /* unreadable task file: try the next candidate dir */
    }
  }
  return '';
}

// Scrub every internal id out of face copy AT CARD CREATION. spine-session ids
// resolve to their human task titles ("<title>" session work) when the spine
// store knows them; unresolvable ids, UUIDs, and dispatch ids are removed. A
// leading label such as "originSessionId:" is dropped with its id so no
// dangling key survives. Deterministic and idempotent.
function scrubInternalIdsFromFace(text, opts = {}) {
  let s = String(text || '');
  if (!s) return s;
  // Drop a leading frontmatter-style key directly in front of an internal id.
  // PERF (2026-07-12 outage): the previous pattern nested quantifiers
  // ([A-Za-z0-9]*(?:[_-]?[A-Za-z0-9]+)*), which backtracks exponentially on
  // long alphanumeric tokens (memory-index slugs), pinning the render at 100%
  // CPU for minutes. This bounded character-class form matches the same keys
  // in linear time.
  s = s.replace(
    /\b[A-Za-z][A-Za-z0-9_-]{0,63}\s*:\s*(?=(?:[0-9a-f]{8}-[0-9a-f]{4}-)|spine-session-|dispatch-\d)/gi,
    '',
  );
  // spine-session ids: map to the human task title when the store knows it.
  // The trailing id group is optional so a quoted bare prefix ("spine-session-")
  // in defect evidence is removed too, never left to re-trip the render QC.
  s = s.replace(/\bspine-session-([0-9a-z][0-9a-z-]*)?/gi, (full, id) => {
    if (!id) return '';
    const title = opts.resolveTitle ? opts.resolveTitle(id) : resolveSpineSessionTitle(id, opts);
    return title ? `"${title}" session work` : '';
  });
  // Full UUIDs, then bare UUID prefixes with the hex-letter guard.
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '');
  s = s.replace(/\b(?=[0-9a-f]{0,17}[a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]*/gi, '');
  s = s.replace(/\bdispatch-\d+\b/gi, '');
  return s
    .replace(/\s{2,}/g, ' ')
    .replace(/\(\s*\)/g, '')
    .replace(/"\s*"/g, '')
    .replace(/\s+([.,;)])/g, '$1')
    .trim();
}

// Per-card creation-time QC predicate: does this face copy still leak an
// internal id? Category-equivalent to the render QC denylist entries.
function faceCopyHasInternalIdLeak(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  return INTERNAL_ID_FACE_PATTERNS.some((entry) => entry.re.test(s));
}

// The creation-time gate the owner specified: build the face, QC it, and on a
// failed QC make ONE regeneration attempt (the build rerun with sanitize
// forced) before flagging. Returns { text, attempts, flagged }.
//   build(sanitize: boolean) -> string
function enforceFaceCopyGate(build, opts = {}) {
  const verify = opts.verify || ((text) => !faceCopyHasInternalIdLeak(text));
  const first = build(false);
  if (verify(first)) return { text: first, attempts: 1, flagged: false };
  const second = build(true);
  if (verify(second)) return { text: second, attempts: 2, flagged: false };
  // Still leaking after the one regeneration attempt: hard-scrub what we have
  // and flag it so the caller can surface an honest defect instead of leaking.
  return { text: scrubInternalIdsFromFace(second, opts), attempts: 2, flagged: true };
}

module.exports = {
  RAW_OPERATIONAL_PATTERNS,
  SELF_TALK_PATTERNS,
  INTERNAL_ID_FACE_PATTERNS,
  containsRawOperationalLeak,
  containsExecutiveSelfTalk,
  scrubExecutiveText,
  scrubLeakPatterns,
  scrubOwnerReplyText,
  ownerReplyUnsendable,
  ownerEgressUnsafe,
  isTelegramInfraLeak,
  OWNER_REPLY_SCRUB_FALLBACK,
  assertExecutiveText,
  toExecutiveServiceStatus,
  internalFailureToExecutiveStatus,
  resolveSpineSessionTitle,
  scrubInternalIdsFromFace,
  faceCopyHasInternalIdLeak,
  enforceFaceCopyGate,
};
