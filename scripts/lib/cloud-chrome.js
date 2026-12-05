'use strict';

// Chrome in the cloud (Owner decision: "it should be able to do chrome from
// the cloud not just controlling my desktop when it's on"). One real browser
// runs on the server with its own saved profile, so a site the owner signed in to
// stays signed in, and it works whether or not his PC is on.
//
// Shape: a small host process owns the browser and listens on 127.0.0.1 with a
// fresh token; the cloud_browser capability talks to it one step at a time
// (open, view, click, type, select, press, scroll, back, screenshot). The host
// starts on the first step and closes itself after 20 idle minutes.
//
// Safety, enforced here and not by the model:
// - Every request the page makes goes through the same public-address guard as
//   cloud_browse, so the browser can never reach the server itself, the cloud
//   metadata service or a private network.
// - It never types a card number and never types into a password field; signing
//   in is the owner's step.
// - The final order button ("Place order", "Buy now", "Pay now" ...) is locked.
//   It opens only for a purchase the owner approved with his exact YES
//   (auth-amy-purchases), and only when the total on the page is at or under the
//   approved total.
//
// Signing in is the owner's step, so the host also takes the owner's own input: the
// owner_* actions (frame, click, type, key, scroll, open, back) behind the sign-in
// screen in cloud-chrome-sign-in.js. They run only while a live owner session
// exists (startOwnerSession) and only with its token, which reaches nobody but
// the screen the owner opened. act(), Amy's path, refuses every owner_* action.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const IDLE_MS = 20 * 60 * 1000;
const ACTION_MS = 60 * 1000;
const START_MS = 45 * 1000;
const TEXT_MAX = 6000;
const ELEMENTS_MAX = 150;
const HOST_SCRIPT = path.join(__dirname, '..', 'cloud-chrome-host.js');
const ACTIONS = new Set(['status', 'open', 'view', 'click', 'type', 'select', 'press', 'scroll', 'back', 'screenshot', 'close']);
const KEYS = new Set(['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Backspace', 'Space']);
const OWNER_ACTIONS = new Set(['owner_frame', 'owner_click', 'owner_type', 'owner_key', 'owner_scroll', 'owner_open', 'owner_back']);
const OWNER_KEYS = new Set(['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);
const OWNER_TEXT_MAX = 500;
const VIEWPORT = { width: 1280, height: 900 };

const FINAL_ORDER =
  /\b(?:place (?:your |my |the )?order|buy now|buy it now|complete (?:my |your |the )?(?:purchase|order|checkout)|submit (?:your |my )?order|pay now|confirm (?:and pay|(?:your |my )?(?:order|purchase|payment))|place order and pay|checkout now|order now|purchase now|pay \$)/i;
const TOTAL_LINE =
  /(?:order total|grand total|estimated total|total due|total to pay|amount due|you pay|total)\s*(?:\([^)]{0,30}\))?\s*:?\s*(?:US\s?)?\$\s?([\d,]+\.\d{2})/gi;

function stateDir(dataDir) {
  return path.join(dataDir, 'cloud-chrome');
}

function hostFile(dataDir) {
  return path.join(stateDir(dataDir), 'host.json');
}

// ------------------------------------------------------ owner sign-in session

function ownerSessionFile(dataDir) {
  return path.join(stateDir(dataDir), 'owner-session.json');
}

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();

// One live session at a time; only its hash is saved, never the token.
function startOwnerSession(dataDir, { ttlMs = 20 * 60 * 1000, nowMs = Date.now() } = {}) {
  fs.mkdirSync(stateDir(dataDir), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('base64url');
  const record = { hash: digest(token).toString('hex'), expires_at: nowMs + ttlMs };
  const tmp = `${ownerSessionFile(dataDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, ownerSessionFile(dataDir));
  return { token, expires_at: record.expires_at };
}

function ownerSessionValid(dataDir, token, nowMs = Date.now()) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(ownerSessionFile(dataDir), 'utf8'));
  } catch {
    return false;
  }
  if (!record || typeof record.hash !== 'string' || !(nowMs < Number(record.expires_at))) return false;
  const want = Buffer.from(record.hash, 'hex');
  const given = digest(token || '');
  return want.length === given.length && crypto.timingSafeEqual(want, given);
}

// Ends the session only if it is still the one this token opened.
function endOwnerSession(dataDir, token) {
  if (ownerSessionValid(dataDir, token, 0)) fs.rmSync(ownerSessionFile(dataDir), { force: true });
}

// Which host action runs for a request: an owner_* action needs the live owner
// session's token; anything else must be one of Amy's steps.
function pickHostRun(body, { dataDir, actions, ownerActions, nowMs = Date.now() }) {
  const action = String(body?.action || '');
  if (OWNER_ACTIONS.has(action)) {
    if (!ownerSessionValid(dataDir, body.owner_token, nowMs)) return { status: 403, error: 'no live owner sign-in session' };
    return { run: ownerActions[action] };
  }
  if (!ACTIONS.has(action) || !Object.hasOwn(actions, action)) return { status: 400, error: 'unknown action' };
  return { run: actions[action] };
}

// A new release restarts the host so it never runs code older than the caller.
function codeVersion() {
  const hash = crypto.createHash('sha256');
  for (const file of [__filename, HOST_SCRIPT]) {
    try {
      hash.update(fs.readFileSync(file));
    } catch {
      hash.update(file);
    }
  }
  return hash.digest('hex').slice(0, 16);
}

function luhnOk(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

// A card or bank number typed anywhere: 13 to 19 digits, with or without
// spaces or dashes, that passes the card checksum, or any run of 9+ digits
// next to card or bank words.
function looksLikeCardNumber(text) {
  const value = String(text || '');
  for (const run of value.match(/\d[\d -]{11,22}\d/g) || []) {
    const digits = run.replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnOk(digits)) return true;
  }
  return /\b(?:card|cvv|cvc|routing|account)\b/i.test(value) && /\d{9,}/.test(value.replace(/[ -]/g, ''));
}

function isFinalOrderLabel(label) {
  return FINAL_ORDER.test(String(label || '').replace(/\s+/g, ' '));
}

// The largest "total" amount on the page: when a page shows an items total and
// an order total, the order total is the larger, and comparing the larger one
// to the approved total is the cautious choice.
function pageTotalUsd(text) {
  let best = null;
  for (const match of String(text || '').matchAll(TOTAL_LINE)) {
    const value = Number(match[1].replace(/,/g, ''));
    if (Number.isFinite(value) && (best == null || value > best)) best = value;
  }
  return best;
}

// The final-click rule, separate from the browser so it can be tested alone.
// A plain "Submit", "Continue" or "Confirm" on a checkout page can place the
// order too, so on a page that shows a payment step it counts as final.
const CHECKOUT_PAGE = /\b(?:checkout|check out|payment method|place (?:your )?order|order summary|order total)\b/i;
const GENERIC_SUBMIT = /^\W*(?:submit|continue|confirm|complete|finish|pay|order|done|next)\b(?! shopping)/i;

function isFinalClick(label, pageText) {
  const text = String(label || '').replace(/\s+/g, ' ').trim();
  return isFinalOrderLabel(text) || (GENERIC_SUBMIT.test(text) && CHECKOUT_PAGE.test(String(pageText || '')) && pageTotalUsd(pageText) != null);
}

function finalClickVerdict({ label, pageText, allowFinal, maxTotalUsd }) {
  if (!isFinalClick(label, pageText)) return { final: false, allow: true };
  if (!allowFinal) {
    return { final: true, allow: false, reason: 'final_order_button_locked', summary: `"${String(label).slice(0, 60)}" places an order. It stays locked until this exact cart is approved (prepare_purchase, then purchase_checkout).` };
  }
  const total = pageTotalUsd(pageText);
  if (total == null) {
    return { final: true, allow: false, reason: 'total_not_visible', summary: 'The order total is not visible on this page, so the order was not placed. Scroll to the total and try again.' };
  }
  if (Math.round(total * 100) > Math.round(Number(maxTotalUsd) * 100)) {
    return { final: true, allow: false, reason: 'total_above_approved', total_seen_usd: total, summary: `The page total $${total.toFixed(2)} is above the $${Number(maxTotalUsd).toFixed(2)} the owner approved, so the order was not placed.` };
  }
  return { final: true, allow: true, total_seen_usd: total };
}

// Enter in a field, or Enter or Space on a focused button, can place an order
// just as a click can, but it carries no approved cart. So on an order page,
// or where the focused element or its form's buttons read as the order button,
// the keyboard is refused and the order button has to be clicked, which goes
// through finalClickVerdict.
function keyboardSubmitVerdict({ labels = [], pageText }) {
  const orderPage = CHECKOUT_PAGE.test(String(pageText || '')) && pageTotalUsd(pageText) != null;
  if (!orderPage && !labels.some((label) => isFinalClick(label, pageText))) return { allow: true };
  return { allow: false, reason: 'keyboard_submit_on_order_page', summary: 'On an order page Amy never submits with the keyboard. Click the order button, so the approved-cart check runs.' };
}

// Runs in the page: the focused element (or the given one) and its form's
// buttons, as labels for keyboardSubmitVerdict.
/* istanbul ignore next */
function submitLabels(el) {
  const target = el || document.activeElement;
  const text = (node) => (node.getAttribute('aria-label') || node.innerText || node.value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const form = target && target.closest ? target.closest('form') : null;
  const nodes = [target, ...(form ? form.querySelectorAll('button, input[type=submit], input[type=image]') : [])];
  return nodes.filter((node) => node && node.getAttribute).map(text);
}

async function keyboardSubmitRefusal(page, target = null) {
  const labels = await (target ? target.evaluate(submitLabels) : page.evaluate(submitLabels)).catch(() => []);
  const pageText = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
  const verdict = keyboardSubmitVerdict({ labels, pageText });
  return verdict.allow ? null : { ok: false, final_order_button: true, ...verdict };
}

// ---------------------------------------------------------------- host side

// Runs in the page: marks what can be clicked or typed with data-amy-ref and
// describes it, so the model acts by ref and never by guessing coordinates.
/* istanbul ignore next */
function describePage(max) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const labelOf = (el) =>
    (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100);
  const selector = 'a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=checkbox], [role=radio], [role=tab], [role=menuitem], [role=option], [contenteditable=true]';
  document.querySelectorAll('[data-amy-ref]').forEach((el) => el.removeAttribute('data-amy-ref'));
  const out = [];
  let n = 0;
  for (const el of document.querySelectorAll(selector)) {
    if (out.length >= max) break;
    if (!visible(el)) continue;
    n += 1;
    const ref = `r${n}`;
    el.setAttribute('data-amy-ref', ref);
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const item = { ref, kind: el.getAttribute('role') || (tag === 'input' ? `input:${type || 'text'}` : tag), label: labelOf(el) };
    if (type === 'password') item.label = '(password field)';
    if (tag === 'a' && el.href) item.href = String(el.href).slice(0, 300);
    else if ((tag === 'input' || tag === 'textarea') && el.value && type !== 'password') item.value = String(el.value).slice(0, 60);
    if (tag === 'select') item.options = Array.from(el.options).slice(0, 15).map((o) => o.text.trim().slice(0, 40));
    if (el.disabled) item.disabled = true;
    out.push(item);
  }
  return {
    elements: out,
    text: document.body ? document.body.innerText : '',
    password_field: Boolean(document.querySelector('input[type=password]')),
  };
}

async function readView(page) {
  const described = await page.evaluate(describePage, ELEMENTS_MAX).catch(() => ({ elements: [], text: '', password_field: false }));
  const text = String(described.text || '');
  const title = await page.title().catch(() => '');
  const url = page.url();
  const signIn = described.password_field || /\b(sign in|log in|login)\b/i.test(title) || /\/(?:login|signin|sign-in|ap\/signin)\b/i.test(url);
  return {
    ok: true,
    url,
    title,
    text: text.slice(0, TEXT_MAX),
    ...(text.length > TEXT_MAX ? { text_truncated: true } : {}),
    elements: described.elements,
    ...(signIn ? { needs_sign_in: true, sign_in_note: 'This page wants the owner to sign in. Amy never types passwords; tell the owner which site needs a sign-in. He signs in once on the cloud browser sign-in screen, opened from his PC (scripts/cloud-browser-sign-in.js), and it stays signed in.' } : {}),
  };
}

async function settle(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
}

function makeActions({ getPage, reader, lookup }) {
  const element = async (page, ref) => {
    if (!/^r\d{1,4}$/.test(String(ref || ''))) throw new Error('ref must look like r12, from the last view');
    const locator = page.locator(`[data-amy-ref="${ref}"]`).first();
    if ((await locator.count()) === 0) throw new Error(`no element ${ref} on the page now; call view again`);
    return locator;
  };
  return {
    status: async () => {
      const page = await getPage();
      return { ok: true, url: page.url(), title: await page.title().catch(() => '') };
    },
    open: async ({ url }) => {
      const checked = await reader.assertPublicUrl(String(url || ''), { lookup });
      const page = await getPage();
      await page.goto(checked.toString(), { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await settle(page);
      return readView(page);
    },
    view: async () => readView(await getPage()),
    click: async ({ ref, allow_final: allowFinal, max_total_usd: maxTotalUsd }) => {
      const page = await getPage();
      const target = await element(page, ref);
      const label = await target.evaluate((el) => (el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 120));
      const pageText = await page.evaluate(() => (document.body ? document.body.innerText : ''));
      const verdict = finalClickVerdict({ label, pageText, allowFinal: allowFinal === true, maxTotalUsd });
      if (!verdict.allow) return { ok: false, final_order_button: true, label, ...verdict };
      await target.click({ timeout: 15_000 });
      await settle(page);
      const view = await readView(await getPage());
      return verdict.final ? { ...view, final_click: true, label, total_seen_usd: verdict.total_seen_usd } : view;
    },
    type: async ({ ref, text, submit }) => {
      if (looksLikeCardNumber(text)) return { ok: false, reason: 'card_number_refused', summary: 'Amy never types a card or bank number. Use a payment method already saved on the account.' };
      const page = await getPage();
      const target = await element(page, ref);
      const type = await target.evaluate((el) => (el.getAttribute('type') || '').toLowerCase());
      if (type === 'password') return { ok: false, reason: 'password_refused', summary: 'Amy never types passwords. Signing in is the owner\'s step.' };
      await target.fill(String(text ?? ''), { timeout: 15_000 });
      if (submit === true) {
        const refused = await keyboardSubmitRefusal(page, target);
        if (refused) return refused;
        await target.press('Enter');
      }
      await settle(page);
      return readView(page);
    },
    select: async ({ ref, value }) => {
      const page = await getPage();
      const target = await element(page, ref);
      await target.selectOption({ label: String(value ?? '') }).catch(() => target.selectOption(String(value ?? '')));
      await settle(page);
      return readView(page);
    },
    press: async ({ key }) => {
      if (!KEYS.has(String(key))) throw new Error(`key must be one of ${[...KEYS].join(', ')}`);
      const page = await getPage();
      if (key === 'Enter' || key === 'Space') {
        const refused = await keyboardSubmitRefusal(page);
        if (refused) return refused;
      }
      await page.keyboard.press(key === 'Space' ? ' ' : key);
      await settle(page);
      return readView(page);
    },
    scroll: async ({ direction }) => {
      const page = await getPage();
      await page.mouse.wheel(0, direction === 'up' ? -800 : 800);
      await page.waitForTimeout(400);
      return readView(page);
    },
    back: async () => {
      const page = await getPage();
      await page.goBack({ timeout: 15_000 }).catch(() => {});
      await settle(page);
      return readView(page);
    },
    screenshot: async ({ path: shot }) => {
      if (!path.isAbsolute(String(shot || '')) || !/\.png$/i.test(shot)) throw new Error('screenshot needs an absolute .png path');
      const page = await getPage();
      await page.screenshot({ path: shot, fullPage: false });
      return { ok: true, url: page.url(), screenshot: shot };
    },
  };
}

// The owner's own input from the sign-in screen: a picture of the page, and clicks,
// typing and keys at what he sees. His typing may go into a password field; it
// is never logged or returned.
function makeOwnerActions({ getPage, reader, lookup }) {
  const brief = async (page) => {
    await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => {});
    return { ok: true };
  };
  return {
    owner_frame: async () => {
      const page = await getPage();
      const shot = await page.screenshot({ type: 'jpeg', quality: 60 });
      return { ok: true, url: page.url(), title: await page.title().catch(() => ''), width: VIEWPORT.width, height: VIEWPORT.height, jpeg: Buffer.from(shot).toString('base64') };
    },
    owner_click: async ({ x, y }) => {
      const px = Number(x);
      const py = Number(y);
      if (!(px >= 0 && px <= VIEWPORT.width && py >= 0 && py <= VIEWPORT.height)) throw new Error('click is outside the page');
      const page = await getPage();
      await page.mouse.click(px, py);
      return brief(page);
    },
    owner_type: async ({ text }) => {
      const value = String(text ?? '');
      if (value.length < 1 || value.length > OWNER_TEXT_MAX) throw new Error(`type 1 to ${OWNER_TEXT_MAX} characters at a time`);
      const page = await getPage();
      await page.keyboard.type(value, { delay: 15 });
      return { ok: true };
    },
    owner_key: async ({ key }) => {
      if (!OWNER_KEYS.has(String(key))) throw new Error(`key must be one of ${[...OWNER_KEYS].join(', ')}`);
      const page = await getPage();
      await page.keyboard.press(String(key));
      return brief(page);
    },
    owner_scroll: async ({ dy }) => {
      const delta = Math.max(-2000, Math.min(2000, Number(dy) || 0));
      const page = await getPage();
      await page.mouse.wheel(0, delta);
      return { ok: true };
    },
    owner_open: async ({ url }) => {
      const checked = await reader.assertPublicUrl(String(url || ''), { lookup });
      const page = await getPage();
      await page.goto(checked.toString(), { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await settle(page);
      return { ok: true, url: page.url(), title: await page.title().catch(() => '') };
    },
    owner_back: async () => {
      const page = await getPage();
      await page.goBack({ timeout: 15_000 }).catch(() => {});
      return brief(page);
    },
  };
}

async function runHost({ dataDir, env = process.env, launch } = {}) {
  const dir = stateDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const reader = require('./public-web-reader.js');
  const dns = require('node:dns');
  let context;
  if (launch) context = await launch();
  else {
    const { chromium } = require('playwright');
    const { hardenedLaunchOptions } = require('./hardened-browser-launch.js');
    context = await chromium.launchPersistentContext(
      path.join(dir, 'profile'),
      hardenedLaunchOptions(
        {
          headless: true,
          // Nothing leaves except through the guard below.
          proxy: { server: 'http://127.0.0.1:9', bypass: '' },
          args: [...reader.BROWSE_LAUNCH_OPTIONS.args],
          acceptDownloads: false,
          serviceWorkers: 'block',
          viewport: VIEWPORT,
          locale: 'en-US',
          timezoneId: 'America/Chicago',
        },
        { loggedIn: true, env },
      ),
    );
  }
  const checked = new Map();
  const allowed = (requestUrl) => {
    let host;
    try {
      host = new URL(requestUrl).host;
    } catch {
      return Promise.resolve(false);
    }
    if (!checked.has(host)) checked.set(host, reader.assertPublicUrl(requestUrl, { lookup: dns.lookup }).then(() => true, () => false));
    return checked.get(host);
  };
  if (typeof context.routeWebSocket === 'function') await context.routeWebSocket(/.*/, (socket) => socket.close());
  await context.route('**/*', async (route) => {
    const requestUrl = route.request().url();
    if (/^(?:data|blob|about):/i.test(requestUrl)) return route.continue();
    if (await allowed(requestUrl)) {
      try {
        return await reader.fulfillThroughGuard(route, { lookup: dns.lookup });
      } catch {
        // Refused at connect time or the site failed: the page loads without it.
      }
    }
    return route.abort('blockedbyclient').catch(() => {});
  });

  // A normal Chrome user agent: "HeadlessChrome" gets most stores to refuse.
  const fixAgent = async (page) => {
    try {
      const agent = await page.evaluate(() => navigator.userAgent);
      if (/HeadlessChrome/.test(agent)) {
        const session = await context.newCDPSession(page);
        await session.send('Network.setUserAgentOverride', { userAgent: agent.replace('HeadlessChrome', 'Chrome'), acceptLanguage: 'en-US,en' });
      }
    } catch {
      // The page still works; it just says headless.
    }
  };
  let active = context.pages()[0] || null;
  context.on('page', (page) => {
    active = page;
    fixAgent(page);
  });
  const getPage = async () => {
    if (!active || active.isClosed()) {
      const open = context.pages().filter((p) => !p.isClosed());
      active = open[open.length - 1] || (await context.newPage());
    }
    return active;
  };
  if (active) await fixAgent(active);

  const token = crypto.randomBytes(24).toString('hex');
  const actions = makeActions({ getPage, reader, lookup: dns.lookup });
  const ownerActions = makeOwnerActions({ getPage, reader, lookup: dns.lookup });
  let idle;
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    clearTimeout(idle);
    try {
      const info = JSON.parse(fs.readFileSync(hostFile(dataDir), 'utf8'));
      if (info.pid === process.pid) fs.rmSync(hostFile(dataDir), { force: true });
    } catch {
      // Already gone.
    }
    await context.close().catch(() => {});
    server.close();
    setTimeout(() => process.exit(0), 500).unref();
  };
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(shutdown, IDLE_MS);
  };
  let queue = Promise.resolve();
  const server = http.createServer((req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const given = Buffer.from(String(req.headers['x-cloud-chrome-token'] || ''));
    const want = Buffer.from(token);
    if (req.method !== 'POST' || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return reply(403, { ok: false });
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      touch();
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return reply(400, { ok: false, error: 'bad json' });
      }
      if (body.action === 'close') {
        reply(200, { ok: true, closed: true });
        return shutdown();
      }
      const picked = pickHostRun(body, { dataDir, actions, ownerActions });
      if (!picked.run) return reply(picked.status, { ok: false, error: picked.error });
      const run = picked.run;
      // One step at a time: two steps racing on one page click the wrong thing.
      queue = queue.then(async () => {
        try {
          reply(200, await run(body));
        } catch (error) {
          reply(200, { ok: false, error: String(error?.message || error).slice(0, 400) });
        }
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const info = { pid: process.pid, port: server.address().port, token, version: codeVersion(), started_at: new Date().toISOString() };
  const tmp = `${hostFile(dataDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  fs.renameSync(tmp, hostFile(dataDir));
  touch();
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return { info, shutdown };
}

// -------------------------------------------------------------- client side

function post(info, body, timeoutMs = ACTION_MS) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(
      { host: '127.0.0.1', port: info.port, method: 'POST', path: '/act', headers: { 'content-type': 'application/json', 'content-length': data.length, 'x-cloud-chrome-token': info.token } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('the cloud browser did not answer in time')));
    req.on('error', reject);
    req.end(data);
  });
}

function readHost(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(hostFile(dataDir), 'utf8'));
  } catch {
    return null;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ensureHost(dataDir, { spawnHost = defaultSpawnHost } = {}) {
  const current = readHost(dataDir);
  if (current && alive(current.pid)) {
    if (current.version === codeVersion()) {
      const ping = await post(current, { action: 'status' }, 5_000).catch(() => null);
      if (ping) return current;
    }
    await post(current, { action: 'close' }, 5_000).catch(() => {});
    for (let i = 0; i < 20 && alive(current.pid); i += 1) await sleep(250);
  }
  const lock = path.join(stateDir(dataDir), 'start.lock');
  fs.mkdirSync(stateDir(dataDir), { recursive: true, mode: 0o700 });
  let fd = null;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch {
    const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs || 0);
    if (age > START_MS * 2) {
      fs.rmSync(lock, { force: true });
      fd = fs.openSync(lock, 'wx');
    }
  }
  try {
    if (fd !== null) spawnHost(dataDir);
    const deadline = Date.now() + START_MS;
    while (Date.now() < deadline) {
      const info = readHost(dataDir);
      if (info && alive(info.pid) && info.version === codeVersion() && (!current || info.pid !== current.pid)) return info;
      await sleep(300);
    }
    throw new Error('the cloud browser did not start in time');
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
      fs.rmSync(lock, { force: true });
    }
  }
}

