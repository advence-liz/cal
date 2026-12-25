import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import puppeteer from 'puppeteer';
import { createWatchlist } from '../watchlist.js';
let server, browser, origin;

test('client auth uses same-origin no-store JSON with redirect-error and cancellation', async () => {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async (path, init) => {
    calls.push({ path, init });
    return { ok: true, json: async () => path === 'account-config.json' ? { origin: 'https://cal.example' } : path === 'api/account' ? { user: null } : { ok: true } };
  };
  try {
    const model = createWatchlist({ origin: 'https://cal.example', storage: { getItem: () => null } });
    await model.connect(); await model.passwordAction('signin', { email: 'member@example.com', password: 'test-password' });
    const call = calls.at(-1);
    assert.equal(call.path, 'api/auth/sign-in/email');
    assert.equal(call.init.credentials, 'same-origin'); assert.equal(call.init.cache, 'no-store'); assert.equal(call.init.redirect, 'error');
    assert.equal(call.init.headers['Content-Type'], 'application/json'); assert.equal(call.init.method, 'POST');
    assert.ok(call.init.signal instanceof AbortSignal); model.stop(); assert.equal(call.init.signal.aborted, true);
  } finally { globalThis.fetch = original; }
});

test('client auth gate rejects overlapping writes and late cancelled results', async () => {
  let release, signal;
  const model = createWatchlist({ origin: 'https://cal.example', storage: { getItem: () => null }, request: async (path, body, currentSignal) => {
    if (path === 'account-config.json') return { origin: 'https://cal.example' };
    if (path === 'api/account') return { user: null };
    signal = currentSignal; return new Promise(resolve => { release = resolve; });
  } });
  await model.connect(); const first = model.passwordAction('signup', { name: 'Member', email: 'member@example.com', password: 'test-password' });
  assert.equal((await model.passwordAction('signup', {})).ok, false);
  model.stop(); assert.equal(signal.aborted, true); release({ ok: true, codes: ['1', '2', '3', '4', '5'] });
  assert.equal((await first).ok, false); assert.equal(model.busy, false);
});
const root = new URL('../', import.meta.url);
before(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
    try { const body = await readFile(new URL(path, root)); res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.json') ? 'application/json' : 'text/html'); res.end(body); }
    catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); });
async function visit(file, run, options = {}) {
  const page = await browser.newPage(), requests = [], errors = [];
  let signedIn = Boolean(options.signedIn);
  page.on('pageerror', e => errors.push(e.message));
  await page.evaluateOnNewDocument(() => { try { localStorage.clear(); } catch { /* Aborted external navigation has an opaque origin. */ } });
  page.setDefaultTimeout(5000);
  await page.setRequestInterception(true);
  page.on('request', async req => {
    const path = new URL(req.url()).pathname;
    if (path === '/account-config.json') return req.respond({ contentType: 'application/json', body: JSON.stringify({ origin: options.remote || origin }) });
    if (path.startsWith('/api/')) {
      requests.push({ path, method: req.method(), body: req.postData() && JSON.parse(req.postData()), headers: req.headers() });
      let data = path === '/api/account' ? { user: signedIn ? { id: 'user-1', name: 'Test user' } : null } : path === '/api/watchlist' ? { ids: ['gold'] } : path === '/api/auth/recovery-status' ? (options.proof ? { ready: true, email: 'member@example.com' } : { ready: false }) : { ok: true };
      let status = 200;
      if (options.respond) ({ data = data, status = status } = await options.respond(path, req, data));
      if (status === 200 && ['/api/auth/sign-up/email', '/api/auth/sign-in/email'].includes(path)) signedIn = true;
      return req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    }
    if (!req.url().startsWith(origin)) return req.abort();
    return req.continue();
  });
  try { await page.goto(`${origin}/${file}`, { waitUntil: 'load' }); await page.waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('未登录') || document.querySelector('#market-account-status')?.textContent.includes('Test user') || document.querySelector('#market-account-note')?.textContent.includes('独立')); await run(page, requests); assert.deepEqual(errors, []); }
  finally { await page.close(); }
}
const fill = (page, values) => page.evaluate(values => { for (const [name, value] of Object.entries(values)) { const input = document.querySelector(`[name="${name}"]`); input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); } }, values);
const codes = ['code-one', 'code-two', 'code-three', 'code-four', 'code-five'];
const open = async page => {
  // Language changes rerender the header; opening must not accidentally toggle
  // an already-open menu closed. Enabled inputs alone do not prove visibility.
  if (await page.$eval('#market-account-menu', menu => menu.hidden)) await page.click('#market-account-login');
  await page.waitForFunction(() => document.querySelector('#account-email-choice').hidden || !document.querySelector('#account-email-choice').disabled);
  if (await page.$eval('#account-email-panel', panel => panel.hidden)) await page.click('#account-email-choice');
  await page.waitForSelector('#account-password-submit', { visible: true });
  await page.waitForFunction(() => !document.querySelector('#account-password-submit').disabled);
  assert.deepEqual(await page.$$eval('.account-password input', els => els
    .filter(el => el.getBoundingClientRect().width > 0)
    .map(el => ({ name: el.name, fontSize: parseFloat(getComputedStyle(el).fontSize) }))
    .filter(item => item.fontSize < 16)), [], 'iOS keeps 16px account inputs to avoid focus zoom');
};
const select = (page, mode) => page.click(`#account-mode-${mode}`);
const submit = page => page.click('#account-password-submit');
const shownCodes = page => page.waitForSelector('#account-recovery-codes:not([hidden])');
const language = page => page.click('#market-language, #languageToggle');

