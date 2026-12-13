import assert from 'node:assert/strict';
import {before,after,test} from 'node:test';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHmac,createHash,randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {createAccountApp} from './app.mjs';
import {startTestDatabase} from './test-database.mjs';
let database,pool,runtime,server,base,owner,member;
const origin='https://calendar.fixture.test',secret='analytics-local-fixture-signing-secret',githubAdminId='654321',adminEmail='analytics-owner@example.test';
const event=(visitorId=randomUUID(),path='/')=>({eventId:randomUUID(),visitorId,path,referrer:'example.org'});
const hash=id=>createHash('sha256').update(id.toLowerCase()).digest('hex');
const post=(body,headers={})=>fetch(`${base}/api/analytics/pageview`,{method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body)});
const get=(path,account=owner,headers={})=>fetch(`${base}${path}`,{headers:{cookie:account?.cookie||'','x-cal-account':account?.id||'',...headers}});
async function user(name,githubId){
 const context=await runtime.auth.$context,account=await context.internalAdapter.createUser({name,email:githubId?adminEmail:`${name}@example.test`,emailVerified:Boolean(githubId)});
 if(githubId)await context.internalAdapter.linkAccount({userId:account.id,providerId:'github',accountId:githubId});
 const session=await context.internalAdapter.createSession(account.id);
 if(githubId)await pool.query('INSERT INTO cal_admin_sessions(session_id,github_id,verified_email) VALUES($1,$2,$3)',[session.id,githubId,adminEmail]);
 const cookie=`${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${createHmac('sha256',secret).update(session.token).digest('base64')}`)}`;
 return {id:account.id,cookie};
}
before(async()=>{
 database=await startTestDatabase();pool=new Pool({connectionString:`postgres://postgres@127.0.0.1:${database.port}/cal_account_test`,max:4,statement_timeout:5000,connectionTimeoutMillis:5000});
 runtime=await createAccountApp({pool,origin,webOrigin:origin,secret,production:true,github:{clientId:'fixture',clientSecret:'fixture'},githubAdminId,adminEmail,analyticsEnabled:true});
 server=createServer(runtime.app);server.listen(0,'127.0.0.1');await once(server,'listening');base=`http://127.0.0.1:${server.address().port}`;
 owner=await user('Analytics owner',githubAdminId);member=await user('Analytics member');
},{timeout:180000});
after(async()=>{try{await runtime?.stopAnalytics?.();await new Promise(resolve=>server?.close(resolve));await pool?.end();}finally{await database?.stop();}});
async function clear(){await pool.query('TRUNCATE cal_analytics_events,cal_analytics_limits');}

test('protected disabled report returns ANALYTICS_DISABLED rather than fabricated totals',async()=>{
 const disabled=await createAccountApp({pool,origin,webOrigin:origin,secret,production:true,github:{clientId:'fixture',clientSecret:'fixture'},githubAdminId,adminEmail,analyticsEnabled:false});
 const listener=createServer(disabled.app);listener.listen(0,'127.0.0.1');await once(listener,'listening');
 try{const response=await fetch(`http://127.0.0.1:${listener.address().port}/api/admin/analytics/summary`,{headers:{cookie:owner.cookie,'x-cal-account':owner.id}});assert.equal(response.status,503);assert.deepEqual(await response.json(),{error:'analytics_disabled',code:'ANALYTICS_DISABLED'});}
 finally{await disabled.stopAnalytics();await new Promise(resolve=>listener.close(resolve));}
});

test('a real deterministic storage fault is unavailable, not disabled, and recovers after repair',async()=>{
 await pool.query('ALTER TABLE cal_analytics_events RENAME TO cal_analytics_events_fixture_hold');
 try{const response=await get('/api/admin/analytics/summary');assert.equal(response.status,503);assert.deepEqual(await response.json(),{error:'analytics_unavailable',code:'ANALYTICS_UNAVAILABLE'});}
 finally{await pool.query('ALTER TABLE cal_analytics_events_fixture_hold RENAME TO cal_analytics_events');}
 assert.equal((await get('/api/admin/analytics/summary')).status,200);
});

