import assert from 'node:assert/strict';

export async function testFriendLinks(browser, base) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  try {
    await page.setRequestInterception(true);
    page.on('request', request => new URL(request.url()).origin === base.origin ? request.continue() : request.abort());
    await page.goto(new URL('index.html', base).href, { waitUntil: 'domcontentloaded' });
    assert.equal(await page.$('.main .friend-feature'), null, 'No promotional strip may occupy the main layout');
    const repository = 'a[href="https://github.com/advence-liz/cal"]';
    const flight = 'a[href="https://flight-crawler-frontend.onrender.com/#/destination"]';
    for (const selector of [repository, flight]) {
      assert.equal(await page.$$eval(selector, els => els.length), 1, 'Keep exactly one entry for each link');
      assert.ok(await page.$(`.foot ${selector}`), 'Links belong in the footer');
      assert.ok(await page.$eval(selector, el => el.target === '_blank' && el.relList.contains('noopener') && el.relList.contains('noreferrer')));
    }
    for (const language of ['zh-CN', 'en']) {
      if (language === 'en') {
        await page.click('#languageToggle');
        await page.waitForFunction(() => document.documentElement.lang === 'en');
      }
      assert.equal(await page.$eval(flight, el => el.textContent.trim()), language === 'en' ? 'Hainan Airlines Suixinfen analysis tool' : '海航随心分分析工具');
      assert.equal(await page.$eval('.foot [data-i18n="githubStar"]', el => el.textContent), language === 'en' ? 'Star on GitHub' : 'GitHub · 点个 Star');
      for (const width of [1600, 1280, 821, 390, 320]) {
        await page.setViewport({ width, height: 1000 });
        for (const theme of ['light', 'dark']) {
          await page.evaluate(value => { document.documentElement.dataset.theme = value; scrollTo(0, 0); }, theme);
          assert.ok(await page.evaluate(() => {
            const main = document.querySelector('.main'), calendar = document.querySelector('.cal-panel');
            const mainRect = main.getBoundingClientRect(), calendarRect = calendar.getBoundingClientRect();
            const footer = document.querySelector('.foot').getBoundingClientRect();
            return calendarRect.top <= mainRect.top + 25 && footer.top >= mainRect.bottom && !getComputedStyle(main).gridTemplateAreas.includes('friends');
          }), `Original main layout must start directly with calendar at ${width}/${theme}/${language}`);
          for (const selector of [repository, flight]) assert.ok(await page.$eval(selector, el => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth;
          }), `Footer link remains touch-friendly at ${width}/${theme}/${language}`);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `No overflow at ${width}/${theme}/${language}`);
        }
      }
    }
    console.log('✓ footer links: no first-screen strip, original grid restored, one entry per link, safe tabs and responsive bilingual themes');
  } finally {
    await context.close();
  }
}
