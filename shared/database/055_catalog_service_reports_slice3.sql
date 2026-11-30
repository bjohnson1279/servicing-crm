-- Wave 66: Enterprise Slice 3 — Verified Product Catalog Service Reports & Chemical Application Integrity
-- Extends canonical catalog_api with:
--   - verified_service_reports table (tenant-scoped, linked to job + signature + chemical compliance checks)
--   - generate_service_report: cross-checks job chemical_application_logs against active verified catalog_versions,
--     flags unverified applications, binds job signature if present, and persists a draft report
--   - publish_service_report: transitions draft -> published (with optional strict verification gate)
--   - list_service_reports: lists tenant service reports (optionally filtered by job_id)

CREATE TABLE IF NOT EXISTS verified_service_reports (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  job_id uuid NOT NULL REFERENCES jobs(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  property_id uuid NOT NULL REFERENCES properties(id),
  status varchar(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'void')),
  verified_products jsonb NOT NULL DEFAULT '[]'::jsonb,
  chemical_applications jsonb NOT NULL DEFAULT '[]'::jsonb,
  unverified_warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  signature_id uuid REFERENCES job_signatures(id),
  generated_by uuid NOT NULL REFERENCES users(id),
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS verified_service_reports_tenant_job_idx
  ON verified_service_reports(tenant_id, job_id, created_at DESC);

DO $$
DECLARE
  fn_sql text;
BEGIN
  SELECT replace(
    replace(
      pg_get_functiondef('catalog_api(text,uuid,uuid,jsonb)'::regprocedure),
      'FUNCTION public.catalog_api(',
      'FUNCTION public.catalog_api_slice2('
    ),
    'catalog_api.action',
    'catalog_api_slice2.action'
  ) INTO fn_sql;
  EXECUTE fn_sql;
END $$;

CREATE OR REPLACE FUNCTION catalog_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  role_name text;
  is_staff boolean;
  enabled boolean;
  j jobs;
  sig_id uuid;
  rep verified_service_reports;
  apps_json jsonb;
  verified_json jsonb;
  warnings_json jsonb;
  reports_json jsonb;
  strict_mode boolean;
BEGIN
  IF action NOT IN ('generate_service_report', 'publish_service_report', 'list_service_reports') THEN
    RETURN catalog_api_slice2(action, tenant, actor, body);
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

  SELECT catalog_enabled INTO enabled FROM tenants WHERE id = tenant FOR SHARE;
  IF NOT enabled THEN
    RAISE EXCEPTION USING ERRCODE = 'P0503', MESSAGE = 'Product catalog is not enabled';
  END IF;

  IF action = 'list_service_reports' THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.created_at DESC, r.id), '[]'::jsonb)
    INTO reports_json
    FROM verified_service_reports r
    WHERE r.tenant_id = tenant
      AND (NOT (body ? 'job_id') OR r.job_id = (body->>'job_id')::uuid);
    RETURN jsonb_build_object('reports', reports_json);
  END IF;

  IF action = 'generate_service_report' THEN
    IF NOT (body ? 'job_id') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'job_id is required';
    END IF;
    SELECT * INTO j FROM jobs WHERE id = (body->>'job_id')::uuid AND tenant_id = tenant FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Job not found';
    END IF;

    SELECT id INTO sig_id
    FROM job_signatures
    WHERE job_id = j.id AND tenant_id = tenant
    ORDER BY captured_at DESC LIMIT 1;

    WITH job_chems AS (
      SELECT
        cal.id,
        cal.chemical_name,
        cal.epa_registration_no,
        cal.quantity_used,
        cal.unit,
        cal.inventory_item_id,
        cal.applied_at,
        (
          SELECT cp.id
          FROM catalog_products cp
          JOIN catalog_versions cv ON cv.product_id = cp.id AND cv.status = 'active'
          WHERE cp.tenant_id = tenant
            AND (
              (cal.inventory_item_id IS NOT NULL AND cv.data->>'inventory_item_id' = cal.inventory_item_id::text)
              OR LOWER(COALESCE(cv.data->>'trade_name', '')) = LOWER(cal.chemical_name)
              OR (cal.epa_registration_no IS NOT NULL AND cv.data->>'identifier_value' = cal.epa_registration_no)
            )
          LIMIT 1
        ) AS matched_product_id
      FROM chemical_application_logs cal
      WHERE cal.job_id = j.id
    )
    SELECT
      COALESCE(jsonb_agg(jsonb_build_object(
        'log_id', jc.id,
        'chemical_name', jc.chemical_name,
        'epa_registration_no', jc.epa_registration_no,
        'quantity_used', jc.quantity_used,
        'unit', jc.unit,
        'verified', (jc.matched_product_id IS NOT NULL),
        'catalog_product_id', jc.matched_product_id
      ) ORDER BY jc.applied_at, jc.id), '[]'::jsonb),
      COALESCE(jsonb_agg(DISTINCT jc.matched_product_id) FILTER (WHERE jc.matched_product_id IS NOT NULL), '[]'::jsonb),
      COALESCE(jsonb_agg(jsonb_build_object(
        'log_id', jc.id,
        'chemical_name', jc.chemical_name,
        'warning', 'Not matched to an active verified catalog product'
      )) FILTER (WHERE jc.matched_product_id IS NULL), '[]'::jsonb)
    INTO apps_json, verified_json, warnings_json
    FROM job_chems jc;

    INSERT INTO verified_service_reports(
      tenant_id, job_id, customer_id, property_id, status,
      verified_products, chemical_applications, unverified_warnings,
      signature_id, generated_by
    )
    VALUES (
      tenant, j.id, j.customer_id, j.property_id, 'draft',
      verified_json, apps_json, warnings_json,
      sig_id, actor
    )
    RETURNING * INTO rep;

    RETURN to_jsonb(rep);
  END IF;

  -- publish_service_report
  IF NOT is_staff THEN
    RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Office staff required to publish service reports';
  END IF;
  IF NOT (body ? 'id') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Service report id is required';
  END IF;

  SELECT * INTO rep FROM verified_service_reports WHERE id = (body->>'id')::uuid AND tenant_id = tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Service report not found';
  END IF;
  IF rep.status <> 'draft' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Only draft service reports can be published';
  END IF;

  strict_mode := COALESCE((body->>'strict')::boolean, false);
  IF strict_mode AND jsonb_array_length(rep.unverified_warnings) > 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Strict publish blocked: unverified chemical applications present';
  END IF;

  UPDATE verified_service_reports
  SET status = 'published',
      published_by = actor,
      published_at = now(),
      updated_at = now()
  WHERE id = rep.id
  RETURNING * INTO rep;

  INSERT INTO audit_logs(tenant_id, actor_id, actor_role, action, entity_type, entity_id, new_values)
  VALUES (
    tenant, actor, role_name, 'publish_service_report', 'verified_service_report', rep.id,
    jsonb_build_object('job_id', rep.job_id, 'warning_count', jsonb_array_length(rep.unverified_warnings))
  );

  RETURN to_jsonb(rep);
END $$;
