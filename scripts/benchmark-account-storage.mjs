// Local disposable PostgreSQL only. Never reads platform credentials or production data.
import {randomBytes} from 'node:crypto';
import {Pool} from 'pg';
import {startTestDatabase} from '../account/test-database.mjs';
import {createAccountApp} from '../account/app.mjs';
let database,pool,runtime;
try{
 database=await startTestDatabase();pool=new Pool({connectionString:`postgres://postgres@127.0.0.1:${database.port}/cal_account_test`,max:2,statement_timeout:60000});
 runtime=await createAccountApp({pool,origin:'http://localhost',production:false,secret:randomBytes(32).toString('hex'),github:{clientId:'local-capacity-fixture',clientSecret:randomBytes(32).toString('hex')}});
 const size=async()=>Number((await pool.query("SELECT sum(pg_total_relation_size(relid)) AS bytes FROM pg_stat_user_tables WHERE schemaname='public'")).rows[0].bytes);
 for(const profile of [{name:'github-registration-only',password:false,favorites:0,sessions:0,cli:0},{name:'ordinary-account',password:true,favorites:10,sessions:2,cli:0},{name:'full-favorites-and-multiple-devices',password:true,favorites:40,sessions:5,cli:2}]){
  await pool.query('TRUNCATE "user" CASCADE');const baseline=await size();
  await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",image,"createdAt","updatedAt") SELECT md5(n::text),'Calendar fixture '||n,'user-'||n||'@example.test',true,'https://avatars.githubusercontent.com/u/'||n||'?v=4',clock_timestamp(),clock_timestamp() FROM generate_series(1,10000) n`);
  await pool.query(`INSERT INTO "account"(id,"userId","providerId","accountId","accessToken","createdAt","updatedAt") SELECT md5('github-'||n),md5(n::text),'github',n::text,repeat('x',128),clock_timestamp(),clock_timestamp() FROM generate_series(1,10000) n`);
  if(profile.password){await pool.query(`INSERT INTO "account"(id,"userId","providerId","accountId",password,"createdAt","updatedAt") SELECT md5('password-'||n),md5(n::text),'credential',md5(n::text),repeat('x',161),clock_timestamp(),clock_timestamp() FROM generate_series(1,10000) n`);await pool.query(`INSERT INTO cal_password_recovery(user_id,code_hash) SELECT md5(n::text),md5(n||'-'||c)||md5('recovery-'||n||'-'||c) FROM generate_series(1,10000) n CROSS JOIN generate_series(1,5) c`);}
  await pool.query(`INSERT INTO cal_favorites(user_id,instrument_id) SELECT md5(n::text),'sh'||(600000+f) FROM generate_series(1,10000) n CROSS JOIN generate_series(1,$1::int) f`,[profile.favorites]);
  await pool.query(`INSERT INTO "session"(id,"userId",token,"expiresAt","createdAt","updatedAt","ipAddress","userAgent") SELECT md5('session-'||n||'-'||s),md5(n::text),md5(n||'-'||s)||substr(md5('token-'||n||'-'||s),1,11),clock_timestamp()+INTERVAL '7 days',clock_timestamp(),clock_timestamp(),'192.0.2.1',repeat('x',150) FROM generate_series(1,10000) n CROSS JOIN generate_series(1,$1::int) s`,[profile.sessions]);
  await pool.query(`INSERT INTO cal_cli_credentials(id,user_id,token_hash,scopes,expires_at) SELECT gen_random_uuid(),md5(n::text),md5(n||'-'||c)||md5('cli-'||n||'-'||c),ARRAY['watchlist:read','watchlist:write'],clock_timestamp()+INTERVAL '30 days' FROM generate_series(1,10000) n CROSS JOIN generate_series(1,$1::int) c`,[profile.cli]);
  const total=await size();console.log(JSON.stringify({profile:profile.name,registeredUsers:10000,favoritesEach:profile.favorites,activeSessionsEach:profile.sessions,cliCredentialsEach:profile.cli,incrementalBytes:total-baseline,bytesPerUser:(total-baseline)/10000,includesIndexes:true}));
 }
}finally{await runtime?.stopAnalytics();await pool?.end();await database?.stop();}
