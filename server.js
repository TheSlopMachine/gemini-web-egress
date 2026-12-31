'use strict';

// Drives gemini.google.com inside one headless Chromium context per account so
// Google's own frontend handles processSession (WebChannel), X-Server-Token,
// X-Goog-Api-Key, SAPISIDHASH, cookie rotation, and file uploads.
// See README.md for the HTTP and SSE API.

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');

const PORT = Number(process.env.PORT || 8791);
const BASE = 'https://gemini.google.com';
const APP_URL = BASE + '/app';
const DELETE_CHAT_RPC = 'GzXR5e';
const MAX_REQUEST_BYTES = 48 * 1024 * 1024;
const PAGE_READY_TIMEOUT_MS = 90000;
const RESPONSE_START_TIMEOUT_MS = 60000;
const RESPONSE_TOTAL_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 200;
const STABLE_TICKS_REQUIRED = 3;
const OT_RPC_ID = 'otAQ7b';
const BLOCKED_URL_PATTERN = /^https?:\/\/(ogads-pa\.clients6\.google\.com|region1\.google-analytics\.com|www\.google-analytics\.com|play\.google\.com\/log)/i;
// An unfinished JSON answer (a cut-off tool call) must stay unchanged this long
// before it counts as final, in case Gemini pauses while thinking.
const STRUCTURED_STABLE_TICKS_REQUIRED = 100;

function isUnfinishedStructured(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('```')) {
    return trimmed.length <= 3 || !trimmed.endsWith('```');
  }
  const first = trimmed[0];
  if (first !== '{' && first !== '[') return false;
  const expectedClose = first === '{' ? '}' : ']';
  if (!trimmed.endsWith(expectedClose)) return true;
  try {
    JSON.parse(trimmed);
    return false;
  } catch {
    // Gemini's prose renderer can unescape quotes or insert newlines inside
    // bare JSON, making JSON.parse fail even when the response is complete.
    // Check outer delimiter balance so we only wait on genuinely cut-off text.
    let braces = 0;
    let brackets = 0;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '{') braces++;
      else if (ch === '}') braces--;
      else if (ch === '[') brackets++;
      else if (ch === ']') brackets--;
    }
    return braces !== 0 || brackets !== 0;
  }
}
const SESSION_IDLE_MS = 30 * 60 * 1000;
const PAUSE_AFTER_MS = 30 * 1000;

const CHALLENGE_URL_PATTERN = /\/sorry\/|captcha|challenge/i;
const CHALLENGE_TEXT_PATTERN = /unusual traffic|not a robot|verify it's you/i;
const AUTH_URL_PATTERN = /accounts\.google\.com\/(ServiceLogin|v3\/signin|AccountChooser|CookieMismatch)/i;
const MODEL_LIMIT_PATTERN = /reached your limit|limit for this model|try again later|upgrade to|лимит/i;
const CONVERSATION_ID_PATTERN = /\/app\/([a-zA-Z0-9_-]+)/;

const PROMPT_SELECTORS = [
  'rich-textarea div[contenteditable="true"]',
  'div.ql-editor[contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
  'textarea[aria-label*="prompt" i]',
];

const SEND_SELECTORS = [
  'button[aria-label*="Send" i]',
  'button[aria-label*="Отправить" i]',
  'button.send-button',
];

const STOP_SELECTORS = [
  'button[aria-label*="Stop" i]',
  'button[aria-label*="Остановить" i]',
  'button.stop-button',
];

const MODE_BUTTON_SELECTORS = [
  'button[data-test-id="bard-mode-menu-button"]',
  'bard-mode-switcher button',
  'button[aria-label*="mode" i]',
  'button[aria-label*="режим" i]',
  '[role="button"][aria-label*="mode" i]',
  '[role="button"][aria-label*="режим" i]',
  'button[aria-label*="Select mode" i]',
  'button[aria-label*="Выбор режима" i]',
];

const RESPONSE_SELECTORS = [
  'message-content .markdown',
  'model-response message-content',
  'message-content',
];

const REASONING_SUBMENU_PATTERN = /thinking level|reasoning level|уровень рассуждений|глубина рассуждений/i;
const REASONING_LABELS = {
  low: /\blow\b|низкий/i,
  medium: /\bmedium\b|средний/i,
  high: /\bhigh\b|высокий/i,
};
const MODEL_ID_PATTERNS = [
  { id: 'gemini-carbon', match: /\bcarbon\b/i },
  { id: 'gemini-neon', match: /\bneon\b/i },
  { id: 'gemini-helium', match: /\bhelium\b/i },
  { id: 'gemini-auto', match: /\bauto\b|авто/i },
];

const THOUGHT_SELECTORS = [
  'model-thoughts',
  '.thoughts-content',
  'thoughts-container',
];

const log = (level, message, fields) =>
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), level, message, ...fields }) + '\n');

function hashOf(text) {
  let hash = 0;
  for (const character of String(text)) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return hash.toString(16);
}

function environmentProxy() {
  const value = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!value) return undefined;
  const url = new URL(value);
  const proxy = { server: url.protocol + '//' + url.host };
  if (url.username) proxy.username = decodeURIComponent(url.username);
  if (url.password) proxy.password = decodeURIComponent(url.password);
  return proxy;
}

let browserPromise = null;
const sessions = new Map();

function launchBrowser() {
  if (browserPromise) return browserPromise;
  const proxy = environmentProxy();
  browserPromise = chromium
    .launch({
      headless: true,
      proxy,
      args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'],
      ignoreDefaultArgs: [
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    })
    .then(
      (browser) => {
        browser.on('disconnected', () => {
          log('warn', 'browser disconnected', {});
          browserPromise = null;
          sessions.clear();
        });
        log('info', 'browser started', { proxy: Boolean(proxy) });
        return browser;
      },
      (error) => {
        browserPromise = null;
        throw error;
      },
    );
  return browserPromise;
}

// Track dedicated workers so pausing an idle page pauses workers too.
async function trackWorkers(current) {
  current.cdp.on('Target.attachedToTarget', (event) => {
    if (event.targetInfo.type !== 'worker') return;
    current.workers.add(event.sessionId);
    if (current.paused) pauseWorker(current, event.sessionId);
  });
  current.cdp.on('Target.detachedFromTarget', (event) => current.workers.delete(event.sessionId));
  await current.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
}

let nextWorkerMessage = 0;

function sendToWorker(current, sessionId, method) {
  const message = JSON.stringify({ id: ++nextWorkerMessage, method });
  return current.cdp.send('Target.sendMessageToTarget', { sessionId, message });
}

function pauseWorker(current, sessionId) {
  sendToWorker(current, sessionId, 'Debugger.enable')
    .then(() => sendToWorker(current, sessionId, 'Debugger.pause'))
    .catch((error) => {
      if (current.workers.has(sessionId)) log('warn', 'worker pause failed', { error: String(error && error.message) });
    });
}

function schedulePause(current) {
  clearTimeout(current.pauseTimer);
  current.pauseTimer = setTimeout(() => {
    if (current.retired || current.busy || current.paused) return;
    current.paused = true;
    for (const sessionId of current.workers) pauseWorker(current, sessionId);
    current.cdp
      .send('Debugger.enable')
      .then(() => current.cdp.send('Debugger.pause'))
      .catch((error) => {
        current.paused = false;
        log('warn', 'session pause failed', { error: String(error && error.message) });
      });
  }, PAUSE_AFTER_MS);
  current.pauseTimer.unref();
}

async function resume(current) {
  clearTimeout(current.pauseTimer);
  if (!current.paused) return;
  current.paused = false;
  const workers = [...current.workers].map((sessionId) =>
    sendToWorker(current, sessionId, 'Debugger.disable').catch((error) => {
      if (current.workers.has(sessionId)) throw error;
    }),
  );
  await Promise.all([current.cdp.send('Debugger.disable'), ...workers]);
}

function retireSession(account, current, reason) {
  const key = current && current.sessionKey ? current.sessionKey : account;
  const entry = sessions.get(key);
  if (entry && entry.session === current) sessions.delete(key);
  if (current.retired) return;
  current.retired = true;
  clearTimeout(current.pauseTimer);
  log('info', 'session retired', { account_hash: hashOf(account), reason });
  if (!current.busy) {
    current.context.close().catch((error) => log('warn', 'session close failed', { error: String(error && error.message) }));
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [account, entry] of sessions) {
    if (entry.session && !entry.session.busy && now - entry.lastUsed > SESSION_IDLE_MS) {
      retireSession(account, entry.session, 'idle');
    }
  }
}, 60000).unref();

