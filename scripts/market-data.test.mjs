import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INSTRUMENTS, parseTencent, parseOffshore, parseHistory, fetchHistory, fetchQuotes, convertGold, parseTreasuryYields, instrumentFor, validInstrumentIds, parseSuggestions, exactInstruments, MAX_FAVORITES, quoteAgeDays, fetchSuggestions, FX_CURRENCIES, parseFxSnapshot, convertFx, fetchFxSnapshot, isFreshFxPublication } from '../market-data.js';

function indexRow(code, last = '24026.10', previous = '23826.04') {
  const f = Array(34).fill('0');
  f[2] = code; f[3] = last; f[4] = previous; f[30] = '2026-12-08 17:15:59'; f[32] = '0.84';
  return f.join('~');
}
const row = (code, fields) => `v_${code}="${fields}";`;
test('all twelve entries have explicit units, sources and exact instrument types', () => {
  assert.equal(INSTRUMENTS.length, 12);
  assert.equal(new Set(INSTRUMENTS.map(i => i.id)).size, INSTRUMENTS.length);
  assert.equal(INSTRUMENTS.find(i => i.id === 'nasdaq').code, 'us.IXIC');
  assert.equal(INSTRUMENTS.find(i => i.id === 'sp500').code, 'us.INX');
  assert.match(INSTRUMENTS.find(i => i.id === 'wti').name[0], /期货/);
  assert.ok(INSTRUMENTS.every(i => i.unit && i.sourceUrl && i.timeZone));
});
test('Nasdaq daily percent uses previous close, not start of a chart period', () => {
  const q = parseTencent(row('us.IXIC', indexRow('.IXIC'))).get('nasdaq');
  assert.equal(q.price, 24026.10);
  assert.ok(Math.abs(q.change - 200.06) < .001);
  assert.equal(q.changePercent, .84);
  assert.equal(q.asOf, '2026-12-08 17:15:59');
});
test('blank, invalid and zero quotes are missing, never converted to zero', () => {
  for (const value of ['', '-', 'NaN', '0']) assert.equal(parseTencent(row('us.IXIC', indexRow('.IXIC', value))).size, 0);
  assert.equal(parseTencent(row('us.IXIC', indexRow('SPY'))).size, 0);
  assert.equal(parseTencent('globalThis.executed = true;').size, 0);
  assert.equal(globalThis.executed, undefined);
});
test('spot metals and WTI futures parse commodity fields and source date', () => {
  const payload = row('hf_XAU', '3767.30,0.23,3767.30,3767.65,3774.80,3736.54,11:34:00,3758.66,3760.14,0,0,0,2026-12-09,伦敦金');
  const q = parseTencent(payload).get('gold');
  assert.equal(q.price, 3767.3); assert.equal(q.changePercent, .23);
  assert.equal(q.asOf, '2026-12-09 11:34:00');
});
const offshoreNow = Date.parse('2026-12-09T12:00:00Z');
const offshore = (cnh = 6.67691957, date = '2026-12-09') => ({date, usd:{usd:1, cnh, cny:6.6746818}});
const offshoreSelection = INSTRUMENTS.filter(i => i.id === 'usd-cnh');
test('CNH reference uses the explicit offshore key and UTC publication date, not a market close', async () => {
  const q = parseOffshore(offshore(), offshoreNow);
  assert.equal(q.price, 6.67691957);
  assert.equal(q.asOf, '2026-12-09');
  assert.equal(q.previousAsOf, null);
  assert.equal(q.previousClose, null);
  assert.equal(q.changePercent, null);
  let requested;
  const result = await fetchQuotes({now:offshoreNow,instruments:offshoreSelection,fetcher:async url => {requested = String(url); return Response.json(offshore());}});
  assert.equal(new URL(requested).hostname, 'latest.currency-api.pages.dev');
  assert.equal(result.quotes.get('usd-cnh').price, 6.67691957);
});
test('CNH rejects CNY-only, wrong-base and invalid snapshots instead of inventing an offshore rate', () => {
  for (const value of [0, '', '-', 'Infinity', -1, null, undefined]) assert.equal(parseOffshore({date:'2026-12-09',usd:{usd:1,cnh:value}}, offshoreNow), null);
  assert.equal(parseOffshore({date:'2026-12-09',usd:{usd:1,cny:6.7}}, offshoreNow), null);
  assert.equal(parseOffshore({date:'2026-12-09',eur:{usd:1,cnh:6.7}}, offshoreNow), null);
  assert.equal(parseOffshore({date:'2026-12-09',usd:{usd:.9,cnh:6.7}}, offshoreNow), null);
});
test('CNH keeps the previous publication after UTC rollover and expires it at 48 hours', async () => {
  const rolled = Date.parse('2026-12-10T00:00:01Z');
  assert.equal(parseOffshore(offshore(), rolled).asOf, '2026-12-09');
  assert.equal(parseOffshore(offshore(6.7, '2026-12-11'), rolled), null);
  const kept = await fetchQuotes({now:rolled,instruments:offshoreSelection,fetcher:async () => Response.json(offshore())});
  assert.equal(kept.quotes.get('usd-cnh').asOf, '2026-12-09');
  const expiredAt = Date.parse('2026-12-11T00:00:01Z');
  assert.equal(parseOffshore(offshore(), expiredAt), null);
  const stale = await fetchQuotes({now:expiredAt,instruments:offshoreSelection,fetcher:async () => Response.json(offshore())});
  assert.equal(stale.quotes.has('usd-cnh'), false);
  const fresh = await fetchQuotes({now:expiredAt,instruments:offshoreSelection,fetcher:async () => Response.json(offshore(6.7, '2026-12-10'))});
  assert.equal(fresh.quotes.get('usd-cnh').asOf, '2026-12-10');
});
test('CNH falls back once on transport, HTTP, malformed or invalid primary data', async () => {
  for (const primary of [() => {throw Error('network');}, () => new Response('', {status:503}), () => new Response('{bad'), () => Response.json(offshore(0)), () => Response.json(offshore(6.6, '2026-12-07'))]) {
    const urls = [];
    const result = await fetchQuotes({now:offshoreNow,instruments:offshoreSelection,fetcher:async url => {
      urls.push(String(url));
      return urls.length === 1 ? primary() : Response.json(offshore());
    }});
    assert.equal(urls.length, 2);
    assert.equal(new URL(urls[1]).hostname, 'cdn.jsdelivr.net');
    assert.equal(result.quotes.get('usd-cnh').price, 6.67691957);
  }
});
test('a stale fallback cannot turn a failed FX refresh into a successful gold conversion', async () => {
  let count = 0;
  const result = await fetchQuotes({now:offshoreNow,instruments:offshoreSelection,fetcher:async () => {
    if (++count === 1) throw Error('network');
    return Response.json(offshore(6.6, '2026-12-07'));
  }});
  assert.equal(count, 2);
  assert.equal(result.quotes.has('usd-cnh'), false);
  assert.equal(result.errors.length, 1);
});
test('cancelling a primary FX request never starts the fallback', async () => {
  const controller = new AbortController();
  let count = 0;
  await fetchQuotes({instruments:offshoreSelection,signal:controller.signal,fetcher:async (url, options) => {
    count++;
    controller.abort();
    assert.equal(options.signal.aborted, true);
    throw options.signal.reason;
  }});
  assert.equal(count, 1);
});
test('historical closing price is field 2, not open or high; invalid rows omitted', () => {
  assert.deepEqual(parseHistory({ code: 0, data: {'us.IXIC': { day: [['2026-12-08','23900','24026.1','24086','23804','100'],['bad','1','2']] }}}, 'us.IXIC'), [{date:'2026-12-08',close:24026.1}]);
});
test('provider failures return partial results rather than hiding all instruments', async () => {
  const fetcher = async url => {
    if (String(url).includes('eastmoney')) throw Error('offline');
    return new Response(new TextEncoder().encode(row('us.IXIC', indexRow('.IXIC'))));
  };
  const result = await fetchQuotes({ fetcher });
  assert.equal(result.quotes.get('nasdaq').price, 24026.1);
  assert.ok(result.errors.length > 0);
});
test('home requests only its displayed instruments and no unrelated FX feed', async () => {
  const urls = [];
  const fetcher = async url => { urls.push(String(url)); return new Response(row('us.IXIC', indexRow('.IXIC'))); };
  await fetchQuotes({ fetcher, instruments: INSTRUMENTS.filter(i => ['nasdaq','shanghai','gold'].includes(i.id)) });
  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes('us.IXIC') && !urls[0].includes('us.INX'));
});
test('cancelled requests preserve the caller abort signal', async () => {
  const controller = new AbortController(); controller.abort();
  const fetcher = async (url, options) => { assert.equal(options.signal.aborted, true); throw options.signal.reason; };
  const result = await fetchQuotes({ fetcher, signal: controller.signal });
  assert.equal(result.quotes.size, 0);
  assert.equal(result.errors.length, 3);
});
test('impossible dates are rejected across all quote and history formats', () => {
  for (const date of ['00000000000000', '2026-02-30 12:00:00', '2026-12-09 99:99:99']) {
    assert.equal(parseTencent(row('us.IXIC', indexRow('.IXIC').replace('2026-12-08 17:15:59', date))).size, 0);
  }
  assert.equal(parseTencent(row('hf_XAU', '3767,0.2,0,0,0,0,25:00:00,3758,0,0,0,0,2026-12-09,Gold')).size, 0);
  assert.equal(parseTencent(row('whEURUSD', '310~EURUSD~EURUSD~1.08~0~20260230120000~1.07~0~0~0~0~0~0~0.1')).size, 0);
  assert.deepEqual(parseHistory({code:0,data:{x:{day:[['2026-02-30','1','2'],['2028-02-29','1','3']]}}}, 'x'), [{date:'2028-02-29',close:3}]);
  assert.equal(parseOffshore(offshore(6.7, '2026-02-30'), offshoreNow), null);
});
test('history is sorted, deduplicated and limited to the latest 60 actual bars', () => {
  const day = Array.from({length:65}, (_, i) => [new Date(Date.UTC(2026,8,i+1)).toISOString().slice(0,10),'1',String(i+1)]).reverse();
  const points = parseHistory({code:0,data:{x:{day:[...day,day[0]]}}}, 'x');
  assert.equal(points.length, 60); assert.equal(points[0].close, 6); assert.equal(points.at(-1).close, 65);
});
test('CNH reference has no invented history, market close or trading-session timezone', async () => {
  const instrument = offshoreSelection[0];
  assert.equal(instrument.code, 'USD/CNH');
  assert.equal(instrument.timeZone, 'UTC');
  assert.match(instrument.source[1], /Currency API/);
  let requests = 0;
  const points = await fetchHistory(instrument, {fetcher:async () => {requests++; throw Error('No history endpoint');}});
  assert.deepEqual(points, []);
  assert.equal(requests, 0);
});
test('gold converts troy ounces to grams using offshore CNH without rounding intermediate values', () => {
  const value = convertGold(3774.33, 6.6762, 10);
  const expected = 3774.33 * 6.6762 / 31.1034768;
  assert.equal(value.perGram, expected);
  assert.equal(value.total, expected * 10);
  assert.deepEqual(convertGold(31.1034768, 7, 2), { perGram: 7, total: 14 });
});
test('gold conversion rejects missing quotes, nonpositive weights and nonfinite results', () => {
  for (const invalid of [undefined, null, '', '7', 0, -1, NaN, Infinity]) {
    assert.equal(convertGold(invalid, 7, 1), null);
    assert.equal(convertGold(3000, invalid, 1), null);
    assert.equal(convertGold(3000, 7, invalid), null);
  }
  assert.equal(convertGold(Number.MAX_VALUE, 7, 1), null);
  assert.equal(convertGold(3000, 7, Number.MAX_VALUE), null);
});

