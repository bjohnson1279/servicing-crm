// Feature #27: replays every migration, then checks the shared SQL that all four backends
// call: safety_api (checklist templates, job requirements, safety log submission, audit
// export and compliance summary) and the jobs_safety_gate trigger that blocks a job from
// starting until its safety checklist and PPE photo are on file.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '../.callback-test-runtime/node_modules/@electric-sql/pglite/dist/index.js';
import { testSafetyAdapters } from './safety-adapters.mjs';

const db = new PGlite();
const root = new URL('../shared/database/', import.meta.url);
for (const name of (await readdir(root)).filter(n => n.endsWith('.sql')).sort()) {
  if (name === '003_seed_data.sql') continue;
  await db.exec(
    (await readFile(new URL(name, root), 'utf8'))
      .replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/g, '')
      .replace(/uuid_generate_v4\(\)/g, 'gen_random_uuid()')
  );
}

const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const tenant = id(1),
  other = id(2),
  manager = id(3),
  dispatcher = id(4),
  techUser = id(5),
  techUser2 = id(6),
  customerUser = id(7),
  outsider = id(8),
  customer = id(9),
  property = id(10),
  tech = id(11),
  tech2 = id(12);
const PHOTO = 'data:image/png;base64,iVBORw0KGgo=';

await db.query("INSERT INTO tenants(id,name) VALUES($1,'One'),($2,'Two')", [tenant, other]);
for (const [user, role, t] of [
  [manager, 'MANAGER', tenant],
  [dispatcher, 'DISPATCHER', tenant],
  [techUser, 'TECHNICIAN', tenant],
  [techUser2, 'TECHNICIAN', tenant],
  [customerUser, 'CUSTOMER', tenant],
  [outsider, 'MANAGER', other],
]) {
  await db.query("INSERT INTO users(id,tenant_id,email,password_hash,role) VALUES($1,$2,$3,'x',$4)", [user, t, user + '@test', role]);
}
await db.query("INSERT INTO customers(id,user_id,name) VALUES($1,$2,'Client')", [customer, customerUser]);
await db.query("INSERT INTO properties(id,customer_id,address) VALUES($1,$2,'100 Oak Ave')", [property, customer]);
await db.query('INSERT INTO technicians(id,user_id) VALUES($1,$2),($3,$4)', [tech, techUser, tech2, techUser2]);

let seq = 100;
async function job(status = 'scheduled', technician = tech, t = tenant) {
  const j = id(seq++);
  await db.query('INSERT INTO jobs(id,tenant_id,customer_id,property_id,technician_id,status) VALUES($1,$2,$3,$4,$5,$6)', [
    j,
    t,
    customer,
    property,
    technician,
    status,
  ]);
  return j;
}
async function product(code, category, active = true) {
  const p = id(seq++);
  await db.query('INSERT INTO catalog_products(id,tenant_id,code) VALUES($1,$2,$3)', [p, tenant, code]);
  const data = {
    trade_name: code + ' Concentrate',
    manufacturer: 'Maker',
    category,
    jurisdiction: 'US-EPA',
    identifier_status: 'known',
    identifier_type: 'EPA Reg. No.',
    identifier_value: '100-' + seq,
    label_required: true,
    sds_required: true,
  };
  await db.query(
    "INSERT INTO catalog_versions(product_id,revision,status,data,review_due_at) VALUES($1,1,$2,$3::jsonb,now()+interval '1 year')",
    [p, active ? 'active' : 'draft', JSON.stringify(data)]
  );
  return p;
}

let checks = 0;
const eq = (a, b, m) => {
  assert.deepEqual(a, b, m);
  checks++;
};
const api = async (action, body = {}, actor = manager, t = tenant) =>
  (await db.query('SELECT safety_api($1,$2::uuid,$3::uuid,$4::jsonb) AS v', [action, t, actor, JSON.stringify(body)])).rows[0].v;
const denied = async (action, body, code, actor = manager, t = tenant) => {
  await assert.rejects(api(action, body, actor, t), e => e.code === code, `${action} should fail with ${code}`);
  checks++;
};
const jobApi = async (action, body, actor = techUser) =>
  (await db.query('SELECT job_api($1,$2::uuid,$3::uuid,$4::jsonb) AS v', [action, tenant, actor, JSON.stringify(body)])).rows[0].v;

