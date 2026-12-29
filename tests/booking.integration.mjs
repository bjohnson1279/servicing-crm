// Online booking: replays every migration, then checks booking_api, the shared SQL
// behind the customer portal's booking page.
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
const tenant=id(1),manager=id(2),tech=id(3),other=id(4);
const zone='America/Denver';
let checks=0,seq=100;
const eq=(a,b,m)=>{assert.deepEqual(a,b,m);checks++;};
const rejects=async(promise,code,message)=>{await assert.rejects(promise,e=>e.code===code&&(!message||message.test(e.message)));checks++;};
const one=async(sql,params=[])=>(await db.query(sql,params)).rows[0];
const allDays={open_days:[1,2,3,4,5,6,7]};
const api=async(action,actor,body={},rules=allDays,t=tenant)=>(await one('SELECT booking_api($1,$2,$3,$4::jsonb,$5::jsonb) AS v',[action,t,actor,JSON.stringify(body),JSON.stringify(rules)])).v;
const day=async n=>(await one(`SELECT to_char((now() AT TIME ZONE '${zone}')::date+$1::int,'YYYY-MM-DD') AS d`,[n])).d;
const open=async(actor,date,rules)=>(await api('slots',actor,{date},rules)).filter(s=>s.available).map(s=>s.time);

await db.query("INSERT INTO tenants(id,name,recurring_timezone) VALUES($1,'One',$2),($3,'Two',NULL)",[tenant,zone,other]);
await db.query("INSERT INTO users(id,tenant_id,email,password_hash,role) VALUES($1,$3,'m@test','x','MANAGER'),($2,$3,'t@test','x','TECHNICIAN')",[manager,tech,tenant]);
// Off duty right now, which must not matter for a future day.
await db.query("INSERT INTO technicians(user_id,status) VALUES($1,'off_duty')",[tech]);
async function customer(t=tenant) {
 const user=id(seq++),cust=id(seq++),prop=id(seq++);
 await db.query("INSERT INTO users(id,tenant_id,email,password_hash,role) VALUES($1,$2,$3,'x','CUSTOMER')",[user,t,`${user}@test`]);
 await db.query("INSERT INTO customers(id,user_id,name) VALUES($1,$2,'Client')",[cust,user]);
 await db.query("INSERT INTO properties(id,customer_id,address) VALUES($1,$2,'12 Elm St')",[prop,cust]);
 return {user,cust,prop};
}
const a=await customer(),b=await customer(),stranger=await customer(other);
const all=['08:00','10:00','12:00','14:00'];

// 1. Windows are in the tenant's local time, in winter and summer.
const d10=await day(10);
const slots=await api('slots',a.user,{date:d10});
eq(slots.map(s=>s.time),all);
eq(slots.every(s=>s.available),true);
eq((await one(`SELECT to_char($1::timestamptz AT TIME ZONE '${zone}','YYYY-MM-DD HH24:MI') AS s`,[slots[0].start])).s,`${d10} 08:00`);

// 2. A new customer's booking is a draft with the note kept, and is audited.
const booked=await api('create',a.user,{property_id:a.prop,date:d10,time:'10:00',notes:'  Ants in kitchen '});
eq([booked.status,booked.auto_approved,booked.property_id],['draft',false,a.prop]);
const row=await one('SELECT tenant_id,customer_id,customer_notes,scheduled_end-scheduled_start=interval \'2 hours\' AS two FROM jobs WHERE id=$1',[booked.id]);
eq(row,{tenant_id:tenant,customer_id:a.cust,customer_notes:'Ants in kitchen',two:true});
eq((await one("SELECT actor_id FROM audit_logs WHERE entity_id=$1 AND action='job_booked_online'",[booked.id])).actor_id,a.user);
eq((await one("SELECT job_page('list',$1,$2,'{}') AS v",[tenant,manager])).v.items[0].customer_notes,'Ants in kitchen','staff see the note');