test('treasury yields keep annual percent units, independent observation dates and BP changes', () => {
  const result = parseTreasuryYields({ success: true, result: { data: [
    { SOLAR_DATE: '2026-12-07 00:00:00', EMG00001306: 4.79, EMG00001310: 5.01, EMM00166466: 1.5484 },
    { SOLAR_DATE: '2026-12-08 00:00:00', EMG00001306: 4.83, EMG00001310: 5.01, EMM00166466: null },
    { SOLAR_DATE: '2026-12-06 00:00:00', EMM00166466: 1.55 },
  ] } });
  assert.equal(result.get('us-treasury-2y').price, 4.83);
  assert.equal(result.get('us-treasury-2y').asOf, '2026-12-08');
  assert.ok(Math.abs(result.get('us-treasury-2y').changeBp - 4) < 1e-9);
  assert.equal(result.get('us-treasury-10y').changeBp, 0);
  assert.equal(result.get('cn-treasury-10y').asOf, '2026-12-07');
  assert.equal(result.get('cn-treasury-10y').previousAsOf, '2026-12-06');
  assert.equal(result.get('cn-treasury-10y').price, 1.5484);
});
test('treasury yields allow zero and negative rates without inventing missing or invalid observations', () => {
  const result = parseTreasuryYields({ success: true, result: { data: [
    { SOLAR_DATE: '2026-02-30 00:00:00', EMG00001306: 99 },
    { SOLAR_DATE: '2026-12-08', EMG00001306: 0, EMG00001310: -0.25, EMM00166466: '-' },
    { SOLAR_DATE: '2026-12-07', EMG00001306: '', EMG00001310: -0.5, EMM00166466: Infinity },
  ] } });
  assert.equal(result.get('us-treasury-2y').price, 0);
  assert.equal(result.get('us-treasury-2y').changeBp, null);
  assert.equal(result.get('us-treasury-10y').price, -0.25);
  assert.equal(result.get('us-treasury-10y').changeBp, 25);
  assert.equal(result.has('cn-treasury-10y'), false);
  for (const payload of [null, {}, { success: false, result: { data: [] } }, { success: true, result: { data: null } }]) assert.equal(parseTreasuryYields(payload).size, 0);
});
test('treasury lookup covers market-specific gaps with a bounded thirty-row window', async () => {
  const rows = Array.from({length:30}, (_, index) => ({SOLAR_DATE:new Date(Date.UTC(2026,11,8-index)).toISOString().slice(0,10),EMG00001306:4.8,EMG00001310:5,EMM00166466:index === 12 ? 1.55 : index === 15 ? 1.54 : null}));
  let requests = 0;
  const result = await fetchQuotes({instruments:INSTRUMENTS.filter(i => i.kind === 'yield'),fetcher:async url => {
    requests++;
    const size = Number(new URL(url).searchParams.get('ps'));
    assert.equal(size, 30);
    return Response.json({success:true,result:{data:rows.slice(0,size)}});
  }});
  assert.equal(requests, 1);
  assert.equal(result.quotes.get('cn-treasury-10y').asOf, rows[12].SOLAR_DATE);
  assert.equal(result.quotes.get('cn-treasury-10y').previousAsOf, rows[15].SOLAR_DATE);
  assert.ok(Math.abs(result.quotes.get('cn-treasury-10y').changeBp - 1) < 1e-9);
});
test('quote fetches are capped at two concurrent requests and isolate a failed treasury source', async () => {
  let active = 0, peak = 0, count = 0;
  const fetcher = async url => {
    active++; count++; peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (String(url).includes('datacenter.eastmoney.com')) throw Error('treasury unavailable');
    return new Response(String(url).includes('qt.gtimg.cn') ? row('us.IXIC', indexRow('.IXIC')) : '{}');
  };
  const result = await fetchQuotes({ fetcher });
  assert.equal(count, 4);
  assert.equal(peak, 2);
  assert.equal(result.quotes.get('nasdaq').price, 24026.1);
  assert.equal(result.quotes.has('us-treasury-2y'), false);
});

