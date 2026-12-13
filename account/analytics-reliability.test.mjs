import assert from 'node:assert/strict';
import test from 'node:test';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createAnalyticsApi,ANALYTICS_CLOCK_SQL} from './analytics.mjs';
const today=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
const aggregate={pv:'1',uv:'1',daily:[{date:today,pv:1,uv:1}],pages:[{path:'/',pv:1,uv:1}],sources:[{referrer:'',pv:1,uv:1}]};
const storageError=code=>Object.assign(Error('private-email@example.test token=private-session-value'),{code});
const event=()=>({eventId:randomUUID(),visitorId:randomUUID(),path:'/'});
class Client extends EventEmitter{
 constructor(pool){super();this.pool=pool;this.queries=[];this.releases=[];this.ended=false;pool.clients.push(this);}
 async query(sql,params){
  this.queries.push(sql);if(sql.startsWith('BEGIN')){this.readOnly=sql.includes('READ ONLY');if(this.readOnly)this.attempt=++this.pool.readAttempts;}
  let abort;
  try{
   const response=await Promise.race([Promise.resolve().then(()=>this.pool.hook?.(this,sql,params)),new Promise((_,reject)=>{abort=reject;this.abort=reject;})]);
   if(response!==undefined)return response;
   if(sql===ANALYTICS_CLOCK_SQL)return {rows:[{today,now:new Date(),minuteBucket:new Date(),dayBucket:new Date()}]};
   if(sql.includes('pg_try_advisory_xact_lock'))return {rows:[{locked:false}]};
   if(sql.includes('MATERIALIZED'))return {rows:[aggregate]};
   if(sql.startsWith('SELECT count(*)'))return {rows:[{pv:'1',uv:'1'}]};
   if(sql.startsWith('WITH days'))return {rows:aggregate.daily};
   if(sql.startsWith('SELECT path,'))return {rows:aggregate.pages};
   if(sql.startsWith('SELECT referrer,'))return {rows:aggregate.sources};
   return {rows:[],rowCount:1};
  }finally{if(this.abort===abort)this.abort=null;}
 }
 async end(){this.ended=true;this.abort?.(storageError('ECONNRESET'));}
 release(destroy){this.releases.push(Boolean(destroy));if(destroy)void this.end();}
}
class FakePool extends EventEmitter{
 clients=[];readAttempts=0;
 async connect(){if(this.connectHook)return this.connectHook();return new Client(this);}
}
async function fixture(options={}){
 const pool=new FakePool(),logs=[];const api=createAnalyticsApi({pool,enabled:true,production:true,log:message=>logs.push(message),...options});await api.ready;return {pool,logs,api};
}
async function bounded(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Public operation did not respect its deadline')),250);})]);}finally{clearTimeout(timer);}}
const reads=pool=>pool.clients.filter(client=>client.readOnly);
test('one materialized SQL statement aggregates the whole report without changing interval UV',async()=>{
 const {pool,api}=await fixture();try{const data=await api.summary();assert.equal(data.pv,1);assert.equal(data.uv,1);const queries=reads(pool).flatMap(client=>client.queries).filter(sql=>sql.includes('cal_analytics_events'));assert.equal(queries.length,1);assert.match(queries[0],/filtered AS MATERIALIZED/);assert.deepEqual(data.pages,aggregate.pages);assert.deepEqual(data.sources,aggregate.sources);}finally{await api.stop();}
});
test('a classified transient read failure retries once using a fresh connection',async()=>{
 const {pool,api}=await fixture();pool.hook=(client,sql)=>{if(client.readOnly&&client.attempt===1&&sql===ANALYTICS_CLOCK_SQL)throw storageError('ECONNRESET');};
 try{assert.equal((await api.summary()).pv,1);assert.equal(reads(pool).length,2);assert.deepEqual(reads(pool)[0].releases,[true]);assert.deepEqual(reads(pool)[1].releases,[false]);}finally{await api.stop();}
});
for(const code of ['42P01','42601','UNKNOWN','ENOTFOUND','ERR_TLS_CERT_ALTNAME_INVALID'])test(`deterministic/unknown read failure ${code} does not retry`,async()=>{
 const {pool,api,logs}=await fixture();pool.hook=(client,sql)=>{if(client.readOnly&&sql===ANALYTICS_CLOCK_SQL)throw storageError(code);};
 try{await assert.rejects(api.summary(),error=>error.status===503&&error.code==='ANALYTICS_UNAVAILABLE');assert.equal(reads(pool).length,1);assert.deepEqual(reads(pool)[0].releases,[true]);assert.equal(logs.length,1);assert.ok(logs[0].includes(`code=${code}`));assert.match(logs[0],/^Analytics storage failure phase=work code=[A-Z0-9_]+ attempt=1$/);assert.doesNotMatch(logs.join(' '),/private-email|private-session|token=/);}finally{await api.stop();}
});
test('transient write failures never automatically retry and discard the failed connection',async()=>{
 const {pool,api}=await fixture();const before=pool.clients.length;pool.hook=(_client,sql)=>{if(sql===ANALYTICS_CLOCK_SQL)throw storageError('57P01');};
 try{await assert.rejects(api.record(event()),error=>error.status===503);assert.equal(pool.clients.length-before,1);assert.deepEqual(pool.clients.at(-1).releases,[true]);}finally{await api.stop();}
});
test('disabled and unavailable have distinct stable error codes',async()=>{
 const pool=new FakePool(),disabled=createAnalyticsApi({pool,enabled:false,production:true});try{await assert.rejects(disabled.summary(),error=>error.status===503&&error.code==='ANALYTICS_DISABLED');}finally{await disabled.stop();}
 const {api}=await fixture();await api.stop();await assert.rejects(api.summary(),error=>error.status===503&&error.code==='ANALYTICS_UNAVAILABLE');
});
test('business date rejection does not retry or discard a healthy rolled-back connection',async()=>{
 const {pool,api,logs}=await fixture();try{await assert.rejects(api.summary('invalid-date'),error=>error.status===400);assert.equal(reads(pool).length,1);assert.deepEqual(reads(pool)[0].releases,[false]);assert.deepEqual(logs,[]);}finally{await api.stop();}
});
test('deadline includes acquisition, and late connections are discarded without any SQL',async()=>{
 const {pool,api}=await fixture({operationTimeout:30,readOperationTimeout:30});let resolve,late;pool.connectHook=()=>new Promise(done=>{resolve=done;});const pending=api.summary();
 try{await assert.rejects(bounded(pending),error=>error.status===503);late=new Client(pool);resolve(late);await api.stop();assert.deepEqual(late.queries,[]);assert.deepEqual(late.releases,[true]);assert.equal(late.ended,true);}
 finally{if(!late){late=new Client(pool);resolve?.(late);}await pending.catch(()=>{});await api.stop();}
});
test('timed-out acquisitions retain backpressure until their actual work settles; shutdown waits',async()=>{
 const {pool,api}=await fixture({operationTimeout:30,readOperationTimeout:30});const resolves=[];pool.connectHook=()=>new Promise(resolve=>resolves.push(resolve));const first=api.summary(),second=api.summary();let settled=false;
 try{await Promise.all([first,second].map(p=>assert.rejects(bounded(p),error=>error.status===503)));await assert.rejects(api.summary(),error=>error.status===429);const stop=api.stop().then(()=>{settled=true;});await new Promise(resolve=>setImmediate(resolve));assert.equal(settled,false);resolves.splice(0).forEach(resolve=>resolve(new Client(pool)));await stop;assert.equal(settled,true);}
 finally{resolves.splice(0).forEach(resolve=>resolve(new Client(pool)));await Promise.allSettled([first,second]);await api.stop();}
});
test('both read attempts share one wall-clock deadline instead of resetting the budget',async()=>{
 const {pool,api}=await fixture({readOperationTimeout:100});pool.hook=async(client,sql)=>{if(client.readOnly&&sql===ANALYTICS_CLOCK_SQL){if(client.attempt===1){await new Promise(resolve=>setTimeout(resolve,65));throw storageError('ECONNRESET');}return new Promise(()=>{});}};
 const start=Date.now();try{await assert.rejects(bounded(api.summary()),error=>error.status===503);assert.equal(reads(pool).length,2);assert.ok(Date.now()-start<150);assert.equal(reads(pool)[1].ended,true);}finally{await api.stop();}
});
test('checked-out socket errors signal a failure, cancel active work and allow one read retry',async()=>{
 const {pool,api}=await fixture({readOperationTimeout:100});pool.hook=(client,sql)=>{if(client.readOnly&&client.attempt===1&&sql===ANALYTICS_CLOCK_SQL){queueMicrotask(()=>client.emit('error',storageError('ECONNRESET')));return new Promise(()=>{});}};
 try{assert.equal((await bounded(api.summary())).pv,1);assert.equal(reads(pool).length,2);assert.equal(reads(pool)[0].ended,true);}finally{reads(pool).forEach(client=>{void client.end();});await api.stop();}
});
