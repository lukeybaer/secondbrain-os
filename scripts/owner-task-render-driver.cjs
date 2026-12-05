'use strict';

// Runs inside the no-network render container (scripts/lib/owner-task-render-job.js
// starts it). It serves the frozen stage folder on loopback, drives headless
// Chromium one frame at a time, and writes one PNG per frame to /frames.
//
// The page contract: set window.stageReady = true once loaded (window.stageError
// on failure) and define window.renderFrame(t), t in seconds, which may return a
// promise. Offline libraries are served at /vendor/<name>@<version>/.

const fs = require('fs');
const http = require('http');
const path = require('path');

// The host sets nothing here; the overrides exist so the driver can be run outside a container.
const STAGE = process.env.AMY_RENDER_STAGE_DIR || '/stage';
const VENDOR = process.env.AMY_RENDER_VENDOR_DIR || '/vendor';
const FRAMES = process.env.AMY_RENDER_FRAMES_DIR || '/frames';
const READY_TIMEOUT_MS = 120_000;
const FRAME_TIMEOUT_MS = 120_000;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.hdr': 'application/octet-stream',
};

function frameName(index) {
  return `f${String(index).padStart(6, '0')}.png`;
}

function resolveInside(root, relative) {
  const candidate = path.join(root, path.normalize(`/${relative}`));
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  const realRoot = fs.realpathSync(root);
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
  return fs.statSync(real).isFile() ? real : null;
}

function serve(request, response) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
  } catch {
    pathname = '';
  }
  const file = pathname.startsWith('/vendor/')
    ? resolveInside(VENDOR, pathname.slice('/vendor/'.length))
    : resolveInside(STAGE, pathname);
  if (!file || pathname.includes('\0')) {
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
    return;
  }
  response.writeHead(200, {
    'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  fs.createReadStream(file).pipe(response);
}

function timeLimit(promise, ms, label) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} took longer than ${Math.round(ms / 1000)} seconds`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function main() {
  const plan = JSON.parse(fs.readFileSync(path.join(__dirname, 'plan.json'), 'utf8'));
  const { chromium } = require('playwright-core');
  const server = http.createServer(serve);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({
    args: [
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--force-color-profile=srgb',
      '--font-render-hinting=none',
    ],
  });
  const context = await browser.newContext({
    viewport: { width: plan.width, height: plan.height },
    deviceScaleFactor: 1,
  });
  const started = Date.now();
  let done = 0;
  let consoleLines = 0;
  let failure = null;

  async function renderOn(worker) {
    const page = await context.newPage();
    page.on('pageerror', (error) => {
      failure = failure || new Error(`the page threw: ${String(error.message || error).slice(0, 300)}`);
    });
    page.on('console', (message) => {
      if (message.type() !== 'error' || consoleLines >= 20) return;
      consoleLines += 1;
      console.log(`page console error: ${message.text().slice(0, 300)}`);
    });
    page.on('requestfailed', (request) => {
      if (consoleLines >= 20) return;
      consoleLines += 1;
      console.log(`page request failed: ${request.url().slice(0, 200)} (this job has no network; use /vendor/ or files in the stage folder)`);
    });
    await page.goto(`${base}/${plan.page}`, { waitUntil: 'load', timeout: READY_TIMEOUT_MS });
    await page.waitForFunction(() => window.stageReady === true || Boolean(window.stageError), null, {
      timeout: READY_TIMEOUT_MS,
    });
    const stageError = await page.evaluate(() => (window.stageError ? String(window.stageError) : ''));
    if (stageError) throw new Error(`the page set stageError: ${stageError.slice(0, 300)}`);
    if (!(await page.evaluate(() => typeof window.renderFrame === 'function'))) {
      throw new Error('the page set stageReady but did not define window.renderFrame(t)');
    }
    await page.evaluate(() => document.fonts.ready.then(() => true));
    for (let index = worker; index < plan.frames; index += plan.workers) {
      if (failure) return;
      const seconds = plan.start_seconds + index / plan.fps;
      await timeLimit(
        page.evaluate(async (t) => {
          await window.renderFrame(t);
          await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        }, seconds),
        FRAME_TIMEOUT_MS,
        `frame ${index} (t=${seconds.toFixed(3)}s)`,
      );
      if (failure) return;
      await page.screenshot({ path: path.join(FRAMES, frameName(index)), type: 'png' });
      done += 1;
      if (done % 100 === 0 || done === plan.frames) {
        const elapsed = (Date.now() - started) / 1000;
        const left = Math.round((elapsed / done) * (plan.frames - done));
        console.log(`frame ${done}/${plan.frames} after ${Math.round(elapsed)}s, about ${left}s left`);
      }
    }
  }

  try {
    const runs = [];
    for (let worker = 0; worker < plan.workers; worker += 1) {
      runs.push(renderOn(worker).catch((error) => {
        failure = failure || error;
      }));
    }
    await Promise.all(runs);
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
  if (failure) throw failure;
  for (let index = 0; index < plan.frames; index += 1) {
    if (!fs.existsSync(path.join(FRAMES, frameName(index)))) throw new Error(`frame ${index} was not written`);
  }
  console.log(`FRAMES_DONE ${plan.frames}`);
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(`RENDER_FAILED ${String((error && error.message) || error).slice(0, 600)}`);
      process.exit(1);
    },
  );
}

module.exports = { frameName, resolveInside, serve };