test('dynamic IDs are canonical and bounded while all original IDs remain valid', () => {
  for (const id of ['sh600519', 'sz000001', 'sz159915', 'hk00700', 'hk02800', 'usAAPL', 'usQQQ']) assert.equal(instrumentFor(id).id, id);
  for (const id of ['unknown', 'usaapl', 'usAAPL.OQ', 'usAAPL,usQQQ', 'sh000002', 'hk80700', 'https://example.test', '__proto__', {}, null]) assert.equal(instrumentFor(id), null);
  assert.equal(validInstrumentIds(INSTRUMENTS.map(i => i.id)), true);
  assert.equal(validInstrumentIds(['gold', 'usAAPL']), true);
  assert.equal(validInstrumentIds(Array(MAX_FAVORITES + 1).fill('gold')), false);
  assert.deepEqual(exactInstruments('aapl').map(i => i.id), ['usAAPL']);
  assert.deepEqual(exactInstruments('usaapl').map(i => i.id), ['usAAPL']);
  assert.deepEqual(exactInstruments('USA').map(i => i.id), ['usUSA']);
  assert.deepEqual(exactInstruments('00700').map(i => i.id), ['hk00700']);
  assert.deepEqual(exactInstruments('600519').map(i => i.id), ['sh600519']);
  assert.deepEqual(exactInstruments('159915').map(i => i.id), ['sz159915']);
  assert.deepEqual(exactInstruments('AAPL&url=evil'), []);
});
test('suggestions are decoded as data, deduplicated and restricted to supported markets', () => {
  const suggestions = parseSuggestions('v_hint="us~aapl.oq~Apple~pg~GP^sh~600519~贵州茅台~gzmt~GP-A^hk~00700~腾讯控股~txkg~GP^us~qqq.oq~QQQ~qqq~GP^us~aapl.oq~Apple~pg~GP^hk~80700~腾讯R~r~GP^jj~000001~基金~jj~JJ^us~evil/../../~bad~b~GP";');
  assert.deepEqual(suggestions.map(i => i.id), ['usAAPL', 'sh600519', 'hk00700', 'usQQQ']);
  assert.deepEqual(parseSuggestions('v_hint="N";'), []);
  assert.deepEqual(parseSuggestions('globalThis.suggestionExecuted=true;'), []);
  assert.equal(globalThis.suggestionExecuted, undefined);
  assert.equal(parseSuggestions('v_hint="us~aapl.oq~\\u82f9\\u679c~pg~GP"')[0].id,'usAAPL');
});
test('search transport distinguishes empty results from upstream failures without executing scripts', async () => {
  assert.deepEqual(await fetchSuggestions('AAPL',{fetcher:async()=>new Response('v_hint="N"')}),[]);
  await assert.rejects(()=>fetchSuggestions('AAPL',{fetcher:async()=>new Response('<html>unavailable</html>')}));
});
function securityRow(id, identity, currency, type, name = 'Verified name') {
  const f = indexRow(identity).split('~');
  f[1] = name;
  if (id.startsWith('us')) { f[35] = currency; f[56] = type; }
  else if (id.startsWith('hk')) { f[30] = '2026/12/09 16:08:43'; f[75] = currency; f[63] = type; }
  else { f[82] = currency; f[61] = type; }
  return row(id, f.join('~'));
}
test('dynamic quotes verify exact identity, currency and type before producing metadata', async () => {
  const samples = [['usAAPL','AAPL.OQ','USD','GP'], ['usQQQ','QQQ.OQ','USD','GP-ETF'], ['sh600519','600519','CNY','GP-A'], ['sz159915','159915','CNY','ETF'], ['hk00700','00700','HKD','GP'], ['hk02800','02800','HKD','GP-FUND']];
  const selection = samples.map(([id]) => instrumentFor(id));
  const text = samples.map(values => securityRow(...values)).join('\n');
  const quotes = parseTencent(text, selection);
  assert.equal(quotes.size, samples.length);
  assert.equal(instrumentFor('usQQQ', quotes.get('usQQQ')).securityType, 'ETF');
  assert.equal(instrumentFor('usAAPL', quotes.get('usAAPL')).historyCode, 'usAAPL.OQ');
  assert.deepEqual(instrumentFor('hk00700', quotes.get('hk00700')).unit, ['HKD', 'HKD']);
  assert.equal(instrumentFor('hk00700', quotes.get('hk00700')).name[0], 'Verified name');
  for (const values of [['usAAPL','QQQ.OQ','USD','GP'], ['usAAPL','AAPL.OQ','CNY','GP'], ['usAAPL','AAPL.OQ','USD','WARRANT'], ['hk00700','00700','CNY','GP'], ['sh600519','600519','CNY','WARRANT']]) {
    assert.equal(parseTencent(securityRow(...values), [instrumentFor(values[0])]).size, 0);
  }
  const result = await fetchQuotes({instruments:selection, fetcher:async () => new Response(text)});
  assert.equal(result.quotes.size, samples.length);
  const calls = [];
  await fetchHistory(instrumentFor('usAAPL', quotes.get('usAAPL')), {fetcher:async url => {
    calls.push(String(url));
    return Response.json({code:0,data:{'usAAPL.OQ':{day:[['2026-12-08','200','210']]}}});
  }});
  assert.equal(new URL(calls[0]).searchParams.get('param'), 'usAAPL.OQ,day,,,60,');
  let requested = false;
  assert.deepEqual(await fetchHistory(instrumentFor('usAAPL'), {fetcher:async () => {requested = true;}}), []);
  assert.equal(requested, false, 'Unverified US history must not silently use an incorrect unsuffixed symbol');
});

