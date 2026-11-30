-- Wave 63: Enterprise Slice 3 — Recurring Exception Queue Recovery & Automated Job Provisioning
-- Extends canonical recurring_api with:
--   - generate_missing_job: creates a linked draft job for an open recurring exception, binds observed_job_id, and resolves the exception
--   - reconcile_summary: tenant-scoped recurring queue reconciliation & reason breakdown scorecard

DO $$
DECLARE
  fn_sql text;
BEGIN
  SELECT replace(
    replace(
      pg_get_functiondef('recurring_api(text,uuid,uuid,jsonb)'::regprocedure),
      'FUNCTION public.recurring_api(',
      'FUNCTION public.recurring_api_slice2('
    ),
    'recurring_api.action',
    'recurring_api_slice2.action'
  ) INTO fn_sql;
  EXECUTE fn_sql;
END $$;

CREATE OR REPLACE FUNCTION recurring_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  role_name text;
  t tenants;
  exc recurring_exceptions;
  occ recurring_occurrences;
  sc service_contracts;
  new_job_id uuid;
  sched_start timestamptz;
  sched_end timestamptz;
  reason_text text;
  open_cnt integer;
  resolved_cnt integer;
  total_occ integer;
  matched_occ integer;
  by_reason jsonb;
BEGIN
  IF action NOT IN ('generate_missing_job', 'reconcile_summary') THEN
    RETURN recurring_api_slice2(action, tenant, actor, body);
  END IF;

  IF jsonb_typeof(body) IS DISTINCT FROM 'object' OR octet_length(body::text) > 100000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Object required';
  END IF;

  SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity';
  END IF;
  IF role_name NOT IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER', 'CUSTOMER_SERVICE_REP', 'CSR') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Staff required';
  END IF;

  SELECT * INTO t FROM tenants WHERE id = tenant FOR SHARE;
  IF NOT t.recurring_enabled THEN
    RAISE EXCEPTION USING ERRCODE = 'P0503', MESSAGE = 'Recurring exception queue is not enabled';
  END IF;

  IF action = 'reconcile_summary' THEN
    SELECT
      COUNT(*) FILTER (WHERE state = 'open')::integer,
      COUNT(*) FILTER (WHERE state = 'resolved')::integer
    INTO open_cnt, resolved_cnt
    FROM recurring_exceptions
    WHERE tenant_id = tenant;

    SELECT
      COUNT(*)::integer,
      COUNT(*) FILTER (WHERE observed_job_id IS NOT NULL)::integer
    INTO total_occ, matched_occ
    FROM recurring_occurrences
    WHERE tenant_id = tenant;

    SELECT COALESCE(jsonb_object_agg(reason, cnt), '{}'::jsonb)
    INTO by_reason
    FROM (
      SELECT reason, COUNT(*)::integer AS cnt
      FROM recurring_exceptions
      WHERE tenant_id = tenant AND state = 'open'
      GROUP BY reason
    ) grouped;

    RETURN jsonb_build_object(
      'open_exceptions', open_cnt,
      'resolved_exceptions', resolved_cnt,
      'total_occurrences', total_occ,
      'matched_occurrences', matched_occ,
      'unmatched_occurrences', GREATEST(total_occ - matched_occ, 0),
      'open_by_reason', by_reason
    );
  END IF;

  -- generate_missing_job
  IF NOT (body ? 'id') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Exception id is required';
  END IF;

  SELECT * INTO exc FROM recurring_exceptions WHERE id = (body->>'id')::uuid AND tenant_id = tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Recurring exception not found';
  END IF;
  IF exc.state <> 'open' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Recurring exception is already resolved';
  END IF;

  SELECT * INTO sc FROM service_contracts WHERE id = exc.contract_id AND tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Service contract not found';
  END IF;

  IF exc.occurrence_id IS NOT NULL THEN
    SELECT * INTO occ FROM recurring_occurrences WHERE id = exc.occurrence_id AND tenant_id = tenant FOR UPDATE;
  END IF;

  IF body ? 'scheduled_start' AND NULLIF(btrim(body->>'scheduled_start'), '') IS NOT NULL THEN
    sched_start := (body->>'scheduled_start')::timestamptz;
  ELSIF occ.id IS NOT NULL THEN
    sched_start := (occ.nominal_date::text || ' 09:00:00')::timestamp AT TIME ZONE COALESCE(occ.timezone, t.recurring_timezone, 'UTC');
  ELSE
    sched_start := now() + interval '1 day';
  END IF;
  sched_end := sched_start + interval '2 hours';

  INSERT INTO jobs(tenant_id, customer_id, property_id, status, scheduled_start, scheduled_end)
  VALUES (tenant, sc.customer_id, sc.property_id, 'draft', sched_start, sched_end)
  RETURNING id INTO new_job_id;

  IF occ.id IS NOT NULL THEN
    UPDATE recurring_occurrences
    SET observed_job_id = new_job_id,
        match_state = 'recovered_generated',
        evidence = occ.evidence || jsonb_build_object('recovered_job_id', new_job_id, 'recovered_by', actor)
    WHERE id = occ.id;
  END IF;

  reason_text := COALESCE(NULLIF(btrim(body->>'reason'), ''), 'Generated missing recurring job ' || new_job_id::text);
  UPDATE recurring_exceptions
  SET state = 'resolved',
      evidence = exc.evidence || jsonb_build_object(
        'recovered_job_id', new_job_id,
        'recovered_by', actor,
        'recovery_reason', reason_text,
        'recovered_at', now()
      ),
      last_detected_at = now()
  WHERE id = exc.id
  RETURNING * INTO exc;

  INSERT INTO audit_logs(tenant_id, actor_id, actor_role, action, entity_type, entity_id, new_values)
  VALUES (
    tenant, actor, role_name, 'recurring_generate_missing_job', 'recurring_exception', exc.id,
    jsonb_build_object('generated_job_id', new_job_id, 'contract_id', sc.id, 'reason', reason_text)
  );

  RETURN jsonb_build_object(
    'exception_id', exc.id,
    'contract_id', sc.id,
    'state', exc.state,
    'generated_job_id', new_job_id,
    'scheduled_start', sched_start,
    'nominal_date', occ.nominal_date
  );
END $$;
