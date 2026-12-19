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
  entry('usd-cnh', 'USD/CNH', ['美元 / 离岸人民币', 'USD / CNH'], 2, ['CNH / USD', 'CNH / USD'], 'UTC', { kind: 'offshore', digits: 4, daily: true, source: ['Currency API 日频参考', 'Currency API daily reference'], sourceUrl: 'https://github.com/fawazahmed0/exchange-api' }),
  entry('eur-usd', 'whEURUSD', ['欧元 / 美元', 'EUR / USD'], 2, ['USD / EUR', 'USD / EUR'], 'Asia/Shanghai', { kind: 'forex', digits: 5, history: true }),
  entry('us-treasury-2y', 'US2Y', ['美国 2 年期国债收益率', 'US 2-year Treasury yield'], 3, ['% / 年', '% p.a.'], 'America/New_York', { kind: 'yield', field: 'EMG00001306', source: ['东方财富 Choice', 'Eastmoney Choice'], sourceUrl: 'https://data.eastmoney.com/cjsj/zmgzsyl.html' }),
  entry('us-treasury-10y', 'US10Y', ['美国 10 年期国债收益率', 'US 10-year Treasury yield'], 3, ['% / 年', '% p.a.'], 'America/New_York', { kind: 'yield', field: 'EMG00001310', source: ['东方财富 Choice', 'Eastmoney Choice'], sourceUrl: 'https://data.eastmoney.com/cjsj/zmgzsyl.html' }),
  entry('cn-treasury-10y', 'CN10Y', ['中国 10 年期国债收益率', 'China 10-year Treasury yield'], 3, ['% / 年', '% p.a.'], 'Asia/Shanghai', { kind: 'yield', digits: 4, field: 'EMM00166466', source: ['东方财富 Choice', 'Eastmoney Choice'], sourceUrl: 'https://data.eastmoney.com/cjsj/zmgzsyl.html' }),
].map(i => ({ ...i, digits: i.digits ?? 2, source: i.source ?? ['腾讯财经', 'Tencent Finance'], sourceUrl: i.sourceUrl ?? `https://gu.qq.com/${i.code}` }));

export const MAX_FAVORITES = 40;
export function instrumentFor(id, quote) {
  const preset = INSTRUMENTS.find(instrument => instrument.id === id);
  if (preset) return preset;
  if (typeof id !== 'string') return null;
  const market = /^(sh[56]\d{5}|sz[013]\d{5})$/.test(id) ? 'cn' : /^hk0\d{4}$/.test(id) ? 'hk' : /^us[A-Z]{1,8}$/.test(id) ? 'us' : null;
  if (!market) return null;
  const currency = { cn: 'CNY', hk: 'HKD', us: 'USD' }[market];
  return {
    id, code: id, name: quote?.name ? [quote.name, quote.name] : [id, id], group: 4, kind: 'security', market,
    unit: quote ? [currency, currency] : ['币种待验证', 'Currency unverified'], digits: market === 'cn' ? 3 : 2,
    timeZone: { cn: 'Asia/Shanghai', hk: 'Asia/Hong_Kong', us: 'America/New_York' }[market],
    source: ['腾讯财经', 'Tencent Finance'], sourceUrl: `https://gu.qq.com/${id}`,
    history: true, historyCode: quote?.historyCode, securityType: quote?.securityType,
  };
}
export const validInstrumentIds = ids => Array.isArray(ids) && ids.length <= MAX_FAVORITES && ids.every(id => instrumentFor(id));
export function exactInstruments(value) {
  const input = value.trim();
  const prefixed = /^(sh|sz|hk)(\d+)$/i.exec(input) || /^(us)([a-zA-Z]+)$/.exec(input);
  const normalized = prefixed ? `${prefixed[1].toLowerCase()}${prefixed[1].toLowerCase() === 'us' ? prefixed[2].toUpperCase() : prefixed[2]}` : input;
  const canonical = instrumentFor(normalized);
  if (canonical) return [canonical];
  const code = input.replace(/^(sh|sz|hk|us)/i, prefix => prefix.toLowerCase());
  const candidates = /^\d{5}$/.test(code) ? [`hk${code}`] : /^\d{6}$/.test(code) ? [`sh${code}`, `sz${code}`] : /^[a-z]{1,8}$/i.test(code) ? [`us${code.toUpperCase()}`] : [];
  return candidates.map(id => instrumentFor(id)).filter(Boolean);
}
export function parseSuggestions(text) {
  const raw = /^\s*v_hint="([^"\r\n]*)";?\s*$/.exec(text)?.[1];
  if (!raw || raw === 'N') return [];
  const results = new Map();
  for (const record of raw.split('^').slice(0, 50)) {
    const [market, symbol, encodedName, , type] = record.split('~');
    const name = encodedName?.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (!['GP', 'GP-A', 'GP-ETF', 'ETF', 'GP-FUND'].includes(type)) continue;
    const code = market === 'us' && /^[a-z]{1,8}\.[a-z]{1,4}$/i.test(symbol) ? symbol.split('.')[0].toUpperCase() : symbol;
    const instrument = instrumentFor(`${market}${code}`);
    if (instrument?.kind === 'security' && typeof name === 'string' && name.length <= 80 && !/[\x00-\x1f\x7f]/.test(name)) results.set(instrument.id, { ...instrument, name: [name, name] });
  }
  return [...results.values()].slice(0, 10);
}
export async function fetchSuggestions(query, options = {}) {
  const url = new URL('https://smartbox.gtimg.cn/s3/');
  url.searchParams.set('q', query); url.searchParams.set('t', 'all');
  const text = new TextDecoder('gb18030').decode(await request(url, options));
  if (!/^\s*v_hint="[^"\r\n]*";?\s*$/.test(text)) throw Error('Invalid search response');
  return parseSuggestions(text);
}

