#!/usr/bin/env node
'use strict';

// Opens the cloud browser sign-in screen for one site, for the owner to sign in once
// (scripts/lib/cloud-chrome-sign-in.js). Run it on EC2 through an SSH tunnel
// from the owner's PC, so the screen is reachable only from there:
//
//   ssh -L 47831:127.0.0.1:47831 ec2-user@<EC2> \
//     'cd /opt/secondbrain && node scripts/cloud-browser-sign-in.js --url https://my.quo.com/login'
//
// It prints one READY line with the address to open on the PC (the token is in
// the address fragment), waits until the owner presses the close button or the
// session ends (20 minutes by default), then prints DONE with the page's
// address and whether it still asks for a sign-in. It never prints page text
// or anything the owner typed.

const chrome = require('./lib/cloud-chrome.js');
const { createSignInServer } = require('./lib/cloud-chrome-sign-in.js');
const { dataDirPath } = require('./lib/data-root.js');

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at !== -1 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

async function main() {
  const url = arg('url');
  if (!url) throw new Error('--url is required, the site to sign in to');
  const port = Number(arg('port', 47831));
  const minutes = Math.min(60, Math.max(1, Number(arg('minutes', 20))));
  const dataDir = dataDirPath();
  const { token, expires_at: expiresAt } = chrome.startOwnerSession(dataDir, { ttlMs: minutes * 60 * 1000 });
  let server = null;
  let finished = false;
  const finish = async (why) => {
    if (finished) return;
    finished = true;
    chrome.endOwnerSession(dataDir, token);
    if (server) server.close();
    const view = await chrome.act('view', {}, { dataDir }).catch(() => null);
    console.log(`DONE ${why} url=${view?.url || '?'} title=${JSON.stringify(view?.title || '')} needs_sign_in=${Boolean(view?.needs_sign_in)}`);
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => finish(`stopped-${signal}`));

  const opened = await chrome.ownerAct('owner_open', { url }, { dataDir, ownerToken: token });
  if (!opened?.ok) {
    chrome.endOwnerSession(dataDir, token);
    throw new Error(`could not open ${url}: ${opened?.error || 'unknown error'}`);
  }
  server = createSignInServer({ dataDir, token, chrome, onDone: () => finish('signed-in') });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  console.log(`READY http://127.0.0.1:${port}/#t=${token} until=${new Date(expiresAt).toISOString()}`);
  setTimeout(() => finish('expired'), Math.max(0, expiresAt - Date.now())).unref();
  // Keep the process alive while the screen is open.
  setInterval(() => {}, 60_000);
}

main().catch((error) => {
  console.log(`FAILED ${String(error?.message || error).slice(0, 300)}`);
  process.exit(1);
});
