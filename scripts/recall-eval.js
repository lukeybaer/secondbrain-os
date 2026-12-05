#!/usr/bin/env node
'use strict';
/**
 * Recall test set (recall fix 6, owner decision: the recall questions become
 * a landing gate). Asks every question in the private question file against
 * the live archive on EC2, read-only, the way the door asks (askAmy at the
 * production budget): once through the recall engine in this checkout, once
 * through the live engine. A question passes when one of its records sits
 * within its rank (10 unless the question says). A land fails when this
 * checkout misses a question the live engine answers; a question both miss,
 * or one only this checkout answers, is reported and never blocks.
 *
 * The questions name the owner's own records, so they stay out of the repo (it has
 * a public mirror): <data dir>/recall-eval/questions.json. The output holds
 * ranks, modes and times only, never record text. The checkout's engine is
 * sent over ssh as source and run from memory: nothing is written on EC2.
 *
 *   node scripts/recall-eval.js              this checkout against live
 *   node scripts/recall-eval.js --live       the live engine alone (after a deploy or a re-index)
 *   node scripts/recall-eval.js --only a,b   the named questions
 *   node scripts/recall-eval.js --json       one JSON line per question, then the summary
 *
 * Question file: {"questions": [{"id", "ask", "asked_at": the ISO time it was
 * asked ("tonight" means that night), "records": [text in the record's raw
 * path, provenance or URL], "dates": [the record's time: epoch seconds or a
 * date string], "within": 10, "kind": "first_hand" | "session" | "label"}]}
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
// The query engine: a change to any of these runs the set at land. An index
// change (what the indexer writes) shows only after its deploy: --live then.
const ENGINE_FILES = [
  'scripts/recall-reader.py',
  'scripts/life-archive-fast-search.py',
  'scripts/lib/recall-door.js',
  'scripts/lib/unified-knowledge-search.js',
  'scripts/lib/recall-when.js',
];
const DEFAULT_WITHIN = 10;
const REMOTE_MS = 20 * 60 * 1000;

function dataDir(env = process.env) {
  if (env.SECONDBRAIN_DATA_DIR) return path.resolve(env.SECONDBRAIN_DATA_DIR);
  const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'secondbrain', 'data');
}

function questionFile(env = process.env) {
  return env.RECALL_EVAL_QUESTIONS || path.join(dataDir(env), 'recall-eval', 'questions.json');
}

function toMs(value) {
  return typeof value === 'number' ? value * 1000 : Date.parse(String(value || ''));
}

/** The question file's questions, checked: each needs an id, the words, when it was asked, and a record. */
function readQuestions(text) {
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : parsed && parsed.questions;
  if (!Array.isArray(list) || !list.length) throw new Error('the question file holds no questions');
  const seen = new Set();
  return list.map((raw, index) => {
    const id = String((raw && raw.id) || '').trim();
    const ask = String((raw && raw.ask) || '').trim();
    const askedAt = Date.parse(String((raw && raw.asked_at) || ''));
    if (!id || !ask || !Number.isFinite(askedAt)) {
      throw new Error(`question ${index + 1} needs an id, an ask and an asked_at time`);
    }
    if (seen.has(id)) throw new Error(`question id ${id} appears twice`);
    seen.add(id);
    const records = (raw.records || []).map(String).filter(Boolean);
    const dates = (raw.dates || []).map(toMs).filter(Number.isFinite);
    if (!records.length && !dates.length) throw new Error(`question ${id} names no record`);
    const within = Number(raw.within) > 0 ? Math.floor(Number(raw.within)) : DEFAULT_WITHIN;
    return { id, ask, asked_at_ms: askedAt, records, dates, within, kind: String(raw.kind || 'first_hand') };
  });
}

const passes = (row, question) => Boolean(row && !row.error && row.rank && row.rank <= question.within);

/**
 * Each question's two runs, judged. A new failure is a question the live
 * engine answers within its rank and this checkout does not (an error
 * counts as a miss). Returns { blocked, newFailures, fixed, bothMiss, worse,
 * passed: {live, cand}, total }.
 */