for (const file of ['index.html', 'market.html']) test(`${file}: signup persists fields across language changes and protects one-time codes`, async () => {
  await visit(file, async (page, requests) => {
    await open(page); await select(page, 'signup');
    await fill(page, { name: 'Member', email: 'member@example.com', password: 'saved-test-password' });
    await language(page);
    assert.equal(await page.$eval('[name="password"]', e => e.value), 'saved-test-password');
    assert.equal(await page.$eval('[name="password"]', e => e.minLength), 12);
    assert.equal(await page.$eval('[name="password"]', e => e.maxLength), 128);
    await open(page);
    await submit(page); await shownCodes(page);
    assert.deepEqual(await page.$$eval('#account-recovery-codes li', els => els.map(e => e.textContent)), codes);
    assert.equal(await page.$eval('[name="password"]', e => e.value), '');
    await page.keyboard.press('Escape'); await page.click('main');
    await page.evaluate(() => document.querySelector('#market-language, #languageToggle').focus());
    assert.equal(await page.$eval('#market-account-menu', e => e.hidden), false);
    await language(page);
    assert.deepEqual(await page.$$eval('#account-recovery-codes li', els => els.map(e => e.textContent)), codes);
    await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw Error('clipboard denied'); } } }); });
    await page.click('#account-recovery-copy');
    await page.waitForFunction(() => /无法复制|Could not copy/.test(document.querySelector('#account-password-message').textContent));
    const saved = await page.evaluate(() => JSON.stringify({ ...localStorage }));
    assert.ok(!saved.includes('saved-test-password') && !saved.includes('code-one'));
    await page.click('#account-recovery-saved');
    assert.equal(await page.$eval('#account-recovery-codes', e => e.hidden), true);
    assert.equal(await page.$$eval('#account-recovery-codes li', els => els.length), 0);
    assert.equal(requests.filter(r => r.path === '/api/watchlist/import').length, 0);
    assert.deepEqual(requests.find(r => r.path === '/api/auth/sign-up/email').body, { name: 'Member', email: 'member@example.com', password: 'saved-test-password' });
  }, { respond: path => path === '/api/auth/sign-up/email' ? { data: { ok: true, codes } } : {} });
});

test('one-time recovery rotates codes and requires subsequent sign-in', async () => {
  await visit('market.html', async (page, requests) => {
    await open(page); await select(page, 'recover');
    assert.equal(await page.$eval('[name="code"]', e => e.autocomplete), 'one-time-code');
    assert.equal(await page.$eval('[name="newPassword"]', e => e.autocomplete), 'new-password');
    await fill(page, { email: 'member@example.com', code: 'old-once-code', newPassword: 'replacement-password' });
    await submit(page); await shownCodes(page);
    assert.deepEqual(requests.find(r => r.path === '/api/auth/recover-password').body, { email: 'member@example.com', code: 'old-once-code', newPassword: 'replacement-password' });
    assert.equal(await page.$eval('#market-account-avatar', e => e.hidden), true);
    await page.click('#account-recovery-saved');
    assert.match(await page.$eval('#account-password-message', e => e.textContent), /重新登录|Sign in again/);
    assert.equal(await page.$eval('[name="newPassword"]', e => e.value), '');
    assert.equal(await page.$eval('[name="code"]', e => e.value), '');
  }, { respond: path => path === '/api/auth/recover-password' ? { data: { ok: true, codes } } : {} });
});

