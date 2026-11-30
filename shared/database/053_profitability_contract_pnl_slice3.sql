-- Wave 64: Enterprise Slice 3 — Profitability Net-Margin & Contract-Level P&L Analytics
-- Extends canonical profitability_api with:
--   - contract_pnl: computes per-contract and tenant-wide revenue, known/estimated costs,
--     category breakdown, net margin dollars, and net margin percentage.

DO $$
DECLARE
  fn_sql text;
BEGIN
  SELECT replace(
    replace(
      pg_get_functiondef('profitability_api(text,uuid,uuid,jsonb)'::regprocedure),
      'FUNCTION public.profitability_api(',
      'FUNCTION public.profitability_api_slice2('
    ),
    'profitability_api.action',
    'profitability_api_slice2.action'
  ) INTO fn_sql;
  EXECUTE fn_sql;
END $$;

CREATE OR REPLACE FUNCTION profitability_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  role_name text;
  t tenants;
  filter_contract uuid;
  contracts_json jsonb;
  tot_rev numeric(20, 2);
  tot_cost numeric(20, 2);
  tot_margin numeric(20, 2);
  tot_margin_pct numeric(10, 2);
BEGIN
  IF action <> 'contract_pnl' THEN
    RETURN profitability_api_slice2(action, tenant, actor, body);
  END IF;

  IF jsonb_typeof(body) IS DISTINCT FROM 'object' OR octet_length(body::text) > 100000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Object required';
  END IF;

  SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity';
  END IF;
  IF role_name NOT IN ('SUPER_ADMIN', 'MANAGER') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Manager access required';
  END IF;

  SELECT * INTO t FROM tenants WHERE id = tenant FOR SHARE;
  IF NOT t.profitability_enabled THEN
    RAISE EXCEPTION USING ERRCODE = 'P0503', MESSAGE = 'Cost review disabled';
  END IF;

  IF body ? 'id' AND NULLIF(btrim(body->>'id'), '') IS NOT NULL THEN
    filter_contract := (body->>'id')::uuid;
    IF NOT EXISTS (SELECT 1 FROM service_contracts WHERE id = filter_contract AND tenant_id = tenant) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Service contract not found';
    END IF;
  END IF;

  WITH latest_costs AS (
    SELECT DISTINCT ON (job_id, category)
      job_id, contract_id, category, status, amount
    FROM job_cost_entries
    WHERE tenant_id = tenant
    ORDER BY job_id, category, revision DESC
  ),
  contract_metrics AS (
    SELECT
      sc.id AS contract_id,
      sc.customer_id,
      sc.property_id,
      sc.cadence::text AS cadence,
      sc.status::text AS status,
      COALESCE(sc.recurring_amount, 0)::numeric(20, 2) AS recurring_amount,
      COALESCE((
        SELECT SUM(inv.total_amount)
        FROM invoices inv
        JOIN jobs j ON j.id = inv.job_id
        WHERE j.tenant_id = tenant
          AND j.customer_id = sc.customer_id
          AND j.property_id = sc.property_id
      ), 0)::numeric(20, 2) AS revenue,
      COALESCE((
        SELECT SUM(lc.amount) FILTER (WHERE lc.status IN ('actual', 'zero'))
        FROM latest_costs lc
        JOIN jobs j ON j.id = lc.job_id
        WHERE j.tenant_id = tenant
          AND (lc.contract_id = sc.id OR (j.customer_id = sc.customer_id AND j.property_id = sc.property_id))
      ), 0)::numeric(20, 2) AS known_cost,
      COALESCE((
        SELECT SUM(lc.amount) FILTER (WHERE lc.status = 'estimated')
        FROM latest_costs lc
        JOIN jobs j ON j.id = lc.job_id
        WHERE j.tenant_id = tenant
          AND (lc.contract_id = sc.id OR (j.customer_id = sc.customer_id AND j.property_id = sc.property_id))
      ), 0)::numeric(20, 2) AS estimated_cost,
      (
        SELECT COUNT(*)::integer
        FROM jobs j
        WHERE j.tenant_id = tenant
          AND j.customer_id = sc.customer_id
          AND j.property_id = sc.property_id
      ) AS job_count
    FROM service_contracts sc
    WHERE sc.tenant_id = tenant
      AND (filter_contract IS NULL OR sc.id = filter_contract)
  ),
  enriched AS (
    SELECT
      cm.*,
      (cm.known_cost + cm.estimated_cost)::numeric(20, 2) AS total_cost,
      (cm.revenue - (cm.known_cost + cm.estimated_cost))::numeric(20, 2) AS net_margin,
      CASE
        WHEN cm.revenue > 0 THEN ROUND(((cm.revenue - (cm.known_cost + cm.estimated_cost)) / cm.revenue) * 100, 2)
        ELSE 0.00
      END AS net_margin_pct
    FROM contract_metrics cm
  )
  SELECT
    COALESCE(jsonb_agg(jsonb_build_object(
      'contract_id', e.contract_id,
      'customer_id', e.customer_id,
      'property_id', e.property_id,
      'cadence', e.cadence,
      'status', e.status,
      'recurring_amount', e.recurring_amount::text,
      'job_count', e.job_count,
      'revenue', e.revenue::text,
      'known_cost', e.known_cost::text,
      'estimated_cost', e.estimated_cost::text,
      'total_cost', e.total_cost::text,
      'net_margin', e.net_margin::text,
      'net_margin_pct', e.net_margin_pct
    ) ORDER BY e.net_margin DESC, e.contract_id), '[]'::jsonb),
    COALESCE(SUM(e.revenue), 0)::numeric(20, 2),
    COALESCE(SUM(e.total_cost), 0)::numeric(20, 2)
  INTO contracts_json, tot_rev, tot_cost
  FROM enriched e;

  tot_margin := (tot_rev - tot_cost)::numeric(20, 2);
  tot_margin_pct := CASE WHEN tot_rev > 0 THEN ROUND((tot_margin / tot_rev) * 100, 2) ELSE 0.00 END;

  RETURN jsonb_build_object(
    'currency', t.profitability_currency,
    'total_revenue', tot_rev::text,
    'total_cost', tot_cost::text,
    'net_margin', tot_margin::text,
    'net_margin_pct', tot_margin_pct,
    'contracts', contracts_json
  );
END $$;
