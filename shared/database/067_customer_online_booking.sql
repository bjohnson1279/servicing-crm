-- Online booking for signed-in customers.
--
-- booking_api(action, tenant, actor, body, rules):
--   slots       {date, id}                         the day's visit windows and which are open;
--                                                  id: for moving that visit
--   create      {property_id, date, time, notes}   book one of those windows
--   changeable  {}                                 ids of the visits the customer can move or cancel
--   reschedule  {id, date, time}                   move a visit to one of those windows
--   cancel      {id}                               cancel a visit
--
-- Staff booking stays on the existing staff paths; this function serves customers only.
-- Migration 068 emails the customer about each booking, move and cancellation.
-- 'rules' comes from the server's configuration, never from the request:
--   min_notice_hours  default 24
--   blackout_dates    ["YYYY-MM-DD", ...]
--   open_days         ISO weekdays, 1 = Monday; default Monday to Friday
--
-- Policy:
--   * Windows start at 08:00, 10:00, 12:00 and 14:00 in visit_local_zone(tenant) and last 2 hours.
--   * A window is open while fewer visits overlap it than the tenant has technicians.
--     Technician status is not used: it says who is working now, not on the day booked.
--   * Customers book only their own properties, once per property per day, up to 90 days out.
--   * Repeat customers (a finished visit or an active contract) are scheduled at once.
--     Everyone else gets a draft, which a dispatcher confirms by assigning it.
--   * Customers move or cancel their own upcoming visits, however they were booked, until
--     min_notice_hours before the start. Return visits belong to the callback workflow.
--   * A moved visit keeps its status and length. It keeps its technician unless they have
--     another visit then; if so it goes back to the dispatch board without one.
--   * jobs.original_start is where a customer first moved a visit from. A recurring visit
--     still counts for that date, so job generation does not create it a second time.
BEGIN;

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_notes text;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS original_start timestamptz;

CREATE OR REPLACE FUNCTION booking_slots(tenant uuid, day date, rules jsonb, moving uuid)
RETURNS TABLE(slot text, starts timestamptz, ends timestamptz, available boolean)
LANGUAGE sql STABLE AS $$
 WITH windows AS (
  SELECT s AS slot, (day + s::time) AT TIME ZONE visit_local_zone(tenant) AS starts
  FROM unnest(ARRAY['08:00', '10:00', '12:00', '14:00']) s
 ), capacity AS (
  SELECT count(*) AS techs FROM technicians t JOIN users u ON u.id = t.user_id
  WHERE u.tenant_id = tenant AND u.role::text = 'TECHNICIAN'
 ), visit AS (
  SELECT coalesce((SELECT m.scheduled_end - m.scheduled_start FROM jobs m
                   WHERE m.id = moving AND m.tenant_id = tenant AND m.scheduled_end > m.scheduled_start), interval '2 hours') AS length
 )
 SELECT w.slot, w.starts, w.starts + v.length,
  coalesce(rules->'open_days', '[1,2,3,4,5]'::jsonb) @> to_jsonb(extract(isodow FROM day)::int)
  AND NOT coalesce(rules->'blackout_dates', '[]'::jsonb) ? to_char(day, 'YYYY-MM-DD')
  AND w.starts >= now() + make_interval(mins => (coalesce((rules->>'min_notice_hours')::numeric, 24) * 60)::int)
  AND day <= (now() AT TIME ZONE visit_local_zone(tenant))::date + 90
  AND (SELECT count(*) FROM jobs j
       WHERE j.tenant_id = tenant AND j.status <> 'cancelled' AND j.id IS DISTINCT FROM moving
         AND j.scheduled_start < w.starts + v.length
         AND coalesce(j.scheduled_end, j.scheduled_start + interval '2 hours') > w.starts) < c.techs
 FROM windows w CROSS JOIN capacity c CROSS JOIN visit v
 ORDER BY w.slot
$$;

-- Why a customer cannot move or cancel this visit online, or NULL when they can.
CREATE OR REPLACE FUNCTION booking_locked(j jobs, rules jsonb) RETURNS text
LANGUAGE sql STABLE AS $$
 SELECT CASE
  WHEN j.status = 'cancelled' THEN 'This visit is already cancelled'
  WHEN j.purpose = 'return_visit' THEN 'Please contact us to change a return visit'
  WHEN j.status NOT IN ('draft', 'scheduled') OR j.scheduled_start IS NULL OR j.scheduled_start <= now()
   THEN 'This visit can no longer be changed online'
  WHEN j.scheduled_start < now() + make_interval(mins => (coalesce((rules->>'min_notice_hours')::numeric, 24) * 60)::int)
   THEN 'It is too close to this visit to change it online. Please contact us.'
 END
