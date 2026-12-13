import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import puppeteer from 'puppeteer';
import { createWatchlist } from '../watchlist.js';
const root = new URL('../', import.meta.url);
let server, browser, origin;
const admin = { id: 'github-stable-fixture', name: 'Fixture admin', image: null, isAdmin: true };
const member = { id: 'member/opaque', name: '<img src=x onerror=alert(1)>', email: 'fixture@example.test', emailVerified: true, createdAt: '2026-12-01T00:00:00Z', disabled: false, isAdmin: false, sessionCount: 2, cliCredentialCount: 3 };
const self = { ...member, ...admin, email: null };
const storageFixture = {databaseBytes:8691712,analyticsBytes:81920,databaseBudgetBytes:536870912,analyticsBudgetBytes:104857600,status:'normal',sampledAt:'2026-12-13T08:00:00Z',metric:'postgres_allocated_bytes'};
const operationsFixture = {status:'ready',stale:false,error:null,snapshot:{status:'ready',plan:'free_v3',branchLogicalBytes:32415744,branchCount:1,branchLogicalSizeLimitBytes:1073741824,historyRetentionSeconds:21600,sampledAt:'2026-12-13T08:00:00Z',storageMetric:'branch_logical_bytes_not_billable_storage',compute:{status:'unavailable_free_plan',value:null},transfer:{status:'unavailable_free_plan',value:null}}};
const capacityFixture = {registeredUsers:4,coreAllocatedBytes:400000,observedBytesPerUser:null,sampleQuality:'insufficient_sample',additionalUsers:{ordinary:37500,heavy:16300},performanceGuarantee:false,sampledAt:'2026-12-13T08:00:00Z'};
before(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
    try { const body = await readFile(new URL(path.replace(/^nested\//, ''), root)); res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.json') ? 'application/json' : 'text/html'); res.end(body); }
    catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); });
async function visit(file, options, run) {
  const page = await browser.newPage(), requests = [], errors = [], fetches = [];
  page.setDefaultTimeout(3000); page.on('pageerror', e => errors.push(e.message));
  await page.evaluateOnNewDocument(() => {
    localStorage.clear();
    const original = window.fetch;
    window.__fetches = [];
    window.fetch = (url, init) => { const call = { url: String(url), credentials: init?.credentials, cache: init?.cache, redirect: init?.redirect, signal: Boolean(init?.signal), aborted: false }; window.__fetches.push(call); init?.signal?.addEventListener('abort', () => { call.aborted = true; }); return original(url, init); };
  });
  await page.setRequestInterception(true);
  page.on('request', async req => {
    const url = new URL(req.url()), path = url.pathname;
    if (path.endsWith('/account-config.json')) { options.onConfig?.(path); return req.respond({ contentType: 'application/json', body: JSON.stringify({ origin: options.remote || origin }) }); }
    if (path.startsWith('/api/')) {
      requests.push({ path, search: url.search, method: req.method(), body: req.postData() && JSON.parse(req.postData()), headers: req.headers() });
      let data = path === '/api/account' ? { user: options.user ?? null } : path === '/api/watchlist' ? { ids: ['gold'] } : path === '/api/admin/stats' ? { users: 2, disabled: 0, sessions: 4, cliCredentials: 6 } : path === '/api/admin/users' ? { users: url.search ? [{ ...member, id: 'page-two', name: 'Second page' }] : [self, member], nextCursor: url.search ? null : 'opaque+/cursor' } : path === '/api/admin/audit' ? { events: [{ id: '1', actorId: admin.id, targetId: member.id, action: 'disable', createdAt: member.createdAt }], nextCursor: url.search ? null : '10' } : { ok: true };
      if(path==='/api/admin/storage')data=storageFixture;
      if(path==='/api/admin/operations')data=operationsFixture;
      if(path==='/api/admin/capacity')data=capacityFixture;
      let status = 200;
      if (options.respond) ({ data = data, status = status } = await options.respond(path, req, data));
      try { return await req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) }); } catch { /* A cancelled page may already be closed. */ }
    }
    if (!req.url().startsWith(origin)) { fetches.push(req.url()); return req.abort(); }
    return req.continue();
  });
  const redirected = options.remote ? page.waitForRequest(req => req.url().startsWith(options.remote)) : null;
  try { await page.goto(`${origin}/${file}`, { waitUntil: 'load' }); if (redirected) await redirected; await run(page, requests, fetches); assert.deepEqual(errors, []); }
  finally { await page.close(); }
}
const settled = page => page.waitForFunction(() => document.querySelector('#admin-status')?.dataset.state === 'ready');

