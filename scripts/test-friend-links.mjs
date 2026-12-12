import assert from 'node:assert/strict';

export async function testFriendLinks(browser, base) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  try {
    await page.setRequestInterception(true);
    page.on('request', request => new URL(request.url()).origin === base.origin ? request.continue() : request.abort());
    await page.goto(new URL('index.html', base).href, { waitUntil: 'domcontentloaded' });
    const starLinks = 'a[href="https://github.com/advence-liz/cal"] [data-i18n^="githubStar"]';
    assert.equal(await page.$$(starLinks).then(els => els.length), 2, 'Header and footer must both invite visitors to star the project');
    assert.deepEqual(await page.$$eval(starLinks, els => els.map(el => el.textContent)), ['GitHub · 点个 Star', 'GitHub · 点个 Star']);
    assert.equal(await page.$eval('.repository-link', el => el.textContent), 'GitHub', 'Keep the original header label and width');
    assert.ok(await page.$('.friend-feature__star'), 'Place the desktop star prompt in the friend strip’s unused space');
    const featured = '.friend-feature a[href="https://flight-crawler-frontend.onrender.com/#/destination"]';
    assert.ok(await page.$(featured), 'Friend link must have a prominent entry above the calendar');
    assert.equal(await page.$eval(featured, el => el.textContent.trim()), '海航随心分分析工具');
    assert.ok(await page.$eval(featured, el => el.target === '_blank' && el.relList.contains('noopener') && el.relList.contains('noreferrer')));
    const selector = '.foot a[href="https://flight-crawler-frontend.onrender.com/#/destination"]';
    assert.ok(await page.$(selector), 'Footer must contain the flight analysis friend link');
    assert.equal(await page.$eval(selector, el => el.textContent), '海航随心分分析工具');
    assert.equal(await page.$eval(selector, el => el.target), '_blank');
    assert.ok(await page.$eval(selector, el => el.relList.contains('noopener') && el.relList.contains('noreferrer')));
    await page.click('#languageToggle');
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    assert.deepEqual(await page.$$eval(starLinks, els => els.map(el => el.textContent)), ['Star on GitHub', 'Star on GitHub']);
    assert.equal(await page.$eval('.repository-link', el => el.textContent), 'GitHub');
    assert.equal(await page.$eval('.friend-links [data-i18n="friendLinks"]', el => el.textContent), 'Friend links:');
    assert.equal(await page.$eval(selector, el => el.textContent), 'Hainan Airlines Suixinfen analysis tool');
    for (const width of [1600, 1280, 390]) {
      await page.setViewport({ width, height: 1000 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; scrollTo(0, 0); }, theme);
        assert.ok(await page.$eval(featured, el => {
          const rect = el.getBoundingClientRect();
          const calendar = document.querySelector('.cal-panel').getBoundingClientRect();
          return rect.top >= 0 && rect.bottom < innerHeight && rect.bottom <= calendar.top && rect.height >= 44;
        }), `Friend link must be above the calendar, in the first screen and touch-friendly at ${width}px/${theme}`);
        assert.equal(await page.$eval(featured, el => el.textContent.trim()), 'Hainan Airlines Suixinfen analysis tool');
        assert.ok(await page.$eval('.friend-feature__star', (el, viewportWidth) => {
          const rect = el.getBoundingClientRect();
          if (viewportWidth <= 820) return getComputedStyle(el).display === 'none';
          const flight = document.querySelector('.friend-feature a').getBoundingClientRect();
          const strip = el.parentElement.getBoundingClientRect();
          return rect.left > flight.right && rect.top === flight.top && strip.height <= 64;
        }, width), `Use desktop whitespace without adding a row; hide on mobile at ${width}px/${theme}`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Page must not overflow at ${width}px/${theme}`);
      }
    }
    console.log('✓ friend links: destination, label, safe new tab, language toggle and responsive layout');
  } finally {
    await context.close();
  }
}
