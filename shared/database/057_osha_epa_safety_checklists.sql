-- 057_osha_epa_safety_checklists.sql
-- Feature #27: OSHA/EPA Safety Checklists & PPE Photo Verification Gate

CREATE TABLE IF NOT EXISTS safety_checklists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name VARCHAR(255) NOT NULL,
  chemical_classification VARCHAR(100) NOT NULL DEFAULT 'GENERAL',
  required_ppe JSONB NOT NULL DEFAULT '[]'::jsonb,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  require_ppe_photo BOOLEAN NOT NULL DEFAULT true,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS job_safety_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  checklist_id UUID NOT NULL REFERENCES safety_checklists(id) ON DELETE RESTRICT,
  technician_id UUID REFERENCES users(id) ON DELETE SET NULL,
  responses JSONB NOT NULL DEFAULT '{}'::jsonb,
  ppe_photo_url TEXT,
  ppe_verified BOOLEAN NOT NULL DEFAULT false,
  passed BOOLEAN NOT NULL DEFAULT false,
  notes TEXT,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_safety_checklists_tenant_class
  ON safety_checklists(tenant_id, chemical_classification, is_active);
CREATE INDEX IF NOT EXISTS idx_safety_checklists_created_by
  ON safety_checklists(created_by);
CREATE INDEX IF NOT EXISTS idx_job_safety_logs_tenant_job
  ON job_safety_logs(tenant_id, job_id, verified_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_safety_logs_checklist_id
  ON job_safety_logs(checklist_id);
CREATE INDEX IF NOT EXISTS idx_job_safety_logs_technician_id
  ON job_safety_logs(technician_id);

CREATE OR REPLACE FUNCTION safety_api(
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
  v_checklist RECORD;
  v_job_id UUID;
  v_checklist_id UUID;
  v_ppe_url TEXT;
  v_responses JSONB;
  v_item JSONB;
  v_all_required_ok BOOLEAN := true;
  v_ppe_ok BOOLEAN := false;
  v_passed BOOLEAN := false;
  v_row RECORD;
  v_total_logs INT := 0;
  v_passed_logs INT := 0;
  v_ppe_logs INT := 0;
  v_active_checklists INT := 0;
  v_total_checklists INT := 0;
  v_limit INT := LEAST(GREATEST(COALESCE((v_in->>'limit')::int, 50), 1), 200);
BEGIN
  SELECT role::text INTO v_role
  FROM users
  WHERE id = p_actor AND tenant_id = p_tenant;

  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized actor' USING ERRCODE = 'P0401';
  END IF;

  IF p_action = 'list_checklists' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', c.id,
              'tenant_id', c.tenant_id,
              'name', c.name,
              'chemical_classification', c.chemical_classification,
              'required_ppe', c.required_ppe,
              'items', c.items,
              'require_ppe_photo', c.require_ppe_photo,
              'is_active', c.is_active,
              'created_at', c.created_at
            )
            ORDER BY c.created_at DESC
          )
          FROM safety_checklists c
          WHERE c.tenant_id = p_tenant
            AND (v_in->>'chemical_classification' IS NULL OR c.chemical_classification = v_in->>'chemical_classification')
            AND (COALESCE((v_in->>'include_inactive')::boolean, false) OR c.is_active = true)
        ),
        '[]'::jsonb
      )
    );
  END IF;

  IF p_action = 'create_checklist' THEN
    IF v_role NOT IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER') THEN
      RAISE EXCEPTION 'Insufficient permissions to manage safety checklists' USING ERRCODE = 'P0403';
    END IF;
    IF NULLIF(TRIM(COALESCE(v_in->>'name', '')), '') IS NULL THEN
      RAISE EXCEPTION 'Checklist name is required' USING ERRCODE = 'P0400';
    END IF;

    INSERT INTO safety_checklists (
      tenant_id,
      name,
      chemical_classification,
      required_ppe,
      items,
      require_ppe_photo,
      created_by
    ) VALUES (
      p_tenant,
      TRIM(v_in->>'name'),
      COALESCE(NULLIF(TRIM(v_in->>'chemical_classification'), ''), 'GENERAL'),
      COALESCE(v_in->'required_ppe', '[]'::jsonb),
      COALESCE(v_in->'items', '[]'::jsonb),
      COALESCE((v_in->>'require_ppe_photo')::boolean, true),
      p_actor
    )
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
      'id', v_row.id,
      'tenant_id', v_row.tenant_id,
      'name', v_row.name,
      'chemical_classification', v_row.chemical_classification,
      'required_ppe', v_row.required_ppe,
      'items', v_row.items,
      'require_ppe_photo', v_row.require_ppe_photo,
      'is_active', v_row.is_active,
      'created_at', v_row.created_at
    );
  END IF;

  IF p_action = 'retire_checklist' THEN
    IF v_role NOT IN ('SUPER_ADMIN', 'MANAGER') THEN
      RAISE EXCEPTION 'Insufficient permissions to retire safety checklist' USING ERRCODE = 'P0403';
    END IF;
    v_checklist_id := (v_in->>'id')::uuid;
    UPDATE safety_checklists
    SET is_active = false, updated_at = NOW()
    WHERE id = v_checklist_id AND tenant_id = p_tenant
    RETURNING * INTO v_row;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Safety checklist not found' USING ERRCODE = 'P0404';
    END IF;

    RETURN jsonb_build_object('id', v_row.id, 'is_active', v_row.is_active);
  END IF;

  IF p_action IN ('submit_log', 'verify') THEN
    v_job_id := COALESCE((v_in->>'job_id')::uuid, (v_in->>'id')::uuid);
    v_checklist_id := (v_in->>'checklist_id')::uuid;

    IF v_job_id IS NULL OR v_checklist_id IS NULL THEN
      RAISE EXCEPTION 'job_id and checklist_id are required' USING ERRCODE = 'P0400';
    END IF;

    PERFORM 1 FROM jobs WHERE id = v_job_id AND tenant_id = p_tenant;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Job not found' USING ERRCODE = 'P0404';
    END IF;

    SELECT * INTO v_checklist
    FROM safety_checklists
    WHERE id = v_checklist_id AND tenant_id = p_tenant AND is_active = true;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Active safety checklist not found' USING ERRCODE = 'P0404';
    END IF;

    v_ppe_url := NULLIF(TRIM(COALESCE(v_in->>'ppe_photo_url', '')), '');
    v_ppe_ok := (v_ppe_url IS NOT NULL) OR (NOT v_checklist.require_ppe_photo);
    IF v_checklist.require_ppe_photo AND v_ppe_url IS NULL THEN
      RAISE EXCEPTION 'PPE photo verification is required for this safety checklist' USING ERRCODE = 'P0400';
    END IF;

    v_responses := COALESCE(v_in->'responses', '{}'::jsonb);
    IF jsonb_typeof(v_checklist.items) = 'array' THEN
      FOR v_item IN SELECT value FROM jsonb_array_elements(v_checklist.items)
      LOOP
        IF COALESCE((v_item->>'required')::boolean, true) THEN
          IF COALESCE((v_responses->>(v_item->>'key'))::boolean, false) IS NOT TRUE THEN
            v_all_required_ok := false;
          END IF;
        END IF;
      END LOOP;
    END IF;

    v_passed := v_ppe_ok AND v_all_required_ok;

    INSERT INTO job_safety_logs (
      tenant_id,
      job_id,
      checklist_id,
      technician_id,
      responses,
      ppe_photo_url,
      ppe_verified,
      passed,
      notes
    ) VALUES (
      p_tenant,
      v_job_id,
      v_checklist_id,
      p_actor,
      v_responses,
      v_ppe_url,
      v_ppe_ok,
      v_passed,
      v_in->>'notes'
    )
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
      'id', v_row.id,
      'tenant_id', v_row.tenant_id,
      'job_id', v_row.job_id,
      'checklist_id', v_row.checklist_id,
      'technician_id', v_row.technician_id,
      'responses', v_row.responses,
      'ppe_photo_url', v_row.ppe_photo_url,
      'ppe_verified', v_row.ppe_verified,
      'passed', v_row.passed,
      'notes', v_row.notes,
      'verified_at', v_row.verified_at
    );
  END IF;

  IF p_action = 'list_logs' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', l.id,
              'job_id', l.job_id,
              'checklist_id', l.checklist_id,
              'checklist_name', c.name,
              'chemical_classification', c.chemical_classification,
              'technician_id', l.technician_id,
              'responses', l.responses,
              'ppe_photo_url', l.ppe_photo_url,
              'ppe_verified', l.ppe_verified,
              'passed', l.passed,
              'notes', l.notes,
              'verified_at', l.verified_at
            )
            ORDER BY l.verified_at DESC
          )
          FROM (
            SELECT * FROM job_safety_logs
            WHERE tenant_id = p_tenant
              AND (v_in->>'job_id' IS NULL OR job_id = (v_in->>'job_id')::uuid)
              AND (v_in->>'passed' IS NULL OR passed = (v_in->>'passed')::boolean)
            ORDER BY verified_at DESC
            LIMIT v_limit
          ) l
          JOIN safety_checklists c ON c.id = l.checklist_id
        ),
        '[]'::jsonb
      )
    );
  END IF;

  IF p_action = 'job_gate' THEN
    v_job_id := COALESCE((v_in->>'job_id')::uuid, (v_in->>'id')::uuid);
    IF v_job_id IS NULL THEN
      RAISE EXCEPTION 'job_id is required' USING ERRCODE = 'P0400';
    END IF;
    PERFORM 1 FROM jobs WHERE id = v_job_id AND tenant_id = p_tenant;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Job not found' USING ERRCODE = 'P0404';
    END IF;

    SELECT COUNT(*)::int INTO v_active_checklists
    FROM safety_checklists
    WHERE tenant_id = p_tenant
      AND is_active = true
      AND (v_in->>'chemical_classification' IS NULL OR chemical_classification = v_in->>'chemical_classification');

    SELECT COUNT(*)::int INTO v_passed_logs
    FROM job_safety_logs l
    JOIN safety_checklists c ON c.id = l.checklist_id
    WHERE l.tenant_id = p_tenant
      AND l.job_id = v_job_id
      AND l.passed = true
      AND l.ppe_verified = true
      AND (v_in->>'chemical_classification' IS NULL OR c.chemical_classification = v_in->>'chemical_classification');

    RETURN jsonb_build_object(
      'job_id', v_job_id,
      'required_checklists_count', v_active_checklists,
      'passed_logs_count', v_passed_logs,
      'ready_for_in_progress', (v_active_checklists = 0 OR v_passed_logs > 0)
    );
  END IF;

  IF p_action = 'compliance_dashboard' THEN
    SELECT COUNT(*)::int, COUNT(*) FILTER (WHERE is_active)::int
    INTO v_total_checklists, v_active_checklists
    FROM safety_checklists
    WHERE tenant_id = p_tenant;

    SELECT
      COUNT(*)::int,
      COUNT(*) FILTER (WHERE passed)::int,
      COUNT(*) FILTER (WHERE ppe_verified)::int
    INTO v_total_logs, v_passed_logs, v_ppe_logs
    FROM job_safety_logs
    WHERE tenant_id = p_tenant;

    RETURN jsonb_build_object(
      'total_checklists', v_total_checklists,
      'active_checklists', v_active_checklists,
      'total_logs', v_total_logs,
      'passed_logs', v_passed_logs,
      'failed_logs', GREATEST(v_total_logs - v_passed_logs, 0),
      'ppe_verified_logs', v_ppe_logs,
      'compliance_rate_pct', CASE WHEN v_total_logs > 0 THEN ROUND((v_passed_logs::numeric / v_total_logs::numeric) * 100, 2) ELSE 100 END
    );
  END IF;

  RAISE EXCEPTION 'Unknown safety action: %', p_action USING ERRCODE = 'P0400';
END;
$$;
