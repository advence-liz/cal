const valid=value=>Number.isSafeInteger(value)&&value>=0;
// Reproducible 10,000-user PostgreSQL fixtures, including indexes. Planning
// references, never a claim about the current production population.
export const REFERENCE_BYTES={ordinary:5557,heavy:12815};
export function estimateCapacity({registeredUsers,coreAllocatedBytes,storage}){
 if(!valid(registeredUsers)||!valid(coreAllocatedBytes)||!storage||![storage.databaseBytes,storage.analyticsBytes,storage.databaseBudgetBytes,storage.analyticsBudgetBytes].every(valid)||storage.databaseBudgetBytes===0)throw Error('Invalid capacity sample');
 const observedBytesPerUser=registeredUsers>=100?Math.ceil(coreAllocatedBytes/registeredUsers):null;
 const availableBytes=Math.max(0,Math.floor(storage.databaseBudgetBytes*.6-storage.databaseBytes-Math.max(0,storage.analyticsBudgetBytes-storage.analyticsBytes)));
 return {registeredUsers,coreAllocatedBytes,observedBytesPerUser,availableBytes,sampleQuality:observedBytesPerUser===null?'insufficient_sample':'population_average',referenceBytesPerUser:REFERENCE_BYTES,additionalUsers:Object.fromEntries(Object.entries(REFERENCE_BYTES).map(([name,cost])=>[name,Math.floor(availableBytes/Math.max(cost,observedBytesPerUser??0))])),performanceGuarantee:false,metric:'postgres_allocated_account_bytes',minimumSampleUsers:100};
}
export async function migrateCapacity(pool){await pool.query('CREATE TABLE IF NOT EXISTS cal_capacity_samples(day DATE PRIMARY KEY,registered_users BIGINT NOT NULL,core_bytes BIGINT NOT NULL,sampled_at TIMESTAMPTZ NOT NULL)');}
export async function readCapacity(pool,storage){
 const {rows}=await pool.query(`SELECT (SELECT count(*) FROM "user") AS users,COALESCE(sum(pg_total_relation_size(to_regclass(name))),0) AS bytes,clock_timestamp() AS sampled_at FROM unnest(ARRAY['"user"','"account"','"session"','cal_favorites','cal_password_recovery','cal_cli_credentials','cal_user_security','cal_admin_sessions']) AS name`);
 const sample=rows[0],value=estimateCapacity({registeredUsers:Number(sample.users),coreAllocatedBytes:Number(sample.bytes),storage});
 await pool.query(`INSERT INTO cal_capacity_samples(day,registered_users,core_bytes,sampled_at) VALUES(($1::timestamptz AT TIME ZONE 'Asia/Shanghai')::date,$2,$3,$1) ON CONFLICT(day) DO UPDATE SET registered_users=$2,core_bytes=$3,sampled_at=$1 WHERE cal_capacity_samples.sampled_at<=$1`,[sample.sampled_at,value.registeredUsers,value.coreAllocatedBytes]);
 await pool.query("DELETE FROM cal_capacity_samples WHERE day<(clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date-89");
 const history=await pool.query('SELECT day::text AS day,registered_users::text AS users,core_bytes::text AS bytes,sampled_at FROM cal_capacity_samples ORDER BY day DESC LIMIT 90');
 return {...value,sampledAt:sample.sampled_at,history:history.rows.map(row=>({day:row.day,registeredUsers:Number(row.users),coreAllocatedBytes:Number(row.bytes),sampledAt:row.sampled_at}))};
}
