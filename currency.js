// Homepage exchange-rate calculator. The default currency range follows the
// clock time zones (default: the holiday region's time zone), and conversions
// use the same daily Currency API snapshot as the market page.
import { getLanguage, t } from './i18n.js';
import { FX_CURRENCIES, convertFx, fetchFxSnapshot, isFreshFxPublication } from './market-data.js';
import { clockZoneCurrencies, defaultCurrencyPair } from './region-clock.js';

const todayUtc = () => new Date(Date.now()).toISOString().slice(0, 10);

export function setupCurrencyConverter() {
  const card = document.querySelector('#currencyCard');
  if (!card) return;
  const form = document.querySelector('#fxForm');
  const amount = document.querySelector('#fxAmount');
  const fromSelect = document.querySelector('#fxFrom');
  const toSelect = document.querySelector('#fxTo');
  const swap = document.querySelector('#fxSwap');
  const result = document.querySelector('#fxResult');
  const rate = document.querySelector('#fxRate');
  const status = document.querySelector('#fxStatus');
  const date = document.querySelector('#fxDate');
  const scope = document.querySelector('#fxScope');

  const state = {
    zonesKey: '', lang: '', currencies: ['USD'], from: 'USD', to: 'CNY',
    snapshot: null, loading: false, error: false,
  };
  let running = true, controller, timer, requestGeneration = 0;

  const formatValue = value => new Intl.NumberFormat(getLanguage(), {
    minimumFractionDigits: 2, maximumFractionDigits: 6,
  }).format(value);

  function currencyLabel(code) {
    const name = FX_CURRENCIES[code];
    return name ? `${code} · ${t(...name)}` : code;
  }

  function rebuildOptions() {
    state.lang = getLanguage();
    const scoped = state.currencies.filter(code => FX_CURRENCIES[code]);
    const rest = Object.keys(FX_CURRENCIES).filter(code => !scoped.includes(code));
    const makeGroups = selected => {
      const groups = [];
      for (const [label, codes] of [
        [t('时钟时区货币', 'Clock time zone currencies'), scoped],
        [t('其他货币', 'Other currencies'), rest],
      ]) {
        if (!codes.length) continue;
        const group = document.createElement('optgroup');
        group.label = label;
        for (const code of codes) {
          const option = document.createElement('option');
          option.value = code;
          option.textContent = currencyLabel(code);
          option.selected = code === selected;
          group.append(option);
        }
        groups.push(group);
      }
      return groups;
    };
    fromSelect.replaceChildren(...makeGroups(state.from));
    toSelect.replaceChildren(...makeGroups(state.to));
    fromSelect.value = state.from;
    toSelect.value = state.to;
  }

  const activeSnapshot = () => state.snapshot && isFreshFxPublication(state.snapshot.date) ? state.snapshot : null;

  function render() {
    if (state.lang !== getLanguage()) rebuildOptions();
    const setStatus = (message, kind = 'info') => {
      status.textContent = message;
      status.dataset.kind = kind;
    };
    scope.textContent = t(
      `默认范围跟随时钟时区：${state.currencies.join('、')}（可手动调整）`,
      `Default range follows the clock time zones: ${state.currencies.join(', ')}. You can adjust it.`,
    );
    card.setAttribute('aria-busy', String(state.loading));
    amount.setAttribute('aria-invalid', 'false');
    const snapshot = activeSnapshot();
    const expired = Boolean(state.snapshot && !isFreshFxPublication(state.snapshot.date));
    result.textContent = '—';
    rate.textContent = '';
    date.textContent = state.snapshot
      ? t(`数据发布日期 (UTC)：${state.snapshot.date}`, `Publication date (UTC): ${state.snapshot.date}`)
      : '';
    if (!navigator.onLine) {
      setStatus(t('离线，暂不换算；联网后自动更新。', 'Offline; conversion is paused until reconnected.'), 'error');
      return;
    }
    if (expired) {
      setStatus(t('汇率快照已超过 48 小时未更新，暂不换算；等待最新快照。', 'FX snapshot is over 48 hours old. Conversion paused until a newer snapshot is available.'), 'error');
      return;
    }
    if (state.error) {
      setStatus(t('汇率更新失败，暂不换算。', 'FX update failed. Conversion paused.'), 'error');
      return;
    }
    if (!snapshot) {
      setStatus(state.loading ? t('正在获取汇率…', 'Loading FX rates…') : t('汇率数据暂不可用。', 'FX reference unavailable.'), state.loading ? 'info' : 'error');
      return;
    }
    if (!(snapshot.rates[state.from] > 0) || !(snapshot.rates[state.to] > 0)) {
      setStatus(t('所选币种暂无参考汇率。', 'Reference rate unavailable for the selected currency.'), 'error');
      return;
    }
    if (!Number.isFinite(amount.valueAsNumber) || amount.valueAsNumber < 0) {
      amount.setAttribute('aria-invalid', 'true');
      setStatus(t('请输入不小于 0 的有效金额。', 'Enter a valid amount of 0 or more.'), 'error');
      return;
    }
    const value = convertFx(amount.valueAsNumber, state.from, state.to, snapshot.rates);
    const unit = convertFx(1, state.from, state.to, snapshot.rates);
    const inverse = convertFx(1, state.to, state.from, snapshot.rates);
    if (value == null || unit == null || inverse == null) {
      amount.setAttribute('aria-invalid', 'true');
      setStatus(t('金额过大或无法换算。', 'Amount too large or cannot be converted.'), 'error');
      return;
    }
    result.textContent = `${formatValue(value)} ${state.to}`;
    rate.textContent = `1 ${state.from} = ${formatValue(unit)} ${state.to} · 1 ${state.to} = ${formatValue(inverse)} ${state.from}`;
    if (state.loading) setStatus(t('正在更新，当前为上次参考值。', 'Updating; showing the previous reference.'), 'info');
    else if (snapshot.date !== todayUtc()) setStatus(t('Currency API 日频参考（最新已发布快照），非实时换汇价。', 'Currency API daily reference (latest published snapshot), not a live exchange rate.'), 'ready');
    else setStatus(t('Currency API 日频参考，非实时换汇价。', 'Currency API daily reference, not a live exchange rate.'), 'ready');
  }

  function schedule() {
    clearTimeout(timer);
    if (!running || document.hidden) return;
    const snapshot = activeSnapshot();
    if (snapshot && !state.error) {
      if (snapshot.date === todayUtc()) {
        const delay = Date.parse(`${snapshot.date}T00:00:00Z`) + 86400000 - Date.now() + 1000;
        timer = setTimeout(() => { void refresh(); }, Math.max(1000, delay));
      } else {
        // The latest publication is from an earlier UTC day; poll for today's snapshot.
        timer = setTimeout(() => { void refresh(); }, 15 * 60 * 1000);
      }
    } else if (navigator.onLine) {
      timer = setTimeout(() => { void refresh(); }, 60000);
    }
  }

  async function refresh() {
    clearTimeout(timer);
    if (!running || state.loading) return;
    if (!navigator.onLine) { render(); return; }
    const generation = ++requestGeneration;
    controller = new AbortController();
    state.loading = true;
    render();
    try {
      const snapshot = await fetchFxSnapshot({ signal: controller.signal, now: Date.now() });
      if (generation !== requestGeneration) return;
      state.snapshot = snapshot;
      state.error = false;
    } catch {
      if (generation !== requestGeneration) return;
      state.error = true;
    }
    state.loading = false;
    render();
    schedule();
  }

  function abort() {
    requestGeneration++;
    controller?.abort();
    controller = null;
    state.loading = false;
    clearTimeout(timer);
  }

  form.addEventListener('submit', event => { event.preventDefault(); render(); });
  amount.addEventListener('input', render);
  fromSelect.addEventListener('change', () => { state.from = fromSelect.value; render(); });
  toSelect.addEventListener('change', () => { state.to = toSelect.value; render(); });
  swap.addEventListener('click', () => {
    [state.from, state.to] = [state.to, state.from];
    fromSelect.value = state.from;
    toSelect.value = state.to;
    render();
  });

  window.addEventListener('cal:clock-zones', event => {
    const zones = event.detail?.zones;
    if (!Array.isArray(zones) || !zones.length) return;
    const key = zones.join(',');
    if (key === state.zonesKey) return;
    state.zonesKey = key;
    state.currencies = clockZoneCurrencies(zones);
    const pair = defaultCurrencyPair(state.currencies);
    state.from = pair.from;
    state.to = pair.to;
    rebuildOptions();
    render();
  });

  new MutationObserver(render).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  window.addEventListener('online', () => { if (running && !document.hidden) void refresh(); });
  window.addEventListener('offline', () => { abort(); render(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) abort();
    else if (running) {
      if (!activeSnapshot() || state.error || state.snapshot?.date !== todayUtc()) void refresh();
      else schedule();
    }
  });
  window.addEventListener('pagehide', () => { running = false; abort(); });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    running = true;
    if (!activeSnapshot() || state.error || state.snapshot?.date !== todayUtc()) void refresh();
    else schedule();
  });

  rebuildOptions();
  render();
  void refresh();
}