function judge(questions, results) {
  const out = { newFailures: [], fixed: [], bothMiss: [], worse: [], passed: { live: 0, cand: 0 }, total: questions.length };
  for (const question of questions) {
    const runs = results[question.id] || {};
    const live = passes(runs.live, question);
    const cand = runs.cand ? passes(runs.cand, question) : null;
    if (live) out.passed.live += 1;
    if (cand) out.passed.cand += 1;
    if (cand === null) continue;
    if (live && !cand) out.newFailures.push(question.id);
    else if (!live && cand) out.fixed.push(question.id);
    else if (!live && !cand) out.bothMiss.push(question.id);
    else if (runs.cand.rank > runs.live.rank) out.worse.push(`${question.id} ${runs.live.rank}->${runs.cand.rank}`);
  }
  out.blocked = out.newFailures.length > 0;
  return out;
}

// Runs on EC2 (node, fed over ssh stdin after `const PAYLOAD = ...`). The
// checkout's modules load from PAYLOAD under their live paths, so a module
// they require that is not in the payload is the live one.
const DRIVER = String.raw`
'use strict';
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { spawnSync } = require('child_process');
const ROOT = '/opt/secondbrain';
const DB = ROOT + '/data/life-archive/life-archive.db';
const SESSION_DB = ROOT + '/data/session-fts.sqlite';
const PY = fs.existsSync('/usr/local/bin/python3') ? '/usr/local/bin/python3' : 'python3';
const PY_DRIVER = [
  'import json, sys, types',
  'data = json.loads(sys.stdin.read())',
  'def from_src(name, path, src):',
  '    mod = types.ModuleType(name)',
  '    mod.__file__ = path',
  '    sys.modules[name] = mod',
  '    exec(compile(src, path, "exec"), mod.__dict__)',
  '    return mod',
  'fast = from_src("eval_fast_search", "/opt/secondbrain/scripts/life-archive-fast-search.py", data["src"]["scripts/life-archive-fast-search.py"])',
  'reader = from_src("eval_recall_reader", "/opt/secondbrain/scripts/recall-reader.py", data["src"]["scripts/recall-reader.py"])',
  'reader.FAST = fast',
  'sys.stdout.write(reader.reply_to(json.dumps(data["req"])) + "\\n")',
].join('\n');

function fromSource(sources) {
  const loaded = {};
  return function load(rel) {
    if (loaded[rel]) return loaded[rel].exports;
    const filename = path.join(ROOT, rel);
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    loaded[rel] = mod;
    const base = mod.require.bind(mod);
    mod.require = (id) => {
      if (id.startsWith('.')) {
        let target = path.relative(ROOT, path.resolve(path.dirname(filename), id)).split(path.sep).join('/');
        if (!target.endsWith('.js')) target += '.js';
        if (sources[target] != null) return load(target);
      }
      return base(id);
    };
    mod._compile(sources[rel], filename);
    return mod.exports;
  };
}

function engine(side) {
  return (request) => {
    const live = side === 'live';
    const run = spawnSync(PY, live ? [ROOT + '/scripts/recall-reader.py'] : ['-c', PY_DRIVER], {
      input: JSON.stringify(live ? request : { req: request, src: PAYLOAD.src }),
      encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: request.budget_ms + 8000,
    });
    const line = String(run.stdout || '').trim().split(/\r?\n/).pop();
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error(String(run.stderr || (run.error && run.error.message) || 'no reply').slice(-300));
    }
  };
}

const doors = { live: require(ROOT + '/scripts/lib/recall-door.js') };
if (PAYLOAD.sides.includes('cand')) doors.cand = fromSource(PAYLOAD.src)('scripts/lib/recall-door.js');
const hay = (m) => [m.raw_path, m.original_provenance, m.url, m.session_id].filter(Boolean).join(' ');
function rankOf(question, matches) {
  const index = matches.findIndex((m) => {
    if (question.records.some((text) => hay(m).includes(text))) return true;
    const at = Date.parse(m.date || '');
    return question.dates.some((ms) => Math.abs(ms - at) < 1500);
  });
  return index + 1;
}

(async () => {
  let turn = 0;
  for (const question of PAYLOAD.questions) {
    const order = turn++ % 2 ? [...PAYLOAD.sides].reverse() : PAYLOAD.sides;
    for (const side of order) {
      const started = Date.now();
      const row = { id: question.id, side };
      try {
        const result = await doors[side].askAmy({ query: question.ask, limit: 10 }, {
          root: ROOT, lifeArchiveDbs: [DB], sessionFtsDb: SESSION_DB, now: question.asked_at_ms,
          engine: engine(side), labelOtter: false, labelQuo: false,
        });
        const matches = result.matches || [];
        row.rank = rankOf(question, matches);
        row.mode = result.match_mode;
        row.timed_out = (result.coverage && result.coverage.timed_out) || [];
        row.kinds =matches.map((m) => (m.source_type === 'session' ? 'S' : m.source_type === 'passage' ? 'P' : 'F')).join('');
      } catch (error) {
        row.error = String((error && error.message) || error).slice(0, 300);
      }
      row.ms = Date.now() - started;
      process.stdout.write('ROW ' + JSON.stringify(row) + '\n');
    }
  }
})().catch((error) => {
  process.stdout.write('FATAL ' + JSON.stringify(String((error && error.stack) || error).slice(0, 600)) + '\n');
});
`;

