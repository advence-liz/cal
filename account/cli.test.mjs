import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { createHmac, createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStatic } from '../scripts/build-static.mjs';
import { runCli } from '../cli/app.mjs';
import { Pool } from 'pg';
import { createAccountApp } from './app.mjs';
import { testSite } from './test-site.mjs';
import { startTestDatabase } from './test-database.mjs';

let database, pool, runtime, server, origin, user, other, cookie, staticDir, authority;
const secret = 'local-cli-session-signing-fixture-only';
const verified = [];
const hash = value => createHash('sha256').update(value).digest('hex');
const native = (path, body, token, headers = {}) => fetch(`${origin}/api/cli${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const browser = (path, body, extra = {}) => fetch(`${origin}/api/account/cli${path}`, {
  method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'x-cal-account': user.id, origin, 'content-type': 'application/json', ...extra },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
async function device(scopes = ['watchlist:read', 'watchlist:write']) {
  const response = await native('/device', { scopes });
  assert.equal(response.status, 200);
  return response.json();
}
async function approve(scopes) {
  const flow = await device(scopes);
  assert.equal((await browser('/approval', { code: flow.user_code, approved: true })).status, 200);
  const response = await native('/token', { device_code: flow.device_code });
  assert.equal(response.status, 200);
  return { ...await response.json(), flow };
}

before(async () => {
  database = await startTestDatabase();
  pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:${database.port}/cal_account_test`, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  staticDir = await mkdtemp(join(tmpdir(), 'cal-cli-static-'));
  await buildStatic(staticDir);
  runtime = await createAccountApp({ pool, origin, secret, staticDir, github: { clientId: 'test-client', clientSecret: 'test-provider-fixture' }, production: false, verifyInstruments: async ids => { verified.push(...ids); if (ids.includes('usFAKE')) throw Error('Unverified'); } });
  server.on('request', testSite(runtime.app, staticDir));
  const context = await runtime.auth.$context;
  user = await context.internalAdapter.createUser({ name: 'CLI test user', email: 'cli@example.test', emailVerified: true });
  other = await context.internalAdapter.createUser({ name: 'Other CLI test user', email: 'other-cli@example.test', emailVerified: true });
  const session = await context.internalAdapter.createSession(user.id);
  authority = { type: 'session', token: session.token };
  cookie = `cal-account.session_token=${encodeURIComponent(`${session.token}.${createHmac('sha256', secret).update(session.token).digest('base64')}`)}`;
}, { timeout: 180000 });
after(async () => { try { if (server) await new Promise(resolve => server.close(resolve)); await pool?.end(); if (staticDir) await rm(staticDir, { recursive: true, force: true }); } finally { await database?.stop(); } });