test('source-date age uses the exchange calendar date rather than browser timezone or request time', () => {
  const now = Date.parse('2026-12-10T00:30:00Z');
  assert.equal(quoteAgeDays(instrumentFor('usAAPL'), {asOf:'2026-12-09 16:00:00'}, now), 0);
  assert.equal(quoteAgeDays(instrumentFor('usAAPL'), {asOf:'2026-12-04 16:00:00'}, now), 5);
  assert.equal(quoteAgeDays(instrumentFor('sh600519'), {asOf:'2026-12-09 15:00:00'}, now), 1);
  assert.equal(quoteAgeDays(instrumentFor('usd-cnh'), {asOf:'2026-12-09'}, now), 1);
  assert.equal(quoteAgeDays(instrumentFor('usAAPL'), null, now), null);
});

test('invalid data never creates invented points', () => {
  for (const close of ['0', '-1', '-', '', 'Infinity']) assert.equal(parseOffshore(offshore(close), offshoreNow), null);
  assert.deepEqual(parseHistory({code:0, data:{wrong:{day:[['2026-12-08','1','2']]}}}, 'us.INX'), []);
  assert.deepEqual(parseHistory({code:1,data:{'us.INX':{day:[['2026-12-08','1','2']]}}}, 'us.INX'), []);
  assert.equal(parseTencent('v_us.INX="";').size, 0);
});

