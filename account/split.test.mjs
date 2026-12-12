import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { Pool } from 'pg';
import { createAccountApp } from './app.mjs';
import { createApp } from '../server.mjs';
import { buildStatic } from '../scripts/build-static.mjs';
import { startTestDatabase } from './test-database.mjs';

let database, pool, backend, site, origin, webOrigin, runtime, staticDir, user, cookie;
const secret = 'split-site-test-session-signing-only';
before(async () => {
  database = await startTestDatabase();
  pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:${database.port}/cal_account_test`, max: 4 });
  backend = createServer(); site = createServer();
  for (const server of [backend, site]) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  origin = `http://127.0.0.1:${backend.address().port}`;
  webOrigin = `http://127.0.0.1:${site.address().port}`;
  staticDir = await mkdtemp(join(tmpdir(), 'cal-split-'));
  await buildStatic(staticDir);
  runtime = await createAccountApp({ pool, origin, webOrigin, secret, production: false, staticDir, github: { clientId: 'test-client', clientSecret: 'test-provider' } });
  backend.on('request', await createApp({ accountApp: runtime.app, webOrigin, production: false }));
  const app = express();
  app.get('/account-config.json', (_req, res) => res.json({ origin: webOrigin }));
  // Model Render's same-origin /api/* reverse proxy with real HTTP and cookies.
  app.use('/api', async (req, res, next) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const headers = { ...req.headers }; delete headers.host; delete headers.connection; delete headers['content-length'];
      const response = await fetch(`${origin}${req.originalUrl}`, { method: req.method, headers, redirect: 'manual', ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
      for (const [key, value] of response.headers) if (!['set-cookie', 'transfer-encoding', 'content-encoding', 'content-length'].includes(key)) res.set(key, value);
      const cookies = response.headers.getSetCookie(); if (cookies.length) res.set('Set-Cookie', cookies);
      res.status(response.status).end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { next(error); }
  });
  app.use(express.static(staticDir)); site.on('request', app);
  const context = await runtime.auth.$context;
  user = await context.internalAdapter.createUser({ name: 'Split test user', email: 'split@example.test', emailVerified: true });
  const session = await context.internalAdapter.createSession(user.id);
  cookie = `cal-account.session_token=${encodeURIComponent(`${session.token}.${createHmac('sha256', secret).update(session.token).digest('base64')}`)}`;
}, { timeout: 180000 });
after(async () => {
  try { for (const server of [backend, site]) if (server) await new Promise(resolve => server.close(resolve)); await pool?.end(); if (staticDir) await rm(staticDir, { recursive: true, force: true }); }
  finally { await database?.stop(); }
});
const post = (path, body, headers = {}) => fetch(`${webOrigin}${path}`, { method: 'POST', headers: { Origin: webOrigin, Cookie: cookie, 'X-Cal-Account': user.id, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('static pages and API backend have separate boundaries, including old URL migration', async () => {
  assert.equal((await fetch(`${webOrigin}/market.html`)).status, 200);
  for (const path of ['/', '/index.html', '/market.html?import=gold&login=error', '/cli.html?code=ABCDE-12345']) {
    const response = await fetch(`${origin}${path}`, { redirect: 'manual' });
    assert.equal(response.status, 302, path);
    assert.equal(response.headers.get('location'), `${webOrigin}${path}`, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  for (const path of ['/app.js', '/service-worker.js', '/data/holidays-2026.json', '/server.mjs']) assert.equal((await fetch(`${origin}${path}`)).status, 404, path);
  assert.deepEqual(await (await fetch(`${origin}/account-config.json`)).json(), { origin: webOrigin });
  assert.equal((await fetch(`${origin}/api/account`)).status, 200);
});

test('same-origin static proxy forwards signed cookies, writes and CSRF protection', async () => {
  const response = await fetch(`${webOrigin}/api/account`, { headers: { Cookie: cookie } });
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal((await response.json()).user.id, user.id);
  assert.equal((await post('/api/watchlist/item', { id: 'gold', selected: true })).status, 200);
  assert.deepEqual(await runtime.store.read(user.id), ['gold']);
  for (const Origin of ['https://untrusted.example', origin, '']) assert.equal((await post('/api/watchlist/item', { id: 'silver', selected: true }, { Origin })).status, 403, Origin);
  assert.equal((await post('/api/watchlist/item', { id: 'silver', selected: true }, { 'X-Cal-Account': 'other' })).status, 409);
});

test('password and GitHub recovery cookies stay on the static origin through the real reverse proxy', async () => {
  const email = 'split-password@example.test', password = 'Long split-site password fixture';
  const response = await post('/api/auth/sign-up/email', { name: 'Split password', email, password }, { Cookie: '' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).codes.length, 5);
  assert.ok(response.headers.getSetCookie().every(value => !/;\s*domain=/i.test(value)));
  const provider = (await runtime.auth.$context).socialProviders.find(value => value.id === 'github');
  const originalValidate = provider.validateAuthorizationCode, originalInfo = provider.getUserInfo;
  provider.validateAuthorizationCode = async options => { assert.equal(options.redirectURI, `${origin}/api/auth/callback/github`); return { accessToken: 'split-recovery-fixture' }; };
  provider.getUserInfo = async () => ({ user: { email, emailVerified: true }, data: { id: 444555666 } });
  try {
    const begin = await post('/api/auth/recover/github', { email }, { Cookie: '' });
    const authorization = new URL((await begin.json()).url);
    const stateCookies = begin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const callback = await fetch(`${origin}/api/auth/callback/github?code=fixture&state=${authorization.searchParams.get('state')}`, { redirect: 'manual' });
    assert.equal(new URL(callback.headers.get('location')).origin, webOrigin);
    const complete = await fetch(callback.headers.get('location'), { headers: { Cookie: stateCookies }, redirect: 'manual' });
    assert.equal(complete.headers.get('location'), `${webOrigin}/market.html?recovery=github`);
    assert.ok(complete.headers.getSetCookie().every(value => !/;\s*domain=/i.test(value)));
    const proof = complete.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    assert.deepEqual(await (await fetch(`${webOrigin}/api/auth/recovery-status`, { headers: { Cookie: proof } })).json(), { ready: true, email });
    assert.equal((await post('/api/auth/recover/github/complete', { newPassword: 'A new split-site password fixture' }, { Cookie: proof })).status, 200);
  } finally { provider.validateAuthorizationCode = originalValidate; provider.getUserInfo = originalInfo; }
});

test('GitHub callback remains registered on backend but state cookies and error return stay on static site', async () => {
  const response = await post('/api/auth/sign-in/social', { provider: 'github', callbackURL: `${webOrigin}/market.html?import=gold` });
  assert.equal(response.status, 200);
  const authorization = new URL((await response.json()).url);
  assert.equal(authorization.searchParams.get('redirect_uri'), `${origin}/api/auth/callback/github`);
  const cookies = response.headers.getSetCookie(); assert.ok(cookies.length);
  assert.ok(cookies.every(cookie => !/;\s*domain=/i.test(cookie)), 'Cookies stay host-only on static site');
  const state = authorization.searchParams.get('state');
  const returned = await fetch(`${origin}/api/auth/callback/github?error=access_denied&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
  assert.equal(returned.status, 302);
  const complete = new URL(returned.headers.get('location'));
  assert.equal(complete.origin, webOrigin); assert.equal(complete.pathname, '/api/auth/complete/github');
  assert.equal(complete.searchParams.get('state'), state);
  const finished = await fetch(complete, { redirect: 'manual', headers: { Cookie: cookies.map(cookie => cookie.split(';')[0]).join('; ') } });
  assert.equal(finished.status, 302);
  assert.equal(finished.headers.get('location'), `${webOrigin}/market.html?import=gold&login=error&error=access_denied`);
  assert.equal(finished.headers.get('cache-control'), 'private, no-store');
  const untrusted = await post('/api/auth/sign-in/social', { provider: 'github', callbackURL: `${origin}/market.html` });
  assert.equal(untrusted.status, 403);
});

test('successful OAuth exchange sets the host-only static session and retains the registered token redirect URI', async () => {
  const context = await runtime.auth.$context;
  const provider = context.socialProviders.find(provider => provider.id === 'github');
  const originalValidate = provider.validateAuthorizationCode, originalInfo = provider.getUserInfo;
  try {
    provider.validateAuthorizationCode = async options => {
      assert.equal(options.redirectURI, `${origin}/api/auth/callback/github`);
      return { accessToken: 'local-split-provider-fixture' };
    };
    provider.getUserInfo = async () => ({ user: { id: 'split-provider-user', name: 'OAuth fixture', email: 'oauth-split@example.test', emailVerified: true }, data: { id: 12345678 } });
    const started = await post('/api/auth/sign-in/social', { provider: 'github', callbackURL: `${webOrigin}/market.html` }, { Cookie: '' });
    assert.equal(started.status, 200);
    const authorization = new URL((await started.json()).url);
    const stateCookies = started.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const returned = await fetch(`${origin}/api/auth/callback/github?code=local-fixture&state=${encodeURIComponent(authorization.searchParams.get('state'))}`, { redirect: 'manual' });
    const completed = await fetch(returned.headers.get('location'), { redirect: 'manual', headers: { Cookie: stateCookies } });
    assert.equal(completed.status, 302);
    assert.equal(completed.headers.get('location'), `${webOrigin}/market.html`);
    const session = completed.headers.getSetCookie().find(value => value.startsWith('cal-account.session_token='));
    assert.ok(session); assert.match(session, /; HttpOnly/i); assert.doesNotMatch(session, /;\s*domain=/i);
    const account = await fetch(`${webOrigin}/api/account`, { headers: { Cookie: session.split(';')[0] } });
    assert.equal((await account.json()).user.name, 'OAuth fixture');
  } finally { provider.validateAuthorizationCode = originalValidate; provider.getUserInfo = originalInfo; }
});

test('CLI device approval URL is static and bearer endpoint keeps existing backend origin', async () => {
  const response = await fetch(`${origin}/api/cli/device`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scopes: ['watchlist:read'] }) });
  assert.equal(response.status, 200);
  const flow = await response.json();
  assert.equal(flow.verification_uri, `${webOrigin}/cli.html?code=${flow.user_code}`);
  assert.equal((await post('/api/account/cli/approval', { code: flow.user_code, approved: false })).status, 200);
});

test('static page renders while backend is unavailable', async () => {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', request => request.url().includes('/api/') ? void request.abort() : void request.continue());
    await page.goto(`${webOrigin}/#2026-12`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#calGrid .day');
    assert.match(await page.title(), /摸鱼日历/);
    assert.ok(await page.$('#calGrid .day'));
  } finally { await browser.close(); }
});
