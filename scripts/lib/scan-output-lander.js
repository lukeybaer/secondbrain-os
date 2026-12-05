'use strict';

// scan-output-lander.js
//
// THE structural fix for the repeating "shared checkout is dirty again" class
// of failures (Owner decision: "how many times are we going to encounter
// more shared checkout issues"). Scheduled jobs that produce git-worthy
// outputs (contact scans, LESSONS.md appends, curated ledgers) used to write
// into whatever tree they ran in and STOP. When that tree was the shared
// checkout, the outputs sat as uncommitted dirt forever; when it was an
// isolated worktree, the outputs rotted in the worktree and never reached
// master. Both endings violate "durable + versioned".
//
// This module gives every writer one call to make at the end of its run:
//
//   const { landScanOutputs } = require('./lib/scan-output-lander.js');
//   landScanOutputs({ repoRoot, pathspecs: ['memory/contacts'], message: '...' });
//
// Behavior is a property of the tree the writer ran in:
//   - Isolated worktree: add + commit the scoped pathspecs on the worktree's
//     own branch, then run `node scripts/land.js --apply` there (rebase +
//     scoped tests + fast-forward push). The normal landing gate, no bypass.
//   - Shared checkout: NEVER commit here. Create a disposable isolation
//     worktree off origin/master (scripts/lib/codex-worktree.js), copy the
//     dirty files into it, commit + land THERE, then remove the worktree.
//     Shared freshness is attended-only, not agent-owned.
//
// Failure posture: fail loud, never silent, never fatal to the writer. A
// landing failure returns { ok: false, reason } for the caller to ledger/log;
// it must not convert a successful scan into a failed one.

const fs = require('node:fs');
const { watchedLimitMs } = require('./watched-work-limit');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  ensureCodexWorktree,
  isSharedCheckout,
  proveWorktreeIsolation,
} = require('./codex-worktree.js');
const {
  assertRuntimeDataRoot,
  loadStateOwnership,
  resolveScheduledRuntimeDataDir,
  validateGitLandingPathspecs,
} = require('./scheduled-write-ownership.js');

const GIT_TIMEOUT_MS = watchedLimitMs(120_000);

// Loud-refusal ledger. Defaults to the same runtime outcomes ledger the
// scheduled runner appends to (data/agent/scheduled-skill-outcomes.jsonl,
// gitignored). Honors SECONDBRAIN_DATA_DIR so the record lands in the SHARED
// data dir even when repoRoot is an isolated worktree.
function defaultLedgerPath(repoRoot) {
  void repoRoot;
  const dataDir = resolveScheduledRuntimeDataDir();
  assertRuntimeDataRoot(dataDir);
  return path.join(dataDir, 'agent', 'scheduled-skill-outcomes.jsonl');
}

function safeDefaultLedgerPath(repoRoot, log) {
  try {
    return defaultLedgerPath(repoRoot);
  } catch (error) {
    log(`[scan-lander] REFUSAL ledger unavailable: ${error.message}`);
    return null;
  }
}

// Append a single JSONL row to the outcomes ledger. Best-effort but never
// silent: a failed append is logged loudly so the refusal is still visible.
function recordRefusal(ledgerPath, row, log) {
  if (!ledgerPath) {
    log('[scan-lander] REFUSAL ledger unavailable; refusal remains visible in process output');
    return;
  }
  try {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.appendFileSync(ledgerPath, JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n');
  } catch (e) {
    log(`[scan-lander] REFUSAL ledger append FAILED (${ledgerPath}): ${e.message}`);
  }
}

function runGitDefault(args, cwd) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: String(r.stdout || ''),
    stderr: String(r.stderr || ''),
  };
}

// `git status --porcelain -- <pathspecs>` entries as { code, rel } rows.
// Handles the rename form "R  old -> new" by keeping the NEW path.
function parsePorcelain(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const code = line.slice(0, 2);
      let rel = line.slice(3);
      const arrow = rel.indexOf(' -> ');
      if (arrow !== -1) rel = rel.slice(arrow + 4);
      if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
      return { code, rel };
    });
}

