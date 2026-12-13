import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPageviewTracker,bootstrapAnalytics} from '../analytics.js';
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(overrides={}){
  const events=[],values=new Map();
  const options={production:true,hostname:'moyu-calendar.onrender.com',uuid:randomUUID,storage:{getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value)},send:async event=>{events.push(event);},...overrides};
  return {events,values,options,track:createPageviewTracker(options)};
}
test('public entries normalize home, ignore hashes/private paths and keep distinct page events',async()=>{
  const f=fixture(); f.track('/'); f.track('/index.html'); await flush();
  f.track('/market.html'); await flush(); f.track('/market.html'); f.track('/admin.html'); f.track('/analytics.html'); f.track('/cli.html'); f.track('/guide.html?email=private'); await flush();
  f.track('/guide.html'); await flush();
  assert.deepEqual(f.events.map(e=>e.path),['/','/market.html','/guide.html']);
  assert.equal(new Set(f.events.map(e=>e.eventId)).size,3); assert.equal(new Set(f.events.map(e=>e.visitorId)).size,1);
  assert.deepEqual(Object.keys(f.events[0]).sort(),['eventId','path','referrer','visitorId']);
});
test('Pages prefix is stripped, actual bfcache reentry counts but repeated route state does not',async()=>{
  const f=fixture({basePath:'/cal/'}); f.track('/cal/index.html'); await flush(); f.track('/cal/index.html'); f.track('/cal/index.html',{reentry:true}); await flush(); f.track('/other/market.html');
  assert.deepEqual(f.events.map(e=>e.path),['/','/']); assert.notEqual(f.events[0].eventId,f.events[1].eventId);
});
test('disabled, localhost, DNT and GPC never access storage, generate IDs or send',async()=>{
  for(const extra of [{production:false},{hostname:'localhost'},{hostname:'127.0.0.1'},{doNotTrack:'1'},{doNotTrack:'yes'},{globalPrivacyControl:true}]){
    const forbidden=()=>{assert.fail('privacy gate reached storage/transport/UUID');}; const f=fixture({...extra,uuid:forbidden,storage:{getItem:forbidden,setItem:forbidden},send:forbidden}); f.track('/'); await flush();
  }
});
test('storage persists a random visitor across documents without tying it to an account',async()=>{
  const first=fixture();first.track('/');await flush(); const next=fixture({storage:first.options.storage});next.track('/');await flush();
  assert.equal(next.events[0].visitorId,first.events[0].visitorId);assert.notEqual(next.events[0].eventId,first.events[0].eventId);
});
test('blocked/corrupt storage falls back to a page-lifetime visitor; missing secure randomness drops',async()=>{
  const broken=()=>{throw Error('blocked');};const f=fixture({storage:{getItem:broken,setItem:broken}});f.track('/');await flush();f.track('/guide.html');await flush();assert.equal(f.events[0].visitorId,f.events[1].visitorId);
  const corrupt=fixture({storage:{getItem:()=> 'user@example.test',setItem:broken}});corrupt.track('/');await flush();assert.match(corrupt.events[0].visitorId,/^[0-9a-f-]{36}$/);
  const missing=fixture({uuid:broken});missing.track('/');await flush();assert.equal(missing.events.length,0);
});
test('referrers contain only external DNS hostname, never query/userinfo/IP or own origins',async()=>{
  for(const [referrer,expected] of [['https://search.example.test/find?email=private#secret','search.example.test'],['https://user:secret@search.example.test/path',''],['https://127.0.0.1/path',''],['https://[::1]/path',''],['https://moyu-calendar.onrender.com/market.html',''],['https://advence-liz.github.io/cal/',''],['javascript:alert(1)','']]){
    const f=fixture({referrer});f.track('/');await flush();assert.equal(f.events[0].referrer,expected);
  }
});
test('network retries are bounded and reuse the same immutable event ID',async()=>{
  const attempts=[];const f=fixture({send:async e=>{attempts.push(e);throw Error('offline');}});f.track('/');await flush();assert.equal(attempts.length,2);assert.equal(attempts[0],attempts[1]);assert.equal(Object.isFrozen(attempts[0]),true);
});
test('two pending events impose backpressure without building a navigation queue',async()=>{
  const events=[],release=[];const f=fixture({send:event=>{events.push(event);return new Promise(resolve=>release.push(resolve));}});
  f.track('/');f.track('/market.html');f.track('/guide.html');await flush();assert.equal(events.length,2);release.forEach(resolve=>resolve());await flush();assert.equal(events.length,2);f.track('/guide.html',{reentry:true});await flush();assert.equal(events.length,3);release.at(-1)();
});
function bootFixture({enabled=true,origin='https://moyu-calendar.onrender.com',url='https://advence-liz.github.io/cal/market.html?email=private#nasdaq',extra={}}={}){
  const requests=[],listeners=new Map();let generated=0;
  const options={url,scriptURL:new URL('analytics.js',url).href,getPath:()=>new URL(url).pathname,uuid:()=>{generated++;return randomUUID();},storage:{getItem:()=>null,setItem:()=>{}},listen:(name,handler)=>listeners.set(name,handler),request:async (target,init)=>{requests.push({url:String(target),init});return {ok:true,json:async()=>String(target).endsWith('account-config.json')?{origin}:{enabled}};},...extra};
  return {options,requests,listeners,generated:()=>generated};
}
test('bootstrap waits for production opt-in and sends no cookies, account headers or query data',async()=>{
  const f=bootFixture();await bootstrapAnalytics(f.options);await flush();assert.equal(f.requests[0].url,'https://advence-liz.github.io/cal/account-config.json');assert.equal(f.requests[1].url,'https://moyu-calendar.onrender.com/api/analytics/config');assert.equal(f.requests[2].url,'https://moyu-calendar.onrender.com/api/analytics/pageview');
  for(const r of f.requests){assert.equal(r.init.credentials,'omit');assert.equal(r.init.referrerPolicy,'no-referrer');assert.equal(r.init.redirect,'error');assert.ok(r.init.signal);assert.ok(!r.url.includes('email='));}
  const sent=f.requests[2];assert.equal(sent.init.keepalive,true);assert.deepEqual(sent.init.headers,{'Content-Type':'application/json'});assert.equal(JSON.parse(sent.init.body).path,'/market.html');assert.ok(f.listeners.has('pageshow'));assert.ok(f.listeners.has('popstate'));
});
test('off configuration causes no visitor storage or ID generation',async()=>{
  const f=bootFixture({enabled:false});await bootstrapAnalytics(f.options);await flush();assert.equal(f.requests.length,2);assert.equal(f.generated(),0);
});
test('unknown hosts, foreign script scopes and privacy signals skip even configuration requests',async()=>{
  for(const extra of [{url:'http://localhost:8127/'},{url:'https://example.test/'},{scriptURL:'https://evil.example/analytics.js'},{scriptURL:'https://advence-liz.github.io/other/analytics.js'},{doNotTrack:'1'},{globalPrivacyControl:true}]){
    const f=bootFixture({extra});await bootstrapAnalytics(f.options);await flush();assert.equal(f.requests.length,0);assert.equal(f.generated(),0);
  }
});
test('paused collection keeps the module enabled but does not generate visitors or send events',async()=>{
 const f=bootFixture({extra:{request:async(target,init)=>{f.requests.push({url:String(target),init});return {ok:true,json:async()=>String(target).endsWith('account-config.json')?{origin:'https://moyu-calendar.onrender.com'}:{enabled:true,collectionEnabled:false}};}}});
 await bootstrapAnalytics(f.options);await flush();assert.equal(f.requests.length,2);assert.equal(f.generated(),0);
});

test('an untrusted account origin never receives a configuration or pageview request',async()=>{
  const f=bootFixture({origin:'https://evil.example'});await bootstrapAnalytics(f.options);await flush();assert.equal(f.requests.length,1);assert.equal(f.generated(),0);
});