function normalizeCookies(rawCookies) {
  if (!Array.isArray(rawCookies)) return [];
  const normalized = [];
  for (const cookie of rawCookies) {
    if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') continue;
    if (cookie.name === '' || cookie.value === '') continue;
    if (cookie.name.startsWith('__Host-')) {
      normalized.push({
        name: cookie.name,
        value: cookie.value,
        url: APP_URL,
        secure: true,
        httpOnly: Boolean(cookie.http_only || cookie.httpOnly),
      });
      continue;
    }
    const domain = typeof cookie.domain === 'string' && cookie.domain !== '' ? cookie.domain : '.google.com';
    normalized.push({
      name: cookie.name,
      value: cookie.value,
      domain,
      path: typeof cookie.path === 'string' && cookie.path !== '' ? cookie.path : '/',
      secure: cookie.secure !== false,
      httpOnly: Boolean(cookie.http_only || cookie.httpOnly),
      sameSite: 'None',
    });
  }
  return normalized;
}

function exportCookies(cookies) {
  return cookies
    .filter((cookie) => cookie && cookie.domain && cookie.domain.includes('google.com'))
    .map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || '/',
      expires: typeof cookie.expires === 'number' && cookie.expires > 0 ? Math.floor(cookie.expires) : undefined,
      secure: Boolean(cookie.secure),
      http_only: Boolean(cookie.httpOnly),
    }));
}

function extractBatchExecuteFrame(body, rpcId) {
  if (typeof body !== 'string' || !body) return null;
  const cleaned = body.replace(/^\)\]\}'\s*/, '');
  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('[')) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const entry of parsed) {
      if (Array.isArray(entry) && entry[0] === 'wrb.fr' && entry[1] === rpcId && typeof entry[2] === 'string') {
        try {
          return JSON.parse(entry[2]);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function findModeTuples(root) {
  const results = [];
  const seen = new Set();
  const isModeTuple = (node) =>
    Array.isArray(node)
    && node.length >= 2
    && typeof node[0] === 'string'
    && /^[0-9a-f]{12,24}$/i.test(node[0])
    && typeof node[1] === 'string'
    && node[1].length > 0
    && node[1].length < 80;

  const visit = (node, depth) => {
    if (!Array.isArray(node) || depth > 6) return;
    if (node.length > 0 && node.every(isModeTuple)) {
      for (const tuple of node) {
        if (!seen.has(tuple[0])) {
          seen.add(tuple[0]);
          results.push(tuple);
        }
      }
      return;
    }
    for (const child of node) visit(child, depth + 1);
  };
  visit(root, 0);
  return results;
}

function modelsFromOtAQ7b(body) {
  const payload = extractBatchExecuteFrame(body, OT_RPC_ID);
  if (!payload) return null;
  const tuples = findModeTuples(payload);
  if (tuples.length === 0) return null;
  const models = [];
  for (const tuple of tuples) {
    const label = [tuple[1], tuple[10], tuple[19], tuple[2], tuple[11]]
      .filter((part) => typeof part === 'string' && part)
      .join(' ');
    const id = mapModelId(label);
    if (id && !models.includes(id)) models.push(id);
  }
  if (models.length === 0) return null;
  const paid = models.some((id) => id !== 'gemini-auto');
  return { models, tier: paid ? 'subscription' : 'free', hasReasoning: null };
}

function attachOtAQ7bListener(page, opened) {
  opened.otAQ7bPostData = '';
  opened.otAQ7bBody = '';
  opened.otAQ7bUpdatedAt = 0;
  opened.otAQ7bWaiters = [];
  page.on('response', async (response) => {
    try {
      const request = response.request();
      if (request.method() !== 'POST') return;
      const url = response.url();
      if (!url.includes('/_/BardChatUi/data/batchexecute')) return;
      if (!/(?:^|[?&])rpcids=[^&]*\botAQ7b\b/.test(url)) return;
      const postData = request.postData() || '';
      const text = await response.text().catch(() => '');
      if (!text) return;
      opened.otAQ7bPostData = postData;
      opened.otAQ7bBody = text;
      opened.otAQ7bUpdatedAt = Date.now();
      const waiters = opened.otAQ7bWaiters;
      opened.otAQ7bWaiters = [];
      for (const resolve of waiters) resolve(text);
    } catch {
      // Passive capture must never disrupt page navigation.
    }
  });
}

function waitForOtAQ7bBody(current, timeoutMs) {
  if (current.otAQ7bBody) return Promise.resolve(current.otAQ7bBody);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current.otAQ7bWaiters = current.otAQ7bWaiters.filter((fn) => fn !== finish);
      resolve(value);
    };
    const timer = setTimeout(() => finish(''), timeoutMs);
    current.otAQ7bWaiters.push(finish);
  });
}

async function fetchOtAQ7bInPage(page, postDataTemplate) {
  return page.evaluate(async ({ rpcId, template }) => {
    const wiz = window.WIZ_global_data || {};
    const at = wiz.SNlM0e;
    if (!at) return '';
    const query = new URLSearchParams({
      rpcids: rpcId,
      'source-path': '/app',
      bl: wiz.cfb2h || '',
      'f.sid': wiz.FdrFJe || '',
      hl: 'en',
      _reqid: String(Math.floor(100000 + Math.random() * 900000)),
      rt: 'c',
    });
    const params = new URLSearchParams(template || '');
    if (!params.has('f.req')) {
      params.set('f.req', JSON.stringify([[[rpcId, '[]', null, 'generic']]]));
    }
    params.set('at', at);
    const result = await fetch('/_/BardChatUi/data/batchexecute?' + query.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'x-same-domain': '1' },
      body: params,
      credentials: 'include',
    });
    if (!result.ok) return '';
    return result.text();
  }, { rpcId: OT_RPC_ID, template: postDataTemplate }).catch(() => '');
}