test('native authorization is pending until explicit same-origin signed-in approval', async () => {
  const flow = await device();
  assert.equal(new URL(flow.verification_uri).origin, origin);
  assert.match(flow.user_code, /^[A-F0-9]{5}-[A-F0-9]{5}$/);
  assert.equal(flow.expires_in, 600);
  assert.equal(flow.interval, 5);
  assert.equal((await native('/token', { device_code: flow.device_code })).status, 428);
  assert.equal((await native('/token', { device_code: flow.device_code })).status, 429);
  assert.equal((await browser('/approval', { code: flow.user_code, approved: true }, { origin: 'https://foreign.test' })).status, 403);
  assert.equal((await browser('/approval', { code: flow.user_code, approved: true }, { cookie: '' })).status, 401);
  assert.equal((await browser('/approval', { code: flow.user_code, approved: true }, { 'x-cal-account': other.id })).status, 409);
  const preview = await browser(`/approval?code=${flow.user_code}`);
  assert.deepEqual((await preview.json()).scopes, ['watchlist:read', 'watchlist:write']);
  assert.equal((await browser('/approval', { code: flow.user_code, approved: true })).status, 200);
  assert.equal((await browser('/approval', { code: flow.user_code, approved: true })).status, 409);
  await pool.query("UPDATE cal_cli_devices SET last_poll = NOW() - INTERVAL '6 seconds' WHERE device_hash = $1", [hash(flow.device_code)]);
  const exchanges = await Promise.all(Array.from({ length: 4 }, () => native('/token', { device_code: flow.device_code })));
  assert.equal(exchanges.filter(response => response.status === 200).length, 1);
  const grant = await exchanges.find(response => response.status === 200).json();
  assert.match(grant.access_token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(grant.token_type, 'Bearer');
  const stored = await pool.query('SELECT token_hash, scopes FROM cal_cli_credentials WHERE token_hash = $1', [hash(grant.access_token)]);
  assert.equal(stored.rowCount, 1);
  assert.ok(!JSON.stringify(stored.rows).includes(grant.access_token));
  assert.equal((await native('/account', undefined, grant.access_token)).status, 200);
});

test('CLI credentials are isolated from cookies, browser APIs and public transport', async () => {
  const { access_token: token } = await approve();
  assert.equal((await native('/account', undefined, null, { cookie })).status, 403);
  assert.equal((await native('/account', undefined, token, { origin })).status, 403);
  assert.equal((await native('/account', undefined, token, { cookie })).status, 403);
  const account = await native('/account', undefined, token);
  assert.equal(account.headers.get('cache-control'), 'private, no-store');
  assert.equal(account.headers.get('access-control-allow-origin'), null);
  const body = await account.json();
  assert.equal(body.user.id, user.id);
  assert.ok(!JSON.stringify(body).includes('email'));
  assert.equal((await fetch(`${origin}/api/watchlist`, { headers: { Authorization: `Bearer ${token}`, 'x-cal-account': user.id } })).status, 401);
  assert.equal((await native('/watchlist/item', { id: 'gold', selected: true, userId: other.id }, token)).status, 400);
});

test('native favorites reuse verification, isolation and idempotent browser storage', async () => {
  const { access_token: token } = await approve();
  verified.length = 0;
  assert.equal((await native('/watchlist/item', { id: 'usAAPL', selected: true }, token)).status, 200);
  assert.deepEqual(verified, ['usAAPL']);
  verified.length = 0;
  assert.equal((await native('/watchlist/item', { id: 'usAAPL', selected: true }, token)).status, 200);
  assert.deepEqual(verified, []);
  assert.equal((await native('/watchlist/item', { id: 'usFAKE', selected: true }, token)).status, 503);
  assert.ok((await runtime.store.read(user.id)).includes('usAAPL'));
  assert.deepEqual(await runtime.store.read(other.id), []);
  assert.equal((await native('/watchlist/item', { id: 'usAAPL', selected: false }, token)).status, 200);
});

test('read-only grants cannot write, expired and revoked credentials cannot read', async () => {
  const { access_token: token } = await approve(['watchlist:read']);
  assert.equal((await native('/watchlist', undefined, token)).status, 200);
  assert.equal((await native('/watchlist/item', { id: 'gold', selected: true }, token)).status, 403);
  assert.equal((await native('/logout', {}, token)).status, 200);
  assert.equal((await native('/account', undefined, token)).status, 401);
  const expired = await approve();
  await pool.query("UPDATE cal_cli_credentials SET expires_at = NOW() - INTERVAL '1 second' WHERE token_hash = $1", [hash(expired.access_token)]);
  assert.equal((await native('/account', undefined, expired.access_token)).status, 401);
});

test('denied, expired, malformed and escalated device requests never yield credentials', async () => {
  for (const scopes of [[], ['admin'], ['watchlist:write'], ['watchlist:read', 'watchlist:read']]) assert.equal((await native('/device', { scopes })).status, 400);
  assert.equal((await native('/device', { scopes: ['watchlist:read'], userId: other.id })).status, 400);
  const denied = await device();
  assert.equal((await browser('/approval', { code: denied.user_code, approved: false })).status, 200);
  assert.equal((await native('/token', { device_code: denied.device_code })).status, 403);
  const expired = await device();
  await pool.query("UPDATE cal_cli_devices SET expires_at = NOW() - INTERVAL '1 second' WHERE device_hash = $1", [hash(expired.device_code)]);
  assert.equal((await browser('/approval', { code: expired.user_code, approved: true })).status, 404);
  assert.equal((await native('/token', { device_code: expired.device_code })).status, 400);
  assert.equal((await native('/token', { device_code: 'forged' })).status, 400);
});

test('OAuth callbacks accept only the exact CLI page and bounded confirmation code', async () => {
  const signIn = callbackURL => fetch(`${origin}/api/auth/sign-in/social`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'github', callbackURL }) });
  assert.equal((await signIn(`${origin}/cli.html?code=ABCDE-12345`)).status, 200);
  assert.equal((await signIn(`${origin}/cli.html`)).status, 200);
  for (const path of ['/cli.html?code=forged', '/cli.html?code=ABCDE-12345&scope=admin', '/cli.html?code=ABCDE-12345&code=ABCDE-12345', '/cli.html#token', '/cli.html/evil']) assert.equal((await signIn(`${origin}${path}`)).status, 400);
});

