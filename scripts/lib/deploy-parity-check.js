'use strict';

// Pure comparison logic for the C4 deploy-parity probe (Codex amendment 3,
// item W3a). Extracted from scripts/verify-deploy-parity.js so the hashing /
// drift-classification rules are unit-testable against temp files without
// needing a real EC2 host or a real git checkout.
//
// Three kinds of drift this checks for (Codex: file hashes alone are NOT
// enough):
//   1. git HEAD parity  -- build-path checkout HEAD vs origin/master HEAD.
//   2. file-content parity -- CRLF-normalized sha256 of each deployed file
//      (server.js + each LIVE_DEPS module) vs its repo source.
//   3. ACTIVE-PROCESS parity -- the running PM2 process can still be serving
//      old in-memory code even after the file on disk is updated. A live
//      server.js mtime newer than the PM2 process start time means
//      deployed-but-not-restarted; that is reported as its own drift kind so
//      it is never confused with a plain file-content mismatch.

const crypto = require('node:crypto');
const { classifyChangedFiles } = require('./deploy-parity-scope.js');

/** CRLF-normalize then sha256 hex digest, matching deploy-ec2-server.sh's
 * `tr -d '\r'` normalization so a line-ending-only difference never reads as
 * drift. */
function normalizedSha256(content) {
  const normalized = String(content == null ? '' : content).replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Compare git HEAD of the build-path checkout against origin/master.
 * @returns {{ok:boolean, kind:'git-head', drift?:object}}
 */
function checkGitHeadParity({ originMasterHead, buildPathHead, changedFiles }) {
  if (!originMasterHead || !buildPathHead) {
    return {
      ok: false,
      kind: 'git-head',
      drift: {
        file: 'build-path HEAD',
        kind: 'git-head',
        detail: 'could not resolve one or both HEADs',
        originMasterHead: originMasterHead || null,
        buildPathHead: buildPathHead || null,
      },
    };
  }
  if (originMasterHead === buildPathHead) return { ok: true, kind: 'git-head' };
  // S-4 (2026-11-03): when the caller lists the files that differ between the
  // two HEADs, only deployed or runtime-loaded files count as stale code. A
  // notes-only commit ahead of the build path changes nothing that runs.
  // changedFiles null/undefined keeps the strict any-newer-commit behavior.
  if (Array.isArray(changedFiles)) {
    const { runtimeFiles, ignoredFiles } = classifyChangedFiles(changedFiles);
    if (runtimeFiles.length === 0) {
      return {
        ok: true,
        kind: 'git-head',
        warning: `master is ahead by ${ignoredFiles.length} notes-only file(s) (${ignoredFiles.slice(0, 3).join(', ')}); nothing deployed changed`,
      };
    }
    const behind = `build-path is at ${buildPathHead.slice(0, 12)}, origin/master is at ${originMasterHead.slice(0, 12)}`;
    const drifts = runtimeFiles.map((file) => ({
      file,
      kind: 'git-head',
      detail: `deployed file changed on master since the build path (${behind})`,
      originMasterHead,
      buildPathHead,
    }));
    return { ok: false, kind: 'git-head', drift: drifts[0], drifts };
  }
  return {
    ok: false,
    kind: 'git-head',
    drift: {
      file: 'build-path HEAD',
      kind: 'git-head',
      detail: `build-path is at ${buildPathHead.slice(0, 12)}, origin/master is at ${originMasterHead.slice(0, 12)}`,
      originMasterHead,
      buildPathHead,
    },
  };
}

/**
 * Compare one repo source file's normalized hash against its deployed copy.
 * @param {{file:string, repoContent:string|null, liveContent:string|null}} args
 * @returns {{ok:boolean, kind:'file-content', drift?:object}}
 */
function checkFileParity({ file, repoContent, liveContent }) {
  if (repoContent == null || liveContent == null) {
    return {
      ok: false,
      kind: 'file-content',
      drift: {
        file,
        kind: 'file-content',
        detail:
          repoContent == null && liveContent == null
            ? 'missing on both repo and live host'
            : repoContent == null
              ? 'missing in repo source'
              : 'missing on live host (/opt)',
      },
    };
  }
  const repoHash = normalizedSha256(repoContent);
  const liveHash = normalizedSha256(liveContent);
  if (repoHash === liveHash) return { ok: true, kind: 'file-content' };
  return {
    ok: false,
    kind: 'file-content',
    drift: { file, kind: 'file-content', detail: 'sha256 mismatch after CRLF normalization' },
  };
}

/**
 * ACTIVE-PROCESS parity: a live deployed file mtime newer than the PM2
 * process start time means that file was deployed but the process was never
 * restarted, so PM2 is still serving stale in-memory code even though the
 * on-disk file now matches the repo. This is reported as its own drift kind
 * (never merged into file-content) because a clean file-hash match can still
 * be paired with a stale running process.
 *
 * Codex review 2026-07-02: checking ONLY server.js's mtime missed the case
 * where a LIVE_DEPS module (e.g. a lib file server.js requires) is deployed
 * after PM2 started while server.js itself stays untouched -- hashes would
 * pass while PM2 still served the cached old dependency code. The caller
 * passes the MAX mtime across every deployed file (server.js + every
 * LIVE_DEPS copy), so any one of them being newer than the process start is
 * caught.
 * @param {{newestFileMtimeMs:number|null, newestFile?:string, pm2StartMs:number|null}} args
 * @returns {{ok:boolean, kind:'active-process', drift?:object}}
 */
function checkActiveProcessParity({ newestFileMtimeMs, newestFile, pm2StartMs }) {
  if (!Number.isFinite(newestFileMtimeMs) || !Number.isFinite(pm2StartMs)) {
    return {
      ok: false,
      kind: 'active-process',
      drift: {
        file: 'secondbrain-backend (PM2)',
        kind: 'active-process',
        detail: 'could not read deployed file mtimes or PM2 process start time',
      },
    };
  }
  if (newestFileMtimeMs <= pm2StartMs) return { ok: true, kind: 'active-process' };
  return {
    ok: false,
    kind: 'active-process',
    drift: {
      file: 'secondbrain-backend (PM2)',
      kind: 'active-process',
      detail: `${newestFile || 'a deployed file'} on disk is newer than the running PM2 process start time -- deployed but not restarted`,
      newestFile: newestFile || null,
      newestFileMtimeMs,
      pm2StartMs,
    },
  };
}

/**
 * Service env parity (2026-11-21). A PM2 restart merges env and never drops a
 * key, so a task's temp folder that reached a service once stays there; eight
 * services ran on a finished voice task's folder. Any temp setting other than
 * the system default is drift. Run-scoped markers with a value are a warning:
 * older services still carry them and they do not point at deletable state.
 */
function checkServiceEnv({ processes }) {
  const { SERVICE_TEMP_ENV, isRunScopedEnvName } = require('./service-env-scrub.js');
  if (!Array.isArray(processes)) {
    return {
      ok: false,
      kind: 'service-env',
      drift: { file: 'PM2 services', kind: 'service-env', detail: 'could not read the PM2 process list' },
    };
  }
  const drifts = [];
  const marked = [];
  for (const proc of processes) {
    const pm2Env = (proc && proc.pm2_env) || {};
    if (pm2Env.pmx_module) continue;
    const env = { ...pm2Env, ...(pm2Env.env || {}) };
    const temp = Object.keys(SERVICE_TEMP_ENV).filter(
      (key) => typeof env[key] === 'string' && env[key] !== '' && env[key] !== SERVICE_TEMP_ENV[key],
    );
    if (temp.length) {
      drifts.push({
        file: `${proc.name} (PM2)`,
        kind: 'service-temp-dir',
        detail: `${temp.join(', ')} point at ${env[temp[0]]}, not ${SERVICE_TEMP_ENV[temp[0]]}; the next release restart pins it back`,
      });
    }
    const markers = Object.keys(env).filter((key) => isRunScopedEnvName(key) && String(env[key] ?? '') !== '');
    if (markers.length) marked.push(`${proc.name}: ${markers.length}`);
  }
  const warning = marked.length ? `run-scoped markers still set in ${marked.join(', ')}` : undefined;
  if (drifts.length) return { ok: false, kind: 'service-env', drift: drifts[0], drifts };
  return { ok: true, kind: 'service-env', ...(warning ? { warning } : {}) };
}

/**
 * True when a deploy is actively in progress and drift should be suppressed
 * to avoid a false-red mid-deploy window. deploy-ec2-server.sh creates this
 * lock at the start of a real deploy and removes it at the end.
 */
function deployInProgress({ lockExists }) {
  return Boolean(lockExists);
}

/**
 * Roll up individual checks into the final report shape, applying the
 * false-red mitigations: (a) deploy-lock suppression -- if a deploy is in
 * progress, drift is downgraded to a suppressed/ok report rather than a hard
 * red; (b) double-read -- the caller re-checks drifted files once after a
 * short delay in the SAME run and only the checks that drift on BOTH reads
 * survive into the final report (passed in as `confirmedDrift`).
 *
 * @param {object[]} checks results from checkGitHeadParity / checkFileParity / checkActiveProcessParity
 * @param {{lockExists:boolean}} opts
 * @returns {{ok:boolean, drift:object[], suppressed:boolean}}
 */
function buildParityReport(checks, opts = {}) {
  const drift = checks.filter((c) => !c.ok).flatMap((c) => c.drifts || [c.drift]);
  // Warnings (W5 stage 4, Codex 2026-07-12 finding 10): honest notes that are
  // NOT drift, e.g. "no deploy receipt recorded yet". Carried on the report
  // so the artifact stays informative without false-redding a green deploy.
  const warnings = checks.filter((c) => c.ok && c.warning).map((c) => c.warning);
  if (deployInProgress(opts)) {
    return {
      ok: true,
      drift: [],
      warnings,
      suppressed: true,
      suppressedDrift: drift,
    };
  }
  return { ok: drift.length === 0, drift, warnings, suppressed: false };
}

module.exports = {
  normalizedSha256,
  checkGitHeadParity,
  checkFileParity,
  checkActiveProcessParity,
  checkServiceEnv,
  deployInProgress,
  buildParityReport,
};
