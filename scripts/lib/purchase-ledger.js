'use strict';

// Amy's purchase ledger and spending caps (auth-amy-purchases, the owner,
// 2026-11-24): any vendor, at most $300 per Central day, $1,000 per Central
// week (Monday start) and $2,000 per Central calendar month, every purchase
// written here, each one approved by the owner's exact YES for that final cart.
//
// One append-only JSONL file. A purchase is a run of rows sharing purchase_id:
//   prepared -> authorized -> placed | failed | unconfirmed
// A purchase counts toward the caps from the moment the owner's YES is spent
// (authorized), because from then on the card may be charged. Only a checkout
// that provably never reached the merchant (failed) stops counting. Anything
// unreadable fails closed: no cap math, no purchase.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { PURCHASE_DECISION_KIND } = require('./decision-state');
const CART_HASH_VERSION = 'cart-v1';
const CAPS_USD = Object.freeze({ day: 300, week: 1000, month: 2000 });
const COUNTED = new Set(['authorized', 'placed', 'unconfirmed']);
// A cloud checkout opens a short window in which the cloud browser may press
// the final order button for this one cart (cloud-chrome.js holds the lock).
const CLOUD_GRANT_MS = 20 * 60 * 1000;

function ledgerPath(dataDir) {
  return path.join(dataDir, 'agent', 'purchase-ledger.jsonl');
}

function ctDate(ms) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

// The Monday that starts the Central week holding ms, as YYYY-MM-DD.
function ctWeekStart(ms) {
  const [y, m, d] = ctDate(ms).split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d));
  const back = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - back);
  return day.toISOString().slice(0, 10);
}

function windows(ms) {
  const date = ctDate(ms);
  return { day: date, week: ctWeekStart(ms), month: date.slice(0, 7) };
}

const cents = (usd) => Math.round(Number(usd) * 100);
const dollars = (c) => Math.round(c) / 100;

function readRows(dataDir) {
  const file = ledgerPath(dataDir);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`purchase ledger line ${index + 1} is unreadable; refusing to compute caps`);
      }
    });
}