test('static mirrors under a subpath resolve account configuration beside the approval page', async () => {
  const { default: express } = await import('express');
  const { default: puppeteer } = await import('puppeteer');
  const app = express();
  app.get('/calendar/account-config.json', (_req, res) => res.json({ origin: 'https://calendar.example.test' }));
  app.use('/calendar', express.static(staticDir));
  const mirror = createServer(app);
  mirror.listen(0, '127.0.0.1'); await once(mirror, 'listening');
  const browserApp = await puppeteer.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browserApp.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${mirror.address().port}/calendar/cli.html`);
    await page.waitForFunction(() => /当前站点不提供账户授权/.test(document.querySelector('#cli-status').textContent));
    assert.equal(await page.$eval('#cli-service', element => element.href), 'https://calendar.example.test/cli.html');
    assert.equal(await page.$eval('#cli-service', element => element.hidden), false);
    assert.equal(await page.$eval('#cli-approve', element => element.disabled), true);
    assert.deepEqual(errors, []);
  } finally { await browserApp.close(); await new Promise(resolve => mirror.close(resolve)); }
});

test('browser approval, CLI login and browser revocation work end to end without exposing tokens', async () => {
  assert.equal((await fetch(`${origin}/cli.html`)).status, 200);
  const { default: puppeteer } = await import('puppeteer');
  const browserApp = await puppeteer.launch({ args: ['--no-sandbox'] });
  const screenshots = await mkdtemp(join(tmpdir(), 'cal-cli-ui-'));
  let output = '', errors = '', saved;
  try {
    const context = await browserApp.createBrowserContext();
    const page = await context.newPage(), pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await context.setCookie({ name: 'cal-account.session_token', value: cookie.split('=').slice(1).join('='), url: origin, httpOnly: true });
    let opened;
    const ready = new Promise(resolve => { opened = async url => { await page.goto(url); resolve(); }; });
    const login = runCli(['login', '--read-only', '--json'], { env: { MOYU_SERVER: origin }, credentials: { load: async () => null, save: async (_origin, token) => { saved = token; } }, open: url => { void opened(url); }, stdout: text => { output += text; }, stderr: text => { errors += text; } });
    await ready;
    await page.waitForSelector('#cli-approve:not(:disabled)');
    assert.equal(saved, undefined, 'Opening the approval page must not approve automatically');
    assert.match(await page.$eval('#cli-user', element => element.textContent), /CLI test user/);
    assert.match(await page.$eval('#cli-scopes', element => element.textContent), /读取自选/);
    assert.doesNotMatch(await page.$eval('#cli-scopes', element => element.textContent), /修改自选/);
    for (const width of [1600, 1280, 390, 320]) for (const theme of ['light', 'dark']) {
      await page.setViewport({ width, height: 1000 });
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${width}/${theme}`);
      await page.screenshot({ path: join(screenshots, `approval-${width}-${theme}.png`), fullPage: true });
    }
    await page.click('#cli-language');
    assert.equal(await page.$eval('html', element => element.lang), 'en');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: join(screenshots, 'approval-320-en-dark.png'), fullPage: true });
    await page.click('#cli-approve');
    await page.waitForFunction(() => /Approved/.test(document.querySelector('#cli-status').textContent));
    assert.equal(await login, 0);
    assert.match(saved, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!output.includes(saved) && !errors.includes(saved));
    assert.equal(JSON.parse(output).authenticated, true);
    await page.goto(`${origin}/cli.html`);
    await page.waitForSelector('[data-cli-revoke]');
    const credentialId = (await pool.query('SELECT id FROM cal_cli_credentials WHERE token_hash=$1', [hash(saved)])).rows[0].id;
    await page.click(`[data-cli-revoke="${credentialId}"]`);
    await page.waitForFunction(id => !document.querySelector(`[data-cli-revoke="${id}"]`), {}, credentialId);
    assert.equal((await native('/account', undefined, saved)).status, 401);
    await page.goto(`${origin}/cli.html?code=FFFFF-FFFFF`);
    await page.waitForFunction(() => /expired|过期/.test(document.querySelector('#cli-status').textContent));
    assert.equal(await page.$eval('#cli-approve', element => element.disabled), true);
    const deniedFlow = await device();
    await page.goto(deniedFlow.verification_uri);
    await page.waitForSelector('#cli-deny:not(:disabled)');
    await page.click('#cli-deny');
    await page.waitForFunction(() => /denied|拒绝/.test(document.querySelector('#cli-status').textContent));
    assert.equal((await native('/token', { device_code: deniedFlow.device_code })).status, 403);
    const staleFlow = await device();
    await page.goto(staleFlow.verification_uri);
    await page.waitForSelector('#cli-approve:not(:disabled)');
    const secondSession = await (await runtime.auth.$context).internalAdapter.createSession(other.id);
    const secondCookie = encodeURIComponent(`${secondSession.token}.${createHmac('sha256', secret).update(secondSession.token).digest('base64')}`);
    await context.setCookie({ name: 'cal-account.session_token', value: secondCookie, url: origin, httpOnly: true });
    await page.click('#cli-approve');
    await page.waitForFunction(() => /Account changed|账户已切换/.test(document.querySelector('#cli-status').textContent));
    assert.equal(await page.$eval('#cli-approve', element => element.disabled), true);
    assert.equal((await native('/token', { device_code: staleFlow.device_code })).status, 428);
    await context.close();
    const signedOut = await browserApp.newPage();
    await signedOut.goto(`${origin}/cli.html?code=FFFFF-FFFFF`);
    await signedOut.waitForSelector('#cli-login:not([hidden])');
    assert.equal(await signedOut.$eval('#cli-approve', element => element.disabled), true);
    assert.deepEqual(pageErrors, []);
    console.log(`CLI browser screenshots: ${screenshots}`);
  } finally { await browserApp.close(); }
}, { timeout: 60000 });

