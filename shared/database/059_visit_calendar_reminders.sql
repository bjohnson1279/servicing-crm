-- Feature #24: recurring service visit calendar and customer reminders.
--
-- Calendar: GET /api/v1/jobs/calendar (migration 043) already returns booked
-- visits. visit_calendar_api('projected') adds the visits that active recurring
-- service contracts will produce but that nobody has booked yet, so dispatchers
-- and customers see the whole cadence (for example quarterly pest service).
--
-- Reminders: queue_visit_reminders() is a sweep that every backend runs on a
-- 15-minute cron. It replaces the four per-backend pre-visit crons, which
-- ignored the #19 opt-outs and disagreed with each other. Three notices:
--   reminder_48h       a visit starts in 24 to 48 hours
--   reminder_same_day  a visit starts later today (sent from 07:00 local time)
--   completed_notice   a visit was completed in the last 6 hours
-- Each notice is recorded once per job, kind and visit start in visit_reminders,
-- so a rescheduled visit is reminded again and concurrent sweeps never double send.
--
-- Rules shared by all four backends:
--   * Tenant switches (managers): reminder_48h is on by default because the old
--     crons already sent it; reminder_same_day and completed_notice start off.
--   * Honors #19 consent exactly like queue_post_service_survey (057): SMS only to
--     a phone with receives_sms and sms_enabled not false; email only when
--     email_enabled is not false (customer email, else the login email).
--   * SMS honors the customer's quiet hours (tenant local time): it is deferred to
--     the end of quiet hours, and a reminder that would arrive after the visit has
--     started is not sent by SMS.
--   * Local time is the tenant's recurring_timezone, else callback_timezone, else UTC.
--
-- visit_calendar_api(action, tenant, actor, body):
--   projected      projected visits for a date range of at most 62 days
--                  (staff see all, customers their own, technicians are refused)
--   settings       the tenant's reminder switches (managers)
--   save_settings  change the reminder switches (managers)
BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS visit_reminder_48h boolean NOT NULL DEFAULT true;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS visit_reminder_same_day boolean NOT NULL DEFAULT false;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS visit_completed_notice boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS visit_reminders (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  kind varchar(24) NOT NULL CHECK (kind IN ('reminder_48h', 'reminder_same_day', 'completed_notice')),
  visit_start timestamptz NOT NULL,
  channels text[] NOT NULL DEFAULT '{}',
  queued_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, kind, visit_start)
);
CREATE INDEX IF NOT EXISTS idx_visit_reminders_tenant ON visit_reminders(tenant_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_contract_start ON jobs(contract_id, scheduled_start) WHERE contract_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_status_start ON jobs(status, scheduled_start);

CREATE OR REPLACE FUNCTION visit_local_zone(tenant uuid) RETURNS text
LANGUAGE sql STABLE AS $$
 SELECT coalesce(nullif(btrim(t.recurring_timezone), ''), nullif(btrim(t.callback_timezone), ''), 'UTC') FROM tenants t WHERE t.id = tenant
$$;

-- When an SMS may go out: 'at', or the end of the customer's quiet hours when
-- 'at' falls inside them. Quiet hours are wall-clock times in the tenant zone.
CREATE OR REPLACE FUNCTION visit_sms_send_at(quiet_start time, quiet_end time, zone text, at timestamptz) RETURNS timestamptz
LANGUAGE plpgsql STABLE AS $$
DECLARE
 local_at timestamp := at AT TIME ZONE zone;
 t time := local_at::time;
 release timestamp;
BEGIN
 IF quiet_start IS NULL OR quiet_end IS NULL OR quiet_start = quiet_end THEN RETURN at; END IF;
 IF (quiet_start < quiet_end AND t >= quiet_start AND t < quiet_end)
    OR (quiet_start > quiet_end AND (t >= quiet_start OR t < quiet_end)) THEN
  release := local_at::date + quiet_end;
  IF release <= local_at THEN release := release + interval '1 day'; END IF;
  RETURN release AT TIME ZONE zone;
 END IF;
 RETURN at;
END $$;

-- Queues one notice for one job, honoring consent and quiet hours. Returns the
-- channels used, or NULL when the notice was already recorded.
CREATE OR REPLACE FUNCTION queue_visit_notice(j jobs, notice text, sms_text text, email_text text, as_of timestamptz) RETURNS text[]
LANGUAGE plpgsql AS $$
DECLARE
 recorded uuid;
 zone text := visit_local_zone(j.tenant_id);
 prefs notification_preferences%ROWTYPE;
 sms_target text;
 email_target text;
 sms_at timestamptz;
 used text[] := '{}';
BEGIN
 INSERT INTO visit_reminders (tenant_id, job_id, kind, visit_start)
 VALUES (j.tenant_id, j.id, notice, coalesce(j.scheduled_start, 'epoch'::timestamptz))
 ON CONFLICT (job_id, kind, visit_start) DO NOTHING
 RETURNING id INTO recorded;
 IF recorded IS NULL THEN RETURN NULL; END IF;

 SELECT * INTO prefs FROM notification_preferences WHERE customer_id = j.customer_id;

 IF coalesce(prefs.sms_enabled, true) THEN
  SELECT ph.phone_number INTO sms_target FROM customer_phones ph
  WHERE ph.customer_id = j.customer_id AND ph.receives_sms
  ORDER BY ph.is_primary DESC NULLS LAST, ph.created_at, ph.id LIMIT 1;
 END IF;
 IF coalesce(prefs.email_enabled, true) THEN
  SELECT e.email_address INTO email_target FROM customer_emails e
  WHERE e.customer_id = j.customer_id
  ORDER BY e.is_primary DESC NULLS LAST, e.created_at, e.id LIMIT 1;
  IF email_target IS NULL THEN
   SELECT u.email INTO email_target FROM customers c JOIN users u ON u.id = c.user_id WHERE c.id = j.customer_id;
  END IF;
 END IF;

 IF sms_target IS NOT NULL THEN
  sms_at := visit_sms_send_at(prefs.quiet_hours_start, prefs.quiet_hours_end, zone, as_of);
  IF notice = 'completed_notice' OR j.scheduled_start IS NULL OR sms_at < j.scheduled_start THEN
   INSERT INTO notification_queue (tenant_id, customer_id, job_id, channel, contact_target, message_content, status, scheduled_for)
   VALUES (j.tenant_id, j.customer_id, j.id, 'SMS', sms_target, sms_text || ' Reply STOP to opt out.', 'pending', sms_at);
   used := used || 'SMS'::text;
  END IF;
 END IF;
 IF email_target IS NOT NULL THEN
  INSERT INTO notification_queue (tenant_id, customer_id, job_id, channel, contact_target, message_content, status, scheduled_for)
  VALUES (j.tenant_id, j.customer_id, j.id, 'EMAIL', email_target, email_text, 'pending', as_of);
  used := used || 'EMAIL'::text;
 END IF;

 UPDATE visit_reminders SET channels = used WHERE id = recorded;
 RETURN used;
END $$;

CREATE OR REPLACE FUNCTION queue_visit_reminders(as_of timestamptz DEFAULT now()) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
 j jobs%ROWTYPE;
 zone text;
 local_start text;
 sent text[];
 n48 integer := 0;
 nday integer := 0;
 ndone integer := 0;
BEGIN
 -- 48-hour reminders.
 FOR j IN
  SELECT x.* FROM jobs x JOIN tenants t ON t.id = x.tenant_id
  WHERE t.visit_reminder_48h AND x.status = 'scheduled'
    AND x.scheduled_start > as_of + interval '24 hours' AND x.scheduled_start <= as_of + interval '48 hours'
    AND NOT EXISTS (SELECT 1 FROM visit_reminders r WHERE r.job_id = x.id AND r.kind = 'reminder_48h' AND r.visit_start = x.scheduled_start)
  ORDER BY x.scheduled_start, x.id
 LOOP
  zone := visit_local_zone(j.tenant_id);
  local_start := to_char(j.scheduled_start AT TIME ZONE zone, 'FMDay, FMMonth FMDD "at" FMHH12:MI AM');
  sent := queue_visit_notice(j, 'reminder_48h',
   'Reminder: your service visit is scheduled for ' || local_start || '.',
   'This is a reminder that your service visit is scheduled for ' || local_start
   || '. Please make sure we can reach the service areas. If you need to reschedule, contact us or use the customer portal.',
   as_of);
  IF sent IS NOT NULL THEN n48 := n48 + 1; END IF;
 END LOOP;

 -- Same-day reminders, from 07:00 local time, for visits that have not started.
 FOR j IN
  SELECT x.* FROM jobs x JOIN tenants t ON t.id = x.tenant_id
  WHERE t.visit_reminder_same_day AND x.status = 'scheduled'
    AND x.scheduled_start > as_of AND x.scheduled_start <= as_of + interval '18 hours'
    AND (x.scheduled_start AT TIME ZONE visit_local_zone(x.tenant_id))::date = (as_of AT TIME ZONE visit_local_zone(x.tenant_id))::date
    AND (as_of AT TIME ZONE visit_local_zone(x.tenant_id))::time >= time '07:00'
    AND NOT EXISTS (SELECT 1 FROM visit_reminders r WHERE r.job_id = x.id AND r.kind = 'reminder_same_day' AND r.visit_start = x.scheduled_start)
  ORDER BY x.scheduled_start, x.id
 LOOP
  zone := visit_local_zone(j.tenant_id);
  local_start := to_char(j.scheduled_start AT TIME ZONE zone, 'FMHH12:MI AM');
  sent := queue_visit_notice(j, 'reminder_same_day',
   'Reminder: your service visit is today at ' || local_start || '.',
   'Your service visit is today at ' || local_start || '. Our technician will let you know when they are on the way.',
   as_of);
  IF sent IS NOT NULL THEN nday := nday + 1; END IF;
 END LOOP;

 -- Service completed confirmations for visits completed in the last 6 hours.
 FOR j IN
  SELECT x.* FROM jobs x JOIN tenants t ON t.id = x.tenant_id
  WHERE t.visit_completed_notice AND x.status IN ('completed', 'invoiced')
    AND coalesce(x.actual_departure, x.updated_at) > as_of - interval '6 hours'
    AND coalesce(x.actual_departure, x.updated_at) <= as_of
    AND NOT EXISTS (SELECT 1 FROM visit_reminders r WHERE r.job_id = x.id AND r.kind = 'completed_notice')
  ORDER BY x.id
 LOOP
  sent := queue_visit_notice(j, 'completed_notice',
   'Your service visit is complete. Thank you for choosing us.',
   'Your service visit is complete. Thank you for choosing us. You can see the service details and your upcoming visits in the customer portal.',
   as_of);
  IF sent IS NOT NULL THEN ndone := ndone + 1; END IF;
 END LOOP;

 RETURN jsonb_build_object('reminder_48h', n48, 'reminder_same_day', nday, 'completed_notice', ndone);
END $$;

CREATE OR REPLACE FUNCTION visit_calendar_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
 role_name text;
 customer_actor uuid;
 zone text;
 today date;
 from_d date;
 through_d date;
 filter_customer uuid;
 result jsonb;
 t tenants%ROWTYPE;
BEGIN
 IF action IS NULL OR action NOT IN ('projected', 'settings', 'save_settings')
    OR jsonb_typeof(body) IS DISTINCT FROM 'object' OR octet_length(body::text) > 10000 THEN
  RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Invalid visit calendar request';
 END IF;
 SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity'; END IF;
 zone := visit_local_zone(tenant);

 IF action = 'projected' THEN
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(body) k WHERE k NOT IN ('from', 'through', 'customer_id', 'tenant_id')) THEN
   RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Unsupported projected visit filter';
  END IF;
  IF role_name = 'CUSTOMER' THEN
   SELECT id INTO customer_actor FROM customers WHERE user_id = actor;
   IF customer_actor IS NULL THEN RETURN '[]'::jsonb; END IF;
  ELSIF role_name NOT IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER', 'CUSTOMER_SERVICE_REP') THEN
   RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Projected visits are for staff and customers';
  END IF;
  BEGIN
   from_d := ((body->>'from')::timestamptz AT TIME ZONE zone)::date;
   through_d := ((body->>'through')::timestamptz AT TIME ZONE zone)::date;
   IF from_d IS NULL OR through_d IS NULL OR from_d > through_d OR through_d - from_d > 62 THEN RAISE EXCEPTION 'range'; END IF;
   IF coalesce(body->>'customer_id', '') <> '' THEN filter_customer := (body->>'customer_id')::uuid; END IF;
  EXCEPTION WHEN OTHERS THEN
   RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Choose a valid date range of at most 62 days';
  END;
  today := (now() AT TIME ZONE zone)::date;
  from_d := greatest(from_d, today);

  WITH contracts AS (
   SELECT c.*, CASE c.cadence::text WHEN 'MONTHLY' THEN 1 WHEN 'BI_MONTHLY' THEN 2 WHEN 'QUARTERLY' THEN 3 WHEN 'SEMI_ANNUALLY' THEN 6 ELSE 12 END AS step
   FROM service_contracts c
   WHERE c.tenant_id = tenant AND c.status = 'active' AND c.cadence::text <> 'ONE_TIME'
     AND c.start_date <= through_d AND (c.end_date IS NULL OR c.end_date >= from_d)
     AND (customer_actor IS NULL OR c.customer_id = customer_actor)
     AND (filter_customer IS NULL OR c.customer_id = filter_customer)
  ), visits AS (
   SELECT c.id AS contract_id, c.customer_id, c.property_id, c.cadence, n, recurring_date(c.start_date, c.cadence::text, n) AS nominal
   FROM contracts c
   CROSS JOIN LATERAL generate_series(
    greatest(0, ((extract(year FROM from_d)::int - extract(year FROM c.start_date)::int) * 12 + extract(month FROM from_d)::int - extract(month FROM c.start_date)::int) / c.step - 1),
    greatest(0, ((extract(year FROM through_d)::int - extract(year FROM c.start_date)::int) * 12 + extract(month FROM through_d)::int - extract(month FROM c.start_date)::int) / c.step + 1)
   ) AS n
  ), open_visits AS (
   SELECT v.* FROM visits v JOIN service_contracts c ON c.id = v.contract_id
   WHERE v.nominal BETWEEN from_d AND through_d AND v.nominal >= c.start_date AND (c.end_date IS NULL OR v.nominal <= c.end_date)
     -- A booked visit (any status but cancelled) within a week of the date fulfils it.
     AND NOT EXISTS (
      SELECT 1 FROM jobs x WHERE x.contract_id = v.contract_id AND x.status <> 'cancelled' AND x.scheduled_start IS NOT NULL
        AND x.scheduled_start >= ((v.nominal - 7)::timestamp AT TIME ZONE zone)
        AND x.scheduled_start < ((v.nominal + 8)::timestamp AT TIME ZONE zone))
   ORDER BY v.nominal, v.contract_id
   LIMIT 2001
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', 'projected-' || v.contract_id || '-' || v.n,
    'title', 'Projected: ' || cu.name || ' - ' || p.address,
    'start', v.nominal, 'allDay', true, 'status', 'projected', 'color', '#94a3b8',
    'contractId', v.contract_id, 'customerId', v.customer_id, 'propertyId', v.property_id, 'cadence', v.cadence)
    ORDER BY v.nominal, v.contract_id), '[]'::jsonb)
  INTO result
  FROM open_visits v JOIN customers cu ON cu.id = v.customer_id JOIN properties p ON p.id = v.property_id;
  IF jsonb_array_length(result) > 2000 THEN
   RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Too many projected visits to display. Choose a week or day view.';
  END IF;
  RETURN result;
 END IF;

 -- Reminder settings are for managers.
 IF role_name NOT IN ('SUPER_ADMIN', 'MANAGER') THEN
  RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Only managers can change visit reminders';
 END IF;
 IF action = 'save_settings' THEN
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(body) k WHERE k NOT IN ('reminder_48h', 'reminder_same_day', 'completed_notice', 'tenant_id')) THEN
   RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Unsupported visit reminder setting';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(body) e WHERE e.key <> 'tenant_id' AND jsonb_typeof(e.value) <> 'boolean') THEN
   RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Visit reminder settings must be true or false';
  END IF;
  UPDATE tenants SET
   visit_reminder_48h = coalesce((body->>'reminder_48h')::boolean, visit_reminder_48h),
   visit_reminder_same_day = coalesce((body->>'reminder_same_day')::boolean, visit_reminder_same_day),
   visit_completed_notice = coalesce((body->>'completed_notice')::boolean, visit_completed_notice)
  WHERE id = tenant;
 END IF;
 SELECT * INTO t FROM tenants WHERE id = tenant;
 RETURN jsonb_build_object(
  'reminder_48h', t.visit_reminder_48h,
  'reminder_same_day', t.visit_reminder_same_day,
  'completed_notice', t.visit_completed_notice,
  'timezone', zone,
  'last_7_days', (SELECT jsonb_build_object(
    'reminder_48h', count(*) FILTER (WHERE kind = 'reminder_48h'),
    'reminder_same_day', count(*) FILTER (WHERE kind = 'reminder_same_day'),
    'completed_notice', count(*) FILTER (WHERE kind = 'completed_notice'),
    'not_reachable', count(*) FILTER (WHERE cardinality(channels) = 0))
   FROM visit_reminders WHERE tenant_id = tenant AND queued_at > now() - interval '7 days'));
END $$;

DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servicing_crm_runtime') THEN
  GRANT EXECUTE ON FUNCTION visit_calendar_api(text, uuid, uuid, jsonb) TO servicing_crm_runtime;
  GRANT EXECUTE ON FUNCTION queue_visit_reminders(timestamptz) TO servicing_crm_runtime;
  GRANT SELECT, INSERT, UPDATE ON visit_reminders TO servicing_crm_runtime;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servicing_crm_worker') THEN
  GRANT EXECUTE ON FUNCTION queue_visit_reminders(timestamptz) TO servicing_crm_worker;
  GRANT SELECT, INSERT, UPDATE ON visit_reminders TO servicing_crm_worker;
 END IF;
END $$;

COMMIT;
