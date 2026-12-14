// Feature #20: replays every migration, then checks the shared SQL that all four
// backends call: queue_post_service_survey (post-service delivery that honors the
// #19 opt-outs) and customer_nps_signal (the NPS factor for churn scoring).
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '../.callback-test-runtime/node_modules/@electric-sql/pglite/dist/index.js';
const db=new PGlite();
const root=new URL('../shared/database/',import.meta.url);
for(const name of (await readdir(root)).filter(n=>n.endsWith('.sql')).sort()) {
 if(name==='003_seed_data.sql')continue;
 await db.exec((await readFile(new URL(name,root),'utf8')).replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/g,'').replace(/uuid_generate_v4\(\)/g,'gen_random_uuid()'));
}
const id=n=>`00000000-0000-0000-0000-${String(n).padStart(12,'0')}`;
const tenant=id(1),manager=id(2),techUser=id(3),tech=id(4);
const portal='https://portal.example.test/';
let checks=0;
const eq=(a,b,m)=>{assert.deepEqual(a,b,m);checks++;};
const one=async(sql,params=[])=>(await db.query(sql,params)).rows[0];
await db.query("INSERT INTO tenants(id,name) VALUES($1,'One')",[tenant]);
await db.query("INSERT INTO users(id,tenant_id,email,password_hash,role) VALUES($1,$3,'manager@test','x','MANAGER'),($2,$3,'tech@test','x','TECHNICIAN')",[manager,techUser,tenant]);
await db.query('INSERT INTO technicians(id,user_id) VALUES($1,$2)',[tech,techUser]);

let seq=100;
async function customer({phone=null,receivesSms=true,email=null,prefs=null}={}) {
 const user=id(seq++),cust=id(seq++),prop=id(seq++);
 await db.query("INSERT INTO users(id,tenant_id,email,password_hash,role) VALUES($1,$2,$3,'x','CUSTOMER')",[user,tenant,`login-${user}@test`]);
 await db.query("INSERT INTO customers(id,user_id,name) VALUES($1,$2,'Client')",[cust,user]);
 await db.query("INSERT INTO properties(id,customer_id,address) VALUES($1,$2,'Place')",[prop,cust]);
 if(phone)await db.query("INSERT INTO customer_phones(customer_id,phone_number,type,is_primary,receives_sms) VALUES($1,$2,'MOBILE',true,$3)",[cust,phone,receivesSms]);
 if(email)await db.query('INSERT INTO customer_emails(customer_id,email_address,is_primary) VALUES($1,$2,true)',[cust,email]);
 if(prefs)await db.query('INSERT INTO notification_preferences(customer_id,sms_enabled,email_enabled) VALUES($1,$2,$3)',[cust,prefs.sms,prefs.email]);
 return {user,cust,prop};
}
async function job(c,status='completed',purpose='standard') {
 const j=id(seq++);
 await db.query('INSERT INTO jobs(id,tenant_id,customer_id,property_id,technician_id,status,actual_arrival) VALUES($1,$2,$3,$4,$5,$6,now())',[j,tenant,c.cust,c.prop,tech,status]);
 if(purpose!=='standard'){await db.query("SELECT set_config('crm.callback_authorized','true',false)");await db.query('UPDATE jobs SET purpose=$2 WHERE id=$1',[j,purpose]);await db.query("SELECT set_config('crm.callback_authorized','false',false)");}
 return j;
}
const queue=async(j,url=portal)=>(await one('SELECT queue_post_service_survey($1::uuid,$2::text) AS id',[j,url])).id;
const messages=async j=>(await db.query('SELECT channel,contact_target,message_content,status,scheduled_for>now() AS later FROM notification_queue WHERE job_id=$1 ORDER BY channel',[j])).rows;

