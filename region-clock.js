// A reference clock, independent of the date used for the calendar grid.
export const CLOCK_ZONES = {
  CN: { timeZone: 'Asia/Shanghai', city: ['北京', 'Beijing'] },
  US: { timeZone: 'America/New_York', city: ['纽约（美东）', 'New York (ET)'] },
  SG: { timeZone: 'Asia/Singapore', city: ['新加坡', 'Singapore'] },
  JP: { timeZone: 'Asia/Tokyo', city: ['东京', 'Tokyo'] },
  GB: { timeZone: 'Europe/London', city: ['伦敦', 'London'] },
  FR: { timeZone: 'Europe/Paris', city: ['巴黎', 'Paris'] },
  ZA: { timeZone: 'Africa/Johannesburg', city: ['约翰内斯堡', 'Johannesburg'] },
  US_WEST: { timeZone: 'America/Los_Angeles', city: ['洛杉矶（美西）', 'Los Angeles (PT)'] },
  DE: { timeZone: 'Europe/Berlin', city: ['柏林', 'Berlin'] },
  IN: { timeZone: 'Asia/Kolkata', city: ['新德里', 'New Delhi'] },
  BR: { timeZone: 'America/Sao_Paulo', city: ['圣保罗', 'São Paulo'] },
  AU: { timeZone: 'Australia/Sydney', city: ['悉尼', 'Sydney'] },
  SA: { timeZone: 'Asia/Riyadh', city: ['利雅得', 'Riyadh'] },
  UTC: { timeZone: 'UTC', city: ['协调世界时', 'UTC'] },
};

export const AUTO_CLOCK_ZONE = 'auto';
export function clockZoneFor(region, preference) {
  if (Object.hasOwn(CLOCK_ZONES, preference)) return preference;
  return Object.hasOwn(CLOCK_ZONES, region) ? region : 'CN';
}

export function clockPreferences(value) {
  let preferences;
  try { preferences = JSON.parse(value); } catch { preferences = [value]; }
  const zones = Array.isArray(preferences) ? [...new Set(preferences.filter(zone =>
    typeof zone === 'string' && (zone === AUTO_CLOCK_ZONE || Object.hasOwn(CLOCK_ZONES, zone))
  ))] : [];
  return zones.length ? zones : [AUTO_CLOCK_ZONE];
}

export function clockZonesFor(region, preferences) {
  return [...new Set(preferences.map(zone => clockZoneFor(region, zone)))];
}

// Currency scope for the exchange-rate calculator follows the displayed clock
// time zones. UTC has no national currency, so it maps to the USD reference.
export const TIME_ZONE_CURRENCIES = {
  'Asia/Shanghai': 'CNY',
  'America/New_York': 'USD',
  'Asia/Singapore': 'SGD',
  'Asia/Tokyo': 'JPY',
  'Europe/London': 'GBP',
  'Europe/Paris': 'EUR',
  'Africa/Johannesburg': 'ZAR',
  'America/Los_Angeles': 'USD',
  'Europe/Berlin': 'EUR',
  'Asia/Kolkata': 'INR',
  'America/Sao_Paulo': 'BRL',
  'Australia/Sydney': 'AUD',
  'Asia/Riyadh': 'SAR',
  UTC: 'USD',
};
export function clockZoneCurrencies(zones) {
  const currencies = [...new Set(zones.map(zone => TIME_ZONE_CURRENCIES[CLOCK_ZONES[zone]?.timeZone]).filter(Boolean))];
  return currencies.length ? currencies : ['USD'];
}
export function defaultCurrencyPair(currencies) {
  const list = [...new Set((currencies ?? []).filter(code => typeof code === 'string' && code))];
  const from = list[0] ?? 'USD';
  return { from, to: list.find(code => code !== from) ?? (from === 'USD' ? 'CNY' : 'USD') };
}

const detailFormatters = new Map();
export function clockDetails(region, instant = new Date()) {
  if (!detailFormatters.has(region)) {
    detailFormatters.set(region, new Intl.DateTimeFormat('en-CA', {
      timeZone: CLOCK_ZONES[region].timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }));
  }
  const parts = Object.fromEntries(detailFormatters.get(region).formatToParts(instant).map(({ type, value }) => [type, value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const wallTime = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  return {
    date,
    weekday: new Date(`${date}T00:00:00Z`).getUTCDay(),
    offsetMinutes: wallTime / 60000 - Math.floor(instant.getTime() / 60000),
  };
}

const formatters = new Map();
export function regionClock(region, instant = new Date()) {
  if (!formatters.has(region)) {
    formatters.set(region, new Intl.DateTimeFormat('en-GB', {
      timeZone: CLOCK_ZONES[region].timeZone,
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset',
    }));
  }
  const parts = Object.fromEntries(formatters.get(region).formatToParts(instant).map(({ type, value }) => [type, value]));
  const offset = parts.timeZoneName.replace(/^GMT/, 'UTC').replace('-', '−');
  return { time: `${parts.hour}:${parts.minute}`, offset: offset === 'UTC+0' ? 'UTC' : offset };
}
