import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import puppeteer from 'puppeteer';
import { buildMinitool } from './build-minitool.mjs';

let directory, server, browser, origin;
const contentTypes = { 'index.html': 'text/html', 'app.js': 'text/javascript', 'lunar.js': 'text/javascript', 'styles.css': 'text/css', 'icon.svg': 'image/svg+xml', 'license.json': 'application/json' };

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'moyu-minitool-browser-'));
  await buildMinitool(directory);
  server = createServer(async (req, res) => {
    const file = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
    if (!contentTypes[file]) { res.writeHead(404).end(); return; }
    try {
      res.setHeader('Content-Type', contentTypes[file]);
      res.end(await readFile(join(directory, file)));
    } catch { res.writeHead(500).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ args: ['--no-sandbox'] });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function visit(run, { bridge = 'working', zone = 'Asia/Shanghai', width = 390, oldApis = true } = {}) {
  const page = await browser.newPage();
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => requests.push(req.url()));
  await page.setViewport({ width, height: 900 });
  await page.emulateTimezone(zone);
  await page.evaluateOnNewDocument(({ bridge, oldApis }) => {
    const OriginalDate = Date;
    window.Date = class extends OriginalDate {
      constructor(...args) { super(...(args.length ? args : [window.__testNow || '2026-12-10T04:00:00Z'])); }
      static now() { return new OriginalDate(window.__testNow || '2026-12-10T04:00:00Z').getTime(); }
    };
    if (oldApis) {
      delete Object.fromEntries;
      delete Object.hasOwn;
      delete Element.prototype.replaceChildren;
    }
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('Storage unavailable'); } });
    window.fetch = () => { throw new Error('Network unavailable'); };
    window.XMLHttpRequest = class { constructor() { throw new Error('Network unavailable'); } };
    if (bridge !== 'absent') window.xhs = { miniTool: { getWindowInfo: () => bridge === 'rejecting'
      ? Promise.reject(new Error('Bridge unavailable'))
      : Promise.resolve({ safeArea: { top: 24 }, menuButtons: { capsule: { width: 100, height: 32, bottom: 78 } } }) } };
  }, { bridge, oldApis });
  try {
    await page.goto(origin, { waitUntil: 'load' });
    await run(page);
    assert.deepEqual(errors, [], 'no runtime errors with disabled network/storage and legacy APIs');
    assert.deepEqual(requests.filter(url => !url.startsWith(`${origin}/`) && !url.startsWith('data:image/')), [], 'only bundled assets and native inline date-picker icons');
  } finally { await page.close(); }
}

async function fill(page, values) {
  await page.evaluate(values => {
    for (const [id, value] of Object.entries(values)) document.getElementById(id).value = value;
  }, values);
}

const text = (page, selector) => page.$eval(selector, el => el.textContent);

test('offline month renders lunar dates, legal holidays and makeup workdays without modern APIs', async () => {
  await visit(async page => {
    assert.equal(await page.$eval('#calendar', el => el.querySelectorAll('.day').length), 35);
    assert.match(await text(page, '#day-detail'), /2026-12-10/);
    assert.match(await text(page, '#day-detail'), /农历/);
    await fill(page, { month: '2026-01' });
    await page.$eval('#month', el => el.dispatchEvent(new Event('change', { bubbles: true })));
    assert.equal(await page.$eval('[data-date="2026-01-01"]', el => el.classList.contains('day--holiday')), true);
    assert.equal(await page.$eval('[data-date="2026-01-04"]', el => el.classList.contains('day--makeup')), true);
    await page.focus('[data-date="2026-01-04"]');
    await page.keyboard.press('Enter');
    assert.match(await text(page, '#day-detail'), /调休补班/);
    await page.click('#today');
    assert.equal(await page.$eval('#month', el => el.value), '2026-12');
  });
});