test('reissue uses current password and X-Cal-Account; wrong password preserves session', async () => {
  let attempts = 0;
  await visit('index.html', async (page, requests) => {
    await page.click('#market-account-avatar');
    assert.equal(await page.$eval('#account-password-form', el => el.hidden), true, 'Signed-in menu stays compact until recovery setup is selected');
    await page.click('#account-mode-reissue');
    await fill(page, { password: 'wrong-password' }); await submit(page);
    await page.waitForFunction(() => /操作未完成/.test(document.querySelector('#account-password-message').textContent));
    assert.equal(await page.$eval('#market-account-avatar', e => e.hidden), false);
    await fill(page, { password: 'current-password' }); await submit(page); await shownCodes(page);
    const writes = requests.filter(r => r.path === '/api/account/password/recovery-codes');
    assert.deepEqual(writes.map(r => r.body), [{ password: 'wrong-password' }, { password: 'current-password' }]);
    assert.ok(writes.every(r => r.headers['x-cal-account'] === 'user-1'));
    await page.click('#account-recovery-exit');
    assert.equal(await page.$eval('#market-account-menu', e => e.hidden), true);
    assert.equal(await page.$eval('#account-recovery-codes', e => e.textContent.includes('code-one')), false);
  }, { signedIn: true, respond: path => path === '/api/account/password/recovery-codes' ? (++attempts === 1 ? { status: 401, data: { secret: 'never show this' } } : { data: { codes } }) : {} });
});

for (const status of [400, 401, 409, 429, 503]) test(`password ${status}: safe localized errors and one pending request`, async () => {
  await visit('market.html', async (page, requests) => {
    await open(page); await page.waitForFunction(() => !document.querySelector('#account-password-submit').disabled);
    await fill(page, { email: 'member@example.com', password: 'secret-test-password' });
    await page.evaluate(() => { document.querySelector('#account-password-form').requestSubmit(); document.querySelector('#account-password-form').requestSubmit(); });
    await page.waitForFunction(() => /操作未完成|请求过于频繁/.test(document.querySelector('#account-password-message').textContent));
    assert.equal(requests.filter(r => r.path === '/api/auth/sign-in/email').length, 1);
    assert.equal(await page.$eval('[name="password"]', e => e.value), 'secret-test-password');
    assert.equal(await page.$eval('#market-account-menu', e => e.textContent.includes('secret backend diagnostic')), false);
    if (status === 429) assert.equal(await page.$eval('#account-password-submit', e => e.disabled), true);
    await language(page);
    assert.match(await page.$eval('#account-password-message', e => e.textContent), status === 429 ? /Wait one minute/ : /Request not completed/);
  }, { respond: path => path === '/api/auth/sign-in/email' ? { status, data: { error: 'secret backend diagnostic' } } : {} });
});

test('GitHub marker alone does not unlock completion; server proof does', async () => {
  await visit('market.html?recovery=github', async page => {
    await page.waitForSelector('#market-account-menu:not([hidden])'); await page.waitForFunction(() => !document.querySelector('#account-password-submit').disabled);
    assert.equal(await page.$eval('[name="newPassword"]', e => e.disabled), true);
  });
  await visit('market.html?recovery=github', async (page, requests) => {
    await page.waitForSelector('#market-account-menu:not([hidden])'); await page.waitForFunction(() => !document.querySelector('[name="newPassword"]').disabled);
    assert.equal(await page.$eval('[name="email"]', e => e.disabled), true);
    await fill(page, { newPassword: 'github-replacement-password' }); await submit(page); await shownCodes(page);
    assert.deepEqual(requests.find(r => r.path === '/api/auth/recover/github/complete').body, { newPassword: 'github-replacement-password' });
    assert.equal(await page.$eval('#market-account-avatar', e => e.hidden), true);
    await page.click('#account-recovery-saved');
    assert.match(await page.$eval('#account-password-message', e => e.textContent), /重新登录|Sign in again/);
  }, { proof: true, respond: path => path === '/api/auth/recover/github/complete' ? { data: { ok: true, codes } } : {} });
});

