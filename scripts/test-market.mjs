import assert from 'node:assert/strict';
import { INSTRUMENTS } from '../market-data.js';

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
  let failQuotes = false, failOffshore = false, invalidOffshore = false, failPrimary = false, staleOffshore = false;
  let publicationDay = '2026-12-09';
  await page.evaluateOnNewDocument(now => { Date.now = () => now; }, Date.parse('2026-12-09T12:00:00Z'));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = new URL(request.url());
      const json = body => request.respond({ contentType:'application/json', headers:{'Access-Control-Allow-Origin':'*'}, body:JSON.stringify(body) });
      if (url.hostname === 'qt.gtimg.cn') return failQuotes ? request.abort() : request.respond({ contentType:'text/plain', headers:{'Access-Control-Allow-Origin':'*'}, body:fixture });
      if (url.hostname === 'datacenter.eastmoney.com') return failQuotes ? request.abort() : json({success:true,result:{data:[
        {SOLAR_DATE:'2026-12-08 00:00:00',EMG00001306:4.83,EMG00001310:5.01,EMM00166466:1.5461},
        {SOLAR_DATE:'2026-12-07 00:00:00',EMG00001306:4.79,EMG00001310:5.01,EMM00166466:1.5484},
      ]}});
      if (['latest.currency-api.pages.dev', 'cdn.jsdelivr.net'].includes(url.hostname) && url.pathname.endsWith('/v1/currencies/usd.json')) {
        if (failQuotes || failOffshore || (failPrimary && url.hostname === 'latest.currency-api.pages.dev')) return request.abort();
        return json({date:staleOffshore ? '2026-12-07' : publicationDay,usd:{usd:1,cnh:invalidOffshore ? 0 : 6.6762,cny:6.6746}});
      }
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
    assert.equal((await page.$$('.tools > .market-card + .tool-card.currency-card #fxForm')).length, 1);
    assert.equal((await page.$$('.tools > .currency-card + .tool-card #countForm')).length, 1);
    assert.equal((await page.$$('.tools > .currency-card + .tool-card + .tool-card #addForm')).length, 1);
    assert.equal((await page.$$('#statusBar + main.main')).length, 1);
    await page.$eval(link, el => el.scrollIntoView({block:'center'}));
    await page.waitForFunction(() => document.querySelector('.market-home-row dd')?.textContent === '3,618.89');
    await page.$eval('#countForm', form => { form.start.value = '2026-12-09'; form.end.value = '2026-12-10'; });
    await page.click('#countForm button');
    await page.waitForFunction(() => document.querySelector('#countResult strong')?.textContent === '2');
    await page.$eval('#addForm', form => { form.start.value = '2026-12-09'; form.n.value = '-1'; });
    await page.click('#addForm button');
    await page.waitForFunction(() => document.querySelector('#addResult strong')?.textContent === '2026-12-08');
    await page.$eval('#countForm', form => { form.start.value = '2026-12-10'; form.end.value = '2026-12-09'; });
    await page.click('#countForm button');
    await page.waitForSelector('#countResult.error');
    assert.equal((await page.$$('#market-home-quote iframe')).length, 0);
    assert.equal((await page.$$('.market-home-row')).length, 3);
    assert.match(await page.$eval('#market-home-quote', el => el.innerText), /纳斯达克综合指数/);
    await page.click(link);
    await page.waitForFunction(() => document.querySelector('#market-price')?.textContent === '3,618.89');
    assert.equal((await page.$$('#market-overview')).length, 1, 'The market page has a personalized overview');
    assert.equal((await page.$$('#market-overview tbody tr:not([hidden])')).length, 3);
    assert.equal((await page.$$('#market-gold-converter')).length, 1, 'The market page has an offshore gold converter');
    const expected = {nasdaq:'24,026.10',shanghai:'3,618.89',sp500:'7,257.08',hangseng:'22,350.26',gold:'3,774.33',silver:'45.28',wti:'82.34','usd-cnh':'6.6762','eur-usd':'1.08630','us-treasury-2y':'4.83','us-treasury-10y':'5.01','cn-treasury-10y':'1.5461'};
    for (const [id, value] of Object.entries(expected)) {
      await page.click(`#market-watchlist a[href="#${id}"]`);
      await page.waitForFunction(v => document.querySelector('#market-price')?.textContent === v, {}, value);
      assert.equal((await page.$$(`#market-watchlist a[href="#${id}"][aria-current="true"]`)).length, 1);
      const instrument = INSTRUMENTS.find(i => i.id === id);
      assert.match(await page.$eval('#market-daily', el => el.textContent), instrument.kind === 'yield' ? /较上一有效数据日/ : instrument.daily ? /暂无可比前值/ : id === 'wti' ? /较前结算/ : /较前收盘/);
      if (instrument.history) await page.waitForSelector('#market-chart svg');
      if (instrument.kind === 'yield') {
        assert.equal(await page.$eval('#market-unit', el => el.textContent), '% / 年');
        assert.match(await page.$eval('#market-quote-time', el => el.textContent), /数据日期: 2026-12-08/);
        assert.match(await page.$eval('#market-daily', el => el.textContent), /BP/);
        assert.match(await page.$eval('#market-quote-status', el => el.textContent), /日频参考/);
        if (id === 'us-treasury-2y') assert.match(await page.$eval('#market-daily', el => el.textContent), /\+4\.00 BP/);
      }
      if (id === 'usd-cnh') {
        assert.match(await page.$eval('#market-quote-status', el => el.textContent), /日频参考/);
        assert.match(await page.$eval('#market-quote-time', el => el.textContent), /数据发布日期 \(UTC\):/);
        assert.match(await page.$eval('#market-source', el => el.textContent), /Currency API/);
        assert.match(await page.$eval('#market-chart', el => el.textContent), /未提供可用历史/);
        assert.equal((await page.$$('#market-chart svg')).length, 0);
      }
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
    await page.click('#market-filter-all');
    await page.$eval('#market-overview a[href="#us-treasury-2y"]', link => link.focus());
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#market-active').textContent === 'US 2-year Treasury yield');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'market-active');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'market-refresh');
    await page.$eval('#market-overview a[href="#us-treasury-2y"]', link => link.focus());
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'market-active');
    await page.$eval('#market-watchlist a[href="#us-treasury-2y"]', link => link.focus());
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'market-active');
    await page.click('#market-watchlist a[href="#nasdaq"]');
    await page.waitForFunction(() => document.querySelector('#market-active').textContent === 'Nasdaq Composite');
    assert.equal((await page.$$('#market-overview tbody tr:not([hidden])')).length, INSTRUMENTS.length);
    assert.equal(await page.$eval('tr[data-instrument="us-treasury-2y"] .market-overview-change', el => el.textContent), '+4.00 BP');
    assert.equal(await page.$eval('tr[data-instrument="nasdaq"] .market-overview-price', el => el.textContent), '24,026.10');
    await page.click('[data-favorite-id="sp500"]');
    await page.click('#market-filter-favorites');
    assert.equal((await page.$$('#market-overview tbody tr:not([hidden])')).length, 4);
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.querySelector('#market-price')?.textContent === '24,026.10');
    assert.equal((await page.$$('#market-overview tbody tr:not([hidden])')).length, 4);
    assert.equal(await page.$eval('[data-favorite-id="sp500"]', el => el.getAttribute('aria-pressed')), 'true');
    const goldRate = 3774.33 * 6.6762 / 31.1034768;
    const money = value => new Intl.NumberFormat('en', {minimumFractionDigits:2,maximumFractionDigits:2}).format(value);
    assert.equal(await page.$eval('#market-gold-per-gram', el => el.textContent), money(goldRate));
    assert.match(await page.$eval('#market-gold-converter', el => el.textContent), /CNH/);
    assert.match(await page.$eval('#market-gold-times', el => el.textContent), /Gold time: 2026-12-09 11:41:00/);
    assert.match(await page.$eval('#market-gold-times', el => el.textContent), /USD\/CNH publication date \(UTC\): 2026-/);
    await page.$eval('#market-gold-grams', el => { el.value = '10'; el.dispatchEvent(new Event('input', {bubbles:true})); });
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), money(goldRate * 10));
    for (const invalid of ['', '0', '-1']) {
      await page.$eval('#market-gold-grams', (el, value) => { el.value = value; el.dispatchEvent(new Event('input', {bubbles:true})); }, invalid);
      assert.equal(await page.$eval('#market-gold-total', el => el.textContent), '—');
      assert.match(await page.$eval('#market-gold-status', el => el.textContent), /greater than 0/);
    }
    await page.$eval('#market-gold-grams', el => { el.value = '1'; el.dispatchEvent(new Event('input', {bubbles:true})); });
    failOffshore = true;
    await page.click('#market-refresh');
    await page.waitForFunction(() => document.querySelector('#market-gold-status').textContent.includes('FX update failed'));
    assert.equal(await page.$eval('#market-gold-per-gram', el => el.textContent), '—');
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), '—');
    assert.equal(await page.$eval('tr[data-instrument="gold"] .market-overview-price', el => el.textContent), '3,774.33');
    failOffshore = false;
    await page.click('#market-refresh');
    await page.waitForFunction(() => document.querySelector('#market-gold-per-gram').textContent !== '—');
    assert.equal(await page.$eval('#market-gold-per-gram', el => el.textContent), money(goldRate));
    invalidOffshore = true;
    await page.click('#market-refresh');
    await page.waitForFunction(() => document.querySelector('#market-gold-status').textContent.includes('FX update failed'));
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), '—');
    assert.equal(await page.$eval('tr[data-instrument="usd-cnh"] .market-overview-price', el => el.textContent), '6.6762');
    invalidOffshore = false;
    await page.click('#market-refresh');
    await page.waitForFunction(() => document.querySelector('#market-gold-per-gram').textContent !== '—');
    failPrimary = true;
    await page.click('#market-refresh');
    await page.waitForSelector('#market-refresh:not(:disabled)');
    assert.equal(await page.$eval('#market-gold-per-gram', el => el.textContent), money(goldRate), 'A current backup publication restores conversion');
    staleOffshore = true;
    await page.click('#market-refresh');
    await page.waitForFunction(() => document.querySelector('#market-gold-status').textContent.includes('FX update failed'));
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), '—', 'An old CDN publication must not recover conversion');
    staleOffshore = false;
    failPrimary = false;
    await page.click('#market-refresh');
    await page.waitForSelector('#market-refresh:not(:disabled)');
    assert.equal(await page.$eval('#market-gold-per-gram', el => el.textContent), money(goldRate));
    while ((await page.$$('#market-overview tbody tr:not([hidden])')).length) await page.click('#market-overview tbody tr:not([hidden]) button');
    assert.equal(await page.$eval('#market-overview-empty', el => el.hidden), false);
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.querySelector('#market-price')?.textContent === '24,026.10');
    assert.equal((await page.$$('#market-overview tbody tr:not([hidden])')).length, 0);
    await page.evaluate(() => localStorage.setItem('cal:market-favorites', '{invalid'));
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.querySelector('#market-price')?.textContent === '24,026.10');
    assert.equal((await page.$$('#market-overview tbody tr:not([hidden])')).length, 3);
    await page.click('#market-watchlist a[href="#usd-cnh"]');
    await page.evaluate(() => {
      window.beforeRolloverNow = Date.now;
      window.beforeRolloverTimeout = window.setTimeout;
      window.setTimeout = (fn, ms, ...args) => {
        if (ms > 60000 || ms === 1) { window.expireFX = fn; window.expireDelay = ms; }
        return window.beforeRolloverTimeout(fn, ms, ...args);
      };
    });
    await page.click('#market-refresh');
    await page.waitForSelector('#market-refresh:not(:disabled)');
    assert.equal(await page.evaluate(() => window.expireDelay), 36 * 60 * 60 * 1000);
    await page.evaluate(() => { Date.now = () => Date.parse('2026-12-10T00:00:01Z'); window.expireFX(); });
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), money(goldRate), 'the previous UTC publication remains usable within 48 hours');
    assert.match(await page.$eval('#market-quote-status', el => el.textContent), /Latest published snapshot/);
    await page.$eval('#market-gold-grams', el => {el.value='10';el.dispatchEvent(new Event('input',{bubbles:true}));});
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), money(goldRate * 10));
    await page.evaluate(() => { Date.now = () => Date.parse('2026-12-11T00:00:01Z'); window.expireFX(); });
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), '—');
    assert.match(await page.$eval('#market-quote-status', el => el.textContent), /Reference expired/);
    assert.match(await page.$eval('tr[data-instrument="usd-cnh"] td:nth-child(3) small', el => el.textContent), /Reference expired/);
    await page.$eval('#market-gold-grams', el => {el.value='10';el.dispatchEvent(new Event('input',{bubbles:true}));});
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), '—', 'Editing weight cannot reuse an expired publication');
    publicationDay = '2026-12-11';
    await page.click('#market-refresh');
    await page.waitForSelector('#market-refresh:not(:disabled)');
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), money(goldRate * 10));
    publicationDay = '2026-12-09';
    await page.evaluate(() => {Date.now=window.beforeRolloverNow;});
    await page.click('#market-refresh');
    await page.waitForSelector('#market-refresh:not(:disabled)');
    await page.evaluate(() => {
      const repaint = window.expireFX;
      window.expireDelay = undefined;
      document.querySelector('#market-gold-total').textContent = '—';
      let rolled = false;
      Date.now = () => {
        if (document.querySelector('#market-gold-total').textContent !== '—') rolled = true;
        return Date.parse(rolled ? '2026-12-11T00:00:00.001Z' : '2026-12-10T23:59:59.999Z');
      };
      repaint();
    });
    assert.equal(await page.evaluate(() => window.expireDelay), 1, 'Expiry remains scheduled when rendering reaches the 48-hour boundary');
    await page.waitForFunction(() => document.querySelector('#market-gold-total').textContent === '—');
    await page.evaluate(() => {Date.now=window.beforeRolloverNow;window.setTimeout=window.beforeRolloverTimeout;});
    await page.click('#market-refresh');
    await page.waitForSelector('#market-refresh:not(:disabled)');
    await page.click('#market-watchlist a[href="#nasdaq"]');
    await page.waitForSelector('#market-chart svg');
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
    assert.match(await page.$eval('#market-gold-status', el => el.textContent), /Offline/);
    assert.equal(await page.$eval('#market-gold-total', el => el.textContent), '—');
    assert.equal(await page.$eval('tr[data-instrument="nasdaq"] .market-overview-price', el => el.textContent), '24,026.10');
    await page.setOfflineMode(false);
    failQuotes = false;
    await page.evaluateOnNewDocument(() => {
      for (const method of ['getItem', 'setItem']) {
        const original = Storage.prototype[method];
        Storage.prototype[method] = function(key, ...args) {
          if (key === 'cal:market-favorites') throw new DOMException('Storage blocked', 'SecurityError');
          return original.call(this, key, ...args);
        };
      }
    });
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.querySelector('#market-price')?.textContent === '24,026.10');
    assert.equal((await page.$$('#market-overview tbody tr:not([hidden])')).length, 3);
    await page.click('#market-filter-all');
    await page.click('[data-favorite-id="sp500"]');
    await page.click('#market-filter-favorites');
    assert.equal((await page.$$('#market-overview tbody tr:not([hidden])')).length, 4);
    for (const selector of ['#market-refresh', '#market-filter-all', '#market-gold-grams']) {
      const height = await page.$eval(selector, el => el.getBoundingClientRect().height);
      assert.ok(height >= 44, `${selector} mobile touch target is ${height}px`);
    }
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('input, select, textarea')]
      .filter(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
      .map(el => ({ id: el.id || el.name, fontSize: parseFloat(getComputedStyle(el).fontSize) }))
      .filter(item => item.fontSize < 16)), [], 'iOS keeps 16px form controls to avoid focus zoom');
    assert.deepEqual(errors, []);
    console.log('✓ market — 12 instruments, treasury BP/dates, favorites/persistence/blocked storage, gold weight/FX failure, charts, language and offline states');
  } finally { await page.close(); }
}
