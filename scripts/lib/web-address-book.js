'use strict';

// Which public addresses a session may ask a host door to open.
//
// Amy's chat engine and her build worker both read the owner's memory and both read text
// from outside (mail, pages, search results). If either could also open any address
// it composed, a planted instruction could carry private text out in the address
// itself. So a door opens an address only when the address existed before the model
// wrote it:
//   - it is in the owner's own message, word for word;
//   - a web search returned it, or it is in mail the owner received (both recorded here
//     by the host, as the search ran or the mail was read);
//   - or its host is on the short approved list in config/public-web-sources.json.
// The match is on the whole address, never the host alone, so nothing can be
// appended to an address that passed. The book is a host file no sandbox can write.
//
//   - or it is a link the cloud browser itself read off a page it was allowed to
//     open, on that page's own site (Owner decision: a store found by search
//     could not be shopped past its home page). The host's browser reads the link
//     from the page, so the model never writes it, and the site limit keeps a
//     planted page from widening the book to anywhere else.
// What never counts, because a model can make each one repeat an address it wrote:
// the words that were searched for, a page's text, a reply or a task brief, and
// mail this mailbox sent or holds as a draft.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BOOK_DAYS = 30;
const MAX_ADDRESSES_PER_ROW = 200;
const MAX_ADDRESS_CHARS = 2000;
const ADDRESS = /https?:\/\/[^\s<>"'`\\^{}|]+/gi;

function bookDir(dataDir) {
  return path.join(dataDir, 'agent', 'web-research');
}

function bookFile(dataDir, sessionId) {
  const name = crypto.createHash('sha256').update(String(sessionId || '')).digest('hex').slice(0, 32);
  return path.join(bookDir(dataDir), `${name}.jsonl`);
}

// Every web address written out in a piece of text, without the sentence
// punctuation that follows it.
function addressesIn(text) {
  const found = new Set();
  for (const match of String(text || '').match(ADDRESS) || []) {
    let address = match.replace(/[.,;:!?'"*_~]+$/, '');
    // A closing bracket belongs to the sentence unless the address opened one.
    while (/[)\]]$/.test(address)) {
      const close = address.at(-1);
      const open = close === ')' ? '(' : '[';
      if (address.split(open).length > address.split(close).length - 1) break;
      address = address.slice(0, -1).replace(/[.,;:!?'"*_~]+$/, '');
    }
    if (address.length <= MAX_ADDRESS_CHARS && addressKey(address)) found.add(address);
  }
  return [...found];
}

// What two spellings of one address share: the host and everything after it.
// The scheme, a fragment and a trailing slash are not part of where it points.
function addressKey(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return '';
  return `${host}${url.port ? `:${url.port}` : ''}${url.pathname.replace(/\/+$/, '')}${url.search}`;
}

function record(file, { source, addresses, now = Date.now } = {}) {
  const keys = [...new Set((addresses || []).map(addressKey).filter(Boolean))].slice(0, MAX_ADDRESSES_PER_ROW);
  if (!file || !keys.length) return 0;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date(now()).toISOString(), source: String(source || ''), keys })}\n`, {
    mode: 0o600,
  });
  return keys.length;
}

function knownKeys(file, { now = Date.now, days = BOOK_DAYS } = {}) {
  const keys = new Set();
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return keys;
  }
  const oldest = now() - days * 24 * 60 * 60 * 1000;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (Date.parse(row.at) >= oldest) for (const key of row.keys || []) keys.add(String(key));
    } catch {
      // A torn last line is skipped.
    }
  }
  return keys;
}

// The addresses in the owner's own messages in this session. A task brief, a steer and a
// reply are written by a model and never count.
function ownerKeys(store, sessionId) {
  const keys = new Set();
  if (!sessionId || typeof store?.readEvents !== 'function') return keys;
  let events = [];
  try {
    events = store.readEvents(sessionId);
  } catch {
    return keys;
  }
  for (const event of events) {
    if (event.type !== 'turn_received' || event.turn?.actor?.auth_level !== 'owner_verified') continue;
    for (const address of addressesIn(event.turn.text)) keys.add(addressKey(address));
  }
  return keys;
}

function approvedSources(repoRoot) {
  try {
    const listed = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'public-web-sources.json'), 'utf8')).hosts;
    return (Array.isArray(listed) ? listed : [])
      .map((host) => String(host || '').toLowerCase().replace(/^\.+|\.+$/g, ''))
      .filter((host) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host));
  } catch {
    return [];
  }
}

function hostApproved(hostname, sources) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return (sources || []).some((source) => host === source || host.endsWith(`.${source}`));
}

// The addresses written out in mail the owner received. Mail this mailbox sent, and its
// drafts, can hold words Amy wrote, so they are left out.
function receivedMailAddresses(messages) {
  return (messages || [])
    .filter((message) => {
      const labels = Array.isArray(message?.labelIds) ? message.labelIds : null;
      return labels && !labels.includes('SENT') && !labels.includes('DRAFT');
    })
    .flatMap((message) => addressesIn(message.text));
}

// The links a browsed page holds that stay on that page's site: same host as the
// address that was opened or where it finally landed, ignoring a leading "www.".
function samePageSiteLinks(pageUrls, links) {
  const hostOf = (raw) => {
    try {
      return new URL(String(raw || '').trim()).hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    } catch {
      return '';
    }
  };
  const sites = new Set((pageUrls || []).map(hostOf).filter(Boolean));
  return (links || [])
    .map((link) => String(link?.href ?? link ?? ''))
    .filter((href) => /^https?:/i.test(href) && sites.has(hostOf(href)));
}

// Why an address may be opened: 'owner' (The owner wrote it), 'found' (a search returned
// it or received mail holds it) or 'approved' (its host is listed). Empty when it may not.
function whyAllowed(raw, { owner = new Set(), known = new Set(), sources = [] } = {}) {
  const key = addressKey(raw);
  if (!key) return '';
  if (owner.has(key)) return 'owner';
  if (known.has(key)) return 'found';
  try {
    if (new URL(String(raw).trim()).protocol === 'https:' && hostApproved(new URL(String(raw).trim()).hostname, sources)) return 'approved';
  } catch {
    return '';
  }
  return '';
}

// Everything one door call needs to judge an address for this session.
function sessionAddresses({ dataDir, repoRoot, store, sessionId, now = Date.now }) {
  const file = bookFile(dataDir, sessionId);
  const basis = { owner: ownerKeys(store, sessionId), known: knownKeys(file, { now }), sources: approvedSources(repoRoot) };
  return { file, ...basis, why: (address) => whyAllowed(address, basis) };
}

// A door that takes any address takes it from the owner or from what the host itself saw.
const EXACT = Object.freeze(['owner', 'found']);

const NOT_GIVEN =
  'That address was not in a message from the owner, in mail he received that you read with gmail_read_thread, in a web search result, ' +
  'or on the approved public sources, so it was not opened. Pass it exactly as it was written there, with nothing added. ' +
  'Otherwise search for the page with web_research, or ask the owner to send the link himself.';

module.exports = {
  EXACT,
  NOT_GIVEN,
  receivedMailAddresses,
  addressKey,
  addressesIn,
  approvedSources,
  bookFile,
  hostApproved,
  knownKeys,
  ownerKeys,
  record,
  samePageSiteLinks,
  sessionAddresses,
  whyAllowed,
};
