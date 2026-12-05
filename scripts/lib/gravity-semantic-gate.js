'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PRINCIPALS = new Set(['owner', 'PRIVATE_NAME']);
const ROW_RE = /^(g\d+)\s*\|\s*(.*?)\s*\|\s*auth:([^|]+)\|\s*kw:([^|]*)\|\s*enf:([^|]+)\|\s*([A-Z ]+)\s*$/;
const UNIT_INDEPENDENCE_AUTHORITY = 'memory/requirements/unit-independence.md';

function ctDateString(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.?\//, '');
}

function parseGravity(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(ROW_RE);
    if (!match) continue;
    const [, id, law, auth, keywords, enforcement, status] = match;
    const authPaths = auth
      .split(';')
      .map((x) => normalizePath(x.trim()))
      .filter(Boolean);
    const enforcementPaths = enforcement
      .split(';')
      .map((entry) => {
        const value = entry.trim().replace(/^[^:]+:/, '').replace(/@[^/]+$/, '');
        return normalizePath(value);
      })
      .filter((value) => value.includes('/'));
    rows.push({
      id,
      law: law.trim(),
      authPaths,
      keywords: keywords.trim(),
      enforcementPaths,
      status: status.trim(),
    });
  }
  return rows;
}

function declaredRatifiedCount(text) {
  const match = String(text || '').match(/Ratified (?:laws|rows):\s*(?:\*\*)?(\d+)(?:\*\*)?/i);
  return match ? Number(match[1]) : null;
}

function gravityStructure(text) {
  const rows = parseGravity(text);
  const ids = rows.map((x) => x.id);
  const duplicateIds = ids.filter((id, index) => ids.indexOf(id) !== index);
  const declared = declaredRatifiedCount(text);
  return {
    ok:
      rows.length > 0 &&
      declared === rows.length &&
      duplicateIds.length === 0 &&
      rows.every((row) =>
        ['SOLID', 'PARTIAL', 'POLICY', 'PROPOSED', 'GAP'].includes(row.status),
      ),
    declared,
    rowCount: rows.length,
    duplicateIds: [...new Set(duplicateIds)],
    rows,
  };
}

function semanticAuthorityPaths(rows) {
  return new Set([
    'memory/AMY_GRAVITY.md',
    'memory/AMY_AUTHORIZATIONS.md',
    // This small, stable acceptance contract defines the approved outcome.
    // Method code and its ordinary tests remain freely editable.
    'scripts/__tests__/unit-independence-contract.test.js',
    ...rows.flatMap((row) => row.authPaths),
  ]);
}

// g27 is intentionally a narrow protected trace.  Its requirement is a
// separately owned canonical file, so a future edit cannot silently detach
// that authority by deleting or redirecting the row while leaving the
// requirement behind.  Do not generalize this into another policy framework:
// the same-day principal ledger row remains the enforcement mechanism.
function unitIndependenceAuthorityProtected(repoRoot, rows) {
  if (!fs.existsSync(path.join(repoRoot, ...UNIT_INDEPENDENCE_AUTHORITY.split('/')))) {
    return true;
  }
  const row = rows.find((candidate) => candidate.id === 'g27');
  return !!row && row.authPaths.length === 1 && row.authPaths[0] === UNIT_INDEPENDENCE_AUTHORITY;
}

function enforcementPaths(rows) {
  return new Set(rows.flatMap((row) => row.enforcementPaths));
}

// The one approval record (owner decision): a same-day (CT) row in
// data/agent/gravity-amendments.jsonl from a principal, with a nonempty reason
// in the principal's words. It replaced a separate approval file, impact note
// and amendment big-decisions row that repeated the same facts. Unparseable
// lines never count.
function principalApprovalRows(ledgerText, date) {
  const rows = [];
  for (const line of String(ledgerText || '').split(/\r?\n/).filter(Boolean)) {
    try {
      const row = JSON.parse(line);
      if (
        String(row.date || '').startsWith(date) &&
        PRINCIPALS.has(String(row.approvedBy || '').toLowerCase()) &&
        String(row.reason || '').trim()
      ) {
        rows.push(row);
      }
    } catch {
      /* unparseable ledger lines never approve */
    }
  }
  return rows;
}

function readPrincipalApprovalRows(ledgerPath, date) {
  if (!fs.existsSync(ledgerPath)) return [];
  return principalApprovalRows(fs.readFileSync(ledgerPath, 'utf8'), date);
}

function evaluateGravityChange({
  root,
  changedFiles = [],
  now = new Date(),
  gravityText,
} = {}) {
  const repoRoot = path.resolve(root || path.join(__dirname, '..', '..'));
  const gravityPath = path.join(repoRoot, 'memory', 'AMY_GRAVITY.md');
  const text =
    gravityText === undefined ? fs.readFileSync(gravityPath, 'utf8') : String(gravityText);
  const structure = gravityStructure(text);
  if (!structure.ok) {
    return { ok: false, classification: 'invalid-gravity-index', structure, reasons: ['gravity-index-invalid'] };
  }
  if (!unitIndependenceAuthorityProtected(repoRoot, structure.rows)) {
    return {
      ok: false,
      classification: 'invalid-gravity-index',
      structure,
      reasons: ['unit-independence-authority-link-invalid'],
    };
  }
  const normalized = [...new Set(changedFiles.map(normalizePath))];
  const authority = semanticAuthorityPaths(structure.rows);
  const enforcement = enforcementPaths(structure.rows);
  const semanticFiles = normalized.filter((file) => authority.has(file));
  const methodFiles = normalized.filter((file) => enforcement.has(file) && !authority.has(file));
  if (!semanticFiles.length) {
    return {
      ok: true,
      classification: methodFiles.length ? 'method-only' : 'ordinary',
      semanticFiles,
      methodFiles,
      structure,
      reasons: [],
    };
  }

  const date = ctDateString(now);
  const ledgerPath = path.join(repoRoot, 'data', 'agent', 'gravity-amendments.jsonl');
  const approvals = readPrincipalApprovalRows(ledgerPath, date);
  const reasons = approvals.length ? [] : ['approval-missing'];
  return {
    ok: reasons.length === 0,
    classification: 'semantic',
    semanticFiles,
    methodFiles,
    structure,
    ledgerPath,
    approvals,
    reasons,
  };
}

module.exports = {
  PRINCIPALS,
  ctDateString,
  declaredRatifiedCount,
  enforcementPaths,
  evaluateGravityChange,
  gravityStructure,
  parseGravity,
  principalApprovalRows,
  readPrincipalApprovalRows,
  semanticAuthorityPaths,
  UNIT_INDEPENDENCE_AUTHORITY,
  unitIndependenceAuthorityProtected,
};
