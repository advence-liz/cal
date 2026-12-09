import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INSTRUMENTS, parseTencent, parseOffshore, parseHistory, parseOffshoreHistory, fetchHistory, fetchQuotes } from '../market-data.js';

function indexRow(code, last = '24026.10', previous = '23826.04') {
  const f = Array(34).fill('0');
  f[2] = code; f[3] = last; f[4] = previous; f[30] = '2026-12-08 17:15:59'; f[32] = '0.84';
  return f.join('~');
}
const row = (code, fields) => `v_${code}="${fields}";`;
test('all nine entries have explicit units, sources and exact instrument types', () => {
  assert.equal(INSTRUMENTS.length, 9);
  assert.equal(new Set(INSTRUMENTS.map(i => i.id)).size, 9);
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
test('CNH precision is dynamic and never substitutes onshore CNY', () => {
  const q = parseOffshore({ data: { f43: 66760, f59: 4, f60: 66752, f58: '美元兑离岸人民币', f86: 1796787354, f169: 8, f170: 1 } });
  assert.equal(q.price, 6.676); assert.equal(q.changePercent, .01);
  assert.equal(parseOffshore({data: {f43: '-', f59: 4, f60: 66752}}), null);
  assert.equal(parseOffshore({data: {f43: 66760, f59: 4, f60: 66752, f58: '美元人民币'}}), null);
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
  assert.equal(result.errors.length, 2);
});
test('impossible dates are rejected across all quote and history formats', () => {
  for (const date of ['00000000000000', '2026-02-30 12:00:00', '2026-12-09 99:99:99']) {
    assert.equal(parseTencent(row('us.IXIC', indexRow('.IXIC').replace('2026-12-08 17:15:59', date))).size, 0);
  }
  assert.equal(parseTencent(row('hf_XAU', '3767,0.2,0,0,0,0,25:00:00,3758,0,0,0,0,2026-12-09,Gold')).size, 0);
  assert.equal(parseTencent(row('whEURUSD', '310~EURUSD~EURUSD~1.08~0~20260230120000~1.07~0~0~0~0~0~0~0.1')).size, 0);
  assert.deepEqual(parseHistory({code:0,data:{x:{day:[['2026-02-30','1','2'],['2028-02-29','1','3']]}}}, 'x'), [{date:'2028-02-29',close:3}]);
  for (const f86 of [0, Infinity, 1e20]) assert.equal(parseOffshore({data:{f43:66760,f60:66752,f59:4,f58:'离岸',f86,f170:1}}), null);
});
test('history is sorted, deduplicated and limited to the latest 60 actual bars', () => {
  const day = Array.from({length:65}, (_, i) => [new Date(Date.UTC(2026,8,i+1)).toISOString().slice(0,10),'1',String(i+1)]).reverse();
  const points = parseHistory({code:0,data:{x:{day:[...day,day[0]]}}}, 'x');
  assert.equal(points.length, 60); assert.equal(points[0].close, 6); assert.equal(points.at(-1).close, 65);
});
test('offshore history validates CNH identity and uses the close field', async () => {
  const payload = {rc:0,data:{code:'USDCNH',market:133,klines:['2026-12-08,6.7,6.676,6.8,6.6,0']}};
  assert.deepEqual(parseOffshoreHistory(payload), [{date:'2026-12-08',close:6.676}]);
  assert.deepEqual(parseOffshoreHistory({...payload,data:{...payload.data,code:'USDCNY'}}), []);
  assert.deepEqual(parseOffshoreHistory({...payload,data:{...payload.data,market:1}}), []);
  let requested;
  const points = await fetchHistory(INSTRUMENTS.find(i => i.id === 'usd-cnh'), {fetcher:async url => { requested = String(url); return Response.json(payload); }});
  assert.match(requested, /push2his\.eastmoney\.com/); assert.match(requested, /133\.USDCNH/);
  assert.equal(points[0].close, 6.676);
});
test('invalid data never creates invented points', () => {
  assert.equal(parseOffshore({ data: { f43: 0, f60: 66752, f59: 4, f58: '美元兑离岸人民币', f86: 1796787354, f170: 1 } }), null);
  assert.deepEqual(parseHistory({code:0, data:{wrong:{day:[['2026-12-08','1','2']]}}}, 'us.INX'), []);
  assert.deepEqual(parseHistory({code:1,data:{'us.INX':{day:[['2026-12-08','1','2']]}}}, 'us.INX'), []);
  assert.equal(parseTencent('v_us.INX="";').size, 0);
});
