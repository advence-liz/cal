import { makeRunner } from './test-harness.js';

export async function runTests() {
  const { results, checkAsync, eq } = makeRunner();
  await checkAsync('北京时间与新加坡时间同为 UTC+8，跨午夜正确显示 00:00', async () => {
    const { regionClock } = await import('./region-clock.js');
    const instant = new Date('2026-11-24T16:00:00Z');
    eq(regionClock('CN', instant), { time: '00:00', offset: 'UTC+8' });
    eq(regionClock('SG', instant), { time: '00:00', offset: 'UTC+8' });
  });
  await checkAsync('纽约在夏令时切换点从 01:59 跳到 03:00，偏移也随之变更', async () => {
    const { regionClock } = await import('./region-clock.js');
    eq(regionClock('US', new Date('2026-03-08T06:59:00Z')), { time: '01:59', offset: 'UTC−5' });
    eq(regionClock('US', new Date('2026-03-08T07:00:00Z')), { time: '03:00', offset: 'UTC−4' });
  });
  await checkAsync('跟随假期地区或手动覆盖，支持 UTC 和半小时时区', async () => {
    const { regionClock, clockZoneFor } = await import('./region-clock.js');
    eq(clockZoneFor('JP', 'auto'), 'JP');
    eq(clockZoneFor('GB', 'US_WEST'), 'US_WEST');
    eq(clockZoneFor('SG', 'invalid'), 'SG');
    const instant = new Date('2026-11-24T16:00:00Z');
    eq(regionClock('UTC', instant), { time: '16:00', offset: 'UTC' });
    eq(regionClock('IN', instant), { time: '21:30', offset: 'UTC+5:30' });
    eq(regionClock('JP', instant), { time: '01:00', offset: 'UTC+9' });
    eq(regionClock('GB', new Date('2026-07-01T12:00:00Z')), { time: '13:00', offset: 'UTC+1' });
  });
  await checkAsync('多时区偏好兼容旧选择，过滤无效项并保留顺序', async () => {
    const { clockPreferences, clockZonesFor } = await import('./region-clock.js');
    eq(clockPreferences('US_WEST'), ['US_WEST']);
    eq(clockPreferences('auto'), ['auto']);
    eq(clockPreferences('[{"toString":null},null,"US"]'), ['US']);
    eq(clockPreferences('["auto","US","IN","US","invalid"]'), ['auto', 'US', 'IN']);
    for (const value of [null, '', '[]', '{}', 'null', '[null,"invalid"]']) {
      eq(clockPreferences(value), ['auto']);
    }
    eq(clockZonesFor('CN', ['auto', 'CN', 'US', 'IN']), ['CN', 'US', 'IN']);
    eq(clockZonesFor('JP', ['auto', 'CN', 'US']), ['JP', 'CN', 'US']);
  });
  await checkAsync('对比时钟保留各自日期、星期与半小时时差', async () => {
    const { clockDetails } = await import('./region-clock.js');
    const instant = new Date('2026-11-24T16:00:00Z');
    eq(clockDetails('CN', instant), { date: '2026-11-25', weekday: 3, offsetMinutes: 480 });
    eq(clockDetails('US', instant), { date: '2026-11-24', weekday: 2, offsetMinutes: -300 });
    eq(clockDetails('IN', instant), { date: '2026-11-24', weekday: 2, offsetMinutes: 330 });
    eq(clockDetails('IN', instant).offsetMinutes - clockDetails('CN', instant).offsetMinutes, -150);
  });
  await checkAsync('跨年和夏令时不会使用固定时差', async () => {
    const { clockDetails } = await import('./region-clock.js');
    eq(clockDetails('JP', new Date('2026-12-31T16:00:00Z')), { date: '2027-01-01', weekday: 5, offsetMinutes: 540 });
    eq(clockDetails('US', new Date('2026-03-08T06:59:59Z')).offsetMinutes, -300);
    eq(clockDetails('US', new Date('2026-03-08T07:00:00Z')).offsetMinutes, -240);
    eq(clockDetails('GB', new Date('2026-07-01T12:00:00Z')).offsetMinutes, 60);
  });
  await checkAsync('汇率默认范围由时钟时区映射为货币，并对齐首个时区', async () => {
    const { clockZoneCurrencies, defaultCurrencyPair } = await import('./region-clock.js');
    eq(clockZoneCurrencies(['CN']), ['CNY']);
    eq(clockZoneCurrencies(['CN', 'US', 'IN']), ['CNY', 'USD', 'INR']);
    eq(clockZoneCurrencies(['FR', 'DE', 'US_WEST']), ['EUR', 'USD']);
    eq(clockZoneCurrencies(['UTC']), ['USD']);
    eq(clockZoneCurrencies(['invalid']), ['USD']);
    eq(defaultCurrencyPair(['CNY']), { from: 'CNY', to: 'USD' });
    eq(defaultCurrencyPair(['CNY', 'USD', 'INR']), { from: 'CNY', to: 'USD' });
    eq(defaultCurrencyPair(['USD', 'EUR']), { from: 'USD', to: 'EUR' });
    eq(defaultCurrencyPair(['USD']), { from: 'USD', to: 'CNY' });
  });
  return results;
}
