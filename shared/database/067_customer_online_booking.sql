-- Online booking for signed-in customers.
--
-- booking_api(action, tenant, actor, body, rules):
--   slots   {date}                              the day's visit windows and which are open
--   create  {property_id, date, time, notes}    book one of those windows
--
-- Staff booking stays on the existing staff paths; this function serves customers only.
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
BEGIN;

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_notes text;

CREATE OR REPLACE FUNCTION booking_slots(tenant uuid, day date, rules jsonb)
RETURNS TABLE(slot text, starts timestamptz, ends timestamptz, available boolean)
LANGUAGE sql STABLE AS $$
 WITH windows AS (
  SELECT s AS slot, (day + s::time) AT TIME ZONE visit_local_zone(tenant) AS starts
  FROM unnest(ARRAY['08:00', '10:00', '12:00', '14:00']) s
 ), capacity AS (
  SELECT count(*) AS techs FROM technicians t JOIN users u ON u.id = t.user_id
  WHERE u.tenant_id = tenant AND u.role::text = 'TECHNICIAN'
 )
 SELECT w.slot, w.starts, w.starts + interval '2 hours',
  coalesce(rules->'open_days', '[1,2,3,4,5]'::jsonb) @> to_jsonb(extract(isodow FROM day)::int)
  AND NOT coalesce(rules->'blackout_dates', '[]'::jsonb) ? to_char(day, 'YYYY-MM-DD')
  AND w.starts >= now() + make_interval(mins => (coalesce((rules->>'min_notice_hours')::numeric, 24) * 60)::int)
  AND day <= (now() AT TIME ZONE visit_local_zone(tenant))::date + 90
  AND (SELECT count(*) FROM jobs j
       WHERE j.tenant_id = tenant AND j.status <> 'cancelled'
         AND j.scheduled_start < w.starts + interval '2 hours'
         AND coalesce(j.scheduled_end, j.scheduled_start + interval '2 hours') > w.starts) < c.techs
 FROM windows w CROSS JOIN capacity c
 ORDER BY w.slot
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
BEGIN
 IF action IS NULL OR action NOT IN ('slots', 'create')
    OR jsonb_typeof(body) IS DISTINCT FROM 'object' OR octet_length(body::text) > 10000 THEN
  RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Invalid booking request';
 END IF;
 SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity'; END IF;
 IF role_name <> 'CUSTOMER' THEN
  RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Online booking is for customers';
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
          FROM booking_slots(tenant, day, rules) s);
 END IF;

 BEGIN
  SELECT p.* INTO property FROM properties p JOIN customers c ON c.id = p.customer_id
  WHERE p.id = (body->>'property_id')::uuid AND c.user_id = actor;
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
            AND (x.scheduled_start AT TIME ZONE zone)::date = day) THEN
  RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'This address already has a visit that day';
 END IF;
 SELECT * INTO chosen FROM booking_slots(tenant, day, rules) s WHERE s.slot = body->>'time';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Choose one of the listed times'; END IF;
 IF NOT chosen.available THEN
  RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'That time is no longer available. Please choose another.';
 END IF;

 repeat_customer := EXISTS (SELECT 1 FROM jobs x WHERE x.tenant_id = tenant AND x.customer_id = property.customer_id AND x.status IN ('completed', 'invoiced'))
  OR EXISTS (SELECT 1 FROM service_contracts c WHERE c.tenant_id = tenant AND c.customer_id = property.customer_id AND c.status = 'active');
 INSERT INTO jobs (tenant_id, customer_id, property_id, status, scheduled_start, scheduled_end, customer_notes)
 VALUES (tenant, property.customer_id, property.id, (CASE WHEN repeat_customer THEN 'scheduled' ELSE 'draft' END)::job_status, chosen.starts, chosen.ends, note)
 RETURNING * INTO j;
 INSERT INTO audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, new_values)
 VALUES (tenant, actor, role_name, 'job_booked_online', 'job', j.id, to_jsonb(j));
 RETURN jsonb_build_object('id', j.id, 'status', j.status, 'property_id', j.property_id,
  'scheduled_start', j.scheduled_start, 'scheduled_end', j.scheduled_end, 'auto_approved', repeat_customer);
END $$;

DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servicing_crm_runtime') THEN
  GRANT EXECUTE ON FUNCTION booking_slots(uuid, date, jsonb) TO servicing_crm_runtime;
  GRANT EXECUTE ON FUNCTION booking_api(text, uuid, uuid, jsonb, jsonb) TO servicing_crm_runtime;
 END IF;
END $$;

COMMIT;