$$;

CREATE OR REPLACE FUNCTION booking_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}', rules jsonb DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
 role_name text;
 zone text;
 day date;
 chosen record;
 property properties%ROWTYPE;
 note text;
 repeat_customer boolean;
 j jobs%ROWTYPE;
 old jobs%ROWTYPE;
BEGIN
 IF action IS NULL OR action NOT IN ('slots', 'create', 'changeable', 'reschedule', 'cancel')
    OR jsonb_typeof(body) IS DISTINCT FROM 'object' OR octet_length(body::text) > 10000 THEN
  RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Invalid booking request';
 END IF;
 SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity'; END IF;
 IF role_name <> 'CUSTOMER' THEN
  RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Online booking is for customers';
 END IF;
 IF action = 'changeable' THEN
  RETURN (SELECT coalesce(jsonb_agg(x.id ORDER BY x.scheduled_start, x.id), '[]') FROM jobs x JOIN customers c ON c.id = x.customer_id
          WHERE x.tenant_id = tenant AND c.user_id = actor AND booking_locked(x, rules) IS NULL);
 END IF;

 -- The visit being moved or cancelled. Locked, so staff and customer changes cannot cross.
 IF action IN ('reschedule', 'cancel') OR action = 'slots' AND body->>'id' IS NOT NULL THEN
  BEGIN
   SELECT x.* INTO old FROM jobs x JOIN customers c ON c.id = x.customer_id
   WHERE x.id = (body->>'id')::uuid AND x.tenant_id = tenant AND c.user_id = actor FOR UPDATE OF x;
  EXCEPTION WHEN invalid_text_representation THEN
   old.id := NULL;
  END;
  IF old.id IS NULL THEN RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Visit not found'; END IF;
 END IF;
 IF action IN ('reschedule', 'cancel') AND booking_locked(old, rules) IS NOT NULL THEN
  RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = booking_locked(old, rules);
 END IF;
 -- The customer has seen this visit, even a draft from staff, so the change is confirmed by email.
 IF action IN ('reschedule', 'cancel') THEN
  INSERT INTO visit_notices (job_id, state, visit_start)
  VALUES (old.id, CASE old.status WHEN 'draft' THEN 'requested' ELSE 'booked' END, old.scheduled_start) ON CONFLICT (job_id) DO NOTHING;
 END IF;

 IF action = 'cancel' THEN
  UPDATE jobs SET status = 'cancelled', updated_at = now() WHERE id = old.id RETURNING * INTO j;
  INSERT INTO audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, old_values, new_values)
  VALUES (tenant, actor, role_name, 'job_cancelled_online', 'job', j.id, to_jsonb(old), to_jsonb(j));
  RETURN jsonb_build_object('id', j.id, 'status', j.status);
 END IF;

 BEGIN
  IF coalesce(body->>'date', '') !~ '^\d{4}-\d{2}-\d{2}$' THEN RAISE EXCEPTION 'date'; END IF;
  day := (body->>'date')::date;
 EXCEPTION WHEN OTHERS THEN
  RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Choose a valid date';
 END;
 zone := visit_local_zone(tenant);

 IF action = 'slots' THEN
  RETURN (SELECT jsonb_agg(jsonb_build_object('time', s.slot, 'start', s.starts, 'available', s.available) ORDER BY s.slot)
          FROM booking_slots(tenant, day, rules, old.id) s);
 END IF;

 BEGIN
  SELECT p.* INTO property FROM properties p JOIN customers c ON c.id = p.customer_id
  WHERE p.id = CASE action WHEN 'reschedule' THEN old.property_id ELSE (body->>'property_id')::uuid END AND c.user_id = actor;
 EXCEPTION WHEN invalid_text_representation THEN
  property.id := NULL;
 END;
 IF property.id IS NULL THEN RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Service address not found'; END IF;
 note := nullif(btrim(body->>'notes'), '');
 IF length(note) > 1000 THEN
  RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Keep the description under 1,000 characters';
 END IF;

 -- One booking at a time per tenant and day, so the last opening cannot be sold twice.
 PERFORM pg_advisory_xact_lock(hashtext('booking:' || tenant::text), day - date '2000-01-01');

 IF EXISTS (SELECT 1 FROM jobs x WHERE x.property_id = property.id AND x.tenant_id = tenant AND x.status <> 'cancelled'
            AND x.id IS DISTINCT FROM old.id AND (x.scheduled_start AT TIME ZONE zone)::date = day) THEN
  RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'This address already has a visit that day';
 END IF;
 SELECT * INTO chosen FROM booking_slots(tenant, day, rules, old.id) s WHERE s.slot = body->>'time';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Choose one of the listed times'; END IF;
 IF NOT chosen.available THEN
  RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'That time is no longer available. Please choose another.';
 END IF;

 IF action = 'reschedule' THEN
  IF chosen.starts = old.scheduled_start THEN
   RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Your visit is already at that time';
  END IF;
  UPDATE jobs x SET scheduled_start = chosen.starts, scheduled_end = chosen.ends,
   original_start = coalesce(x.original_start, x.scheduled_start), updated_at = now(),
   technician_id = CASE WHEN NOT EXISTS (
     SELECT 1 FROM jobs b WHERE b.technician_id = x.technician_id AND b.id <> x.id AND b.status <> 'cancelled'
      AND b.scheduled_start < chosen.ends AND coalesce(b.scheduled_end, b.scheduled_start + interval '2 hours') > chosen.starts
    ) THEN x.technician_id END
  WHERE x.id = old.id RETURNING * INTO j;
  INSERT INTO audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, old_values, new_values)
  VALUES (tenant, actor, role_name, 'job_rescheduled_online', 'job', j.id, to_jsonb(old), to_jsonb(j));
  RETURN jsonb_build_object('id', j.id, 'status', j.status, 'property_id', j.property_id,
   'scheduled_start', j.scheduled_start, 'scheduled_end', j.scheduled_end);
 END IF;

 repeat_customer := EXISTS (SELECT 1 FROM jobs x WHERE x.tenant_id = tenant AND x.customer_id = property.customer_id AND x.status IN ('completed', 'invoiced'))
  OR EXISTS (SELECT 1 FROM service_contracts c WHERE c.tenant_id = tenant AND c.customer_id = property.customer_id AND c.status = 'active');
 INSERT INTO jobs (tenant_id, customer_id, property_id, status, scheduled_start, scheduled_end, customer_notes)
 VALUES (tenant, property.customer_id, property.id, (CASE WHEN repeat_customer THEN 'scheduled' ELSE 'draft' END)::job_status, chosen.starts, chosen.ends, note)
 RETURNING * INTO j;
 IF NOT repeat_customer THEN PERFORM visit_notice(j, 'requested', j.scheduled_start, false); END IF;
 INSERT INTO audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, new_values)
 VALUES (tenant, actor, role_name, 'job_booked_online', 'job', j.id, to_jsonb(j));
 RETURN jsonb_build_object('id', j.id, 'status', j.status, 'property_id', j.property_id,
  'scheduled_start', j.scheduled_start, 'scheduled_end', j.scheduled_end, 'auto_approved', repeat_customer);
