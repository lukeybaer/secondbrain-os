'use strict';

// The sign-in screen for Chrome in the cloud (Owner decision: a one-time
// sign-in so Amy can work in Quo while his PC is off). Signing in is the owner's
// step: this screen shows him the cloud browser's page as a picture and sends
// his own clicks and typing to it. Amy never sees or types what he types.
//
// It listens only on the server's 127.0.0.1 and is reached through an SSH
// tunnel from the owner's PC, so his password never crosses a plain-HTTP hop or a
// public endpoint. Every data request needs the owner session token, which
// lives in the page's address fragment (never sent in a request line) and then
// in that tab's session storage. The Host header must be the tunnel's own
// address, which stops a DNS-rebinding page from reaching it.

const crypto = require('node:crypto');
const http = require('node:http');

const BODY_MAX = 4096;
const INPUT_KINDS = {
  click: (body) => ['owner_click', { x: body.x, y: body.y }],
  type: (body) => ['owner_type', { text: body.text }],
  key: (body) => ['owner_key', { key: body.key }],
  scroll: (body) => ['owner_scroll', { dy: body.dy }],
  open: (body) => ['owner_open', { url: body.url }],
  back: () => ['owner_back', {}],
};

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();

function pageHtml(nonce) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cloud browser sign-in</title>
<style nonce="${nonce}">
body{margin:0;background:#0f0f0f;color:#e8e8e8;font:14px system-ui,sans-serif}
header,footer{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 12px;background:#111}
#where{flex:1;min-width:200px;color:#9aa;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
button{background:#222;color:#e8e8e8;border:1px solid #333;border-radius:6px;padding:6px 10px;cursor:pointer}
button.done{background:#1f5f3a;border-color:#2c7a4c}
input[type=text],input[type=password],input[type=url]{background:#181818;color:#e8e8e8;border:1px solid #333;border-radius:6px;padding:7px 9px;min-width:220px;flex:1}
main{padding:8px 12px}
#screen{width:100%;max-width:1280px;display:block;border:1px solid #333;cursor:crosshair;background:#fff}
#note{color:#9aa;padding:4px 12px 10px}
#status{color:#c9a227;min-height:1em}
.final{padding:24px}
</style></head><body>
<header>
<button id="back">Back</button>
<span id="where">Connecting...</span>
<input id="url" type="url" placeholder="Open another address" aria-label="Open another address">
<button id="go">Open</button>
<button id="up">Scroll up</button><button id="down">Scroll down</button>
<button id="done" class="done">I'm signed in, close this</button>
</header>
<main><img id="screen" alt="The cloud browser's page. Click where you would click on the real page."></main>
<footer>
<input id="text" type="password" autocomplete="off" placeholder="Click a field above, type here, press Send" aria-label="Text to type">
<label><input id="show" type="checkbox"> show</label>
<button id="send">Send</button>
<button data-key="Enter">Enter</button><button data-key="Tab">Tab</button><button data-key="Backspace">Backspace</button>
<span id="status"></span>
</footer>
<div id="note">This is the cloud browser Amy uses, shown as a picture. What you type goes straight to it and is never saved or shown to Amy. Close this when you are signed in.</div>
<script nonce="${nonce}">
(function () {
  var hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get('t')) { sessionStorage.setItem('signInToken', hash.get('t')); history.replaceState(null, '', location.pathname); }
  var token = sessionStorage.getItem('signInToken') || '';
  var screen = document.getElementById('screen');
  var statusEl = document.getElementById('status');
  var width = 1280, height = 900, busy = false, closed = false;
  function call(path, body) {
    return fetch(path, { method: body ? 'POST' : 'GET', headers: Object.assign({ 'x-sign-in-token': token }, body ? { 'content-type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, cache: 'no-store' })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); });
  }
  function frame() {
    if (closed || busy || document.hidden) return;
    busy = true;
    call('/frame').then(function (f) {
      if (f.ok === false) throw new Error(f.error || 'no picture');
      width = f.width; height = f.height;
      screen.src = 'data:image/jpeg;base64,' + f.jpeg;
      document.getElementById('where').textContent = (f.title ? f.title + '  ' : '') + f.url;
    }).catch(function (e) { statusEl.textContent = e.message; }).then(function () { busy = false; });
  }
  function send(body) {
    statusEl.textContent = '';
    return call('/input', body).then(function (r) { if (r.ok === false) statusEl.textContent = r.error || 'That did not work.'; setTimeout(frame, 250); })
      .catch(function (e) { statusEl.textContent = e.message; });
  }
  screen.addEventListener('click', function (ev) {
    var rect = screen.getBoundingClientRect();
    send({ kind: 'click', x: Math.round((ev.clientX - rect.left) * width / rect.width), y: Math.round((ev.clientY - rect.top) * height / rect.height) });
  });
  var text = document.getElementById('text');
  function sendText() { if (!text.value) return; var v = text.value; text.value = ''; send({ kind: 'type', text: v }); }
  document.getElementById('send').addEventListener('click', sendText);
  text.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); sendText(); } });
  document.getElementById('show').addEventListener('change', function (ev) { text.type = ev.target.checked ? 'text' : 'password'; });
  Array.prototype.forEach.call(document.querySelectorAll('[data-key]'), function (b) { b.addEventListener('click', function () { send({ kind: 'key', key: b.getAttribute('data-key') }); }); });
  document.getElementById('back').addEventListener('click', function () { send({ kind: 'back' }); });
  document.getElementById('up').addEventListener('click', function () { send({ kind: 'scroll', dy: -600 }); });
  document.getElementById('down').addEventListener('click', function () { send({ kind: 'scroll', dy: 600 }); });
  document.getElementById('go').addEventListener('click', function () { var u = document.getElementById('url').value.trim(); if (u) send({ kind: 'open', url: u }); });
  document.getElementById('done').addEventListener('click', function () {
    call('/done', {}).then(function () { closed = true; sessionStorage.removeItem('signInToken'); document.body.innerHTML = '<p class="final">Done. The cloud browser keeps this sign-in. You can close this tab.</p>'; })
      .catch(function (e) { statusEl.textContent = e.message; });
  });
  frame();
  setInterval(frame, 800);
})();
</script></body></html>`;
}

// Serves the screen for one owner session. `chrome` is cloud-chrome.js (or a
// stand-in in tests); onDone runs once when the owner presses the close button.
function createSignInServer({ dataDir, token, chrome = require('./cloud-chrome.js'), onDone = () => {} }) {
  if (!token) throw new Error('token is required');
  const want = digest(token);
  let finished = false;
  const server = http.createServer((req, res) => {
    const port = server.address()?.port;
    const send = (status, body, type = 'application/json; charset=utf-8', extra = {}) => {
      res.writeHead(status, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        ...extra,
      });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    const host = String(req.headers.host || '');
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(421, { ok: false, error: 'wrong host' });
    const pathname = String(req.url || '').split('?')[0];
    if (req.method === 'GET' && pathname === '/') {
      const nonce = crypto.randomBytes(16).toString('base64');
      return send(200, pageHtml(nonce), 'text/html; charset=utf-8', {
        'content-security-policy': `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
    }
    const given = digest(String(req.headers['x-sign-in-token'] || ''));
    if (!crypto.timingSafeEqual(given, want)) return send(403, { ok: false, error: 'this sign-in link has ended' });
    if (finished) return send(410, { ok: false, error: 'this sign-in is finished' });
    const ownerAct = (action, args) => chrome.ownerAct(action, args, { dataDir, ownerToken: token });
    if (req.method === 'GET' && pathname === '/frame') {
      return ownerAct('owner_frame', {}).then(
        (frame) => send(200, frame),
        (error) => send(200, { ok: false, error: String(error?.message || error).slice(0, 200) }),
      );
    }
    if (req.method !== 'POST' || (pathname !== '/input' && pathname !== '/done')) return send(404, { ok: false, error: 'not found' });
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_MAX) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > BODY_MAX) return undefined;
      if (pathname === '/done') {
        finished = true;
        send(200, { ok: true });
        return onDone();
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return send(400, { ok: false, error: 'bad json' });
      }
      const map = Object.hasOwn(INPUT_KINDS, String(body?.kind)) ? INPUT_KINDS[body.kind] : null;
      if (!map) return send(400, { ok: false, error: 'unknown input' });
      const [action, args] = map(body);
      // The result never echoes what the owner typed.
      return ownerAct(action, args).then(
        (result) => send(200, { ok: result?.ok !== false, ...(result?.ok === false ? { error: String(result.error || '').slice(0, 200) } : {}) }),
        (error) => send(200, { ok: false, error: String(error?.message || error).slice(0, 200) }),
      );
    });
    return undefined;
  });
  return server;
}

module.exports = { createSignInServer, pageHtml };
