const DAY=86400000;
export async function migrateStorage(pool){
 await pool.query(`CREATE TABLE IF NOT EXISTS cal_storage_policy(id INTEGER PRIMARY KEY CHECK(id=1),database_bytes BIGINT NOT NULL,analytics_bytes BIGINT NOT NULL,database_budget BIGINT NOT NULL,analytics_budget BIGINT NOT NULL,sampled_at TIMESTAMPTZ NOT NULL,cleaned_at TIMESTAMPTZ,paused_since TIMESTAMPTZ)`);
 await pool.query(`CREATE TABLE IF NOT EXISTS cal_analytics_coverage(day DATE PRIMARY KEY,reason TEXT NOT NULL CHECK(reason IN ('capacity','daily_limit','rate_limit')))`);
}
export function createStoragePolicy({pool,enabled=true,databaseBudgetBytes=512*1024*1024,analyticsBudgetBytes=100*1024*1024,batchSize=1000,cleanupRounds=5,log=()=>{}}){
 for(const value of [databaseBudgetBytes,analyticsBudgetBytes,batchSize])if(!Number.isSafeInteger(value)||value<=0)throw Error('Invalid storage budget');
 if(batchSize>1000||!Number.isInteger(cleanupRounds)||cleanupRounds<1||cleanupRounds>5)throw Error('Invalid cleanup batch');
 let stopped=false,pending=null,nextCheck=0,cached=null;
 const classify=row=>{const databaseBytes=Number(row.database_bytes),analyticsBytes=Number(row.analytics_bytes),databaseBudget=Number(row.database_budget??databaseBudgetBytes),analyticsBudget=Number(row.analytics_budget??analyticsBudgetBytes),ratio=databaseBytes/databaseBudget;return {databaseBytes,analyticsBytes,databaseBudgetBytes:databaseBudget,analyticsBudgetBytes:analyticsBudget,sampledAt:row.sampled_at,status:ratio>=.8||analyticsBytes>=analyticsBudget?'paused':ratio>=.7?'reduced':ratio>=.6?'warning':'normal',dailyLimit:ratio>=.7?500:2000,metric:'postgres_allocated_bytes',platformComputeAndTransfer:'not_measured'};};
 async function measure(client){const {rows}=await client.query(`SELECT pg_database_size(current_database()) AS database_bytes,COALESCE(pg_total_relation_size(to_regclass('cal_analytics_events')),0)+COALESCE(pg_total_relation_size(to_regclass('cal_analytics_limits')),0)+pg_total_relation_size('cal_analytics_coverage') AS analytics_bytes,clock_timestamp() AS sampled_at`);return classify(rows[0]);}
 async function save(client,value){
  const previous=await client.query('SELECT * FROM cal_storage_policy WHERE id=1 FOR UPDATE'),old=previous.rows[0];
  if(old&&new Date(old.sampled_at)>new Date(value.sampledAt)){cached=classify(old);return;}
  const began=old?.paused_since??(value.status==='paused'?value.sampledAt:null);
  if(began)await client.query(`INSERT INTO cal_analytics_coverage(day,reason) SELECT d::date,'capacity' FROM generate_series(GREATEST(($1::timestamptz AT TIME ZONE 'Asia/Shanghai')::date,(clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date-89),(clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date,INTERVAL '1 day') d ON CONFLICT(day) DO NOTHING`,[began]);
  const {rows}=await client.query(`INSERT INTO cal_storage_policy(id,database_bytes,analytics_bytes,database_budget,analytics_budget,sampled_at,paused_since) VALUES(1,$1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET database_bytes=$1,analytics_bytes=$2,database_budget=$3,analytics_budget=$4,sampled_at=$5,paused_since=$6 WHERE cal_storage_policy.sampled_at<=$5 RETURNING *`,[value.databaseBytes,value.analyticsBytes,databaseBudgetBytes,analyticsBudgetBytes,value.sampledAt,value.status==='paused'?began:null]);
  if(rows[0]){const next=classify(rows[0]);if(next.status!=='normal'&&next.status!==cached?.status){try{log(`Storage budget status=${next.status}; metric=postgres_allocated_bytes.`);}catch{}}cached=next;}
 }
 async function state(client=pool){const {rows}=await client.query('SELECT * FROM cal_storage_policy WHERE id=1');if(!rows[0])throw Error('Storage policy unavailable');cached=classify(rows[0]);return cached;}
 async function limited(client,reason,day){await client.query(`INSERT INTO cal_analytics_coverage(day,reason) VALUES($1::date,$2) ON CONFLICT(day) DO NOTHING`,[day,reason]);}
 async function clean(client){
  const remove=async(table,condition)=>{for(let round=0;round<cleanupRounds;round++){const result=await client.query(`DELETE FROM "${table}" WHERE ctid IN(SELECT ctid FROM "${table}" WHERE ${condition} LIMIT $1 FOR UPDATE SKIP LOCKED)`,[batchSize]);if(result.rowCount<batchSize)break;}};
  // Static allowlist only. Active credentials, users, favorites and recovery
  // codes are deliberately excluded; session proofs cascade with sessions.
  for(const [table,condition]of [
   ['session','"expiresAt"<=clock_timestamp()'],['verification','"expiresAt"<=clock_timestamp()'],
   ['cal_cli_devices','expires_at<=clock_timestamp()'],['cal_cli_credentials','expires_at<=clock_timestamp()'],
   ['cal_password_github','expires_at<=clock_timestamp()'],['cal_password_limits',"window_at<clock_timestamp()-INTERVAL '1 day'"],
   ['cal_admin_limits',"window_at<clock_timestamp()-INTERVAL '1 day'"],['cal_admin_audit',"created_at<clock_timestamp()-INTERVAL '180 days'"],
   ['rateLimit','"lastRequest"<(extract(epoch FROM clock_timestamp()-INTERVAL \'2 days\')*1000)::bigint'],
   ['cal_analytics_coverage',"day<(clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date-89"],
  ])await remove(table,condition);
  for(const [table,condition]of [['cal_analytics_events',"occurred_at<(((clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date-89)::timestamp AT TIME ZONE 'Asia/Shanghai')"],['cal_analytics_limits',"bucket<clock_timestamp()-INTERVAL '2 days'"]]){
    const found=await client.query('SELECT to_regclass($1) AS present',[table]);if(found.rows[0].present)await remove(table,condition);
  }
 }
 function refresh({force=false}={}){
  if(!enabled||stopped)return Promise.resolve(cached);if(pending)return pending;if(!force&&Date.now()<nextCheck)return Promise.resolve(cached);
  nextCheck=Date.now()+DAY;let client,expired=false;const deadline=Date.now()+8000;
  const job=(async()=>{try{client=await pool.connect();client.on('error',onError);if(expired||Date.now()>=deadline)throw Error('Storage timeout');await client.query('BEGIN');await client.query("SET LOCAL statement_timeout='2000ms'; SET LOCAL idle_in_transaction_session_timeout='5000ms'");const {rows}=await client.query('SELECT pg_try_advisory_xact_lock(16501326,1) AS locked');if(!rows[0].locked){const shared=await client.query('SELECT * FROM cal_storage_policy WHERE id=1');if(shared.rows[0])cached=classify(shared.rows[0]);nextCheck=Date.now()+60000;await client.query('ROLLBACK');return cached;}
   const previous=await client.query('SELECT * FROM cal_storage_policy WHERE id=1');const row=previous.rows[0];
   if(!force&&row&&row.cleaned_at&&Date.now()-new Date(row.cleaned_at).getTime()<DAY&&Number(row.database_budget)===databaseBudgetBytes&&Number(row.analytics_budget)===analyticsBudgetBytes){cached=classify(row);await client.query('COMMIT');return cached;}
   await clean(client);const value=await measure(client);await save(client,value);await client.query('UPDATE cal_storage_policy SET cleaned_at=clock_timestamp() WHERE id=1');if(expired||Date.now()>=deadline)throw Error('Storage timeout');await client.query('COMMIT');return cached;
  }catch(error){expired=true;nextCheck=Date.now()+3600000;if(client)void client.end().catch(()=>{});throw error;}finally{if(client){client.release(expired);client.removeListener('error',onError);}}})();
  const onError=()=>{expired=true;if(client)void client.end().catch(()=>{});};
  // The response has a deadline; pending remains reserved until actual late
  // checkout settles. No interval keeps a sleeping database awake.
  let timer;const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;if(client)void client.end().catch(()=>{});reject(Error('Storage timeout'));},8000);timer.unref?.();});
  const response=Promise.race([job,timeout]).finally(()=>clearTimeout(timer));pending=job.catch(()=>{}).finally(()=>{pending=null;});void response.catch(()=>{});return response;
 }
 const ready=enabled?refresh().catch(()=>{try{log('Storage maintenance unavailable.');}catch{}}):Promise.resolve();
 return {ready,state,measure,save,limited,refresh,get collectionEnabled(){return !stopped&&Boolean(cached)&&cached.status!=='paused';},touch(){void refresh().catch(()=>{try{log('Storage maintenance unavailable.');}catch{}});},async stop(){stopped=true;await pending;}};
}
