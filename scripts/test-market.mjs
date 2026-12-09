import assert from 'node:assert/strict';

function quoteRow(code, price, previous, date = '20261209113000') {
  const f = Array(34).fill('0'); f[2] = code; f[3] = String(price); f[4] = String(previous); f[30] = date; f[32] = ((price - previous) / previous * 100).toFixed(2); return f.join('~');
}
const fixture = [
  ['us.IXIC', quoteRow('.IXIC', 24026.1, 23826.04, '2026-12-08 17:15:59')],
  ['us.INX', quoteRow('.INX', 7257.08, 7222.54, '2026-12-08 16:27:48')],
  ['sh000001', quoteRow('000001', 3618.89, 3639.59)],
  ['hkHSI', quoteRow('HSI', 22350.26, 22552.78, '2026/12/09 11:27:02')],
  ['hf_XAU','3774.33,0.42,0,0,0,0,11:41:00,3758.66,0,0,0,0,2026-12-09,Gold'],
  ['hf_XAG','45.28,0.47,0,0,0,0,11:41:00,45.07,0,0,0,0,2026-12-09,Silver'],
  ['hf_CL','82.34,0.07,0,0,0,0,11:41:00,82.29,0,0,0,0,2026-12-09,WTI'],
  ['whEURUSD','310~EURUSD~EURUSD~1.0863~0~20261209114143~1.0859~0~0~0~0~0~0.0004~0.04'],
].map(([code, data]) => `v_${code}="${data}";`).join('\n');

export async function testMarket(browser, base) {
  const page = await browser.newPage();
  let failQuotes = false;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = new URL(request.url());
      const json = body => request.respond({ contentType:'application/json', headers:{'Access-Control-Allow-Origin':'*'}, body:JSON.stringify(body) });
      if (url.hostname === 'qt.gtimg.cn') return failQuotes ? request.abort() : request.respond({ contentType:'text/plain', headers:{'Access-Control-Allow-Origin':'*'}, body:fixture });
      if (url.hostname === 'push2.eastmoney.com') return failQuotes ? request.abort() : json({data:{f43:66762,f60:66752,f59:4,f58:'美元兑离岸人民币',f86:1796787354,f170:1}});
      if (url.hostname === 'push2his.eastmoney.com') return json({rc:0,data:{code:'USDCNH',market:133,klines:['2026-12-07,6.7,6.68,6.8,6.6,0','2026-12-08,6.68,6.676,6.7,6.6,0']}});
      if (url.hostname === 'web.ifzq.gtimg.cn') {
        const code = url.searchParams.get('param').split(',')[0];
        const closes = code === 'whEURUSD' ? ['1.0859','1.0863'] : ['11','12'];
        return json({code:0,data:{[code]:{day:[['2026-12-07','10',closes[0],'12','9'],['2026-12-08','11',closes[1],'13','10']]}}});
      }
      if (url.hostname === 'www.tradingview-widget.com') return request.respond({ contentType:'text/html', body:'<p>Reference chart test fixture</p>' });
      if (url.origin !== base.origin) return request.abort();
      return request.continue();
    });
    await page.setViewport({width:390,height:844});
    await page.goto(base.origin, {waitUntil:'domcontentloaded'});
    const link = '.tools > .market-card:first-child a[href="market.html"]';
    assert.equal((await page.$$(link)).length, 1);
    assert.equal((await page.$$('.tools > .market-card + .tool-card #countForm')).length, 1);
    assert.equal((await page.$$('.tools > .market-card + .tool-card + .tool-card #addForm')).length, 1);
    assert.equal((await page.$$('#statusBar + main.main')).length, 1);
    await page.$eval(link, el => el.scrollIntoView({block:'center'}));
    await page.waitForFunction(() => document.querySelector('.market-home-row dd')?.textContent === '3,618.89');
    assert.equal((await page.$$('#market-home-quote iframe')).length, 0);
    assert.equal((await page.$$('.market-home-row')).length, 3);
    assert.match(await page.$eval('#market-home-quote', el => el.innerText), /纳斯达克综合指数/);
    await page.click(link);
    await page.waitForFunction(() => document.querySelector('#market-price')?.textContent === '3,618.89');
    const expected = {nasdaq:'24,026.10',shanghai:'3,618.89',sp500:'7,257.08',hangseng:'22,350.26',gold:'3,774.33',silver:'45.28',wti:'82.34','usd-cnh':'6.6762','eur-usd':'1.08630'};
    for (const [id, value] of Object.entries(expected)) {
      await page.click(`#market-watchlist a[href="#${id}"]`);
      await page.waitForFunction(v => document.querySelector('#market-price')?.textContent === v, {}, value);
      assert.equal((await page.$$(`#market-watchlist a[href="#${id}"][aria-current="true"]`)).length, 1);
      assert.match(await page.$eval('#market-daily', el => el.textContent), id === 'wti' ? /较前结算/ : /较前收盘/);
      if (!['gold','silver','wti'].includes(id)) await page.waitForSelector('#market-chart svg');
      if (id === 'eur-usd') assert.match(await page.$eval('.market-axis', el => el.textContent), /1\.0859/);
      if (id === 'wti') assert.match(await page.$eval('#market-active', el => el.textContent), /期货/);
    }
    await page.click('#market-watchlist a[href="#nasdaq"]');
    await page.waitForFunction(() => document.querySelector('#market-chart svg')?.getAttribute('aria-label') === '纳斯达克综合指数 日线走势');
    assert.equal((await page.$$('#market-chart iframe')).length, 0);
    await page.$eval('.market-history-hit', el => el.focus());
    assert.match(await page.$eval('.market-chart-tooltip', el => el.textContent), /2026-12-07/);
    await page.click('#market-language');
    await page.waitForFunction(() => document.querySelector('#market-active').textContent === 'Nasdaq Composite');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.evaluate(() => {
      window.originalTimeout = window.setTimeout;
      window.originalNow = Date.now;
      window.setTimeout = (fn, ms, ...args) => window.originalTimeout(fn, ms === 60000 ? 1000 : ms, ...args);
    });
    await page.click('#market-refresh');
    await page.waitForSelector('#market-refresh:not(:disabled)');
    await page.waitForSelector('#market-chart svg');
    const revalidated = page.waitForRequest(request => request.url().includes('web.ifzq.gtimg.cn'), {timeout:5000});
    await page.evaluate(() => { Date.now = () => window.originalNow() + 300001; });
    await revalidated;
    await page.waitForSelector('#market-chart svg');
    await page.evaluate(() => { Date.now = window.originalNow; window.setTimeout = window.originalTimeout; });
    failQuotes = true;
    await page.click('#market-refresh');
    await page.waitForFunction(() => document.querySelector('#market-quote-status').textContent.includes('Update failed'));
    assert.equal(await page.$eval('#market-price', el => el.textContent), '24,026.10');
    await page.setOfflineMode(true);
    await page.waitForFunction(() => document.querySelector('#market-quote-status').textContent.includes('Offline'));
    assert.deepEqual(errors, []);
    console.log('✓ market — 9 quote mappings, compact card, calculators, Nasdaq/SPX charts, tooltip, language, stale and offline states');
  } finally { await page.close(); }
}