test('startup runs one bounded retention pass without needing an hour of uptime',async()=>{
 await clear();await pool.query("INSERT INTO cal_analytics_events(event_id,visitor_hash,path,referrer,occurred_at) SELECT gen_random_uuid(),repeat('0',64),'/', '',clock_timestamp()-INTERVAL '100 days' FROM generate_series(1,10001)");
 const {createAnalyticsApi}=await import('./analytics.mjs');const api=createAnalyticsApi({pool,enabled:true,production:true,origins:[origin]});try{await api.ready;assert.equal((await pool.query('SELECT count(*) FROM cal_analytics_events')).rows[0].count,'1');}finally{await api.stop();}
});

test('unexpected checked-out connection failure returns 503 without crashing the Node process',async()=>{
 await clear();const {spawn}=await import('node:child_process');const locker=await pool.connect();await locker.query('BEGIN');await locker.query('LOCK TABLE cal_analytics_limits IN ACCESS EXCLUSIVE MODE');
 const script=`import {Pool} from 'pg';import {createAnalyticsApi} from './account/analytics.mjs';import {randomUUID} from 'node:crypto';const pool=new Pool({connectionString:process.env.FIXTURE_DATABASE,max:2});pool.on('error',()=>{});const checked={connect:async()=>{const client=await pool.connect();setTimeout(()=>client.connection.stream.destroy(Error('fixture socket failure')),50);return client;}};const api=createAnalyticsApi({pool:checked,enabled:true,production:true});try{await api.ready;await api.record({eventId:randomUUID(),visitorId:randomUUID(),path:'/'});process.exitCode=2;}catch(error){if(error.status!==503)process.exitCode=3;else console.log('handled503');}finally{await api.stop();await pool.end();}`;
 try{const child=spawn(process.execPath,['--input-type=module','-e',script],{env:{...process.env,FIXTURE_DATABASE:`postgres://postgres@127.0.0.1:${database.port}/cal_account_test`},stdio:['ignore','pipe','pipe'],timeout:15000});let output='';child.stdout.on('data',chunk=>{output+=chunk;});child.stderr.on('data',chunk=>{output+=chunk;});const [code]=await once(child,'exit');assert.equal(code,0,output);assert.match(output,/handled503/);}
 finally{await locker.query('ROLLBACK').catch(()=>{});locker.release();}
});

test('wall-clock cancellation frees the shared pool and stopped collectors reject new reports',async()=>{
 await clear();const {createAnalyticsApi}=await import('./analytics.mjs');const locker=await pool.connect();const api=createAnalyticsApi({pool,enabled:true,production:true,origins:[origin],operationTimeout:100});await api.ready;
 try{
  await locker.query('BEGIN');await locker.query('LOCK TABLE cal_analytics_limits IN ACCESS EXCLUSIVE MODE');
  const start=Date.now();await assert.rejects(api.record(event()),error=>error.status===503);assert.ok(Date.now()-start<1500);await locker.query('ROLLBACK');
  await api.record(event());assert.equal((await pool.query('SELECT count(*) FROM cal_analytics_events')).rows[0].count,'1');await api.stop();assert.equal(api.enabled,false);await assert.rejects(api.summary(),error=>error.status===503);
 }finally{await locker.query('ROLLBACK').catch(()=>{});locker.release();await api.stop();}
});