function defaultSpawnHost(dataDir) {
  const log = fs.openSync(path.join(stateDir(dataDir), 'host.log'), 'a', 0o600);
  // Only what a browser needs: no Amy secrets reach the host.
  const keep = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH', 'SB_PLAYWRIGHT_BUNDLED', 'SYSTEMROOT', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE'];
  const env = { SECONDBRAIN_DATA_DIR: dataDir };
  for (const key of keep) if (process.env[key]) env[key] = process.env[key];
  const child = spawn(process.execPath, [HOST_SCRIPT], { detached: true, stdio: ['ignore', log, log], env, windowsHide: true });
  child.unref();
  fs.closeSync(log);
}

async function act(action, args = {}, { dataDir, spawnHost } = {}) {
  if (!ACTIONS.has(action)) throw new Error(`action must be one of ${[...ACTIONS].join(', ')}`);
  if (!dataDir) throw new Error('dataDir is required');
  if (action === 'close') {
    const info = readHost(dataDir);
    if (!info || !alive(info.pid)) return { ok: true, closed: true };
    return post(info, { action: 'close' }, 5_000).catch(() => ({ ok: true, closed: true }));
  }
  const info = await ensureHost(dataDir, { spawnHost });
  return post(info, { ...args, action });
}

// The sign-in screen's path: the owner's own input, carried with the owner token.
async function ownerAct(action, args = {}, { dataDir, ownerToken, spawnHost } = {}) {
  if (!OWNER_ACTIONS.has(action)) throw new Error(`owner action must be one of ${[...OWNER_ACTIONS].join(', ')}`);
  if (!dataDir) throw new Error('dataDir is required');
  if (!ownerToken) throw new Error('ownerToken is required');
  const info = await ensureHost(dataDir, { spawnHost });
  return post(info, { ...args, action, owner_token: ownerToken });
}

module.exports = {
  ACTIONS,
  FINAL_ORDER,
  OWNER_ACTIONS,
  VIEWPORT,
  act,
  endOwnerSession,
  ownerAct,
  ownerSessionValid,
  pickHostRun,
  startOwnerSession,
  describePage,
  finalClickVerdict,
  isFinalClick,
  isFinalOrderLabel,
  keyboardSubmitVerdict,
  looksLikeCardNumber,
  makeActions,
  pageTotalUsd,
  runHost,
  stateDir,
};
