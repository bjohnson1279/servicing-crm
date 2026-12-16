-- 059_dynamic_pricing_engine.sql
-- Feature #28: Dynamic Pricing Engine (Distance, Pest Risk, Schedule Density & Margin Analytics)

CREATE TABLE IF NOT EXISTS pricing_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  service_type VARCHAR(100) NOT NULL,
  base_price NUMERIC(12, 2) NOT NULL DEFAULT 150.00,
  estimated_cost NUMERIC(12, 2) NOT NULL DEFAULT 75.00,
  free_distance_miles NUMERIC(8, 2) NOT NULL DEFAULT 10.00,
  distance_rate_per_mile NUMERIC(8, 2) NOT NULL DEFAULT 2.50,
  high_risk_surcharge_pct NUMERIC(5, 2) NOT NULL DEFAULT 15.00,
  high_density_surcharge_pct NUMERIC(5, 2) NOT NULL DEFAULT 20.00,
  max_surge_multiplier NUMERIC(5, 2) NOT NULL DEFAULT 1.50,
  min_margin_pct NUMERIC(5, 2) NOT NULL DEFAULT 25.00,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, service_type)
);

CREATE TABLE IF NOT EXISTS dynamic_pricing_evaluations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  property_id UUID REFERENCES properties(id) ON DELETE SET NULL,
  quote_id UUID REFERENCES quotes(id) ON DELETE SET NULL,
  service_type VARCHAR(100) NOT NULL,
  base_price NUMERIC(12, 2) NOT NULL,
  recommended_price NUMERIC(12, 2) NOT NULL,
  effective_multiplier NUMERIC(6, 4) NOT NULL,
  estimated_margin_pct NUMERIC(6, 2) NOT NULL,
  factors JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pricing_rules_tenant
  ON pricing_rules(tenant_id, is_active);
CREATE INDEX IF NOT EXISTS idx_pricing_rules_created_by
  ON pricing_rules(created_by);