test('operation cap rejects quickly and shutdown waits without ending the shared pool',async()=>{
 await clear();const {createAnalyticsApi}=await import('./analytics.mjs');const api=createAnalyticsApi({pool,enabled:true,production:true,origins:[origin]});await api.ready;const locker=await pool.connect();
 try{
  await locker.query('BEGIN');await locker.query('LOCK TABLE cal_analytics_limits IN ACCESS EXCLUSIVE MODE');const first=api.record(event()),second=api.record(event());
  await assert.rejects(api.record(event()),error=>error.status===429);let stopped=false;const stop=api.stop().then(()=>{stopped=true;});await new Promise(resolve=>setImmediate(resolve));assert.equal(stopped,false);assert.equal(api.enabled,false);await locker.query('ROLLBACK');await Promise.all([first,second,stop]);assert.equal(stopped,true);assert.equal((await pool.query('SELECT count(*) FROM cal_analytics_events')).rows[0].count,'2');
 }finally{await locker.query('ROLLBACK').catch(()=>{});locker.release();await api.stop();}
});

test('real browser retry omits existing cookies and records one PostgreSQL event (simulated production)',async()=>{
 await clear();const express=(await import('express')).default;const puppeteer=(await import('puppeteer')).default;const {readFile}=await import('node:fs/promises');const {createAnalyticsApi}=await import('./analytics.mjs');
 const app=express(),listener=createServer(app);listener.listen(0,'127.0.0.1');await once(listener,'listening');const local=`http://127.0.0.1:${listener.address().port}`;
 const received=[];const analytics=createAnalyticsApi({pool,enabled:true,production:true,origins:[local]});await analytics.ready;app.use('/api/analytics',(req,_res,next)=>{received.push({cookie:req.headers.cookie,referer:req.headers.referer});next();},analytics.router);app.get('/',(_req,res)=>res.type('html').send('<!doctype html><title>Analytics fixture</title>'));app.get('/analytics.js',async(_req,res)=>res.type('js').send(await readFile(new URL('../analytics.js',import.meta.url),'utf8')));
 let browser;try{
  browser=await puppeteer.launch({args:['--no-sandbox']});
  const page=await browser.newPage();await page.goto(`${local}/?email=private`);await page.setCookie({name:'account-fixture',value:'must-not-be-collected',url:local});
  const result=await page.evaluate(async()=>{
   const {bootstrapAnalytics}=await import('/analytics.js');const outcomes=[],attempts=[];let failFirst=true;
   const track=await bootstrapAnalytics({url:'https://moyu-calendar.onrender.com/?email=private',scriptURL:'https://moyu-calendar.onrender.com/analytics.js',getPath:()=> '/',uuid:()=>crypto.randomUUID(),storage:localStorage,referrer:'https://search.example.org/?email=private',request:async(target,init)=>{
    const path=new URL(target).pathname;if(path==='/account-config.json')return new Response(JSON.stringify({origin:'https://moyu-calendar.onrender.com'}));
    const response=await fetch(path,init);if(path==='/api/analytics/pageview'){attempts.push(JSON.parse(init.body).eventId);outcomes.push(response.status);if(failFirst){failFirst=false;throw Error('simulate lost acknowledgement');}}return response;
   }});track('/index.html');const deadline=Date.now()+5000;while(outcomes.length<2){if(Date.now()>deadline)throw Error('No browser telemetry');await new Promise(resolve=>setTimeout(resolve,10));}return {outcomes,attempts};
  });assert.equal(received.length,3);assert.ok(received.every(headers=>headers.cookie===undefined&&headers.referer===undefined));assert.deepEqual(result.outcomes,[204,204]);assert.equal(result.attempts[0],result.attempts[1]);const {rows}=await pool.query('SELECT * FROM cal_analytics_events');assert.equal(rows.length,1);assert.equal(rows[0].referrer,'search.example.org');
 }finally{try{await browser?.close();}finally{try{await analytics.stop();}finally{await new Promise(resolve=>listener.close(resolve));}}}
});

