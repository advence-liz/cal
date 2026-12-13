import assert from 'node:assert/strict';
import {before,after,test} from 'node:test';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHmac} from 'node:crypto';
import {Pool} from 'pg';
import {createAccountApp} from './app.mjs';
import {startTestDatabase} from './test-database.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildStatic} from '../scripts/build-static.mjs';
import {testSite} from './test-site.mjs';
let database,pool,runtime,server,origin,owner,member,staticDir;
const secret='admin-tests-local-signing-secret-only',githubAdminId='424242',adminEmail='admin-owner@example.test';
const cookieFor=session=>`cal-account.session_token=${encodeURIComponent(`${session.token}.${createHmac('sha256',secret).update(session.token).digest('base64')}`)}`;
async function fixture(name,providerId){
 const adapter=(await runtime.auth.$context).internalAdapter;
 const user=await adapter.createUser({name,email:`${name}@example.test`,emailVerified:Boolean(providerId)});
 if(providerId)await adapter.linkAccount({userId:user.id,providerId:'github',accountId:providerId});
 const session=await adapter.createSession(user.id);
 if(providerId===githubAdminId)await pool.query('INSERT INTO cal_admin_sessions(session_id,github_id,verified_email) VALUES($1,$2,$3)',[session.id,providerId,user.email]);
 return {id:user.id,cookie:cookieFor(session),email:user.email};
}
const get=(path,account=owner,extra={})=>fetch(`${origin}${path}`,{headers:{cookie:account?.cookie||'','x-cal-account':account?.id||'',...extra}});
const post=(path,body,account=owner,extra={})=>fetch(`${origin}${path}`,{method:'POST',headers:{origin,'content-type':'application/json',cookie:account?.cookie||'','x-cal-account':account?.id||'',...extra},body:JSON.stringify(body)});
before(async()=>{
 database=await startTestDatabase();pool=new Pool({connectionString:`postgres://postgres@127.0.0.1:${database.port}/cal_account_test`,max:4,statement_timeout:5000});
 server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');origin=`http://127.0.0.1:${server.address().port}`;
 runtime=await createAccountApp({pool,origin,secret,production:false,github:{clientId:'fixture',clientSecret:'fixture'},githubAdminId,adminEmail});
 staticDir=await mkdtemp(join(tmpdir(),'cal-admin-site-'));await buildStatic(staticDir);server.on('request',testSite(runtime.app,staticDir));
 owner=await fixture('admin-owner',githubAdminId);member=await fixture('admin-member','424243');
},{timeout:180000});
after(async()=>{try{await new Promise(resolve=>server?.close(resolve));await pool?.end();if(staticDir)await rm(staticDir,{recursive:true,force:true});}finally{await database?.stop();}});
test('only the configured server-verified GitHub binding is administrator, never an email or client flag',async()=>{
 const mine=await(await get('/api/account')).json();assert.equal(mine.user.isAdmin,true);
 const normal=await(await get('/api/account',member)).json();assert.notEqual(normal.user.isAdmin,true);
 const emailOnly=await fixture('admin-email-only');await pool.query('UPDATE "user" SET email=$2 WHERE id=$1',[emailOnly.id,'admin-unverified@example.test']);
 assert.notEqual((await(await get('/api/account',emailOnly)).json()).user.isAdmin,true);
 const forged=await post('/api/auth/sign-up/email',{name:'Forged admin',email:'admin-forged@example.test',password:'long fixture password',isAdmin:true});assert.equal(forged.status,400);
 const sameEmail=await post('/api/auth/sign-up/email',{name:'Claimed owner',email:owner.email,password:'long fixture password'},null);assert.equal(sameEmail.status,400);
 assert.equal((await(await get('/api/account')).json()).user.isAdmin,true);
});
test('admin reads require real owner session and stale-account guard, and are private',async()=>{
 for(const path of ['/api/admin/users','/api/admin/stats','/api/admin/audit']){
  assert.equal((await get(path,null)).status,401);assert.equal((await get(path,member)).status,403);assert.equal((await get(path,owner,{'x-cal-account':member.id})).status,409);
  const response=await get(path);assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'private, no-store');
 }
 const list=await(await get('/api/admin/users')).json();assert.ok(list.users.some(user=>user.id===owner.id&&user.isAdmin));assert.ok(list.users.every(user=>!Object.hasOwn(user,'password')&&!Object.hasOwn(user,'token')));
 assert.equal((await get('/api/admin/users?limit=5000')).status,400);assert.equal((await get('/api/admin/audit?cursor=malformed')).status,400);
});
test('admin mutations reject CSRF, extra fields, unknown users and self-targeting',async()=>{
 assert.equal((await post(`/api/admin/users/${member.id}/status`,{disabled:true},owner,{origin:'https://foreign.example'})).status,403);
 assert.equal((await post(`/api/admin/users/${member.id}/status`,{disabled:true,role:'admin'})).status,400);
 assert.equal((await post('/api/admin/users/not-existing/status',{disabled:true})).status,404);
 assert.equal((await post(`/api/admin/users/${owner.id}/status`,{disabled:true})).status,409);
 assert.equal((await post(`/api/admin/users/${owner.id}/revoke`,{})).status,409);
 assert.equal((await post(`/api/admin/users/${member.id}/revoke`,{},member)).status,403);
});
test('disable revokes sessions, CLI credentials and approved grants but preserves favorites, and enable never resurrects them',async()=>{
 const target=await fixture('admin-ban-target');await pool.query('INSERT INTO cal_favorites(user_id,instrument_id) VALUES($1,\'gold\')',[target.id]);
 await pool.query("INSERT INTO cal_cli_credentials(id,token_hash,user_id,scopes,expires_at) VALUES(gen_random_uuid(),'admin-credential-fixture',$1,ARRAY['watchlist:read'],NOW()+INTERVAL '1 day')",[target.id]);
 await pool.query("INSERT INTO cal_cli_devices(device_hash,code_hash,scopes,user_id,expires_at) VALUES('admin-device-fixture','admin-code-fixture',ARRAY['watchlist:read'],$1,NOW()+INTERVAL '1 day')",[target.id]);
 assert.equal((await post(`/api/admin/users/${target.id}/status`,{disabled:true})).status,200);
 assert.deepEqual(await(await get('/api/account',target)).json(),{user:null});assert.equal((await get('/api/watchlist',target)).status,401);
 const adapter=(await runtime.auth.$context).internalAdapter;assert.equal(await adapter.createSession(target.id),null);
 assert.equal((await pool.query('SELECT count(*) FROM cal_cli_credentials WHERE user_id=$1',[target.id])).rows[0].count,'0');assert.equal((await pool.query('SELECT count(*) FROM cal_cli_devices WHERE user_id=$1',[target.id])).rows[0].count,'0');
 assert.equal((await pool.query('SELECT instrument_id FROM cal_favorites WHERE user_id=$1',[target.id])).rows[0].instrument_id,'gold');
 assert.equal((await post(`/api/admin/users/${target.id}/status`,{disabled:false})).status,200);
 assert.deepEqual(await(await get('/api/account',target)).json(),{user:null});assert.ok(await adapter.createSession(target.id));
 const audit=await(await get('/api/admin/audit')).json();assert.deepEqual(audit.events.filter(event=>event.targetId===target.id).map(event=>event.action).sort(),['disable','enable']);
});
test('revocation is audited, idempotent, and does not disable or delete the user',async()=>{
 const target=await fixture('admin-revoke-target');
 for(let i=0;i<2;i++)assert.equal((await post(`/api/admin/users/${target.id}/revoke`,{})).status,200);
 assert.deepEqual(await(await get('/api/account',target)).json(),{user:null});assert.ok(await(await runtime.auth.$context).internalAdapter.createSession(target.id));
 const audit=await(await get('/api/admin/audit')).json();assert.equal(audit.events.filter(event=>event.targetId===target.id&&event.action==='revoke').length,2);
});
test('a revoked administrator session cannot mutate while waiting for a user lock', {timeout:15000},async()=>{
 const target=await fixture('admin-wait-target');const client=await pool.connect();await client.query('BEGIN');await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE',[target.id]);
 const session=await(await runtime.auth.$context).internalAdapter.createSession(owner.id);const temporary={...owner,cookie:cookieFor(session)};
 await pool.query('INSERT INTO cal_admin_sessions(session_id,github_id,verified_email) VALUES($1,$2,$3)',[session.id,githubAdminId,adminEmail]);
 try{
  const pending=post(`/api/admin/users/${target.id}/status`,{disabled:true},temporary);
  for(;;){const waiting=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%FROM \"user\"%FOR UPDATE%'");if(waiting.rowCount)break;await new Promise(resolve=>setImmediate(resolve));}
  await pool.query('DELETE FROM "session" WHERE token=$1',[session.token]);await client.query('COMMIT');assert.equal((await pending).status,401);
  assert.ok(await(await runtime.auth.$context).internalAdapter.createSession(target.id));
 }finally{await client.query('ROLLBACK');client.release();}
});
test('disabled users lose real native tokens and unexchanged grants', {timeout:15000},async()=>{
 const target=await fixture('admin-native-target');
 const native=(path,body)=>fetch(`${origin}/api/cli/${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 const flows=[];
 for(let i=0;i<2;i++){
  const response=await native('device',{scopes:['watchlist:read']});assert.equal(response.status,200);const flow=await response.json();flows.push(flow);
  assert.equal((await post('/api/account/cli/approval',{code:flow.user_code,approved:true},target)).status,200);
 }
 const exchanged=await native('token',{device_code:flows[0].device_code});assert.equal(exchanged.status,200);const {access_token}=await exchanged.json();
 assert.equal((await fetch(`${origin}/api/cli/account`,{headers:{authorization:`Bearer ${access_token}`}})).status,200);
 assert.equal((await get('/api/admin/users',{id:target.id,cookie:''},{authorization:`Bearer ${access_token}`})).status,401);
 assert.equal((await post(`/api/admin/users/${target.id}/status`,{disabled:true})).status,200);
 assert.equal((await fetch(`${origin}/api/cli/account`,{headers:{authorization:`Bearer ${access_token}`}})).status,401);
 assert.equal((await native('token',{device_code:flows[1].device_code})).status,400);
});

test('administrator configuration fails closed and follows current provider ownership',async()=>{
 await assert.rejects(createAccountApp({pool,origin,secret,production:false,github:{clientId:'fixture',clientSecret:'fixture'},githubAdminId:'0'}));
 const second=await createAccountApp({pool,origin,secret,production:false,github:{clientId:'fixture',clientSecret:'fixture'}});
 const secondServer=createServer(second.app);secondServer.listen(0,'127.0.0.1');await once(secondServer,'listening');
 try{
  const response=await fetch(`http://127.0.0.1:${secondServer.address().port}/api/admin/users`,{headers:{cookie:owner.cookie,'x-cal-account':owner.id}});assert.equal(response.status,403);
  await pool.query('DELETE FROM "account" WHERE "userId"=$1 AND "providerId"=\'github\'',[owner.id]);
  assert.equal((await get('/api/admin/users')).status,403);assert.notEqual((await(await get('/api/account')).json()).user.isAdmin,true);
 }finally{
  await(await runtime.auth.$context).internalAdapter.linkAccount({userId:owner.id,providerId:'github',accountId:githubAdminId,adminEmail});
  await new Promise(resolve=>secondServer.close(resolve));
 }
});