// 1. No checklists: nothing is gated, existing behaviour is unchanged.
let j = await job();
eq((await api('requirements', { job_id: j }, techUser)).required, false);
eq((await jobApi('clock_in', { id: j })).status, 'in_progress', 'tenant without checklists is not gated');

// 2. Identity and role checks.
await denied('checklists', {}, 'P0401', outsider);
await denied('checklists', {}, 'P0403', customerUser);
await denied('save_checklist', { name: 'X', items: [{ key: 'a', label: 'A' }] }, 'P0403', techUser);
await denied('save_checklist', { name: 'X', items: [{ key: 'a', label: 'A' }] }, 'P0403', dispatcher);
await denied('logs', {}, 'P0403', techUser);
await denied('summary', {}, 'P0403', techUser);
await denied('nope', {}, 'P0400');

// 3. Template validation.
await denied('save_checklist', { name: '', items: [{ key: 'a', label: 'A' }] }, 'P0400');
await denied('save_checklist', { name: 'X', items: [] }, 'P0400');
await denied('save_checklist', { name: 'X', items: [{ key: 'Bad Key', label: 'A' }] }, 'P0400');
await denied('save_checklist', { name: 'X', items: [{ key: 'a', label: 'A' }, { key: 'a', label: 'B' }] }, 'P0400');
await denied('save_checklist', { name: 'X', scope: 'everything', items: [{ key: 'a', label: 'A' }] }, 'P0400');
await denied('save_checklist', { name: 'X', scope: 'product', catalog_product_id: id(999), items: [{ key: 'a', label: 'A' }] }, 'P0404');

// 4. Templates: general, pesticide-class and product-specific.
const general = await api('save_checklist', {
  name: 'General site safety',
  regulation: 'OSHA 29 CFR 1910.132',
  scope: 'all',
  items: [
    { key: 'site_walk', label: 'Walked the site for hazards' },
    { key: 'pets_children', label: 'Confirmed people and pets are clear' },
    { key: 'note_weather', label: 'Noted weather', required: false },
  ],
});
eq([general.scope, general.version, general.active, general.requires_ppe_photo], ['all', 1, true, false]);
eq(general.items[2].required, false);
eq(general.created_by, undefined, 'user ids are not exposed');
const pesticide = await api('save_checklist', {
  name: 'Pesticide PPE',
  regulation: 'EPA WPS 40 CFR 170',
  scope: 'pesticide',
  requires_ppe_photo: true,
  items: [
    { key: 'gloves', label: 'Chemical-resistant gloves on' },
    { key: 'eyewear', label: 'Protective eyewear on' },
    { key: 'label_read', label: 'Read the product label' },
  ],
});
const termiticide = await product('TERMIDOR', 'pesticide');
const soap = await product('SOAP', 'non_pesticide');
const draftProduct = await product('DRAFTY', 'pesticide', false);
const specific = await api('save_checklist', {
  name: 'Termidor respirator',
  scope: 'product',
  catalog_product_id: termiticide,
  items: [{ key: 'respirator', label: 'Respirator fit-checked' }],
});
eq(specific.catalog_product_id, termiticide);
eq((await api('checklists', {}, techUser)).map(c => c.name), ['General site safety', 'Pesticide PPE', 'Termidor respirator']);

// 5. Requirements depend on the products the technician declares.
j = await job();
let req = await api('requirements', { job_id: j }, techUser);
eq([req.required, req.satisfied, req.requires_ppe_photo], [true, false, false]);
eq(req.checklists.map(c => c.name), ['General site safety']);
eq(req.products.map(p => p.code), ['SOAP', 'TERMIDOR'], 'only active verified catalog products are offered');
req = await api('requirements', { job_id: j, product_ids: [soap] }, techUser);
eq([req.checklists.length, req.requires_ppe_photo], [1, false], 'non-pesticide product adds no pesticide checklist');
req = await api('requirements', { job_id: j, product_ids: [termiticide] }, techUser);
eq(req.checklists.map(c => c.name), ['General site safety', 'Pesticide PPE', 'Termidor respirator']);
eq(req.requires_ppe_photo, true);
await denied('requirements', { job_id: j, product_ids: [draftProduct] }, 'P0404', techUser);
await denied('requirements', { job_id: j, product_ids: 5 }, 'P0400', techUser);
eq((await api('requirements', { job_id: j, product_ids: termiticide + ', ' + soap }, techUser)).selected_products.length, 2, 'comma-separated ids from a query string');
await denied('requirements', { job_id: j }, 'P0404', techUser2);
await denied('requirements', {}, 'P0400', techUser);
await denied('requirements', { job_id: await job('scheduled', null, other) }, 'P0404', techUser);