test('watchlist only preserves a server true admin flag; ordinary object stays unchanged', async () => {
  for (const flag of [undefined, false, 'true', true]) {
    const model = createWatchlist({ origin: 'https://fixture.test', storage: { getItem: () => null }, request: async path => path === 'account-config.json' ? { origin: 'https://fixture.test' } : path === 'api/account' ? { user: { id: 'id', name: 'Name', isAdmin: flag } } : { ids: [] } });
    await model.connect(); assert.deepEqual(model.user, { id: 'id', name: 'Name', image: null, ...(flag === true ? { isAdmin: true } : {}) });
  }
});
for (const file of ['index.html', 'market.html']) for (const flag of [true, false, 'true']) test(`${file}: account menu admin entry requires true (${flag})`, async () => {
  await visit(file, { user: { ...admin, isAdmin: flag } }, async page => {
    await page.waitForFunction(() => !document.querySelector('#market-account-avatar').hidden);
    await page.click('#market-account-avatar');
    assert.equal(await page.$$eval('.account-menu__actions a[href="admin.html"]', els => els.length), flag === true ? 1 : 0);
    if (flag === true) {
      assert.equal(await page.$eval('.account-menu__actions a[href="admin.html"]', e => e.textContent), '管理后台');
      // Focusing the header control dismisses the overlapping account dialog;
      // native keyboard activation does not depend on popup hit-testing.
      await page.focus('#market-language, #languageToggle');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('.account-menu__actions a[href="admin.html"]')?.textContent === 'Admin console');
      assert.equal(await page.$eval('.account-menu__actions a[href="admin.html"]', e => e.textContent), 'Admin console');
    }
  });
});
for (const user of [null, { id: 'normal', name: 'Normal' }, { ...admin, isAdmin: 'true' }]) test(`admin: guest/normal gate (${user?.id || 'guest'})`, async () => {
  await visit('admin.html', { user }, async (page, requests) => {
    await page.waitForFunction(() => ['guest', 'denied'].includes(document.querySelector('#admin-status')?.dataset.state));
    assert.equal(requests.filter(r => r.path.startsWith('/api/admin')).length, 0);
    assert.equal(await page.$eval('#admin-content', e => e.hidden), true);
    if (!user) assert.equal(await page.$eval('#admin-login', e => e.href), `${origin}/market.html?login=1`);
  });
});
test('admin: mirror redirects before any account request', async () => {
  await visit('admin.html', { user: admin, remote: 'https://canonical.example.test' }, async (page, requests, navigations) => {
    assert.ok(navigations.includes('https://canonical.example.test/admin.html'));
    assert.equal(requests.length, 0);
  });
});
test('admin: subpath mirror reads its own config before canonical handoff', async () => {
  let configPath;
  await visit('nested/admin.html', { user: admin, remote: 'https://canonical.example.test', onConfig: path => { configPath = path; } }, async (page, requests, navigations) => {
    assert.equal(configPath, '/nested/account-config.json');
    assert.ok(navigations.includes('https://canonical.example.test/admin.html'));
    assert.equal(requests.length, 0);
  });
});