// 3. The only technician is taken then: nobody else gets that window.
eq(await open(b.user,d10,allDays),['08:00','12:00','14:00']);
await rejects(api('create',b.user,{property_id:b.prop,date:d10,time:'10:00'}),'P0409',/no longer available/);
await rejects(api('create',a.user,{property_id:a.prop,date:d10,time:'14:00'}),'P0409',/already has a visit/);
await db.query("UPDATE jobs SET status='cancelled' WHERE id=$1",[booked.id]);
eq(await open(b.user,d10,allDays),all,'a cancelled visit frees its window');

// 4. Repeat customers are scheduled at once: a finished visit, or an active contract.
await db.query("INSERT INTO jobs(tenant_id,customer_id,property_id,status,scheduled_start) VALUES($1,$2,$3,'completed',now()-interval '30 days')",[tenant,a.cust,a.prop]);
eq((await api('create',a.user,{property_id:a.prop,date:d10,time:'08:00'})).status,'scheduled');
await db.query("INSERT INTO service_contracts(tenant_id,customer_id,property_id,cadence,start_date,recurring_amount) VALUES($1,$2,$3,'QUARTERLY',current_date,100)",[tenant,b.cust,b.prop]);
eq((await api('create',b.user,{property_id:b.prop,date:d10,time:'14:00'})).auto_approved,true);

// 5. Notice, blackout dates, closed weekdays and the 90-day limit.
eq(await open(a.user,await day(0),allDays),[]);
eq(await open(a.user,await day(-3),{...allDays,min_notice_hours:0}),[]);
const d12=await day(12);
eq(await open(a.user,d12,{...allDays,blackout_dates:[d12]}),[]);
eq(await open(a.user,d12,{...allDays,min_notice_hours:24*30}),[]);
eq(await open(a.user,await day(90),allDays),all);
eq(await open(a.user,await day(91),allDays),[]);
const counts=[];
for(let n=20;n<27;n++)counts.push((await open(a.user,await day(n),{})).length);
eq(counts.filter(Boolean).length,5,'Monday to Friday by default');

// 6. Only the signed-in customer's own properties, and only customers.
await rejects(api('create',a.user,{property_id:b.prop,date:d12,time:'08:00'}),'P0404');
await rejects(api('create',a.user,{property_id:stranger.prop,date:d12,time:'08:00'}),'P0404');
await rejects(api('create',a.user,{property_id:'nope',date:d12,time:'08:00'}),'P0404');
await rejects(api('slots',manager,{date:d12}),'P0403');
await rejects(api('slots',a.user,{date:d12},allDays,other),'P0401');
eq((await api('slots',stranger.user,{date:d12},allDays,other)).some(s=>s.available),false,'no technicians, no openings');

// 7. Bad input.
for(const date of [undefined,'2026-02-31','tomorrow'])await rejects(api('slots',a.user,{date}),'P0400');
await rejects(api('create',a.user,{property_id:a.prop,date:d12,time:'09:00'}),'P0400');
await rejects(api('create',a.user,{property_id:a.prop,date:d12,time:'08:00',notes:'x'.repeat(1001)}),'P0400');
await rejects(api('delete',a.user,{date:d12}),'P0400');

