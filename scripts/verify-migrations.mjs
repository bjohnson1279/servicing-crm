import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const pglitePath = process.env.PGLITE_MODULE || '../.callback-test-runtime/node_modules/@electric-sql/pglite/dist/index.js';
const { PGlite } = await import(new URL(pglitePath, import.meta.url));

const db = new PGlite();
const root = new URL('../shared/database/', import.meta.url);
const files = (await readdir(root)).filter(n => n.endsWith('.sql')).sort();
assert.ok(files.length >= 45, `Expected at least 45 SQL migrations, found ${files.length}`);

let applied = 0;
for (const name of files) {
  if (name === '003_seed_data.sql') continue;
  const sql = (await readFile(new URL(name, root), 'utf8'))
    .replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/g, '')
    .replace(/uuid_generate_v4\(\)/g, 'gen_random_uuid()');
  await db.exec(sql);
  applied++;
}

const requiredFunctions = [
  'callback_api',
  'recurring_api',
  'profitability_api',
  'commercial_api',
  'inspection_api',
  'device_api',
  'catalog_api',
  'playbook_api',
  'safety_api',
  'inventory_scan_api',
  'pricing_api',
  'fleet_api',
  'triage_api',
  'voip_api',
  'offline_sync_api',
];

const { rows } = await db.query(
  `SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1::text[])`,
  [requiredFunctions]
);
const present = new Set(rows.map(r => r.proname));
for (const fn of requiredFunctions) {
  assert.ok(present.has(fn), `Missing canonical PL/pgSQL function after migration replay: ${fn}`);
}

// Live PL/pgSQL smoke test across all 8 canonical domain APIs (Slice 1 + Slice 2)
const { rows: [tenant] } = await db.query(
  `INSERT INTO tenants (name) VALUES ('CI Verification Tenant') RETURNING id`
);
const { rows: [manager] } = await db.query(
  `INSERT INTO users (tenant_id, email, password_hash, role)
   VALUES ($1, 'ci-manager@example.test', 'hash', 'MANAGER') RETURNING id`,
  [tenant.id]
);

const callApi = async (fn, action, body = {}) => {
  const res = await db.query(`SELECT ${fn}($1, $2::uuid, $3::uuid, $4::jsonb) AS out`, [
    action,
    tenant.id,
    manager.id,
    JSON.stringify(body),
  ]);
  return res.rows[0].out;
};

// Verify settings reads across all 8 canonical APIs
for (const [fn, readAction] of [
  ['callback_api', 'settings'],
  ['recurring_api', 'settings_read'],
  ['profitability_api', 'settings_read'],
  ['commercial_api', 'settings_read'],
  ['inspection_api', 'settings'],
  ['device_api', 'settings'],
  ['catalog_api', 'settings'],
  ['playbook_api', 'settings'],
]) {
  const s = await callApi(fn, readAction);
  assert.equal(typeof s, 'object', `${fn}('${readAction}') should return an object`);
}

// Enable Catalog & verify Slice 2 compliance_summary
await callApi('catalog_api', 'settings', { enabled: true });
const catalogSummary = await callApi('catalog_api', 'compliance_summary');
assert.equal(catalogSummary.total_products, 0);
assert.equal(catalogSummary.active_verified_count, 0);

// Enable Playbooks & verify Slice 1+2 template publish & retire
await callApi('playbook_api', 'settings', { enabled: true });
const tpl = await callApi('playbook_api', 'publish_template', {
  template_key: 'ci-smoke',
  title: 'CI Smoke Checklist',
  tasks: [{ id: 't1', label: 'Verify perimeter', required: true }],
});
assert.equal(tpl.version, 1);
const retired = await callApi('playbook_api', 'retire_template', { checklist_version_id: tpl.id });
assert.equal(retired.status, 'retired');

// Enable Commercial & verify account creation + Slice 2 consolidated summary
await callApi('commercial_api', 'settings', { enabled: true });
const acct = await callApi('commercial_api', 'create', {
  code: 'CI-ACME',
  name: 'CI Acme Corp',
  reason: 'CI smoke verification',
  request_key: crypto.randomUUID(),
});
const acctSummary = await callApi('commercial_api', 'summary', { id: acct.id });
assert.equal(acctSummary.active_site_count, 0);
assert.equal(acctSummary.total_jobs, 0);

