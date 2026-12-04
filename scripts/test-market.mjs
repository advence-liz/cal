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
    const link = '.tools > .market-card:first-child a[href="market.html"]';
    assert.equal((await page.$$(link)).length, 1);
    assert.equal((await page.$$('.tools > .market-card + .tool-card #countForm')).length, 1);
    assert.equal((await page.$$('.tools > .market-card + .tool-card + .tool-card #addForm')).length, 1);
    assert.ok(await page.$eval('.tools', tools => tools.getBoundingClientRect().top >= document.querySelector('.cal-panel').getBoundingClientRect().bottom));
    assert.equal((await page.$$('a[href^="market.html"]')).length, 1);
    assert.equal((await page.$$('#statusBar + main.main')).length, 1);
    assert.equal((await page.$$('iframe:not(#market-home-quote iframe)')).length, 0);
    await page.$eval(link, el => el.scrollIntoView({ block: 'center' }));
    await page.waitForSelector('#market-home-quote iframe');
    const quote = await page.$eval('#market-home-quote iframe', frame => JSON.parse(decodeURIComponent(new URL(frame.src).hash.slice(1))));
    assert.equal(quote.symbol, 'SSE:000001');
    assert.match(await page.$eval('#market-home-quote iframe', frame => frame.src), /\/single-quote\//);
    await page.click(link);
    await page.waitForSelector('#market-watchlist a[href="#gold"]');
    await page.click('#market-watchlist a[href="#gold"]');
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
