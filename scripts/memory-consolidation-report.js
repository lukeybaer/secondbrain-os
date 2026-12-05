#!/usr/bin/env node
// memory-consolidation-report.js
//
// Renders the weekly memory consolidation pass into (1) a human HTML report
// under dev-plans/ with the applied actions, pending proposals, and OPEN
// QUESTIONS for the owner on ambiguous clusters, and (2) a machine state receipt
// (data/agent/memory-consolidation-state.json) that the MEMORY HYGIENE
// briefing card reads: last run time, report link, question count.
//
// Inputs:
//   clusters.json       from scripts/memory-consolidation-scan.js
//   adjudications.json  written by the consolidation session (LLM pass), one
//                       entry per cluster: verdict merge|supersede|
//                       keep_distinct|ambiguous, rationale, action, applied,
//                       question (ambiguous only).
//
// Design: dev-plans/memory-hygiene-tooling-audit-2026-07-18.html, plan step 5.
// The report never deletes anything itself; it documents what the pass did
// and asks where the pass could not decide.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { buildRecords, serializeRecords } = require('./build-dev-plans-records.js');
const { REVIEW_DIMENSIONS } = require('./memory-consolidation-scan.js');
const { reviewManifestSha256 } = require('./lib/memory-consolidation-evidence.js');
const { corpusSnapshot, corpusCeiling } = require('./lib/memory-hygiene-audit.js');
const {
  classifyApplied,
  computeMergeBudget,
  isSpecificRefusal,
  escalateRepeats,
} = require('./lib/memory-hygiene-ledger.js');
const { requireNoTemplatedJudgments } = require('./lib/memory-consolidation-template-guard.js');
const { growthBaselineCorpus, requireTier1Structure } = require('./lib/memory-consolidation-tier1-hold.js');

const { evaluateGravityChange } = require('./lib/gravity-semantic-gate.js');

const REPO = path.resolve(__dirname, '..');

const memoryRel = (f) => {
  const rel = String(f || '').replace(/\\/g, '/');
  return rel.includes('/') ? rel : `memory/${rel}`;
};

// A merge the land gate must refuse is held, not landed (owner decision). One that edits a
// Gravity law authority with no same-day principal approval, or a file outside this job's
// output roots (config/state-ownership.json), gets its files put back, its diff kept in the
// receipt, and a proposal card for the owner, so the rest of the run lands on schedule. On
// 2026-11-28 two such merges stranded all nine.
function holdForOwner(applied, { repoRoot, now = new Date(), previousHeld = [] }) {
  const git = (args) =>
    require('child_process').spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 32 << 20 });
  const ownership = require('./lib/scheduled-write-ownership.js');
  const roots = ownership.gitOutputRootsForJob({
    skillName: 'memory-consolidation',
    registry: ownership.loadStateOwnership({ repoRoot: REPO }),
    fallback: ['memory'],
  });
  const inContract = (f) => roots.some((root) => f === root || f.startsWith(`${root}/`));
  const reasons = new Map();
  for (const a of applied) {
    const files = (a.files || []).map(memoryRel);
    const outside = files.filter((f) => !inContract(f));
    const gate = evaluateGravityChange({ root: repoRoot, changedFiles: files, now });
    if (outside.length) reasons.set(a, `edits outside the consolidation's output roots: ${outside.join(', ')}`);
    else if (gate.classification === 'semantic' && !gate.ok) {
      reasons.set(a, `edits a Gravity law authority with no same-day approval: ${gate.semanticFiles.join(', ')}`);
    }
  }
  // Putting a held merge's files back would undo any other merge that shares a file.
  for (let grew = true; grew; ) {
    grew = false;
    const heldFiles = new Set([...reasons.keys()].flatMap((a) => (a.files || []).map(memoryRel)));
    for (const a of applied) {
      if (!reasons.has(a) && (a.files || []).map(memoryRel).some((f) => heldFiles.has(f))) {
        reasons.set(a, 'shares a file with a held merge');
        grew = true;
      }
    }
  }
  const prior = new Map(previousHeld.map((h) => [h.id, h]));
  const held = [];
  for (const [a, reason] of reasons) {
    const files = (a.files || []).map(memoryRel);
    const names = new Set(files.map((f) => path.basename(f)));
    const created = String(git(['status', '--porcelain', '--untracked-files=all', '--', 'memory/archive']).stdout || '')
      .split('\n')
      .filter((line) => line.startsWith('?? '))
      .map((line) => line.slice(3).trim())
      .filter((f) => names.has(path.basename(f).replace(/^\d{4}-\d{2}-\d{2}_/, '')));
    const id = a.cluster_id || a.id || '';
    const patch = String(git(['diff', 'HEAD', '--', ...files]).stdout || '') || prior.get(id)?.patch || '';
    for (const f of files) {
      if (git(['cat-file', '-e', `HEAD:${f}`]).status === 0) git(['checkout', 'HEAD', '--', f]);
      else fs.rmSync(path.join(repoRoot, f), { force: true });
    }
    for (const f of created) fs.rmSync(path.join(repoRoot, f), { force: true });
    held.push({
      id,
      verdict: a.verdict || '',
      summary: a.action || a.rationale || '',
      files,
      reason,
      created: created.length ? created : prior.get(id)?.created || [],
      patch,
      way_out: 'The owner approves, then git apply the patch and copy each archived file from its original',
      adjudication: { ...a, applied: false, action: `held for the owner (${reason}): ${a.action || a.rationale || ''}` },
    });
  }
  return { kept: applied.filter((a) => !reasons.has(a)), held };
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// The card's literal freshness boolean: did the pass run within `hours`?
function isFresh(lastRunIso, now, hours) {
  if (!lastRunIso) return false;
  const t = Date.parse(lastRunIso);
  if (!Number.isFinite(t)) return false;
  return now.getTime() - t <= hours * 3600 * 1000;
}

