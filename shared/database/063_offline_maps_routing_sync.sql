-- 063_offline_maps_routing_sync.sql
-- Feature #26: Offline Vector Maps, Pre-Calculated Route Bundles & Background Sync Queue

CREATE TABLE IF NOT EXISTS offline_map_packs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  region_code VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  bounds JSONB NOT NULL DEFAULT '{}'::jsonb,
  min_zoom INT NOT NULL DEFAULT 8,
  max_zoom INT NOT NULL DEFAULT 16,
  tile_manifest_url TEXT NOT NULL,
  version VARCHAR(40) NOT NULL DEFAULT '1.0.0',
  checksum VARCHAR(128),
  size_bytes BIGINT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, region_code)
);

CREATE TABLE IF NOT EXISTS offline_route_bundles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  technician_id UUID NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
  route_date DATE NOT NULL,
  stops JSONB NOT NULL DEFAULT '[]'::jsonb,
  polyline TEXT,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, technician_id, route_date)
);

CREATE TABLE IF NOT EXISTS offline_sync_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_event_id VARCHAR(128) NOT NULL,
  job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  event_type VARCHAR(64) NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  client_timestamp TIMESTAMPTZ,
  applied_status VARCHAR(40) NOT NULL DEFAULT 'applied',
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, client_event_id)
);

CREATE INDEX IF NOT EXISTS idx_offline_map_packs_tenant ON offline_map_packs(tenant_id, is_active);
CREATE INDEX IF NOT EXISTS idx_offline_route_bundles_tech_date ON offline_route_bundles(tenant_id, technician_id, route_date DESC);
CREATE INDEX IF NOT EXISTS idx_offline_sync_events_tenant_job ON offline_sync_events(tenant_id, job_id, synced_at DESC);
CREATE INDEX IF NOT EXISTS idx_offline_sync_events_actor ON offline_sync_events(actor_user_id);

