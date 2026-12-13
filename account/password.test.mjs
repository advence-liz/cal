import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { createAccountApp } from './app.mjs';
import { startTestDatabase } from './test-database.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStatic } from '../scripts/build-static.mjs';
import { testSite } from './test-site.mjs';

let database, pool, runtime, server, origin, staticDir;
const secret = 'password-tests-local-signing-secret-only';
const password = 'A long local fixture password 2026';
const nextPassword = 'A different local fixture password 2027';
const cookies = response => response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
const post = (path, body, cookie = '', id = '', extra = {}) => fetch(`${origin}${path}`, {
  method: 'POST', headers: { origin, 'content-type': 'application/json', cookie, 'x-cal-account': id, ...extra }, body: JSON.stringify(body),
});
async function signup(name) {
  const email = `${name}@example.test`;
  const response = await post('/api/auth/sign-up/email', { name, email, password });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.ok, true);
  assert.equal(result.codes.length, 5);
  assert.equal(Object.hasOwn(result, 'token'), false);
  const cookie = cookies(response);
  const account = await (await fetch(`${origin}/api/account`, { headers: { cookie } })).json();
  return { email, cookie, id: account.user.id };
}
async function codes(account) {
  const response = await post('/api/account/password/recovery-codes', { password }, account.cookie, account.id);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.codes.length, 5);
  assert.equal(new Set(result.codes).size, 5);
  assert.ok(result.codes.every(value => /^[A-F0-9]{8}(?:-[A-F0-9]{8}){3}$/.test(value)));
  return result.codes;
}
before(async () => {
  database = await startTestDatabase();
  pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:${database.port}/cal_account_test`, max: 4, statement_timeout: 5000 });
  server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  runtime = await createAccountApp({ pool, origin, secret, production: false, github: { clientId: 'fixture', clientSecret: 'fixture' } });
  staticDir = await mkdtemp(join(tmpdir(), 'cal-password-site-'));
  await buildStatic(staticDir);
  server.on('request', testSite(runtime.app, staticDir));
}, { timeout: 180000 });
after(async () => { try { await new Promise(resolve => server?.close(resolve)); await pool?.end(); if (staticDir) await rm(staticDir, { recursive: true, force: true }); } finally { await database?.stop(); } });

test('password signup/login use private cookies, never expose tokens or claim verified email', async () => {
  const account = await signup('password-basic');
  const { rows } = await pool.query('SELECT "emailVerified" FROM "user" WHERE id=$1', [account.id]);
  assert.equal(rows[0].emailVerified, false);
  const wrong = await post('/api/auth/sign-in/email', { email: account.email, password: 'Wrong password with enough characters' });
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: 'invalid_credentials' });
  const response = await post('/api/auth/sign-in/email', { email: account.email.toUpperCase(), password });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.ok(response.headers.getSetCookie().some(value => /HttpOnly/i.test(value)));
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal((await pool.query('SELECT password FROM "account" WHERE "userId"=$1', [account.id])).rows[0].password === password, false);
});

test('email identities cannot add a password to or take over an existing GitHub identity', async () => {
  const context = await runtime.auth.$context;
  const user = await context.internalAdapter.createUser({ name: 'GitHub-only', email: 'github-owner@example.test', emailVerified: true });
  await context.internalAdapter.linkAccount({ userId: user.id, accountId: 'provider-fixture', providerId: 'github' });
  const response = await post('/api/auth/sign-up/email', { name: 'Not owner', email: user.email, password });
  assert.equal(response.status, 400);
  assert.equal((await pool.query('SELECT count(*) FROM "account" WHERE "userId"=$1 AND "providerId"=\'credential\'', [user.id])).rows[0].count, '0');
  assert.equal((await post('/api/auth/sign-in/email', { email: user.email, password })).status, 401);
});

test('password boundaries reject CSRF, extra fields, weak passwords and unsupported reset routes', async () => {
  const body = { name: 'Boundary', email: 'boundary@example.test', password };
  assert.equal((await post('/api/auth/sign-up/email', body, '', '', { origin: 'https://foreign.example' })).status, 403);
  assert.equal((await post('/api/auth/sign-up/email', { ...body, emailVerified: true })).status, 400);
  assert.equal((await post('/api/auth/sign-up/email', { ...body, password: 'short' })).status, 400);
  assert.equal((await post('/api/auth/sign-up/email', { ...body, image: 'https://foreign.example/image' })).status, 400);
  assert.equal((await post('/api/auth/request-password-reset', { email: body.email })).status, 404);
  assert.equal((await post('/api/auth/reset-password', { token: 'invented', newPassword: nextPassword })).status, 404);
});

test('recovery codes require account guard and current password, are hashed and rotate atomically', async () => {
  const account = await signup('password-codes');
  assert.equal((await post('/api/account/password/recovery-codes', { password })).status, 401);
  assert.equal((await post('/api/account/password/recovery-codes', { password }, account.cookie, 'other-user')).status, 409);
  assert.equal((await post('/api/account/password/recovery-codes', { password: nextPassword }, account.cookie, account.id)).status, 401);
  const first = await codes(account), second = await codes(account);
  const stored = await pool.query('SELECT code_hash FROM cal_password_recovery WHERE user_id=$1', [account.id]);
  assert.equal(stored.rows.length, 5);
  assert.ok(stored.rows.every(row => /^[a-f0-9]{64}$/.test(row.code_hash) && ![...first, ...second].includes(row.code_hash)));
  assert.equal((await post('/api/auth/recover-password', { email: account.email, code: first[0], newPassword: nextPassword })).status, 400);
});

test('recovery preserves favorites, revokes sessions/CLI access and permits only one concurrent use', async () => {
  const account = await signup('password-recover');
  const recovery = await codes(account);
  await pool.query('INSERT INTO cal_favorites(user_id,instrument_id) VALUES($1,\'gold\')', [account.id]);
  await pool.query('INSERT INTO cal_cli_credentials(id,token_hash,user_id,scopes,expires_at) VALUES(gen_random_uuid(),\'fixture-token\',$1,ARRAY[\'watchlist:read\'],NOW()+INTERVAL \'1 day\')', [account.id]);
  const responses = await Promise.all([1, 2].map(() => post('/api/auth/recover-password', { email: account.email, code: recovery[0], newPassword: nextPassword })));
  assert.deepEqual(responses.map(value => value.status).sort(), [200, 400]);
  const result = await responses.find(value => value.status === 200).json();
  assert.equal(result.codes.length, 5);
  assert.ok(result.codes.every(value => !recovery.includes(value)));
  assert.equal((await pool.query('SELECT count(*) FROM "session" WHERE "userId"=$1', [account.id])).rows[0].count, '0');
  assert.equal((await pool.query('SELECT count(*) FROM cal_cli_credentials WHERE user_id=$1', [account.id])).rows[0].count, '0');
  assert.equal((await pool.query('SELECT instrument_id FROM cal_favorites WHERE user_id=$1', [account.id])).rows[0].instrument_id, 'gold');
  assert.equal((await post('/api/auth/sign-in/email', { email: account.email, password })).status, 401);
  assert.equal((await post('/api/auth/sign-in/email', { email: account.email, password: nextPassword })).status, 200);
  assert.equal((await post('/api/auth/recover-password', { email: account.email, code: recovery[1], newPassword: password })).status, 400);
});

test('signup cannot deliver fresh recovery codes after its credential was reset', { timeout: 15000 }, async () => {
  const handler = runtime.auth.handler;
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  runtime.auth.handler = async request => { const response = await handler(request); if (new URL(request.url).pathname.endsWith('/sign-up/email')) { entered(response); await blocked; } return response; };
  try {
    const email = 'delayed-signup@example.test';
    const pending = post('/api/auth/sign-up/email', { name: 'Delayed signup', email, password });
    const response = await started;
    const { user } = await response.clone().json();
    const recovery = await codes({ cookie: cookies(response), id: user.id });
    assert.equal((await post('/api/auth/recover-password', { email, code: recovery[0], newPassword: nextPassword })).status, 200);
    release();
    const completed = await pending;
    assert.equal(completed.status, 400);
    assert.equal((await completed.json()).codes, undefined);
  } finally { release(); runtime.auth.handler = handler; }
});

test('recovery fences an in-flight old-password login through session issuance', { timeout: 15000 }, async () => {
  const account = await signup('in-flight-login'), recovery = await codes(account);
  const context = await runtime.auth.$context, verify = context.password.verify;
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  context.password.verify = async options => {
    const valid = await verify(options);
    if (options.password === password) { entered(); await blocked; }
    return valid;
  };
  try {
    const login = post('/api/auth/sign-in/email', { email: account.email, password });
    await started;
    let finished = false;
    const reset = post('/api/auth/recover-password', { email: account.email, code: recovery[0], newPassword: nextPassword }).then(response => { finished = true; return response; });
    // Wait for either the vulnerable reset to finish, or the corrected reset to
    // wait on the login's database lock. No timing-based race assumption.
    while (!finished) {
      const waiting = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%FROM \"user\"%FOR UPDATE%'");
      if (waiting.rowCount) break;
      await new Promise(resolve => setImmediate(resolve));
    }
    release();
    const response = await login;
    assert.equal((await reset).status, 200);
    assert.deepEqual(await (await fetch(`${origin}/api/account`, { headers: { cookie: cookies(response) } })).json(), { user: null });
    assert.equal((await pool.query('SELECT count(*) FROM "session" WHERE "userId"=$1', [account.id])).rows[0].count, '0');
  } finally { release(); context.password.verify = verify; }
});

test('recovery revokes approved CLI grants that have not yet been exchanged', async () => {
  const account = await signup('approved-cli-recovery'), recovery = await codes(account);
  const native = (path, body) => fetch(`${origin}/api/cli/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const device = await (await native('device', { scopes: ['watchlist:read'] })).json();
  assert.equal((await post('/api/account/cli/approval', { code: device.user_code, approved: true }, account.cookie, account.id)).status, 200);
  assert.equal((await post('/api/auth/recover-password', { email: account.email, code: recovery[0], newPassword: nextPassword })).status, 200);
  assert.equal((await native('token', { device_code: device.device_code })).status, 400);
  assert.equal((await pool.query('SELECT count(*) FROM cal_cli_credentials WHERE user_id=$1', [account.id])).rows[0].count, '0');
});

