-- Wave 65: Enterprise Slice 3 — Commercial Multi-Site Transfers & Consolidated Billing Statement
-- Extends canonical commercial_api with:
--   - transfer_site: atomically archives site membership on source account and creates active membership on target account (preserving immutable history)
--   - billing_statement: consolidated multi-site invoiced/paid/outstanding rollup per commercial account

DO $$
DECLARE
  fn_sql text;
BEGIN
  SELECT replace(
    replace(
      pg_get_functiondef('commercial_api(text,uuid,uuid,jsonb)'::regprocedure),
      'FUNCTION public.commercial_api(',
      'FUNCTION public.commercial_api_slice2('
    ),
    'commercial_api.action',
    'commercial_api_slice2.action'
  ) INTO fn_sql;
  EXECUTE fn_sql;
END $$;

CREATE OR REPLACE FUNCTION commercial_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  role_name text;
  enabled boolean;
  src_acct commercial_accounts;
  tgt_acct commercial_accounts;
  src_site commercial_sites;
  new_site commercial_sites;
  target_code text;
  reason_text text;
  sites_json jsonb;
  tot_inv numeric(20, 2);
  tot_paid numeric(20, 2);
  tot_out numeric(20, 2);
  inv_cnt integer;
BEGIN
  IF action NOT IN ('transfer_site', 'billing_statement') THEN
    RETURN commercial_api_slice2(action, tenant, actor, body);
  END IF;

  IF jsonb_typeof(body) IS DISTINCT FROM 'object' OR octet_length(body::text) > 100000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Object required';
  END IF;

  SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity';
  END IF;
  IF role_name NOT IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER', 'CUSTOMER_SERVICE_REP', 'CSR') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Staff access required';
  END IF;

  SELECT commercial_accounts_enabled INTO enabled FROM tenants WHERE id = tenant FOR SHARE;
  IF NOT enabled THEN
    RAISE EXCEPTION USING ERRCODE = 'P0503', MESSAGE = 'Commercial accounts disabled';
  END IF;

  IF NOT (body ? 'id') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Account id is required';
  END IF;
  SELECT * INTO src_acct FROM commercial_accounts WHERE id = (body->>'id')::uuid AND tenant_id = tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Commercial account not found';
  END IF;

  IF action = 'billing_statement' THEN
    WITH site_billing AS (
      SELECT
        cs.id AS site_id,
        cs.code AS site_code,
        cs.name AS site_name,
        cs.property_id,
        COUNT(inv.id)::integer AS invoice_count,
        COALESCE(SUM(inv.total_amount), 0)::numeric(20, 2) AS total_invoiced,
        COALESCE(SUM(inv.total_amount) FILTER (WHERE inv.status::text = 'paid'), 0)::numeric(20, 2) AS total_paid,
        COALESCE(SUM(inv.total_amount) FILTER (WHERE inv.status::text <> 'paid'), 0)::numeric(20, 2) AS total_outstanding
      FROM commercial_sites cs
      LEFT JOIN jobs j ON j.tenant_id = tenant AND j.property_id = cs.property_id
      LEFT JOIN invoices inv ON inv.job_id = j.id
      WHERE cs.tenant_id = tenant AND cs.account_id = src_acct.id AND cs.state = 'active'
      GROUP BY cs.id, cs.code, cs.name, cs.property_id
    )
    SELECT
      COALESCE(jsonb_agg(jsonb_build_object(
        'site_id', sb.site_id,
        'site_code', sb.site_code,
        'site_name', sb.site_name,
        'property_id', sb.property_id,
        'invoice_count', sb.invoice_count,
        'total_invoiced', sb.total_invoiced::text,
        'total_paid', sb.total_paid::text,
        'total_outstanding', sb.total_outstanding::text
      ) ORDER BY sb.site_code, sb.site_id), '[]'::jsonb),
      COALESCE(SUM(sb.total_invoiced), 0)::numeric(20, 2),
      COALESCE(SUM(sb.total_paid), 0)::numeric(20, 2),
      COALESCE(SUM(sb.total_outstanding), 0)::numeric(20, 2),
      COALESCE(SUM(sb.invoice_count), 0)::integer
    INTO sites_json, tot_inv, tot_paid, tot_out, inv_cnt
    FROM site_billing sb;

    RETURN jsonb_build_object(
      'account_id', src_acct.id,
      'account_code', src_acct.code,
      'account_name', src_acct.name,
      'invoice_count', inv_cnt,
      'total_invoiced', tot_inv::text,
      'total_paid', tot_paid::text,
      'total_outstanding', tot_out::text,
      'sites', sites_json
    );
  END IF;

  -- transfer_site (Manager required)
  IF role_name NOT IN ('SUPER_ADMIN', 'MANAGER') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Manager required to transfer commercial sites';
  END IF;

  reason_text := btrim(COALESCE(body->>'reason', ''));
  IF NOT (body ? 'site_id') OR NOT (body ? 'target_account_id') OR length(reason_text) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'site_id, target_account_id, and reason are required';
  END IF;

  SELECT * INTO src_site
  FROM commercial_sites
  WHERE id = (body->>'site_id')::uuid AND account_id = src_acct.id AND tenant_id = tenant
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Source commercial site not found';
  END IF;
  IF src_site.state <> 'active' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Only active sites can be transferred';
  END IF;

  SELECT * INTO tgt_acct
  FROM commercial_accounts
  WHERE id = (body->>'target_account_id')::uuid AND tenant_id = tenant
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Target commercial account not found';
  END IF;
  IF tgt_acct.id = src_acct.id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Target account must differ from source account';
  END IF;
  IF tgt_acct.state <> 'active' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Target commercial account must be active';
  END IF;

  target_code := COALESCE(NULLIF(btrim(body->>'target_code'), ''), src_site.code);

  -- Archive source membership first to release commercial_active_property unique constraint
  UPDATE commercial_sites
  SET state = 'archived', version = version + 1, updated_at = now()
  WHERE id = src_site.id;

  INSERT INTO commercial_sites(tenant_id, account_id, code, name, property_id, customer_id, timezone, state)
  VALUES (tenant, tgt_acct.id, target_code, src_site.name, src_site.property_id, src_site.customer_id, src_site.timezone, 'active')
  RETURNING * INTO new_site;

  INSERT INTO commercial_events(tenant_id, account_id, site_id, actor_id, action, reason, details)
  VALUES (
    tenant, src_acct.id, src_site.id, actor, 'site_transferred_out', reason_text,
    jsonb_build_object('target_account_id', tgt_acct.id, 'target_site_id', new_site.id, 'property_id', src_site.property_id)
  );

  INSERT INTO commercial_events(tenant_id, account_id, site_id, actor_id, action, reason, details)
  VALUES (
    tenant, tgt_acct.id, new_site.id, actor, 'site_transferred_in', reason_text,
    jsonb_build_object('source_account_id', src_acct.id, 'source_site_id', src_site.id, 'property_id', src_site.property_id)
  );

  RETURN jsonb_build_object(
    'source_account_id', src_acct.id,
    'source_site_id', src_site.id,
    'target_account_id', tgt_acct.id,
    'target_site_id', new_site.id,
    'property_id', new_site.property_id,
    'code', new_site.code
  );
END $$;