test('range calculator includes endpoints, makeup dates and reports invalid or uncovered dates', async () => {
  await visit(async page => {
    await fill(page, { start: '2026-12-10', end: '2026-12-31' });
    await page.click('#range-form button');
    assert.match(await text(page, '#range-result'), /22 天.*16.*工作日/);
    await fill(page, { start: '2026-01-01', end: '2026-01-04' });
    await page.click('#range-form button');
    assert.match(await text(page, '#range-result'), /4 天.*1.*工作日/);
    await fill(page, { start: '2026-12-31', end: '2026-12-10' });
    await page.click('#range-form button');
    assert.match(await text(page, '#range-result'), /起始日期不能晚于结束日期/);
    await fill(page, { start: '', end: '2026-12-10' });
    await page.click('#range-form button');
    assert.match(await text(page, '#range-result'), /有效日期/);
    await fill(page, { start: '2028-01-01', end: '2028-01-31' });
    await page.click('#range-form button');
    assert.match(await text(page, '#range-result'), /仅按周末估算/);
    await fill(page, { start: '1901-01-01', end: '2099-12-31' });
    await page.click('#range-form button');
    assert.match(await text(page, '#range-result'), /最多.*3660/);
  });
});

test('workday shift supports both directions and zero, rejects fractions and out-of-bounds dates', async () => {
  await visit(async page => {
    for (const [offset, expected] of [['5', '2026-12-17'], ['-5', '2026-12-03'], ['0', '2026-12-10']]) {
      await fill(page, { 'shift-start': '2026-12-10', offset });
      await page.click('#shift-form button');
      assert.match(await text(page, '#shift-result'), new RegExp(expected));
    }
    for (const offset of ['1.5', '', '2601']) {
      await fill(page, { offset });
      await page.click('#shift-form button');
      assert.match(await text(page, '#shift-result'), /整数/);
    }
    await fill(page, { 'shift-start': '2099-12-31', offset: '5' });
    await page.click('#shift-form button');
    assert.match(await text(page, '#shift-result'), /1901.*2099/);
    await fill(page, { 'shift-start': '2027-12-31', offset: '5' });
    await page.click('#shift-form button');
    assert.match(await text(page, '#shift-result'), /仅按周末估算/);
  });
});

test('leave plan marks actual leave days and clears without inventing uncovered holidays', async () => {
  await visit(async page => {
    assert.ok(await page.$('#plans .plan'), 'there is a plan for the next published holiday');
    await page.click('#plans .plan button');
    assert.equal(await page.$eval('#month', el => el.value), '2026-12');
    assert.equal(await page.$$eval('.day--leave', els => els.length), 4);
    assert.match(await text(page, '#plan-status'), /请 4 天.*休 9 天/);
    await page.click('#clear-plan');
    assert.equal(await page.$$eval('.day--leave', els => els.length), 0);
    await page.select('#leave-budget', '3');
    await page.click('#plans .plan button');
    assert.ok(await page.$$eval('.day--leave', els => els.length) <= 3);
    await fill(page, { month: '2028-01' });
    await page.$eval('#month', el => el.dispatchEvent(new Event('change', { bubbles: true })));
    assert.match(await text(page, '#month-warning'), /仅按周末估算/);
    await fill(page, { month: '1901-01' });
    await page.$eval('#month', el => el.dispatchEvent(new Event('change', { bubbles: true })));
    assert.equal(await page.$eval('#previous', el => el.disabled), true);
  });
});

test('native safe area uses real capsule geometry, and missing or rejected bridge still works', async () => {
  for (const bridge of ['working', 'absent', 'rejecting']) {
    await visit(async page => {
      const top = await page.$eval('.page', el => parseFloat(getComputedStyle(el).paddingTop));
      assert.equal(top, bridge === 'working' ? 86 : 16);
      assert.ok(await page.$('.day'));
    }, { bridge });
  }
});

test('calendar and workday results remain correct across DST timezones', async () => {
  for (const zone of ['America/New_York', 'Asia/Shanghai']) {
    await visit(async page => {
      await fill(page, { start: '2026-03-01', end: '2026-03-31' });
      await page.click('#range-form button');
      assert.match(await text(page, '#range-result'), /31 天.*22.*工作日/);
    }, { zone });
  }
});