test('CLI approval and exchange waiting on recovery cannot recreate access', { timeout: 15000 }, async () => {
  const account = await signup('waiting-cli-recovery'), recovery = await codes(account);
  const native = (path, body) => fetch(`${origin}/api/cli/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const approved = await (await native('device', { scopes: ['watchlist:read'] })).json();
  const pending = await (await native('device', { scopes: ['watchlist:read'] })).json();
  assert.equal((await post('/api/account/cli/approval', { code: approved.user_code, approved: true }, account.cookie, account.id)).status, 200);
  const context = await runtime.auth.$context, hash = context.password.hash;
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  context.password.hash = async value => { if (value === nextPassword) { entered(); await blocked; } return hash(value); };
  try {
    const reset = post('/api/auth/recover-password', { email: account.email, code: recovery[0], newPassword: nextPassword });
    await started;
    const approval = post('/api/account/cli/approval', { code: pending.user_code, approved: true }, account.cookie, account.id);
    const exchange = native('token', { device_code: approved.device_code });
    for (;;) {
      const waiting = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%FROM \"user\"%FOR UPDATE%'");
      if (waiting.rowCount >= 2) break;
      await new Promise(resolve => setImmediate(resolve));
    }
    release();
    assert.equal((await reset).status, 200);
    assert.equal((await approval).status, 401);
    assert.equal((await exchange).status, 400);
    assert.equal((await pool.query('SELECT count(*) FROM cal_cli_credentials WHERE user_id=$1', [account.id])).rows[0].count, '0');
  } finally { release(); context.password.hash = hash; }
});

test('invalid recovery does not reveal account existence, reset passwords or accept foreign origins', async () => {
  const account = await signup('password-invalid');
  const code = '00000000-00000000-00000000-00000000';
  for (const email of [account.email, 'not-a-user@example.test']) {
    const response = await post('/api/auth/recover-password', { email, code, newPassword: nextPassword });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_recovery' });
  }
  assert.equal((await post('/api/auth/recover-password', { email: account.email, code, newPassword: nextPassword }, '', '', { origin: 'https://foreign.example' })).status, 403);
  assert.equal((await post('/api/auth/sign-in/email', { email: account.email, password })).status, 200);
});

test('GitHub email recovery proves ownership without signing in, then replaces credentials and binds only the verified identity', async () => {
  const account = await signup('github-recovery');
  const recovery = await codes(account);
  await (await runtime.auth.$context).internalAdapter.linkAccount({ userId: account.id, accountId: 'previous-github-identity', providerId: 'github' });
  const provider = (await runtime.auth.$context).socialProviders.find(value => value.id === 'github');
  const originalValidate = provider.validateAuthorizationCode, originalInfo = provider.getUserInfo;
  provider.validateAuthorizationCode = async options => { assert.equal(options.redirectURI, `${origin}/api/auth/callback/github`); return { accessToken: 'fixture-oauth-token' }; };
  provider.getUserInfo = async () => ({ user: { email: account.email, emailVerified: true }, data: { id: 987654321 } });
  try {
    const begin = await post('/api/auth/recover/github', { email: account.email });
    assert.equal(begin.status, 200);
    const { url } = await begin.json();
    assert.equal(new URL(url).origin, 'https://github.com');
    const state = new URL(url).searchParams.get('state');
    const callback = await fetch(`${origin}/api/auth/callback/github?state=${state}&code=fixture-code`, { redirect: 'manual', headers: { cookie: cookies(begin) } });
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), `${origin}/market.html?recovery=github`);
    assert.ok(!callback.headers.get('set-cookie').includes('session_token'));
    const proof = cookies(callback);
    assert.deepEqual(await (await fetch(`${origin}/api/auth/recovery-status`, { headers: { cookie: proof } })).json(), { ready: true, email: account.email });
    assert.deepEqual(await (await fetch(`${origin}/api/account`, { headers: { cookie: proof } })).json(), { user: null });
    assert.equal((await post('/api/auth/recover/github/complete', { newPassword: nextPassword }, proof, '', { origin: 'https://foreign.example' })).status, 403);
    const completions = await Promise.all([1, 2].map(() => post('/api/auth/recover/github/complete', { newPassword: nextPassword }, proof)));
    assert.deepEqual(completions.map(value => value.status).sort(), [200, 400]);
    const complete = completions.find(value => value.status === 200);
    assert.equal((await complete.json()).codes.length, 5);
    assert.equal((await pool.query('SELECT "emailVerified" FROM "user" WHERE id=$1', [account.id])).rows[0].emailVerified, true);
    assert.equal((await pool.query('SELECT "accountId" FROM "account" WHERE "providerId"=\'github\' AND "userId"=$1', [account.id])).rows[0].accountId, '987654321');
    assert.equal((await pool.query('SELECT count(*) FROM "account" WHERE "providerId"=\'github\' AND "accountId"=\'previous-github-identity\'', [])).rows[0].count, '0');
    assert.deepEqual(await (await fetch(`${origin}/api/account`, { headers: { cookie: account.cookie } })).json(), { user: null });
    assert.equal((await post('/api/auth/sign-in/email', { email: account.email, password })).status, 401);
    assert.equal((await post('/api/auth/sign-in/email', { email: account.email, password: nextPassword })).status, 200);
    assert.equal((await post('/api/auth/recover-password', { email: account.email, code: recovery[0], newPassword: password })).status, 400);
    assert.equal((await post('/api/auth/recover/github/complete', { newPassword: password }, proof)).status, 400);
  } finally { provider.validateAuthorizationCode = originalValidate; provider.getUserInfo = originalInfo; }
});

test('GitHub recovery rejects mismatched or unverified emails, stolen state and identities belonging to another account', async () => {
  const account = await signup('github-reject');
  const provider = (await runtime.auth.$context).socialProviders.find(value => value.id === 'github');
  const originalValidate = provider.validateAuthorizationCode, originalInfo = provider.getUserInfo;
  provider.validateAuthorizationCode = async () => ({ accessToken: 'fixture-oauth-token' });
  try {
    for (const info of [
      { user: { email: account.email, emailVerified: false }, data: { id: 87654321 } },
      { user: { email: 'different@example.test', emailVerified: true }, data: { id: 87654321 } },
    ]) {
      provider.getUserInfo = async () => info;
      const begin = await post('/api/auth/recover/github', { email: account.email });
      const state = new URL((await begin.json()).url).searchParams.get('state');
      const callback = await fetch(`${origin}/api/auth/callback/github?state=${state}&code=fixture`, { redirect: 'manual', headers: { cookie: cookies(begin) } });
      assert.equal(callback.headers.get('location'), `${origin}/market.html?recovery=error`);
      assert.deepEqual(await (await fetch(`${origin}/api/auth/recovery-status`, { headers: { cookie: cookies(callback) } })).json(), { ready: false });
    }
    provider.getUserInfo = async () => ({ user: { email: account.email, emailVerified: true }, data: { id: 87654321 } });
    const begin = await post('/api/auth/recover/github', { email: account.email });
    const state = new URL((await begin.json()).url).searchParams.get('state');
    const stolen = await fetch(`${origin}/api/auth/callback/github?state=${state}&code=fixture`, { redirect: 'manual' });
    assert.equal(stolen.headers.get('location'), `${origin}/market.html?recovery=error`);
    const callback = await fetch(`${origin}/api/auth/callback/github?state=${state}&code=fixture`, { redirect: 'manual', headers: { cookie: cookies(begin) } });
    const context = await runtime.auth.$context;
    const other = await context.internalAdapter.createUser({ name: 'Other provider owner', email: 'provider-other@example.test', emailVerified: true });
    await context.internalAdapter.linkAccount({ userId: other.id, providerId: 'github', accountId: '87654321' });
    const response = await post('/api/auth/recover/github/complete', { newPassword: nextPassword }, cookies(callback));
    assert.equal(response.status, 400);
    assert.equal((await post('/api/auth/sign-in/email', { email: account.email, password })).status, 200);
    assert.equal((await pool.query('SELECT count(*) FROM "account" WHERE "userId"=$1 AND "providerId"=\'github\'', [account.id])).rows[0].count, '0');
  } finally { provider.validateAuthorizationCode = originalValidate; provider.getUserInfo = originalInfo; }
});

test('an OAuth callback started before a code recovery cannot issue a fresh proof after the password changes', async () => {
  const account = await signup('delayed-oauth');
  const recovery = await codes(account);
  const provider = (await runtime.auth.$context).socialProviders.find(value => value.id === 'github');
  const originalValidate = provider.validateAuthorizationCode, originalInfo = provider.getUserInfo;
  let started, release;
  const entered = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  provider.validateAuthorizationCode = async () => { started(); await blocked; return { accessToken: 'fixture-oauth-token' }; };
  provider.getUserInfo = async () => ({ user: { email: account.email, emailVerified: true }, data: { id: 11223344 } });
  try {
    const begin = await post('/api/auth/recover/github', { email: account.email });
    const state = new URL((await begin.json()).url).searchParams.get('state');
    const pending = fetch(`${origin}/api/auth/callback/github?state=${state}&code=fixture`, { redirect: 'manual', headers: { cookie: cookies(begin) } });
    await entered;
    assert.equal((await post('/api/auth/recover-password', { email: account.email, code: recovery[0], newPassword: nextPassword })).status, 200);
    release();
    const callback = await pending;
    assert.equal(callback.headers.get('location'), `${origin}/market.html?recovery=error`);
    assert.deepEqual(await (await fetch(`${origin}/api/auth/recovery-status`, { headers: { cookie: cookies(callback) } })).json(), { ready: false });
    assert.equal((await post('/api/auth/sign-in/email', { email: account.email, password: nextPassword })).status, 200);
  } finally { release(); provider.validateAuthorizationCode = originalValidate; provider.getUserInfo = originalInfo; }
});

test('normal OAuth cannot issue a session from a binding removed by GitHub recovery', { timeout: 15000 }, async () => {
  const account = await signup('normal-oauth-race');
  const context = await runtime.auth.$context, adapter = context.internalAdapter;
  await adapter.linkAccount({ userId: account.id, accountId: '55112233', providerId: 'github' });
  const provider = context.socialProviders.find(value => value.id === 'github');
  const validate = provider.validateAuthorizationCode, info = provider.getUserInfo, createSession = adapter.createSession;
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  provider.validateAuthorizationCode = async () => ({ accessToken: 'local-fixture' });
  try {
    provider.getUserInfo = async () => ({ user: { id: '66443322', name: 'Recovery fixture', email: account.email, emailVerified: true }, data: { id: 66443322 } });
    const begin = await post('/api/auth/recover/github', { email: account.email });
    const state = new URL((await begin.json()).url).searchParams.get('state');
    const proof = cookies(await fetch(`${origin}/api/auth/callback/github?state=${state}&code=fixture`, { redirect: 'manual', headers: { cookie: cookies(begin) } }));
    provider.getUserInfo = async () => ({ user: { id: '55112233', name: 'Old identity', email: account.email, emailVerified: true }, data: { id: 55112233 } });
    const normal = await post('/api/auth/sign-in/social', { provider: 'github', callbackURL: `${origin}/market.html` });
    const normalState = new URL((await normal.json()).url).searchParams.get('state');
    adapter.createSession = async (...args) => { entered(); await blocked; return createSession(...args); };
    const pending = fetch(`${origin}/api/auth/callback/github?state=${normalState}&code=fixture`, { redirect: 'manual', headers: { cookie: cookies(normal) } });
    await started;
    assert.equal((await post('/api/auth/recover/github/complete', { newPassword: nextPassword }, proof)).status, 200);
    release();
    const callback = await pending;
    assert.deepEqual(await (await fetch(`${origin}/api/account`, { headers: { cookie: cookies(callback) } })).json(), { user: null });
    assert.equal((await pool.query('SELECT count(*) FROM "session" WHERE "userId"=$1', [account.id])).rows[0].count, '0');
  } finally { release(); adapter.createSession = createSession; provider.validateAuthorizationCode = validate; provider.getUserInfo = info; }
});

test('provider identities cannot be linked to two users even across competing flows', async () => {
  const context = await runtime.auth.$context;
  const first = await context.internalAdapter.createUser({ name: 'Unique first', email: 'unique-first@example.test', emailVerified: true });
  const second = await context.internalAdapter.createUser({ name: 'Unique second', email: 'unique-second@example.test', emailVerified: true });
  await context.internalAdapter.linkAccount({ userId: first.id, providerId: 'github', accountId: 'unique-provider-id' });
  await assert.rejects(context.internalAdapter.linkAccount({ userId: second.id, providerId: 'github', accountId: 'unique-provider-id' }));
});

test('real browser accounts cover signup, two devices, explicit import, CLI approval, recovery and new-password login on both pages', { timeout: 90000 }, async () => {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  try {
    for (const file of ['index.html', 'market.html']) {
      const context = await browser.createBrowserContext(), page = await context.newPage();
      const secondContext = await browser.createBrowserContext(), secondPage = await secondContext.newPage();
      await secondPage.setRequestInterception(true);
      secondPage.on('request', req => new URL(req.url()).origin === origin ? req.continue() : req.abort());
      await secondPage.evaluateOnNewDocument(() => localStorage.setItem('cal:market-favorites', JSON.stringify(['nasdaq'])));
      const email = `browser-${file.replace('.', '-')}@example.test`, errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', req => new URL(req.url()).origin === origin ? req.continue() : req.abort());
      await page.evaluateOnNewDocument(() => localStorage.setItem('cal:market-favorites', JSON.stringify(['gold'])));
      try {
        await page.goto(`${origin}/${file}`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.querySelector('#market-account-status').textContent.includes('未登录'));
        await page.click('#market-account-login');
        await page.waitForFunction(() => !document.querySelector('#account-email-choice').disabled);
        await page.click('#account-email-choice');
        await page.waitForFunction(() => !document.querySelector('#account-password-submit').disabled);
        await page.click('#account-mode-signup');
        const fill = values => page.evaluate(values => { for (const [name, value] of Object.entries(values)) document.querySelector(`#account-password-${name}`).value = value; }, values);
        await fill({ name: 'Browser member', email, password });
        await page.click('#account-password-submit');
        await page.waitForSelector('#account-recovery-codes:not([hidden])');
        const generated = await page.$$eval('#account-recovery-codes li', els => els.map(el => el.textContent));
        assert.equal(generated.length, 5);
        await page.waitForSelector('#market-account-avatar:not([hidden])');
        assert.equal((await pool.query('SELECT count(*) FROM cal_favorites f JOIN "user" u ON f.user_id=u.id WHERE u.email=$1', [email])).rows[0].count, '0');
        await page.keyboard.press('Escape');
        assert.equal(await page.$eval('#market-account-menu', el => el.hidden), false);
        await page.click('#account-recovery-saved');
        await page.click('#market-account-import');
        await page.waitForFunction(() => document.querySelector('#market-account-status').textContent.includes('自选已同步'));
        assert.equal((await pool.query('SELECT count(*) FROM cal_favorites f JOIN "user" u ON f.user_id=u.id WHERE u.email=$1', [email])).rows[0].count, '1');
        await secondPage.goto(`${origin}/market.html`, { waitUntil: 'domcontentloaded' });
        await secondPage.waitForFunction(() => document.querySelector('#market-account-status').textContent.includes('未登录'));
        await secondPage.click('#market-account-login');
        await secondPage.waitForFunction(() => !document.querySelector('#account-email-choice').disabled);
        await secondPage.click('#account-email-choice');
        await secondPage.waitForFunction(() => !document.querySelector('#account-password-submit').disabled);
        await secondPage.evaluate(({ email, password }) => { document.querySelector('#account-password-email').value = email; document.querySelector('#account-password-password').value = password; }, { email, password });
        await secondPage.click('#account-password-submit');
        await secondPage.waitForSelector('#market-account-avatar:not([hidden])');
        assert.deepEqual(await secondPage.evaluate(async () => {
          const account = await (await fetch('/api/account', { cache: 'no-store' })).json();
          return (await (await fetch('/api/watchlist', { headers: { 'X-Cal-Account': account.user.id }, cache: 'no-store' })).json()).ids;
        }), ['gold'], 'Second browser reads cloud favorites without overwriting them with guest preferences');
        assert.deepEqual(await secondPage.evaluate(() => JSON.parse(localStorage.getItem('cal:market-favorites'))), ['nasdaq']);
        const deviceResponse = await fetch(`${origin}/api/cli/device`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scopes: ['watchlist:read', 'watchlist:write'] }) });
        assert.equal(deviceResponse.status, 200);
        const device = await deviceResponse.json();
        const approval = await context.newPage();
        await approval.setRequestInterception(true);
        approval.on('request', req => new URL(req.url()).origin === origin ? req.continue() : req.abort());
        await approval.goto(device.verification_uri, { waitUntil: 'domcontentloaded' });
        await approval.waitForFunction(() => !document.querySelector('#cli-approve').disabled);
        await approval.click('#cli-approve');
        await approval.waitForFunction(() => document.querySelector('#cli-status').textContent.includes('已批准'));
        const tokenResponse = await fetch(`${origin}/api/cli/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: device.device_code }) });
        assert.equal(tokenResponse.status, 200);
        const credential = await tokenResponse.json();
        assert.equal((await fetch(`${origin}/api/cli/account`, { headers: { authorization: `Bearer ${credential.access_token}` } })).status, 200);
        await approval.close();
        await page.bringToFront();
        if (await page.$eval('#market-account-menu', el => el.hidden)) await page.click('#market-account-avatar');
        await page.waitForFunction(() => !document.querySelector('#market-account-logout').disabled);
        await page.click('#market-account-logout');
        await page.waitForSelector('#market-account-login:not([hidden])');
        await page.click('#market-account-login');
        await page.waitForFunction(() => !document.querySelector('#account-email-choice').disabled);
        await page.click('#account-email-choice');
        await page.waitForFunction(() => !document.querySelector('#account-password-submit').disabled);
        await page.click('#account-mode-recover');
        await fill({ email, code: generated[0], newPassword: nextPassword });
        await page.click('#account-password-submit');
        await page.waitForSelector('#account-recovery-codes:not([hidden])');
        assert.equal(await page.$eval('#market-account-avatar', el => el.hidden), true);
        assert.deepEqual(await secondPage.evaluate(async () => (await (await fetch('/api/account', { cache: 'no-store' })).json()).user), null, 'Recovery revokes the other browser session');
        assert.equal((await fetch(`${origin}/api/cli/account`, { headers: { authorization: `Bearer ${credential.access_token}` } })).status, 401, 'Recovery revokes the actually approved CLI credential');
        assert.deepEqual(await secondPage.evaluate(() => JSON.parse(localStorage.getItem('cal:market-favorites'))), ['nasdaq']);
        await page.click('#account-recovery-saved');
        await fill({ email, password: nextPassword });
        await page.click('#account-password-submit');
        await page.waitForSelector('#market-account-avatar:not([hidden])');
        assert.deepEqual(errors, []);
      } finally { await secondContext.close(); await context.close(); }
    }
  } finally { await browser.close(); }
});

test('password attempts have a durable rate limit shared by application instances', async () => {
  const second = await createAccountApp({ pool, origin, secret, production: false, github: { clientId: 'fixture', clientSecret: 'fixture' } });
  const secondServer = createServer(second.app); secondServer.listen(0, '127.0.0.1'); await once(secondServer, 'listening');
  try {
    for (let i = 0; i < 8; i++) assert.equal((await post('/api/auth/sign-in/email', { email: 'limited@example.test', password })).status, 401);
    const response = await fetch(`http://127.0.0.1:${secondServer.address().port}/api/auth/sign-in/email`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'limited@example.test', password }) });
    assert.equal(response.status, 429);
  } finally { await new Promise(resolve => secondServer.close(resolve)); }
});