async function openSession(account, cookies) {
  const browser = await launchBrowser();
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1366, height: 900 } });
  try {
    const normalized = normalizeCookies(cookies);
    if (normalized.length > 0) {
      await context.addCookies(normalized);
    }
    const page = await context.newPage();
    await page.route('**/*', (route) => {
      const request = route.request();
      const type = request.resourceType();
      if (type === 'image' || type === 'font' || type === 'media' || BLOCKED_URL_PATTERN.test(request.url())) {
        return route.abort();
      }
      return route.continue();
    });
    const opened = {
      context,
      page,
      cdp: null,
      workers: new Set(),
      retired: false,
      paused: false,
      pauseTimer: null,
      busy: false,
      fresh: true,
      hasReasoning: null,
      queue: Promise.resolve(),
      psidHash: psidHashOf(normalized),
    };
    attachOtAQ7bListener(page, opened);
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT_MS });
    const cdp = await context.newCDPSession(page);
    opened.cdp = cdp;
    await trackWorkers(opened);
    log('info', 'session opened', { account_hash: hashOf(account), cookies: normalized.length });
    return opened;
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

function psidHashOf(cookies) {
  const psid = cookies.find((cookie) => cookie.name === '__Secure-1PSID');
  return psid ? hashOf(psid.value) : '';
}

async function withSession(account, cookies, task, options = {}) {
  const normalized = normalizeCookies(cookies);
  const incomingPsid = psidHashOf(normalized);
  // Key by __Secure-1PSID hash so sign_in (account key) and post-save calls
  // (credential ID) share one warm Chromium context for the same account.
  const sessionKey = incomingPsid || account;
  let entry = sessions.get(sessionKey);
  if (entry && entry.session && (options.fresh === true || (incomingPsid !== '' && entry.session.psidHash !== incomingPsid))) {
    retireSession(sessionKey, entry.session, options.fresh === true ? 'fresh_sign_in' : 'psid_changed');
    entry = undefined;
  }
  if (!entry) {
    entry = { ready: openSession(sessionKey, cookies), lastUsed: Date.now(), session: null };
    sessions.set(sessionKey, entry);
    entry.ready.then(
      (opened) => {
        opened.sessionKey = sessionKey;
        entry.session = opened;
      },
      () => { if (sessions.get(sessionKey) === entry) sessions.delete(sessionKey); },
    );
  }
  entry.lastUsed = Date.now();
  const current = await entry.ready;
  // Always serialize DOM operations through current.queue so even the very
  // first request marks the session busy and never hits the idle pause timer.
  const run = current.queue.then(async () => {
    if (current.retired) {
      if (options.retried) {
        throw Object.assign(new Error('Gemini session closed before request started'), { code: 'session_closed', status: 503 });
      }
      return withSession(account, cookies, task, { ...options, retried: true });
    }
    current.busy = true;
    try {
      await resume(current);
      return await task(current);
    } finally {
      current.busy = false;
      entry.lastUsed = Date.now();
      if (current.retired) {
        current.context.close().catch(() => {});
      } else {
        schedulePause(current);
      }
    }
  });
  current.queue = run.catch(() => {});
  return run;
}

async function inspectAuthState(page) {
  const url = page.url();
  if (AUTH_URL_PATTERN.test(url)) {
    log('warn', 'auth check redirected', { url: url.split('?')[0] });
    return { status: 'auth_required', detail: 'redirected to Google sign-in' };
  }
  const info = await page.evaluate(() => {
    const wiz = window.WIZ_global_data || {};
    const hasToken = typeof wiz.SNlM0e === 'string' && wiz.SNlM0e.length > 0;
    const text = document.body ? document.body.innerText : '';
    const buttons = [...document.querySelectorAll('a, button')];
    const visibleSignIn = buttons.some((element) => {
      if (element.offsetParent === null) return false;
      const label = (element.textContent || '').trim().toLowerCase();
      return label === 'sign in' || label === 'войти';
    });
    const langSelector = document.querySelector('button[data-test-id="lang-selector-button"]');
    const visibleLangSelector = Boolean(langSelector && langSelector.offsetParent !== null);
    return { hasToken, text, visibleSignIn, visibleLangSelector };
  }).catch(() => ({ hasToken: false, text: '', visibleSignIn: false, visibleLangSelector: false }));
  if (CHALLENGE_URL_PATTERN.test(url) || CHALLENGE_TEXT_PATTERN.test(info.text)) {
    return { status: 'risk_challenge', detail: 'Google showed a traffic check' };
  }
  if (info.visibleSignIn || (!info.hasToken && info.visibleLangSelector)) {
    log('warn', 'auth check failed', { url: url.split('?')[0], has_token: info.hasToken, visible_sign_in: info.visibleSignIn, visible_lang_selector: info.visibleLangSelector });
    return { status: 'auth_required', detail: 'Gemini page is not signed in', hasToken: info.hasToken };
  }
  return { status: 'ok', detail: '', hasToken: info.hasToken };
}

async function waitForSignedIn(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await inspectAuthState(page);
    if (state.status !== 'ok') return { ok: false, state, method: '' };
    if (state.hasToken) return { ok: true, state, method: 'wiz_token' };
    await page.waitForTimeout(250);
  }
  return { ok: false, state: { status: 'auth_required', detail: 'Gemini page is not signed in' }, method: '' };
}

async function verifyWarmSession(page) {
  return page.evaluate(async () => {
    try {
      const response = await fetch('/app', { method: 'GET', credentials: 'include', redirect: 'manual' });
      if (response.type === 'opaqueredirect' || response.status === 0) return { status: 'fallback' };
      if (!response.ok) return { status: 'fallback' };
      const html = await response.text();
      if (!/"SNlM0e"\s*:\s*"[^"]+"/.test(html)) return { status: 'fallback' };
      return { status: 'ok', method: 'fetch_wiz_token' };
    } catch {
      return { status: 'fallback' };
    }
  }).catch(() => ({ status: 'fallback' }));
}

async function waitForPromptBox(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const check = await page.evaluate(({ selectors, authSrc, challengeSrc, challengeTextSrc }) => {
      const url = location.href;
      if (new RegExp(authSrc, 'i').test(url)) {
        return { status: 'auth_required', detail: 'redirected to Google sign-in', selector: '' };
      }
      const wiz = window.WIZ_global_data || {};
      const hasToken = typeof wiz.SNlM0e === 'string' && wiz.SNlM0e.length > 0;
      const text = document.body ? document.body.innerText : '';
      if (new RegExp(challengeSrc, 'i').test(url) || new RegExp(challengeTextSrc, 'i').test(text)) {
        return { status: 'risk_challenge', detail: 'Google showed a traffic check', selector: '' };
      }
      const buttons = [...document.querySelectorAll('a, button')];
      const visibleSignIn = buttons.some((element) => {
        if (element.offsetParent === null) return false;
        const label = (element.textContent || '').trim().toLowerCase();
        return label === 'sign in' || label === 'войти';
      });
      const langSelector = document.querySelector('button[data-test-id="lang-selector-button"]');
      const visibleLangSelector = Boolean(langSelector && langSelector.offsetParent !== null);
      if (visibleSignIn || (!hasToken && visibleLangSelector)) {
        return { status: 'auth_required', detail: 'Gemini page is not signed in', selector: '', hasToken, visibleSignIn, visibleLangSelector };
      }
      for (const selector of selectors) {
        const element = document.querySelector(selector);
        if (element && element.offsetParent !== null) {
          return { status: 'ok', detail: '', selector, hasToken };
        }
      }
      return { status: 'ok', detail: '', selector: '', hasToken };
    }, {
      selectors: PROMPT_SELECTORS,
      authSrc: AUTH_URL_PATTERN.source,
      challengeSrc: CHALLENGE_URL_PATTERN.source,
      challengeTextSrc: CHALLENGE_TEXT_PATTERN.source,
    }).catch(() => ({ status: 'ok', detail: '', selector: '', hasToken: false }));

    if (check.status !== 'ok') {
      log('warn', 'auth check failed', { status: check.status, detail: check.detail, has_token: check.hasToken, visible_sign_in: check.visibleSignIn, visible_lang_selector: check.visibleLangSelector });
      return { element: null, state: { status: check.status, detail: check.detail } };
    }
    if (check.selector) {
      const handle = await page.$(check.selector);
      if (handle) return { element: handle, state: { status: 'ok', detail: '', hasToken: check.hasToken } };
    }
    await page.waitForTimeout(150);
  }
  return { element: null, state: { status: 'timeout', detail: 'Gemini prompt input did not appear' } };
}

