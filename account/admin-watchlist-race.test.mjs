import assert from 'node:assert/strict';
import {before,after,test} from 'node:test';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHmac,createHash} from 'node:crypto';
import {Pool} from 'pg';
import {createAccountApp} from './app.mjs';
import {startTestDatabase} from './test-database.mjs';
let database,pool,runtime,server,origin,owner,gate,sequence=0;
const secret='local-admin-review-session-signing-value',githubAdminId='882211',adminEmail='review-owner@example.test';
const cookieFor=session=>`cal-account.session_token=${encodeURIComponent(`${session.token}.${createHmac('sha256',secret).update(session.token).digest('base64')}`)}`;
const hash=token=>createHash('sha256').update(token).digest('hex');
const browser=(path,body,account)=>fetch(`${origin}${path}`,{method:'POST',signal:AbortSignal.timeout(10000),headers:{origin,'content-type':'application/json',cookie:account.cookie,'x-cal-account':account.id},body:JSON.stringify(body)});
const native=(path,body,token)=>fetch(`${origin}/api/cli/${path}`,{method:'POST',signal:AbortSignal.timeout(10000),headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{})},body:JSON.stringify(body)});
async function fixture(admin=false){
 const adapter=(await runtime.auth.$context).internalAdapter;
 const user=await adapter.createUser({name:`review-race-${sequence++}`,email:admin?adminEmail:`review-race-${sequence}@example.test`,emailVerified:true});
 if(admin)await adapter.linkAccount({userId:user.id,providerId:'github',accountId:githubAdminId});
 const session=await adapter.createSession(user.id);
 if(admin)await pool.query('INSERT INTO cal_admin_sessions(session_id,github_id,verified_email) VALUES($1,$2,$3)',[session.id,githubAdminId,adminEmail]);
 return {...user,cookie:cookieFor(session),session};
}
function pauseVerification(){
 let enter,release;const entered=new Promise(resolve=>{enter=resolve;}),released=new Promise(resolve=>{release=resolve;});gate={enter,released};return {entered,release};
}
async function entered(pause){let timer;try{await Promise.race([pause.entered,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Authenticated write did not reach provider barrier')),3000);})]);}finally{clearTimeout(timer);}}
async function issue(account){
 const response=await native('device',{scopes:['watchlist:read','watchlist:write']});assert.equal(response.status,200);const flow=await response.json();
 assert.equal((await browser('/api/account/cli/approval',{code:flow.user_code,approved:true},account)).status,200);
 const token=await native('token',{device_code:flow.device_code});assert.equal(token.status,200);return (await token.json()).access_token;
}
async function absent(account){assert.equal((await pool.query('SELECT count(*) FROM cal_favorites WHERE user_id=$1',[account.id])).rows[0].count,'0');}
before(async()=>{
 database=await startTestDatabase();pool=new Pool({connectionString:`postgres://postgres@127.0.0.1:${database.port}/cal_account_test`,max:4,connectionTimeoutMillis:5000,statement_timeout:5000});
 server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');origin=`http://127.0.0.1:${server.address().port}`;
 runtime=await createAccountApp({pool,origin,secret,production:false,github:{clientId:'fixture',clientSecret:'fixture'},githubAdminId,adminEmail,verifyInstruments:async ids=>{const pending=gate;if(pending&&ids.includes('usAAPL')){pending.enter();await pending.released;}}});server.on('request',runtime.app);owner=await fixture(true);
},{timeout:180000});
after(async()=>{try{gate=null;await runtime?.stopAnalytics();if(server)await new Promise(resolve=>server.close(resolve));await pool?.end();}finally{await database?.stop();}});
for(const kind of ['browser-item','browser-import','cli-item']){
 test(`administrator revocation fences already-authenticated ${kind} writes`,{timeout:15000},async()=>{
  const account=await fixture(),token=kind==='cli-item'?await issue(account):null,pause=pauseVerification();let pending;
  try{
   pending=kind==='cli-item'?native('watchlist/item',{id:'usAAPL',selected:true},token):browser(kind==='browser-import'?'/api/watchlist/import':'/api/watchlist/item',kind==='browser-import'?{ids:['usAAPL']}:{id:'usAAPL',selected:true},account);
   await entered(pause);assert.equal((await browser(`/api/admin/users/${account.id}/revoke`,{},owner)).status,200);
   pause.release();assert.equal((await pending).status,401);await absent(account);
   // A new valid session can still write; revocation must not disable the user.
   const session=await(await runtime.auth.$context).internalAdapter.createSession(account.id);
   assert.equal((await browser('/api/watchlist/item',{id:'usAAPL',selected:true},{...account,cookie:cookieFor(session)})).status,200);
  }finally{pause.release();gate=null;if(pending)await pending;}
 });
}
test('individual CLI revocation fences a write after its initial scope check',{timeout:15000},async()=>{
 const account=await fixture(),token=await issue(account),pause=pauseVerification();let pending;
 try{pending=native('watchlist/item',{id:'usAAPL',selected:true},token);await entered(pause);
  const {rows}=await pool.query('SELECT id FROM cal_cli_credentials WHERE token_hash=$1',[hash(token)]);
  assert.equal((await browser('/api/account/cli/revoke',{id:rows[0].id},account)).status,200);pause.release();assert.equal((await pending).status,401);await absent(account);
 }finally{pause.release();gate=null;if(pending)await pending;}
});
for(const kind of ['session','cli']){
 test(`expiry is rechecked under the user lock for ${kind} writes`,{timeout:15000},async()=>{
  const account=await fixture(),token=kind==='cli'?await issue(account):null,pause=pauseVerification();let pending;
  try{pending=kind==='cli'?native('watchlist/item',{id:'usAAPL',selected:true},token):browser('/api/watchlist/item',{id:'usAAPL',selected:true},account);await entered(pause);
   if(kind==='cli')await pool.query("UPDATE cal_cli_credentials SET expires_at=clock_timestamp()-INTERVAL '1 second' WHERE token_hash=$1",[hash(token)]);
   else await pool.query('UPDATE "session" SET "expiresAt"=clock_timestamp()-INTERVAL \'1 second\' WHERE token=$1',[account.session.token]);
   pause.release();assert.equal((await pending).status,401);await absent(account);
  }finally{pause.release();gate=null;if(pending)await pending;}
 });
}
test('CLI write scope is rechecked instead of trusting its earlier snapshot',{timeout:15000},async()=>{
 const account=await fixture(),token=await issue(account),pause=pauseVerification();let pending;
 try{pending=native('watchlist/item',{id:'usAAPL',selected:true},token);await entered(pause);await pool.query("UPDATE cal_cli_credentials SET scopes=ARRAY['watchlist:read'] WHERE token_hash=$1",[hash(token)]);
  pause.release();assert.equal((await pending).status,403);await absent(account);
 }finally{pause.release();gate=null;if(pending)await pending;}
});
test('store writes fail closed without an explicit credential proof',async()=>{
 const account=await fixture();await assert.rejects(runtime.store.set(account.id,'gold',true),error=>error.status===401);await absent(account);
});