test('production public pageview records once across duplicate retries without storing account identifiers',async()=>{
 const item=event();assert.equal((await post(item)).status,204);assert.equal((await post(item)).status,204);
 const {rows}=await pool.query('SELECT * FROM cal_analytics_events WHERE event_id=$1',[item.eventId]);assert.equal(rows.length,1);assert.equal(rows[0].visitor_hash,hash(item.visitorId));assert.equal(rows[0].path,'/');assert.equal(rows[0].referrer,'example.org');
 assert.ok(!Object.values(rows[0]).includes(item.visitorId));assert.equal(Object.hasOwn(rows[0],'user_id'),false);assert.equal(Object.hasOwn(rows[0],'ip'),false);
 assert.equal((await post(event(randomUUID(),'/index.html'))).status,204);
 const response=await fetch(`${base}/api/analytics/config`,{headers:{origin}});assert.equal(response.status,200);assert.equal((await response.json()).enabled,true);assert.equal(response.headers.get('access-control-allow-origin'),origin);assert.equal(response.headers.get('access-control-allow-credentials'),null);
});

test('anonymous collection rejects foreign origins, credentials, private paths, query strings, timestamp and PII fields',async()=>{
 const item=event();assert.equal((await post(item,{origin:'https://foreign.example'})).status,403);assert.equal((await post(item,{cookie:owner.cookie})).status,403);assert.equal((await post(item,{authorization:'Bearer fixture'})).status,403);
 for(const body of [{...item,path:'/admin.html'},{...item,path:'/analytics.html'},{...item,path:'/market.html?email=private'},{...item,email:'private@example.test'},{...item,time:'2026-01-01'},{...item,referrer:'https://example.org/path?private=true'},{...item,referrer:'127.0.0.1'}])assert.equal((await post(body)).status,400);
 assert.equal((await post(item,{dnt:'1'})).status,204);assert.equal((await pool.query('SELECT count(*) FROM cal_analytics_events WHERE event_id=$1',[item.eventId])).rows[0].count,'0');
 const preflight=await fetch(`${base}/api/analytics/pageview`,{method:'OPTIONS',headers:{origin,'access-control-request-method':'POST','access-control-request-headers':'content-type'}});assert.equal(preflight.status,204);
 const forbidden=await fetch(`${base}/api/analytics/pageview`,{method:'OPTIONS',headers:{origin,'access-control-request-method':'POST','access-control-request-headers':'authorization'}});assert.equal(forbidden.status,403);
});

test('aggregate reports require the real GitHub-and-email administrator and never return visitor records',async()=>{
 assert.equal((await get('/api/admin/analytics/summary',null)).status,401);assert.equal((await get('/api/admin/analytics/summary',member)).status,403);assert.equal((await get('/api/admin/analytics/summary',owner,{'x-cal-account':member.id})).status,409);
 const response=await get('/api/admin/analytics/summary');assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'private, no-store');const data=await response.json();assert.equal(data.timezone,'Asia/Shanghai');assert.ok(Number.isInteger(data.pv)&&Number.isInteger(data.uv));assert.ok(Array.isArray(data.daily)&&Array.isArray(data.pages)&&Array.isArray(data.sources));assert.ok(!JSON.stringify(data).includes('visitor_hash'));
 assert.equal((await get('/api/admin/analytics/summary?startDate=2026-02-30')).status,400);assert.equal((await get('/api/admin/analytics/summary?endDate=9999-01-01')).status,400);assert.equal((await get('/api/admin/analytics/summary?extra=true')).status,400);
 const context=await runtime.auth.$context,passwordSession=await context.internalAdapter.createSession(owner.id);const cookie=`${context.authCookies.sessionToken.name}=${encodeURIComponent(`${passwordSession.token}.${createHmac('sha256',secret).update(passwordSession.token).digest('base64')}`)}`;
 assert.equal((await get('/api/admin/analytics/summary',{id:owner.id,cookie})).status,403);
});