END $$;

-- The recurring calendar: a visit the customer moved still fulfils the date it was due.
DO $$
DECLARE
 fn_sql text := pg_get_functiondef('visit_calendar_api(text,uuid,uuid,jsonb)'::regprocedure);
BEGIN
 fn_sql := replace(replace(fn_sql,
  'x.scheduled_start >= ((v.nominal', 'coalesce(x.original_start, x.scheduled_start) >= ((v.nominal'),
  'x.scheduled_start < ((v.nominal', 'coalesce(x.original_start, x.scheduled_start) < ((v.nominal');
 IF fn_sql NOT LIKE '%coalesce(x.original_start%coalesce(x.original_start%' THEN
  RAISE EXCEPTION 'visit_calendar_api changed: update migration 067';
 END IF;
 EXECUTE fn_sql;
END $$;

DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servicing_crm_runtime') THEN
  GRANT EXECUTE ON FUNCTION booking_slots(uuid, date, jsonb, uuid) TO servicing_crm_runtime;
  GRANT EXECUTE ON FUNCTION booking_locked(jobs, jsonb) TO servicing_crm_runtime;
  GRANT EXECUTE ON FUNCTION booking_api(text, uuid, uuid, jsonb, jsonb) TO servicing_crm_runtime;
 END IF;
END $$;

COMMIT;