async function collectPageDiagnostics(page) {
  const url = page.url().split('?')[0];
  const info = await page.evaluate(() => {
    const wiz = window.WIZ_global_data || {};
    const buttons = [...document.querySelectorAll('button, [role="button"]')]
      .filter((element) => element.offsetParent !== null)
      .slice(0, 12)
      .map((element) => (element.getAttribute('aria-label') || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40));
    return {
      title: document.title || '',
      hasToken: typeof wiz.SNlM0e === 'string' && wiz.SNlM0e.length > 0,
      textLen: document.body ? (document.body.innerText || '').length : 0,
      buttons,
    };
  }).catch(() => ({ title: '', hasToken: false, textLen: 0, buttons: [] }));
  return { url, ...info };
}

function mapModelId(text) {
  for (const entry of MODEL_ID_PATTERNS) {
    if (entry.match.test(text)) return entry.id;
  }
  return null;
}

function normalizeEffort(effort) {
  if (!effort || typeof effort !== 'string') return '';
  const value = effort.trim().toLowerCase();
  if (value === 'none' || value === 'minimal' || value === 'low') return 'low';
  if (value === 'medium') return 'medium';
  if (value === 'high' || value === 'xhigh') return 'high';
  return '';
}

async function openModeMenu(page) {
  const hasOpenMenu = await page.evaluate(() => {
    const panels = [...document.querySelectorAll('[role="menu"], [role="listbox"], .mat-mdc-menu-panel')];
    return panels.some((panel) => panel.getBoundingClientRect().height > 0);
  }).catch(() => false);
  if (hasOpenMenu) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(150);
  }
  const modelPattern = MODEL_ID_PATTERNS.map((entry) => entry.match.source).join('|');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    for (const selector of MODE_BUTTON_SELECTORS) {
      const button = await page.$(selector);
      if (!button || !(await button.isVisible().catch(() => false))) continue;
      await button.click().catch(() => {});
      const panelDeadline = Date.now() + 1500;
      let sawPanel = false;
      while (Date.now() < panelDeadline) {
        await page.waitForTimeout(150);
        const check = await page.evaluate(({ mSrc, rSrc }) => {
          const modelRegex = new RegExp(mSrc, 'i');
          const reasonRegex = new RegExp(rSrc, 'i');
          const panels = [...document.querySelectorAll('[role="menu"], [role="listbox"], .mat-mdc-menu-panel')];
          let open = false;
          for (const panel of panels) {
            if (panel.getBoundingClientRect().height === 0) continue;
            open = true;
            const text = (panel.textContent || '').replace(/\s+/g, ' ');
            const hasRadio = Boolean(panel.querySelector('gem-menu-item, [role="menuitemradio"]'));
            if (hasRadio || modelRegex.test(text) || reasonRegex.test(text)) {
              return { open: true, hasModel: true };
            }
          }
          return { open, hasModel: false };
        }, { mSrc: modelPattern, rSrc: REASONING_SUBMENU_PATTERN.source }).catch(() => ({ open: false, hasModel: false }));
        if (check.open) sawPanel = true;
        if (check.hasModel) {
          log('info', 'mode menu opened', { selector });
          return true;
        }
      }
      if (sawPanel) {
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(150);
      }
    }
    await page.waitForTimeout(400);
  }
  const fallback = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('button, [role="button"]')];
    const visible = nodes.filter((element) => element.offsetParent !== null);
    const modeLike = visible.filter((element) => /mode|режим|auto|авто|helium|neon|carbon/i.test((element.getAttribute('data-test-id') || '') + ' ' + (element.getAttribute('aria-label') || '') + ' ' + (element.textContent || '')));
    const picked = modeLike.length > 0 ? modeLike : visible.slice(0, 20);
    return picked
      .map((element) => ({
        tag: element.tagName,
        text: (element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
        aria: (element.getAttribute('aria-label') || '').slice(0, 80),
        testid: element.getAttribute('data-test-id') || '',
        haspopup: element.getAttribute('aria-haspopup') || '',
      }))
      .slice(0, 20);
  }).catch(() => []);
  log('warn', 'mode menu not opened', { url: page.url().split('?')[0], candidates: fallback });
  return false;
}

const UPLOAD_ITEM_PATTERN = /upload files|add from drive|загрузить файлы|добавить с google диска/i;

async function readMenuItems(page) {
  return page.evaluate(({ mSrc, rSrc }) => {
    const modelRegex = new RegExp(mSrc, 'i');
    const reasonRegex = new RegExp(rSrc, 'i');
    const panels = [...document.querySelectorAll('[role="menu"], [role="listbox"], .mat-mdc-menu-panel')]
      .filter((panel) => panel.getBoundingClientRect().height > 0);
    const target = panels.find((panel) => {
      const text = (panel.textContent || '').replace(/\s+/g, ' ');
      return Boolean(panel.querySelector('gem-menu-item, [role="menuitemradio"]')) || modelRegex.test(text) || reasonRegex.test(text);
    }) || panels[panels.length - 1];
    if (!target) return [];
    const nodes = [...target.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], button')];
    return nodes.map((node) => {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      const ariaDisabled = node.getAttribute('aria-disabled') === 'true' || node.hasAttribute('disabled');
      const hasLock = Boolean(
        node.querySelector('mat-icon[fonticon="lock"], mat-icon[data-mat-icon-name="lock"], [aria-label*="lock" i], [aria-label*="Upgrade" i]')
        || [...node.querySelectorAll('mat-icon, span.google-symbols, span.material-icons')].some((icon) => (icon.textContent || '').trim().toLowerCase() === 'lock'),
      );
      const hasSubmenu = node.getAttribute('aria-haspopup') === 'menu' || node.getAttribute('aria-expanded') !== null;
      return { text, locked: ariaDisabled || hasLock, hasSubmenu, tag: node.tagName, role: node.getAttribute('role') || '' };
    });
  }, {
    mSrc: MODEL_ID_PATTERNS.map((entry) => entry.match.source).join('|'),
    rSrc: REASONING_SUBMENU_PATTERN.source,
  }).catch(() => []);
}