const fxNow = Date.parse('2026-12-09T12:00:00Z');
const fxPayload = (date = '2026-12-09', overrides = {}) => ({
  date,
  usd: { usd: 1, cny: 7, cnh: 7.01, eur: 0.5, jpy: 150, gbp: 0.8, sgd: 1.3, inr: 80, ...overrides },
});
test('FX snapshot keeps only supported positive rates and requires a current publication within 48 hours', () => {
  const snap = parseFxSnapshot(fxPayload(), fxNow);
  assert.equal(snap.date, '2026-12-09');
  assert.equal(snap.rates.USD, 1);
  assert.equal(snap.rates.CNY, 7);
  assert.equal(snap.rates.EUR, 0.5);
  assert.equal(snap.rates.JPY, 150);
  assert.equal(snap.rates.BTC, undefined, 'crypto keys are ignored even if upstream includes them');
  assert.equal(parseFxSnapshot(fxPayload('2026-12-08'), fxNow).date, '2026-12-08', 'previous UTC publication within 48 hours is accepted');
  assert.equal(parseFxSnapshot(fxPayload('2026-12-07'), fxNow), null, 'publication older than 48 hours is rejected');
  assert.equal(parseFxSnapshot(fxPayload('2026-12-10'), fxNow), null, 'future publication is rejected');
  assert.equal(parseFxSnapshot(fxPayload('2026-12-09', { usd: 0.9, cny: 7 }), fxNow), null, 'base must be USD=1');
  assert.equal(parseFxSnapshot(fxPayload('2026-12-09', { cny: 0, cnh: 0, eur: -1, jpy: '', gbp: 'NaN', sgd: 0, inr: -2 }), fxNow), null, 'USD alone is not a usable snapshot');
  assert.equal(parseFxSnapshot({ date: '2026-12-09', eur: { usd: 1, cny: 7 } }, fxNow), null);
  assert.equal(parseFxSnapshot(null, fxNow), null);
  for (const code of ['CNY', 'USD', 'EUR', 'JPY', 'GBP', 'HKD', 'SGD', 'AUD', 'CAD', 'CHF', 'NZD', 'KRW', 'TWD', 'THB', 'MYR', 'IDR', 'PHP', 'VND', 'INR', 'ZAR', 'BRL', 'SAR', 'AED', 'TRY', 'MXN', 'RUB']) {
    assert.ok(FX_CURRENCIES[code], `missing currency metadata for ${code}`);
  }
});
test('FX conversion crosses through USD and rejects invalid amounts or missing rates', () => {
  const rates = { USD: 1, CNY: 7, EUR: 0.5 };
  assert.ok(Math.abs(convertFx(7, 'CNY', 'EUR', rates) - 0.5) < 1e-12);
  assert.ok(Math.abs(convertFx(2, 'EUR', 'CNY', rates) - 28) < 1e-12);
  assert.equal(convertFx(10, 'CNY', 'CNY', rates), 10);
  assert.equal(convertFx(0, 'CNY', 'EUR', rates), 0);
  for (const args of [[-1, 'CNY', 'EUR'], [NaN, 'CNY', 'EUR'], [Infinity, 'CNY', 'EUR'], [1, 'CNY', 'JPY'], [1, 'XXX', 'EUR']]) {
    assert.equal(convertFx(args[0], args[1], args[2], rates), null);
  }
  assert.equal(convertFx(1, 'CNY', 'EUR', null), null);
  assert.equal(convertFx(1, 'CNY', 'EUR', { USD: 1, CNY: 0, EUR: 0.5 }), null);
});
test('FX snapshot falls back once to the CDN and rejects failed or stale fallbacks', async () => {
  const urls = [];
  const snap = await fetchFxSnapshot({ now: fxNow, fetcher: async url => {
    urls.push(String(url));
    return urls.length === 1 ? new Response('', { status: 503 }) : Response.json(fxPayload());
  } });
  assert.equal(urls.length, 2);
  assert.equal(new URL(urls[0]).hostname, 'latest.currency-api.pages.dev');
  assert.equal(new URL(urls[1]).hostname, 'cdn.jsdelivr.net');
  assert.equal(snap.rates.EUR, 0.5);
  let count = 0;
  await assert.rejects(fetchFxSnapshot({ now: fxNow, fetcher: async () => {
    count++;
    if (count === 1) throw Error('network');
    return Response.json(fxPayload('2026-12-07'));
  } }), /unavailable/);
  assert.equal(count, 2);
});
test('FX publication freshness window is 48 hours from the start of its UTC day', () => {
  assert.equal(isFreshFxPublication('2026-12-09', fxNow), true);
  assert.equal(isFreshFxPublication('2026-12-08', fxNow), true);
  assert.equal(isFreshFxPublication('2026-12-07', fxNow), false);
  assert.equal(isFreshFxPublication('2026-12-10', fxNow), false);
  assert.equal(isFreshFxPublication('invalid', fxNow), false);
  assert.equal(isFreshFxPublication('2026-12-09', Date.parse('2026-12-11T00:00:00Z')), true);
  assert.equal(isFreshFxPublication('2026-12-09', Date.parse('2026-12-11T00:00:01Z')), false);
});
test('cancelling a primary FX snapshot request never starts the fallback', async () => {
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(fetchFxSnapshot({ now: fxNow, signal: controller.signal, fetcher: async (url, options) => {
    count++;
    controller.abort();
    assert.equal(options.signal.aborted, true);
    throw options.signal.reason;
  } }));
  assert.equal(count, 1);
});
test('a slow primary FX snapshot is hedged by the CDN and aborts the loser', async () => {
  const urls = [];
  let primaryAborted = false;
  const snap = await fetchFxSnapshot({ now: fxNow, hedgeDelayMs: 20, timeoutMs: 500, fetcher: (url, options) => {
    urls.push(String(url));
    if (new URL(String(url)).hostname === 'latest.currency-api.pages.dev') {
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
        primaryAborted = true;
        reject(options.signal.reason);
      }));
    }
    return Promise.resolve(Response.json(fxPayload()));
  } });
  assert.equal(urls.length, 2);
  assert.equal(new URL(urls[0]).hostname, 'latest.currency-api.pages.dev');
  assert.equal(new URL(urls[1]).hostname, 'cdn.jsdelivr.net');
  assert.equal(snap.rates.EUR, 0.5);
  assert.equal(primaryAborted, true);
});
test('a fast primary FX snapshot never starts the CDN fallback', async () => {
  let count = 0;
  await fetchFxSnapshot({ now: fxNow, hedgeDelayMs: 20, timeoutMs: 200, fetcher: async () => {
    count++;
    return Response.json(fxPayload());
  } });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(count, 1);
});
test('slow FX sources share one deadline instead of sequential timeouts', async () => {
  const urls = [];
  const started = Date.now();
  await assert.rejects(fetchFxSnapshot({ now: fxNow, hedgeDelayMs: 20, timeoutMs: 80, fetcher: (url, options) => {
    urls.push(String(url));
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
  } }));
  assert.equal(urls.length, 2);
  assert.ok(Date.now() - started < 300, 'fallback attempts must overlap rather than wait for sequential timeouts');
});
test('cancelling a hedged FX snapshot request aborts both sources', async () => {
  const controller = new AbortController();
  const signals = [];
  const pending = fetchFxSnapshot({ now: fxNow, hedgeDelayMs: 10, timeoutMs: 500, signal: controller.signal, fetcher: (url, options) => {
    signals.push(options.signal);
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
  } });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(signals.length, 2);
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
  assert.ok(signals.every(signal => signal.aborted));
});