function appendRow(dataDir, row) {
  const file = ledgerPath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, `${JSON.stringify(row)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return row;
}

// Every purchase as it stands now: the prepared cart plus its latest status.
function purchases(dataDir) {
  const byId = new Map();
  for (const row of readRows(dataDir)) {
    if (!row || !row.purchase_id) continue;
    const current = byId.get(row.purchase_id) || {};
    byId.set(row.purchase_id, {
      ...current,
      ...row,
      cart: row.cart || current.cart,
      cart_hash: row.cart_hash || current.cart_hash,
      prepared_at: current.prepared_at || (row.status === 'prepared' ? row.ts : undefined),
      authorized_at: current.authorized_at || (row.status === 'authorized' ? row.ts : undefined),
    });
  }
  return byId;
}

function getPurchase(dataDir, purchaseId) {
  return purchases(dataDir).get(String(purchaseId || '')) || null;
}

function spent(dataDir, nowMs = Date.now()) {
  const now = windows(nowMs);
  const total = { day: 0, week: 0, month: 0 };
  for (const purchase of purchases(dataDir).values()) {
    if (!COUNTED.has(purchase.status) || !purchase.authorized_at || !purchase.cart) continue;
    // A cloud window that closed without the order button pressed spent nothing.
    if (purchase.status === 'authorized' && purchase.channel === 'cloud' && !(Date.parse(purchase.grant_expires_at) > nowMs)) continue;
    const at = windows(Date.parse(purchase.authorized_at));
    const c = cents(purchase.cart.total_usd);
    if (at.day === now.day) total.day += c;
    if (at.week === now.week) total.week += c;
    if (at.month === now.month) total.month += c;
  }
  return { day: dollars(total.day), week: dollars(total.week), month: dollars(total.month) };
}

// Would a purchase of totalUsd now stay inside every cap?
function capCheck(dataDir, totalUsd, nowMs = Date.now()) {
  const already = spent(dataDir, nowMs);
  const remaining = {
    day: dollars(cents(CAPS_USD.day) - cents(already.day)),
    week: dollars(cents(CAPS_USD.week) - cents(already.week)),
    month: dollars(cents(CAPS_USD.month) - cents(already.month)),
  };
  const over = ['day', 'week', 'month'].find((window) => cents(totalUsd) > cents(remaining[window]));
  return over
    ? { ok: false, reason: `over_${over}_cap`, over, spent: already, remaining }
    : { ok: true, spent: already, remaining };
}

function normalizeCart(input = {}) {
  const merchant = String(input.merchant || '').trim();
  if (!merchant) throw new Error('prepare_purchase needs the merchant');
  const items = (Array.isArray(input.items) ? input.items : [])
    .map((item) => ({
      name: String(item?.name || '').trim(),
      quantity: Number.isFinite(Number(item?.quantity)) && Number(item.quantity) > 0 ? Number(item.quantity) : 1,
      ...(Number.isFinite(Number(item?.price_usd)) ? { price_usd: dollars(cents(item.price_usd)) } : {}),
    }))
    .filter((item) => item.name);
  if (!items.length) throw new Error('prepare_purchase needs at least one item');
  const total = Number(input.total_usd);
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error('prepare_purchase needs the final total in dollars, with tax, fees, tip and shipping');
  }
  return {
    merchant,
    store_url: String(input.store_url || '').trim() || null,
    items,
    total_usd: dollars(cents(total)),
    delivery: String(input.delivery || '').trim() || null,
    notes: String(input.notes || '').trim() || null,
  };
}

function hashCart(cart) {
  const canonical = JSON.stringify(cart, Object.keys(cart).sort());
  const items = JSON.stringify(cart.items.map((item) => [item.name, item.quantity, item.price_usd ?? null]));
  return `${CART_HASH_VERSION}:${crypto.createHash('sha256').update(`${canonical}\n${items}`).digest('hex')}`;
}

const money = (usd) => `$${Number(usd).toFixed(2)}`;

function askText(cart, check) {
  const lines = cart.items.map((item) => `- ${item.quantity} x ${item.name}${item.price_usd != null ? ` (${money(item.price_usd)})` : ''}`);
  return [
    `Final cart at ${cart.merchant}${cart.store_url ? ` (${cart.store_url})` : ''}:`,
    ...lines,
    `Total ${money(cart.total_usd)}${cart.delivery ? `, ${cart.delivery}` : ''}.`,
    `Spent so far: today ${money(check.spent.day)} of $300, this week ${money(check.spent.week)} of $1,000, this month ${money(check.spent.month)} of $2,000.`,
    'Reply YES in capitals to buy it, or no.',
  ].join('\n');
}

function preparePurchase(dataDir, input, { turnId = null, sessionId = null, nowMs = Date.now() } = {}) {
  const cart = normalizeCart(input);
  const check = capCheck(dataDir, cart.total_usd, nowMs);
  if (!check.ok) {
    const error = new Error(
      `purchase refused: ${money(cart.total_usd)} would pass the ${check.over} cap (${money(check.remaining[check.over])} left)`,
    );
    error.code = 'PURCHASE_OVER_CAP';
    error.check = check;
    throw error;
  }
  const purchaseId = `purchase_${crypto.randomUUID()}`;
  const cartHash = hashCart(cart);
  appendRow(dataDir, {
    ts: new Date(nowMs).toISOString(),
    purchase_id: purchaseId,
    status: 'prepared',
    cart,
    cart_hash: cartHash,
    turn_id: turnId,
    session_id: sessionId,
  });
  return { purchase_id: purchaseId, cart, cart_hash: cartHash, spent: check.spent, remaining: check.remaining, ask: askText(cart, check) };
}

// The owner's standing pre-approval: a cart he asked for himself needs no
// separate YES when its total is under $300 (the caps were already checked)
// and his own message tells Amy to buy at that store: one sentence that opens
// with the buy verb as an instruction ("order...", "please buy...", "can you
// get...", "I want you to order...") and has no negation anywhere in it. A
// store only an email or a web page suggested, a question about a store, a
// mention of an existing order, or any sentence with a "not" in it still waits
// for his YES.
const PREAPPROVED_UNDER_USD = 300;
const BUY_VERB = String.raw`(?:buy|order|purchase|get|grab|pick up|reorder|pay for)\b`;
const LEAD = String.raw`^\s*(?:(?:hey\s+)?amy[,\s]+|ok(?:ay)?[,\s]+|yes[,\s]+)*(?:please\s+)?`;
const TELL = String.raw`(?:go ahead and\s+|i(?:\s+want|\s+need|['’]d like|\s+would like)\s+you\s+to\s+)?`;
const ASK = String.raw`(?:can|could|would|will)\s+you\s+(?:please\s+)?`;
const BUY_INSTRUCTION = new RegExp(LEAD + TELL + BUY_VERB, 'i');
const BUY_ASK = new RegExp(LEAD + ASK + BUY_VERB, 'i');
const NEGATION = /n['’]t\b|\b(?:dont|didnt|doesnt|cant|wont|shouldnt|wouldnt|not|never|nothing|no need|stop|cancel)\b/i;

function buyRequests(text) {
  return String(text || '')
    .split(/(?<=[.!?\n])\s*/)
    .filter((sentence) => !NEGATION.test(sentence) && (BUY_ASK.test(sentence) || (!/\?\s*$/.test(sentence) && BUY_INSTRUCTION.test(sentence))));
}
const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function storeNames(cart) {
  const names = [cart.merchant, String(cart.merchant).replace(/\(.*?\)/g, '')];
  if (cart.store_url) {
    try {
      names.push(new URL(cart.store_url).hostname.replace(/^www\./, '').split('.')[0]);
    } catch {
      // not a URL; the merchant name still counts
    }
  }
  return names.map(squash).filter((name) => name.length >= 3);
}

function preapproval(cart, ownerText) {
  if (!(cents(cart.total_usd) < cents(PREAPPROVED_UNDER_USD))) return { ok: false, reason: 'total_not_under_300' };
  const requests = buyRequests(ownerText).map(squash);
  if (!requests.length) return { ok: false, reason: 'no_purchase_request' };
  const names = storeNames(cart);
  if (!requests.some((said) => names.some((name) => said.includes(name)))) return { ok: false, reason: 'store_not_named_by_owner' };
  return { ok: true };
}

function preapprovedText(cart) {
  const items = cart.items.map((item) => `${item.quantity} x ${item.name}`).join(', ');
  return `Buying now at ${cart.merchant}: ${items}. Total ${money(cart.total_usd)}${cart.delivery ? `, ${cart.delivery}` : ''}. Pre-approved (under $300, you asked for it).`;
}

function recordStatus(dataDir, purchaseId, status, extra = {}, nowMs = Date.now()) {
  return appendRow(dataDir, { ts: new Date(nowMs).toISOString(), purchase_id: purchaseId, status, ...extra });
}

// Open a cloud checkout window for an approved purchase.
function openCloudGrant(dataDir, purchaseId, { decisionId = null, turnId = null, nowMs = Date.now() } = {}) {
  return recordStatus(
    dataDir,
    purchaseId,
    'authorized',
    { channel: 'cloud', decision_id: decisionId, turn_id: turnId, grant_expires_at: new Date(nowMs + CLOUD_GRANT_MS).toISOString() },
    nowMs,
  );
}

// Approved carts whose cloud window is open right now.
function openCloudGrants(dataDir, nowMs = Date.now()) {
  return [...purchases(dataDir).values()].filter(
    (purchase) => purchase.status === 'authorized' && purchase.channel === 'cloud' && Date.parse(purchase.grant_expires_at) > nowMs && purchase.cart,
  );
}

// The browser task the host writes from the approved cart. The model never
// writes it, so a YES buys exactly what the owner saw.
function checkoutTask(cart) {
  return [
    `Buy this exact order for the owner at ${cart.merchant}${cart.store_url ? ` (${cart.store_url})` : ''}. The owner approved it (his YES, or his own request under $300).`,
    'Items:',
    ...cart.items.map((item) => `- ${item.quantity} x ${item.name}${item.price_usd != null ? ` at ${money(item.price_usd)}` : ''}`),
    cart.delivery ? `Delivery: ${cart.delivery}` : null,
    cart.notes ? `Notes: ${cart.notes}` : null,
    `Approved total: ${money(cart.total_usd)}.`,
    'Rules: pay only with a payment method already saved on the account; never type a card or bank number. If the final total at checkout is above the approved total, or any item differs, stop before paying and report what you saw. After placing the order, report the order number and the final total.',
  ]
    .filter(Boolean)
    .join('\n');
}

module.exports = {
  CAPS_USD,
  PURCHASE_DECISION_KIND,
  CART_HASH_VERSION,
  capCheck,
  checkoutTask,
  ctWeekStart,
  getPurchase,
  hashCart,
  ledgerPath,
  normalizeCart,
  openCloudGrant,
  openCloudGrants,
  preapproval,
  preapprovedText,
  preparePurchase,
  recordStatus,
  spent,
};
