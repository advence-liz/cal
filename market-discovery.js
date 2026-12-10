import { INSTRUMENTS, exactInstruments, instrumentFor, fetchQuotes, MAX_FAVORITES } from './market-data.js';
import { t, getLanguage } from './i18n.js';

const make = (tag, text) => { const element = document.createElement(tag); if (text !== undefined) element.textContent = text; return element; };
export function setupDiscovery(model, accept) {
  const input = document.querySelector('#market-search');
  const market = document.querySelector('#market-search-market');
  const results = document.querySelector('#market-search-results');
  const status = document.querySelector('#market-search-status');
  let controller, timer, generation = 0, rows = [], message = 'idle', fallback = false;
  function render() {
    results.setAttribute('aria-label', t('搜索结果', 'Search results'));
    for (const {instrument,quote,name,meta,value,view,add} of rows) {
      const saved = model.ids.includes(instrument.id);
      name.textContent = t(...instrument.name);
      const type = instrument.securityType === 'ETF' ? 'ETF' : instrument.securityType === 'fund' ? t('基金','Fund') : instrument.kind === 'security' ? t('股票','Stock') : t('指标','Indicator');
      meta.textContent = `${instrument.code} · ${type} · ${t(...instrument.source)}${quote ? `\n${quote.asOf} (${instrument.timeZone}) · ${t('可能延迟','May be delayed')}` : ` · ${t('报价或币种/类型未验证，暂不可添加','Quote or currency/type unverified; cannot add')}`}`;
      value.textContent = quote ? `${new Intl.NumberFormat(getLanguage(),{maximumFractionDigits:instrument.digits}).format(quote.price)} ${t(...instrument.unit)}` : '—';
      view.textContent = t('查看','View');
      view.disabled = !quote;
      add.textContent = saved ? t('已加入','Saved') : t('加入自选','Add favorite');
      add.disabled = saved || !quote || !navigator.onLine || Boolean(model.user && (!model.ready || model.busy));
      add.setAttribute('aria-label',`${t('加入自选','Add favorite')} · ${t(...instrument.name)}`);
    }
    status.textContent = !navigator.onLine ? t('离线，搜索与新增暂停；已保存自选仍可移除。','Offline; search and adding are paused. Saved guest favorites can still be removed.') : message === 'loading' ? t('搜索并验证报价…','Searching and verifying quotes…') : model.status === 'limit' ? t(`最多 ${MAX_FAVORITES} 项，请先移除一项再添加。`,`Limit of ${MAX_FAVORITES} favorites. Remove one before adding.`) : message === 'error' ? t('保存未确认，请检查账户状态后重试。','Save unconfirmed. Check your account status and retry.') : message === 'saved' ? model.user ? t('自选已同步到云端。','Favorites synced to your account.') : t('自选已保存在本机。','Favorites saved in this browser.') : message === 'invalid' ? t('请输入 2–40 字的名称或代码。','Enter a name or code of 2–40 characters.') : fallback ? t('名称搜索暂不可用，已按代码直接验证；也可稍后重试名称搜索。','Name search unavailable; exact codes were checked directly. Retry name search later.') : message === 'done' ? rows.length ? t(`找到 ${rows.length} 项；价格可能延迟，核对币种和时间后再添加。`,`${rows.length} results. Quotes may be delayed; check currency and timestamp before adding.`) : t('没有找到支持的品种，请换名称、代码或市场。','No supported instruments found. Try another name, code or market.') : '';
  }
  function cancel() { clearTimeout(timer); controller?.abort(); generation++; }
  async function search() {
    cancel();
    const query = input.value.trim(), current = generation;
    rows = []; results.replaceChildren(); fallback = false;
    if (query.length < 2 || !/^[\p{L}\p{N} .&-]{2,40}$/u.test(query)) { message = query ? 'invalid' : 'idle'; render(); return; }
    if (!navigator.onLine || document.hidden) { render(); return; }
    message = 'loading'; render(); controller = new AbortController();
    const signal = controller.signal;
    const candidates = new Map(INSTRUMENTS.filter(instrument => [...instrument.name,instrument.id,instrument.code].some(value=>value.toLowerCase().includes(query.toLowerCase()))).map(instrument=>[instrument.id,instrument]));
    for (const instrument of exactInstruments(query)) candidates.set(instrument.id,instrument);
    let unavailable = false;
    if (market.value !== 'preset') {
      try {
        const endpoint = new URL('/api/market/search',model.accountOrigin || location.origin);
        endpoint.searchParams.set('q',query);
        const response = await fetch(endpoint,{credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])});
        if (!response.ok) throw Error('Search unavailable');
        const data = await response.json();
        if (!Array.isArray(data.items) || data.items.length > 10) throw Error('Invalid search response');
        for (const item of data.items) { const instrument = instrumentFor(item?.id); if (instrument?.kind === 'security') candidates.set(instrument.id,instrument); }
      } catch { unavailable = true; }
    }
    if (signal.aborted || current !== generation) return;
    fallback = unavailable;
    const selection = [...candidates.values()].filter(instrument=>market.value === 'all' || (instrument.market || 'preset') === market.value).slice(0,10);
    const data = await fetchQuotes({instruments:selection,signal});
    if (signal.aborted || current !== generation) return;
    for (const candidate of selection) {
      const quote = data.quotes.get(candidate.id), instrument = instrumentFor(candidate.id,quote);
      const row = make('li'); row.className = 'market-search-result';
      const identity = make('div'), name = make('strong'), meta = make('small'); identity.append(name,meta);
      const actions = make('div'); actions.className = 'market-search-actions';
      const value = make('span'); value.className = 'market-search-price';
      const view = make('button'), add = make('button'); view.type = add.type = 'button';
      view.dataset.searchView = add.dataset.searchAdd = instrument.id;
      view.addEventListener('click',()=>accept(instrument,quote,true));
      add.addEventListener('click',async()=>{
        accept(instrument,quote,false);
        const saved = await model.toggle(instrument.id);
        message = saved ? 'saved' : 'error'; render();
      });
      actions.append(value,view,add); row.append(identity,actions); results.append(row);
      rows.push({instrument,quote,name,meta,value,view,add});
    }
    message = 'done'; render();
  }
  function queue() { cancel(); rows = []; results.replaceChildren(); message = input.value ? 'loading' : 'idle'; render(); if (input.value) timer = setTimeout(()=>void search(),400); }
  input.addEventListener('input',queue);
  market.addEventListener('change',()=>void search());
  document.querySelector('#market-search-form').addEventListener('submit',event=>{event.preventDefault();void search();});
  document.querySelector('#market-search-clear').addEventListener('click',()=>{input.value='';queue();input.focus();});
  for (const button of document.querySelectorAll('[data-search-query]')) button.addEventListener('click',()=>{input.value=button.dataset.searchQuery;market.value='all';void search();});
  window.addEventListener('offline',()=>{cancel();render();});
  window.addEventListener('online',()=>{if(input.value)void search();else render();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)cancel();else if(input.value)void search();});
  window.addEventListener('pagehide',cancel);
  window.addEventListener('pageshow',event=>{if(event.persisted && input.value)void search();});
  new MutationObserver(render).observe(document.documentElement,{attributes:true,attributeFilter:['lang']});
  render(); return render;
}
