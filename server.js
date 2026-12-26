'use strict';

/**
 * perchance-bridge
 *
 * Keeps https://perchance.org/api-gen open in a headless Chromium so its MQTT
 * "api-gen" bridge stays online 24/7 (free unlimited image API).
 *
 * Exposes an HTTP endpoint on $PORT (Render health checks + keep-alive pings
 * that stop Render's free instance from spinning down after 15 idle minutes).
 */

const http = require('node:http');
const { chromium } = require('playwright');

const TARGET = process.env.TARGET_URL || 'https://perchance.org/api-gen';
const PORT = Number(process.env.PORT || 10000);
const TICK_MS = Number(process.env.TICK_MS || 30000);
const RELOAD_MS = Number(process.env.RELOAD_MS || 90 * 60 * 1000);

// A normal desktop-Chrome UA — otherwise Cloudflare sees "HeadlessChrome".
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion',
];

const state = {
  startedAt: new Date().toISOString(),
  target: TARGET,
  ok: false,
  title: '',
  challenge: false,
  loadedAt: null,
  reloadedAt: null,
  restarts: 0,
  ticks: 0,
  lastTickAt: null,
  lastError: null,
};

let browser = null;
let context = null;
let page = null;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function ensureBrowser() {
  if (browser && browser.isConnected()) return;
  log('launching chromium (new headless)');
  browser = await chromium.launch({ headless: true, channel: 'chromium', args: CHROME_ARGS });
  context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: USER_AGENT,
    locale: 'en-US',
  });
  browser.on('disconnected', () => {
    log('browser disconnected');
    browser = null;
    context = null;
    page = null;
  });
  state.restarts += 1;
}

async function openPage() {
  await ensureBrowser();
  if (!page || page.isClosed()) {
    page = await context.newPage();
    page.on('crash', () => {
      log('page crashed');
      page = null;
    });
  }
  await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 60000 });
  state.loadedAt = new Date().toISOString();
  log('opened', TARGET);
}

async function tick() {
  state.ticks += 1;
  state.lastTickAt = new Date().toISOString();
  try {
    if (!page || page.isClosed()) await openPage();

    const info = await page.evaluate(() => ({
      title: document.title || '',
      text: document.body ? String(document.body.innerText || '').slice(0, 400) : '',
    }));
    const combined = `${info.title} ${info.text}`;
    const challenge = /just a moment|attention required|checking your browser|enable javascript and cookies/i.test(
      combined,
    );

    state.title = info.title;
    state.challenge = challenge;
    state.ok = !challenge && /api-gen/i.test(info.title);

    const loadedAt = state.loadedAt ? Date.parse(state.loadedAt) : 0;
    if (challenge || Date.now() - loadedAt > RELOAD_MS) {
      log(challenge ? 'challenge detected — reloading' : 'periodic reload');
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => log('reload err', e.message));
      state.loadedAt = new Date().toISOString();
      state.reloadedAt = state.loadedAt;
    }
    state.lastError = null;
  } catch (err) {
    state.lastError = String((err && err.message) || err);
    log('tick error:', state.lastError);
    try {
      if (browser) await browser.close();
    } catch {
      /* ignore */
    }
    browser = null;
    context = null;
    page = null;
  }
}

async function loop() {
  await tick();
  setTimeout(loop, TICK_MS);
}

const server = http.createServer((req, res) => {
  const body = JSON.stringify({ service: 'perchance-bridge', now: new Date().toISOString(), ...state });
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
});

server.listen(PORT, '0.0.0.0', () => {
  log('http listening on', PORT);
  loop().catch((e) => log('loop crashed', e));
});

process.on('unhandledRejection', (e) => log('unhandledRejection', String(e)));
process.on('uncaughtException', (e) => log('uncaughtException', String(e)));