CREATE OR REPLACE FUNCTION offline_sync_api(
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
  v_pack RECORD;
  v_bundle RECORD;
  v_tech_id UUID;
  v_route_date DATE;
  v_stops JSONB;
  v_ev JSONB;
  v_client_id TEXT;
  v_job_id UUID;
  v_new_status TEXT;
  v_results JSONB := '[]'::jsonb;
  v_applied_count INT := 0;
  v_deduped_count INT := 0;
BEGIN
  SELECT role::text INTO v_role FROM users WHERE id = p_actor AND tenant_id = p_tenant;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized actor' USING ERRCODE = 'P0401';
  END IF;

  IF p_action = 'list_map_packs' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', p.id, 'region_code', p.region_code, 'name', p.name, 'bounds', p.bounds,
              'min_zoom', p.min_zoom, 'max_zoom', p.max_zoom, 'tile_manifest_url', p.tile_manifest_url,
              'version', p.version, 'checksum', p.checksum, 'size_bytes', p.size_bytes
            )
            ORDER BY p.region_code
          )
          FROM offline_map_packs p
          WHERE p.tenant_id = p_tenant AND p.is_active = true
        ),
        '[]'::jsonb
      )
    );
  END IF;

  IF p_action = 'upsert_map_pack' THEN
    IF v_role NOT IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER') THEN
      RAISE EXCEPTION 'Insufficient permissions to manage offline map packs' USING ERRCODE = 'P0403';
    END IF;
    IF NULLIF(TRIM(COALESCE(v_in->>'region_code', '')), '') IS NULL OR NULLIF(TRIM(COALESCE(v_in->>'tile_manifest_url', '')), '') IS NULL THEN
      RAISE EXCEPTION 'region_code and tile_manifest_url are required' USING ERRCODE = 'P0400';
    END IF;

    INSERT INTO offline_map_packs (
      tenant_id, region_code, name, bounds, min_zoom, max_zoom, tile_manifest_url, version, checksum, size_bytes
    ) VALUES (
      p_tenant,
      TRIM(v_in->>'region_code'),
      COALESCE(NULLIF(TRIM(v_in->>'name'), ''), TRIM(v_in->>'region_code')),
      COALESCE(v_in->'bounds', '{}'::jsonb),
      COALESCE((v_in->>'min_zoom')::int, 8),
      COALESCE((v_in->>'max_zoom')::int, 16),
      TRIM(v_in->>'tile_manifest_url'),
      COALESCE(NULLIF(TRIM(v_in->>'version'), ''), '1.0.0'),
      NULLIF(TRIM(COALESCE(v_in->>'checksum', '')), ''),
      COALESCE((v_in->>'size_bytes')::bigint, 0)
    )
    ON CONFLICT (tenant_id, region_code) DO UPDATE SET
      name = EXCLUDED.name,
      bounds = EXCLUDED.bounds,
      min_zoom = EXCLUDED.min_zoom,
      max_zoom = EXCLUDED.max_zoom,
      tile_manifest_url = EXCLUDED.tile_manifest_url,
      version = EXCLUDED.version,
      checksum = EXCLUDED.checksum,
      size_bytes = EXCLUDED.size_bytes,
      updated_at = NOW()
    RETURNING * INTO v_pack;

    RETURN jsonb_build_object(
      'id', v_pack.id, 'region_code', v_pack.region_code, 'name', v_pack.name,
      'tile_manifest_url', v_pack.tile_manifest_url, 'version', v_pack.version
    );
  END IF;

  IF p_action = 'prepare_route_bundle' THEN
    v_tech_id := COALESCE(
      NULLIF(TRIM(COALESCE(v_in->>'technician_id', '')), '')::uuid,
      (SELECT id FROM technicians WHERE user_id = p_actor LIMIT 1)
    );
    IF v_tech_id IS NULL THEN
      RAISE EXCEPTION 'technician_id is required' USING ERRCODE = 'P0400';
    END IF;
    v_route_date := COALESCE(NULLIF(TRIM(v_in->>'route_date'), '')::date, CURRENT_DATE);

    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'job_id', j.id,
          'customer_id', j.customer_id,
          'property_id', j.property_id,
          'status', j.status,
          'scheduled_start', j.scheduled_start,
          'scheduled_end', j.scheduled_end
        )
        ORDER BY j.scheduled_start ASC NULLS LAST
      ),
      '[]'::jsonb
    ) INTO v_stops
    FROM jobs j
    WHERE j.tenant_id = p_tenant
      AND j.technician_id = v_tech_id
      AND j.status <> 'cancelled'
      AND (j.scheduled_start IS NULL OR j.scheduled_start::date = v_route_date);

    INSERT INTO offline_route_bundles (tenant_id, technician_id, route_date, stops, polyline, generated_at)
    VALUES (p_tenant, v_tech_id, v_route_date, v_stops, v_in->>'polyline', NOW())
    ON CONFLICT (tenant_id, technician_id, route_date) DO UPDATE SET
      stops = EXCLUDED.stops,
      polyline = COALESCE(EXCLUDED.polyline, offline_route_bundles.polyline),
      generated_at = NOW()
    RETURNING * INTO v_bundle;

    RETURN jsonb_build_object(
      'id', v_bundle.id,
      'technician_id', v_bundle.technician_id,
      'route_date', v_bundle.route_date,
      'stops', v_bundle.stops,
      'generated_at', v_bundle.generated_at
    );
  END IF;

  IF p_action = 'get_route_bundle' THEN
    v_tech_id := COALESCE(
      NULLIF(TRIM(COALESCE(v_in->>'technician_id', '')), '')::uuid,
      (SELECT id FROM technicians WHERE user_id = p_actor LIMIT 1)
    );
    v_route_date := COALESCE(NULLIF(TRIM(v_in->>'route_date'), '')::date, CURRENT_DATE);

    SELECT * INTO v_bundle
    FROM offline_route_bundles
    WHERE tenant_id = p_tenant AND technician_id = v_tech_id AND route_date = v_route_date;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('technician_id', v_tech_id, 'route_date', v_route_date, 'stops', '[]'::jsonb);
    END IF;

    RETURN jsonb_build_object(
      'id', v_bundle.id,
      'technician_id', v_bundle.technician_id,
      'route_date', v_bundle.route_date,
      'stops', v_bundle.stops,
      'polyline', v_bundle.polyline,
      'generated_at', v_bundle.generated_at
    );
  END IF;

  IF p_action = 'sync_events' THEN
    IF jsonb_typeof(v_in->'events') <> 'array' THEN
      RAISE EXCEPTION 'events array is required' USING ERRCODE = 'P0400';
    END IF;

    FOR v_ev IN SELECT value FROM jsonb_array_elements(v_in->'events')
    LOOP
      v_client_id := NULLIF(TRIM(COALESCE(v_ev->>'client_event_id', '')), '');
      v_job_id := NULLIF(TRIM(COALESCE(v_ev->>'job_id', '')), '')::uuid;
      IF v_client_id IS NULL OR v_job_id IS NULL THEN
        RAISE EXCEPTION 'Each sync event requires client_event_id and job_id' USING ERRCODE = 'P0400';
      END IF;

      PERFORM 1 FROM offline_sync_events WHERE tenant_id = p_tenant AND client_event_id = v_client_id;
      IF FOUND THEN
        v_deduped_count := v_deduped_count + 1;
        v_results := v_results || jsonb_build_object('client_event_id', v_client_id, 'status', 'duplicate_ignored');
        CONTINUE;
      END IF;

      PERFORM 1 FROM jobs WHERE id = v_job_id AND tenant_id = p_tenant;
      IF NOT FOUND THEN
        v_results := v_results || jsonb_build_object('client_event_id', v_client_id, 'status', 'job_not_found');
        CONTINUE;
      END IF;

      v_new_status := NULLIF(TRIM(COALESCE(v_ev->'payload'->>'status', '')), '');
      IF v_ev->>'event_type' = 'job_status_update' AND v_new_status IN ('scheduled', 'in_progress', 'completed', 'cancelled') THEN
        UPDATE jobs SET status = v_new_status::job_status, updated_at = NOW() WHERE id = v_job_id AND tenant_id = p_tenant;
      END IF;

      INSERT INTO offline_sync_events (tenant_id, client_event_id, job_id, actor_user_id, event_type, payload, client_timestamp, applied_status)
      VALUES (
        p_tenant,
        v_client_id,
        v_job_id,
        p_actor,
        COALESCE(NULLIF(TRIM(v_ev->>'event_type'), ''), 'job_status_update'),
        COALESCE(v_ev->'payload', '{}'::jsonb),
        NULLIF(TRIM(COALESCE(v_ev->>'client_timestamp', '')), '')::timestamptz,
        'applied'
      );

      v_applied_count := v_applied_count + 1;
      v_results := v_results || jsonb_build_object('client_event_id', v_client_id, 'status', 'applied');
    END LOOP;

    RETURN jsonb_build_object(
      'applied_count', v_applied_count,
      'deduped_count', v_deduped_count,
      'results', v_results
    );
  END IF;

  RAISE EXCEPTION 'Unknown offline_sync action: %', p_action USING ERRCODE = 'P0400';
END;
$$;