function bucketize(adjudications) {
  const applied = [];
  const proposed = [];
  const questions = [];
  const distinct = [];
  const edgeOnly = [];
  let qSeq = 0;
  for (const a of adjudications) {
    if (a.verdict === 'ambiguous') {
      qSeq += 1;
      questions.push({ id: `q-${String(qSeq).padStart(3, '0')}`, ...a });
    } else if (a.verdict === 'merge' || a.verdict === 'supersede') {
      (a.applied ? applied : proposed).push(a);
    } else if (a.reviewed === 'edges_only') {
      // Broad theme clusters where only the strongest edges were read.
      // Counting unread members as "reviewed and kept distinct" would
      // overstate coverage (Codex peer review 2b449a3f9b52, high finding).
      edgeOnly.push(a);
    } else {
      distinct.push(a);
    }
  }
  return { applied, proposed, questions, distinct, edgeOnly };
}

function fileList(files) {
  return (files || [])
    .map((f) => {
      const rel = String(f || '').replace(/\\/g, '/');
      return `<code>${esc(rel.includes('/') ? rel : `memory/${rel}`)}</code>`;
    })
    .join(' ');
}

function section(title, rows, empty) {
  if (!rows.length) return `<h2>${title}</h2><p class="dim">${empty}</p>`;
  return `<h2>${title}</h2>\n${rows.join('\n')}`;
}

function requireFullCoverage(coverage, evidence, reviewManifest) {
  const byDimension = new Map((coverage || []).map((entry) => [entry.dimension, entry]));
  const missing = REVIEW_DIMENSIONS.filter((dimension) => !byDimension.has(dimension));
  if (missing.length) {
    throw new Error(`missing reviewed coverage for: ${missing.join(', ')}`);
  }
  if (!evidence || evidence.schema !== 'amy.memory_consolidation_evidence.v1') {
    throw new Error('memory consolidation coverage has no structured evidence artifact');
  }
  if (evidence.status !== 'complete') {
    throw new Error(`memory consolidation evidence is not complete: ${evidence.status || 'missing'}`);
  }
  if (evidence.manifest_sha256 !== reviewManifestSha256(reviewManifest || {})) {
    throw new Error('memory consolidation evidence does not match the scan review manifest');
  }
  const checks = new Map((evidence.checks || []).map((entry) => [entry.id, entry]));
  for (const dimension of REVIEW_DIMENSIONS) {
    const entry = byDimension.get(dimension);
    if (!['verified', 'sampled'].includes(entry.status)) {
      throw new Error(`${dimension} coverage is not evidence-backed`);
    }
    const ids = Array.isArray(entry.evidence_check_ids) ? entry.evidence_check_ids : [];
    if (!ids.length) throw new Error(`${dimension} coverage has no evidence check ids`);
    for (const id of ids) {
      const proof = checks.get(id);
      if (!proof) throw new Error(`${dimension} coverage references missing evidence check ${id}`);
      if (proof.dimension !== dimension) {
        throw new Error(`${dimension} coverage references a ${proof.dimension} evidence check`);
      }
      if (Number(proof.examined) !== Number(proof.population)) {
        throw new Error(`${dimension} evidence check ${id} did not examine its declared population`);
      }
    }
  }
  // The run agent does not always record items_reviewed (Runs 20-21 left it
  // out, so the card read "Coverage: 0 top-level memories"). The evidence
  // checks already proved how many items they examined, so use that count.
  return REVIEW_DIMENSIONS.map((dimension) => {
    const entry = byDimension.get(dimension);
    if (Number(entry.items_reviewed) > 0) return entry;
    const examined = Math.max(...entry.evidence_check_ids.map((id) => Number(checks.get(id).examined) || 0));
    return { ...entry, items_reviewed: examined };
  });
}

