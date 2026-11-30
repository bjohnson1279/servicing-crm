-- Wave 62: Enterprise Slice 3 — Bait Station / Property Device QR Codes & Structured Visit Readings
-- Extends canonical device_api with:
--   - property_devices.qr_code (tenant-unique)
--   - device_visit_readings table (structured readings history + analytics summary)
--   - assign_qr (binds QR code to a device)
--   - scan_qr (resolves device + latest readings by QR code)
--   - record_service (persists structured device_visit_readings row alongside Slice 2 event)
--   - list_readings (returns readings history + bait consumption / high-activity summary)

ALTER TABLE property_devices ADD COLUMN IF NOT EXISTS qr_code varchar(160);
CREATE UNIQUE INDEX IF NOT EXISTS property_devices_tenant_qr_uidx
  ON property_devices(tenant_id, qr_code)
  WHERE qr_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS device_visit_readings (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  device_id uuid NOT NULL REFERENCES property_devices(id),
  job_id uuid REFERENCES jobs(id),
  actor_id uuid NOT NULL REFERENCES users(id),
  activity_level varchar(16) NOT NULL CHECK (activity_level IN ('none', 'low', 'moderate', 'high')),
  bait_consumed_pct integer NOT NULL DEFAULT 0 CHECK (bait_consumed_pct BETWEEN 0 AND 100),
  condition varchar(16) NOT NULL DEFAULT 'intact' CHECK (condition IN ('intact', 'damaged', 'missing', 'replaced')),
  action_taken text NOT NULL,
  notes text,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS device_visit_readings_tenant_device_idx
  ON device_visit_readings(tenant_id, device_id, recorded_at DESC);

DO $$
DECLARE
  fn_sql text;
BEGIN
  SELECT replace(
    replace(
      pg_get_functiondef('device_api(text,uuid,uuid,jsonb)'::regprocedure),
      'FUNCTION public.device_api(',
      'FUNCTION public.device_api_slice2('
    ),
    'device_api.action',
    'device_api_slice2.action'
  ) INTO fn_sql;
  EXECUTE fn_sql;
END $$;

CREATE OR REPLACE FUNCTION device_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  role_name text;
  is_staff boolean;
  enabled boolean;
  d property_devices;
  r device_visit_readings;
  out_view jsonb;
  qr text;
  cond text;
  readings_json jsonb;
  total_cnt integer;
  avg_bait numeric;
  high_cnt integer;
BEGIN
  IF action NOT IN ('assign_qr', 'scan_qr', 'record_service', 'list_readings') THEN
    RETURN device_api_slice2(action, tenant, actor, body);
  END IF;

  IF jsonb_typeof(body) IS DISTINCT FROM 'object' OR octet_length(body::text) > 100000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Object required';
  END IF;

  SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity';
  END IF;
  is_staff := role_name IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER', 'CUSTOMER_SERVICE_REP', 'CSR');
  IF NOT is_staff AND role_name <> 'TECHNICIAN' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Staff or technician required';
  END IF;

  SELECT devices_enabled INTO enabled FROM tenants WHERE id = tenant FOR SHARE;
  IF NOT enabled THEN
    RAISE EXCEPTION USING ERRCODE = 'P0503', MESSAGE = 'Device tracking is not enabled';
  END IF;

  IF action = 'assign_qr' THEN
    qr := btrim(COALESCE(body->>'qr_code', ''));
    IF NOT (body ? 'id') OR length(qr) NOT BETWEEN 3 AND 160 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Device id and qr_code (3..160 chars) required';
    END IF;
    SELECT * INTO d FROM property_devices WHERE id = (body->>'id')::uuid AND tenant_id = tenant FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Device not found';
    END IF;
    IF d.lifecycle = 'retired' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Cannot assign QR code to retired device';
    END IF;

    UPDATE property_devices
    SET qr_code = qr, version = version + 1, updated_at = now()
    WHERE id = d.id
    RETURNING * INTO d;

    INSERT INTO device_events(device_id, actor_id, action, reason, job_id, details)
    VALUES (d.id, actor, 'assign_qr', COALESCE(NULLIF(btrim(body->>'reason'), ''), 'QR code assigned'), NULL, jsonb_build_object('qr_code', qr));

    RETURN device_view(d);
  END IF;

  IF action = 'scan_qr' THEN
    qr := btrim(COALESCE(body->>'qr_code', ''));
    IF length(qr) NOT BETWEEN 3 AND 160 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'qr_code is required';
    END IF;
    SELECT * INTO d FROM property_devices WHERE tenant_id = tenant AND qr_code = qr FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Device not found for QR code';
    END IF;
    SELECT COALESCE(jsonb_agg(to_jsonb(vr) ORDER BY vr.recorded_at DESC, vr.id), '[]'::jsonb)
    INTO readings_json
    FROM (
      SELECT * FROM device_visit_readings
      WHERE tenant_id = tenant AND device_id = d.id
      ORDER BY recorded_at DESC, id
      LIMIT 10
    ) vr;
    RETURN device_view(d) || jsonb_build_object('recent_readings', readings_json);
  END IF;

  IF action = 'record_service' THEN
    cond := COALESCE(NULLIF(btrim(body->>'condition'), ''), 'intact');
    IF cond NOT IN ('intact', 'damaged', 'missing', 'replaced') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Invalid device condition';
    END IF;

    out_view := device_api_slice2(action, tenant, actor, body);

    INSERT INTO device_visit_readings(
      tenant_id, device_id, job_id, actor_id, activity_level, bait_consumed_pct, condition, action_taken, notes
    )
    VALUES (
      tenant,
      (body->>'id')::uuid,
      NULLIF(body->>'job_id', '')::uuid,
      actor,
      btrim(body->>'activity_level'),
      COALESCE((body->>'bait_consumed_pct')::integer, 0),
      cond,
      btrim(body->>'action_taken'),
      NULLIF(btrim(COALESCE(body->>'notes', '')), '')
    )
    RETURNING * INTO r;

    RETURN out_view || jsonb_build_object('reading', to_jsonb(r));
  END IF;

  -- list_readings
  IF NOT (body ? 'id') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Device id is required';
  END IF;
  SELECT * INTO d FROM property_devices WHERE id = (body->>'id')::uuid AND tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Device not found';
  END IF;

  SELECT
    COALESCE(jsonb_agg(to_jsonb(vr) ORDER BY vr.recorded_at DESC, vr.id), '[]'::jsonb),
    COUNT(*)::integer,
    COALESCE(ROUND(AVG(vr.bait_consumed_pct), 1), 0),
    COUNT(*) FILTER (WHERE vr.activity_level = 'high')::integer
  INTO readings_json, total_cnt, avg_bait, high_cnt
  FROM device_visit_readings vr
  WHERE vr.tenant_id = tenant AND vr.device_id = d.id;

  RETURN jsonb_build_object(
    'device_id', d.id,
    'qr_code', d.qr_code,
    'readings', readings_json,
    'summary', jsonb_build_object(
      'total_readings', total_cnt,
      'avg_bait_consumed_pct', avg_bait,
      'high_activity_count', high_cnt
    )
  );
END $$;