async function readModels(page) {
  const opened = await openModeMenu(page);
  if (!opened) return { models: ['gemini-auto'], hasReasoning: false, tier: 'free' };
  const items = await readMenuItems(page);
  await page.keyboard.press('Escape').catch(() => {});
  const models = [];
  let hasReasoning = false;
  for (const item of items) {
    if (UPLOAD_ITEM_PATTERN.test(item.text)) continue;
    if (REASONING_SUBMENU_PATTERN.test(item.text) || item.hasSubmenu) {
      if (REASONING_SUBMENU_PATTERN.test(item.text)) hasReasoning = true;
      continue;
    }
    if (item.locked) continue;
    const id = mapModelId(item.text);
    if (id && !models.includes(id)) models.push(id);
  }
  const foundCount = models.length;
  if (models.length === 0) models.push('gemini-auto');
  const paid = models.some((id) => id !== 'gemini-auto');
  if (foundCount === 0) {
    log('warn', 'models menu had no recognized models', { items, has_reasoning: hasReasoning });
  } else {
    log('info', 'models discovered', { models, has_reasoning: hasReasoning, tier: paid ? 'subscription' : 'free' });
  }
  return { models, hasReasoning, tier: paid ? 'subscription' : 'free' };
}

async function readCurrentModeLabel(page) {
  return page.evaluate((selectors) => {
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (element && element.offsetParent !== null) {
        return ((element.getAttribute('aria-label') || '') + ' ' + (element.textContent || '')).replace(/\s+/g, ' ').trim();
      }
    }
    return '';
  }, MODE_BUTTON_SELECTORS).catch(() => '');
}

async function selectModel(page, wantedModel) {
  if (!wantedModel || typeof wantedModel !== 'string') return;
  const normalizedTarget = wantedModel.trim().toLowerCase();
  const activeLabel = await readCurrentModeLabel(page);
  if (activeLabel && mapModelId(activeLabel) === normalizedTarget) {
    log('info', 'mode already selected', { model: normalizedTarget });
    return;
  }
  const entry = MODEL_ID_PATTERNS.find((candidate) => candidate.id === normalizedTarget);
  const pattern = entry ? entry.match.source : wantedModel.trim();
  const opened = await openModeMenu(page);
  if (!opened) return;
  const result = await page.evaluate(({ source, submenuSource }) => {
    const regex = new RegExp(source, 'i');
    const submenuRegex = new RegExp(submenuSource, 'i');
    const nodes = [...document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="listbox"] [role="option"]')];
    for (const node of nodes) {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (submenuRegex.test(text) || !regex.test(text)) continue;
      const ariaDisabled = node.getAttribute('aria-disabled') === 'true' || node.hasAttribute('disabled');
      const hasLock = Boolean(
        node.querySelector('mat-icon[fonticon="lock"], mat-icon[data-mat-icon-name="lock"], [aria-label*="lock" i], [aria-label*="Upgrade" i]')
        || [...node.querySelectorAll('mat-icon, span.google-symbols, span.material-icons')].some((icon) => (icon.textContent || '').trim().toLowerCase() === 'lock'),
      );
      if (ariaDisabled || hasLock) return 'locked';
      node.click();
      return 'selected';
    }
    return 'missing';
  }, { source: pattern, submenuSource: REASONING_SUBMENU_PATTERN.source }).catch(() => 'missing');
  if (result !== 'selected') await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(200);
  if (result === 'locked') {
    throw Object.assign(new Error(`Model ${wantedModel} requires a higher Gemini plan`), { code: 'model_limit', status: 403 });
  }
}

async function selectReasoningEffort(page, effort) {
  const normalized = normalizeEffort(effort);
  if (!normalized) return;
  const targetPattern = REASONING_LABELS[normalized];
  if (!targetPattern) return;
  const opened = await openModeMenu(page);
  if (!opened) return;
  const triggerOpened = await page.evaluate((submenuSource) => {
    const regex = new RegExp(submenuSource, 'i');
    const nodes = [...document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="menu"] button')];
    for (const node of nodes) {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (regex.test(text)) {
        node.click();
        return true;
      }
    }
    return false;
  }, REASONING_SUBMENU_PATTERN.source).catch(() => false);
  if (!triggerOpened) {
    await page.keyboard.press('Escape').catch(() => {});
    return;
  }
  await page.waitForTimeout(250);
  const picked = await page.evaluate((labelSource) => {
    const regex = new RegExp(labelSource, 'i');
    const nodes = [...document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="listbox"] [role="option"]')];
    for (const node of nodes) {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (regex.test(text)) {
        node.click();
        return true;
      }
    }
    return false;
  }, targetPattern.source).catch(() => false);
  if (!picked) await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(200);
}

async function attachFiles(page, attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return () => {};
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-egress-'));
  const filePaths = [];
  for (let i = 0; i < attachments.length; i++) {
    const item = attachments[i];
    if (!item || typeof item.data_base64 !== 'string') continue;
    const safeName = path.basename(typeof item.filename === 'string' && item.filename ? item.filename : `file_${i}.bin`);
    const target = path.join(directory, safeName);
    fs.writeFileSync(target, Buffer.from(item.data_base64, 'base64'));
    filePaths.push(target);
  }
  const cleanup = () => {
    fs.rmSync(directory, { recursive: true, force: true });
  };
  if (filePaths.length === 0) return cleanup;
  let input = await page.$('input[type="file"]');
  if (!input) {
    const uploadButton = await page.$('button[aria-label*="Upload" i], button[aria-label*="Add" i], button[aria-label*="Добавить" i], button[aria-label*="Загрузить" i]');
    if (uploadButton) {
      await uploadButton.click().catch(() => {});
      await page.waitForTimeout(300);
      input = await page.$('input[type="file"]');
    }
  }
  if (!input) {
    cleanup();
    throw Object.assign(new Error('Gemini upload input not found'), { code: 'generation_failed', status: 502 });
  }
  await input.setInputFiles(filePaths);
  // Give the Gemini UI time to finish staging attachments before submitting.
  await page.waitForTimeout(1500);
  return cleanup;
}