// Enable Profitability & verify Slice 2 rollup
await callApi('profitability_api', 'settings', { enabled: false, currency: 'USD', timezone: 'America/Denver' });
await callApi('profitability_api', 'policy', {
  effective_from: '2025-01-01',
  hourly_rate: '45.00',
  reason: 'CI smoke baseline',
  request_key: crypto.randomUUID(),
});
await callApi('profitability_api', 'settings', { enabled: true, currency: 'USD', timezone: 'America/Denver' });
const rollup = await callApi('profitability_api', 'rollup');
assert.equal(rollup.currency, 'USD');
assert.equal(rollup.total_jobs, 0);

// Verify Job Signature capture ('record_signature' & 'get_signature') via job_api
const { rows: [custUser] } = await db.query(
  `INSERT INTO users (tenant_id, email, password_hash, role) VALUES ($1, 'ci-cust@example.test', 'hash', 'CUSTOMER') RETURNING id`,
  [tenant.id]
);
const { rows: [cust] } = await db.query(
  `INSERT INTO customers (user_id, name) VALUES ($1, 'CI Customer') RETURNING id`,
  [custUser.id]
);
const { rows: [prop] } = await db.query(
  `INSERT INTO properties (customer_id, address) VALUES ($1, '123 CI Lane') RETURNING id`,
  [cust.id]
);
const { rows: [job] } = await db.query(
  `INSERT INTO jobs (tenant_id, customer_id, property_id, status) VALUES ($1, $2, $3, 'in_progress') RETURNING id`,
  [tenant.id, cust.id, prop.id]
);
const sig = await callApi('job_api', 'record_signature', {
  id: job.id,
  signatureDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
  capturedAt: '2026-11-24T12:00:00Z',
});
assert.equal(sig.job_id, job.id);
assert.equal(sig.signature_data_url, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==');
const fetchedSig = await callApi('job_api', 'get_signature', { id: job.id });
assert.equal(fetchedSig.id, sig.id);

// Verify Inspection Slice 3: propose_treatment -> list_proposals -> record_consent (auto-creates treatment Job) + decline_proposal
await callApi('inspection_api', 'settings', { enabled: true });
const insp = await callApi('inspection_api', 'create', { job_id: job.id, request_key: crypto.randomUUID() });
const startedInsp = await callApi('inspection_api', 'start', { id: insp.id, version: insp.version, request_key: crypto.randomUUID() });
const savedInsp = await callApi('inspection_api', 'save', {
  id: insp.id,
  version: startedInsp.version,
  findings: {
    summary: 'Active termite mud tubes on west sill',
    zones: [{ name: 'Basement', evidence: 'observed', severity: 'high', inaccessible: false, pests: ['Termite'], notes: 'Mud tubes along west sill' }],
  },
  request_key: crypto.randomUUID(),
});
const submittedInsp = await callApi('inspection_api', 'submit', { id: insp.id, version: savedInsp.version, request_key: crypto.randomUUID() });
const reviewedInsp = await callApi('inspection_api', 'review', {
  id: insp.id,
  version: submittedInsp.version,
  decision: 'reviewed',
  reason: 'Verified evidence',
  request_key: crypto.randomUUID(),
});
const proposed1 = await callApi('inspection_api', 'propose_treatment', {
  id: reviewedInsp.id,
  recommended_service: 'Liquid Termiticide Perimeter Trench',
  estimated_amount: '1450.00',
  notes: 'Full foundation perimeter treatment',
});
assert.equal(proposed1.proposal.status, 'proposed');
const listed = await callApi('inspection_api', 'list_proposals', { id: reviewedInsp.id });
assert.equal(listed.proposals.length, 1);

const consented = await callApi('inspection_api', 'record_consent', {
  id: reviewedInsp.id,
  proposal_id: proposed1.proposal.id,
  signature_data_url: 'data:image/png;base64,consent-ok',
});
assert.equal(consented.proposal.status, 'accepted');
assert.ok(consented.treatment_job_id, 'record_consent must auto-provision a linked draft treatment job');
const { rows: [treatmentJob] } = await db.query(`SELECT status, customer_id, property_id FROM jobs WHERE id = $1`, [consented.treatment_job_id]);
assert.equal(treatmentJob.status, 'draft');
assert.equal(treatmentJob.customer_id, cust.id);

const proposed2 = await callApi('inspection_api', 'propose_treatment', {
  id: reviewedInsp.id,
  recommended_service: 'Attic Insulation Replacement',
  estimated_amount: '2200.00',
  notes: 'Optional add-on',
});
const declined = await callApi('inspection_api', 'decline_proposal', {
  id: reviewedInsp.id,
  proposal_id: proposed2.proposal.id,
  reason: 'Customer deferred until spring',
});
assert.equal(declined.proposal.status, 'declined');

// Verify Device Slice 3: assign_qr -> scan_qr -> record_service (persisted reading) -> list_readings summary
await callApi('device_api', 'settings', { enabled: true });
const dev = await callApi('device_api', 'create', {
  property_id: prop.id,
  label: 'BS-CI-01',
  device_type: 'bait_station',
  zone: 'North Perimeter',
  description: 'Next to utility meter',
  reason: 'CI smoke install',
  request_key: crypto.randomUUID(),
});
const installedDev = await callApi('device_api', 'install', {
  id: dev.id,
  version: dev.version,
  job_id: job.id,
  reason: 'Mounted and anchored',
  request_key: crypto.randomUUID(),
});
const qrAssigned = await callApi('device_api', 'assign_qr', {
  id: installedDev.id,
  qr_code: 'QR-CI-BS-001',
  reason: 'Sticker applied',
});
assert.equal(qrAssigned.qr_code, 'QR-CI-BS-001');
const servicedDev = await callApi('device_api', 'record_service', {
  id: installedDev.id,
  job_id: job.id,
  activity_level: 'high',
  bait_consumed_pct: 60,
  condition: 'intact',
  action_taken: 'Replaced 2 bait blocks',
  notes: 'Heavy rodent feeding',
});
assert.equal(servicedDev.reading.bait_consumed_pct, 60);
const scannedDev = await callApi('device_api', 'scan_qr', { qr_code: 'QR-CI-BS-001' });
assert.equal(scannedDev.id, installedDev.id);
assert.equal(scannedDev.recent_readings.length, 1);
const readingsOut = await callApi('device_api', 'list_readings', { id: installedDev.id });
assert.equal(readingsOut.summary.total_readings, 1);
assert.equal(Number(readingsOut.summary.avg_bait_consumed_pct), 60);
assert.equal(readingsOut.summary.high_activity_count, 1);

// Verify Recurring Slice 3: assess -> generate_missing_job (auto-provisions draft job & resolves exception) -> reconcile_summary
await callApi('recurring_api', 'settings', { enabled: true, timezone: 'America/Denver', horizon: 30, lookback: 30 });
const { rows: [recContract] } = await db.query(
  `INSERT INTO service_contracts (tenant_id, customer_id, property_id, cadence, recurring_amount, status, start_date)
   VALUES ($1, $2, $3, 'MONTHLY', 120.00, 'active', CURRENT_DATE - INTERVAL '15 days') RETURNING id`,
  [tenant.id, cust.id, prop.id]
);
await callApi('recurring_api', 'assess', { request_key: crypto.randomUUID() });
const recQueue = await callApi('recurring_api', 'list', { state: 'open' });
const openRecItems = recQueue.items || recQueue.exceptions || [];
assert.ok(openRecItems.length >= 1, 'Expected at least 1 open recurring exception after assess');
const recovered = await callApi('recurring_api', 'generate_missing_job', {
  id: openRecItems[0].id,
  reason: 'CI Slice 3 recovery',
});
assert.equal(recovered.state, 'resolved');
assert.ok(recovered.generated_job_id, 'generate_missing_job must return a newly provisioned job id');
const { rows: [recJob] } = await db.query(`SELECT status, customer_id FROM jobs WHERE id = $1`, [recovered.generated_job_id]);
assert.equal(recJob.status, 'draft');
assert.equal(recJob.customer_id, cust.id);
const recSummary = await callApi('recurring_api', 'reconcile_summary');
assert.ok(recSummary.resolved_exceptions >= 1);

// Verify Profitability Slice 3: contract_pnl net margin dollars & percentage
await db.query(
  `INSERT INTO invoices (job_id, total_amount, status) VALUES ($1, 200.00, 'paid')`,
  [job.id]
);
await callApi('profitability_api', 'record', {
  id: job.id,
  category: 'materials',
  status: 'actual',
  source: 'manual',
  source_reference: 'INV-MAT-001',
  service_date: '2025-06-01',
  revision: 0,
  amount: '50.00',
  reason: 'CI Slice 3 material cost',
  request_key: crypto.randomUUID(),
});
const pnl = await callApi('profitability_api', 'contract_pnl', { id: recContract.id });
assert.equal(pnl.currency, 'USD');
assert.equal(Number(pnl.total_revenue), 200);
assert.equal(Number(pnl.total_cost), 50);
assert.equal(Number(pnl.net_margin), 150);
assert.equal(Number(pnl.net_margin_pct), 75);
assert.equal(pnl.contracts.length, 1);

// Verify Commercial Slice 3: link_site -> billing_statement -> transfer_site to second account
const linkedSite = await callApi('commercial_api', 'link_site', {
  id: acct.id,
  version: acct.version,
  property_id: prop.id,
  code: 'SITE-01',
  name: 'CI Flagship Branch',
  timezone: 'America/Denver',
  acknowledge_dependencies: true,
  reason: 'Initial onboarding',
  request_key: crypto.randomUUID(),
});
const stmt1 = await callApi('commercial_api', 'billing_statement', { id: acct.id });
assert.equal(Number(stmt1.total_invoiced), 200);
assert.equal(Number(stmt1.total_paid), 200);
assert.equal(stmt1.sites.length, 1);

const acct2 = await callApi('commercial_api', 'create', {
  code: 'CI-ACME-2',
  name: 'CI Acme Holdings',
  reason: 'Acquisition target',
  request_key: crypto.randomUUID(),
});
const transferred = await callApi('commercial_api', 'transfer_site', {
  id: acct.id,
  site_id: linkedSite.id,
  target_account_id: acct2.id,
  reason: 'Branch ownership transfer',
});
assert.equal(transferred.target_account_id, acct2.id);
const stmt2 = await callApi('commercial_api', 'billing_statement', { id: acct2.id });
assert.equal(Number(stmt2.total_invoiced), 200);
assert.equal(stmt2.sites.length, 1);

// Verify Catalog Slice 3: generate_service_report -> publish_service_report -> list_service_reports
const { rows: [techRow] } = await db.query(
  `INSERT INTO technicians (user_id, skills, status) VALUES ($1, '["general"]'::jsonb, 'available') RETURNING id`,
  [manager.id]
);
await db.query(
  `INSERT INTO chemical_application_logs (job_id, technician_id, chemical_name, epa_registration_no, quantity_used, unit)
   VALUES ($1, $2, 'Termidor SC', '7969-210', 4.5, 'oz')`,
  [job.id, techRow.id]
);
const draftReport = await callApi('catalog_api', 'generate_service_report', { job_id: job.id });
assert.equal(draftReport.status, 'draft');
assert.equal(draftReport.chemical_applications.length, 1);
assert.equal(draftReport.signature_id, sig.id);
const publishedReport = await callApi('catalog_api', 'publish_service_report', { id: draftReport.id });
assert.equal(publishedReport.status, 'published');
const listedReports = await callApi('catalog_api', 'list_service_reports', { job_id: job.id });
assert.equal(listedReports.reports.length, 1);

// Verify Wave 71: Skill-based technician matching & restriction enforcement in job_api('auto_schedule')
const { rows: [specialistUser] } = await db.query(
  `INSERT INTO users (tenant_id, email, password_hash, role)
   VALUES ($1, 'termite-tech@example.com', 'hash', 'TECHNICIAN') RETURNING id`,
  [tenant.id]
);
const { rows: [specialistTech] } = await db.query(
  `INSERT INTO technicians (user_id, skills, status)
   VALUES ($1, '["general", "termite"]'::jsonb, 'available') RETURNING id`,
  [specialistUser.id]
);
const { rows: [termiteJob] } = await db.query(
  `INSERT INTO jobs (tenant_id, customer_id, property_id, status, required_skills)
   VALUES ($1, $2, $3, 'draft', '["termite"]'::jsonb) RETURNING id`,
  [tenant.id, cust.id, prop.id]
);
const { rows: [unmatchableJob] } = await db.query(
  `INSERT INTO jobs (tenant_id, customer_id, property_id, status, required_skills)
   VALUES ($1, $2, $3, 'draft', '["fumigation"]'::jsonb) RETURNING id`,
  [tenant.id, cust.id, prop.id]
);
const schedulePlan = await callApi('job_api', 'auto_schedule');
const termiteSlot = schedulePlan.find((s) => s.jobId === termiteJob.id);
const unmatchableSlot = schedulePlan.find((s) => s.jobId === unmatchableJob.id);
assert.ok(termiteSlot, 'Expected termite job in auto_schedule output');
assert.equal(termiteSlot.technicianId, specialistTech.id, 'Termite job must be assigned exclusively to termite-certified technician');
assert.equal(termiteSlot.matchedSkills, true);
assert.ok(unmatchableSlot, 'Expected unmatchable job in auto_schedule output');
assert.equal(unmatchableSlot.technicianId, null, 'Job with unavailable required skill must remain unassigned');
assert.equal(unmatchableSlot.matchedSkills, false);

// Verify Feature #27: OSHA/EPA Safety Checklists & PPE Photo Verification Gate
const checklist = await callApi('safety_api', 'create_checklist', {
  name: 'Restricted Use Pesticide Pre-Job Safety',
  chemical_classification: 'RESTRICTED_USE_PESTICIDE',
  required_ppe: ['gloves', 'respirator', 'goggles'],
  items: [
    { key: 'label_read', label: 'EPA product label reviewed', required: true },
    { key: 'sds_on_truck', label: 'SDS sheet on vehicle', required: true },
  ],
  require_ppe_photo: true,
});
assert.ok(checklist.id, 'Expected created safety checklist id');

const gateBefore = await callApi('safety_api', 'job_gate', {
  job_id: job.id,
  chemical_classification: 'RESTRICTED_USE_PESTICIDE',
});
assert.equal(gateBefore.ready_for_in_progress, false, 'Job must be blocked before PPE safety verification');

let missingPpeRejected = false;
try {
  await callApi('safety_api', 'verify', {
    job_id: job.id,
    checklist_id: checklist.id,
    responses: { label_read: true, sds_on_truck: true },
  });
} catch (err) {
  missingPpeRejected = String(err.message).includes('PPE photo verification is required');
}
assert.equal(missingPpeRejected, true, 'Missing PPE photo must be rejected');

const safetyLog = await callApi('safety_api', 'verify', {
  job_id: job.id,
  checklist_id: checklist.id,
  ppe_photo_url: 'https://cdn.example.test/ppe-123.jpg',
  responses: { label_read: true, sds_on_truck: true },
  notes: 'All PPE verified',
});
assert.equal(safetyLog.passed, true);
assert.equal(safetyLog.ppe_verified, true);

const gateAfter = await callApi('safety_api', 'job_gate', {
  job_id: job.id,
  chemical_classification: 'RESTRICTED_USE_PESTICIDE',
});
assert.equal(gateAfter.ready_for_in_progress, true, 'Job must pass safety gate after verified PPE log');

const safetyDashboard = await callApi('safety_api', 'compliance_dashboard');
assert.equal(safetyDashboard.active_checklists, 1);
assert.equal(safetyDashboard.passed_logs, 1);
assert.equal(Number(safetyDashboard.compliance_rate_pct), 100);

// Verify Feature #29: Barcode/QR Material Scanning & Atomic Inventory Consumption
const { rows: [scanItem] } = await db.query(
  `INSERT INTO inventory_items (tenant_id, name, sku, quantity, minimum_threshold, unit_cost, location)
   VALUES ($1, 'Termidor SC 78oz', 'TRM-SC-78', 12, 10, 65.00, 'Truck-1') RETURNING id`,
  [tenant.id]
);
const assigned = await callApi('inventory_scan_api', 'assign_barcode', {
  id: scanItem.id,
  barcode: 'UPC-0079922001234',
});
assert.equal(assigned.barcode, 'UPC-0079922001234');

const lookedUp = await callApi('inventory_scan_api', 'lookup_barcode', {
  barcode: 'UPC-0079922001234',
});
assert.equal(lookedUp.id, scanItem.id);
assert.equal(lookedUp.low_stock, false);

const consumed = await callApi('inventory_scan_api', 'scan_consume', {
  barcode: 'UPC-0079922001234',
  job_id: job.id,
  technician_id: specialistTech.id,
  quantity_used: 3,
  unit: 'oz',
  epa_registration_no: '7969-210',
});
assert.equal(consumed.remaining_quantity, 9);
assert.equal(consumed.low_stock_alert, true, 'Quantity 9 <= threshold 10 must raise low_stock_alert');
assert.equal(consumed.chemical_log.inventory_item_id, scanItem.id);

let overdrawRejected = false;
try {
  await callApi('inventory_scan_api', 'scan_consume', {
    barcode: 'UPC-0079922001234',
    job_id: job.id,
    technician_id: specialistTech.id,
    quantity_used: 50,
    unit: 'oz',
  });
} catch (err) {
  overdrawRejected = String(err.message).includes('Insufficient inventory stock');
}
assert.equal(overdrawRejected, true, 'Overdrawing stock must be rejected');

const scanHistory = await callApi('inventory_scan_api', 'list_scans', { job_id: job.id });
assert.equal(scanHistory.items.length, 1);
assert.equal(scanHistory.items[0].barcode, 'UPC-0079922001234');

// Verify Feature #28: Dynamic Pricing Engine (Distance, Pest Risk, Schedule Density & Margin Floor)
const pricingRule = await callApi('pricing_api', 'upsert_rule', {
  service_type: 'TERMITE_BARRIER',
  base_price: 200,
  estimated_cost: 90,
  free_distance_miles: 10,
  distance_rate_per_mile: 3,
  high_risk_surcharge_pct: 15,
  high_density_surcharge_pct: 20,
  max_surge_multiplier: 1.5,
  min_margin_pct: 30,
});
assert.equal(pricingRule.service_type, 'TERMITE_BARRIER');

const recommendation = await callApi('pricing_api', 'recommend', {
  service_type: 'TERMITE_BARRIER',
  property_id: prop.id,
  distance_miles: 20,       // +10 miles * $3 = +$30
  pest_risk_score: 80,      // high risk (+15% of $200 = +$30)
});
assert.equal(Number(recommendation.base_price), 200);
assert.ok(Number(recommendation.recommended_price) >= 260, `Expected >= 260, got ${recommendation.recommended_price}`);
assert.equal(Number(recommendation.factors.distance_adjustment), 30);
assert.equal(Number(recommendation.factors.pest_risk_adjustment), 30);
assert.ok(Number(recommendation.estimated_margin_pct) >= 30);

const marginStats = await callApi('pricing_api', 'margin_analytics');
assert.equal(marginStats.total_evaluations, 1);
assert.equal(Number(marginStats.avg_base_price), 200);

// Verify Feature #31: Fleet Management & Telematics
const vehicle = await callApi('fleet_api', 'create_vehicle', {
  vin: '1FTBW2CM5GKA00001',
  license_plate: 'PEST-01',
  make: 'Ford',
  model: 'Transit',
  year: 2026,
  odometer_miles: 49500,
  next_service_miles: 50000,
  assigned_technician_id: specialistTech.id,
});
assert.ok(vehicle.id, 'Expected created vehicle id');
const telematics = await callApi('fleet_api', 'ingest_telematics', {
  vehicle_id: vehicle.id,
  provider: 'samsara',
  lat: 39.7817,
  lng: -89.6501,
  odometer_miles: 50120,
  fuel_level_pct: 15,
  harsh_braking_events: 1,
});
assert.equal(telematics.maintenance_due, true, 'Odometer exceeding next_service_miles must flag maintenance_due');
assert.equal(Number(telematics.driver_safety_score), 97);
const fleetDash = await callApi('fleet_api', 'dashboard');
assert.equal(fleetDash.maintenance_alerts, 1);
assert.equal(fleetDash.low_fuel_alerts, 1);
const maintLog = await callApi('fleet_api', 'log_maintenance', {
  vehicle_id: vehicle.id,
  service_type: 'OIL_CHANGE',
  cost: 89.50,
  next_due_miles: 55000,
});
assert.equal(maintLog.service_type, 'OIL_CHANGE');

// Verify Feature #30: LLM Triage Chatbot (RAG + Intent Detection + CSR Handoff)
await callApi('triage_api', 'upsert_article', {
  slug: 'reschedule-policy',
  title: 'Rescheduling Policy',
  category: 'RESCHEDULING',
  content: 'Visits can be rescheduled up to 24 hours in advance.',
  keywords: ['reschedule', 'cancel'],
});
const triageRes = await callApi('triage_api', 'triage', {
  customer_id: cust.id,
  message: 'I need to reschedule my appointment next week',
});
assert.equal(triageRes.detected_intent, 'RESCHEDULING');
assert.ok(triageRes.reply.includes('Rescheduling Policy'));
const handoff = await callApi('triage_api', 'handoff_to_csr', { session_id: triageRes.session_id });
assert.equal(handoff.status, 'handed_off');
assert.ok(handoff.handoff_conversation_id, 'Expected linked CSR chat conversation');

// Verify Feature #32: Integrated VoIP Web Dialer (Click-to-Call + Auto Contact Log)
const dialerCfg = await callApi('voip_api', 'dialer_config');
assert.equal(dialerCfg.webrtc_enabled, true);
const call = await callApi('voip_api', 'initiate_call', {
  customer_id: cust.id,
  to_number: '+15550199999',
  from_number: '+15550100000',
});
assert.ok(call.id, 'Expected initiated VoIP call id');
const completedCall = await callApi('voip_api', 'complete_call', {
  call_id: call.id,
  duration_seconds: 185,
  recording_url: 'https://recordings.example.test/call-1.mp3',
});
assert.equal(completedCall.status, 'completed');
assert.ok(completedCall.contact_log_id, 'Completing VoIP call must auto-create contact_logs entry');

// Verify Feature #26: Offline Vector Maps, Route Bundles & Idempotent Background Sync
const mapPack = await callApi('offline_sync_api', 'upsert_map_pack', {
  region_code: 'US-IL-CENTRAL',
  name: 'Central Illinois Rural Vector Pack',
  bounds: { north: 40.2, south: 39.4, east: -89.1, west: -90.1 },
  tile_manifest_url: 'https://tiles.example.test/us-il-central/manifest.json',
  version: '2026.12',
  size_bytes: 48500000,
});
assert.equal(mapPack.region_code, 'US-IL-CENTRAL');
const routeBundle = await callApi('offline_sync_api', 'prepare_route_bundle', {
  technician_id: specialistTech.id,
  polyline: 'encoded_polyline_abc',
});
assert.equal(routeBundle.technician_id, specialistTech.id);
const syncRes = await callApi('offline_sync_api', 'sync_events', {
  events: [
    { client_event_id: 'ev-1', job_id: job.id, event_type: 'job_status_update', payload: { status: 'in_progress' } },
    { client_event_id: 'ev-1', job_id: job.id, event_type: 'job_status_update', payload: { status: 'in_progress' } },
  ],
});
assert.equal(syncRes.applied_count, 1);
assert.equal(syncRes.deduped_count, 1, 'Duplicate offline sync event must be idempotently ignored');

console.log(`Verified ${applied} SQL migrations, ${requiredFunctions.length} canonical PL/pgSQL APIs, and live Slice 1+2+3 + all Phase 9 smoke checks.`);