// 6. The gate: no log, no start, on every path.
await assert.rejects(jobApi('clock_in', { id: j }), e => e.code === 'P0409' && /safety checklist/.test(e.message));
checks++;
await assert.rejects(jobApi('update', { id: j, status: 'in_progress' }, manager), e => e.code === 'P0409');
checks++;
await assert.rejects(db.query("UPDATE jobs SET status='in_progress' WHERE id=$1", [j]), e => e.code === 'P0409');
checks++;
eq((await jobApi('update', { id: j, status: 'scheduled' }, manager)).status, 'scheduled', 'other transitions are not gated');

// 7. Submission validation.
const full = {
  [general.id]: { site_walk: true, pets_children: true },
  [pesticide.id]: { gloves: true, eyewear: true, label_read: true },
  [specific.id]: { respirator: true },
};
await denied('submit', { job_id: j, product_ids: [termiticide], responses: { ...full, [pesticide.id]: { gloves: true } } }, 'P0400', techUser);
await denied('submit', { job_id: j, product_ids: [termiticide], responses: full }, 'P0400', techUser);
await denied('submit', { job_id: j, product_ids: [termiticide], responses: full, ppe_photo_data_url: 'https://x/photo.png' }, 'P0400', techUser);
await denied('submit', { job_id: j, product_ids: [termiticide], responses: 'yes', ppe_photo_data_url: PHOTO }, 'P0400', techUser);
await denied('submit', { job_id: j, product_ids: [termiticide], responses: full, ppe_photo_data_url: PHOTO }, 'P0404', techUser2);
eq((await db.query('SELECT count(*)::int AS n FROM job_safety_logs')).rows[0].n, 0, 'failed submissions leave no log');