async function snapshotResponses(page) {
  return page.evaluate(({ responseSelectors, thoughtSelectors }) => {
    const extractMarkdown = (root, dropLastCodeBlock) => {
      if (!root) return '';
      const clone = root.cloneNode(true);
      const codeBlocks = [...clone.querySelectorAll('code-block')];
      if (dropLastCodeBlock && codeBlocks.length > 0) {
        const lastBlock = codeBlocks[codeBlocks.length - 1];
        let cursor = lastBlock;
        while (cursor && cursor !== clone) {
          let next = cursor.nextSibling;
          while (next) {
            const toRemove = next;
            next = next.nextSibling;
            toRemove.remove();
          }
          cursor = cursor.parentNode;
        }
        lastBlock.remove();
      } else {
        for (const block of codeBlocks) {
          const code = block.querySelector('code') || block.querySelector('pre');
          const header = block.querySelector('.code-block-decoration');
          let lang = '';
          if (header) {
            const candidate = (header.textContent || '').trim().toLowerCase().split(/\s+/)[0] || '';
            if (/^[a-z0-9_+#.-]{1,20}$/.test(candidate)) lang = candidate;
          }
          const body = (code ? (code.textContent || '') : '').replace(/\n+$/, '');
          block.replaceWith(document.createTextNode(`\n\`\`\`${lang}\n${body}\n\`\`\`\n`));
        }
      }
      const pres = [...clone.querySelectorAll('pre')];
      if (dropLastCodeBlock && codeBlocks.length === 0 && pres.length > 0) {
        const lastPre = pres[pres.length - 1];
        let cursor = lastPre;
        while (cursor && cursor !== clone) {
          let next = cursor.nextSibling;
          while (next) {
            const toRemove = next;
            next = next.nextSibling;
            toRemove.remove();
          }
          cursor = cursor.parentNode;
        }
        lastPre.remove();
      } else {
        for (const pre of pres) {
          const code = pre.querySelector('code');
          const body = (code ? (code.textContent || '') : (pre.textContent || '')).replace(/\n+$/, '');
          pre.replaceWith(document.createTextNode(`\n\`\`\`\n${body}\n\`\`\`\n`));
        }
      }
      for (const mathEl of clone.querySelectorAll('[data-math]')) {
        if (!mathEl.parentNode) continue;
        const tex = mathEl.getAttribute('data-math') || '';
        const isBlock = mathEl.classList.contains('math-block') || mathEl.tagName === 'DIV';
        mathEl.replaceWith(document.createTextNode(isBlock ? `\n$$${tex}$$\n` : `$${tex}$`));
      }
      for (const katex of clone.querySelectorAll('.katex-display, .katex')) {
        if (!katex.parentNode) continue;
        const annotation = katex.querySelector('annotation[encoding="application/x-tex"]') || katex.querySelector('annotation');
        if (annotation) {
          const isBlock = katex.classList.contains('katex-display') || Boolean(katex.closest('.math-block'));
          const tex = annotation.textContent || '';
          katex.replaceWith(document.createTextNode(isBlock ? `\n$$${tex}$$\n` : `$${tex}$`));
        } else {
          for (const dup of katex.querySelectorAll('.katex-html')) dup.remove();
        }
      }
      for (const math of clone.querySelectorAll('math')) {
        if (!math.parentNode) continue;
        const annotation = math.querySelector('annotation[encoding="application/x-tex"]') || math.querySelector('annotation');
        if (annotation) {
          math.replaceWith(document.createTextNode(`$${annotation.textContent || ''}$`));
        }
      }
      for (const chrome of clone.querySelectorAll('button, mat-icon, .code-block-decoration, .response-container-header')) {
        chrome.remove();
      }
      for (const br of clone.querySelectorAll('br')) {
        br.replaceWith(document.createTextNode('\n'));
      }
      for (const block of clone.querySelectorAll('p, div, li, h1, h2, h3, h4, h5, h6, tr, blockquote')) {
        block.appendChild(document.createTextNode('\n'));
      }
      return (clone.textContent || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    };

    let nodes = [];
    for (const selector of responseSelectors) {
      const found = [...document.querySelectorAll(selector)];
      if (found.length > 0) {
        nodes = found;
        break;
      }
    }
    let thoughtNodes = [];
    for (const selector of thoughtSelectors) {
      const found = [...document.querySelectorAll(selector)];
      if (found.length > 0) {
        thoughtNodes = found;
        break;
      }
    }
    const last = nodes.length > 0 ? nodes[nodes.length - 1] : null;
    const lastThought = thoughtNodes.length > 0 ? thoughtNodes[thoughtNodes.length - 1] : null;
    const hasCodeBlock = last ? Boolean(last.querySelector('code-block, pre')) : false;
    return {
      count: nodes.length,
      text: last ? extractMarkdown(last, false) : '',
      textBeforeCode: last && hasCodeBlock ? extractMarkdown(last, true) : '',
      hasCodeBlock,
      thought: lastThought ? (lastThought.innerText || '') : '',
      url: location.href,
    };
  }, { responseSelectors: RESPONSE_SELECTORS, thoughtSelectors: THOUGHT_SELECTORS });
}

async function isGenerating(page) {
  return page.evaluate((selectors) => {
    for (const selector of selectors) {
      const button = document.querySelector(selector);
      if (button && button.offsetParent !== null) return true;
    }
    return false;
  }, STOP_SELECTORS).catch(() => false);
}

async function startNewChat(page) {
  try {
    const clicked = await page.evaluate(() => {
      const selectors = [
        '[data-test-id="new-chat-button"] a',
        '[data-test-id="new-chat-button"]',
        'a[href="/app"]',
        'a[aria-label*="New chat" i]',
        'button[aria-label*="New chat" i]',
        'a[aria-label*="Новый чат" i]',
        'button[aria-label*="Новый чат" i]',
      ];
      for (const selector of selectors) {
        const element = document.querySelector(selector);
        if (element && element.offsetParent !== null) {
          element.click();
          return true;
        }
      }
      return false;
    });
    if (!clicked) return false;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const state = await page.evaluate(() => {
        const turns = document.querySelectorAll('user-query, model-response, .conversation-container');
        return { path: location.pathname, turns: turns.length };
      }).catch(() => null);
      if (state && state.path === '/app' && state.turns === 0) return true;
      await page.waitForTimeout(150);
    }
    return false;
  } catch {
    return false;
  }
}

async function insertPrompt(page, promptBox, prompt) {
  const started = Date.now();
  await promptBox.click();
  // insertText keeps the prompt byte for byte. Writing the DOM directly is
  // faster but changes whitespace, and the model then ignores the tool protocol.
  await page.keyboard.insertText(prompt);
  log('info', 'prompt insert', { ms: Date.now() - started, length: prompt.length });
}
async function submitPrompt(page, prompt) {
  const matchedSelector = await page.evaluate((selectors) => {
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (element && element.offsetParent !== null) return selector;
    }
    return '';
  }, PROMPT_SELECTORS).catch(() => '');
  let promptBox = matchedSelector ? await page.$(matchedSelector) : null;
  if (!promptBox) {
    const retry = await waitForPromptBox(page, 10000);
    if (!retry.element) {
      throw Object.assign(new Error(retry.state.detail || 'Gemini prompt input disappeared'), { code: retry.state.status, status: 504 });
    }
    promptBox = retry.element;
  }
  await insertPrompt(page, promptBox, prompt);
  await page.waitForTimeout(150);
  const clicked = await page.evaluate((selectors) => {
    for (const selector of selectors) {
      const button = document.querySelector(selector);
      if (!button || button.offsetParent === null) continue;
      if (button.disabled || button.getAttribute('aria-disabled') === 'true') continue;
      button.click();
      return true;
    }
    return false;
  }, SEND_SELECTORS).catch(() => false);
  if (clicked) return;
  await page.keyboard.press('Enter');
}

function sendError(response, status, code, message) {
  if (response.headersSent) {
    response.write(`event: error\ndata: ${JSON.stringify({ code, message })}\n\n`);
    response.end();
    return;
  }
  response.writeHead(status, { 'content-type': 'application/json', 'x-egress-error': code });
  response.end(JSON.stringify({ error: { code, message } }));
}

function sendSSE(response, event, payload) {
  if (response.writableEnded || response.destroyed) return;
  response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function readJsonBody(request, response, handler) {
  const parts = [];
  let size = 0;
  request.on('data', (part) => {
    size += part.length;
    if (size > MAX_REQUEST_BYTES) {
      sendError(response, 413, 'too_large', 'request body too large');
      request.destroy();
      return;
    }
    parts.push(part);
  });
  request.on('end', () => {
    if (response.headersSent) return;
    let body;
    try {
      body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch {
      sendError(response, 400, 'bad_request', 'body is not JSON');
      return;
    }
    handler(body).catch((error) => {
      const code = error && error.code ? error.code : 'internal';
      const status = error && error.status ? error.status : 500;
      log('error', 'request handler failed', { code, error: String(error && error.message) });
      sendError(response, status, code, String((error && error.message) || error));
    });
  });
}

async function handleVerify(response, input) {
  const account = typeof input.account === 'string' ? input.account : '';
  if (!account) {
    sendError(response, 400, 'bad_request', 'account is required');
    return;
  }
  const discoverModels = input.discover_models !== false;
  const fresh = input.fresh === true;
  const t0 = Date.now();
  await withSession(account, input.cookies, async (current) => {
    const page = current.page;
    const wasFresh = current.fresh;
    if (!discoverModels) {
      if (!wasFresh && page.url().startsWith(APP_URL)) {
        const warm = await verifyWarmSession(page);
        if (warm.status === 'ok') {
          const cookies = exportCookies(await current.context.cookies());
          log('info', 'verify ok', { account_hash: hashOf(account), discover_models: false, method: warm.method, ms: Date.now() - t0 });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ signed_in: true, cookies }));
          return;
        }
      }
      if (!wasFresh) {
        await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT_MS });
      }
      current.fresh = false;
      const signed = await waitForSignedIn(page, 12000);
      if (!signed.ok) {
        if (signed.state.status === 'timeout') {
          log('warn', 'verify timed out', { account_hash: hashOf(account), discover_models: false, ms: Date.now() - t0, ...(await collectPageDiagnostics(page)) });
        }
        const status = signed.state.status === 'auth_required' ? 401 : signed.state.status === 'risk_challenge' ? 429 : 504;
        if (signed.state.status !== 'ok') retireSession(account, current, signed.state.status);
        sendError(response, status, signed.state.status, signed.state.detail);
        return;
      }
      const cookies = exportCookies(await current.context.cookies());
      log('info', 'verify ok', { account_hash: hashOf(account), discover_models: false, method: signed.method, ms: Date.now() - t0 });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ signed_in: true, cookies }));
      return;
    }
    if (!wasFresh && !page.url().startsWith(APP_URL)) {
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT_MS });
    }
    current.fresh = false;
    const signed = await waitForSignedIn(page, 15000);
    if (!signed.ok) {
      if (signed.state.status === 'timeout') {
        log('warn', 'verify timed out', { account_hash: hashOf(account), discover_models: true, ms: Date.now() - t0, ...(await collectPageDiagnostics(page)) });
      }
      const status = signed.state.status === 'auth_required' ? 401 : signed.state.status === 'risk_challenge' ? 429 : 504;
      if (signed.state.status !== 'ok') retireSession(account, current, signed.state.status);
      sendError(response, status, signed.state.status, signed.state.detail);
      return;
    }
    let otBody = wasFresh ? await waitForOtAQ7bBody(current, 8000) : '';
    if (!otBody) {
      otBody = await fetchOtAQ7bInPage(page, current.otAQ7bPostData);
    }
    if (otBody) {
      const fastModels = modelsFromOtAQ7b(otBody);
      if (fastModels) {
        const cookies = exportCookies(await current.context.cookies());
        log('info', 'verify ok', { account_hash: hashOf(account), discover_models: true, method: 'otAQ7b', ms: Date.now() - t0, models: fastModels.models, tier: fastModels.tier });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ signed_in: true, models: fastModels.models, tier: fastModels.tier, cookies }));
        return;
      }
      log('warn', 'otAQ7b parse empty', { account_hash: hashOf(account), len: otBody.length });
    }
    const ready = await waitForPromptBox(page, 45000);
    if (!ready.element) {
      if (ready.state.status === 'timeout') {
        log('warn', 'verify timed out', { account_hash: hashOf(account), discover_models: true, ms: Date.now() - t0, ...(await collectPageDiagnostics(page)) });
      }
      const status = ready.state.status === 'auth_required' ? 401 : ready.state.status === 'risk_challenge' ? 429 : 504;
      if (ready.state.status !== 'ok') retireSession(account, current, ready.state.status);
      sendError(response, status, ready.state.status, ready.state.detail);
      return;
    }
    const postAuth = await inspectAuthState(page);
    if (postAuth.status !== 'ok') {
      const status = postAuth.status === 'auth_required' ? 401 : 429;
      retireSession(account, current, postAuth.status);
      sendError(response, status, postAuth.status, postAuth.detail);
      return;
    }
    const discovered = await readModels(page);
    current.hasReasoning = discovered.hasReasoning;
    const cookies = exportCookies(await current.context.cookies());
    log('info', 'verify ok', { account_hash: hashOf(account), discover_models: true, method: 'prompt_box', ms: Date.now() - t0, models: discovered.models, has_reasoning: discovered.hasReasoning });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ signed_in: true, models: discovered.models, tier: discovered.tier, cookies }));
  }, { fresh });
}