for (const mode of ['normal', 'recovery']) test(`GitHub ${mode} rejects malicious redirect`, async () => {
  await visit('market.html', async (page, requests) => {
    await open(page); await page.waitForFunction(() => !document.querySelector('#account-password-submit').disabled);
    if (mode === 'recovery') { await select(page, 'recover'); await fill(page, { email: 'member@example.com' }); }
    await page.click(mode === 'recovery' ? '#account-github-recovery' : '#account-github-login');
    await page.waitForFunction(() => /未完成/.test(document.querySelector('#market-account-menu').textContent));
    assert.equal(new URL(page.url()).origin, origin);
    const req = requests.find(r => r.path === (mode === 'recovery' ? '/api/auth/recover/github' : '/api/auth/sign-in/social'));
    assert.equal(req.method, 'POST');
    if (mode === 'recovery') assert.deepEqual(req.body, { email: 'member@example.com' });
    else assert.equal(req.body.provider, 'github');
  }, { respond: path => ['/api/auth/recover/github', '/api/auth/sign-in/social'].includes(path) ? { data: { url: 'https://github.com.attacker.example/login' } } : {} });
});

for (const file of ['index.html', 'market.html']) for (const width of [1600, 1280, 390, 320]) for (const theme of ['light', 'dark']) test(`${file} ${width} ${theme}: bounded menu and keyboard dismissal`, async () => {
  await visit(file, async page => {
    await page.setViewport({ width, height: 900 });
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.focus('#market-account-login'); await page.keyboard.press('Enter');
    const bounds = await page.$eval('#market-account-menu', e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom, overflow: e.scrollWidth > e.clientWidth }; });
    assert.ok(bounds.left >= 0 && bounds.right <= width && bounds.bottom <= 900, JSON.stringify(bounds));
    assert.equal(bounds.overflow, false);
    assert.equal(await page.$eval('#market-account-menu', e => e.getAttribute('role')), 'dialog');
    assert.ok(await page.$eval('#market-account-menu', e => e.contains(document.activeElement)));
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('#market-account-menu', e => e.hidden), true);
    assert.equal(await page.$eval('#market-account-login', e => e === document.activeElement), true);
    await open(page); await page.evaluate(() => document.querySelector('#market-language, #languageToggle').focus());
    assert.equal(await page.$eval('#market-account-menu', e => e.hidden), true);
    await open(page); await page.mouse.click(8, 880);
    assert.equal(await page.$eval('#market-account-menu', e => e.hidden), true);
    await open(page); await select(page, 'signup');
    await fill(page, { name: 'Member', email: 'member@example.com', password: 'a-valid-long-password' });
    await submit(page); await shownCodes(page);
    const codeBounds = await page.$eval('#market-account-menu', e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom, overflow: e.scrollWidth > e.clientWidth }; });
    assert.ok(codeBounds.left >= 0 && codeBounds.right <= width && codeBounds.bottom <= 900, JSON.stringify(codeBounds));
    assert.equal(codeBounds.overflow, false);
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('#market-account-menu', e => e.hidden), false);
  }, { respond: path => path === '/api/auth/sign-up/email' ? { data: { ok: true, codes } } : {} });
});

test('remote mirror hands off before allowing credential entry', async () => {
  await visit('index.html', async (page, requests) => {
    assert.equal(await page.$eval('[name="password"]', e => e.disabled), true);
    assert.equal(await page.$eval('#market-account-menu', e => e.hidden), true);
    const navigation = page.waitForRequest(req => req.url().startsWith('https://canonical.example/market.html'));
    await page.click('#market-account-login');
    const req = await navigation;
    assert.equal(new URL(req.url()).origin, 'https://canonical.example');
    assert.ok(new URL(req.url()).searchParams.has('import'));
    assert.equal(requests.filter(r => r.path.startsWith('/api/auth/')).length, 0);
  }, { remote: 'https://canonical.example' });
});

for (const method of ['normal', 'recovery']) test(`valid GitHub ${method} redirect remains available`, async () => {
  await visit('market.html', async (page, requests) => {
    await open(page);
    if (method === 'recovery') { await select(page, 'recover'); await fill(page, { email: 'member@example.com' }); }
    const navigation = page.waitForRequest(req => req.url().startsWith('https://github.com/login/oauth/authorize'));
    await page.click(method === 'recovery' ? '#account-github-recovery' : '#account-github-login');
    assert.equal(new URL((await navigation).url()).origin, 'https://github.com');
    if (method === 'recovery') assert.deepEqual(requests.find(r => r.path === '/api/auth/recover/github').body, { email: 'member@example.com' });
  }, { respond: path => ['/api/auth/recover/github', '/api/auth/sign-in/social'].includes(path) ? { data: { url: 'https://github.com/login/oauth/authorize?client_id=test' } } : {} });
});

