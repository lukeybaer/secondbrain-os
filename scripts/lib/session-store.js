'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  BARE_REPLY_WINDOW_MS,
  DECISION_MACHINE,
  decisionState,
  PURCHASE_DECISION_KIND,
  PURCHASE_PREAPPROVED_ANSWER,
  evaluatePurchaseDecision,
  evaluateSendDecision,
} = require('./decision-state');

const TERMINAL_OUTCOMES = new Set(['answered', 'acting', 'awaiting_input', 'blocked', 'failed']);

function stableHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 32);
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function validateEvent(event) {
  if (
    !event ||
    typeof event !== 'object' ||
    !String(event.event_id || '').startsWith('evt_') ||
    !event.session_id ||
    !event.type ||
    !event.ts ||
    !event.writer_id
  ) {
    throw new Error('session-store event schema violation: ledger contains a non-authoritative row');
  }
  return event;
}

function appendAndSync(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(value)}\n`, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeSessionId(value) {
  const sessionId = String(value || '').trim();
  if (!sessionId) throw new Error('sessionId is required');
  return sessionId;
}

function defaultIsProcessAlive(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return true;
  try {
    process.kill(numericPid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

// The ask a retry turn re-runs, if this turn is a retry: an automatic retry names
// it on the turn, and a "retry" message has it written once as a progress row.
function retrySourceTurnId(store, turn) {
  if (turn?.source?.auto_retry_of_turn_id) return turn.source.auto_retry_of_turn_id;
  if (typeof store?.readEvents !== 'function') return null;
  const row = store.readEvents(turn.session_id).find(
    (event) => event.type === 'progress' && event.turn_id === turn.turn_id && event.progress?.status === 'retry_resolved',
  );
  return row?.progress?.retry_of_turn_id || null;
}

// Every earlier attempt at the ask this turn retries. Empty for a turn that is not
// a retry.
function earlierAttemptTurnIds(store, turn) {
  const root = retrySourceTurnId(store, turn);
  if (!root || typeof store?.readEvents !== 'function') return [];
  const ids = new Set([root]);
  for (const event of store.readEvents(turn.session_id)) {
    if (event.type === 'progress' && event.progress?.retry_of_turn_id === root) ids.add(event.turn_id);
    if (event.type === 'turn_received' && event.turn?.source?.auto_retry_of_turn_id === root) ids.add(event.turn.turn_id);
  }
  ids.delete(turn.turn_id);
  return [...ids];
}

function createSessionStore({
  dataDir,
  now = () => new Date().toISOString(),
  isProcessAlive = defaultIsProcessAlive,
} = {}) {
  if (!dataDir) throw new Error('createSessionStore requires dataDir');
  const sessionsRoot = path.join(dataDir, 'amy-sessions');
  const writerId = `${process.pid}:${crypto.randomUUID()}`;
  const openSessions = new Set();
  const turnIndex = new Map();

  function clockMs() {
    const at = Date.parse(now());
    return Number.isFinite(at) ? at : Date.now();
  }

  function sessionDir(sessionId) {
    return path.join(sessionsRoot, stableHash(normalizeSessionId(sessionId)));
  }

  function ledgerPath(sessionId) {
    return path.join(sessionDir(sessionId), 'events.jsonl');
  }

  function readEvents(sessionId) {
    return readJsonl(ledgerPath(sessionId)).map(validateEvent);
  }

  function withSessionLock(sessionId, fn) {
    const id = normalizeSessionId(sessionId);
    if (openSessions.has(id)) throw new Error(`session-store single writer re-entry for ${id}`);
    openSessions.add(id);
    const lockFile = path.join(sessionDir(id), 'writer.lock');
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    let fd = null;
    try {
      for (let attempt = 0; attempt < 2 && fd == null; attempt += 1) {
        try {
          fd = fs.openSync(lockFile, 'wx', 0o600);
          fs.writeSync(fd, `${writerId}\n`, null, 'utf8');
          fs.fsyncSync(fd);
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
          let removedStaleLock = false;
          try {
            if (Date.now() - fs.statSync(lockFile).mtimeMs > 30_000) {
              fs.unlinkSync(lockFile);
              removedStaleLock = true;
            }
          } catch {
            // Another writer released it between the checks.
            removedStaleLock = true;
          }
          if (removedStaleLock && attempt === 0) continue;
          const busy = new Error(`session-store writer busy for ${id}`);
          busy.code = 'SESSION_WRITER_BUSY';
          throw busy;
        }
      }
      if (fd == null) throw new Error(`session-store could not acquire writer lock for ${id}`);
      return fn(id);
    } finally {
      if (fd != null) {
        fs.closeSync(fd);
        try {
          fs.unlinkSync(lockFile);
        } catch {
          // Already released.
        }
      }
      openSessions.delete(id);
    }
  }

  function appendUnlocked(sessionId, type, payload) {
    const event = {
      event_id: `evt_${crypto.randomUUID()}`,
      session_id: sessionId,
      type,
      ts: now(),
      writer_id: writerId,
      ...payload,
    };
    appendAndSync(ledgerPath(sessionId), event);
    return event;
  }

  function append(sessionId, type, payload) {
    return withSessionLock(sessionId, (id) => appendUnlocked(id, type, payload));
  }

  function findTurnBySource(sessionId, source = {}) {
    const updateId = source.update_id == null ? null : String(source.update_id);
    const messageId = source.message_id == null ? null : String(source.message_id);
    return readEvents(sessionId)
      .filter((event) => event.type === 'turn_received')
      .map((event) => event.turn)
      .find(
        (turn) =>
          (updateId && String(turn.source.update_id) === updateId) ||
          (messageId && String(turn.source.message_id) === messageId),
      );
  }

  function receiveTurn(input) {
    const sessionId = normalizeSessionId(input.sessionId);
    if (input.turnId != null) {
      throw new Error('session-store owns turn_id generation; caller-supplied turnId is forbidden');
    }
    if (input.actor?.auth_level !== 'owner_verified') {
      throw new Error('session-store refuses a turn without owner_verified actor evidence');
    }
    return withSessionLock(sessionId, (id) => {
      const duplicate = findTurnBySource(id, input.source);
      if (duplicate) {
        turnIndex.set(duplicate.turn_id, id);
        return { ...duplicate, duplicate: true };
      }
      const sequence = readEvents(id).filter((event) => event.type === 'turn_received').length + 1;
      const turn = Object.freeze({
        turn_id: `turn_${crypto.randomUUID()}`,
        session_id: id,
        channel: input.channel,
        actor: input.actor,
        source: input.source,
        text: String(input.text || ''),
        attachments: Array.isArray(input.attachments) ? input.attachments : [],
        received_at: input.receivedAt || now(),
        sequence,
      });
      appendUnlocked(id, 'turn_received', { turn });
      turnIndex.set(turn.turn_id, id);
      return turn;
    });
  }

  function turnSessionId(turnId) {
    if (turnIndex.has(turnId)) return turnIndex.get(turnId);
    if (!fs.existsSync(sessionsRoot)) return null;
    for (const dir of fs.readdirSync(sessionsRoot)) {
      const file = path.join(sessionsRoot, dir, 'events.jsonl');
      for (const event of readJsonl(file)) {
        if (event.type === 'turn_received' && event.turn.turn_id === turnId) {
          turnIndex.set(turnId, event.session_id);
          return event.session_id;
        }
      }
    }
    return null;
  }

  function requireTurn(turnId) {
    const sessionId = turnSessionId(turnId);
    if (!sessionId) throw new Error(`turn not found: ${turnId}`);
    return sessionId;
  }

  function getTurn(turnId) {
    const sessionId = requireTurn(turnId);
    return readEvents(sessionId).find(
      (event) => event.type === 'turn_received' && event.turn.turn_id === turnId,
    ).turn;
  }

  function recordToolEvent(turnId, type, payload = {}) {
    if (!['tool_requested', 'tool_succeeded', 'tool_failed', 'tool_denied'].includes(type)) {
      throw new Error(`invalid tool event type: ${type}`);
    }
    const sessionId = requireTurn(turnId);
    return append(sessionId, type, { turn_id: turnId, ...payload });
  }

  function recordOutcome(turnId, outcome) {
    const sessionId = requireTurn(turnId);
    const state = String(outcome?.state || 'failed');
    if (!TERMINAL_OUTCOMES.has(state)) throw new Error(`invalid turn outcome state: ${state}`);
    const existing = readEvents(sessionId).find(
      (event) => event.type === 'outcome_ready' && event.turn_id === turnId,
    );
    if (existing) return existing;
    const event = append(sessionId, 'outcome_ready', {
      turn_id: turnId,
      outcome: {
        state,
        text: String(outcome.text || ''),
        tool_receipts: outcome.toolReceipts || outcome.tool_receipts || [],
        task_ids: outcome.taskIds || outcome.task_ids || [],
        ...(outcome.modelRung ? { model_rung: String(outcome.modelRung) } : {}),
      },
    });
    append(sessionId, 'egress_queued', {
      turn_id: turnId,
      outbox_key: `telegram:${turnId}`,
      attempt: 0,
    });
    return event;
  }

  function recordEgressDelivered(turnId, receipt) {
    const sessionId = requireTurn(turnId);
    if (!receipt || receipt.channel !== 'telegram' || receipt.message_id == null) {
      throw new Error('Chat egress receipt requires channel and message_id');
    }
    const delivered = append(sessionId, 'egress_delivered', { turn_id: turnId, receipt });
    const events = readEvents(sessionId);
    const resolved = new Set(
      events
        .filter((event) => ['decision_resolved', 'decision_cancelled'].includes(event.type))
        .map((event) => event.decision_id),
    );
    const alreadyBound = new Set(
      events.filter((event) => event.type === 'decision_prompt_bound').map((event) => event.decision_id),
    );
    for (const opened of events.filter(
      (event) =>
        event.type === 'decision_opened' &&
        event.decision.source_turn_id === turnId &&
        !resolved.has(event.decision_id) &&
        !alreadyBound.has(event.decision_id),
    )) {
      append(sessionId, 'decision_prompt_bound', {
        turn_id: turnId,
        decision_id: opened.decision_id,
        telegram_prompt_message_id: receipt.message_id,
      });
    }
    return delivered;
  }

  function recordEgressFailure(turnId, failure) {
    const sessionId = requireTurn(turnId);
    return append(sessionId, failure?.uncertain ? 'egress_uncertain' : 'egress_failed', {
      turn_id: turnId,
      failure: {
        reason: String(failure?.reason || 'chat delivery failed'),
        attempt: Number(failure?.attempt || 1),
      },
    });
  }

  function recordEgressRedrive(turnId, redrive) {
    const sessionId = requireTurn(turnId);
    return append(sessionId, 'egress_redrive_started', {
      turn_id: turnId,
      redrive: {
        reason: String(redrive?.reason || 'terminal egress policy changed'),
        previous_attempt: Number(redrive?.previous_attempt || 0),
      },
    });
  }

  function claimForeground(turnId, { leaseTtlMs = 10 * 60 * 1000, nowMs = Date.now() } = {}) {
    const sessionId = requireTurn(turnId);
    return withSessionLock(sessionId, (id) => {
      const events = readEvents(id);
      const turns = events
        .filter((event) => event.type === 'turn_received')
        .map((event) => event.turn)
        .sort((a, b) => a.sequence - b.sequence);
      const target = turns.find((turn) => turn.turn_id === turnId);
      if (!target) return { ok: false, reason: 'turn_not_found' };
      const completed = (candidate) =>
        events.some(
          (event) =>
            event.turn_id === candidate.turn_id &&
            ['outcome_ready', 'child_task_detached'].includes(event.type),
        );
      const priorOpen = turns.find(
        (candidate) => candidate.sequence < target.sequence && !completed(candidate),
      );
      if (priorOpen) {
        return { ok: false, reason: 'head-of-line', blocking_turn_id: priorOpen.turn_id };
      }
      const claims = events.filter(
        (event) => event.type === 'foreground_claimed' && event.turn_id === turnId,
      );
      const lastClaim = claims.at(-1);
      const lastClaimPid = Number(String(lastClaim?.writer_id || '').split(':', 1)[0]);
      const lastClaimWriterAlive = lastClaim ? isProcessAlive(lastClaimPid) : false;
      if (
        lastClaim &&
        Date.parse(lastClaim.expires_at) > nowMs &&
        !completed(target) &&
        lastClaimWriterAlive
      ) {
        return { ok: false, reason: 'foreground_already_claimed', lease_token: lastClaim.lease_token };
      }
      const leaseToken = crypto.randomUUID();
      appendUnlocked(id, 'foreground_claimed', {
        turn_id: turnId,
        lease_token: leaseToken,
        expires_at: new Date(nowMs + leaseTtlMs).toISOString(),
        ...(lastClaim && !lastClaimWriterAlive && !completed(target)
          ? {
              supersedes_lease_token: lastClaim.lease_token,
              reclaim_reason: 'local_writer_process_absent',
            }
          : {}),
      });
      return { ok: true, lease_token: leaseToken };
    });
  }

  function recordChildTaskDetached(turnId, child) {
    const sessionId = requireTurn(turnId);
    if (!child?.task_id) throw new Error('recordChildTaskDetached requires task_id');
    return append(sessionId, 'child_task_detached', { turn_id: turnId, child });
  }

  // A quiet automatic retry that is still blocked has nothing to tell the owner.
  // Withholding is recorded so the outbox never sends it later.
  function recordEgressWithheld(turnId, reason) {
    const sessionId = requireTurn(turnId);
    return append(sessionId, 'egress_withheld', { turn_id: turnId, reason: String(reason || 'withheld') });
  }

  function recordProgress(turnId, progress) {
    const sessionId = requireTurn(turnId);
    return append(sessionId, 'progress', { turn_id: turnId, progress });
  }

  function recordProgressEgress(turnId, receipt) {
    const sessionId = requireTurn(turnId);
    if (!receipt || receipt.channel !== 'telegram' || receipt.message_id == null) {
      throw new Error('Chat progress receipt requires channel and message_id');
    }
    return append(sessionId, 'progress_egress_delivered', { turn_id: turnId, receipt });
  }

  function createPendingDecision(input) {
    const sessionId = normalizeSessionId(input.session_id);
    const decision = {
      decision_id: input.decision_id || `decision_${crypto.randomUUID()}`,
      session_id: sessionId,
      source_turn_id: input.source_turn_id || null,
      source_task_id: input.source_task_id || null,
      telegram_prompt_message_id: input.telegram_prompt_message_id ?? null,
      kind: input.kind,
      subject_ref: input.subject_ref || null,
      // Hash of exactly what a yes would send, taken when the question is
      // asked; the send gate refuses a yes whose draft no longer matches it.
      content_hash: input.content_hash || null,
      asked_at: now(),
      allowed_responses: (input.allowed_responses || ['yes', 'no']).map((value) =>
        String(value).trim().toLowerCase(),
      ),
    };
    append(sessionId, 'decision_opened', { decision_id: decision.decision_id, decision });
    return decision;
  }

  // A decision as asked. Rows written before asked_at existed fall back to the
  // time the question was opened.
  function openedDecision(event) {
    return { ...event.decision, asked_at: event.decision.asked_at || event.ts };
  }

  // Everything the ledger knows about one decision: as asked, as answered (the
  // FIRST answer wins, an answered decision never changes its mind), and as
  // spent. `state` is derived from those facts and the clock.
  function projectDecision(events, decisionId, nowMs) {
    const openedEvent = events.find(
      (event) => event.type === 'decision_opened' && event.decision_id === decisionId,
    );
    if (!openedEvent) return null;
    const resolved = events.find(
      (event) => event.type === 'decision_resolved' && event.decision_id === decisionId,
    );
    const consumed = events.find(
      (event) => event.type === 'decision_consumed' && event.decision_id === decisionId,
    );
    const cancelled = events.find(
      (event) => event.type === 'decision_cancelled' && event.decision_id === decisionId,
    );
    const projected = {
      ...openedDecision(openedEvent),
      decision_id: decisionId,
      ...(resolved
        ? { answer: resolved.answer, raw_answer: resolved.raw_answer ?? null, resolved_at: resolved.ts }
        : {}),
      ...(consumed
        ? { consumed_at: consumed.ts, consumed_invocation_key: consumed.invocation_key || null }
        : {}),
      ...(cancelled
        ? {
            cancelled_at: cancelled.ts,
            cancellation_reason: cancelled.reason,
            cancelled_by_turn_id: cancelled.cancelled_by_turn_id || null,
          }
        : {}),
    };
    return { ...projected, state: decisionState(projected, nowMs) };
  }

  function resolvePendingDecision({ session_id, text, reply_to_message_id = null }) {
    const sessionId = normalizeSessionId(session_id);
    const rawAnswer = String(text || '').trim();
    const answer = rawAnswer.toLowerCase();
    // Read and append under one lock so two replies cannot both answer one question.
    return withSessionLock(sessionId, (id) => {
      const events = readEvents(id);
      const nowMs = clockMs();
      const resolved = new Set(
        events
          .filter((event) => ['decision_resolved', 'decision_cancelled'].includes(event.type))
          .map((event) => event.decision_id),
      );
      let candidates = events
        .filter((event) => event.type === 'decision_opened' && !resolved.has(event.decision_id))
        .map((event) => {
          const binding = [...events]
            .reverse()
            .find(
              (candidate) =>
                candidate.type === 'decision_prompt_bound' &&
                candidate.decision_id === event.decision_id,
            );
          return binding
            ? { ...openedDecision(event), telegram_prompt_message_id: binding.telegram_prompt_message_id }
            : openedDecision(event);
        })
        .filter((decision) => decision.allowed_responses.includes(answer));
      if (reply_to_message_id != null) {
        candidates = candidates.filter(
          (decision) =>
            String(decision.telegram_prompt_message_id) === String(reply_to_message_id),
        );
      }
      // A question nobody answered in time is expired, not still waiting.
      const live = candidates.filter((decision) => decisionState(decision, nowMs) === 'open');
      let refusal = live.length < candidates.length ? 'decision_expired' : null;
      candidates = live;
      if (reply_to_message_id == null) {
        // A bare yes names no prompt, so only a recent question can be what it answers.
        const recent = candidates.filter(
          (decision) => nowMs - Date.parse(decision.asked_at) <= BARE_REPLY_WINDOW_MS,
        );
        if (recent.length < candidates.length) refusal = refusal || 'stale_pending_decision';
        candidates = recent;
      }
      if (candidates.length === 0) return { ok: false, reason: refusal || 'no_compatible_pending_decision' };
      if (candidates.length > 1) return { ok: false, reason: 'ambiguous_pending_decision' };
      const decision = candidates[0];
      DECISION_MACHINE.assertTransition('open', answer === 'yes' ? 'yes' : 'no');
      appendUnlocked(id, 'decision_resolved', {
        decision_id: decision.decision_id,
        answer,
        // The word as typed: a purchase needs the exact capital YES.
        raw_answer: rawAnswer,
        subject_ref: decision.subject_ref,
        kind: decision.kind,
      });
      return { ok: true, decision_id: decision.decision_id, answer, decision };
    });
  }

  // The owner's pre-approval (2026-11-25): the host, not a reply, answers an open
  // purchase question for a cart under $300 at a store the owner's own message
  // named (purchase-ledger preapproval). Spent once, like a YES.
  function preapprovePurchaseDecision({ session_id, decision_id }) {
    const sessionId = normalizeSessionId(session_id);
    return withSessionLock(sessionId, (id) => {
      const decision = projectDecision(readEvents(id), String(decision_id || ''), clockMs());
      if (!decision || decision.kind !== PURCHASE_DECISION_KIND || decision.state !== 'open') {
        return { ok: false, reason: 'not_an_open_purchase_question' };
      }
      DECISION_MACHINE.assertTransition('open', 'yes');
      appendUnlocked(id, 'decision_resolved', {
        decision_id: decision.decision_id,
        answer: 'yes',
        raw_answer: PURCHASE_PREAPPROVED_ANSWER,
        subject_ref: decision.subject_ref,
        kind: decision.kind,
      });
      return { ok: true, decision_id: decision.decision_id };
    });
  }

  // Cancel one globally unique broker decision by id. The owner can withdraw
  // either an unanswered question or an unspent yes; a consumed decision is an
  // immutable record that the outward action may already have happened.
  function cancelDecision({ decision_id, reason, cancelled_by_turn_id = null }) {
    const wanted = String(decision_id || '').trim();
    const why = String(reason || '').trim();
    if (!wanted) return { ok: false, reason: 'decision_id_required' };
    if (!why) return { ok: false, reason: 'cancellation_reason_required' };
    const sessions = listSessionIds().filter((sessionId) =>
      readEvents(sessionId).some(
        (event) => event.type === 'decision_opened' && event.decision_id === wanted,
      ),
    );
    if (sessions.length === 0) return { ok: false, reason: 'decision_not_found' };
    if (sessions.length > 1) return { ok: false, reason: 'ambiguous_decision_id' };
    try {
      return withSessionLock(sessions[0], (id) => {
        const before = projectDecision(readEvents(id), wanted, clockMs());
        if (before.state === 'cancelled') {
          return { ok: true, already_cancelled: true, before_state: 'cancelled', decision: before };
        }
        if (before.state === 'consumed') {
          return { ok: false, reason: 'decision_already_consumed', before_state: before.state };
        }
        if (!['open', 'yes', 'expired'].includes(before.state)) {
          return { ok: false, reason: 'decision_not_cancellable', before_state: before.state };
        }
        // Expiry is a clock-derived terminal projection rather than a ledger
        // event. A later explicit owner cancellation may still tombstone it.
        if (before.state !== 'expired') DECISION_MACHINE.assertTransition(before.state, 'cancelled');
        appendUnlocked(id, 'decision_cancelled', {
          decision_id: wanted,
          reason: why,
          cancelled_by_turn_id,
          subject_ref: before.subject_ref,
          kind: before.kind,
        });
        return {
          ok: true,
          before_state: before.state,
          decision: projectDecision(readEvents(id), wanted, clockMs()),
        };
      });
    } catch (error) {
      if (error?.code === 'SESSION_WRITER_BUSY') return { ok: false, reason: 'decision_store_busy' };
      throw error;
    }
  }

  // Every decision in one session, as it stands now, oldest first.
  function listDecisions(sessionId, { nowMs = clockMs() } = {}) {
    const events = readEvents(normalizeSessionId(sessionId));
    return events
      .filter((event) => event.type === 'decision_opened')
      .map((event) => projectDecision(events, event.decision_id, nowMs));
  }

  // Looks up one answered decision in ONE session. There is no cross-session
  // search: a yes given in one conversation must never authorize a send from
  // another. Without a sessionId nothing is found.
  function findResolvedDecision(decisionId, { sessionId = null, nowMs = clockMs() } = {}) {
    const wanted = String(decisionId || '');
    if (!wanted || !sessionId) return null;
    const decision = projectDecision(readEvents(normalizeSessionId(sessionId)), wanted, nowMs);
    return decision && decision.answer ? decision : null;
  }

  // Spend a yes. Under the session lock it re-checks everything the gate
  // checked (kind, draft, unexpired, unspent, content hash) and appends
  // decision_consumed, so of two racing sends exactly one gets the yes. The
  // broker calls this BEFORE sending and the yes stays spent if the send then
  // fails: a message that may have left must never go out again on an old yes.
  function consumeDecision(
    decisionId,
    { sessionId, subjectRef, contentHash, invocationKey = null, turnId = null } = {},
  ) {
    const wanted = String(decisionId || '');
    if (!wanted || !sessionId) return { ok: false, reason: 'decision_not_found' };
    try {
      return withSessionLock(sessionId, (id) => {
        const nowMs = clockMs();
        const decision = projectDecision(readEvents(id), wanted, nowMs);
        if (!decision || !decision.answer) return { ok: false, reason: 'decision_not_found' };
        const verdict =
          decision.kind === PURCHASE_DECISION_KIND
            ? evaluatePurchaseDecision(decision, {
                purchaseId: subjectRef,
                contentHash,
                nowMs,
                invocationKey,
                consuming: true,
              })
            : evaluateSendDecision(decision, {
                draftId: subjectRef,
                contentHash,
                nowMs,
                invocationKey,
                consuming: true,
              });
        if (!verdict.ok) return { ok: false, reason: verdict.reason };
        DECISION_MACHINE.assertTransition(decision.state, 'consumed');
        appendUnlocked(id, 'decision_consumed', {
          decision_id: wanted,
          subject_ref: decision.subject_ref,
          content_hash: decision.content_hash,
          invocation_key: invocationKey,
          turn_id: turnId,
        });
        return { ok: true };
      });
    } catch (error) {
      // Another process holds the ledger. The store never waits (the event loop
      // must not block); the caller may retry, and until it does the yes is unspent.
      if (error?.code === 'SESSION_WRITER_BUSY') return { ok: false, reason: 'decision_store_busy' };
      throw error;
    }
  }

  function retryDelayMs(attempt) {
    return [2_000, 8_000, 30_000][Number(attempt) - 1] ?? null;
  }

  function recordChannelRecovered(sessionId, recovery) {
    return append(sessionId, 'channel_recovered', { recovery: recovery || {} });
  }

  function claimRecoverySend(turnId) {
    const sessionId = requireTurn(turnId);
    return withSessionLock(sessionId, (id) => {
      const events = readEvents(id);
      const uncertainIndex = events.findLastIndex(
        (event) => event.type === 'egress_uncertain' && event.turn_id === turnId,
      );
      if (uncertainIndex < 0) return { ok: false, reason: 'turn_not_uncertain' };
      if (
        events.some(
          (event, index) =>
            index > uncertainIndex && event.type === 'egress_recovery_claimed' && event.turn_id === turnId,
        )
      ) {
        return { ok: false, reason: 'recovery_already_claimed' };
      }
      const recovered = events.some(
        (event, index) => index > uncertainIndex && event.type === 'channel_recovered',
      );
      if (!recovered) return { ok: false, reason: 'channel_not_recovered' };
      const event = appendUnlocked(id, 'egress_recovery_claimed', {
        turn_id: turnId,
        recovery_key: `telegram-recovery:${turnId}`,
      });
      return { ok: true, recovery_key: event.recovery_key };
    });
  }

  function recordRecoveryFailure(turnId, failure) {
    const sessionId = requireTurn(turnId);
    return append(sessionId, 'egress_recovery_failed', {
      turn_id: turnId,
      failure: {
        reason: String(failure?.reason || 'Chat recovery delivery failed'),
        uncertain: Boolean(failure?.uncertain),
      },
    });
  }

  function listRecoveryCandidates(sessionId) {
    const id = normalizeSessionId(sessionId);
    const events = readEvents(id);
    const turns = events.filter((event) => event.type === 'turn_received').map((event) => event.turn);
    return turns.flatMap((turn) => {
      const rows = events.filter((event) => event.turn_id === turn.turn_id);
      const uncertainAt = rows.findLastIndex((event) => event.type === 'egress_uncertain');
      if (uncertainAt < 0) return [];
      if (
        rows.some(
          (event, index) =>
            index > uncertainAt &&
            ['egress_delivered', 'egress_withheld', 'egress_recovery_claimed', 'egress_recovery_failed'].includes(
              event.type,
            ),
        )
      ) {
        return [];
      }
      const outcome = [...rows].reverse().find((event) => event.type === 'outcome_ready')?.outcome;
      return outcome ? [{ turn, outcome }] : [];
    });
  }

  function projectTurn(turnId) {
    const sessionId = requireTurn(turnId);
    const events = readEvents(sessionId).filter(
      (event) => event.turn_id === turnId || event.turn?.turn_id === turnId,
    );
    const turn = events.find((event) => event.type === 'turn_received')?.turn;
    const outcome = [...events].reverse().find((event) => event.type === 'outcome_ready')?.outcome;
    const egress = [...events].reverse().find((event) => event.type === 'egress_delivered')?.receipt;
    const uncertain = events.some((event) => event.type === 'egress_uncertain');
    const failed = events.some((event) => event.type === 'egress_failed');
    return {
      turn,
      state: egress && outcome ? outcome.state : uncertain ? 'delivery_uncertain' : failed ? 'delivery_failed' : outcome ? 'awaiting_egress' : 'received',
      outcome: outcome || null,
      egress: egress || null,
      events,
    };
  }

  // A "retry" reply re-runs a blocked turn: the one whose delivered message it
  // answers, else the turn just before it. Quiet blocked outcomes have no
  // Chat message id, so a stale reply target also falls back to the prior
  // turn while still requiring that prior turn to be blocked.
  function findBlockedTurnForRetry(sessionId, { reply_to_message_id = null, before_turn_id = null } = {}) {
    const events = readEvents(sessionId);
    let targetId = null;
    if (reply_to_message_id != null) {
      targetId = events.find(
        (event) =>
          event.type === 'egress_delivered' &&
          String(event.receipt?.message_id) === String(reply_to_message_id),
      )?.turn_id;
    }
    if (!targetId) {
      const turns = events.filter((event) => event.type === 'turn_received').map((event) => event.turn);
      const at = turns.findIndex((turn) => turn.turn_id === before_turn_id);
      targetId = at > 0 ? turns[at - 1].turn_id : null;
    }
    if (!targetId) return null;
    const projected = projectTurn(targetId);
    return projected.outcome?.state === 'blocked' ? projected.turn : null;
  }

  function listTurns(sessionId) {
    return readEvents(sessionId)
      .filter((event) => event.type === 'turn_received')
      .map((event) => event.turn);
  }

  function listSessionIds() {
    if (!fs.existsSync(sessionsRoot)) return [];
    return fs.readdirSync(sessionsRoot).flatMap((dir) => {
      const events = readJsonl(path.join(sessionsRoot, dir, 'events.jsonl'));
      return events[0]?.session_id ? [events[0].session_id] : [];
    });
  }

  function listPendingWork({ retryTerminalFailure = null } = {}) {
    return listSessionIds().flatMap((sessionId) => {
      const events = readEvents(sessionId);
      return events
        .filter((event) => event.type === 'turn_received')
        .map((event) => event.turn)
        .flatMap((turn) => {
          const rows = events.filter((event) => event.turn_id === turn.turn_id);
          if (rows.some((event) => ['egress_delivered', 'egress_withheld'].includes(event.type))) return [];
          const outcome = [...rows].reverse().find((event) => event.type === 'outcome_ready')?.outcome;
          if (!outcome) return [{ kind: 'execution', turn, outcome: null }];
          if (rows.some((event) => event.type === 'egress_uncertain')) return [];
          const redriveAt = rows.findLastIndex((event) => event.type === 'egress_redrive_started');
          const failures = rows.filter(
            (event, index) => index > redriveAt && event.type === 'egress_failed',
          );
          const attempts = failures
            .map((event) => Number(event.failure?.attempt || 0));
          const lastAttempt = attempts.length ? Math.max(...attempts) : 0;
          if (lastAttempt >= 4) {
            const lastFailure = failures.at(-1)?.failure || null;
            let retry = false;
            try {
              retry = Boolean(
                typeof retryTerminalFailure === 'function' &&
                  retryTerminalFailure({ turn, outcome, last_failure: lastFailure }),
              );
            } catch {
              retry = false;
            }
            if (!retry) return [];
            return [{
              kind: 'egress',
              turn,
              outcome,
              last_attempt: 0,
              redriven_from_attempt: lastAttempt,
            }];
          }
          return [{ kind: 'egress', turn, outcome, last_attempt: lastAttempt }];
        });
    });
  }

  return {
    claimForeground,
    claimRecoverySend,
    cancelDecision,
    consumeDecision,
    createPendingDecision,
    dataDir,
    findBlockedTurnForRetry,
    findResolvedDecision,
    getTurn,
    ledgerPath,
    listDecisions,
    listTurns,
    listRecoveryCandidates,
    listPendingWork,
    listSessionIds,
    nowMs: clockMs,
    projectTurn,
    readEvents,
    receiveTurn,
    recordChannelRecovered,
    recordChildTaskDetached,
    recordEgressWithheld,
    recordEgressDelivered,
    recordEgressFailure,
    recordEgressRedrive,
    recordOutcome,
    recordProgress,
    recordProgressEgress,
    recordRecoveryFailure,
    recordToolEvent,
    preapprovePurchaseDecision,
    resolvePendingDecision,
    retryDelayMs,
  };
}

module.exports = { createSessionStore, earlierAttemptTurnIds, retrySourceTurnId, stableHash };