// 1. A job completed through job_api by the technician queues SMS and email with the survey link.
const a=await customer({phone:'+15550000001',email:'a@test'});
let j=(await one("SELECT job_api('create',$1,$2,$3::jsonb) AS v",[tenant,manager,JSON.stringify({customer_id:a.cust,property_id:a.prop,technician_id:tech})])).v;
await db.query("SELECT job_api('update',$1,$2,$3::jsonb)",[tenant,manager,JSON.stringify({id:j.id,status:'scheduled'})]);
await db.query("SELECT job_api('clock_in',$1,$2,$3::jsonb)",[tenant,techUser,JSON.stringify({id:j.id})]);
eq((await one("SELECT job_api('clock_out',$1,$2,$3::jsonb) AS v",[tenant,techUser,JSON.stringify({id:j.id})])).v.status,'completed');
const survey=await queue(j.id);
assert.ok(survey);checks++;
const s=await one('SELECT tenant_id,customer_id,technician_id,status,extract(day FROM expires_at-sent_at)::int AS ttl FROM surveys WHERE id=$1',[survey]);
eq([s.tenant_id,s.customer_id,s.technician_id,s.status],[tenant,a.cust,tech,'sent']);
eq(s.ttl,7,'survey expires after 7 days');
let m=await messages(j.id);
eq(m.map(x=>[x.channel,x.contact_target,x.status,x.later]),[['EMAIL','a@test','pending',true],['SMS','+15550000001','pending',true]]);
assert.ok(m.every(x=>x.message_content.includes(`https://portal.example.test/surveys/${survey}`)));checks++;
assert.ok(m.find(x=>x.channel==='SMS').message_content.includes('Reply STOP'));checks++;

// 2. Idempotent: a second call for the same job queues nothing.
eq(await queue(j.id),null);
eq((await messages(j.id)).length,2);

// 3. Survey fatigue: a second completed job within 30 days gets no survey.
eq(await queue(await job(a)),null);

// 4. Opt-outs from #19.
const smsOff=await customer({phone:'+15550000002',email:'b@test',prefs:{sms:false,email:true}});
j=await job(smsOff);assert.ok(await queue(j));checks++;
eq((await messages(j)).map(x=>x.channel),['EMAIL'],'SMS STOP is honored');
const emailOff=await customer({phone:'+15550000003',email:'c@test',prefs:{sms:true,email:false}});
j=await job(emailOff);assert.ok(await queue(j));checks++;
eq((await messages(j)).map(x=>x.channel),['SMS'],'email unsubscribe is honored');
const allOff=await customer({phone:'+15550000004',email:'d@test',prefs:{sms:false,email:false}});
j=await job(allOff);
eq(await queue(j),null,'fully opted-out customer gets no survey');
eq((await one('SELECT count(*)::int AS n FROM surveys WHERE customer_id=$1',[allOff.cust])).n,0);
const noConsent=await customer({phone:'+15550000005',receivesSms:false,prefs:{sms:true,email:false}});
j=await job(noConsent);
eq(await queue(j),null,'phone without SMS consent is not texted');

// 5. Fallback to the login email when there is no customer_emails row.
const loginOnly=await customer({});
j=await job(loginOnly);assert.ok(await queue(j));checks++;
eq((await messages(j)).map(x=>[x.channel,x.contact_target]),[['EMAIL',`login-${loginOnly.user}@test`]]);

// 6. Only completed standard jobs, and only with a portal URL.
const e=await customer({email:'e@test'});
eq(await queue(await job(e,'in_progress')),null);
eq(await queue(await job(e,'completed','return_visit')),null,'callback return visits are not surveyed');
eq(await queue(await job(e),''),null,'no portal URL, no survey');
eq(await queue(id(999)),null,'unknown job');
assert.ok(await queue(await job(e),'https://portal.example.test'));checks++;

// 7. customer_nps_signal: latest answer in the last 365 days.
const signal=async c=>(await one('SELECT customer_nps_signal($1::uuid) AS v',[c])).v;
eq(await signal(e.cust),null,'no answer, no signal');
const answer=async(c,score,daysAgo)=>{
 const sv=(await one("INSERT INTO surveys(tenant_id,customer_id,status) VALUES($1,$2,'completed') RETURNING id",[tenant,c])).id;
 await db.query("INSERT INTO survey_responses(survey_id,nps_score,responded_at) VALUES($1,$2,now()-($3||' days')::interval)",[sv,score,String(daysAgo)]);
 return sv;
};
await answer(e.cust,10,400);
eq(await signal(e.cust),null,'answers older than a year are ignored');
await answer(e.cust,3,20);
let sig=await signal(e.cust);
eq([sig.score,sig.category,sig.adjustment],[3,'detractor',-20]);
const latest=await answer(e.cust,9,2);
sig=await signal(e.cust);
eq([sig.score,sig.category,sig.adjustment,sig.surveyId],[9,'promoter',10,latest]);
await answer(e.cust,7,1);
sig=await signal(e.cust);
eq([sig.category,sig.adjustment],['passive',0]);

console.log(checks+' NPS automation checks passed');
await db.close();