export function quoteAgeDays(instrument, quote, now = Date.now()) {
  if (!quote) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone:instrument.timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(now)).map(part=>[part.type,part.value]));
  return Math.floor((Date.UTC(+parts.year,+parts.month-1,+parts.day) - Date.parse(`${quote.asOf.slice(0,10)}T00:00:00Z`))/86400000);
}

export function convertGold(usdPerTroyOunce, cnhPerUsd, grams) {
  if (![usdPerTroyOunce, cnhPerUsd, grams].every(value => Number.isFinite(value) && value > 0)) return null;
  const perGram = usdPerTroyOunce * cnhPerUsd / 31.1034768;
  const total = perGram * grams;
  return Number.isFinite(perGram) && Number.isFinite(total) ? { perGram, total } : null;
}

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

export function parseTencent(text, instruments = INSTRUMENTS) {
  const records = new Map([...text.matchAll(/^v_([\w.]+)="([^"\r\n]*)";?\s*$/gm)].map(m => [m[1], m[2]]));
  const result = new Map();
  for (const instrument of instruments) {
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
    } else if (instrument.kind === 'security') {
      const f = raw.split('~'), symbol = instrument.code.slice(2);
      const identity = instrument.market === 'us' ? new RegExp(`^${symbol}\\.[A-Z]{1,4}$`).test(f[2]) : f[2] === symbol;
      const currency = f[{ us: 35, hk: 75, cn: 82 }[instrument.market]];
      const type = f[{ us: 56, hk: 63, cn: 61 }[instrument.market]];
      if (!identity || currency !== { us: 'USD', hk: 'HKD', cn: 'CNY' }[instrument.market] || !['GP', 'GP-A', 'GP-ETF', 'ETF', 'GP-FUND'].includes(type)) continue;
      if (!f[1]?.trim() || f[1].length > 80 || /[\x00-\x1f\x7f]/.test(f[1])) continue;
      q = quote(f[3], f[4], f[32], compactDate(f[30]));
      if (q) Object.assign(q, { name: f[1], currency, historyCode: instrument.market === 'us' ? `us${f[2]}` : instrument.code, securityType: ['ETF', 'GP-ETF'].includes(type) ? 'ETF' : type === 'GP-FUND' ? 'fund' : 'stock' });
    } else {
      const f = raw.split('~');
      if (f[2] !== instrument.expected) continue;
      q = quote(f[3], f[4], f[32], compactDate(f[30]));
    }
    if (q && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(q.asOf)) result.set(instrument.id, q);
  }
  return result;
}
const OFFSHORE_REFERENCE_URLS = [
  'https://latest.currency-api.pages.dev/v1/currencies/usd.json',
  'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json',
];
export const FX_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const FX_FETCH_TIMEOUT_MS = 5000;
const FX_HEDGE_DELAY_MS = 1200;
// The publication date is UTC day granularity, so age is measured from the
// start of that UTC day: today's snapshot is 0-24h old, yesterday's 24-48h.
export function isFreshFxPublication(date, now = Date.now()) {
  if (!validDate(date)) return false;
  const age = now - Date.parse(`${date}T00:00:00Z`);
  return age >= 0 && age <= FX_MAX_AGE_MS;
}
export function parseOffshore(payload, now = Date.now()) {
  const price = number(payload?.usd?.cnh);
  if (!isFreshFxPublication(payload?.date, now) || payload.usd?.usd !== 1 || !(price > 0) || !Number.isFinite(price)) return null;
  return { price, asOf: payload.date, previousClose: null, previousAsOf: null, change: null, changePercent: null };
}
// Currency API publishes its daily snapshot at an irregular UTC hour, so the
// previous publication stays usable until it is 48 hours old. Both mirrors are
// hedged: if the primary is slow, the CDN fallback starts after a short delay,
// and the first fresh success wins within one shared deadline.
function fetchFxReference(parse, message, options = {}) {
  const { signal, fetcher = fetch, now = Date.now(), timeoutMs = FX_FETCH_TIMEOUT_MS, hedgeDelayMs = FX_HEDGE_DELAY_MS } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const deadline = Date.now() + timeoutMs;
    const controllers = [];
    let settled = false, hedgeTimer, next = 0, active = 0, lastError;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer);
      signal?.removeEventListener('abort', onAbort);
      const reason = signal?.aborted ? signal.reason : undefined;
      for (const controller of controllers) if (!controller.signal.aborted) controller.abort(reason);
      settle(value);
    };
    const onAbort = () => finish(reject, signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const start = () => {
      if (settled || next >= OFFSHORE_REFERENCE_URLS.length) return;
      const controller = new AbortController();
      controllers.push(controller);
      active++;
      const remaining = Math.max(1, deadline - Date.now());
      request(OFFSHORE_REFERENCE_URLS[next++], { fetcher, signal: controller.signal, timeoutMs: remaining })
        .then(bytes => {
          const value = parse(JSON.parse(new TextDecoder().decode(bytes)), now);
          if (!value) throw Error(message);
          finish(resolve, value);
        })
        .catch(error => {
          active--;
          if (settled) return;
          lastError = error;
          if (next < OFFSHORE_REFERENCE_URLS.length) {
            clearTimeout(hedgeTimer);
            start();
          } else if (active === 0) {
            finish(reject, lastError);
          }
        });
    };
    start();
    if (OFFSHORE_REFERENCE_URLS.length > 1) {
      hedgeTimer = setTimeout(() => {
        if (!settled && next < OFFSHORE_REFERENCE_URLS.length) start();
      }, Math.max(0, hedgeDelayMs));
    }
  });
}
function fetchOffshore(options = {}) {
  return fetchFxReference(parseOffshore, 'Fresh USD/CNH publication unavailable', options);
}
export const FX_CURRENCIES = {
  CNY: ['人民币', 'Chinese yuan'],
  USD: ['美元', 'US dollar'],
  EUR: ['欧元', 'Euro'],
  JPY: ['日元', 'Japanese yen'],
  GBP: ['英镑', 'British pound'],
  HKD: ['港币', 'Hong Kong dollar'],
  SGD: ['新加坡元', 'Singapore dollar'],
  AUD: ['澳元', 'Australian dollar'],
  CAD: ['加拿大元', 'Canadian dollar'],
  CHF: ['瑞士法郎', 'Swiss franc'],
  NZD: ['新西兰元', 'New Zealand dollar'],
  KRW: ['韩元', 'South Korean won'],
  TWD: ['新台币', 'New Taiwan dollar'],
  THB: ['泰铢', 'Thai baht'],
  MYR: ['林吉特', 'Malaysian ringgit'],
  IDR: ['印尼盾', 'Indonesian rupiah'],
  PHP: ['菲律宾比索', 'Philippine peso'],
  VND: ['越南盾', 'Vietnamese dong'],
  INR: ['印度卢比', 'Indian rupee'],
  ZAR: ['南非兰特', 'South African rand'],
  BRL: ['巴西雷亚尔', 'Brazilian real'],
  SAR: ['沙特里亚尔', 'Saudi riyal'],
  AED: ['阿联酋迪拉姆', 'UAE dirham'],
  TRY: ['土耳其里拉', 'Turkish lira'],
  MXN: ['墨西哥比索', 'Mexican peso'],
  RUB: ['俄罗斯卢布', 'Russian ruble'],
};
// The same Currency API snapshot is a daily reference: only a publication
// within the last 48 hours is accepted, and only curated fiat currencies are exposed.
export function parseFxSnapshot(payload, now = Date.now()) {
  if (!isFreshFxPublication(payload?.date, now)) return null;
  const usd = payload?.usd;
  if (!usd || typeof usd !== 'object' || usd.usd !== 1) return null;
  const rates = {};
  for (const code of Object.keys(FX_CURRENCIES)) {
    const value = code === 'USD' ? 1 : number(usd[code.toLowerCase()]);
    if (Number.isFinite(value) && value > 0) rates[code] = value;
  }
  return Object.keys(rates).length >= 2 ? { date: payload.date, rates } : null;
}
export function convertFx(amount, from, to, rates) {
  if (!Number.isFinite(amount) || amount < 0) return null;
  const fromRate = rates?.[from], toRate = rates?.[to];
  if (!(fromRate > 0) || !(toRate > 0) || !Number.isFinite(fromRate) || !Number.isFinite(toRate)) return null;
  const value = amount / fromRate * toRate;
  return Number.isFinite(value) ? value : null;
}
export function fetchFxSnapshot(options = {}) {
  return fetchFxReference(parseFxSnapshot, 'Fresh FX publication unavailable', options);
}
export function parseHistory(payload, code) {
  if (payload?.code !== 0) return [];
  const rows = payload.data?.[code]?.day;
  if (!Array.isArray(rows)) return [];
  const points = new Map();
  for (const row of rows) if (Array.isArray(row) && validDate(row[0]) && number(row[2]) > 0 && Number.isFinite(number(row[2]))) points.set(row[0], number(row[2]));
  return [...points].sort(([a], [b]) => a.localeCompare(b)).slice(-60).map(([date, close]) => ({ date, close }));
}
async function request(url, { fetcher = fetch, signal, timeoutMs = 8000 } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetcher(url, { signal: combined, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > 1000000) throw Error('Response too large');
  return bytes;
}
export function parseTreasuryYields(payload) {
  const result = new Map();
  if (payload?.success !== true || !Array.isArray(payload.result?.data)) return result;
  const rows = payload.result.data.filter(row => validDate(row?.SOLAR_DATE) || validDate(row?.SOLAR_DATE, true));
  for (const instrument of INSTRUMENTS.filter(i => i.kind === 'yield')) {
    const observations = new Map();
    for (const row of rows) {
      const value = number(row[instrument.field]);
      if (Number.isFinite(value)) observations.set(row.SOLAR_DATE.slice(0, 10), value);
    }
    const [current, previous] = [...observations].sort(([a], [b]) => b.localeCompare(a));
    if (!current) continue;
    result.set(instrument.id, { price: current[1], asOf: current[0], previousClose: previous?.[1] ?? null, previousAsOf: previous?.[0] ?? null, changeBp: previous ? (current[1] - previous[1]) * 100 : null });
  }
  return result;
}

export async function fetchQuotes(options = {}) {
  const selection = options.instruments ?? INSTRUMENTS;
  const codes = selection.filter(i => !['offshore', 'yield'].includes(i.kind)).map(i => i.code).join(',');
  const requests = [];
  if (codes) requests.push({ kind: 'tencent', url: `https://qt.gtimg.cn/q=${codes}` });
  if (selection.some(i => i.kind === 'offshore')) requests.push({ kind: 'offshore' });
  if (selection.some(i => i.kind === 'yield')) requests.push({ kind: 'yield', url: 'https://datacenter.eastmoney.com/api/data/get?type=RPTA_WEB_TREASURYYIELD&sty=ALL&st=SOLAR_DATE&sr=-1&p=1&ps=30' });
  const responses = [];
  let next = 0;
  async function worker() {
    while (next < requests.length) {
      const index = next++;
      try { responses[index] = { status: 'fulfilled', value: requests[index].kind === 'offshore' ? await fetchOffshore(options) : await request(requests[index].url, options) }; }
      catch (reason) { responses[index] = { status: 'rejected', reason }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, requests.length) }, worker));
  const quotes = new Map(), errors = [];
  responses.forEach((response, index) => {
    if (response.status !== 'fulfilled') { errors.push(String(response.reason)); return; }
    try {
      if (requests[index].kind === 'tencent') for (const [id, q] of parseTencent(new TextDecoder('gb18030').decode(response.value), selection)) quotes.set(id, q);
      else if (requests[index].kind === 'yield') for (const [id, q] of parseTreasuryYields(JSON.parse(new TextDecoder().decode(response.value)))) quotes.set(id, q);
      else quotes.set('usd-cnh', response.value);
    } catch (error) { errors.push(String(error)); }
  });
  return { quotes, errors };
}
export async function fetchHistory(instrument, options = {}) {
  if (!instrument.history || (instrument.kind === 'security' && !instrument.historyCode)) return [];
  const code = instrument.historyCode ?? instrument.code;
  const url = new URL('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get');
  url.searchParams.set('param', `${code},day,,,60,${instrument.kind === 'security' ? '' : 'qfq'}`);
  return parseHistory(JSON.parse(new TextDecoder().decode(await request(url, options))), code);
}
