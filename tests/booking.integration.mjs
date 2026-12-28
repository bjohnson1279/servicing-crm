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
await rejects(api('cancel',a.user,{date:d12}),'P0400');
console.log(`Online booking: ${checks} checks passed`);