test('civil dates survive a timezone that skipped an entire local day', async () => {
  await visit(async page => {
    await fill(page, { month: '2011-12' });
    await page.$eval('#month', el => el.dispatchEvent(new Event('change', { bubbles: true })));
    const dates = await page.$$eval('.day:not(.day--other-month)', els => els.map(el => el.dataset.date));
    assert.equal(new Set(dates).size, 31);
    await page.click('[data-date="2011-12-30"]');
    assert.match(await text(page, '#day-detail'), /2011-12-30.*星期五/);
    await fill(page, { start: '2011-12-29', end: '2012-01-02' });
    await page.click('#range-form button');
    assert.match(await text(page, '#range-result'), /5 天.*3.*工作日/);
    await fill(page, { 'shift-start': '2011-12-31', offset: '-1' });
    await page.click('#shift-form button');
    assert.match(await text(page, '#shift-result'), /2011-12-30/);
  }, { zone: 'Pacific/Apia' });
});

test('today and visible-page recovery refresh the civil day and leave window without losing a selected date', async () => {
  await visit(async page => {
    await page.evaluate(() => { window.__testNow = '2027-01-01T04:00:00Z'; });
    await page.click('#today');
    assert.match(await text(page, '#day-detail'), /2027-01-01/);
    await page.evaluate(() => {
      window.__testNow = '2027-01-02T04:00:00Z';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.match(await text(page, '#day-detail'), /2027-01-02/);
    await fill(page, { month: '2026-12' });
    await page.$eval('#month', el => el.dispatchEvent(new Event('change', { bubbles: true })));
    await page.evaluate(() => {
      window.__testNow = '2028-01-01T04:00:00Z';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.match(await text(page, '#day-detail'), /2026-12-01/);
    assert.equal(await page.$('#plans .plan'), null);
    assert.match(await text(page, '#plans'), /暂无/);
    await page.click('#today');
    assert.match(await text(page, '#day-detail'), /2028-01-01/);
  });
});

test('system safe areas protect landscape edges when the native bridge is absent or rejects', async () => {
  for (const bridge of ['absent', 'rejecting']) {
    await visit(async page => {
      const client = await page.createCDPSession();
      await client.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 44, left: 44, right: 24, bottom: 21 } });
      assert.deepEqual(await page.$eval('.page', el => {
        const style = getComputedStyle(el);
        return [style.paddingTop, style.paddingLeft, style.paddingRight, style.paddingBottom].map(parseFloat);
      }), [60, 60, 40, 53]);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await client.detach();
    }, { bridge, width: 844 });
  }
});

test('form controls stay at least 16px so iOS does not auto-zoom on focus', async () => {
  await visit(async page => {
    const small = await page.$$eval('input, select, textarea', els => els
      .filter(el => el.getBoundingClientRect().width > 0)
      .map(el => ({ id: el.id, fontSize: parseFloat(getComputedStyle(el).fontSize) }))
      .filter(item => item.fontSize < 16));
    assert.deepEqual(small, [], 'iOS zooms the visual viewport when a focused control is under 16px');
  });
});

test('mobile, tablet and desktop light/dark layouts have no horizontal overflow', async () => {
  for (const width of [320, 390, 768, 1280, 1600]) {
    await visit(async page => {
      await page.waitForSelector('.day');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `overflow at ${width}`);
      const before = await page.$eval('body', el => getComputedStyle(el).backgroundColor);
      await page.click('#theme');
      assert.notEqual(await page.$eval('body', el => getComputedStyle(el).backgroundColor), before);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      if ([390, 1280].includes(width)) await page.screenshot({ path: join(tmpdir(), `moyu-minitool-${width}-dark.png`), fullPage: true });
      await page.click('#theme');
      if ([390, 1280].includes(width)) await page.screenshot({ path: join(tmpdir(), `moyu-minitool-${width}-light.png`), fullPage: true });
    }, { width });
  }
});