test('device request rate limits survive consumption and are shared across app instances', async () => {
  await pool.query('DELETE FROM cal_cli_devices');
  const second = await createAccountApp({ pool, origin, secret, github: { clientId: 'test-client', clientSecret: 'test-provider-fixture' }, production: false });
  const secondServer = createServer(second.app);
  secondServer.listen(0, '127.0.0.1'); await once(secondServer, 'listening');
  const secondOrigin = `http://127.0.0.1:${secondServer.address().port}`;
  try {
    for (let index = 0; index < 30; index++) {
      const response = await fetch(`${index % 2 ? secondOrigin : origin}/api/cli/device`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scopes: ['watchlist:read'] }) });
      assert.equal(response.status, 200);
      const flow = await response.json();
      assert.equal((await browser('/approval', { code: flow.user_code, approved: false })).status, 200);
      assert.equal((await native('/token', { device_code: flow.device_code })).status, 403);
    }
    assert.equal((await native('/device', { scopes: ['watchlist:read'] })).status, 429);
    const denied = await fetch(`${secondOrigin}/api/cli/device`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scopes: ['watchlist:read'] }) });
    assert.equal(denied.status, 429);
  } finally { await new Promise(resolve => secondServer.close(resolve)); await pool.query('DELETE FROM cal_cli_devices'); }
});

test('native JSON boundaries reject malformed, oversized and browser-shaped requests', async () => {
  for (const [body, contentType, status] of [['{', 'application/json', 400], [JSON.stringify({ padding: 'x'.repeat(5000) }), 'application/json', 413], ['{}', 'text/plain', 415]]) {
    const response = await fetch(`${origin}/api/cli/device`, { method: 'POST', headers: { 'content-type': contentType }, body });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  const fromBrowser = await native('/device', { scopes: ['watchlist:read'] }, undefined, { 'sec-fetch-site': 'same-origin' });
  assert.equal(fromBrowser.status, 403);
  for (const body of [null, [], {}, { code: 'ABCDE-12345', approved: 'true' }, { code: 'ABCDE-12345', approved: true, userId: other.id }]) assert.equal((await browser('/approval', body)).status, 400);
});

test('native concurrent favorites respect the shared limit and allow source-independent removal', async () => {
  const { access_token: token } = await approve();
  const previous = await runtime.store.read(user.id);
  try {
    await pool.query('DELETE FROM cal_favorites WHERE user_id=$1', [user.id]);
    await runtime.store.import(user.id, [...Array.from({ length: 38 }, (_, index) => `sh${600000 + index}`), 'usFAKE'], authority);
    const responses = await Promise.all(['usAAPL', 'usQQQ'].map(id => native('/watchlist/item', { id, selected: true }, token)));
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 422]);
    assert.equal((await runtime.store.read(user.id)).length, 40);
    verified.length = 0;
    assert.equal((await native('/watchlist/item', { id: 'usFAKE', selected: true }, token)).status, 200);
    assert.equal((await native('/watchlist/item', { id: 'usFAKE', selected: false }, token)).status, 200);
    assert.deepEqual(verified, []);
    assert.equal((await runtime.store.read(user.id)).length, 39);
  } finally {
    await pool.query('DELETE FROM cal_favorites WHERE user_id=$1', [user.id]);
    await runtime.store.import(user.id, previous, authority);
  }
});