function requireCurrentClusterAdjudications(adjudications, clusters, { reviewSessionId, reviewManifest, repoRoot = REPO } = {}) {
  if (!reviewSessionId) throw Error('missing current review_session_id; rescan and review anew');
  const rows = Array.isArray(adjudications) ? adjudications : [];
  const byId = new Map();
  for (const row of rows) {
    if (!row.cluster_id || byId.has(row.cluster_id)) throw Error('duplicate or missing adjudication id');
    byId.set(row.cluster_id, row);
  }
  for (const cluster of clusters || []) {
    const row = byId.get(cluster.id);
    if (!row || row.reviewed !== 'full') throw Error('missing current cluster adjudications for: ' + cluster.id);
    if ([...(cluster.files || [])].sort().join('\n') !== [...(row.files || [])].sort().join('\n')) {
      throw Error('stale cluster membership in adjudications for: ' + cluster.id);
    }
  }
  const manifest = new Map((reviewManifest?.files || []).map(row => [row.path, row]));
  for (const row of rows) {
    if (row.review_session_id !== reviewSessionId) throw Error('adjudication review_session_id mismatch: ' + row.cluster_id);
    if (row.reviewed !== 'full' || !['merge', 'supersede', 'keep_distinct', 'ambiguous'].includes(row.verdict)) {
      throw Error('unreviewed or invalid current adjudication: ' + row.cluster_id);
    }
    const members = row.reviewed_files;
    if (!Array.isArray(row.files) || !row.files.length || new Set(row.files).size !== row.files.length ||
        !Array.isArray(members) || members.length !== row.files.length ||
        new Set(members.map(member => member.file)).size !== row.files.length) {
      throw Error('missing per-member rule comparison: ' + row.cluster_id);
    }
    for (const member of members) {
      const rel = String(member.file || '').replace(/\\/g, '/');
      const key = rel.startsWith('memory/') || rel.startsWith('dev-plans/') ? rel : 'memory/' + rel;
      const proof = manifest.get(key);
      if (!row.files.includes(member.file) || !proof || member.content_sha256 !== proof.content_sha256) {
        throw Error('stale or missing per-member content hash: ' + member.file);
      }
      const quote = String(member.source_quote || '').trim();
      const raw = fs.readFileSync(path.join(repoRoot, key), 'utf8');
      const body = raw.replace(/^---[\s\S]*?---\s*\r?\n/, '');
      if (String(member.rule || '').trim().length < 20 || quote.length < 20 || !body.includes(quote) ||
          !String(member.comparison || '').includes(member.rule) || String(member.comparison || '').trim().length < 40) {
        throw Error('missing grounded per-member rule/source quote: ' + member.file);
      }
    }
    if (row.verdict === 'keep_distinct' && !isSpecificRefusal(row)) {
      throw Error('invalid keep_distinct rejection assessment or rule comparison: ' + row.cluster_id);
    }
    if (row.verdict === 'ambiguous' && !String(row.question || '').trim()) throw Error('ambiguous review requires an owner question');
  }
  // Form checks prove a rule was quoted; this proves something was compared.
  requireNoTemplatedJudgments(rows);
  return true;
}

function requireAdjudicationManifest(adjudicationManifestSha256, evidence, reviewManifest) {
  const current = reviewManifestSha256(reviewManifest || {});
  if (String(adjudicationManifestSha256 || '') !== current) {
    throw new Error('memory consolidation adjudications do not match the scan review manifest');
  }
  if (String(evidence?.manifest_sha256 || '') !== current) {
    throw new Error('memory consolidation evidence does not match the scan review manifest');
  }
  return true;
}

