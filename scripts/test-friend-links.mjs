import assert from 'node:assert/strict';

export async function testFriendLinks(browser, base) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  try {
    await page.setRequestInterception(true);
    page.on('request', request => new URL(request.url()).origin === base.origin ? request.continue() : request.abort());
    await page.goto(new URL('index.html', base).href, { waitUntil: 'domcontentloaded' });
    const repository = 'a[href="https://github.com/advence-liz/cal"]';
    assert.equal(await page.$$eval(repository, els => els.length), 1, 'Home must contain exactly one project repository entry');
    assert.equal(await page.$('header .repository-link'), null, 'Remove the duplicate header entry');
    assert.equal(await page.$(`.foot ${repository}`), null, 'Remove the duplicate footer entry');
    assert.ok(await page.$(`.friend-feature ${repository}`), 'Keep the unique Star entry in the compact strip');
    assert.ok(await page.$eval(repository, el => el.target === '_blank' && el.relList.contains('noopener') && el.relList.contains('noreferrer')));
    const featured = '.friend-feature a[href="https://flight-crawler-frontend.onrender.com/#/destination"]';
    assert.ok(await page.$(featured), 'Keep the flight friend link above the calendar');
    assert.ok(await page.$eval(featured, el => el.target === '_blank' && el.relList.contains('noopener') && el.relList.contains('noreferrer')));
    const footer = '.foot a[href="https://flight-crawler-frontend.onrender.com/#/destination"]';
    assert.ok(await page.$(footer));
    for (const language of ['zh-CN', 'en']) {
      if (language === 'en') {
        await page.click('#languageToggle');
        await page.waitForFunction(() => document.documentElement.lang === 'en');
      }
      assert.equal(await page.$eval(featured, el => el.textContent.trim()), language === 'en' ? 'Hainan Airlines Suixinfen analysis tool' : '海航随心分分析工具');
      assert.equal(await page.$eval('.friend-feature [data-i18n="githubStar"]', el => el.textContent), language === 'en' ? 'Star on GitHub' : 'GitHub · 点个 Star');
      for (const width of [1600, 1280, 821, 390, 320]) {
        await page.setViewport({ width, height: 1000 });
        for (const theme of ['light', 'dark']) {
          await page.evaluate(value => { document.documentElement.dataset.theme = value; scrollTo(0, 0); }, theme);
          assert.ok(await page.$eval('.friend-feature', (el, viewportWidth) => {
            const style = getComputedStyle(el), rect = el.getBoundingClientRect();
            return style.backgroundColor === 'rgba(0, 0, 0, 0)' && parseFloat(style.borderTopWidth) === 0 && parseFloat(style.borderLeftWidth) === 0 && parseFloat(style.paddingTop) === 0 && parseFloat(style.paddingBottom) === 0 && rect.height <= (viewportWidth > 820 ? 44 : 64);
          }, width), `Strip must be transparent, borderless and compact at ${width}/${theme}/${language}`);
          assert.ok(await page.$eval(repository, el => {
            const rect = el.getBoundingClientRect(), flight = document.querySelector('.friend-feature a').getBoundingClientRect();
            return rect.width > 0 && rect.height >= 44 && rect.left >= flight.right && rect.right <= innerWidth && rect.top === flight.top && rect.bottom < innerHeight;
          }), `Unique Star link must remain visible beside flight link at ${width}/${theme}/${language}`);
          assert.ok(await page.$eval(featured, el => {
            const rect = el.getBoundingClientRect(), calendar = document.querySelector('.cal-panel').getBoundingClientRect();
            return rect.top >= 0 && rect.bottom <= calendar.top && rect.bottom < innerHeight && rect.height >= 44;
          }), `Friend link must stay above calendar at ${width}/${theme}/${language}`);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `No overflow at ${width}/${theme}/${language}`);
        }
      }
    }
    console.log('✓ compact friend strip: one repository entry, no card chrome, both languages/themes, visible mobile Star and safe links');
  } finally {
    await context.close();
  }
}
