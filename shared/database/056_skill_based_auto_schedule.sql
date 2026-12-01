-- Wave 71: Phase 3 Skill-Based Technician Matching & Restriction Enforcement in job_api('auto_schedule')
-- Replaces pure round-robin assignment with required_skills containment (@>) and customer_technician_restrictions filtering.

DO $$
DECLARE
  fn_sql text;
BEGIN
  IF to_regprocedure('public.job_api_pre_skills(text,uuid,uuid,jsonb)') IS NOT NULL THEN
    RETURN;
  END IF;
  SELECT pg_get_functiondef('public.job_api(text,uuid,uuid,jsonb)'::regprocedure) INTO fn_sql;
  fn_sql := replace(
    replace(fn_sql, 'FUNCTION public.job_api(', 'FUNCTION public.job_api_pre_skills('),
    'job_api.action',
    'job_api_pre_skills.action'
  );
  EXECUTE fn_sql;
END $$;

CREATE OR REPLACE FUNCTION job_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  role_name text;
  staff boolean;
  j record;
  eligible_techs uuid[];
  chosen_tech uuid;
  idx integer := 0;
  out_arr jsonb := '[]'::jsonb;
  req_skills jsonb;
  has_req_skills boolean;
BEGIN
  IF action <> 'auto_schedule' THEN
    RETURN job_api_pre_skills(action, tenant, actor, body);
  END IF;

  IF jsonb_typeof(body) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Object required';
  END IF;

  SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity';
  END IF;

  staff := role_name IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER', 'CUSTOMER_SERVICE_REP', 'CSR');
  IF NOT staff THEN
    RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Staff dispatch required';
  END IF;

  FOR j IN
    SELECT id, customer_id, required_skills
    FROM jobs
    WHERE tenant_id = tenant
      AND status = 'draft'
      AND technician_id IS NULL
    ORDER BY scheduled_start NULLS LAST, id
  LOOP
    idx := idx + 1;
    req_skills := CASE
      WHEN jsonb_typeof(j.required_skills) = 'array' AND jsonb_array_length(j.required_skills) > 0
      THEN j.required_skills
      ELSE '[]'::jsonb
    END;
    has_req_skills := jsonb_array_length(req_skills) > 0;

    SELECT ARRAY_AGG(t.id ORDER BY t.id)
    INTO eligible_techs
    FROM technicians t
    JOIN users u ON u.id = t.user_id
    WHERE u.tenant_id = tenant
      AND t.status = 'available'
      AND NOT EXISTS (
        SELECT 1 FROM customer_technician_restrictions r
        WHERE r.customer_id = j.customer_id AND r.technician_id = t.id
      )
      AND (
        NOT has_req_skills
        OR (jsonb_typeof(t.skills) = 'array' AND t.skills @> req_skills)
      );

    IF eligible_techs IS NOT NULL AND array_length(eligible_techs, 1) > 0 THEN
      chosen_tech := eligible_techs[((idx - 1) % array_length(eligible_techs, 1)) + 1];
    ELSE
      chosen_tech := NULL;
    END IF;

    out_arr := out_arr || jsonb_build_array(
      jsonb_build_object(
        'jobId', j.id,
        'technicianId', chosen_tech,
        'estimatedDriveTimeMins', 15,
        'matchedSkills', chosen_tech IS NOT NULL
      )
    );
  END LOOP;

  RETURN out_arr;
END $$;
