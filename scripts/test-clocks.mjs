import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function testClocks(browser, base) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.emulateTimezone('Asia/Shanghai');
  await page.evaluateOnNewDocument(() => {
    const OriginalDate = Date;
    window.clockInstant = '2026-11-24T16:00:00Z';
    window.Date = class extends OriginalDate {
      constructor(...args) { super(...(args.length ? args : [window.clockInstant])); }
      static now() { return new OriginalDate(window.clockInstant).getTime(); }
    };
  });
  await page.setRequestInterception(true);
  page.on('request', request => new URL(request.url()).origin === base.origin ? request.continue() : request.abort());
  const zones = () => page.$$eval('#regionClocks [data-clock-zone]', els => els.map(el => el.dataset.clockZone));
  const open = async () => {
    if (!await page.$eval('#clockPicker', el => el.open)) await page.click('#clockTrigger');
  };
  const toggle = async zone => { await open(); await page.click(`#clockPicker [data-zone="${zone}"]`); };
  try {
    await page.goto(base.origin, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#regionClocks [data-clock-zone]');
    assert.deepEqual(await zones(), ['CN']);
    await page.waitForSelector('#calGrid .day');
    await page.setViewport({ width: 390, height: 1000 });
    if (process.env.CAL_CLOCK_SCREENSHOTS) await page.screenshot({ path: join(process.env.CAL_CLOCK_SCREENSHOTS, 'clock-default-390.png') });
    await page.evaluate(() => { window.clockInstant = '2026-11-24T16:01:00Z'; document.dispatchEvent(new Event('visibilitychange')); });
    assert.equal(await page.$eval('[data-clock-zone="CN"] time', el => el.textContent), '00:01');
    await page.evaluate(() => { window.clockInstant = '2026-11-24T16:00:00Z'; document.dispatchEvent(new Event('visibilitychange')); });
    await page.focus('#clockTrigger');
    await page.keyboard.press('Enter');
    assert.equal(await page.$eval('#clockPicker', el => el.open), true);
    await toggle('US');
    await toggle('IN');
    assert.equal(await page.$eval('#clockPicker', el => el.open), true, 'multi-select stays open');
    assert.deepEqual(await zones(), ['CN', 'US', 'IN']);
    assert.match(await page.$eval('[data-clock-zone="CN"]', el => el.textContent), /00:00.*2026-11-25.*周三/);
    assert.match(await page.$eval('[data-clock-zone="US"]', el => el.textContent), /11:00.*2026-11-24.*周二.*−13/);
    assert.match(await page.$eval('[data-clock-zone="IN"]', el => el.textContent), /21:30.*−2\.5/);
    assert.equal(await page.$eval('#regionLabel', el => el.textContent), '中国大陆');
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('#clockPicker', el => el.open), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'clockTrigger');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-clock-zone="IN"]');
    assert.deepEqual(await zones(), ['CN', 'US', 'IN']);
    await page.click('#regionTrigger');
    await page.click('[data-region="JP"]');
    await page.waitForSelector('[data-clock-zone="JP"]');
    assert.deepEqual(await zones(), ['JP', 'US', 'IN']);
    assert.equal(await page.$eval('#holidayRegion', el => el.open), false, 'holiday picker stays single-select');
    await page.click('#languageToggle');
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    assert.match(await page.$eval('[data-clock-zone="JP"]', el => el.textContent), /Tokyo.*Wed/);
    assert.match(await page.$eval('[data-clock-zone="US"]', el => el.title), /Compared with Tokyo/);
    await toggle('auto');
    await toggle('IN');
    await toggle('US');
    assert.deepEqual(await zones(), ['US'], 'cannot remove the last selected clock');
    await toggle('auto');
    await toggle('IN');
    await toggle('UTC');
    for (const width of [1600, 1280, 390, 320]) {
      await page.setViewport({ width, height: 1000 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        await open();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `overflow ${width}/${theme}`);
        assert.equal(await page.$eval('.clock-menu', el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }), true);
        await page.keyboard.press('Escape');
        assert.equal(await page.$$eval('#regionClocks [data-clock-zone]', els => els.every(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth; })), true);
        await page.waitForFunction(() => document.getAnimations().length === 0);
        assert.equal(await page.$eval('.topbar', (el, width) => el.getBoundingClientRect().height <= (width >= 1280 ? 180 : 400), width), true, 'clocks must not squeeze header controls into a tall column');
        if (process.env.CAL_CLOCK_SCREENSHOTS) await page.screenshot({ path: join(process.env.CAL_CLOCK_SCREENSHOTS, `clocks-${width}-${theme}.png`) });
      }
    }
    await open();
    const unselected = await page.$$eval('#clockPicker [data-zone][aria-pressed="false"]', els => els.map(el => el.dataset.zone));
    for (const zone of unselected) await toggle(zone);
    assert.equal((await zones()).length, 14, 'all cities are available without duplicate auto-follow clock');
    await page.setViewport({ width: 320, height: 1000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'all cities still wrap');
    await page.keyboard.press('Escape');
    await open();
    await page.click('.topbar h1');
    assert.equal(await page.$eval('#clockPicker', el => el.open), false, 'outside click closes');
    await page.evaluate(() => { localStorage.setItem('cal:clock-zone', 'US_WEST'); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-clock-zone="US_WEST"]');
    assert.deepEqual(await zones(), ['US_WEST'], 'old single preference survives');
    await toggle('UTC');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('cal:clock-zone'))), ['US_WEST', 'UTC']);
    await page.evaluate(() => { localStorage.setItem('cal:clock-zone', '{broken'); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-clock-zone="JP"]');
    assert.deepEqual(await zones(), ['JP']);
    await page.evaluateOnNewDocument(() => { Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } }); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-clock-zone="CN"]');
    await toggle('US');
    assert.deepEqual(await zones(), ['CN', 'US'], 'blocked storage does not disable selection');
    assert.deepEqual(errors, []);
    console.log('✓ multi-clock browser flow: selection, dates, language, region isolation, persistence, old preference, blocked storage, responsive themes and keyboard');
  } finally { await context.close(); }
}