test('admin lists use bounded stable pagination without exposing credentials',async()=>{
 const adapter=(await runtime.auth.$context).internalAdapter;
 for(let i=0;i<30;i++)await adapter.createUser({name:`Pagination ${i}`,email:`admin-page-${i}@example.test`,emailVerified:false});
 const first=await(await get('/api/admin/users')).json();assert.equal(first.users.length,25);assert.ok(first.nextCursor);
 const next=await(await get(`/api/admin/users?cursor=${encodeURIComponent(first.nextCursor)}`)).json();
 assert.ok(next.users.length>0);assert.equal(new Set([...first.users,...next.users].map(user=>user.id)).size,first.users.length+next.users.length);
 const stats=await(await get('/api/admin/stats')).json();assert.ok(stats.users>=34);assert.ok(Object.values(stats).every(value=>Number.isSafeInteger(value)&&value>=0));
});

test('real browser admin entry, confirmation, disable/enable/revoke and audit use the real database', {timeout:45000},async()=>{
 const id='000-admin-browser-target';
 await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,FALSE,NOW(),NOW())',[id,'Browser target','admin-browser-target@example.test']);
 const targetSession=await(await runtime.auth.$context).internalAdapter.createSession(id),target={id,cookie:cookieFor(targetSession)};
 const {default:puppeteer}=await import('puppeteer');const browser=await puppeteer.launch({args:['--no-sandbox']});
 try{
  const context=await browser.createBrowserContext();await context.setCookie({name:'cal-account.session_token',value:owner.cookie.split('=').slice(1).join('='),url:origin,httpOnly:true});
  const page=await context.newPage();page.setDefaultTimeout(10000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(`${origin}/index.html`,{waitUntil:'domcontentloaded'});await page.waitForSelector('#market-account-avatar:not([hidden])');await page.click('#market-account-avatar');
  await page.waitForSelector('.account-menu__actions a[href="admin.html"]',{visible:true});await page.click('.account-menu__actions a[href="admin.html"]');
  await page.waitForFunction(()=>document.querySelector('#admin-status')?.dataset.state==='ready');
  await page.waitForSelector(`[data-user="${id}"]`);page.on('dialog',dialog=>void dialog.accept());
  await page.click(`[data-user="${id}"] [data-action="status"]`);
  await page.waitForFunction(id=>document.querySelector(`#admin-users [data-user="${id}"]`)?.textContent.includes('已禁用'),{},id);
  assert.deepEqual(await(await get('/api/account',target)).json(),{user:null});
  await page.click(`[data-user="${id}"] [data-action="status"]`);
  await page.waitForFunction(id=>document.querySelector(`#admin-users [data-user="${id}"]`)?.textContent.includes('正常'),{},id);
  assert.deepEqual(await(await get('/api/account',target)).json(),{user:null});
  const fresh=await(await runtime.auth.$context).internalAdapter.createSession(id);assert.ok(fresh);
  const revoked=page.waitForResponse(response=>response.url()===`${origin}/api/admin/users/${id}/revoke`&&response.request().method()==='POST');
  await page.click(`[data-user="${id}"] [data-action="revoke"]`);
  assert.equal((await revoked).status(),200);
  await page.waitForFunction(id=>document.querySelector('#admin-status')?.dataset.state==='ready'&&[...document.querySelectorAll('#admin-audit li')].some(row=>row.textContent.includes(id)&&row.textContent.includes('撤销会话')),{},id);
  assert.deepEqual(await(await get('/api/account',{id,cookie:cookieFor(fresh)})).json(),{user:null});
  for(const width of [1600,1280,390]){await page.setViewport({width,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await page.screenshot({path:`/tmp/cal-admin-real-${width}.png`,fullPage:true});}
  await page.click('#admin-theme');await page.screenshot({path:'/tmp/cal-admin-real-dark.png',fullPage:true});
  assert.deepEqual(errors,[]);await context.close();
 }finally{await browser.close();}
});

test('management changes roll back when the matching audit event cannot commit',async()=>{
 const target=await fixture('admin-audit-rollback');
 await pool.query("CREATE FUNCTION cal_test_fail_admin_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture audit unavailable'; END $$");
 await pool.query('CREATE TRIGGER cal_test_admin_audit BEFORE INSERT ON cal_admin_audit FOR EACH ROW EXECUTE FUNCTION cal_test_fail_admin_audit()');
 try{
  assert.equal((await post(`/api/admin/users/${target.id}/status`,{disabled:true})).status,503);
  assert.equal((await(await get('/api/account',target)).json()).user.id,target.id);
  assert.equal((await pool.query('SELECT count(*) FROM cal_user_security WHERE user_id=$1 AND disabled',[target.id])).rows[0].count,'0');
 }finally{await pool.query('DROP TRIGGER cal_test_admin_audit ON cal_admin_audit');await pool.query('DROP FUNCTION cal_test_fail_admin_audit()');}
});

test('management write limits are shared atomically across application instances',async()=>{
 const target=await fixture('admin-shared-limit');
 const second=await createAccountApp({pool,origin,secret,production:false,github:{clientId:'fixture',clientSecret:'fixture'},githubAdminId,adminEmail});
 const secondServer=createServer(second.app);secondServer.listen(0,'127.0.0.1');await once(secondServer,'listening');
 await pool.query('INSERT INTO cal_admin_limits(user_id,window_at,count) VALUES($1,NOW(),29) ON CONFLICT(user_id) DO UPDATE SET window_at=NOW(),count=29',[owner.id]);
 try{
  const responses=await Promise.all([post(`/api/admin/users/${target.id}/revoke`,{}),fetch(`http://127.0.0.1:${secondServer.address().port}/api/admin/users/${target.id}/revoke`,{method:'POST',headers:{origin,'content-type':'application/json',cookie:owner.cookie,'x-cal-account':owner.id},body:'{}'})]);
  assert.deepEqual(responses.map(response=>response.status).sort(),[200,429]);
 }finally{await new Promise(resolve=>secondServer.close(resolve));await pool.query('UPDATE cal_admin_limits SET count=0 WHERE user_id=$1',[owner.id]);}
});

test('a password-style session cannot administer merely because its account has a GitHub binding',async()=>{
 const session=await(await runtime.auth.$context).internalAdapter.createSession(owner.id);
 const passwordSession={...owner,cookie:cookieFor(session)};
 assert.notEqual((await(await get('/api/account',passwordSession)).json()).user.isAdmin,true);
 assert.equal((await get('/api/admin/users',passwordSession)).status,403);
});

test('a GitHub identity with a wrong or unverified account email cannot administer',async()=>{
 try{
  await pool.query('UPDATE "user" SET email=$2 WHERE id=$1',[owner.id,'wrong-admin-email@example.test']);
  assert.equal((await get('/api/admin/users')).status,403);
  await pool.query('UPDATE "user" SET email=$2,"emailVerified"=FALSE WHERE id=$1',[owner.id,owner.email]);
  assert.equal((await get('/api/admin/users')).status,403);
 }finally{await pool.query('UPDATE "user" SET email=$2,"emailVerified"=TRUE WHERE id=$1',[owner.id,owner.email]);}
});

test('only a fresh OAuth callback with the server-verified configured email gains administrator session proof',async()=>{
 let verified=true;
 const githubFetch=async url=>new Response(JSON.stringify(String(url).includes('/login/oauth/access_token')?{access_token:'local-oauth-fixture',token_type:'bearer',scope:'read:user user:email'}:String(url).endsWith('/user/emails')?[{email:adminEmail,verified,primary:true}]:{id:Number(githubAdminId),login:'fixture-owner',name:'Fixture owner',email:adminEmail}),{status:200,headers:{'content-type':'application/json'}});
 const local=createServer();local.listen(0,'127.0.0.1');await once(local,'listening');const localOrigin=`http://127.0.0.1:${local.address().port}`;
 const app=await createAccountApp({pool,origin:localOrigin,secret,production:false,github:{clientId:'fixture',clientSecret:'fixture'},githubAdminId,adminEmail,githubFetch});local.on('request',app.app);
 try{
  for(const expected of [200,403]){
   verified=expected===200;
   const start=await fetch(`${localOrigin}/api/auth/sign-in/social`,{method:'POST',headers:{origin:localOrigin,'content-type':'application/json'},body:JSON.stringify({provider:'github',callbackURL:`${localOrigin}/market.html`})});assert.equal(start.status,200);
   const state=new URL((await start.json()).url).searchParams.get('state'),cookie=start.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
   const callback=await fetch(`${localOrigin}/api/auth/callback/github?state=${encodeURIComponent(state)}&code=fixture`,{redirect:'manual',headers:{cookie}});assert.equal(callback.status,302);
   const returned=callback.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
   assert.equal((await fetch(`${localOrigin}/api/admin/users`,{headers:{cookie:returned,'x-cal-account':owner.id}})).status,expected);
  }
 }finally{await new Promise(resolve=>local.close(resolve));await pool.query('UPDATE "user" SET email=$2,"emailVerified"=TRUE WHERE id=$1',[owner.id,adminEmail]);}
});

test('disabled password users cannot sign in even after a valid password recovery',async()=>{
 const password='admin password fixture 2026',nextPassword='admin password fixture 2027',email='admin-password-target@example.test';
 const signup=await post('/api/auth/sign-up/email',{name:'Admin password target',email,password},null);assert.equal(signup.status,200);const {codes}=await signup.json();
 const cookie=signup.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');const {user}=await(await get('/api/account',{cookie,id:''})).json();
 assert.equal((await post(`/api/admin/users/${user.id}/status`,{disabled:true})).status,200);
 assert.equal((await post('/api/auth/sign-in/email',{email,password},null)).status,401);
 const reset=await post('/api/auth/recover-password',{email,code:codes[0],newPassword:nextPassword},null);assert.equal(reset.status,200);
 assert.equal((await post('/api/auth/sign-in/email',{email,password:nextPassword},null)).status,401);
 assert.equal((await post(`/api/admin/users/${user.id}/status`,{disabled:false})).status,200);assert.equal((await post('/api/auth/sign-in/email',{email,password:nextPassword},null)).status,200);
});