function dirtyOwnedPaths({ repoRoot, pathspecs = [], runGit = runGitDefault } = {}) {
  const args = ['status', '--porcelain'];
  if (pathspecs.length) args.push('--', ...pathspecs);
  const r = runGit(args, repoRoot);
  if (!r.ok) throw new Error(`git status failed in ${repoRoot}: ${r.stderr || r.status}`);
  return parsePorcelain(r.stdout);
}

function runLandDefault(worktreeCwd, log, { timeoutMs } = {}) {
  const landScript = path.join(worktreeCwd, 'scripts', 'land.js');
  const limit = watchedLimitMs(20 * 60 * 1000);
  const r = spawnSync(process.execPath, [landScript, '--apply'], {
    cwd: worktreeCwd,
    encoding: 'utf8',
    // A caller under a hard kill window passes what is left of it, so the
    // land stops itself and the caller's cleanup still runs.
    timeout: timeoutMs > 0 ? Math.min(timeoutMs, limit) : limit,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = [r.stdout, r.stderr].filter(Boolean).join('\n');
  log(`[scan-lander] land.js exit=${r.status}${r.signal ? ` signal=${r.signal}` : ''}`);
  if (out) log(out.slice(-2000));
  return { ok: r.status === 0, output: out };
}

// Copy one dirty entry from the source tree into the landing worktree.
// Deletions (working file gone) become `git rm` in the worktree.
function mirrorEntry({ entry, fromRoot, toRoot, runGit, log }) {
  const src = path.join(fromRoot, entry.rel);
  const dst = path.join(toRoot, entry.rel);
  if (!fs.existsSync(src)) {
    const rm = runGit(['rm', '--ignore-unmatch', '--quiet', '--', entry.rel], toRoot);
    if (!rm.ok) log(`[scan-lander] WARN: could not mirror deletion of ${entry.rel}`);
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

// Land the writer's outputs through the normal gate. Returns
//   { ok, landed, reason?, files, branch?, worktree? }
// and NEVER throws for operational failures (throws only on caller misuse).
function landScanOutputs({
  repoRoot,
  pathspecs,
  message,
  purpose = 'scan-outputs',
  log = (line) => console.log(line),
  runGit = runGitDefault,
  runLand = runLandDefault,
  ensureWorktree = ensureCodexWorktree,
  sharedCheckoutCheck = isSharedCheckout,
  proveIsolation = proveWorktreeIsolation,
  ledgerPath,
  ownershipRegistry,
  landTimeoutMs,
} = {}) {
  if (!repoRoot) throw new Error('landScanOutputs: repoRoot is required');
  if (!Array.isArray(pathspecs) || pathspecs.length === 0) {
    throw new Error('landScanOutputs: pathspecs (non-empty array) is required');
  }
  if (!message) throw new Error('landScanOutputs: message is required');

  try {
    validateGitLandingPathspecs({
      pathspecs,
      // Load policy beside this module, not from the checkout being landed.
      // The lander often operates on a disposable or older worktree whose
      // contents are the subject of the operation.
      registry: ownershipRegistry || loadStateOwnership(),
    });
  } catch (error) {
    const reason = `ownership-refused: ${error.message}`;
    log(`[scan-lander] LOUD REFUSAL: ${reason}`);
    recordRefusal(
      ledgerPath || safeDefaultLedgerPath(repoRoot, log),
      {
        rung: 'scan-output-lander',
        ok: false,
        exitCode: 1,
        verdict: 'refused-output-ownership',
        reason,
        files: [],
      },
      log,
    );
    return { ok: false, landed: false, refused: true, reason, files: [] };
  }

  let entries;
  try {
    entries = dirtyOwnedPaths({ repoRoot, pathspecs, runGit });
  } catch (e) {
    return { ok: false, landed: false, reason: `status-failed: ${e.message}`, files: [] };
  }
  if (entries.length === 0) {
    return { ok: true, landed: false, reason: 'clean', files: [] };
  }
  const files = entries.map((e) => e.rel);
  log(`[scan-lander] ${files.length} owned dirty path(s): ${files.join(', ')}`);

  const onShared = sharedCheckoutCheck(repoRoot);

  // Where the commit happens: the writer's own worktree when isolated, a
  // disposable landing worktree when the writer ran against the shared tree.
  let landRoot = repoRoot;
  let disposable = null;
  if (onShared) {
    try {
      disposable = ensureWorktree({
        repoRoot,
        purpose: `${purpose}`,
        branchPrefix: 'codex/scan-outputs',
        linkNodeModules: false,
      });
    } catch (e) {
      return { ok: false, landed: false, reason: `worktree-failed: ${e.message}`, files };
    }
    landRoot = disposable.cwd;
    for (const entry of entries) {
      try {
        mirrorEntry({ entry, fromRoot: repoRoot, toRoot: landRoot, runGit, log });
      } catch (e) {
        return {
          ok: false,
          landed: false,
          reason: `mirror-failed (${entry.rel}): ${e.message}`,
          files,
        };
      }
    }
  }

  // PROVEN-ISOLATION GATE (2026-07-13 fail-closed fix): never `git add`/`commit`
  // in a tree we cannot PROVE is an isolated worktree. When the isolation probe
  // is unproven (git timed out/errored under .git bloat), the old code could
  // fall through and commit into the shared checkout, which the pre-commit guard
  // blocks -- leaving staged dirt. Now we REFUSE loudly: ledger the refusal to
  // the same outcomes ledger the scheduled runner uses, and return not-landed.
  // This does NOT change behavior when isolation IS proven.
  const isolation = proveIsolation(landRoot);
  if (!isolation || !isolation.proven) {
    const reason =
      `isolation-unproven: refusing git add/commit in ${landRoot} ` +
      `(${isolation ? isolation.reason : 'no isolation proof'})`;
    log(`[scan-lander] LOUD REFUSAL: ${reason}`);
    recordRefusal(
      ledgerPath || safeDefaultLedgerPath(repoRoot, log),
      {
        rung: 'scan-output-lander',
        ok: false,
        exitCode: 1,
        verdict: 'refused-isolation-unproven',
        reason,
        landRoot,
        onShared,
        files,
      },
      log,
    );
    return { ok: false, landed: false, refused: true, reason, files };
  }

  const add = runGit(['add', '--', ...pathspecs], landRoot);
  if (!add.ok) {
    return { ok: false, landed: false, reason: `add-failed: ${add.stderr}`, files };
  }
  const staged = runGit(['diff', '--cached', '--name-only'], landRoot);
  if (!String(staged.stdout || '').trim()) {
    // Everything owned was already at origin content (e.g. a peer landed it).
    return { ok: true, landed: false, reason: 'nothing-staged', files };
  }
  const commit = runGit(
    [
      'commit',
      '-m',
      `${message}\n\nno-test-justification: scheduled scan outputs (data/memory), no production code`,
    ],
    landRoot,
  );
  if (!commit.ok) {
    return { ok: false, landed: false, reason: `commit-failed: ${commit.stderr}`, files };
  }

  const land = runLand(landRoot, log, { timeoutMs: landTimeoutMs });
  if (!land.ok) {
    return {
      ok: false,
      landed: false,
      reason: 'land-failed (worktree left in place for forensics)',
      files,
      worktree: disposable ? disposable.cwd : landRoot,
      branch: disposable ? disposable.branch : undefined,
    };
  }

  if (disposable) {
    // Landed: reap the disposable worktree + branch so scheduled runs never
    // leak orphans (feedback_codex_orphan_leak_thrashes_briefing.md).
    runGit(['worktree', 'remove', '--force', disposable.cwd], repoRoot);
    if (disposable.branch) runGit(['branch', '-D', disposable.branch], repoRoot);
  }

  return {
    ok: true,
    landed: true,
    files,
    branch: disposable ? disposable.branch : undefined,
  };
}

module.exports = {
  landScanOutputs,
  dirtyOwnedPaths,
  parsePorcelain,
};
