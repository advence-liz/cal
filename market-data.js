// Public, unauthenticated quote endpoints; not an exchange realtime entitlement.
// Never execute the quote response (it resembles JS), or infer a missing price.
const entry = (id, code, name, group, unit, timeZone, options = {}) => ({ id, code, name, group, unit, timeZone, ...options });
export const INSTRUMENTS = [
  entry('nasdaq', 'us.IXIC', ['纳斯达克综合指数', 'Nasdaq Composite'], 0, ['点', 'points'], 'America/New_York', { history: true, expected: '.IXIC' }),
  entry('shanghai', 'sh000001', ['上证指数', 'Shanghai Composite'], 0, ['点', 'points'], 'Asia/Shanghai', { history: true, expected: '000001' }),
  entry('sp500', 'us.INX', ['标普 500', 'S&P 500'], 0, ['点', 'points'], 'America/New_York', { history: true, expected: '.INX' }),
  entry('hangseng', 'hkHSI', ['恒生指数', 'Hang Seng Index'], 0, ['点', 'points'], 'Asia/Hong_Kong', { history: true, expected: 'HSI' }),
  entry('gold', 'hf_XAU', ['现货黄金', 'Spot gold'], 1, ['美元 / 盎司', 'USD / oz'], 'Asia/Shanghai', { kind: 'commodity', chartSymbol: 'OANDA:XAUUSD' }),
  entry('silver', 'hf_XAG', ['现货白银', 'Spot silver'], 1, ['美元 / 盎司', 'USD / oz'], 'Asia/Shanghai', { kind: 'commodity', chartSymbol: 'OANDA:XAGUSD' }),
  entry('wti', 'hf_CL', ['WTI 原油期货', 'WTI crude futures'], 1, ['美元 / 桶', 'USD / barrel'], 'Asia/Shanghai', { kind: 'commodity' }),
  entry('usd-cnh', '133.USDCNH', ['美元 / 离岸人民币', 'USD / CNH'], 2, ['CNH / USD', 'CNH / USD'], 'Asia/Shanghai', { kind: 'offshore', digits: 4, history: 'offshore' }),
  entry('eur-usd', 'whEURUSD', ['欧元 / 美元', 'EUR / USD'], 2, ['USD / EUR', 'USD / EUR'], 'Asia/Shanghai', { kind: 'forex', digits: 5, history: true }),
].map(i => ({ ...i, digits: i.digits ?? 2, source: i.kind === 'offshore' ? ['东方财富', 'Eastmoney'] : ['腾讯财经', 'Tencent Finance'], sourceUrl: i.kind === 'offshore' ? 'https://quote.eastmoney.com/forex/USDCNH.html' : `https://gu.qq.com/${i.code}` }));

const number = value => typeof value === 'string' && value.trim() === '' ? NaN : typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
const validDate = (value, time = false) => {
  const pattern = time ? /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/ : /^\d{4}-\d{2}-\d{2}$/;
  if (typeof value !== 'string' || !pattern.test(value)) return false;
  const date = new Date(`${value.replace(' ', 'T')}${time ? '' : 'T00:00:00'}Z`);
  return Number.isFinite(date.valueOf()) && date.getUTCFullYear() >= 1970 && date.getUTCFullYear() <= 2100 && date.toISOString().replace('T', ' ').slice(0, value.length) === value;
};
function quote(priceValue, previousValue, percentValue, asOf) {
  const price = number(priceValue), previousClose = number(previousValue), changePercent = number(percentValue);
  if (!(price > 0) || !(previousClose > 0) || !Number.isFinite(price) || !Number.isFinite(previousClose) || !Number.isFinite(changePercent) || !validDate(asOf, true)) return null;
  return { price, previousClose, change: price - previousClose, changePercent, asOf };
}
const compactDate = value => /^\d{14}$/.test(value ?? '') ? `${value.slice(0,4)}-${value.slice(4,6)}-${value.slice(6,8)} ${value.slice(8,10)}:${value.slice(10,12)}:${value.slice(12,14)}` : value?.replaceAll('/', '-');