// 8. Moving a visit: own upcoming visits only, into a real opening, keeping its length.
const at=async(date,time)=>(await one(`SELECT ($1::date+$2::time) AT TIME ZONE '${zone}' AS t`,[date,time])).t;
const visit=async(c,start,extra={})=>{
 const v={status:'scheduled',purpose:'standard',hours:2,tech:null,contract:null,...extra},vid=id(seq++);
 await db.query("INSERT INTO jobs(id,tenant_id,customer_id,property_id,status,scheduled_start,scheduled_end,technician_id,contract_id) VALUES($1,$2,$3,$4,$5::job_status,$6::timestamptz,$6::timestamptz+make_interval(hours=>$7::int),$8,$9)",[vid,tenant,c.cust,c.prop,v.status,start,v.hours,v.tech,v.contract]);
 return vid;
};
const job=async v=>one(`SELECT status::text,technician_id,to_char(scheduled_start AT TIME ZONE '${zone}','YYYY-MM-DD HH24:MI') AS start,extract(epoch FROM scheduled_end-scheduled_start)/3600 AS hours,original_start FROM jobs WHERE id=$1`,[v]);
const techId=(await one('SELECT id FROM technicians')).id;
const c=await customer(),d=await customer();
const d40=await day(40),d41=await day(41),d42=await day(42);
const moved=await visit(c,await at(d40,'10:00'),{tech:techId});
await db.query("INSERT INTO notification_queue(tenant_id,customer_id,job_id,channel,contact_target,message_content) VALUES($1,$2,$3,'SMS','1','old time')",[tenant,c.cust,moved]);
eq(await open(c.user,d40,allDays),['08:00','12:00','14:00']);
eq((await api('slots',c.user,{date:d40,id:moved})).every(s=>s.available),true,'a visit does not block its own move');
await rejects(api('slots',b.user,{date:d40,id:moved}),'P0404');
await rejects(api('reschedule',c.user,{id:moved,date:d40,time:'10:00'}),'P0409',/already at that time/);
eq((await api('reschedule',c.user,{id:moved,date:d41,time:'12:00'})).status,'scheduled');
let now=await job(moved);
eq([now.start,Number(now.hours),now.technician_id],[`${d41} 12:00`,2,techId],'a free technician stays on the visit');
eq(now.original_start.toISOString(),(await at(d40,'10:00')).toISOString());
eq((await one("SELECT status FROM notification_queue WHERE job_id=$1 AND channel='SMS'",[moved])).status,'cancelled');
eq((await one("SELECT old_values->>'id' AS o FROM audit_logs WHERE entity_id=$1 AND action='job_rescheduled_online'",[moved])).o,moved);
await api('reschedule',c.user,{id:moved,date:d41,time:'08:00'});
eq((await job(moved)).original_start.toISOString(),(await at(d40,'10:00')).toISOString(),'the first date is kept');
const blocker=await visit(d,await at(d42,'08:00'));
await rejects(api('reschedule',c.user,{id:moved,date:d42,time:'08:00'}),'P0409',/no longer available/);
await visit(c,await at(d42,'14:00'));
await rejects(api('reschedule',c.user,{id:moved,date:d42,time:'10:00'}),'P0409',/already has a visit/);
await rejects(api('reschedule',c.user,{id:moved,date:d41,time:'09:00'}),'P0400');
await rejects(api('reschedule',c.user,{id:moved,date:'x',time:'08:00'}),'P0400');
await rejects(api('reschedule',c.user,{id:moved,date:d12,time:'08:00'},{...allDays,blackout_dates:[d12]}),'P0409');
await rejects(api('reschedule',b.user,{id:moved,date:d41,time:'10:00'}),'P0404');
await rejects(api('reschedule',c.user,{id:'nope',date:d41,time:'10:00'}),'P0404');
await rejects(api('reschedule',manager,{id:moved,date:d41,time:'10:00'}),'P0403');

// 9. A longer visit needs its whole length open; a busy technician is taken off.
const d50=await day(50),d51=await day(51);
const long=await visit(c,await at(d50,'08:00'),{hours:4,tech:techId});
await visit(d,await at(d51,'12:00'),{tech:techId});
eq((await api('slots',c.user,{date:d51,id:long})).filter(s=>s.available).map(s=>s.time),['08:00','14:00']);
const tech2=id(seq++);
await db.query("INSERT INTO users(id,tenant_id,email,password_hash,role) VALUES($1,$2,'t2@test','x','TECHNICIAN')",[tech2,tenant]);
await db.query("INSERT INTO technicians(user_id) VALUES($1)",[tech2]);
await api('reschedule',c.user,{id:long,date:d51,time:'10:00'});
now=await job(long);
eq([now.start,Number(now.hours),now.technician_id,now.status],[`${d51} 10:00`,4,null,'scheduled']);

