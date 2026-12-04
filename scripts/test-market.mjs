import assert from 'node:assert/strict';

export async function testMarket(browser, base) {
  const page = await browser.newPage();
  try {
    await page.setRequestInterception(true);
    page.on('request', request => {
      const origin = new URL(request.url()).origin;
      if (origin === 'https://www.tradingview-widget.com') return request.respond({ contentType: 'text/html', body: '<p>Test widget</p>' });
      if (origin !== base.origin) return request.abort();
      return request.continue();
    });
    await page.setViewport({ width: 390, height: 844 });
    await page.goto(base.origin, { waitUntil: 'domcontentloaded' });
    const links = '#market-shortcuts a';
    assert.deepEqual(await page.$$eval(links, nodes => nodes.map(a => a.hash)), ['#nasdaq', '#shanghai', '#gold', '']);
    assert.equal((await page.$$('iframe')).length, 0);
    await page.setViewport({ width: 320, height: 844 });
    const compact = await page.$eval('#market-shortcuts', nav => ({
      height: nav.offsetHeight,
      rows: new Set([...nav.querySelectorAll('a')].map(a => a.offsetTop)).size,
      fits: nav.scrollWidth <= nav.clientWidth,
    }));
    assert.ok(compact.height <= 48 && compact.rows === 1 && compact.fits, JSON.stringify(compact));
    await page.setViewport({ width: 390, height: 844 });
    await page.click(`${links}[href$="#gold"]`);
    await page.waitForFunction(() => document.querySelector('#market-symbol')?.textContent === 'OANDA:XAUUSD');
    assert.equal(new URL(page.url()).hash, '#gold');
    await page.click('#market-watchlist a[href="#shanghai"]');
    await page.waitForSelector('#market-watchlist a[href="#shanghai"][aria-current="true"]');
    assert.match(await page.$eval('#market-source', a => a.href), /SSE-000001\/$/);
    await page.click('#market-language');
    await page.waitForFunction(() => document.querySelector('#market-active')?.textContent === 'Shanghai Composite');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.click('#market-watchlist a[href="#nasdaq"]');
    await page.waitForSelector('#market-license:not([hidden])');
    assert.match(await page.$eval('#market-source', a => a.href), /NASDAQ-IXIC\/$/);
    assert.equal((await page.$$('#market-chart iframe')).length, 0);
    await page.click('#market-watchlist a[href="#shanghai"]');
    await page.waitForSelector('#market-chart iframe');
    await page.setOfflineMode(true);
    await page.waitForSelector('.market-offline-note', { visible: true });
    assert.equal((await page.$$('#market-chart iframe')).length, 0);
    console.log('✓ market — default symbols, deep link, instrument switch, language, mobile width, offline fallback');
  } finally {
    await page.close();
  }
}