test('admin: confirmed status/revoke, protected self, encoded pagination, safe DOM and request contract', async () => {
  await visit('admin.html', { user: admin }, async (page, requests) => {
    await settled(page);
    assert.equal(await page.$$eval('#admin-users img', els => els.length), 0);
    assert.equal(await page.$$eval('[data-user="github-stable-fixture"] button:not(:disabled)', els => els.length), 0);
    let dialogs = [];
    const deny = async d => { dialogs.push(d.message()); await d.dismiss(); }; page.on('dialog', deny);
    await page.click('[data-action="status"]:not(:disabled)');
    assert.equal(requests.filter(r => r.method === 'POST').length, 0);
    page.off('dialog', deny); page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
    await page.click('[data-action="status"]:not(:disabled)'); await settled(page);
    await page.click('[data-action="revoke"]:not(:disabled)'); await settled(page);
    const writes = requests.filter(r => r.method === 'POST');
    assert.deepEqual(writes.map(r => [r.path, r.body]), [['/api/admin/users/member%2Fopaque/status', { disabled: true }], ['/api/admin/users/member%2Fopaque/revoke', {}]]);
    assert.match(dialogs[0], /禁用/); assert.match(dialogs.at(-1), /CLI/);
    assert.ok(requests.filter(r => r.path.startsWith('/api/admin')).every(r => r.headers['x-cal-account'] === admin.id));
    for (const path of ['stats', 'users', 'audit']) assert.equal(requests.filter(r => r.path === `/api/admin/${path}`).length, 3);
    await page.click('#admin-users-next'); await settled(page);
    assert.equal(requests.filter(r => r.path === '/api/admin/users').at(-1).search, '?cursor=opaque%2B%2Fcursor');
    await page.click('#admin-audit-next'); await settled(page);
    assert.equal(requests.filter(r => r.path === '/api/admin/audit').at(-1).search, '?cursor=10');
    const calls = await page.evaluate(() => window.__fetches);
    assert.ok(calls.every(c => c.credentials === 'same-origin' && c.cache === 'no-store' && c.redirect === 'error' && c.signal));
    assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes('fixture@example.test')), false);
  });
});
test('admin: bilingual, responsive light/dark and keyboard controls', async () => {
  await visit('admin.html', { user: admin }, async page => {
    await settled(page);
    await page.focus('#admin-language'); await page.keyboard.press('Enter');
    assert.equal(await page.$eval('h1', e => e.textContent), 'Admin console');
    assert.equal(await page.$eval('html', e => e.lang), 'en');
    await page.focus('#admin-theme'); await page.keyboard.press('Enter');
    assert.equal(await page.$eval('html', e => e.dataset.theme), 'dark');
    for (const width of [1600, 1280, 390, 320]) for (const mode of ['light', 'dark']) {
      await page.setViewport({ width, height: 1000 }); await page.evaluate(mode => { document.documentElement.dataset.theme = mode; }, mode);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}/${mode}`);
      await page.screenshot({ path: `/tmp/cal-admin-${width}-${mode}.png`, fullPage: true });
    }
  });
});
for (const status of [401, 403, 409, 429, 503]) test(`admin: safe localized ${status} errors`, async () => {
  await visit('admin.html', { user: admin, respond: path => path === '/api/admin/stats' ? { status, data: { error: 'secret diagnostic' } } : {} }, async page => {
    await page.waitForFunction(() => document.querySelector('#admin-status')?.dataset.state === 'error');
    assert.equal(await page.$eval('#admin-content', e => e.hidden), true);
    assert.equal(await page.$eval('body', e => e.textContent.includes('secret diagnostic')), false);
    const zh = await page.$eval('#admin-status', e => e.textContent);
    await page.click('#admin-language'); assert.notEqual(await page.$eval('#admin-status', e => e.textContent), zh);
  });
});
test('admin: single pending operation, explicit cancellation and late results ignored', async () => {
  let release; const held = new Promise(resolve => { release = resolve; });
  await visit('admin.html', { user: admin, respond: async (path, req) => { if (req.method() === 'POST') await held; return {}; } }, async (page, requests) => {
    await settled(page); page.on('dialog', d => d.accept());
    await page.evaluate(() => { const b = document.querySelector('[data-action="revoke"]:not(:disabled)'); b.click(); b.click(); });
    await page.waitForSelector('#admin-cancel:not([hidden])');
    assert.equal(requests.filter(r => r.method === 'POST').length, 1);
    await page.click('#admin-cancel'); release();
    await page.waitForFunction(() => document.querySelector('#admin-status').dataset.state === 'cancelled');
    assert.equal(requests.filter(r => r.path === '/api/admin/stats').length, 1);
    assert.match(await page.$eval('#admin-status', e => e.textContent), /未确认|unconfirmed/i);
  });
});

test('admin: enabling a disabled member uses a confirmed false status', async () => {
  await visit('admin.html', { user: admin, respond: (path, _req, data) => path === '/api/admin/users' ? { data: { ...data, users: [self, { ...member, disabled: true }] } } : {} }, async (page, requests) => {
    await settled(page); await page.click('#admin-language');
    page.on('dialog', async dialog => { assert.match(dialog.message(), /Enable.*member\/opaque/); await dialog.accept(); });
    await page.click('[data-action="status"]:not(:disabled)'); await settled(page);
    assert.deepEqual(requests.find(r => r.method === 'POST').body, { disabled: false });
    assert.match(await page.$eval('#admin-audit', e => e.textContent), /User disabled/);
  });
});
test('admin: failed dangerous operation clears stale data and marks outcome unconfirmed', async () => {
  await visit('admin.html', { user: admin, respond: (_path, req) => req.method() === 'POST' ? { status: 503, data: { error: 'private diagnostic' } } : {} }, async (page, requests) => {
    await settled(page); page.on('dialog', d => d.accept());
    await page.click('[data-action="revoke"]:not(:disabled)');
    await page.waitForFunction(() => document.querySelector('#admin-status').dataset.state === 'error');
    assert.equal(await page.$eval('#admin-content', e => e.hidden), true);
    assert.equal(await page.$eval('#admin-users', e => e.textContent.includes('fixture@example.test')), false);
    assert.match(await page.$eval('#admin-status', e => e.textContent), /未确认/);
    assert.equal(requests.filter(r => r.method === 'POST').length, 1);
    await page.click('#admin-language'); assert.match(await page.$eval('#admin-status', e => e.textContent), /unconfirmed/);
  });
});
test('admin: real 12-second wall-clock timeout aborts fetch without exposing data', async () => {
  let release; const held = new Promise(resolve => { release = resolve; });
  try {
    await visit('admin.html', { user: admin, respond: async path => { if (path === '/api/admin/stats') await held; return {}; } }, async (page, requests) => {
      await page.waitForFunction(() => document.querySelector('#admin-status')?.dataset.state === 'error', { timeout: 15000 });
      assert.match(await page.$eval('#admin-status', e => e.textContent), /超时/);
      assert.equal(await page.$eval('#admin-content', e => e.hidden), true);
      assert.equal(requests.filter(r => r.path === '/api/admin/users').length, 0);
      assert.equal(await page.evaluate(() => window.__fetches.find(c => new URL(c.url, location.href).pathname === '/api/admin/stats').aborted), true);
      release(); await page.click('#admin-language'); assert.match(await page.$eval('#admin-status', e => e.textContent), /timed out/);
    });
  } finally { release(); }
});

test('admin: operations separates provider storage and missing free usage from real account calibration',async()=>{
 await visit('admin.html',{user:admin},async(page,requests)=>{await settled(page);assert.match(await page.$eval('#admin-storage',node=>node.textContent),/512|536/);assert.match(await page.$eval('#admin-platform',node=>node.textContent),/1,?024|1 GiB/);assert.match(await page.$eval('#admin-operations-status',node=>node.textContent),/正常/);assert.match(await page.$eval('#admin-platform',node=>node.textContent),/免费计划不可用/);assert.doesNotMatch(await page.$eval('#admin-platform',node=>node.textContent),/0 CU/);assert.match(await page.$eval('#admin-capacity',node=>node.textContent),/样本不足|模拟参考/);assert.ok(requests.some(row=>row.path==='/api/admin/capacity'));await page.click('#admin-language');assert.match(await page.$eval('#admin-platform',node=>node.textContent),/Unavailable on Free/);assert.equal(await page.evaluate(()=>JSON.stringify({...localStorage}).includes('37500')),false);});
});
test('admin: operations warns on pause and explicitly labels stale provider data',async()=>{
 await visit('admin.html',{user:admin,respond:path=>path==='/api/admin/storage'?{data:{...storageFixture,status:'paused'}}:path==='/api/admin/operations'?{data:{...operationsFixture,stale:true}}:{}},async page=>{await settled(page);assert.match(await page.$eval('#admin-operations-status',node=>node.textContent),/暂停/);assert.match(await page.$eval('#admin-platform',node=>node.textContent),/过期/);});
});
test('admin: unavailable operations does not break account management or expose diagnostics',async()=>{
 await visit('admin.html',{user:admin,respond:path=>path==='/api/admin/storage'?{status:503,data:{error:'private provider diagnostic'}}:{}},async page=>{await settled(page);assert.equal(await page.$eval('#admin-content',node=>node.hidden),false);assert.match(await page.$eval('#admin-operations-status',node=>node.textContent),/暂不可用/);assert.equal(await page.$eval('body',node=>node.textContent.includes('private provider diagnostic')),false);});
});
test('admin: operations permission loss clears all private account data',async()=>{
 await visit('admin.html',{user:admin,respond:path=>path==='/api/admin/storage'?{status:403}:{}},async page=>{await page.waitForFunction(()=>document.querySelector('#admin-status').dataset.state==='error');assert.equal(await page.$eval('#admin-content',node=>node.hidden),true);assert.equal(await page.$eval('body',(node,email)=>node.textContent.includes(email),member.email),false);});
});