export function parseTencent(text) {
  const records = new Map([...text.matchAll(/^v_([\w.]+)="([^"\r\n]*)";?\s*$/gm)].map(m => [m[1], m[2]]));
  const result = new Map();
  for (const instrument of INSTRUMENTS) {
    const raw = records.get(instrument.code);
    if (!raw) continue;
    let q;
    if (instrument.kind === 'commodity') {
      const f = raw.split(',');
      q = quote(f[0], f[7], f[1], /^\d{4}-\d{2}-\d{2}$/.test(f[12]) ? `${f[12]} ${f[6]}` : null);
    } else if (instrument.kind === 'forex') {
      const f = raw.split('~');
      if (f[2] !== 'EURUSD') continue;
      q = quote(f[3], f[6], f[13], compactDate(f[5]));
    } else {
      const f = raw.split('~');
      if (f[2] !== instrument.expected) continue;
      q = quote(f[3], f[4], f[32], compactDate(f[30]));
    }
    if (q && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(q.asOf)) result.set(instrument.id, q);
  }
  return result;
}
export function parseOffshore(payload) {
  const f = payload?.data;
  if (!f || typeof f.f58 !== 'string' || !f.f58.includes('离岸') || !Number.isInteger(f.f59) || f.f59 < 0 || f.f59 > 8 || !(f.f86 > 0)) return null;
  const date = new Date(f.f86 * 1000);
  if (!Number.isFinite(date.valueOf())) return null;
  const scale = 10 ** f.f59;
  const asOf = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23' }).format(date);
  return quote(number(f.f43) / scale, number(f.f60) / scale, number(f.f170) / 100, asOf);
}
export function parseHistory(payload, code) {
  if (payload?.code !== 0) return [];
  const rows = payload.data?.[code]?.day;
  if (!Array.isArray(rows)) return [];
  const points = new Map();
  for (const row of rows) if (Array.isArray(row) && validDate(row[0]) && number(row[2]) > 0 && Number.isFinite(number(row[2]))) points.set(row[0], number(row[2]));
  return [...points].sort(([a], [b]) => a.localeCompare(b)).slice(-60).map(([date, close]) => ({ date, close }));
}
async function request(url, { fetcher = fetch, signal } = {}) {
  const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000);
  const response = await fetcher(url, { signal: combined, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > 1000000) throw Error('Response too large');
  return bytes;
}
export async function fetchQuotes(options = {}) {
  const selection = options.instruments ?? INSTRUMENTS;
  const codes = selection.filter(i => i.kind !== 'offshore').map(i => i.code).join(',');
  const requests = [];
  if (codes) requests.push({ kind: 'tencent', url: `https://qt.gtimg.cn/q=${codes}` });
  if (selection.some(i => i.kind === 'offshore')) requests.push({ kind: 'offshore', url: 'https://push2.eastmoney.com/api/qt/stock/get?secid=133.USDCNH&fields=f43,f58,f59,f60,f86,f169,f170' });
  // At most two bounded requests; one failure must not discard the other feed.
  // Home needs only one small request, not every available instrument.
  const responses = await Promise.allSettled(requests.map(({ url }) => request(url, options)));
  const quotes = new Map(), errors = [];
  responses.forEach((response, index) => {
    if (response.status !== 'fulfilled') { errors.push(String(response.reason)); return; }
    try {
      if (requests[index].kind === 'tencent') for (const [id, q] of parseTencent(new TextDecoder('gb18030').decode(response.value))) quotes.set(id, q);
      else { const q = parseOffshore(JSON.parse(new TextDecoder().decode(response.value))); if (q) quotes.set('usd-cnh', q); }
    } catch (error) { errors.push(String(error)); }
  });
  return { quotes, errors };
}
export function parseOffshoreHistory(payload) {
  const data = payload?.data;
  if (payload?.rc !== 0 || data?.code !== 'USDCNH' || data.market !== 133 || !Array.isArray(data.klines)) return [];
  return parseHistory({ code: 0, data: { USDCNH: { day: data.klines.filter(row => typeof row === 'string').map(row => row.split(',')) } } }, 'USDCNH');
}
export async function fetchHistory(instrument, options = {}) {
  if (!instrument.history) return [];
  if (instrument.history === 'offshore') {
    const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=133.USDCNH&klt=101&fqt=0&lmt=60&end=20500101&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56';
    return parseOffshoreHistory(JSON.parse(new TextDecoder().decode(await request(url, options))));
  }
  const url = new URL('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get');
  url.searchParams.set('param', `${instrument.code},day,,,60,qfq`);
  return parseHistory(JSON.parse(new TextDecoder().decode(await request(url, options))), instrument.code);
}