// 8. A valid submission records a snapshot and opens the gate.
const log = await api(
  'submit',
  {
    job_id: j,
    product_ids: [termiticide],
    responses: { ...full, [general.id]: { ...full[general.id], extra_key: true }, [id(998)]: { x: true } },
    ppe_photo_data_url: PHOTO,
    notes: 'Wind calm',
  },
  techUser
);
eq([log.job_id, log.technician_id, log.submitted_by, log.has_ppe_photo, log.notes], [j, tech, techUser, true, 'Wind calm']);
eq(log.ppe_photo_data_url, undefined, 'photo is not echoed in lists');
eq(log.products.map(p => p.code), ['TERMIDOR']);
eq(log.checklists.map(c => [c.name, c.version]), [['General site safety', 1], ['Pesticide PPE', 1], ['Termidor respirator', 1]]);
eq(log.responses[general.id], { site_walk: true, pets_children: true, note_weather: false }, 'unknown answers are dropped');
eq(Object.keys(log.responses).length, 3);
eq([log.customer_name, log.property_address, log.technician_email], ['Client', '100 Oak Ave', techUser + '@test']);
req = await api('requirements', { job_id: j }, techUser);
eq([req.satisfied, req.latest_log.id], [true, log.id]);
eq((await jobApi('clock_in', { id: j })).status, 'in_progress', 'gate opens after the safety log');
eq(
  (await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='job_safety_log_submitted' AND entity_id=$1", [j])).rows[0].n,
  1
);

// 9. Logs are permanent.
await assert.rejects(db.query("UPDATE job_safety_logs SET notes='edited' WHERE id=$1", [log.id]), e => e.code === 'P0409');
checks++;
await assert.rejects(db.query('DELETE FROM job_safety_logs WHERE id=$1', [log.id]), e => e.code === 'P0409');
checks++;

// 10. Reading a single log with its photo.
eq((await api('log', { id: log.id }, techUser)).ppe_photo_data_url, PHOTO);
eq((await api('log', { id: log.id }, dispatcher)).ppe_photo_data_url, PHOTO);
await denied('log', { id: log.id }, 'P0404', techUser2);
await denied('log', { id: log.id }, 'P0401', outsider);

// 11. Staff may submit on a technician's behalf; general-only jobs need no photo.
const j2 = await job('scheduled', tech2);
const log2 = await api('submit', { job_id: j2, responses: { [general.id]: { site_walk: true, pets_children: true } } }, dispatcher);
eq([log2.technician_id, log2.submitted_by, log2.has_ppe_photo], [tech2, dispatcher, false]);
eq((await jobApi('clock_in', { id: j2 }, techUser2)).status, 'in_progress');
const doneJob = await job('completed');
await denied('submit', { job_id: doneJob, responses: { [general.id]: { site_walk: true, pets_children: true } } }, 'P0409', techUser);

// 12. Template updates bump the version; old logs keep their snapshot; stale saves are refused.
const renamed = await api('save_checklist', { id: general.id, version: 1, name: 'General site safety v2' });
eq([renamed.version, renamed.items.length, renamed.scope], [2, 3, 'all']);
await denied('save_checklist', { id: general.id, version: 1, name: 'Stale' }, 'P0409');
await denied('save_checklist', { id: id(997), name: 'Missing' }, 'P0404');
eq((await api('log', { id: log.id })).checklists[0].name, 'General site safety');

// 13. Deactivating every checklist turns the gate off; inactive ones stay visible to staff.
for (const c of [general, pesticide, specific]) await api('save_checklist', { id: c.id, active: false });
eq((await api('checklists', {}, techUser)).length, 0);
eq((await api('checklists', { include_inactive: true }, techUser)).length, 0, 'technicians never see inactive checklists');
eq((await api('checklists', { include_inactive: 'true' })).length, 3);
const j3 = await job();
eq((await jobApi('clock_in', { id: j3 })).status, 'in_progress');
await api('save_checklist', { id: general.id, active: true });

// 14. Audit export.
const page = await api('logs', { limit: 1 }, dispatcher);
eq([page.items.length, page.has_more, page.items[0].id], [1, true, log2.id]);
eq(page.items[0].ppe_photo_data_url, undefined);
eq((await api('logs', { limit: 1, offset: 1 })).items[0].id, log.id);
eq((await api('logs', { technician_id: tech2 })).items.map(x => x.id), [log2.id]);
eq((await api('logs', { job_id: j })).items.map(x => x.id), [log.id]);
eq((await api('logs', { from: '2000-01-01', to: '2000-01-02' })).items, []);
await denied('logs', { from: '2020-01-01', to: '2024-01-01' }, 'P0400');
await denied('logs', { from: '2024-02-01', to: '2024-01-01' }, 'P0400');

// 15. Compliance summary: j and j2 were started with a log; the first job and j3 were not.
const sum = await api('summary', {}, dispatcher);
eq([sum.required, sum.active_checklists, sum.jobs_started, sum.jobs_compliant, sum.compliance_rate], [true, 1, 4, 2, 50]);
eq([sum.logs_submitted, sum.logs_with_ppe_photo], [2, 1]);
eq(sum.noncompliant_jobs.length, 2);
eq(sum.by_technician.map(t => [t.technician_email, t.jobs_started, t.jobs_compliant]), [
  [techUser + '@test', 3, 1],
  [techUser2 + '@test', 1, 1],
]);
eq(sum.by_checklist.find(c => c.checklist_id === general.id).logs, 2);

// 16. Callback return visits go through the same gate.
const rv = await job();
await assert.rejects(
  (async () => {
    await db.query("SELECT set_config('crm.callback_authorized','true',false)");
    try {
      await db.query("UPDATE jobs SET purpose='return_visit' WHERE id=$1", [rv]);
      await db.query("UPDATE jobs SET status='in_progress' WHERE id=$1", [rv]);
    } finally {
      await db.query("SELECT set_config('crm.callback_authorized','false',false)");
    }
  })(),
  e => e.code === 'P0409'
);
checks++;

console.log(checks + ' safety checklist checks passed');
await testSafetyAdapters(db, { tenant, manager, techUser, techUser2, customerUser, job: await job(), general });
await db.close();
