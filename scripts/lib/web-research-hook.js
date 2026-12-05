#!/usr/bin/env node
'use strict';

// A Claude Code tool hook, run by the CLI itself around its web tools. Two uses:
//
//   guard <run folder>   The web researcher (web-researcher.js). Before each search or
//                        page read it decides whether the step may run, and after each
//                        search it notes the addresses that came back. A page is read
//                        only at an address given with the question, returned by a
//                        search in this run, or on the approved list, and only on the
//                        public internet.
//   record <book file>   Amy's chat engine. After each of its own searches, the
//                        addresses that came back go into the session's address book,
//                        so a host door may open them later.
//
// The guard answers "deny" whenever it cannot decide, and it writes every decision to
// the run's log. The researcher compares that log with what the CLI says it did and
// throws the answer away if a step ran that the guard never saw.

const fs = require('fs');
const path = require('path');
const book = require('./web-address-book.js');

const WEB_TOOLS = Object.freeze(['WebSearch', 'WebFetch']);
const MAX_FOUND_PER_SEARCH = 60;

function eventsFile(runDir) {
  return path.join(runDir, 'events.jsonl');
}

function guardFile(runDir) {
  return path.join(runDir, 'guard.json');
}

function readRows(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}

// The addresses a search returned. Only the address field of a result row counts:
// the response also repeats the words that were searched for, and those were written
// by the model.
function searchResultAddresses(response) {
  let value = response;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  const found = new Set();
  const walk = (node, depth) => {
    if (node == null || depth > 6) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    for (const [key, inner] of Object.entries(node)) {
      if (key === 'url' && typeof inner === 'string' && book.addressKey(inner)) found.add(inner);
      else if (key !== 'query' && typeof inner === 'object') walk(inner, depth + 1);
    }
  };
  walk(value?.results, 0);
  return [...found].slice(0, MAX_FOUND_PER_SEARCH);
}

async function guard(event, runDir, { lookup, now = Date.now } = {}) {
  const file = eventsFile(runDir);
  const tool = String(event?.tool_name || '');
  const log = (row) => fs.appendFileSync(file, `${JSON.stringify({ at: new Date(now()).toISOString(), tool, ...row })}\n`);
  if (event?.hook_event_name === 'PostToolUse') {
    if (tool === 'WebSearch') log({ event: 'post', found: searchResultAddresses(event.tool_response) });
    return { decision: 'allow' };
  }
  const deny = (reason, extra = {}) => {
    log({ event: 'pre', ok: false, reason, ...extra });
    return { decision: 'deny', reason };
  };
  const config = JSON.parse(fs.readFileSync(guardFile(runDir), 'utf8'));
  const rows = readRows(file);
  const used = (name) => rows.filter((row) => row.event === 'pre' && row.ok && row.tool === name).length;
  if (!WEB_TOOLS.includes(tool)) return deny('This reader searches and reads public pages and does nothing else.');
  if (tool === 'WebSearch') {
    if (used('WebSearch') >= Number(config.max_searches)) return deny('This question has used its searches. Answer from what you have read.');
    log({ event: 'pre', ok: true });
    return { decision: 'allow' };
  }
  const url = String(event.tool_input?.url || '').trim();
  const shown = url.slice(0, 400);
  if (used('WebFetch') >= Number(config.max_pages)) return deny('This question has read its pages. Answer from what you have read.', { url: shown });
  const searched = new Set(
    rows.filter((row) => row.event === 'post').flatMap((row) => (row.found || []).map(book.addressKey)),
  );
  const why = book.whyAllowed(url, { owner: new Set(config.allowed || []), known: searched, sources: config.sources || [] });
  if (!why) {
    return deny(
      'That address was not given with the question, returned by a search in this run, or on the approved public sources, so it is not opened. Search for the page by its title instead.',
      { url: shown },
    );
  }
  try {
    await require('./public-web-reader.js').assertPublicUrl(url, lookup ? { lookup } : {});
  } catch (error) {
    return deny(`That address is not opened: ${String(error.message || error).slice(0, 160)}.`, { url: shown });
  }
  log({ event: 'pre', ok: true, url: shown, why });
  return { decision: 'allow' };
}

function recordSearch(event, bookPath, { now = Date.now } = {}) {
  if (event?.hook_event_name !== 'PostToolUse' || event.tool_name !== 'WebSearch') return 0;
  return book.record(bookPath, { source: 'chat-search', addresses: searchResultAddresses(event.tool_response), now });
}

// The command line the CLI runs for a hook. Paths are host paths made by this code;
// one that could break out of its quotes is refused rather than escaped.
function hookCommand(mode, target, { node = process.execPath, script = __filename } = {}) {
  const quoted = (value) => {
    const text = String(value || '').replace(/\\/g, '/');
    if (!text || /["'$`!%\n\r]/.test(text)) throw new Error('a hook path holds a character that cannot be quoted');
    return `"${text}"`;
  };
  return `${quoted(node)} ${quoted(script)} ${mode} ${quoted(target)}`;
}

function guardSettings(runDir, deps) {
  const entry = [{ matcher: WEB_TOOLS.join('|'), hooks: [{ type: 'command', command: hookCommand('guard', runDir, deps), timeout: 45 }] }];
  return { hooks: { PreToolUse: entry, PostToolUse: entry } };
}

function recordSettings(bookPath, deps) {
  return {
    hooks: {
      PostToolUse: [{ matcher: 'WebSearch', hooks: [{ type: 'command', command: hookCommand('record', bookPath, deps), timeout: 20 }] }],
    },
  };
}

function denial(reason) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
}

async function main(argv = process.argv.slice(2), { stdin = process.stdin, stdout = process.stdout } = {}) {
  const [mode, target] = argv;
  let raw = '';
  for await (const chunk of stdin) raw += chunk;
  let event = null;
  try {
    event = JSON.parse(raw);
  } catch {
    event = null;
  }
  if (mode === 'record') {
    try {
      recordSearch(event, target);
    } catch {
      // A search that is not recorded only means a later door will not open its results.
    }
    return;
  }
  // Anything but a clear "allow" stops the step. After a tool has run there is nothing
  // left to stop, and the denial is ignored.
  let verdict = { decision: 'deny', reason: 'The reader could not check that step, so it did not run.' };
  if (mode === 'guard' && target && event) {
    try {
      verdict = await guard(event, target);
    } catch {
      // Keep the denial.
    }
  }
  if (verdict.decision !== 'allow') stdout.write(denial(verdict.reason));
}

if (require.main === module) {
  main().catch(() => {
    process.stdout.write(denial('The reader could not check that step, so it did not run.'));
  });
}

module.exports = {
  WEB_TOOLS,
  eventsFile,
  guard,
  guardFile,
  guardSettings,
  hookCommand,
  main,
  readRows,
  recordSearch,
  recordSettings,
  searchResultAddresses,
};