test('range UV is distinct across the whole interval rather than the sum of daily UV',async()=>{
 await clear();const {rows}=await pool.query("SELECT (clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date::text AS today,((clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date-1)::text AS yesterday");const {today,yesterday}=rows[0];const visitorA=randomUUID(),visitorB=randomUUID();
 for(const [day,visitor,path,referrer]of [[yesterday,visitorA,'/','example.org'],[today,visitorA,'/market.html',''],[today,visitorB,'/market.html','example.org']])await pool.query('INSERT INTO cal_analytics_events(event_id,visitor_hash,path,referrer,occurred_at) VALUES($1,$2,$3,$4,$5::date::timestamp AT TIME ZONE \'Asia/Shanghai\')',[randomUUID(),hash(visitor),path,referrer,day]);
 const response=await get(`/api/admin/analytics/summary?startDate=${yesterday}&endDate=${today}`);assert.equal(response.status,200);const data=await response.json();assert.equal(data.pv,3);assert.equal(data.uv,2);assert.equal(data.daily.reduce((sum,row)=>sum+row.uv,0),3);assert.equal(data.pages[0].path,'/market.html');assert.equal(data.pages[0].pv,2);assert.equal(data.sources[0].referrer,'example.org');
});

test('disabled and development modes do not write and do not fabricate zero-filled reports',async()=>{
 const api=await import('./analytics.mjs');const disabled=api.createAnalyticsApi({pool,production:false,enabled:true,origins:[origin]});await disabled.record(event());assert.equal(disabled.enabled,false);await assert.rejects(disabled.summary(),error=>error.status===503);await disabled.stop();
 const noFlag=api.createAnalyticsApi({pool,production:true,enabled:false,origins:[origin]});assert.equal(noFlag.enabled,false);await noFlag.stop();
});

test('all day limits use Beijing midnight even when the PostgreSQL session is UTC',async()=>{
 const {ANALYTICS_CLOCK_SQL}=await import('./analytics.mjs');const client=await pool.connect();try{await client.query("SET TIME ZONE 'UTC'");const before=await client.query(ANALYTICS_CLOCK_SQL,['2026-12-12T15:59:59Z']),after=await client.query(ANALYTICS_CLOCK_SQL,['2026-12-12T16:00:00Z']);assert.equal(before.rows[0].today,'2026-12-12');assert.equal(after.rows[0].today,'2026-12-13');assert.equal(new Date(after.rows[0].dayBucket).toISOString(),'2026-12-12T16:00:00.000Z');}finally{client.release();}
});

test('shared limits reject across application instances and roll back an over-limit insert',async()=>{
 await clear();await pool.query("INSERT INTO cal_analytics_limits(scope,bucket,calls) VALUES('global-day',date_trunc('day',clock_timestamp(),'Asia/Shanghai'),20000)");const item=event();assert.equal((await post(item)).status,429);assert.equal((await pool.query('SELECT count(*) FROM cal_analytics_events')).rows[0].count,'0');
 const {createAnalyticsApi}=await import('./analytics.mjs');const second=createAnalyticsApi({pool,enabled:true,production:true,origins:[origin]});await second.ready;await assert.rejects(second.record(event()),error=>error.status===429);await second.stop();
 await clear();const visitor=randomUUID();await pool.query("INSERT INTO cal_analytics_limits(scope,bucket,calls) VALUES($1,date_trunc('minute',clock_timestamp(),'Asia/Shanghai'),30)",[hash(visitor)]);assert.equal((await post(event(visitor))).status,429);assert.equal((await post(event())).status,204);
});

test('cleanup is bounded, reentrant and excludes older-than-retention dates from reports',async()=>{
 await clear();await pool.query("INSERT INTO cal_analytics_events(event_id,visitor_hash,path,referrer,occurred_at) SELECT gen_random_uuid(),repeat('0',64),'/', '',clock_timestamp()-INTERVAL '100 days' FROM generate_series(1,10001)");
 const {createAnalyticsApi}=await import('./analytics.mjs');const api=createAnalyticsApi({pool,enabled:true,production:true,origins:[origin]});try{await api.ready;assert.equal((await pool.query('SELECT count(*) FROM cal_analytics_events')).rows[0].count,'1');await api.cleanup();assert.equal((await pool.query('SELECT count(*) FROM cal_analytics_events')).rows[0].count,'0');}finally{await api.stop();}
 const response=await get('/api/admin/analytics/summary?startDate=2000-01-01');assert.equal(response.status,400);
});
