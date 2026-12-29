// Feature #24: replays every migration, then checks the shared SQL that all four
// backends call: queue_visit_reminders (the 15-minute reminder sweep that honors
// the #19 opt-outs and quiet hours) and visit_calendar_api (projected recurring
// visits for the calendars, and the managers' reminder switches).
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
const tenant=id(1),manager=id(2),techUser=id(3),tech=id(4),dispatcher=id(5),otherTenant=id(6),otherManager=id(7);
const zone='America/Denver';
let checks=0;
const eq=(a,b,m)=>{assert.deepEqual(a,b,m);checks++;};
const one=async(sql,params=[])=>(await db.query(sql,params)).rows[0];
const rejects=async(promise,code,m)=>{await assert.rejects(promise,e=>e.code===code,m);checks++;};
await db.query("INSERT INTO tenants(id,name,recurring_timezone) VALUES($1,'One',$2),($3,'Two',NULL)",[tenant,zone,otherTenant]);
await db.query("INSERT INTO users(id,tenant_id,email,password_hash,role) VALUES($1,$4,'manager@test','x','MANAGER'),($2,$4,'tech@test','x','TECHNICIAN'),($3,$4,'dispatch@test','x','DISPATCHER'),($5,$6,'m2@test','x','MANAGER')",[manager,techUser,dispatcher,tenant,otherManager,otherTenant]);
await db.query('INSERT INTO technicians(id,user_id) VALUES($1,$2)',[tech,techUser]);