/** Runs the questions on EC2. Returns { ok, results: {id: {live, cand}}, error }. */
function runRemote(questions, { sides, root = ROOT, env = process.env } = {}) {
  const src = {};
  if (sides.includes('cand')) {
    for (const rel of ENGINE_FILES) src[rel] = fs.readFileSync(path.join(root, rel), 'utf8');
  }
  const payload = { sides, questions, src };
  const host = env.SB_EC2_SSH || 'ec2-user@your-ec2-host';
  const key = env.SB_EC2_KEY || path.join(os.homedir(), '.ssh', 'sb-key.pem');
  const node = env.SB_EC2_NODE || 'node';
  const run = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-i', key, host, `cd /tmp && ${node} -`], {
    input: `const PAYLOAD = ${JSON.stringify(payload)};\n${DRIVER}`,
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: REMOTE_MS, windowsHide: true,
  });
  const results = {};
  let fatal = null;
  for (const line of String(run.stdout || '').split(/\r?\n/)) {
    if (line.startsWith('ROW ')) {
      const row = JSON.parse(line.slice(4));
      (results[row.id] = results[row.id] || {})[row.side] = row;
    } else if (line.startsWith('FATAL ')) {
      fatal = JSON.parse(line.slice(6));
    }
  }
  const complete = questions.every((q) => sides.every((side) => results[q.id] && results[q.id][side]));
  if (fatal || !complete) {
    const why = fatal || (run.error && run.error.message) || String(run.stderr || '').trim().split(/\r?\n/).pop() || `ssh exit ${run.status}`;
    return { ok: false, results, error: String(why).slice(0, 400) };
  }
  return { ok: true, results };
}

/**
 * Both engines asked, then judged. A store that runs out of time answers
 * differently from run to run (2026-11-22: a question at the 6s budget on both
 * sides flipped between runs), so each new miss is asked once more and stays
 * a new miss only when it repeats. Returns { ok, results, verdict, error }.
 */
function compare(questions, { root = ROOT, env = process.env, run = runRemote } = {}) {
  const first = run(questions, { sides: ['live', 'cand'], root, env });
  if (!first.ok) return first;
  const verdict = judge(questions, first.results);
  if (!verdict.newFailures.length) return { ...first, verdict };
  const again = questions.filter((question) => verdict.newFailures.includes(question.id));
  const second = run(again, { sides: ['live', 'cand'], root, env });
  // A retry that cannot run clears nothing: the miss stands as seen.
  const repeated = second.ok ? judge(again, second.results).newFailures : verdict.newFailures;
  verdict.flaky = verdict.newFailures.filter((id) => !repeated.includes(id));
  verdict.newFailures = repeated;
  verdict.blocked = repeated.length > 0;
  if (!second.ok) verdict.retryError = second.error;
  return { ...first, verdict };
}

