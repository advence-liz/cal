import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStatic } from '../scripts/build-static.mjs';
import { Pool } from 'pg';
import { createAccountApp } from './app.mjs';
import { createApp } from '../server.mjs';
import { testSite } from './test-site.mjs';
import { startTestDatabase } from './test-database.mjs';
import { MAX_FAVORITES } from '../market-data.js';
import { discoveryQuotes } from '../scripts/test-discovery.mjs';

let pool, runtime, server, base, user, other, cookie, staticDir, database, authority;
const secret = 'local-test-session-signing-value-only';
const avatarUrl = 'https://avatars.githubusercontent.com/u/123?v=4';
const verifiedIds = [];
const verifyInstruments = async ids => { verifiedIds.push(...ids); if (ids.includes('usFAKE')) throw Error('Provider cannot verify security'); };
const request = (path, options = {}) => fetch(new URL(path, base), { ...options, headers: { 'x-cal-account': user?.id ?? '', ...options.headers } });
const write = (path, body, session = cookie, origin = base) => request(path, {
  method: 'POST', headers: { origin, cookie: session, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

before(async () => {
  database = await startTestDatabase();
  const { port } = database;
  pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:${port}/cal_account_test`, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  staticDir = await mkdtemp(join(tmpdir(), 'cal-account-static-'));
  await buildStatic(staticDir);
  runtime = await createAccountApp({ pool, origin: base, secret, github: { clientId: 'local-test-client', clientSecret: 'local-test-provider-value' }, production: false, staticDir, verifyInstruments });
  server.on('request', testSite(await createApp({ accountApp: runtime.app }), staticDir));
  const context = await runtime.auth.$context;
  user = await context.internalAdapter.createUser({ name: 'First test user', email: 'first@example.test', emailVerified: true, image: avatarUrl });
  other = await context.internalAdapter.createUser({ name: 'Second test user', email: 'second@example.test', emailVerified: true });
  const session = await context.internalAdapter.createSession(user.id);
  authority = { type: 'session', token: session.token };
  const signature = createHmac('sha256', secret).update(session.token).digest('base64');
  cookie = `cal-account.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`;
}, { timeout: 180000 });

after(async () => {
  try {
    if (server) await new Promise(resolve => server.close(resolve));
    await pool?.end();
    if (staticDir) await rm(staticDir, { recursive: true, force: true });
  } finally { await database?.stop(); }
});

test('public configuration is safe and all account responses are private/no-store', async () => {
  const response = await request('/api/account');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { user: null });
  const config = await request('/account-config.json');
  assert.deepEqual(await config.json(), { origin: base });
  const signedIn = await request('/api/account', { headers: { cookie } });
  assert.deepEqual(await signedIn.json(), { user: { id: user.id, name: user.name, image: avatarUrl } });
});

test('calendar MCP shares the account port without accepting browser origins or exposing accounts', async () => {
  assert.deepEqual(await (await request('/health')).json(), { status: 'ok' });
  const mcp = body => request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', cookie }, body: JSON.stringify(body) });
  const response = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert.equal(result.tools.length, 8);
  assert.ok(result.tools.every(tool => tool.annotations.readOnlyHint));
  const workdays = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'count_workdays', arguments: { region: 'SA', start: '2026-09-24', end: '2026-09-27' } } });
  assert.equal((await workdays.json()).result.structuredContent.workdays, 2);
  assert.equal((await request('/mcp')).status, 405);
  assert.equal((await request('/mcp', { method: 'POST', headers: { origin: base } })).status, 403);
  assert.equal((await write('/api/watchlist/item', { id: 'gold', selected: true }, '', '')).status, 403);
});

test('real signed sessions are required; forged, expired and foreign identifiers cannot authorize', async () => {
  for (const value of ['', 'cal-account.session_token=forged']) {
    const response = await request('/api/watchlist', { headers: { cookie: value } });
    assert.equal(response.status, 401);
  }
  assert.equal((await write('/api/watchlist/item', { id: 'gold', selected: true }, '')).status, 401);
  const context = await runtime.auth.$context;
  const expired = await context.internalAdapter.createSession(other.id);
  await pool.query('UPDATE "session" SET "expiresAt" = NOW() - INTERVAL \'1 day\' WHERE token = $1', [expired.token]);
  const signature = createHmac('sha256', secret).update(expired.token).digest('base64');
  assert.equal((await request('/api/watchlist', { headers: { cookie: `cal-account.session_token=${encodeURIComponent(`${expired.token}.${signature}`)}` } })).status, 401);
});

test('watchlist mutations reject cross-origin requests, invalid inputs and unauthorised user fields', async () => {
  assert.equal((await write('/api/watchlist/item', { id: 'gold', selected: true }, cookie, 'https://untrusted.example')).status, 403);
  assert.equal((await write('/api/watchlist/item', { id: 'gold', selected: true }, cookie, '')).status, 403);
  for (const body of [null, {}, { id: 'unknown', selected: true }, { id: 'gold', selected: 'true' }, { id: 'gold', selected: true, userId: other.id }]) {
    assert.equal((await write('/api/watchlist/item', body)).status, 400);
  }
  assert.equal((await write('/api/watchlist/import', { ids: ['gold', 'not-a-market'] })).status, 400);
  assert.equal((await write('/api/watchlist/import', { ids: Array(100).fill('gold') })).status, 400);
  assert.equal((await request('/api/watchlist/item', { method: 'POST', headers: { cookie, origin: base, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await write('/api/watchlist/import', { ids: ['gold'], padding: 'x'.repeat(20000) })).status, 413);
});

test('switching accounts in another tab cannot apply a stale page’s changes to the new account', async () => {
  const response = await request('/api/watchlist/item', { method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json', 'x-cal-account': other.id }, body: JSON.stringify({ id: 'gold', selected: true }) });
  assert.equal(response.status, 409);
  const logout = await request('/api/auth/sign-out', { method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json', 'x-cal-account': other.id }, body: '{}' });
  assert.equal(logout.status, 409);
});

test('add/remove/import are idempotent, isolated by session, and do not overwrite concurrent choices', async () => {
  assert.deepEqual(await (await request('/api/watchlist', { headers: { cookie } })).json(), { ids: [] });
  const added = await write('/api/watchlist/item', { id: 'gold', selected: true });
  assert.deepEqual(await added.json(), { ids: ['gold'] });
  await write('/api/watchlist/item', { id: 'gold', selected: true });
  await Promise.all(['nasdaq', 'shanghai', 'sp500'].map(id => write('/api/watchlist/item', { id, selected: true })));
  let ids = (await (await request('/api/watchlist', { headers: { cookie } })).json()).ids;
  assert.deepEqual(ids, ['gold', 'nasdaq', 'shanghai', 'sp500']);
  await write('/api/watchlist/item', { id: 'gold', selected: false });
  await write('/api/watchlist/item', { id: 'gold', selected: false });
  const imported = await write('/api/watchlist/import', { ids: ['nasdaq', 'silver', 'silver'] });
  assert.deepEqual(await imported.json(), { ids: ['nasdaq', 'shanghai', 'silver', 'sp500'] });
  assert.equal((await pool.query('SELECT count(*) FROM cal_favorites WHERE user_id = $1', [other.id])).rows[0].count, '0');
  const second = await createAccountApp({ pool, origin: base, secret, github: { clientId: 'local-test-client', clientSecret: 'local-test-provider-value' }, production: false });
  assert.deepEqual(await second.store.read(user.id), ['nasdaq', 'shanghai', 'silver', 'sp500']);
});

test('dynamic securities are verified on addition, isolated, and removable during provider failure', async () => {
  const previous = await runtime.store.read(user.id);
  verifiedIds.length = 0;
  try {
    assert.equal((await write('/api/watchlist/item', {id:'usAAPL', selected:true})).status, 200);
    assert.ok((await (await request('/api/watchlist', {headers:{cookie}})).json()).ids.includes('usAAPL'));
    assert.ok(verifiedIds.includes('usAAPL'));
    verifiedIds.length=0;
    assert.equal((await write('/api/watchlist/item',{id:'usAAPL',selected:true})).status,200);
    assert.deepEqual(verifiedIds,[],'Idempotent additions of saved IDs do not require the source to be available');
    assert.equal((await write('/api/watchlist/item', {id:'usFAKE', selected:true})).status, 503);
    assert.equal((await write('/api/watchlist/import', {ids:['hk00700','sh600519']})).status, 200);
    const oauth = await write('/api/auth/sign-in/social', {provider:'github',callbackURL:`${base}/market.html?import=usAAPL,hk00700`}, '');
    assert.equal(oauth.status, 200);
    await pool.query('INSERT INTO cal_favorites(user_id,instrument_id) VALUES($1,$2)', [user.id,'usFAKE']);
    verifiedIds.length = 0;
    assert.equal((await write('/api/watchlist/item', {id:'usFAKE', selected:false})).status, 200);
    assert.deepEqual(verifiedIds, [], 'Removing saved IDs never depends on provider availability');
    for (const id of ['usaapl','usAAPL.OQ','hk80700','usAAPL,usQQQ','https://untrusted.test']) assert.equal((await write('/api/watchlist/item', {id,selected:true})).status,400);
    assert.equal((await write('/api/watchlist/item', {id:'usAAPL',selected:true,name:'Fake name'})).status,400);
    assert.equal((await pool.query('SELECT count(*) FROM cal_favorites WHERE user_id=$1 AND instrument_id=$2',[other.id,'usAAPL'])).rows[0].count,'0');
  } finally {
    await pool.query('DELETE FROM cal_favorites WHERE user_id=$1',[user.id]);
    if (previous.length) await runtime.store.import(user.id, previous, authority);
  }
});
test('bounded watchlists enforce capacity transactionally across concurrent writers and imports', async () => {
  const previous = await runtime.store.read(user.id);
  try {
    await pool.query('DELETE FROM cal_favorites WHERE user_id=$1',[user.id]);
    const ids = Array.from({length:MAX_FAVORITES-1},(_,index)=>`sh${600000+index}`);
    await runtime.store.import(user.id,ids,authority);
    const added = await Promise.all(['usAAPL','usQQQ'].map(id => write('/api/watchlist/item',{id,selected:true})));
    assert.deepEqual(added.map(response=>response.status).sort(),[200,422]);
    assert.equal((await runtime.store.read(user.id)).length,MAX_FAVORITES);
    assert.equal((await write('/api/watchlist/import',{ids:['hk00700']})).status,422);
    assert.equal((await write('/api/watchlist/item',{id:ids[0],selected:false})).status,200);
    assert.equal((await write('/api/watchlist/import',{ids:['hk00700','hk00700']})).status,200);
    assert.equal((await runtime.store.read(user.id)).length,MAX_FAVORITES);
    assert.equal((await write('/api/watchlist/import',{ids:Array(MAX_FAVORITES+1).fill('gold')})).status,400);
  } finally {
    await pool.query('DELETE FROM cal_favorites WHERE user_id=$1',[user.id]);
    if (previous.length) await runtime.store.import(user.id,previous,authority);
  }
});

test('sign-out never clears the cookie or reports success before database revocation succeeds', async () => {
  const context = await runtime.auth.$context;
  const session = await context.internalAdapter.createSession(user.id);
  const signature = createHmac('sha256', secret).update(session.token).digest('base64');
  const sessionCookie = `cal-account.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`;
  await pool.query("CREATE FUNCTION cal_test_block_logout() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'local-test-revocation-failure'; END; $$ LANGUAGE plpgsql");
  await pool.query('CREATE TRIGGER cal_test_block_logout BEFORE DELETE ON "session" FOR EACH STATEMENT EXECUTE FUNCTION cal_test_block_logout()');
  try {
    const response = await write('/api/auth/sign-out', {}, sessionCookie);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal((await request('/api/watchlist', { headers: { cookie: sessionCookie } })).status, 200);
  } finally {
    await pool.query('DROP TRIGGER cal_test_block_logout ON "session"');
    await pool.query('DROP FUNCTION cal_test_block_logout()');
  }
  assert.equal((await write('/api/auth/sign-out', {}, sessionCookie)).status, 200);
  assert.equal((await request('/api/watchlist', { headers: { cookie: sessionCookie } })).status, 401);
});

test('API concurrency stays bounded even after callers cancel while database work is pending', { timeout: 10000 }, async () => {
  const blocker = await pool.connect();
  const controllers = Array.from({ length: 8 }, () => new AbortController());
  const settle = async predicate => {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
      if (Date.now() > deadline) throw Error('Expected database pressure was not reached');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  let pending = [];
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE "session" IN ACCESS EXCLUSIVE MODE');
    pending = controllers.map(controller => request('/api/account', { headers: { cookie }, signal: controller.signal }).catch(() => null));
    await settle(() => pool.waitingCount >= 5);
    assert.equal((await request('/api/account', { headers: { cookie } })).status, 429);
    const mcp = await request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    assert.equal(mcp.status, 200);
    assert.equal((await mcp.json()).result.tools.length, 8);
    for (const controller of controllers) controller.abort();
    await Promise.all(pending);
    assert.equal((await request('/api/account', { headers: { cookie } })).status, 429);
  } finally {
    for (const controller of controllers) controller.abort();
    await blocker.query('ROLLBACK');
    blocker.release();
    await Promise.all(pending);
  }
  await settle(() => pool.waitingCount === 0 && pool.idleCount === pool.totalCount);
  assert.equal((await request('/api/account', { headers: { cookie } })).status, 200);
});

test('OAuth uses only GitHub with a same-origin callback and never exposes session tokens to JavaScript', async () => {
  const response = await write('/api/auth/sign-in/social', { provider: 'github', callbackURL: `${base}/market.html` }, '');
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(new URL(payload.url).origin, 'https://github.com');
  assert.ok(new URL(payload.url).searchParams.get('state'));
  assert.match(response.headers.get('set-cookie'), /HttpOnly/i);
  assert.deepEqual(new URL(payload.url).searchParams.get('scope').split(/[ ,]+/).sort(), ['read:user', 'user:email']);
  assert.equal((await write('/api/auth/sign-in/email', { email: 'first@example.test', password: 'not-enabled' }, '')).status, 400);
  assert.equal((await request('/api/auth/get-session', { headers: { cookie } })).status, 404);
});

test('sign-in rejects caller-controlled scopes, providers, and extra callback fields', async () => {
  assert.equal((await write('/api/auth/sign-in/social', { provider: 'github', callbackURL: `${base}/market.html`, scopes: ['repo'] }, '')).status, 400);
  assert.equal((await write('/api/auth/sign-in/social', { provider: 'google', callbackURL: `${base}/market.html` }, '')).status, 400);
  assert.equal((await write('/api/auth/sign-in/social', { provider: 'github', callbackURL: `${base}/market.html`, errorCallbackURL: `${base}/other.html` }, '')).status, 400);
  for (const callbackURL of [`${base}/other.html`, `${base}/market.html?import=unknown`, `${base}/market.html?other=value`]) {
    assert.equal((await write('/api/auth/sign-in/social', { provider: 'github', callbackURL }, '')).status, 400);
  }
  assert.equal((await write('/api/auth/sign-in/social', { provider: 'github', callbackURL: 'https://untrusted.example/' }, '')).status, 403);
});

test('cancelled GitHub sign-in preserves incoming favorites for explicit import after retry', async () => {
  const handoff = await write('/api/auth/sign-in/social', { provider: 'github', callbackURL: `${base}/market.html?import=gold,silver` }, '');
  const authorization = new URL((await handoff.json()).url);
  const stateCookies = handoff.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const cancelled = await request(`/api/auth/callback/github?error=access_denied&state=${encodeURIComponent(authorization.searchParams.get('state'))}`, { redirect: 'manual', headers: { cookie: stateCookies } });
  assert.equal(cancelled.status, 302);
  const retry = new URL(cancelled.headers.get('location'));
  assert.equal(retry.origin, base);
  assert.equal(retry.searchParams.get('import'), 'gold,silver');
  assert.equal(retry.searchParams.get('login'), 'error');
  const retried = await write('/api/auth/sign-in/social', { provider: 'github', callbackURL: `${base}/market.html?import=${retry.searchParams.get('import')}` }, '');
  assert.equal(retried.status, 200);
});

test('guest account menus live in both top-right headers and retain explicit GitHub favorites handoff', { timeout: 60000 }, async () => {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  const shots = process.env.CAL_ACCOUNT_SCREENSHOTS;
  try {
    for (const path of ['/', '/market.html']) {
      const context = await browser.createBrowserContext();
      const page = await context.newPage();
      let destination, callback;
      await page.setRequestInterception(true);
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.origin === 'https://github.com') { destination = url; void request.respond({ contentType: 'text/html', body: '<p>Provider handoff</p>' }); }
        else if (url.origin === base) {
          if (url.pathname === '/api/auth/sign-in/social') callback = new URL(JSON.parse(request.postData()).callbackURL);
          void request.continue();
        } else void request.abort();
      });
      await page.goto(`${base}${path}`);
      await page.waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('未登录'));
      assert.equal(await page.$eval('#market-account-login', el => Boolean(el.closest('body > header'))), true);
      assert.equal(await page.$('#market-overview #market-account-login'), null);
      const repositorySelector = path === '/' ? '.footer-star' : 'body > header .repository-link';
      const repository = await page.$eval(repositorySelector, el => ({ href: el.href, target: el.target, rel: el.rel, text: el.querySelector('[data-i18n="githubStar"]')?.textContent || el.textContent }));
      assert.equal(repository.href, 'https://github.com/advence-liz/cal');
      assert.equal(repository.target, '_blank');
      assert.ok(repository.rel.includes('noopener') && repository.rel.includes('noreferrer'));
      assert.equal(repository.text, path === '/' ? 'GitHub · 点个 Star' : 'GitHub');
      for (const width of [1600, 1280, 390, 320]) {
        await page.setViewport({ width, height: 900 });
        const box = await page.$eval('#market-account-login', el => { const r = el.getBoundingClientRect(); return { top: r.top, right: r.right, width: r.width, height: r.height }; });
        assert.ok(box.top <= 24 && width - box.right <= 25, `Header corner: ${path}/${width}`);
        assert.ok(box.width >= 40 && box.height >= 40);
        const repoBox = await page.$eval(repositorySelector, el => { const r = el.getBoundingClientRect(); return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, height: r.height, headerBottom: (el.closest('header') || el.closest('.foot')).getBoundingClientRect().bottom }; });
        assert.ok(repoBox.top >= 0 && repoBox.bottom <= repoBox.headerBottom && repoBox.height >= 30, `Visible repository entry: ${path}/${width}`);
        assert.ok(repoBox.left >= 15 && repoBox.right <= width - 15);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (shots && width !== 320) await page.screenshot({ path: join(shots, `guest-${path === '/' ? 'home' : 'market'}-${width}.png`) });
      }
      await page.click(path === '/' ? '#languageToggle' : '#market-language');
      await page.waitForFunction(() => document.querySelector('#market-account-login')?.textContent.includes('Sign in'));
      assert.equal(await page.$eval('#market-account-login svg', el => el.getAttribute('aria-hidden')), 'true');
      for (const width of [1600, 1280, 390, 320]) {
        await page.setViewport({ width, height: 900 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `English overflow: ${path}/${width}`);
        const account = await page.$eval('.account-header', el => el.getBoundingClientRect().left);
        const previous = await page.$eval('.topbar-right, #market-language', el => el.getBoundingClientRect().right);
        if (width >= 1280 || path !== '/') assert.ok(previous <= account, `Header overlap: ${path}/${width}`);
      }
      await page.click('#market-account-login');
      await page.waitForFunction(() => !document.querySelector('#account-github-login').disabled);
      await Promise.all([page.waitForNavigation(), page.click('#account-github-login')]);
      assert.equal(destination?.pathname, '/login/oauth/authorize');
      assert.equal(destination.searchParams.get('redirect_uri'), `${base}/api/auth/callback/github`);
      assert.equal(callback.origin, base);
      assert.equal(callback.pathname, '/market.html');
      assert.equal(callback.searchParams.get('import'), 'shanghai,nasdaq,gold');
      await context.close();
    }
  } finally { await browser.close(); }
});

test('header login explains unavailable or offline accounts and preserves empty favorites on mirrors', { timeout: 60000 }, async () => {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  try {
    for (const path of ['/', '/market.html']) {
      for (const mode of ['local', 'error', 'mirror']) {
        const context = await browser.createBrowserContext();
        const page = await context.newPage();
        await page.evaluateOnNewDocument(() => localStorage.setItem('cal:market-favorites', '[]'));
        let retry = false, destination;
        await page.setRequestInterception(true);
        page.on('request', request => {
          const url = new URL(request.url());
          if (url.origin === 'https://sync.example.test') {
            destination = url;
            void request.respond({ contentType: 'text/html', body: '<p>Canonical handoff</p>' });
          } else if (url.pathname === '/account-config.json') {
            void request.respond({ status: mode === 'error' && !retry ? 503 : 200, contentType: 'application/json', body: JSON.stringify({ origin: retry ? base : mode === 'mirror' ? 'https://sync.example.test' : null }) });
          } else if (url.origin === base) void request.continue();
          else void request.abort();
        });
        await page.goto(`${base}${path}`);
        await page.waitForFunction(expected => {
          const status = document.querySelector('#market-account-status')?.textContent || '';
          const note = document.querySelector('#market-account-note')?.textContent || '';
          return expected === 'mirror' ? note.includes('独立') : expected === 'error' ? status.includes('连接失败') : status.includes('尚未配置');
        }, {}, mode);
        if (mode === 'mirror') {
          await Promise.all([page.waitForNavigation(), page.click('#market-account-login')]);
          assert.equal(destination.pathname, '/market.html');
          assert.equal(destination.searchParams.get('import'), '');
        } else {
          await page.click('#market-account-login');
          assert.equal(await page.$eval('#market-account-menu', el => el.hidden), false);
          assert.equal(await page.$eval('#market-account-login', el => el.getAttribute('aria-expanded')), 'true');
          assert.match(await page.$eval('#market-account-status', el => el.textContent), mode === 'local' ? /尚未配置/ : /连接失败/);
          retry = true;
          await page.click('#market-account-sync');
          await page.waitForFunction(() => document.querySelector('#market-account-status').textContent.includes('未登录'));
          await page.keyboard.press('Escape');
          assert.equal(await page.evaluate(() => document.activeElement.id), 'market-account-login');
          await page.setOfflineMode(true);
          await page.waitForFunction(() => !navigator.onLine);
          await page.click('#market-account-login');
          assert.equal(await page.$eval('#market-account-menu', el => el.hidden), false);
          assert.match(await page.$eval('#market-account-status', el => el.textContent), /离线/);
          assert.equal(await page.$eval('#market-account-sync', el => el.disabled), true);
          assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('cal:market-favorites'))), []);
        }
        await context.close();
      }
    }
  } finally { await browser.close(); }
});

test('signed-in header avatar has an accessible, bounded menu on both pages', { timeout: 60000 }, async () => {
  const context = await runtime.auth.$context;
  const session = await context.internalAdapter.createSession(other.id);
  const signature = createHmac('sha256', secret).update(session.token).digest('base64');
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  try {
    await browser.setCookie({ name: 'cal-account.session_token', value: encodeURIComponent(`${session.token}.${signature}`), domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' });
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => localStorage.removeItem('cal:language'));
    await page.setRequestInterception(true);
    page.on('request', request => { if (new URL(request.url()).origin === base) void request.continue(); else void request.abort(); });
    for (const path of ['/', '/market.html']) {
      await page.goto(`${base}${path}`);
      await page.waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('已同步'));
      assert.equal(await page.$eval('#market-account-avatar', el => el.textContent.trim()), 'S');
      assert.equal(await page.$eval('#market-account-menu', el => el.hidden), true);
      for (const width of [1600, 1280, 390, 320]) {
        await page.setViewport({ width, height: 900 });
        await page.click('#market-account-avatar');
        assert.equal(await page.$eval('#market-account-avatar', el => el.getAttribute('aria-expanded')), 'true');
        assert.equal(await page.$eval('#market-account-avatar', el => el.getAttribute('aria-controls')), 'market-account-menu');
        const box = await page.$eval('#market-account-menu', el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right }; });
        assert.ok(box.left >= 15 && box.right <= width - 15);
        assert.equal(await page.$eval('#market-account-logout', el => el.hidden || el.disabled), false);
        if (process.env.CAL_ACCOUNT_SCREENSHOTS && width !== 320) {
          await page.screenshot({ path: join(process.env.CAL_ACCOUNT_SCREENSHOTS, `signed-${path === '/' ? 'home' : 'market'}-${width}.png`) });
          await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
          await page.waitForFunction(() => document.getAnimations().length === 0);
          await page.screenshot({ path: join(process.env.CAL_ACCOUNT_SCREENSHOTS, `signed-${path === '/' ? 'home' : 'market'}-${width}-dark.png`) });
          await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
          await page.waitForFunction(() => document.getAnimations().length === 0);
        }
        await page.keyboard.press('Escape');
        assert.equal(await page.$eval('#market-account-menu', el => el.hidden), true);
        assert.equal(await page.evaluate(() => document.activeElement.id), 'market-account-avatar');
      }
      await page.click('#market-account-avatar');
      await page.click('main');
      assert.equal(await page.$eval('#market-account-menu', el => el.hidden), true);
      await page.click(path === '/' ? '#languageToggle' : '#market-language');
      await page.click('#market-account-avatar');
      await page.waitForFunction(() => document.querySelector('#market-account-logout')?.textContent === 'Sign out');
      await page.keyboard.press('Escape');
    }
  } finally { await browser.close(); }
});

test('GitHub header images load once, fall back on failure and disappear on sign-out', { timeout: 60000 }, async () => {
  const context = await runtime.auth.$context;
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  try {
    for (const path of ['/', '/market.html']) {
      for (const mode of ['loaded', 'failed']) {
        const browserContext = await browser.createBrowserContext();
        const session = await context.internalAdapter.createSession(user.id);
        const signature = createHmac('sha256', secret).update(session.token).digest('base64');
        await browserContext.setCookie({ name: 'cal-account.session_token', value: encodeURIComponent(`${session.token}.${signature}`), domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' });
        const page = await browserContext.newPage();
        const errors = [], imageReferrers = [];
        let imageRequests = 0;
        page.on('pageerror', error => errors.push(error.message));
        await page.setRequestInterception(true);
        page.on('request', request => {
          if (request.url() === avatarUrl) {
            imageRequests++;
            imageReferrers.push(request.headers().referer || '');
            if (mode === 'failed') void request.abort();
            else void request.respond({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4l8AAAAASUVORK5CYII=', 'base64') });
          } else if (new URL(request.url()).origin === base) void request.continue();
          else void request.abort();
        });
        await page.goto(`${base}${path}`);
        await page.waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('已同步'));
        await page.waitForSelector('#market-account-avatar img');
        await page.waitForFunction(() => document.querySelector('#market-account-avatar img').complete);
        assert.equal(imageRequests, 1);
        assert.deepEqual(imageReferrers, ['']);
        const image = await page.$eval('#market-account-avatar img', el => ({ src: el.src, hidden: el.hidden, loaded: el.naturalWidth > 0, alt: el.alt, referrerPolicy: el.referrerPolicy }));
        assert.deepEqual(image, { src: avatarUrl, hidden: mode === 'failed', loaded: mode === 'loaded', alt: '', referrerPolicy: 'no-referrer' });
        assert.equal(await page.$eval('#market-account-avatar', el => el.textContent.trim()), 'F');
        for (const width of [1600, 1280, 390, 320]) {
          await page.setViewport({ width, height: 900 });
          for (const theme of ['light', 'dark']) {
            await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
            const dimensions = await page.$eval('#market-account-avatar', el => ({ width: el.offsetWidth, height: el.offsetHeight, radius: getComputedStyle(el).borderRadius }));
            assert.deepEqual(dimensions, { width: 40, height: 40, radius: '50%' });
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
            if (process.env.CAL_ACCOUNT_SCREENSHOTS && width === 390) {
              await page.waitForFunction(() => document.getAnimations().length === 0);
              await page.screenshot({ path: join(process.env.CAL_ACCOUNT_SCREENSHOTS, `avatar-${path === '/' ? 'home' : 'market'}-${mode}-${theme}.png`) });
            }
          }
        }
        await page.click(path === '/' ? '#languageToggle' : '#market-language');
        await page.click('#market-account-avatar');
        await page.click('#market-account-sync');
        await page.waitForFunction(() => !document.querySelector('#market-account-sync').disabled);
        assert.equal(imageRequests, 1);
        await page.keyboard.press('Escape');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'market-account-avatar');
        await page.click('#market-account-avatar');
        await page.click('#market-account-logout');
        await page.waitForFunction(() => !document.querySelector('#market-account-login').hidden);
        assert.equal(await page.$eval('#market-account-avatar img', el => el.getAttribute('src')), null);
        assert.equal(await page.$eval('#market-account-avatar', el => el.hidden), true);
        assert.deepEqual(errors, []);
        await browserContext.close();
      }
    }
  } finally { await browser.close(); }
});

test('guest browser favorites remain editable while account discovery is pending', { timeout: 15000 }, async () => {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    let discovery;
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === '/account-config.json') discovery = request;
      else if (url.origin === base) void request.continue();
      else void request.abort();
    });
    await page.goto(`${base}/market.html`);
    await page.waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('正在连接'));
    await page.click('#market-filter-all');
    assert.equal(await page.$eval('[data-favorite-id="silver"]', el => el.disabled), false);
    await page.click('[data-favorite-id="silver"]');
    assert.ok(await page.evaluate(() => JSON.parse(localStorage.getItem('cal:market-favorites')).includes('silver')));
    await discovery.continue();
    await page.waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('未登录'));
    assert.equal(await page.$eval('[data-favorite-id="silver"]', el => el.getAttribute('aria-pressed')), 'true');
  } finally { await browser.close(); }
});

test('browser sign-out stays available after an authenticated watchlist load fails', { timeout: 15000 }, async () => {
  const context = await runtime.auth.$context;
  const session = await context.internalAdapter.createSession(user.id);
  const signature = createHmac('sha256', secret).update(session.token).digest('base64');
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  try {
    await browser.setCookie({ name: 'cal-account.session_token', value: encodeURIComponent(`${session.token}.${signature}`), domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' });
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === '/api/watchlist') void request.respond({ status: 503, contentType: 'application/json', body: '{}' });
      else if (url.origin === base) void request.continue();
      else void request.abort();
    });
    await page.goto(`${base}/market.html`);
    await page.waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('同步失败'));
    assert.equal(await page.$eval('#market-account-logout', el => el.hidden || el.disabled), false);
    assert.equal(await page.$eval('#market-account-import', el => el.disabled), true);
    assert.equal(await page.$eval('#market-overview-empty', el => el.hidden), true);
    await page.click('#market-account-avatar');
    await page.click('#market-account-logout');
    await page.waitForFunction(() => !document.querySelector('#market-account-login').hidden);
    await page.waitForFunction(() => document.activeElement.id === 'market-account-login');
    assert.equal(await page.$eval('#market-account-menu', el => el.hidden), true);
    assert.equal((await pool.query('SELECT count(*) FROM "session" WHERE token = $1', [session.token])).rows[0].count, '0');
  } finally { await browser.close(); }
});

test('browser sync persists across two devices, isolates guest storage and pauses offline', { timeout: 60000 }, async () => {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  try {
    const pages = [];
    let secondToken;
    for (let index = 0; index < 2; index++) {
      const context = await browser.createBrowserContext();
      let browserCookie = cookie;
      if (index === 1) {
        const authContext = await runtime.auth.$context;
        const session = await authContext.internalAdapter.createSession(user.id);
        secondToken = session.token;
        const signature = createHmac('sha256', secret).update(session.token).digest('base64');
        browserCookie = `cal-account.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`;
      }
      const pair = browserCookie.split('=');
      await context.setCookie({ name: pair[0], value: pair[1], domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' });
      const page = await context.newPage();
      await page.evaluateOnNewDocument(() => localStorage.setItem('cal:market-favorites', '["wti"]'));
      await page.setRequestInterception(true);
      let failImport = index === 0;
      page.on('request', request => {
        const url = new URL(request.url());
        if (failImport && url.pathname === '/api/watchlist/import') { failImport = false; void request.abort(); }
        else if (url.pathname === '/api/market/search') void request.respond({contentType:'application/json',body:JSON.stringify({items:[{id:'usAAPL'}]})});
        else if (url.hostname === 'qt.gtimg.cn') void request.respond({contentType:'text/plain',headers:{'Access-Control-Allow-Origin':'*'},body:discoveryQuotes});
        else if (url.origin === base) void request.continue();
        else void request.abort();
      });
      await page.goto(`${base}/market.html?import=wti`);
      await page.waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('已同步'), { timeout: 10000 });
      pages.push(page);
    }
    await pages[0].click('#market-filter-all');
    await pages[0].click('[data-favorite-id="gold"]');
    await pages[0].waitForFunction(() => document.querySelector('[data-favorite-id="gold"]')?.getAttribute('aria-pressed') === 'true');
    await pages[1].click('#market-account-avatar');
    await pages[1].click('#market-account-sync');
    await pages[1].waitForFunction(() => document.querySelector('[data-favorite-id="gold"]')?.getAttribute('aria-pressed') === 'true');
    await pages[0].type('#market-search','AAPL');
    await pages[0].waitForSelector('[data-search-add="usAAPL"]:not(:disabled)');
    await pages[0].click('[data-search-add="usAAPL"]');
    await pages[0].waitForFunction(()=>document.querySelector('[data-favorite-id="usAAPL"]')?.getAttribute('aria-pressed')==='true');
    await pages[1].click('#market-account-sync');
    await pages[1].waitForFunction(()=>document.querySelector('[data-favorite-id="usAAPL"]')?.getAttribute('aria-pressed')==='true');
    await pages[1].reload({waitUntil:'domcontentloaded'});
    await pages[1].waitForFunction(()=>document.querySelector('[data-favorite-id="usAAPL"]')?.getAttribute('aria-pressed')==='true');
    await pages[1].click('#market-account-avatar');
    assert.deepEqual(await pages[0].evaluate(() => JSON.parse(localStorage.getItem('cal:market-favorites'))), ['wti']);
    await pages[0].click('#market-account-avatar');
    await pages[0].click('#market-account-import');
    await pages[0].waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('同步失败'));
    assert.equal(new URL(pages[0].url()).searchParams.get('import'), 'wti');
    await pages[0].click('#market-account-import');
    await pages[0].waitForFunction(() => document.querySelector('[data-favorite-id="wti"]')?.getAttribute('aria-pressed') === 'true');
    await pages[0].waitForFunction(() => !new URL(location.href).searchParams.has('import'));
    assert.match(await pages[0].$eval('#market-account-import', el => el.textContent), /导入本机自选/);
    await pages[0].setOfflineMode(true);
    await pages[0].waitForFunction(() => document.querySelector('[data-favorite-id="gold"]').disabled);
    await pages[0].setOfflineMode(false);
    await pages[0].waitForFunction(() => !document.querySelector('[data-favorite-id="gold"]').disabled);
    for (const width of [1600, 1280, 390]) {
      await pages[0].setViewport({ width, height: 900 });
      for (const theme of ['light', 'dark']) {
        await pages[0].evaluate(value => { document.documentElement.dataset.theme = value; scrollTo(0, 0); }, theme);
        assert.ok(await pages[0].evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (process.env.CAL_ACCOUNT_SCREENSHOTS) await pages[0].screenshot({ path: join(process.env.CAL_ACCOUNT_SCREENSHOTS, `account-${width}-${theme}.png`), fullPage: true });
      }
    }
    if (process.env.CAL_ACCOUNT_SCREENSHOTS) console.log('Account UI screenshots:', process.env.CAL_ACCOUNT_SCREENSHOTS);
    await pages[0].click('#market-account-logout');
    await pages[0].waitForFunction(() => !document.querySelector('#market-account-login').hidden);
    assert.equal(await pages[0].$eval('[data-favorite-id="wti"]', el => el.getAttribute('aria-pressed')), 'true');
    assert.equal(await pages[0].$eval('[data-favorite-id="gold"]', el => el.getAttribute('aria-pressed')), 'false');
    assert.equal(await pages[0].$('[data-favorite-id="usAAPL"]'),null,'Signing out must not retain cloud-only security rows');
    await pages[1].click('#market-account-sync');
    await pages[1].waitForFunction(() => document.querySelector('#market-account-status')?.textContent.includes('已同步'));
    assert.equal(await pages[1].$eval('#market-account-login', el => el.hidden), true);
    await pool.query('UPDATE "session" SET "expiresAt" = NOW() - INTERVAL \'1 day\' WHERE token = $1', [secondToken]);
    await pages[1].click('#market-account-sync');
    await pages[1].waitForFunction(() => !document.querySelector('#market-account-login').hidden);
  } finally { await browser.close(); }
});

test('GitHub transport preserves provider identity and uses bounded, redirect-refusing requests', async () => {
  const { githubRequests } = await import('./github.mjs');
  const provider = { id: 'github', options: { clientId: 'local-test-client', clientSecret: 'local-test-provider-value' }, accountSubject: ({ profile }) => profile.id };
  const calls = [];
  const responses = [{ access_token: 'local-test-access', scope: 'read:user user:email', token_type: 'bearer' }, { id: 123, login: 'test-user', name: null, email: null, avatar_url: 'https://avatars.example.test/123' }, [{ email: 'user@example.test', primary: true, verified: true }]];
  githubRequests({ fetchImpl: async (url, options) => { calls.push({ url, options }); return Response.json(responses.shift()); } }).init({ socialProviders: [provider] });
  const tokens = await provider.validateAuthorizationCode({ code: 'local-test-code', codeVerifier: 'local-test-verifier', redirectURI: `${base}/api/auth/callback/github` });
  assert.equal(tokens.accessToken, 'local-test-access');
  assert.equal(calls[0].options.body.get('client_id'), 'local-test-client');
  assert.equal(calls[0].options.body.get('code_verifier'), 'local-test-verifier');
  const info = await provider.getUserInfo(tokens);
  assert.equal(provider.accountSubject({ profile: info.data }), 123);
  assert.deepEqual(info.user, { name: 'test-user', email: 'user@example.test', image: 'https://avatars.example.test/123', emailVerified: true });
  assert.ok(calls.every(call => call.options.redirect === 'error' && call.options.signal instanceof AbortSignal));
  assert.equal(calls[1].options.signal, calls[2].options.signal);
});

test('GitHub deadlines cancel response-body reads and failures never authorize', async () => {
  const { githubRequests } = await import('./github.mjs');
  for (const method of ['validateAuthorizationCode', 'getUserInfo']) {
    const provider = { id: 'github', options: { clientId: 'local-test-client', clientSecret: 'local-test-provider-value' } };
    let aborted = false;
    githubRequests({ timeout: 20, fetchImpl: async (_url, { signal }) => ({ ok: true, json: () => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
    }) }) }).init({ socialProviders: [provider] });
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      assert.equal(await provider[method]({ code: 'local-test-code', redirectURI: base, accessToken: 'local-test-access' }), null);
      assert.equal(aborted, true);
    } finally { clearTimeout(keepAlive); }
  }
});

test('private APIs cannot be cached offline, and static serving cannot expose source or credentials', async () => {
  for (const path of ['/api/watchlist', '/api/account']) {
    const response = await request(path, { headers: { cookie } });
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  for (const path of ['/account/app.mjs', '/package.json', '/.env', '/.git/config', '/api/missing']) {
    assert.equal((await request(path)).status, 404);
  }
  assert.equal((await request('/market.html')).status, 200);
  const context = await runtime.auth.$context;
  const session = await context.internalAdapter.createSession(user.id);
  const signature = createHmac('sha256', secret).update(session.token).digest('base64');
  const freshCookie = `cal-account.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`;
  const response = await write('/api/auth/sign-out', {}, freshCookie);
  assert.equal(response.status, 200);
  assert.equal((await request('/api/watchlist', { headers: { cookie: freshCookie } })).status, 401);
  assert.equal((await request('/api/watchlist', { headers: { cookie } })).status, 401);
});