// 10. Notice, return visits and visits that are under way or over stay with the office.
const soon=await visit(c,new Date(Date.now()+20*36e5)),past=await visit(c,new Date(Date.now()-36e5)),working=await visit(c,await at(await day(60),'08:00'),{status:'in_progress'});
await db.exec("SELECT set_config('crm.callback_authorized','true',false)");
const back=await visit(c,await at(await day(61),'08:00'));
await db.query("UPDATE jobs SET purpose='return_visit',billing_disposition='no_charge' WHERE id=$1",[back]);
await db.exec("SELECT set_config('crm.callback_authorized','',false)");
for(const [v,why] of [[soon,/too close/],[past,/no longer/],[working,/no longer/],[back,/return visit/]]) {
 await rejects(api('cancel',c.user,{id:v}),'P0409',why);
 await rejects(api('reschedule',c.user,{id:v,date:await day(62),time:'08:00'}),'P0409',why);
}
const can=await api('changeable',c.user);
eq(can.includes(moved)&&can.includes(long),true);
eq([soon,past,working,back,blocker].some(v=>can.includes(v)),false);
eq((await api('changeable',c.user,{},{...allDays,min_notice_hours:0})).includes(soon),true);
eq(await api('changeable',stranger.user,{},allDays,other),[]);

// 11. Cancelling frees the time, holds back queued messages and is audited. It works once.
await db.query("INSERT INTO notification_queue(tenant_id,customer_id,job_id,channel,contact_target,message_content) VALUES($1,$2,$3,'SMS','1','reminder')",[tenant,c.cust,long]);
await rejects(api('cancel',b.user,{id:long}),'P0404');
eq(await api('cancel',c.user,{id:long}),{id:long,status:'cancelled'});
eq((await one("SELECT status FROM notification_queue WHERE job_id=$1 AND channel='SMS'",[long])).status,'cancelled');
eq((await one("SELECT old_values->>'status' AS o FROM audit_logs WHERE entity_id=$1 AND action='job_cancelled_online'",[long])).o,'scheduled');
await rejects(api('cancel',c.user,{id:long}),'P0409',/already cancelled/);
eq((await api('changeable',c.user)).includes(long),false);
const draft=await visit(c,await at(await day(63),'08:00'),{status:'draft'});
eq((await api('reschedule',c.user,{id:draft,date:await day(64),time:'08:00'})).status,'draft','still waiting for the office');
eq((await api('cancel',c.user,{id:draft})).status,'cancelled');

// 12. A recurring visit the customer moved still fulfils the date it was due.
const e=await customer(),contract=id(seq++),due=await day(20);
await db.query("INSERT INTO service_contracts(id,tenant_id,customer_id,property_id,cadence,start_date,recurring_amount) VALUES($1,$2,$3,$4,'ANNUALLY',$5::date,100)",[contract,tenant,e.cust,e.prop,due]);
const projected=async()=>(await one("SELECT visit_calendar_api('projected',$1,$2,$3::jsonb) AS v",[tenant,e.user,JSON.stringify({from:new Date().toISOString(),through:new Date(Date.now()+60*864e5).toISOString()})])).v.length;
eq(await projected(),1);
const recurring=await visit(e,await at(due,'08:00'),{contract});
eq(await projected(),0);
await api('reschedule',e.user,{id:recurring,date:await day(45),time:'08:00'});
eq(await projected(),0,'not shown as due a second time');
await api('cancel',e.user,{id:recurring});
eq(await projected(),1);