function summaryLine(verdict, live) {
  if (live) return `${verdict.passed.live} of ${verdict.total} questions answered within their rank by the live engine`;
  const parts = [`${verdict.passed.cand} of ${verdict.total} answered by this checkout, ${verdict.passed.live} by live`];
  if (verdict.newFailures.length) parts.push(`NEW MISSES (asked twice): ${verdict.newFailures.join(', ')}`);
  if (verdict.flaky && verdict.flaky.length) parts.push(`missed once, answered when asked again: ${verdict.flaky.join(', ')}`);
  if (verdict.retryError) parts.push(`the second asking could not run: ${verdict.retryError}`);
  if (verdict.fixed.length) parts.push(`newly answered: ${verdict.fixed.join(', ')}`);
  if (verdict.worse.length) parts.push(`ranked lower: ${verdict.worse.join(', ')}`);
  return parts.join('; ');
}

/** True when a land's changed files touch the query engine. */
function touchesEngine(files) {
  return (files || []).some((file) => ENGINE_FILES.includes(String(file).replace(/\\/g, '/')));
}

/**
 * The land gate. Returns { state: 'passed' | 'blocked' | 'not_run', summary }.
 * Without the PC question file or EC2 it cannot run: it says so and the land
 * goes on (the unit tests still gate).
 */
function gate({ root = ROOT, env = process.env } = {}) {
  const file = questionFile(env);
  let questions;
  try {
    questions = readQuestions(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { state: 'not_run', summary: `NOT RUN: ${file}: ${String(error.message).slice(0, 200)}` };
  }
  const remote = compare(questions, { root, env });
  if (!remote.ok) return { state: 'not_run', summary: `NOT RUN: ${remote.error}` };
  const { verdict } = remote;
  return { state: verdict.blocked ? 'blocked' : 'passed', summary: summaryLine(verdict, false), verdict };
}

function main(argv = process.argv.slice(2), env = process.env) {
  const live = argv.includes('--live');
  const json = argv.includes('--json');
  const onlyAt = argv.indexOf('--only');
  const only = onlyAt >= 0 ? new Set(String(argv[onlyAt + 1] || '').split(',').filter(Boolean)) : null;
  const file = questionFile(env);
  let questions = readQuestions(fs.readFileSync(file, 'utf8'));
  if (only) questions = questions.filter((q) => only.has(q.id));
  const remote = live ? runRemote(questions, { sides: ['live'], env }) : compare(questions, { env });
  for (const question of questions) {
    const runs = remote.results[question.id] || {};
    if (json) {
      process.stdout.write(`${JSON.stringify({ id: question.id, kind: question.kind, within: question.within, ...runs })}\n`);
      continue;
    }
    const late = (row) => (row.timed_out && row.timed_out.length ? ` (timed out: ${row.timed_out.join(', ')})` : '');
    const cell = (row) => (!row ? '-' : row.error ? 'error' : `${row.rank || 'miss'} ${row.mode || ''} ${row.ms}ms${late(row)}`);
    const line = [question.id.padEnd(18), `live ${cell(runs.live)}`];
    if (!live) line.push(`checkout ${cell(runs.cand)}`);
    process.stdout.write(`${line.join('  ')}\n`);
  }
  if (!remote.ok) {
    process.stdout.write(`recall test set NOT RUN to the end: ${remote.error}\n`);
    return 2;
  }
  const verdict = remote.verdict || judge(questions, remote.results);
  process.stdout.write(`${json ? JSON.stringify({ summary: verdict }) : `recall test set: ${summaryLine(verdict, live)}`}\n`);
  return !live && verdict.blocked ? 1 : 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { ENGINE_FILES, readQuestions, judge, compare, touchesEngine, gate, questionFile };
