import assert from 'node:assert/strict';
import { join } from 'node:path';

export function securityFixture(id, symbol, currency, type, name) {
  const fields = Array(83).fill('0');
  fields[1] = name; fields[2] = symbol; fields[3] = '210'; fields[4] = '200'; fields[30] = '20261209153000'; fields[32] = '5';
  if (id.startsWith('us')) { fields[35] = currency; fields[56] = type; }
  else if (id.startsWith('hk')) { fields[75] = currency; fields[63] = type; }
  else { fields[82] = currency; fields[61] = type; }
  return `v_${id}="${fields.join('~')}";`;
}
export const discoveryQuotes = [
  securityFixture('usAAPL','AAPL.OQ','USD','GP','Apple'),
  securityFixture('usQQQ','QQQ.OQ','USD','GP-ETF','Invesco QQQ').replace('~210~200~','~24056.93~24000~'),
  securityFixture('sh600519','600519','CNY','GP-A','贵州茅台'),
  securityFixture('hk00700','00700','HKD','GP','腾讯控股'),
].join('\n');

export async function testDiscovery(browser, base) {
  const context = await browser.createBrowserContext(), page = await context.newPage();
  const errors = [], searches = [], history = [];
  let failSearch = false, delaySearch = false, delayedRequest, hostileName = false;
  page.on('pageerror', error=>errors.push(error.message));
  await page.setRequestInterception(true);
  page.on('request', request=>{
    const url = new URL(request.url());
    const json = body=>request.respond({contentType:'application/json',headers:{'Access-Control-Allow-Origin':'*'},body:JSON.stringify(body)});
    if (url.pathname.endsWith('/account-config.json')) return json({origin:null});
    if (url.pathname === '/api/market/search') {
      const query = url.searchParams.get('q'); searches.push(query);
      if (delaySearch && query==='AAPL') { delayedRequest=request; return; }
      if (failSearch) return request.abort();
      return json({items:/腾讯/.test(query) ? [{id:'hk00700',name:['腾讯控股','Tencent']}]:/AAPL/i.test(query) ? [{id:'usAAPL',name:['苹果','Apple']}]:[]});
    }
    if (url.hostname === 'qt.gtimg.cn') return request.respond({contentType:'text/plain',headers:{'Access-Control-Allow-Origin':'*'},body:hostileName?discoveryQuotes.replace('Apple','<b>Not markup</b>'):discoveryQuotes});
    if (url.hostname === 'web.ifzq.gtimg.cn') {
      const param=url.searchParams.get('param'), code=param.split(',')[0]; history.push(param);
      return json({code:0,data:{[code]:{day:[['2026-12-08','200','205'],['2026-12-09','205','210']]}}});
    }
    if (url.origin !== base.origin) return request.abort();
    return request.continue();
  });
  const search = async value=>page.$eval('#market-search',(input,text)=>{input.value=text;input.dispatchEvent(new Event('input',{bubbles:true}));},value);
  try {
    await page.goto(new URL('market.html',base).href,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('#market-search',{timeout:3000});
    await search('AAPL');
    await page.waitForSelector('[data-search-add="usAAPL"]:not(:disabled)');
    assert.equal(searches.filter(q=>q==='AAPL').length,1);
    assert.match(await page.$eval('#market-search-results',el=>el.innerText),/USD/);
    assert.match(await page.$eval('#market-search-results',el=>el.innerText),/2026-12-09/);
    await page.click('[data-search-view="usAAPL"]');
    await page.waitForFunction(()=>document.querySelector('#market-active').textContent==='Apple');
    await page.waitForSelector('#market-chart svg');
    assert.ok(history.includes('usAAPL.OQ,day,,,60,'));
    assert.match(await page.$eval('#market-chart',el=>el.textContent),/未复权/);
    await page.click('[data-search-add="usAAPL"]');
    await page.waitForSelector('tr[data-instrument="usAAPL"]:not([hidden])');
    assert.ok(await page.evaluate(()=>JSON.parse(localStorage.getItem('cal:market-favorites')).includes('usAAPL')));
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>document.querySelector('tr[data-instrument="usAAPL"] .market-overview-price')?.textContent==='210.00');
    assert.equal(await page.$eval('#market-unit',el=>el.textContent),'USD');
    await page.click('#market-language');
    await search('QQQ');
    await page.waitForSelector('[data-search-add="usQQQ"]:not(:disabled)');
    assert.match(await page.$eval('#market-search-results',el=>el.innerText),/ETF/);
    await page.click('[data-search-add="usQQQ"]');
    await page.waitForSelector('tr[data-instrument="usQQQ"]:not([hidden])');
    await search('腾讯');
    await page.waitForSelector('[data-search-add="hk00700"]:not(:disabled)');
    assert.match(await page.$eval('#market-search-results',el=>el.innerText),/HKD/);
    const shots=process.env.CAL_DISCOVERY_SCREENSHOTS;
    for (const width of [1600,1280,390,320]) {
      await page.setViewport({width,height:1000});
      for (const theme of ['light','dark']) {
        await page.evaluate(value=>{document.documentElement.dataset.theme=value;scrollTo(0,0);},theme);
        await page.waitForFunction(()=>document.getAnimations().length===0);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`Discovery overflow ${width}/${theme}`);
        for (const field of ['price','change']) assert.ok(await page.$eval(`tr[data-instrument="usQQQ"] .market-overview-${field}`,el=>{
          const lines=[...el.getClientRects()], cell=el.parentElement.getBoundingClientRect();
          return lines.length===1 && lines[0].left>=cell.left && lines[0].right<=cell.right;
        }),`${field} must stay on one line inside its column ${width}/${theme}`);
        if(shots) await page.screenshot({path:join(shots,`discovery-${width}-${theme}.png`),fullPage:true});
      }
    }
    await page.select('#market-search-market','us');
    await page.waitForFunction(()=>!document.querySelector('[data-search-add="hk00700"]'));
    await page.select('#market-search-market','all');
    await page.click('#market-search-clear');
    assert.equal(await page.$eval('#market-search',el=>el.value),'');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'market-search');
    failSearch=true;
    await search('QQQ');
    await page.waitForSelector('[data-search-add="usQQQ"]');
    await page.waitForFunction(()=>document.querySelector('#market-search-status').textContent.includes('Name search unavailable'));
    await search('zzzzzzzz');
    await page.waitForSelector('[data-search-add="usZZZZZZZZ"]:disabled');
    await page.setOfflineMode(true);
    await page.waitForFunction(()=>document.querySelector('#market-search-status').textContent.includes('Offline'));
    await page.setOfflineMode(false);
    failSearch=false;
    await search('不存在测试证券');
    await page.waitForFunction(()=>document.querySelector('#market-search-status').textContent.includes('No supported'));
    delaySearch=true;
    const pending=page.waitForRequest(request=>request.url().includes('/api/market/search?q=AAPL'));
    await search('AAPL'); await pending;
    await search('QQQ');
    await page.waitForSelector('[data-search-add="usQQQ"]');
    await delayedRequest.respond({contentType:'application/json',body:JSON.stringify({items:[{id:'usAAPL'}]})}).catch(()=>{});
    assert.equal(await page.$('[data-search-add="usAAPL"]'),null,'An aborted old search cannot replace the newer result');
    delaySearch=false; hostileName=true;
    await search('AAPL');
    await page.waitForFunction(()=>document.querySelector('#market-search-results').textContent.includes('<b>Not markup</b>'));
    assert.equal(await page.$('#market-search-results b'),null,'Provider names render as text, never markup');
    await page.click('[data-favorite-id="usAAPL"]');
    await page.waitForFunction(()=>document.querySelector('tr[data-instrument="usAAPL"]')?.hidden!==false);
    assert.deepEqual(errors,[]);
    console.log('✓ discovery — verified A/HK/US search, ETF metadata, preview/history, add/reload/remove, filters, fallback, offline and four widths/themes');
  } finally {await context.close();}
}