function requireCurrentManifestFiles(reviewManifest, repoRoot) {
  const root = path.resolve(repoRoot || REPO);
  const stale = [];
  for (const row of reviewManifest?.files || []) {
    const rel = String(row?.path || '').replace(/\\/g, '/');
    const file = path.resolve(root, rel);
    const outside = path.relative(root, file).startsWith('..') || path.isAbsolute(path.relative(root, file));
    let raw = null;
    if (!rel || outside) {
      stale.push(rel || '(missing path)');
      continue;
    }
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      stale.push(rel);
      continue;
    }
    const actual = crypto.createHash('sha256').update(raw).digest('hex');
    if (actual !== String(row.content_sha256 || '')) stale.push(rel);
  }
  if (stale.length) {
    throw new Error(
      `stale review manifest content for ${stale.length} file(s): ${stale.slice(0, 8).join(', ')}`,
    );
  }
  return true;
}

function buildHtml(ctx) {
  const { runIso, scanned, clusterCount, buckets, coverage, tokenUsage, evidence } = ctx;
  const day = runIso.slice(0, 10);
  const appliedRows = buckets.applied.map(
    (a) => `<div class="card ok"><div class="files">${fileList(a.files)}</div>
<p><strong>${esc(a.verdict)}</strong>: ${esc(a.action || a.rationale)}</p></div>`,
  );
  const carriedRows = (buckets.carried || []).map(
    (a) => `<li>${fileList(a.files)} <span class="dim">${esc(a.unverified ? 'claimed applied, but no new stub exists on disk' : 'already reported by an earlier run')}</span></li>`,
  );
  const proposedRows = buckets.proposed.map(
    (a) => `<div class="card warn"><div class="files">${fileList(a.files)}</div>
<p><strong>proposed ${esc(a.verdict)}</strong>: ${esc(a.action || a.rationale)}</p></div>`,
  );
  const questionRows = buckets.questions.map(
    (a) => `<div class="card ask" id="${esc(a.id)}"><div class="files">${fileList(a.files)}</div>
<p class="q"><strong>QUESTION ${esc(a.id)}:</strong> ${esc(a.question)}</p>
<p class="dim">${esc(a.rationale || '')}</p></div>`,
  );
  const distinctRows = buckets.distinct.map((a) => {
    // People and user facts remain private; only filenames/hashes are public report evidence.
    const privateRow = a.files.some(file => /(^|\/)(contacts\/|user_)/.test(file));
    const comparisons = a.reviewed_files.map(member => '<li>' + fileList([member.file]) +
      ' <code>' + esc(member.content_sha256) + '</code>' +
      (privateRow ? ' (private source reviewed)' : '<p>' + esc(member.rule) + '</p><p>' + esc(member.comparison) + '</p>') + '</li>').join('');
    return '<li>' + fileList(a.files) + (privateRow ? '' : '<p>' + esc(a.rationale || '') + '</p>') +
      '<details><summary>Current rule comparison and rejection assessment</summary><ul>' + comparisons +
      '</ul><p>Overlap: ' + esc(a.rejection_assessment.overlap) + '; safe merge possible: false.</p>' +
      (privateRow ? '' : '<p>' + esc(a.rejection_assessment.reason) + '</p>') + '</details></li>';
  });
  const edgeOnlyRows = buckets.edgeOnly.map(
    (a) => `<li>${fileList(a.files)} <span class="dim">${esc(a.rationale || '')}</span></li>`,
  );
  const coverageRows = coverage.map((entry) => {
    const proofCount = Array.isArray(entry.evidence_check_ids) ? entry.evidence_check_ids.length : 0;
    return `<li><strong>${esc(entry.dimension)}</strong>: ${esc(entry.status)}, ${esc(entry.items_reviewed || 0)} items in scope, ${esc(proofCount)} evidence check(s)${Array.isArray(entry.finding_ids) && entry.finding_ids.length ? `, ${esc(entry.finding_ids.length)} finding(s)` : ''}</li>`;
  });
  const allOpenFindings = (evidence?.findings || []).filter((finding) => finding.status === 'open');
  const openFindings = allOpenFindings.filter((finding) => finding.severity !== 'info');
  const infoFindings = allOpenFindings.filter((finding) => finding.severity === 'info');
  const findingRows = openFindings.map(
    (finding) => `<div class="card ${finding.severity === 'red' ? 'ask' : 'warn'}"><p><strong>${esc(finding.id)}: ${esc(finding.title)}</strong></p><p>${esc(finding.summary || '')}</p><div class="files">${fileList((finding.files || []).map((file) => file.replace(/^memory\//, '')))}</div></div>`,
  );
  const infoRows = infoFindings.map(
    (finding) => `<div class="card"><p><strong>${esc(finding.id)}: ${esc(finding.title)}</strong></p><p>${esc(finding.summary || '')}</p></div>`,
  );
  const tokenLine = tokenUsage
    ? tokenUsage.measurement_status === 'unavailable'
      ? `Unavailable for this run: ${esc(tokenUsage.reason || 'the interactive runtime did not expose a task-scoped token receipt')}. No prior-run token count was reused.`
      : `${esc(tokenUsage.total_tokens)} total: ${esc(tokenUsage.input_tokens)} input, ${esc(tokenUsage.cached_input_tokens)} cached input, ${esc(tokenUsage.output_tokens)} output (${esc(tokenUsage.provider)}${tokenUsage.model ? `, ${esc(tokenUsage.model)}` : ''}). Accounting basis: ${esc(tokenUsage.total_definition || 'provider-reported input plus output; inspect the receipt for cache semantics')}.`
    : 'Measurement pending wrapper closure.';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="sb-status" content="IMPLEMENTED">
<title>Memory Consolidation, ${esc(day)}</title>
<style>
  :root { --bg:#0f0f0f; --panel:#171717; --border:#2a2a2a; --text:#e6e6e6; --dim:#9a9a9a;
          --accent:#4da3ff; --green:#3ecf8e; --red:#ff5c5c; --amber:#ffb84d; }
  * { box-sizing: border-box; }
  body { background:var(--bg); color:var(--text); font-family:'Segoe UI',system-ui,sans-serif;
         margin:0; padding:2rem 1rem; line-height:1.55; }
  .wrap { max-width: 940px; margin: 0 auto; }
  h1 { font-size:1.5rem; margin:0 0 .2rem; }
  h2 { font-size:1.15rem; margin:2rem 0 .6rem; border-bottom:1px solid var(--border); padding-bottom:.3rem; }
  .meta { color:var(--dim); font-size:.85rem; margin-bottom:1.4rem; }
  .stats { display:flex; gap:1rem; flex-wrap:wrap; margin:1rem 0 1.5rem; }
  .stat { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:.6rem 1rem; }
  .stat b { font-size:1.3rem; display:block; }
  .card { background:var(--panel); border:1px solid var(--border); border-left-width:4px;
          border-radius:8px; padding: .8rem 1rem; margin:.6rem 0; }
  .card.ok { border-left-color:var(--green); }
  .card.warn { border-left-color:var(--amber); }
  .card.ask { border-left-color:var(--accent); }
  .files code { background:#222; border:1px solid var(--border); border-radius:4px;
                padding:.05rem .35rem; font-size:.8em; margin-right:.35rem; word-break:break-all; }
  .q { margin:.5rem 0 .2rem; }
  .dim { color:var(--dim); }
  ul { padding-left:1.2rem; } li { margin:.35rem 0; }
  p { margin:.4rem 0; }
</style>
</head>
<body>
<div class="wrap">
<h1>Memory Consolidation Pass</h1>
<div class="meta">${esc(runIso)} &middot; review session ${esc(ctx.reviewSessionId || 'unavailable')}, ${esc(ctx.freshAdjudications || 0)} fresh adjudications, 0 prior judgments reused &middot; weekly semantic pass over the Tier-2 memory corpus &middot; scanner: tf-idf candidate clustering, adjudication: LLM &middot; nothing is hard-deleted, superseded content is archived with markers</div>

<div class="stats">
  <div class="stat"><b>${scanned}</b>files scanned</div>
  <div class="stat"><b>${clusterCount}</b>candidate clusters</div>
  <div class="stat"><b>${buckets.applied.length}</b>actions applied</div>
  <div class="stat"><b>${buckets.proposed.length}</b>proposals pending</div>
  <div class="stat"><b>${buckets.questions.length}</b>open questions</div>
  <div class="stat"><b>${openFindings.length}</b>actionable evidence findings</div>
  <div class="stat"><b>${infoFindings.length}</b>information notes</div>
</div>

${section('Actionable evidence findings', findingRows, 'No unresolved red or yellow evidence findings.')}
${section('Informational observations', infoRows, 'No informational observations.')}
${section('Open questions for the owner', questionRows, 'No ambiguous clusters this run.')}
${section('Actions applied this run', appliedRows, 'Nothing applied this run.')}
${ctx.runChanges ? `<div class="card ${ctx.mergeBudget.met && ctx.growth.ok ? 'ok' : 'warn'}"><p><strong>This run:</strong> ${esc(ctx.runChanges.applied_verified)} verified action(s), ${ctx.runChanges.files_reduced === 0 ? 'NO CHANGE, ' : ''}${esc(ctx.runChanges.files_reduced)} file(s) stubbed, active files ${esc(ctx.runChanges.files_before)} -> ${esc(ctx.runChanges.files_after)}, net bytes ${esc(ctx.runChanges.net_bytes)}. Merge budget ${esc(ctx.mergeBudget.required)}: ${ctx.mergeBudget.met ? 'met by ' + esc(ctx.mergeBudget.met_by) : 'TARGET MISSED (' + esc(ctx.mergeBudget.reduced_files) + ' / ' + esc(ctx.mergeBudget.required) + ' verified reductions; refusals do not count)'}.</p></div>` : ''}
${carriedRows.length ? section('Carried forward, not counted as this run', [`<ul>${carriedRows.join('\n')}</ul>`], '') : ''}
${(ctx.repeats || []).length ? section('Repeated findings (red)', ctx.repeats.map((r) => `<div class="card ask"><p><strong>${esc(r.id)}</strong> open ${esc(r.runs)} consecutive runs.</p><p>${esc(r.resolution)}</p></div>`), '') : ''}
${section('Proposals pending approval', proposedRows, 'No pending proposals.')}
${section('Reviewed and kept distinct', distinctRows.length ? [`<ul>${distinctRows.join('\n')}</ul>`] : [], 'None reviewed as distinct this run.')}
${section('Broad theme clusters, top edges reviewed only', edgeOnlyRows.length ? [`<p class="dim">Members of these clusters were NOT individually read; only the strongest similarity edges were adjudicated. They are not counted as reviewed.</p><ul>${edgeOnlyRows.join('\n')}</ul>`] : [], 'No broad clusters this run.')}

<h2>Full-corpus review coverage</h2>
<p class="dim">Coverage is accepted only when each claim names a hash-bound mechanical or sampled evidence check over the declared population. A manifest count alone is not review evidence.</p>
<ul>${coverageRows.join('\n')}</ul>

<h2>Measured subscription CLI tokens</h2>
<p>${tokenLine}</p>

</div>
</body>
</html>
`;
}

function writeReport(opts) {
  const now = opts.now ? opts.now() : new Date();
  const runIso = now.toISOString();
  const day = runIso.slice(0, 10);
  const repoRoot = opts.repoRoot || REPO;

  const clustersRaw = fs.readFileSync(opts.clustersPath, 'utf8');
  const adjRaw = fs.readFileSync(opts.adjudicationsPath, 'utf8');
  const clusters = JSON.parse(clustersRaw);
  const adj = JSON.parse(adjRaw);
  if (adj.schema !== 'amy.memory_consolidation_adjudications.v2') throw Error('old adjudication schema; rescan and review anew');
  if (!clusters.review_session_id || adj.review_session_id !== clusters.review_session_id) {
    throw Error('adjudication review_session_id mismatch; rescan and review anew');
  }
  if (!opts.evidencePath || !fs.existsSync(opts.evidencePath)) {
    if (!Array.isArray(adj.coverage) || !adj.coverage.length) {
      requireFullCoverage(adj.coverage, null, clusters.review_manifest);
    }
    throw new Error('memory consolidation report requires a hash-bound evidence artifact');
  }
  const evidenceRaw = fs.readFileSync(opts.evidencePath, 'utf8');
  const evidence = JSON.parse(evidenceRaw);
  if (evidence.review_session_id !== clusters.review_session_id ||
      (adj.coverage || []).some(row => row.review_session_id !== clusters.review_session_id)) {
    throw Error('evidence or coverage review_session_id mismatch');
  }
  requireCurrentManifestFiles(clusters.review_manifest, repoRoot);
  requireAdjudicationManifest(adj.review_manifest_sha256, evidence, clusters.review_manifest);
  requireCurrentClusterAdjudications(adj.adjudications || [], clusters.clusters || [], {
    reviewSessionId: clusters.review_session_id, reviewManifest: clusters.review_manifest, repoRoot,
  });
  const buckets = bucketize(adj.adjudications || []);
  const statePath =
    opts.statePath || path.join(repoRoot, 'data', 'agent', 'memory-consolidation-state.json');
  let previousState = null;
  try {
    previousState = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^﻿/, ''));
  } catch {
    /* first run, or unreadable prior receipt */
  }
  const memoryDir = opts.memoryDir || path.join(repoRoot, 'memory');
  requireTier1Structure(repoRoot, memoryDir, opts.tier1Baseline);
  const baseline = clusters.reduction_baseline;
  if (baseline) {
    const age = Date.parse(clusters.generated_at) - Date.parse(baseline.generated_at);
    if (!baseline.review_session_id || !baseline.corpus || !Number.isFinite(age) || age < 0 || age > 6 * 3600000 ||
        baseline.generated_at.slice(0, 10) !== clusters.generated_at.slice(0, 10)) throw Error('invalid same-run reduction baseline');
  }
  const sameSession = previousState?.review_session_id === clusters.review_session_id;
  const hold = holdForOwner(buckets.applied, {
    repoRoot,
    now,
    previousHeld: sameSession ? previousState.held_for_owner || [] : [],
  });
  buckets.applied = hold.kept;
  buckets.proposed.push(...hold.held.map((h) => h.adjudication));
  const corpusBefore = baseline?.corpus || clusters.corpus || null;
  const corpusAfter = corpusSnapshot(memoryDir);
  const classified = classifyApplied(buckets.applied, {
    // Re-rendering the same current-session receipt is idempotent: it must
    // retain its verified reductions. Prior sessions remain dedup input only.
    previousActions: sameSession ? [] : (previousState?.actions || []),
    runDay: day,
    memoryDir,
    stubsBefore: (corpusBefore && corpusBefore.stubs) || [],
  });
  buckets.applied = classified.fresh;
  buckets.carried = classified.carried;
  const mergeBudget = computeMergeBudget({
    adjudications: adj.adjudications || [],
    reducedFiles: classified.reducedFiles,
  });
  const growthBaseline = growthBaselineCorpus(previousState, clusters.review_session_id);
  const growth = corpusCeiling(corpusAfter, growthBaseline);
  const runChanges = {
    applied_verified: classified.fresh.length,
    carried_forward_ignored: classified.carried.length,
    files_reduced: classified.reducedFiles,
    reduced_files: classified.reducedList,
    files_before: corpusBefore ? corpusBefore.active_files : corpusAfter.active_files,
    files_after: corpusAfter.active_files,
    bytes_before: corpusBefore ? corpusBefore.active_bytes : corpusAfter.active_bytes,
    bytes_after: corpusAfter.active_bytes,
    net_bytes: corpusAfter.active_bytes - (corpusBefore ? corpusBefore.active_bytes : corpusAfter.active_bytes),
  };
  const coverage = requireFullCoverage(adj.coverage, evidence, clusters.review_manifest);
  let tokenUsage = null;
  if (opts.tokenUsagePath && fs.existsSync(opts.tokenUsagePath)) {
    tokenUsage = JSON.parse(fs.readFileSync(opts.tokenUsagePath, 'utf8'));
  }

  // Receipt provenance (Codex peer review 2b449a3f9b52): the state receipt
  // must bind to its exact inputs, not just to when the report rendered.
  const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const inputHashes = {
    clusters: sha256(clustersRaw),
    adjudications: sha256(adjRaw),
    evidence: sha256(evidenceRaw),
  };
  const runId = `mcr-${day}-${sha256(inputHashes.clusters + inputHashes.adjudications + inputHashes.evidence).slice(0, 8)}`;
  let gitSha = null;
  try {
    gitSha = require('child_process')
      .execSync('git rev-parse HEAD', { cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    /* not a git checkout (tests); receipt carries null */
  }

  const openForStreaks = (evidence.findings || []).filter(
    (finding) => finding.status === 'open' && finding.severity !== 'info',
  );
  const repeatInfo = escalateRepeats(openForStreaks, null); // no prior semantic findings enter this review

  const reportDir = opts.reportDir || path.join(repoRoot, 'dev-plans');
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = path.join(reportDir, `memory-consolidation-${day}.html`);
  const html = buildHtml({
    runIso,
    reviewSessionId: clusters.review_session_id,
    freshAdjudications: adj.adjudications.length,
    scanned: clusters.scanned || 0,
    clusterCount: clusters.cluster_count || 0,
    buckets,
    coverage,
    tokenUsage,
    evidence,
    runChanges,
    mergeBudget,
    growth,
    repeats: repeatInfo.repeats,
  });
  fs.writeFileSync(reportPath, html);

  // Regenerate dev-plans/records.json so the land gate test (dev-plans-index.test.js)
  // passes without a stale-records failure. The HTML report is a dev-plans/*.html so
  // adding it without regenerating records.json causes that test to fail, which in turn
  // causes the first land attempt to run a rebase that modifies INDEX.md, permanently
  // blocking all subsequent promotion retries via the verifySnapshot file-hash check.
  const recordsPath = path.join(reportDir, 'records.json');
  try {
    fs.writeFileSync(recordsPath, serializeRecords(buildRecords(reportDir)));
  } catch (recordsErr) {
    process.stderr.write(
      `[memory-consolidation-report] warning: could not regenerate records.json: ${recordsErr.message}\n`,
    );
  }

  const state = {
    review_session_id: clusters.review_session_id,
    review_status: 'complete',
    fresh_adjudications: adj.adjudications.length,
    prior_judgments_reused: 0,
    reduction_target_met: mergeBudget.met,
    outcome: classified.reducedFiles === 0 ? 'no_change_target_missed' : mergeBudget.met ? 'reduction_target_met' : 'changed_target_missed',
    last_run_iso: runIso,
    run_id: runId,
    git_sha: gitSha,
    scan_generated_at: clusters.generated_at || null,
    input_hashes: inputHashes,
    review_coverage: coverage,
    evidence_summary: {
      checks: Array.isArray(evidence.checks) ? evidence.checks.length : 0,
      open_red: (evidence.findings || []).filter(
        (finding) => finding.status === 'open' && finding.severity === 'red',
      ).length,
      open_yellow: (evidence.findings || []).filter(
        (finding) => finding.status === 'open' && finding.severity === 'yellow',
      ).length,
      open_info: (evidence.findings || []).filter(
        (finding) => finding.status === 'open' && finding.severity === 'info',
      ).length,
      manifest_sha256: evidence.manifest_sha256,
    },
    open_findings: (evidence.findings || [])
      .filter((finding) => finding.status === 'open' && finding.severity !== 'info')
      .map((finding) => ({
        id: finding.id,
        severity: finding.severity,
        title: finding.title,
        count: finding.count,
        files: finding.files,
        summary: finding.summary,
      })),
    token_usage: tokenUsage,
    report_relpath: path.relative(repoRoot, reportPath).replace(/\\/g, '/'),
    counts: {
      scanned: clusters.scanned || 0,
      clusters: clusters.cluster_count || 0,
      adjudicated: (adj.adjudications || []).length,
      applied: buckets.applied.length,
      carried_forward: (buckets.carried || []).length,
      proposed: buckets.proposed.length,
      questions_open: buckets.questions.length,
      keep_distinct: buckets.distinct.length,
      edge_reviewed_only: buckets.edgeOnly.length,
      // A file can sit in a broad hub and in its oversized sub-cluster; count
      // each skimmed file once.
      edge_reviewed_only_files: new Set(
        buckets.edgeOnly.flatMap((a) => (Array.isArray(a.files) ? a.files : [])),
      ).size,
    },
    corpus: corpusAfter,
    corpus_before: corpusBefore,
    run_changes: runChanges,
    merge_budget: mergeBudget,
    growth,
    growth_baseline_corpus: growthBaseline,
    finding_streaks: repeatInfo.streaks,
    repeat_findings: repeatInfo.repeats,
    actions: buckets.applied.map((a) => ({
      id: a.cluster_id || a.id || '',
      verdict: a.verdict || '',
      summary: a.action || a.rationale || '',
      files: Array.isArray(a.files) ? a.files : [],
    })),
    held_for_owner: hold.held.map(({ adjudication, ...entry }) => entry),
    questions: buckets.questions.map((q) => ({
      id: q.id,
      question: q.question,
      files: q.files,
      rationale: q.rationale || '',
    })),
  };
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');

  return { reportPath, statePath, recordsPath, state };
}

module.exports = {
  writeReport,
  holdForOwner,
  isFresh,
  bucketize,
  buildHtml,
  requireFullCoverage,
  requireCurrentClusterAdjudications,
  requireAdjudicationManifest,
  requireCurrentManifestFiles,
};

if (require.main === module) {
  const out = writeReport({
    clustersPath: path.join(REPO, 'data', 'agent', 'memory-consolidation-clusters.json'),
    adjudicationsPath: path.join(REPO, 'data', 'agent', 'memory-consolidation-adjudications.json'),
    evidencePath: path.join(REPO, 'data', 'agent', 'memory-consolidation-evidence.json'),
    tokenUsagePath: path.join(REPO, 'data', 'agent', 'memory-consolidation-token-usage.json'),
  });
  process.stdout.write(
    `memory-consolidation-report: ${out.state.counts.applied} applied, ` +
      `${out.state.counts.proposed} proposed, ${out.state.counts.questions_open} questions -> ${out.reportPath}\n`,
  );
}