let seq=100;
async function customer({phone=null,receivesSms=true,email=null,prefs=null}={}) {
 const user=id(seq++),cust=id(seq++),prop=id(seq++);
 await db.query("INSERT INTO users(id,tenant_id,email,password_hash,role) VALUES($1,$2,$3,'x','CUSTOMER')",[user,tenant,`login-${user}@test`]);
 await db.query("INSERT INTO customers(id,user_id,name) VALUES($1,$2,'Client')",[cust,user]);
 await db.query("INSERT INTO properties(id,customer_id,address) VALUES($1,$2,'12 Elm St')",[prop,cust]);
 if(phone)await db.query("INSERT INTO customer_phones(customer_id,phone_number,type,is_primary,receives_sms) VALUES($1,$2,'MOBILE',true,$3)",[cust,phone,receivesSms]);
 if(email)await db.query('INSERT INTO customer_emails(customer_id,email_address,is_primary) VALUES($1,$2,true)',[cust,email]);
 if(prefs)await db.query('INSERT INTO notification_preferences(customer_id,sms_enabled,email_enabled,quiet_hours_start,quiet_hours_end) VALUES($1,$2,$3,$4,$5)',[cust,prefs.sms??true,prefs.email??true,prefs.quietStart??null,prefs.quietEnd??null]);
 return {user,cust,prop};
}
async function job(c,start,{status='scheduled',departure=null,contract=null}={}) {
 const j=id(seq++);
 await db.query('INSERT INTO jobs(id,tenant_id,customer_id,property_id,technician_id,status,scheduled_start,actual_departure,contract_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[j,tenant,c.cust,c.prop,tech,status,start,departure,contract]);
 return j;
}
// A wall-clock time in the tenant zone, `days` from today.
const local=async(days,time)=>(await one(`SELECT ((current_date+$1::int)::timestamp+$2::time) AT TIME ZONE '${zone}' AS t`,[days,time])).t;
const plus=(t,hours)=>new Date(new Date(t).getTime()+hours*3600000);
const sweep=async at=>(await one('SELECT queue_visit_reminders($1::timestamptz) AS v',[at])).v;
// Reminders and notices only: booking emails (migration 068) carry a subject.
const messages=async j=>(await db.query('SELECT channel,contact_target,message_content,scheduled_for FROM notification_queue WHERE job_id=$1 AND subject IS NULL ORDER BY channel,scheduled_for',[j])).rows;
const api=async(action,actor,body={},t=tenant)=>(await one('SELECT visit_calendar_api($1,$2,$3,$4::jsonb) AS v',[action,t,actor,JSON.stringify(body)])).v;

// 1. Defaults: only the 48-hour reminder is on, as the old crons sent it.
eq(await api('settings',manager),{reminder_48h:true,reminder_same_day:false,completed_notice:false,timezone:zone,last_7_days:{reminder_48h:0,reminder_same_day:0,completed_notice:0,not_reachable:0}});
eq((await api('settings',otherManager,{},otherTenant)).timezone,'UTC','falls back to UTC');

// 2. A visit 30 hours out gets one 48-hour reminder by SMS and email, in local time.
const evening=await local(2,'22:00');
const a=await customer({phone:'+15550000001',email:'a@test'});
let j=await job(a,plus(evening,30));
eq(await sweep(evening),{reminder_48h:1,reminder_same_day:0,completed_notice:0});
let m=await messages(j);
eq(m.map(x=>[x.channel,x.contact_target]),[['EMAIL','a@test'],['SMS','+15550000001']]);
const localStart=(await one(`SELECT to_char($1::timestamptz AT TIME ZONE '${zone}','FMDay, FMMonth FMDD "at" FMHH12:MI AM') AS s`,[plus(evening,30)])).s;
assert.ok(m.every(x=>x.message_content.includes(localStart)),`message names ${localStart}`);checks++;
assert.ok(m.find(x=>x.channel==='SMS').message_content.endsWith('Reply STOP to opt out.'));checks++;

// 3. Idempotent, and a rescheduled visit is reminded again for its new time.
eq((await sweep(evening)).reminder_48h,0);
eq((await sweep(plus(evening,0.25))).reminder_48h,0,'later sweeps send nothing new');
await db.query('UPDATE jobs SET scheduled_start=$2 WHERE id=$1',[j,plus(evening,40)]);
eq((await sweep(evening)).reminder_48h,1,'rescheduled visit');
eq((await messages(j)).length,4);

// 4. Outside the 24-48 hour window, or not scheduled: nothing.
const b=await customer({email:'b@test'});
const far=await job(b,plus(evening,50)),near=await job(b,plus(evening,10)),draft=await job(b,plus(evening,30),{status:'draft'});
eq((await sweep(evening)).reminder_48h,0);
eq([(await messages(far)).length,(await messages(near)).length,(await messages(draft)).length],[0,0,0]);

// 5. #19 opt-outs and SMS consent.
const smsOff=await customer({phone:'+15550000002',email:'c@test',prefs:{sms:false}});
const emailOff=await customer({phone:'+15550000003',email:'d@test',prefs:{email:false}});
const allOff=await customer({phone:'+15550000004',email:'e@test',prefs:{sms:false,email:false}});
const noConsent=await customer({phone:'+15550000005',receivesSms:false,prefs:{email:false}});
const loginOnly=await customer({});
const jobs5=[await job(smsOff,plus(evening,30)),await job(emailOff,plus(evening,30)),await job(allOff,plus(evening,30)),await job(noConsent,plus(evening,30)),await job(loginOnly,plus(evening,30))];
eq((await sweep(evening)).reminder_48h,5);
eq((await Promise.all(jobs5.map(messages))).map(x=>x.map(y=>y.channel)),[['EMAIL'],['SMS'],[],[],['EMAIL']]);
eq((await messages(jobs5[4]))[0].contact_target,`login-${loginOnly.user}@test`,'falls back to the login email');
eq((await one('SELECT channels FROM visit_reminders WHERE job_id=$1',[jobs5[2]])).channels,[],'unreachable customers are recorded once');
eq((await sweep(evening)).reminder_48h,0);

// 6. Quiet hours (21:00-08:00 local) defer the SMS to 08:00; email goes now.
const quiet=await customer({phone:'+15550000006',email:'q@test',prefs:{quietStart:'21:00',quietEnd:'08:00'}});
j=await job(quiet,plus(evening,30));
await sweep(evening);
m=await messages(j);
eq(m.map(x=>[x.channel,new Date(x.scheduled_for).toISOString()]),[['EMAIL',new Date(evening).toISOString()],['SMS',new Date(await local(3,'08:00')).toISOString()]]);

// 7. Settings: managers only, booleans only.
await rejects(api('settings',dispatcher),'P0403','dispatchers cannot read reminder settings');
await rejects(api('save_settings',techUser,{reminder_same_day:true}),'P0403');
await rejects(api('save_settings',manager,{reminder_same_day:'yes'}),'P0400');
await rejects(api('save_settings',manager,{sms_everyone:true}),'P0400');
await rejects(api('settings',id(999)),'P0401');
eq((await api('save_settings',manager,{reminder_same_day:true,completed_notice:true,tenant_id:otherTenant})).reminder_same_day,true);
eq((await api('settings',otherManager,{},otherTenant)).reminder_same_day,false,'a forged tenant_id changes nothing');

// 8. Same-day reminders start at 07:00 local for visits later that day.
const day=await customer({phone:'+15550000007',email:'s@test',prefs:{quietStart:'21:00',quietEnd:'08:00'}});
const lunch=await job(day,await local(5,'13:00')),tomorrow=await job(day,await local(6,'09:00')),early=await job(day,await local(5,'07:45'));
eq((await sweep(await local(5,'06:30'))).reminder_same_day,0,'not before 07:00');
eq((await sweep(await local(5,'07:00'))).reminder_same_day,2);
eq((await messages(lunch)).map(x=>x.channel),['EMAIL','SMS']);
assert.ok((await messages(lunch))[0].message_content.includes('today at 1:00 PM'));checks++;
eq((await messages(early)).map(x=>x.channel),['EMAIL'],'an SMS held by quiet hours past the visit start is dropped');
eq((await messages(tomorrow)).filter(x=>x.message_content.includes('today')).length,0,'tomorrow\'s visit gets its 48-hour reminder, not a same-day one');
eq((await sweep(await local(5,'09:00'))).reminder_same_day,0);

// 9. Completed confirmations for visits completed in the last 6 hours.
const noon=await local(7,'12:00');
const done=await job(a,plus(noon,-3),{status:'completed',departure:plus(noon,-1)});
const old=await job(a,plus(noon,-9),{status:'completed',departure:plus(noon,-7)});
const invoiced=await job(b,plus(noon,-4),{status:'invoiced',departure:plus(noon,-2)});
eq((await sweep(noon)).completed_notice,2);
eq((await messages(done)).map(x=>x.channel),['EMAIL','SMS']);
assert.ok((await messages(done))[0].message_content.startsWith('Your service visit is complete.'));checks++;
eq([(await messages(old)).length,(await messages(invoiced)).length],[0,1]);
eq((await sweep(noon)).completed_notice,0);

// 10. A switched-off reminder sends nothing.
await api('save_settings',manager,{reminder_48h:false});
const off=await job(a,plus(evening,30));
eq((await sweep(evening)).reminder_48h,0);
eq((await messages(off)).length,0);
const counts=(await api('settings',manager)).last_7_days;
eq([counts.reminder_same_day,counts.completed_notice,counts.not_reachable],[2,2,2],'managers see what went out this week');

// 11. Projected visits from active recurring contracts.
const today=(await one(`SELECT (now() AT TIME ZONE '${zone}')::date::text AS d`)).d;
const addDays=(d,n)=>new Date(Date.parse(d+'T12:00:00Z')+n*864e5).toISOString().slice(0,10);
const pc=await customer({email:'p@test'}),other=await customer({email:'o@test'});
const contract=id(seq++),ended=id(seq++),paused=id(seq++),oneTime=id(seq++);
await db.query(`INSERT INTO service_contracts(id,tenant_id,customer_id,property_id,cadence,start_date,end_date,status) VALUES
 ($1,$5,$6,$7,'MONTHLY',$8,NULL,'active'),($2,$5,$6,$7,'MONTHLY',$8,$9,'active'),($3,$5,$6,$7,'MONTHLY',$8,NULL,'paused'),($4,$5,$6,$7,'ONE_TIME',$8,NULL,'active')`,
 [contract,ended,paused,oneTime,tenant,pc.cust,pc.prop,addDays(today,-10),addDays(today,5)]);
const range={from:`${today}T00:00:00-07:00`,through:`${addDays(today,62)}T00:00:00-07:00`};
const nominal=async n=>(await one("SELECT recurring_date($1::date,'MONTHLY',$2)::text AS d",[addDays(today,-10),n])).d;
let p=await api('projected',manager,range);
eq(p.map(x=>[x.contractId,x.start,x.status,x.allDay]),[[contract,await nominal(1),'projected',true],[contract,await nominal(2),'projected',true]]);
eq(p[0].title,'Projected: Client - 12 Elm St');
eq(p[0].id,`projected-${contract}-1`);
eq((await api('projected',pc.user,range)).length,2,'customers see their own projected visits');
eq((await api('projected',other.user,range)).length,0,'and nobody else\'s');
eq((await api('projected',other.user,{...range,customer_id:pc.cust})).length,0,'customer filter cannot widen a customer view');
eq((await api('projected',dispatcher,{...range,customer_id:other.cust})).length,0);
// A booked visit within a week fulfils the projection; a cancelled one does not.
const cancelled=await job(pc,await local(Math.round((Date.parse(await nominal(1))-Date.parse(today))/864e5)+3,'10:00'),{status:'cancelled',contract});
eq((await api('projected',manager,range)).length,2,'cancelled visits do not count');
await db.query("UPDATE jobs SET status='scheduled' WHERE id=$1",[cancelled]);
eq((await api('projected',manager,range)).map(x=>x.start),[await nominal(2)],'booked visit replaces its projection');
await rejects(api('projected',techUser,range),'P0403','technicians do not get projections');
await rejects(api('projected',manager,{from:range.from,through:`${addDays(today,70)}T00:00:00Z`}),'P0400');
await rejects(api('projected',manager,{from:'soon',through:range.through}),'P0400');
await rejects(api('projected',manager,{...range,limit:5}),'P0400');
await rejects(api('nope',manager),'P0400');
eq(await api('projected',manager,{from:`${addDays(today,-60)}T00:00:00Z`,through:`${addDays(today,-1)}T00:00:00Z`}),[],'no projections in the past');

console.log(`visit calendar and reminder SQL: ${checks} checks passed`);