test('credential capacity remains atomic across instances and recovers after revocation', async () => {
  const context = await runtime.auth.$context;
  const owner = await context.internalAdapter.createUser({ name: 'Capacity test user', email: 'capacity-cli@example.test', emailVerified: true });
  const session = await context.internalAdapter.createSession(owner.id);
  const ownerCookie = `cal-account.session_token=${encodeURIComponent(`${session.token}.${createHmac('sha256', secret).update(session.token).digest('base64')}`)}`;
  let secondServer;
  try {
    for (let index = 0; index < 20; index++) await pool.query("INSERT INTO cal_cli_credentials(id,token_hash,user_id,scopes,expires_at) VALUES($1,$2,$3,$4,clock_timestamp() + ($5 * INTERVAL '1 day'))", [randomUUID(), hash(randomUUID()), owner.id, ['watchlist:read'], index === 19 ? -1 : 1]);
    const flows = [await device(['watchlist:read']), await device(['watchlist:read'])];
    for (const flow of flows) assert.equal((await browser('/approval', { code: flow.user_code, approved: true }, { cookie: ownerCookie, 'x-cal-account': owner.id })).status, 200);
    const second = await createAccountApp({ pool, origin, secret, github: { clientId: 'test-client', clientSecret: 'test-provider-fixture' }, production: false });
    secondServer = createServer(second.app); secondServer.listen(0, '127.0.0.1'); await once(secondServer, 'listening');
    const responses = await Promise.all(flows.map((flow, index) => fetch(`${index ? `http://127.0.0.1:${secondServer.address().port}` : origin}/api/cli/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: flow.device_code }) })));
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 429]);
    const success = responses.find(response => response.status === 200), blockedIndex = responses.findIndex(response => response.status === 429);
    assert.deepEqual(await responses[blockedIndex].json(), { error: 'credential_limit' });
    assert.equal(+(await pool.query('SELECT count(*) FROM cal_cli_credentials WHERE user_id=$1 AND expires_at>clock_timestamp()', [owner.id])).rows[0].count, 20);
    const grant = await success.json();
    assert.equal((await native('/logout', {}, grant.access_token)).status, 200);
    await pool.query("UPDATE cal_cli_devices SET last_poll=clock_timestamp() - INTERVAL '6 seconds' WHERE device_hash=$1", [hash(flows[blockedIndex].device_code)]);
    assert.equal((await native('/token', { device_code: flows[blockedIndex].device_code })).status, 200);
    assert.equal(+(await pool.query('SELECT count(*) FROM cal_cli_credentials WHERE user_id=$1 AND expires_at>clock_timestamp()', [owner.id])).rows[0].count, 20);
  } finally {
    if (secondServer) await new Promise(resolve => secondServer.close(resolve));
    await pool.query('DELETE FROM "user" WHERE id=$1', [owner.id]);
  }
});

test('malformed credential identifiers are rejected before PostgreSQL UUID conversion', async () => {
  for (const id of ['-'.repeat(36), 'f'.repeat(36), 'not-a-uuid', '', null]) {
    const response = await browser('/revoke', { id });
    assert.equal(response.status, 400, `Invalid credential identifier: ${id}`);
    assert.deepEqual(await response.json(), { error: 'invalid_input' });
  }
});

test('signed-in users can inspect and revoke only their own CLI credentials', async () => {
  const { access_token: token } = await approve();
  const listed = await browser('/credentials');
  const { credentials } = await listed.json();
  assert.ok(credentials.length > 0);
  assert.ok(!JSON.stringify(credentials).includes(token));
  const id = (await pool.query('SELECT id FROM cal_cli_credentials WHERE token_hash = $1', [hash(token)])).rows[0].id;
  await pool.query('UPDATE cal_cli_credentials SET user_id = $1 WHERE id = $2', [other.id, id]);
  assert.equal((await browser('/revoke', { id })).status, 404);
  await pool.query('UPDATE cal_cli_credentials SET user_id = $1 WHERE id = $2', [user.id, id]);
  assert.equal((await browser('/revoke', { id })).status, 200);
  assert.equal((await native('/account', undefined, token)).status, 401);
});
