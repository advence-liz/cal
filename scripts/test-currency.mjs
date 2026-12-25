import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function testCurrency(browser, base) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const errors = [];
  let failAll = false;
  let publicationDate = '2026-12-09';
  page.on('pageerror', error => errors.push(error.message));
  await page.emulateTimezone('Asia/Shanghai');
  await page.evaluateOnNewDocument(() => {
    window.__now = Date.parse('2026-12-09T12:00:00Z');
    Date.now = () => window.__now;
    const originalSetTimeout = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => {
      if (ms === 15 * 60 * 1000) window.__fxPoll = fn;
      return originalSetTimeout.call(window, fn, ms, ...args);
    };
  });
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    const json = body => request.respond({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (url.pathname.endsWith('/account-config.json')) return json({ origin: null });
    if (['latest.currency-api.pages.dev', 'cdn.jsdelivr.net'].includes(url.hostname) && url.pathname.endsWith('/v1/currencies/usd.json')) {
      if (failAll) return request.abort();
      return json({ date: publicationDate, usd: { usd: 1, cny: 7, cnh: 7.01, eur: 0.5, jpy: 150, gbp: 0.8, sgd: 1.3, inr: 80, btc: 0.0001 } });
    }
    if (url.origin !== base.origin) return request.abort();
    return request.continue();
  });
  const format = (value, language = 'zh-CN') => new Intl.NumberFormat(language, { minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(value);
  const setAmount = value => page.$eval('#fxAmount', (input, text) => {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
  const openClock = async () => {
    if (!await page.$eval('#clockPicker', el => el.open)) await page.click('#clockTrigger');
  };
  try {
    await page.emulateTimezone('Asia/Shanghai');
    await page.goto(base.origin, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#currencyCard');
    await page.waitForFunction(() => document.querySelector('#fxResult')?.textContent !== '—');
    assert.match(await page.$eval('#fxScope', el => el.textContent), /时钟时区.*CNY/);
    assert.equal(await page.$eval('#fxFrom', el => el.value), 'CNY');
    assert.equal(await page.$eval('#fxTo', el => el.value), 'USD');
    assert.equal(await page.$eval('#fxFrom option[value="CNY"]', el => el.parentElement.label), '时钟时区货币');
    assert.equal(await page.$eval('#fxResult', el => el.textContent), `${format(1 / 7)} USD`);
    assert.match(await page.$eval('#fxRate', el => el.textContent), /1 CNY = 0\.142857 USD · 1 USD = 7\.00 CNY/);
    assert.match(await page.$eval('#fxStatus', el => el.textContent), /日频参考/);
    assert.match(await page.$eval('#fxDate', el => el.textContent), /数据发布日期 \(UTC\)：2026-12-09/);

    await setAmount('7');
    assert.equal(await page.$eval('#fxResult', el => el.textContent), '1.00 USD');
    await page.click('#fxSwap');
    assert.equal(await page.$eval('#fxFrom', el => el.value), 'USD');
    assert.equal(await page.$eval('#fxTo', el => el.value), 'CNY');
    assert.equal(await page.$eval('#fxResult', el => el.textContent), '49.00 CNY');
    await page.select('#fxFrom', 'CNY');
    await page.select('#fxTo', 'EUR');
    assert.equal(await page.$eval('#fxResult', el => el.textContent), '0.50 EUR');
    assert.match(await page.$eval('#fxRate', el => el.textContent), /1 CNY = 0\.071429 EUR/);

    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => document.querySelector('#fxTo').value === 'EUR', { timeout: 1500 });

    await page.click('#regionTrigger');
    await page.click('[data-region="JP"]');
    await page.waitForFunction(() => /JPY/.test(document.querySelector('#fxScope').textContent));
    assert.equal(await page.$eval('#fxFrom', el => el.value), 'JPY');
    assert.equal(await page.$eval('#fxTo', el => el.value), 'USD');
    assert.equal(await page.$eval('#fxResult', el => el.textContent), `${format(7 / 150)} USD`);

    await page.select('#fxTo', 'EUR');
    assert.equal(await page.$eval('#fxResult', el => el.textContent), `${format(7 / 150 * 0.5)} EUR`);
    await openClock();
    await page.click('#clockPicker [data-zone="US"]');
    await page.click('#clockPicker [data-zone="IN"]');
    await page.waitForFunction(() => /INR/.test(document.querySelector('#fxScope').textContent));
    assert.equal(await page.$eval('#fxScope', el => el.textContent), '默认范围跟随时钟时区：JPY、USD、INR（可手动调整）');
    assert.equal(await page.$eval('#fxFrom', el => el.value), 'JPY', 'changing the clock zone range resets the manual pair to the default');
    assert.equal(await page.$eval('#fxTo', el => el.value), 'USD');
    assert.equal(await page.$eval('#fxResult', el => el.textContent), `${format(7 / 150)} USD`);
    await page.keyboard.press('Escape');

    await page.click('#languageToggle');
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    await page.waitForFunction(() => document.querySelector('#fxScope').textContent.startsWith('Default range'));
    assert.equal(await page.$eval('#currencyCard h3', el => el.textContent), 'Currency converter');
    assert.match(await page.$eval('#fxScope', el => el.textContent), /JPY, USD, INR/);
    assert.match(await page.$eval('#fxFrom option[value="JPY"]', el => el.textContent), /Japanese yen/);
    assert.match(await page.$eval('#fxStatus', el => el.textContent), /daily reference/);
    assert.equal(await page.$eval('#fxResult', el => el.textContent), `${format(7 / 150, 'en')} USD`);
    assert.equal(await page.$eval('#fxSwap', el => el.getAttribute('aria-label')), 'Swap currencies');
    assert.match(await page.$eval('#fxSwap', el => el.textContent), /Swap/);

    for (const invalid of ['-1', '']) {
      await setAmount(invalid);
      assert.equal(await page.$eval('#fxResult', el => el.textContent), '—');
      assert.match(await page.$eval('#fxStatus', el => el.textContent), /valid amount/);
      assert.equal(await page.$eval('#fxAmount', el => el.getAttribute('aria-invalid')), 'true');
      assert.equal(await page.$eval('#fxStatus', el => el.dataset.kind), 'error');
    }
    await setAmount('0');
    assert.equal(await page.$eval('#fxResult', el => el.textContent), '0.00 USD');
    await setAmount('7');
    assert.equal(await page.$eval('#fxAmount', el => el.getAttribute('aria-invalid')), 'false');
    assert.equal(await page.$eval('#fxStatus', el => el.dataset.kind), 'ready');

    await page.evaluate(() => {
      window.__now = Date.parse('2026-12-10T00:00:01Z');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => /latest published snapshot/.test(document.querySelector('#fxStatus').textContent));
    assert.match(await page.$eval('#fxDate', el => el.textContent), /2026-12-09/);
    assert.equal(await page.$eval('#fxResult', el => el.textContent), `${format(7 / 150, 'en')} USD`);
    assert.equal(await page.evaluate(() => typeof window.__fxPoll), 'function', 'an older publication schedules a poll for the next snapshot');
    publicationDate = '2026-12-10';
    await page.evaluate(() => window.__fxPoll());
    await page.waitForFunction(() => document.querySelector('#fxDate').textContent.includes('2026-12-10'));
    await page.waitForFunction(() => document.querySelector('#fxResult').textContent !== '—');
    assert.doesNotMatch(await page.$eval('#fxStatus', el => el.textContent), /latest published snapshot/);

    await page.evaluate(() => {
      window.__now = Date.parse('2026-12-12T00:00:01Z');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => /over 48 hours old/.test(document.querySelector('#fxStatus').textContent));
    assert.equal(await page.$eval('#fxResult', el => el.textContent), '—');
    publicationDate = '2026-12-12';
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => document.querySelector('#fxDate').textContent.includes('2026-12-12'));
    await page.waitForFunction(() => document.querySelector('#fxResult').textContent !== '—');

    await page.setOfflineMode(true);
    await page.waitForFunction(() => /Offline/.test(document.querySelector('#fxStatus').textContent));
    assert.equal(await page.$eval('#fxResult', el => el.textContent), '—');
    await page.setOfflineMode(false);
    await page.waitForFunction(() => document.querySelector('#fxResult').textContent !== '—');

    publicationDate = '2026-12-09';
    failAll = true;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /update failed/.test(document.querySelector('#fxStatus')?.textContent ?? ''));
    assert.equal(await page.$eval('#fxResult', el => el.textContent), '—');
    failAll = false;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => document.querySelector('#fxResult').textContent !== '—');

    for (const width of [1600, 1280, 390, 320]) {
      await page.setViewport({ width, height: 1000 });
      const minHeight = width <= 820 ? 44 : 40;
      for (const selector of ['#fxAmount', '#fxFrom', '#fxTo', '#fxSwap']) {
        assert.ok(await page.$eval(selector, (el, min) => el.getBoundingClientRect().height >= min, minHeight), `${selector} touch target at ${width}`);
      }
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('input, select, textarea')]
        .filter(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
        .map(el => ({ id: el.id || el.name, fontSize: parseFloat(getComputedStyle(el).fontSize) }))
        .filter(item => item.fontSize < 16)), [], `iOS keeps 16px form controls to avoid focus zoom at ${width}`);
      for (const theme of ['light', 'dark']) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `overflow ${width}/${theme}`);
        assert.ok(await page.$eval('#currencyCard', el => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
        }), `currency card must stay within the viewport at ${width}/${theme}`);
        if (process.env.CAL_FX_SCREENSHOTS) await page.screenshot({ path: join(process.env.CAL_FX_SCREENSHOTS, `currency-${width}-${theme}.png`), fullPage: true });
      }
    }
    assert.deepEqual(errors, []);
    console.log('✓ currency converter — clock-timezone default range, conversion, swap, manual edit, region/clock reset, bilingual, rollover, offline and failure recovery, responsive themes');
  } finally {
    await context.close();
  }
}