CREATE INDEX IF NOT EXISTS idx_dynamic_pricing_evals_tenant
  ON dynamic_pricing_evaluations(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dynamic_pricing_evals_property
  ON dynamic_pricing_evaluations(property_id);
CREATE INDEX IF NOT EXISTS idx_dynamic_pricing_evals_quote
  ON dynamic_pricing_evaluations(quote_id);
CREATE INDEX IF NOT EXISTS idx_dynamic_pricing_evals_created_by
  ON dynamic_pricing_evaluations(created_by);

CREATE OR REPLACE FUNCTION pricing_api(
  p_action TEXT,
  p_tenant UUID,
  p_actor UUID,
  p_input JSONB DEFAULT '{}'::jsonb
) RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_role TEXT;
  v_in JSONB := COALESCE(p_input, '{}'::jsonb);
  v_service_type TEXT;
  v_rule RECORD;
  v_base NUMERIC(12, 2);
  v_est_cost NUMERIC(12, 2);
  v_distance NUMERIC(10, 2);
  v_free_miles NUMERIC(10, 2);
  v_mile_rate NUMERIC(10, 2);
  v_distance_adj NUMERIC(12, 2) := 0;
  v_pest_risk NUMERIC(6, 2) := 0;
  v_risk_pct NUMERIC(6, 2) := 0;
  v_risk_adj NUMERIC(12, 2) := 0;
  v_target_date DATE;
  v_jobs_on_day INT := 0;
  v_active_techs INT := 1;
  v_density_pct NUMERIC(6, 2) := 0;
  v_density_adj NUMERIC(12, 2) := 0;
  v_max_mult NUMERIC(6, 2) := 1.50;
  v_min_margin NUMERIC(6, 2) := 25.00;
  v_raw_total NUMERIC(12, 2);
  v_capped_total NUMERIC(12, 2);
  v_margin_floor NUMERIC(12, 2);
  v_recommended NUMERIC(12, 2);
  v_multiplier NUMERIC(6, 4);
  v_margin_pct NUMERIC(6, 2);
  v_factors JSONB;
  v_prop_id UUID;
  v_quote_id UUID;
  v_eval RECORD;
  v_row RECORD;
BEGIN
  SELECT role::text INTO v_role
  FROM users
  WHERE id = p_actor AND tenant_id = p_tenant;

  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized actor' USING ERRCODE = 'P0401';
  END IF;

  IF p_action = 'list_rules' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', r.id,
              'service_type', r.service_type,
              'base_price', r.base_price,
              'estimated_cost', r.estimated_cost,
              'free_distance_miles', r.free_distance_miles,
              'distance_rate_per_mile', r.distance_rate_per_mile,
              'high_risk_surcharge_pct', r.high_risk_surcharge_pct,
              'high_density_surcharge_pct', r.high_density_surcharge_pct,
              'max_surge_multiplier', r.max_surge_multiplier,
              'min_margin_pct', r.min_margin_pct,
              'is_active', r.is_active
            )
            ORDER BY r.service_type
          )
          FROM pricing_rules r
          WHERE r.tenant_id = p_tenant
            AND (COALESCE((v_in->>'include_inactive')::boolean, false) OR r.is_active = true)
        ),
        '[]'::jsonb
      )
    );
  END IF;

  IF p_action = 'upsert_rule' THEN
    IF v_role NOT IN ('SUPER_ADMIN', 'MANAGER') THEN
      RAISE EXCEPTION 'Insufficient permissions to manage pricing rules' USING ERRCODE = 'P0403';
    END IF;
    v_service_type := NULLIF(TRIM(COALESCE(v_in->>'service_type', '')), '');
    IF v_service_type IS NULL THEN
      RAISE EXCEPTION 'service_type is required' USING ERRCODE = 'P0400';
    END IF;

    INSERT INTO pricing_rules (
      tenant_id,
      service_type,
      base_price,
      estimated_cost,
      free_distance_miles,
      distance_rate_per_mile,
      high_risk_surcharge_pct,
      high_density_surcharge_pct,
      max_surge_multiplier,
      min_margin_pct,
      is_active,
      created_by
    ) VALUES (
      p_tenant,
      v_service_type,
      COALESCE((v_in->>'base_price')::numeric, 150.00),
      COALESCE((v_in->>'estimated_cost')::numeric, 75.00),
      COALESCE((v_in->>'free_distance_miles')::numeric, 10.00),
      COALESCE((v_in->>'distance_rate_per_mile')::numeric, 2.50),
      COALESCE((v_in->>'high_risk_surcharge_pct')::numeric, 15.00),
      COALESCE((v_in->>'high_density_surcharge_pct')::numeric, 20.00),
      COALESCE((v_in->>'max_surge_multiplier')::numeric, 1.50),
      COALESCE((v_in->>'min_margin_pct')::numeric, 25.00),
      COALESCE((v_in->>'is_active')::boolean, true),
      p_actor
    )
    ON CONFLICT (tenant_id, service_type) DO UPDATE SET
      base_price = EXCLUDED.base_price,
      estimated_cost = EXCLUDED.estimated_cost,
      free_distance_miles = EXCLUDED.free_distance_miles,
      distance_rate_per_mile = EXCLUDED.distance_rate_per_mile,
      high_risk_surcharge_pct = EXCLUDED.high_risk_surcharge_pct,
      high_density_surcharge_pct = EXCLUDED.high_density_surcharge_pct,
      max_surge_multiplier = EXCLUDED.max_surge_multiplier,
      min_margin_pct = EXCLUDED.min_margin_pct,
      is_active = EXCLUDED.is_active,
      updated_at = NOW()
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
      'id', v_row.id,
      'service_type', v_row.service_type,
      'base_price', v_row.base_price,
      'estimated_cost', v_row.estimated_cost,
      'free_distance_miles', v_row.free_distance_miles,
      'distance_rate_per_mile', v_row.distance_rate_per_mile,
      'high_risk_surcharge_pct', v_row.high_risk_surcharge_pct,
      'high_density_surcharge_pct', v_row.high_density_surcharge_pct,
      'max_surge_multiplier', v_row.max_surge_multiplier,
      'min_margin_pct', v_row.min_margin_pct,
      'is_active', v_row.is_active
    );
  END IF;

  IF p_action = 'recommend' THEN
    v_service_type := COALESCE(NULLIF(TRIM(v_in->>'service_type'), ''), 'GENERAL_PEST');
    v_prop_id := NULLIF(TRIM(COALESCE(v_in->>'property_id', '')), '')::uuid;
    v_quote_id := NULLIF(TRIM(COALESCE(v_in->>'quote_id', '')), '')::uuid;

    SELECT * INTO v_rule
    FROM pricing_rules
    WHERE tenant_id = p_tenant AND service_type = v_service_type AND is_active = true;

    v_base := COALESCE((v_in->>'base_price')::numeric, v_rule.base_price, 150.00);
    IF v_base <= 0 THEN
      RAISE EXCEPTION 'base_price must be positive' USING ERRCODE = 'P0400';
    END IF;
    v_est_cost := COALESCE((v_in->>'estimated_cost')::numeric, v_rule.estimated_cost, ROUND(v_base * 0.50, 2));
    v_free_miles := COALESCE(v_rule.free_distance_miles, 10.00);
    v_mile_rate := COALESCE(v_rule.distance_rate_per_mile, 2.50);
    v_max_mult := GREATEST(COALESCE(v_rule.max_surge_multiplier, 1.50), 1.00);
    v_min_margin := LEAST(GREATEST(COALESCE(v_rule.min_margin_pct, 25.00), 0.00), 90.00);

    -- 1. Travel distance adjustment
    v_distance := GREATEST(COALESCE((v_in->>'distance_miles')::numeric, 0), 0);
    IF v_distance > v_free_miles THEN
      v_distance_adj := ROUND((v_distance - v_free_miles) * v_mile_rate, 2);
    END IF;

    -- 2. Localized pest risk adjustment (explicit or from pest_risk_predictions)
    IF v_in->>'pest_risk_score' IS NOT NULL THEN
      v_pest_risk := LEAST(GREATEST((v_in->>'pest_risk_score')::numeric, 0), 100);
    ELSIF v_prop_id IS NOT NULL THEN
      SELECT COALESCE(overall_risk_score::numeric, 0) INTO v_pest_risk
      FROM pest_risk_predictions
      WHERE property_id = v_prop_id AND tenant_id = p_tenant
      ORDER BY created_at DESC
      LIMIT 1;
      v_pest_risk := COALESCE(v_pest_risk, 0);
    END IF;

    IF v_pest_risk >= 70 THEN
      v_risk_pct := COALESCE(v_rule.high_risk_surcharge_pct, 15.00);
      v_risk_adj := ROUND(v_base * (v_risk_pct / 100.0), 2);
    ELSIF v_pest_risk >= 40 THEN
      v_risk_pct := ROUND(COALESCE(v_rule.high_risk_surcharge_pct, 15.00) * 0.5, 2);
      v_risk_adj := ROUND(v_base * (v_risk_pct / 100.0), 2);
    END IF;

    -- 3. Schedule density adjustment
    v_target_date := COALESCE(NULLIF(TRIM(v_in->>'target_date'), '')::date, CURRENT_DATE);
    SELECT COUNT(*)::int INTO v_jobs_on_day
    FROM jobs
    WHERE tenant_id = p_tenant
      AND status <> 'cancelled'
      AND scheduled_start::date = v_target_date;

    SELECT GREATEST(COUNT(*)::int, 1) INTO v_active_techs
    FROM technicians t
    JOIN users u ON u.id = t.user_id
    WHERE u.tenant_id = p_tenant AND t.status <> 'off_duty';

    -- Assume 4 slots per technician per day
    v_density_pct := LEAST(ROUND((v_jobs_on_day::numeric / (v_active_techs * 4.0)) * 100.0, 2), 100.00);
    IF v_density_pct >= 75 THEN
      v_density_adj := ROUND(v_base * (COALESCE(v_rule.high_density_surcharge_pct, 20.00) / 100.0), 2);
    ELSIF v_density_pct >= 50 THEN
      v_density_adj := ROUND(v_base * (COALESCE(v_rule.high_density_surcharge_pct, 20.00) / 200.0), 2);
    END IF;

    v_raw_total := v_base + v_distance_adj + v_risk_adj + v_density_adj;
    v_capped_total := LEAST(v_raw_total, ROUND(v_base * v_max_mult, 2));
    v_margin_floor := ROUND(v_est_cost / (1.0 - (v_min_margin / 100.0)), 2);
    v_recommended := GREATEST(v_capped_total, v_margin_floor);
    v_multiplier := ROUND(v_recommended / v_base, 4);
    v_margin_pct := ROUND(((v_recommended - v_est_cost) / v_recommended) * 100.0, 2);

    v_factors := jsonb_build_object(
      'distance_miles', v_distance,
      'distance_adjustment', v_distance_adj,
      'pest_risk_score', v_pest_risk,
      'pest_risk_adjustment', v_risk_adj,
      'target_date', v_target_date,
      'schedule_density_pct', v_density_pct,
      'schedule_density_adjustment', v_density_adj,
      'estimated_cost', v_est_cost,
      'min_margin_pct', v_min_margin,
      'max_surge_multiplier', v_max_mult
    );

    INSERT INTO dynamic_pricing_evaluations (
      tenant_id,
      property_id,
      quote_id,
      service_type,
      base_price,
      recommended_price,
      effective_multiplier,
      estimated_margin_pct,
      factors,
      created_by
    ) VALUES (
      p_tenant,
      v_prop_id,
      v_quote_id,
      v_service_type,
      v_base,
      v_recommended,
      v_multiplier,
      v_margin_pct,
      v_factors,
      p_actor
    )
    RETURNING * INTO v_eval;

    RETURN jsonb_build_object(
      'id', v_eval.id,
      'service_type', v_eval.service_type,
      'base_price', v_eval.base_price,
      'recommended_price', v_eval.recommended_price,
      'effective_multiplier', v_eval.effective_multiplier,
      'estimated_margin_pct', v_eval.estimated_margin_pct,
      'factors', v_eval.factors,
      'created_at', v_eval.created_at
    );
  END IF;

  IF p_action = 'margin_analytics' THEN
    RETURN (
      SELECT jsonb_build_object(
        'total_evaluations', COUNT(*)::int,
        'avg_base_price', COALESCE(ROUND(AVG(base_price), 2), 0),
        'avg_recommended_price', COALESCE(ROUND(AVG(recommended_price), 2), 0),
        'avg_multiplier', COALESCE(ROUND(AVG(effective_multiplier), 4), 1),
        'avg_margin_pct', COALESCE(ROUND(AVG(estimated_margin_pct), 2), 0)
      )
      FROM dynamic_pricing_evaluations
      WHERE tenant_id = p_tenant
    );
  END IF;

  RAISE EXCEPTION 'Unknown pricing action: %', p_action USING ERRCODE = 'P0400';
END;
$$;