test('new-password forms enforce 12–128 characters without making an invalid request', async () => {
  await visit('market.html', async (page, requests) => {
    await open(page); await select(page, 'signup');
    await fill(page, { name: 'Member', email: 'member@example.com', password: 'too-short' });
    // Puppeteer's synthetic .value does not set the browser's user-input flag.
    await page.$eval('[name="password"]', e => { e.value = ''; });
    await page.type('[name="password"]', 'too-short');
    await submit(page);
    assert.equal(requests.filter(r => r.path === '/api/auth/sign-up/email').length, 0);
    assert.equal(await page.$eval('[name="password"]', e => e.validity.tooShort), true);
  });
});

for (const file of ['index.html', 'market.html']) test(`${file}: login methods recommend GitHub before showing email fields`, async () => {
  await visit(file, async (page, requests) => {
    await page.click('#market-account-login');
    await page.waitForFunction(() => !document.querySelector('#account-github-login').disabled);
    assert.equal(await page.$eval('#account-password-form', e => e.hidden), true, 'Email form must not be the default login method');
    assert.equal(await page.$eval('#account-password-title', e => e.textContent), '选择登录方式');
    assert.match(await page.$eval('#account-github-login', e => e.textContent), /GitHub.*推荐/);
    assert.ok(await page.$('#account-email-choice'), 'Email must have a separate method choice');
    assert.equal(requests.filter(r => r.method === 'POST').length, 0, 'Choosing a method never starts authentication implicitly');
  });
});
for (const file of ['index.html', 'market.html']) test(`${file}: login methods preserve email drafts across choices and language`, async () => {
  await visit(file, async (page, requests) => {
    await page.click('#market-account-login');
    await page.waitForFunction(() => !document.querySelector('#account-github-login').disabled);
    assert.ok(await page.$('#account-email-choice'), 'Email needs an explicit choice before its form');
    await page.click('#account-email-choice');await select(page, 'signup');
    await fill(page, { name: 'Member', email: 'member@example.com', password: 'draft-password-only' });
    await page.click('#account-email-choice');
    assert.equal(await page.$eval('#account-password-form', e => e.hidden), true);
    const hiddenSubmissions = await page.$eval('#account-password-form', async form => {
      const original = window.fetch; let attempts = 0;
      window.fetch = (url, init) => { if (init?.method === 'POST') attempts++; return original(url, init); };
      try { form.requestSubmit(); await new Promise(resolve => setTimeout(resolve, 50)); return attempts; }
      finally { window.fetch = original; }
    });
    assert.equal(hiddenSubmissions, 0, 'Collapsed email fields must never submit');
    await language(page);
    if (await page.$eval('#market-account-menu', e => e.hidden)) await page.click('#market-account-login');
    await page.click('#account-email-choice');
    assert.equal(await page.$eval('[name="password"]', e => e.value), 'draft-password-only');
    assert.equal(await page.$eval('[name="email"]', e => e.value), 'member@example.com');
    assert.equal(await page.$eval('#account-mode-signup', e => e.getAttribute('aria-pressed')), 'true');
    assert.equal(await page.$eval('#account-email-choice', e => e.getAttribute('aria-expanded')), 'true');
    assert.equal(await page.evaluate(() => JSON.stringify({...localStorage}).includes('draft-password-only')), false);
    assert.equal(requests.filter(r => r.method === 'POST').length, 0);
  });
});

for (const file of ['index.html', 'market.html']) test(`${file}: header opens password sign-in without navigation`, async () => {
  await visit(file, async (page, requests) => {
    await open(page);
    assert.equal(await page.$eval('#account-password-form', e => e.hidden), false, 'Email choice opens its form');
    assert.equal(await page.$eval('[name="password"]', e => e.autocomplete), 'current-password');
    await fill(page, { email: 'member@example.com', password: 'long-test-password' });
    await page.click('#account-password-submit');
    await page.waitForSelector('#market-account-avatar:not([hidden])');
    assert.deepEqual(requests.find(r => r.path === '/api/auth/sign-in/email').body, { email: 'member@example.com', password: 'long-test-password' });
    assert.equal(requests.filter(r => r.path === '/api/watchlist/import').length, 0);
  });
});