// 13. Emails: every booking, move and cancellation, by customers or staff, and nothing twice.
const mail=async v=>(await db.query("SELECT subject,message_content AS text,contact_target AS target,status FROM notification_queue WHERE job_id=$1 AND channel='EMAIL' ORDER BY created_at,id",[v])).rows;
const clear=()=>db.exec('DELETE FROM notification_queue');
const subjects=async v=>{const out=(await mail(v)).filter(m=>m.status==='pending').map(m=>m.subject);await clear();return out;};
const f=await customer(),d70=await day(70),d71=await day(71);
await clear();
const asked=(await api('create',f.user,{property_id:f.prop,date:d70,time:'08:00'})).id;
const [first]=await mail(asked);
eq([first.subject,first.target],['We received your visit request',`${f.user}@test`]);
const local=(await one("SELECT to_char($1::date,'FMDay, FMMonth FMDD') AS d",[d70])).d;
eq(first.text,`We received your request for a service visit on ${local}, from 8:00 AM to 10:00 AM, at 12 Elm St.\n\nWe are holding this time and will email you when it is confirmed.\n\nOne`);
await clear();
await api('reschedule',f.user,{id:asked,date:d71,time:'08:00'});
eq(await subjects(asked),['Your visit request has moved']);
const staff=(v,body)=>one("SELECT job_api('update',$1,$2,$3::jsonb) AS v",[tenant,manager,JSON.stringify({id:v,...body})]);
await staff(asked,{technician_id:techId,status:'scheduled'});
eq(await subjects(asked),['Your service visit is booked'],'the office confirmed it');
await staff(asked,{technician_id:null,status:'draft'});
await staff(asked,{technician_id:techId,status:'scheduled'});
eq(await subjects(asked),[],'dragging a card off and back tells no one');
await api('reschedule',f.user,{id:asked,date:d70,time:'08:00'});
await api('reschedule',f.user,{id:asked,date:d71,time:'08:00'});
eq((await mail(asked)).map(m=>[m.subject,m.status]).sort(),[['Your service visit has moved','cancelled'],['Your service visit has moved','pending']],'only the latest time goes out');
await clear();
await staff(asked,{status:'cancelled'});
eq((await mail(asked))[0].text.startsWith('Your service visit is canceled. It was set for '),true);
eq(await subjects(asked),['Your service visit is canceled'],'staff cancelled it');
// A staff draft is quiet until it is scheduled, unless the customer changes it.
const quiet=await visit(f,await at(d70,'08:00'),{status:'draft'});
await staff(quiet,{status:'cancelled'});
eq(await subjects(quiet),[]);
const seen=await visit(f,await at(d70,'08:00'),{status:'draft'});
await api('cancel',f.user,{id:seen});
eq(await subjects(seen),['Your service visit is canceled']);
const direct=await visit(f,await at(d70,'08:00'));
eq(await subjects(direct),['Your service visit is booked']);
await db.query('DELETE FROM visit_notices WHERE job_id=$1',[direct]);
await staff(direct,{status:'cancelled'});
eq(await subjects(direct),['Your service visit is canceled'],'also for visits from before migration 068');
// Job generation and the callback workflow send their own; past visits and opted-out customers get none.
const generated=await visit(e,await at(d70,'08:00'),{contract});
eq(await subjects(generated),[]);
await staff(generated,{status:'cancelled'});
eq(await subjects(generated),['Your service visit is canceled']);
const old=await visit(f,new Date(Date.now()-864e5));
await staff(old,{status:'cancelled'});
eq(await subjects(old),[]);
await db.query('INSERT INTO notification_preferences(customer_id,email_enabled) VALUES($1,false)',[f.cust]);
eq(await subjects(await visit(f,await at(d70,'08:00'))),[]);
await db.query("INSERT INTO customer_emails(customer_id,email_address,is_primary) VALUES($1,'home@test',true)",[d.cust]);
eq((await mail(await visit(d,await at(d70,'08:00'))))[0].target,'home@test');
console.log(`Online booking: ${checks} checks passed`);
