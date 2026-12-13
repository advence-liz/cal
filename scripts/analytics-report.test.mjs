import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import puppeteer from 'puppeteer';
const root = new URL('../', import.meta.url);
const admin = { id: 'verified-admin', name: 'Admin', isAdmin: true };
const report = { startDate: '2026-12-07', endDate: '2026-12-13', timezone: 'Asia/Shanghai', pv: 12, uv: 3,
  daily: Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${String(i + 7).padStart(2, '0')}`, pv: i === 0 ? 12 : 0, uv: i === 0 ? 3 : 0 })),
  pages: [{ path: '<img src=x onerror=alert(1)>', pv: 12, uv: 3 }], sources: [{ referrer: '', pv: 10, uv: 2 }, { referrer: '<svg onload=alert(1)>', pv: 2, uv: 1 }] };
let server, browser, origin;
before(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname.replace(/^\/cal\//, '/').slice(1);
    try { const body = await readFile(new URL(path, root)); res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html'); res.end(body); }
    catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); });
async function visit(options, run) {
  const page = await browser.newPage(), requests = [], external = [], errors = [];
  page.setDefaultTimeout(1500); page.on('pageerror', e => errors.push(e.message));
  await page.evaluateOnNewDocument(() => {
    try { localStorage.clear(); } catch { /* Optional preferences. */ }
    const original = window.fetch; window.__fetches = [];
    window.fetch = (url, init) => {
      const call = { url: String(url), credentials: init?.credentials, cache: init?.cache, redirect: init?.redirect, aborted: false, signal: Boolean(init?.signal) };
      window.__fetches.push(call); init?.signal?.addEventListener('abort', () => { call.aborted = true; }); return original(url, init);
    };
  });
  await page.setRequestInterception(true);
  page.on('request', async req => {
    const url = new URL(req.url()), path = url.pathname;
    if (path.endsWith('/account-config.json')) { requests.push({ path }); return req.respond({ contentType: 'application/json', body: JSON.stringify({ origin: options.canonical ?? origin }) }); }
    if (path.startsWith('/api/')) {
      requests.push({ path, search: url.search, headers: req.headers() });
      const defaults = path === '/api/account' ? { user: options.user === undefined ? admin : options.user } : path === '/api/analytics/config' ? { enabled: true, today: '2026-12-13', timezone: 'Asia/Shanghai' } : report;
      const { data = defaults, status = 200 } = await options.respond?.(path, url, defaults) || {};
      try { await req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) }); } catch { /* Cancelled request. */ }
      return;
    }
    if (url.origin !== origin) { external.push(req.url()); return req.abort(); }
    return req.continue();
  });
  const redirected = options.canonical === 'https://canonical.example.test' ? page.waitForRequest(r => r.url() === `${options.canonical}/analytics.html`) : null;
  try { await page.goto(`${origin}/${options.file || 'analytics.html'}`, { waitUntil: 'load' }); if (redirected) await redirected; await run(page, requests, external); assert.deepEqual(errors, []); }
  finally { await page.close(); }
}
const state = (page, expected, timeout = 1500) => page.waitForFunction(expected => document.querySelector('#analytics-status')?.dataset.state === expected, { timeout }, expected);
const summaries = requests => requests.filter(r => r.path === '/api/admin/analytics/summary');
const setDates = async (page, start, end) => page.evaluate((start, end) => { document.querySelector('#analytics-start').value = start; document.querySelector('#analytics-end').value = end; }, start, end);
for (const user of [null, { id: 'member', name: 'Member' }, { ...admin, isAdmin: 'true' }, { ...admin, isAdmin: 1 }]) test(`report strictly gates real account (${JSON.stringify(user)})`, async () => {
  await visit({ user }, async (page, requests) => {
    await state(page, user ? 'denied' : 'guest'); assert.equal(summaries(requests).length, 0);
    assert.equal(requests.filter(r => r.path === '/api/analytics/config').length, 0);
    assert.equal(await page.$eval('#analytics-content', e => e.hidden), true);
    assert.equal(await page.$eval('#analytics-login', e => e.hidden), false);
    assert.equal(await page.$eval('#analytics-login', e => e.href), `${origin}/market.html?login=1`);
  });
});
test('Pages /cal/ resolves local config, then safely hands off without API or credentials', async () => {
  await visit({ file: 'cal/analytics.html', canonical: 'https://canonical.example.test' }, async (page, requests, external) => {
    assert.deepEqual(requests.map(r => r.path), ['/cal/account-config.json']); assert.deepEqual(external, ['https://canonical.example.test/analytics.html']);
  });
});
for (const canonical of ['http://unsafe.example.test', 'https://canonical.example.test/path', 'https://name:pass@canonical.example.test', 'javascript:alert(1)']) test(`reject unsafe canonical ${canonical}`, async () => {
  await visit({ canonical }, async (page, requests, external) => { await state(page, 'error'); assert.equal(summaries(requests).length, 0); assert.equal(requests.length, 1); assert.deepEqual(external, []); });
});
test('capacity-limited history remains readable and explicitly reports incomplete collection',async()=>{
 await visit({respond:path=>path==='/api/analytics/config'?{data:{enabled:true,collectionEnabled:false,today:'2026-12-13',timezone:'Asia/Shanghai'}}:path==='/api/admin/analytics/summary'?{data:{...report,partial:true}}:{}},async page=>{
  await state(page,'ready');assert.equal(await page.$eval('#analytics-pv',node=>node.textContent),'12');assert.match(await page.$eval('#analytics-status',node=>node.textContent),/受限|不完整/);
 });
});

test('verified admin sees truthful totals and safe accessible tables with bounded request contract', async () => {
  await visit({}, async (page, requests) => {
    await state(page, 'ready'); assert.deepEqual(requests.map(r => r.path), ['/account-config.json', '/api/account', '/api/analytics/config', '/api/admin/analytics/summary']);
    assert.equal(summaries(requests)[0].search, '?startDate=2026-12-07&endDate=2026-12-13');
    assert.equal(summaries(requests)[0].headers['x-cal-account'], admin.id);
    assert.equal(await page.$eval('#analytics-pv', e => e.textContent), '12'); assert.equal(await page.$eval('#analytics-uv', e => e.textContent), '3');
    assert.equal(await page.$$eval('#analytics-content table', els => els.length), 3);
    assert.equal(await page.$$eval('#analytics-daily tr', els => els.length), 7);
    assert.match(await page.$eval('#analytics-pages', e => e.textContent), /<img/);
    assert.match(await page.$eval('#analytics-sources', e => e.textContent), /直接访问/);
    assert.equal(await page.$$eval('#analytics-content img, #analytics-content svg', els => els.length), 0);
    const calls = await page.evaluate(() => window.__fetches);
    assert.ok(calls.every(c => c.cache === 'no-store' && c.redirect === 'error' && c.signal));
    assert.ok(calls.filter(c => /\/api\/(account|admin\/)/.test(c.url)).every(c => c.credentials === 'same-origin'));
    assert.ok(calls.filter(c => /account-config|\/api\/analytics\/config/.test(c.url)).every(c => c.credentials === 'omit'));
    assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes('verified-admin')), false);
  });
});
test('not enabled is distinct from unavailable and never requests summary', async () => {
  await visit({ respond: path => path === '/api/analytics/config' ? { data: { enabled: false, today: null, timezone: 'Asia/Shanghai' } } : {} }, async (page, requests) => {
    await state(page, 'not-enabled'); assert.equal(summaries(requests).length, 0); assert.match(await page.$eval('#analytics-status', e => e.textContent), /未启用/); assert.equal(await page.$eval('#analytics-pv', e => e.textContent), '—');
  });
});
test('explicit ANALYTICS_DISABLED from summary is not confused with a temporary storage outage', async () => {
  await visit({ respond: path => path.includes('/summary') ? { status: 503, data: { code: 'ANALYTICS_DISABLED' } } : {} }, async page => {
    await page.waitForFunction(() => ['error', 'not-enabled'].includes(document.querySelector('#analytics-status').dataset.state));
    assert.equal(await page.$eval('#analytics-status', e => e.dataset.state), 'not-enabled');
    assert.match(await page.$eval('#analytics-status', e => e.textContent), /未启用/);
    assert.equal(await page.$eval('#analytics-pv', e => e.textContent), '—');
  });
});
test('explicit ANALYTICS_UNAVAILABLE remains a temporary failure without configuration instructions', async () => {
  await visit({ respond: path => path.includes('/summary') ? { status: 503, data: { code: 'ANALYTICS_UNAVAILABLE', message: 'private-diagnostic' } } : {} }, async page => {
    await state(page, 'error'); const text = await page.$eval('#analytics-status', e => e.textContent);
    assert.match(text, /暂不可用/); assert.doesNotMatch(text, /未启用|重新配置|private-diagnostic/);
    assert.equal(await page.$eval('#analytics-pv', e => e.textContent), '—');
  });
});
for (const status of [400, 401, 403, 429, 503]) test(`summary ${status} clears snapshot without leaking server diagnostic`, async () => {
  let count = 0;
  await visit({ respond: path => path.includes('/summary') && ++count > 1 ? { status, data: { error: 'secret-diagnostic' } } : {} }, async (page, requests) => {
    await state(page, 'ready'); await page.click('#analytics-refresh'); await state(page, 'error');
    assert.equal(await page.$eval('#analytics-content', e => e.hidden), true); assert.equal(await page.$eval('#analytics-pv', e => e.textContent), '—');
    assert.equal(await page.$$eval('#analytics-daily tr', els => els.length), 0); assert.doesNotMatch(await page.$eval('body', e => e.textContent), /secret-diagnostic/);
    if (status === 503) assert.match(await page.$eval('#analytics-status', e => e.textContent), /暂不可用/);
    if ([401, 403].includes(status)) assert.equal(await page.$eval('#analytics-login', e => e.hidden), false);
    assert.equal(summaries(requests).length, 2); assert.equal(requests.filter(r => r.path === '/api/account').length, 2);
  });
});
test('dates use server today and reject reversed, future and older than rolling 90 days', async () => {
  await visit({ respond: (path, url) => path.includes('/summary') && url.searchParams.get('startDate') === '2026-09-15' ? { data: { ...report, startDate: '2026-09-15' } } : {} }, async (page, requests) => {
    await state(page, 'ready');
    assert.equal(await page.$eval('#analytics-start', e => e.min), '2026-09-15'); assert.equal(await page.$eval('#analytics-end', e => e.max), '2026-12-13');
    for (const [start, end] of [['2026-12-13', '2026-12-12'], ['2026-12-07', '2026-12-14'], ['2026-09-14', '2026-12-13'], ['', '2026-12-13']]) {
      await setDates(page, start, end); await page.evaluate(() => document.querySelector('#analytics-form').dispatchEvent(new Event('submit', { cancelable: true })));
      assert.equal(summaries(requests).length, 1); assert.match(await page.$eval('#analytics-validation', e => e.textContent), /日期/);
    }
    await setDates(page, '2026-09-15', '2026-12-13'); await page.click('#analytics-apply'); await state(page, 'ready'); assert.equal(summaries(requests).length, 2);
  });
});
test('malformed successful payload is not turned into zeros', async () => {
  await visit({ respond: path => path.includes('/summary') ? { data: { ...report, pv: '12' } } : {} }, async page => { await state(page, 'error'); assert.equal(await page.$eval('#analytics-pv', e => e.textContent), '—'); });
});
test('only a genuine zero report shows zeros and empty dimensions', async () => {
  await visit({ respond: path => path.includes('/summary') ? { data: { ...report, pv: 0, uv: 0, daily: report.daily.map(row => ({ ...row, pv: 0, uv: 0 })), pages: [], sources: [] } } : {} }, async page => {
    await state(page, 'ready'); assert.equal(await page.$eval('#analytics-pv', e => e.textContent), '0'); assert.match(await page.$eval('#analytics-pages', e => e.textContent), /暂无数据/);
  });
});
test('single-flight cancellation aborts and ignores late result; retry rechecks account', async () => {
  let release; const held = new Promise(resolve => { release = resolve; }); let calls = 0;
  try {
    await visit({ respond: async path => { if (path.includes('/summary') && ++calls === 1) await held; return {}; } }, async (page, requests) => {
      await page.waitForFunction(() => window.__fetches.some(c => c.url.includes('/summary')));
      await page.evaluate(() => { document.querySelector('#analytics-refresh').click(); document.querySelector('#analytics-apply').click(); }); assert.equal(summaries(requests).length, 1);
      await page.click('#analytics-cancel'); await state(page, 'cancelled'); release();
      assert.equal(await page.evaluate(() => window.__fetches.find(c => c.url.includes('/summary')).aborted), true);
      assert.equal(await page.$eval('#analytics-content', e => e.hidden), true);
      await page.click('#analytics-refresh'); await state(page, 'ready'); assert.equal(requests.filter(r => r.path === '/api/account').length, 2);
    });
  } finally { release(); }
});
test('real 12 second wall-clock timeout aborts the private report request', async () => {
  let release; const held = new Promise(resolve => { release = resolve; });
  try { await visit({ respond: async path => { if (path.includes('/summary')) await held; return {}; } }, async page => {
    await state(page, 'error', 15000); assert.match(await page.$eval('#analytics-status', e => e.textContent), /超时/);
    assert.equal(await page.evaluate(() => window.__fetches.find(c => c.url.includes('/summary')).aborted), true); assert.equal(await page.$eval('#analytics-content', e => e.hidden), true);
  }); } finally { release(); }
});
test('responsive themes, keyboard, bilingual tables and screenshot evidence', async () => {
  await visit({}, async page => {
    await state(page, 'ready'); await page.focus('#analytics-language'); await page.keyboard.press('Enter'); assert.equal(await page.$eval('h1', e => e.textContent), 'Private analytics');
    await page.focus('#analytics-theme'); await page.keyboard.press('Enter'); assert.equal(await page.$eval('html', e => e.dataset.theme), 'dark');
    assert.match(await page.$eval('#analytics-sources', e => e.textContent), /Direct/);
    for (const width of [1600, 1280, 390, 320]) for (const mode of ['light', 'dark']) {
      await page.setViewport({ width, height: 1000 }); await page.evaluate(mode => { document.documentElement.dataset.theme = mode; }, mode);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}/${mode}`);
      assert.equal(await page.$eval('#analytics-start', e => e.getBoundingClientRect().width <= innerWidth - 32), true);
      await page.screenshot({ path: `/tmp/cal-analytics-${width}-${mode}.png`, fullPage: true });
    }
    await page.focus('#analytics-apply'); await page.keyboard.press('Enter'); await state(page, 'ready');
  });
});
