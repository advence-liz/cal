import assert from 'node:assert/strict';

export async function testFriendLinks(browser, base) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  try {
    await page.setRequestInterception(true);
    page.on('request', request => new URL(request.url()).origin === base.origin ? request.continue() : request.abort());
    await page.goto(new URL('index.html', base).href, { waitUntil: 'domcontentloaded' });
    const selector = '.foot a[href="https://flight-crawler-frontend.onrender.com/#/destination"]';
    assert.ok(await page.$(selector), 'Footer must contain the flight analysis friend link');
    assert.equal(await page.$eval(selector, el => el.textContent), '海航随心分分析工具');
    assert.equal(await page.$eval(selector, el => el.target), '_blank');
    assert.ok(await page.$eval(selector, el => el.relList.contains('noopener') && el.relList.contains('noreferrer')));
    await page.click('#languageToggle');
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    assert.equal(await page.$eval('.friend-links [data-i18n="friendLinks"]', el => el.textContent), 'Friend links:');
    assert.equal(await page.$eval(selector, el => el.textContent), 'Hainan Airlines Suixinfen analysis tool');
    for (const width of [1600, 1280, 390]) {
      await page.setViewport({ width, height: 1000 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Page must not overflow at ${width}px`);
    }
    console.log('✓ friend links: destination, label, safe new tab, language toggle and responsive layout');
  } finally {
    await context.close();
  }
}