async function handleChat(response, input) {
  const account = typeof input.account === 'string' ? input.account : '';
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  if (!account || (!prompt && (!Array.isArray(input.attachments) || input.attachments.length === 0))) {
    sendError(response, 400, 'bad_request', 'account and prompt are required');
    return;
  }
  let clientClosed = false;
  response.on('close', () => { clientClosed = true; });

  await withSession(account, input.cookies, async (current) => {
    const page = current.page;
    const t0 = Date.now();
    const marks = {};
    const mark = (name) => { marks[name] = Date.now() - t0; };
    const targetUrl = typeof input.conversation_url === 'string' && input.conversation_url.startsWith(BASE + '/app/')
      ? input.conversation_url
      : APP_URL;
    const canReuse = !current.dirty && !current.fresh && targetUrl === APP_URL && page.url().startsWith(APP_URL);
    const reused = canReuse && (page.url() === APP_URL || await startNewChat(page));
    if (!reused && (current.dirty || (!current.fresh && page.url() !== targetUrl) || (targetUrl !== APP_URL && page.url() !== targetUrl))) {
      for (let attempt = 0; ; attempt++) {
        try {
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT_MS });
          break;
        } catch (err) {
          if (attempt >= 2 || !/ERR_ABORTED|detached/i.test(String(err && err.message))) throw err;
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }
      current.dirty = false;
      current.selectedModel = '';
      current.selectedEffort = '';
    }
    current.fresh = false;
    mark('nav');
    const ready = await waitForPromptBox(page, 45000);
    mark('prompt_ready');
    if (!ready.element) {
      const status = ready.state.status === 'auth_required' ? 401 : ready.state.status === 'risk_challenge' ? 429 : 504;
      retireSession(account, current, ready.state.status);
      sendError(response, status, ready.state.status, ready.state.detail);
      return;
    }
    if (input.model && current.selectedModel !== input.model) {
      await selectModel(page, input.model);
      current.selectedModel = input.model;
    }
    if (input.reasoning_effort && input.reasoning_effort !== 'none' && current.hasReasoning !== false && current.selectedEffort !== input.reasoning_effort) {
      await selectReasoningEffort(page, input.reasoning_effort);
      current.selectedEffort = input.reasoning_effort;
    }
    mark('mode_selected');
    const cleanupFiles = await attachFiles(page, input.attachments);
    const before = await snapshotResponses(page);
    try {
      await submitPrompt(page, prompt);
    } finally {
      cleanupFiles();
    }

    mark('submitted');
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });

    let sentText = '';
    let sentThought = '';
    let lastSnapText = '';
    let lastConversationUrl = '';
    let started = false;
    let stableTicks = 0;
    const startTime = Date.now();
    const deadline = startTime + RESPONSE_TOTAL_TIMEOUT_MS;

    const emitTail = (candidate) => {
      if (candidate && candidate.length > sentText.length && candidate.startsWith(sentText)) {
        sendSSE(response, 'content', { delta: candidate.slice(sentText.length) });
        sentText = candidate;
      }
    };

    while (!clientClosed && Date.now() < deadline) {
      await page.waitForTimeout(POLL_INTERVAL_MS);
      const snap = await snapshotResponses(page);
      const generating = await isGenerating(page);

      if (snap.url && snap.url !== lastConversationUrl && CONVERSATION_ID_PATTERN.test(snap.url)) {
        lastConversationUrl = snap.url;
        const match = CONVERSATION_ID_PATTERN.exec(snap.url);
        if (match) sendSSE(response, 'meta', { conversation_url: snap.url, conversation_id: match[1] });
      }

      if (snap.count > before.count) {
        if (!marks.first_change && (snap.text || snap.thought)) mark('first_change');
        if (snap.thought && snap.thought.length > sentThought.length && snap.thought.startsWith(sentThought)) {
          sendSSE(response, 'reasoning', { delta: snap.thought.slice(sentThought.length) });
          sentThought = snap.thought;
          started = true;
        }
        if (snap.text !== lastSnapText) {
          lastSnapText = snap.text;
          stableTicks = 0;
          if (snap.text) started = true;
        } else if (started && !generating) {
          stableTicks += 1;
        }
        // Hold back an in-progress code block until generation stops so syntax
        // highlighting and DOM mutations cannot break append-only SSE deltas.
        // Raw JSON (tool calls) is rendered as markdown while it streams, so its
        // text can be rewritten. Hold it back until generation stops.
        const looksStructured = /^\s*(```|\{|\[)/.test(snap.text);
        let candidate = generating && looksStructured ? '' : (generating && snap.hasCodeBlock ? snap.textBeforeCode : snap.text);
        // Inline markdown (`code`, **bold**) is rewritten once its closing marker
        // arrives, so while generating only emit complete lines.
        if (generating && candidate) candidate = candidate.slice(0, candidate.lastIndexOf('\n') + 1);
        if (candidate && candidate.length > sentText.length && candidate.startsWith(sentText)) {
          emitTail(candidate);
          started = true;
          stableTicks = 0;
        }
      }

      if (!started && Date.now() - startTime > RESPONSE_START_TIMEOUT_MS) {
        const authState = await inspectAuthState(page);
        if (authState.status !== 'ok') {
          retireSession(account, current, authState.status);
          sendSSE(response, 'error', { code: authState.status, message: authState.detail });
          response.end();
          return;
        }
        const pageText = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
        if (MODEL_LIMIT_PATTERN.test(pageText)) {
          sendSSE(response, 'error', { code: 'model_limit', message: 'Gemini reached the limit of this model' });
          response.end();
          return;
        }
        sendSSE(response, 'error', { code: 'timeout', message: 'Gemini did not start answering in time' });
        response.end();
        return;
      }

      const requiredTicks = isUnfinishedStructured(snap.text) ? STRUCTURED_STABLE_TICKS_REQUIRED : STABLE_TICKS_REQUIRED;
      if (started && !generating && stableTicks >= requiredTicks) {
        emitTail(snap.text);
        if (snap.text && !snap.text.startsWith(sentText)) {
          log('warn', 'response text diverged from streamed prefix', { sent_len: sentText.length, final_len: snap.text.length });
        }
        mark('done');
        log('info', 'chat timing ms', { ...marks, model: input.model, effort: input.reasoning_effort || '', prompt_len: prompt.length, out_len: sentText.length, head: sentText.slice(0, 120), tail: sentText.slice(-160) });
        const cookies = exportCookies(await current.context.cookies());
        sendSSE(response, 'done', { finished: true, cookies });
        response.end();
        return;
      }
    }

    if (clientClosed) {
      current.dirty = true;
      return;
    }
    current.dirty = true;
    sendSSE(response, 'error', { code: 'timeout', message: 'Gemini response timed out' });
    response.end();
  });
}

async function deleteConversationInPage(page, conversationId) {
  return page.evaluate(async ({ rpcId, id }) => {
    const wiz = window.WIZ_global_data || {};
    const at = wiz.SNlM0e;
    const bl = wiz.cfb2h;
    const fsid = wiz.FdrFJe;
    if (!at) return { ok: false, status: 0, error: 'missing SNlM0e' };
    const query = new URLSearchParams({
      rpcids: rpcId,
      'source-path': '/app',
      bl: bl || '',
      'f.sid': fsid || '',
      hl: 'en',
      _reqid: String(Math.floor(100000 + Math.random() * 900000)),
      rt: 'c',
    });
    const inner = JSON.stringify([[[rpcId, JSON.stringify([id]), null, 'generic']]]);
    const body = new URLSearchParams({ 'f.req': inner, at });
    const result = await fetch('/_/BardChatUi/data/batchexecute?' + query.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'x-same-domain': '1' },
      body,
      credentials: 'include',
    });
    return { ok: result.ok, status: result.status };
  }, { rpcId: DELETE_CHAT_RPC, id: conversationId });
}

async function handleDelete(response, input) {
  const account = typeof input.account === 'string' ? input.account : '';
  const conversationId = typeof input.conversation_id === 'string' ? input.conversation_id : '';
  if (!account || !conversationId) {
    sendError(response, 400, 'bad_request', 'account and conversation_id are required');
    return;
  }
  if (input.detach === true) {
    response.writeHead(202, { 'content-type': 'application/json' });
    response.end('{"status":"accepted"}');
    withSession(account, input.cookies, async (current) => {
      const result = await deleteConversationInPage(current.page, conversationId);
      if (!result.ok) log('warn', 'detached delete failed', { account_hash: hashOf(account), ...result });
    }).catch((error) => log('warn', 'detached delete error', { account_hash: hashOf(account), error: String(error && error.message) }));
    return;
  }
  const result = await withSession(account, input.cookies, (current) => deleteConversationInPage(current.page, conversationId));
  response.writeHead(result.ok ? 200 : 502, { 'content-type': 'application/json' });
  response.end(JSON.stringify(result));
}

const server = http.createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    launchBrowser().then(
      () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"status":"ok"}');
      },
      (error) => sendError(response, 503, 'browser_unavailable', String(error && error.message)),
    );
    return;
  }
  if (request.method !== 'POST') {
    sendError(response, 404, 'not_found', 'unknown route');
    return;
  }
  if (request.url === '/verify') return readJsonBody(request, response, (body) => handleVerify(response, body));
  if (request.url === '/chat') return readJsonBody(request, response, (body) => handleChat(response, body));
  if (request.url === '/delete') return readJsonBody(request, response, (body) => handleDelete(response, body));
  sendError(response, 404, 'not_found', 'unknown route');
});

server.listen(PORT, '0.0.0.0', () => log('info', 'listening', { port: PORT }));
launchBrowser().catch((error) => log('error', 'browser failed to start', { error: String(error && error.message) }));

const shutdown = async () => {
  server.close();
  if (browserPromise) await browserPromise.then((browser) => browser.close()).catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
