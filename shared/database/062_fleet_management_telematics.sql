-- 060_fleet_management_telematics.sql
-- Feature #31: Fleet Management & Telematics (Vehicles, Maintenance Logs, OBD2 Telematics)

CREATE TABLE IF NOT EXISTS vehicles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  assigned_technician_id UUID REFERENCES technicians(id) ON DELETE SET NULL,
  vin VARCHAR(64) NOT NULL,
  license_plate VARCHAR(32),
  make VARCHAR(100),
  model VARCHAR(100),
  year INT,
  status VARCHAR(50) NOT NULL DEFAULT 'active',
  odometer_miles NUMERIC(12, 2) NOT NULL DEFAULT 0,
  fuel_level_pct NUMERIC(5, 2) NOT NULL DEFAULT 100,
  driver_safety_score NUMERIC(5, 2) NOT NULL DEFAULT 100,
  last_lat DOUBLE PRECISION,
  last_lng DOUBLE PRECISION,
  next_service_miles NUMERIC(12, 2),
  telematics_provider VARCHAR(50),
  external_device_id VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, vin)
);

CREATE TABLE IF NOT EXISTS maintenance_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  vehicle_id UUID NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  service_type VARCHAR(100) NOT NULL,
  description TEXT,
  cost NUMERIC(12, 2) NOT NULL DEFAULT 0,
  odometer_at_service NUMERIC(12, 2),
  performed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  next_due_miles NUMERIC(12, 2),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS telematics_data (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  vehicle_id UUID NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  provider VARCHAR(50) NOT NULL DEFAULT 'obd2',
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  speed_mph NUMERIC(6, 2),
  odometer_miles NUMERIC(12, 2),
  fuel_level_pct NUMERIC(5, 2),
  harsh_braking_events INT NOT NULL DEFAULT 0,
  speeding_events INT NOT NULL DEFAULT 0,
  engine_fault_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_status ON vehicles(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_vehicles_assigned_tech ON vehicles(assigned_technician_id);
CREATE INDEX IF NOT EXISTS idx_maintenance_logs_tenant_vehicle ON maintenance_logs(tenant_id, vehicle_id, performed_at DESC);
CREATE INDEX IF NOT EXISTS idx_maintenance_logs_created_by ON maintenance_logs(created_by);
CREATE INDEX IF NOT EXISTS idx_telematics_data_tenant_vehicle ON telematics_data(tenant_id, vehicle_id, recorded_at DESC);

CREATE OR REPLACE FUNCTION fleet_api(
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
  v_vehicle RECORD;
  v_log RECORD;
  v_tel RECORD;
  v_vehicle_id UUID;
  v_safety_score NUMERIC(5, 2);
BEGIN
  SELECT role::text INTO v_role FROM users WHERE id = p_actor AND tenant_id = p_tenant;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized actor' USING ERRCODE = 'P0401';
  END IF;

  IF p_action = 'list_vehicles' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', v.id,
              'vin', v.vin,
              'license_plate', v.license_plate,
              'make', v.make,
              'model', v.model,
              'year', v.year,
              'status', v.status,
              'assigned_technician_id', v.assigned_technician_id,
              'odometer_miles', v.odometer_miles,
              'fuel_level_pct', v.fuel_level_pct,
              'driver_safety_score', v.driver_safety_score,
              'last_lat', v.last_lat,
              'last_lng', v.last_lng,
              'next_service_miles', v.next_service_miles,
              'maintenance_due', (v.next_service_miles IS NOT NULL AND v.odometer_miles >= v.next_service_miles)
            )
            ORDER BY v.created_at DESC
          )
          FROM vehicles v
          WHERE v.tenant_id = p_tenant
            AND (v_in->>'status' IS NULL OR v.status = v_in->>'status')
        ),
        '[]'::jsonb
      )
    );
  END IF;

  IF p_action = 'create_vehicle' THEN
    IF v_role NOT IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER') THEN
      RAISE EXCEPTION 'Insufficient permissions to create vehicle' USING ERRCODE = 'P0403';
    END IF;
    IF NULLIF(TRIM(COALESCE(v_in->>'vin', '')), '') IS NULL THEN
      RAISE EXCEPTION 'vin is required' USING ERRCODE = 'P0400';
    END IF;

    INSERT INTO vehicles (
      tenant_id, assigned_technician_id, vin, license_plate, make, model, year,
      odometer_miles, fuel_level_pct, next_service_miles, telematics_provider, external_device_id
    ) VALUES (
      p_tenant,
      NULLIF(TRIM(COALESCE(v_in->>'assigned_technician_id', '')), '')::uuid,
      TRIM(v_in->>'vin'),
      NULLIF(TRIM(COALESCE(v_in->>'license_plate', '')), ''),
      NULLIF(TRIM(COALESCE(v_in->>'make', '')), ''),
      NULLIF(TRIM(COALESCE(v_in->>'model', '')), ''),
      (v_in->>'year')::int,
      COALESCE((v_in->>'odometer_miles')::numeric, 0),
      COALESCE((v_in->>'fuel_level_pct')::numeric, 100),
      (v_in->>'next_service_miles')::numeric,
      NULLIF(TRIM(COALESCE(v_in->>'telematics_provider', '')), ''),
      NULLIF(TRIM(COALESCE(v_in->>'external_device_id', '')), '')
    )
    RETURNING * INTO v_vehicle;

    RETURN jsonb_build_object(
      'id', v_vehicle.id,
      'vin', v_vehicle.vin,
      'license_plate', v_vehicle.license_plate,
      'status', v_vehicle.status,
      'odometer_miles', v_vehicle.odometer_miles,
      'next_service_miles', v_vehicle.next_service_miles
    );
  END IF;

  IF p_action = 'log_maintenance' THEN
    IF v_role NOT IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER') THEN
      RAISE EXCEPTION 'Insufficient permissions to log maintenance' USING ERRCODE = 'P0403';
    END IF;
    v_vehicle_id := COALESCE((v_in->>'vehicle_id')::uuid, (v_in->>'id')::uuid);
    SELECT * INTO v_vehicle FROM vehicles WHERE id = v_vehicle_id AND tenant_id = p_tenant;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Vehicle not found' USING ERRCODE = 'P0404';
    END IF;

    INSERT INTO maintenance_logs (
      tenant_id, vehicle_id, service_type, description, cost, odometer_at_service, next_due_miles, created_by
    ) VALUES (
      p_tenant,
      v_vehicle.id,
      COALESCE(NULLIF(TRIM(v_in->>'service_type'), ''), 'GENERAL_SERVICE'),
      v_in->>'description',
      COALESCE((v_in->>'cost')::numeric, 0),
      COALESCE((v_in->>'odometer_at_service')::numeric, v_vehicle.odometer_miles),
      (v_in->>'next_due_miles')::numeric,
      p_actor
    )
    RETURNING * INTO v_log;

    IF v_log.next_due_miles IS NOT NULL THEN
      UPDATE vehicles SET next_service_miles = v_log.next_due_miles, updated_at = NOW() WHERE id = v_vehicle.id;
    END IF;

    RETURN jsonb_build_object(
      'id', v_log.id,
      'vehicle_id', v_log.vehicle_id,
      'service_type', v_log.service_type,
      'cost', v_log.cost,
      'next_due_miles', v_log.next_due_miles,
      'performed_at', v_log.performed_at
    );
  END IF;

  IF p_action = 'list_maintenance' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', m.id,
              'vehicle_id', m.vehicle_id,
              'service_type', m.service_type,
              'description', m.description,
              'cost', m.cost,
              'odometer_at_service', m.odometer_at_service,
              'next_due_miles', m.next_due_miles,
              'performed_at', m.performed_at
            )
            ORDER BY m.performed_at DESC
          )
          FROM maintenance_logs m
          WHERE m.tenant_id = p_tenant
            AND (v_in->>'vehicle_id' IS NULL OR m.vehicle_id = (v_in->>'vehicle_id')::uuid)
        ),
        '[]'::jsonb
      )
    );
  END IF;

  IF p_action = 'ingest_telematics' THEN
    v_vehicle_id := COALESCE((v_in->>'vehicle_id')::uuid, (v_in->>'id')::uuid);
    SELECT * INTO v_vehicle FROM vehicles WHERE id = v_vehicle_id AND tenant_id = p_tenant;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Vehicle not found' USING ERRCODE = 'P0404';
    END IF;

    INSERT INTO telematics_data (
      tenant_id, vehicle_id, provider, lat, lng, speed_mph, odometer_miles, fuel_level_pct,
      harsh_braking_events, speeding_events, engine_fault_codes
    ) VALUES (
      p_tenant,
      v_vehicle.id,
      COALESCE(NULLIF(TRIM(v_in->>'provider'), ''), v_vehicle.telematics_provider, 'obd2'),
      (v_in->>'lat')::double precision,
      (v_in->>'lng')::double precision,
      (v_in->>'speed_mph')::numeric,
      COALESCE((v_in->>'odometer_miles')::numeric, v_vehicle.odometer_miles),
      COALESCE((v_in->>'fuel_level_pct')::numeric, v_vehicle.fuel_level_pct),
      COALESCE((v_in->>'harsh_braking_events')::int, 0),
      COALESCE((v_in->>'speeding_events')::int, 0),
      COALESCE(v_in->'engine_fault_codes', '[]'::jsonb)
    )
    RETURNING * INTO v_tel;

    v_safety_score := GREATEST(
      0,
      LEAST(100, v_vehicle.driver_safety_score - (v_tel.harsh_braking_events * 3) - (v_tel.speeding_events * 4))
    );

    UPDATE vehicles
    SET
      odometer_miles = COALESCE(v_tel.odometer_miles, odometer_miles),
      fuel_level_pct = COALESCE(v_tel.fuel_level_pct, fuel_level_pct),
      last_lat = COALESCE(v_tel.lat, last_lat),
      last_lng = COALESCE(v_tel.lng, last_lng),
      driver_safety_score = v_safety_score,
      updated_at = NOW()
    WHERE id = v_vehicle.id;

    RETURN jsonb_build_object(
      'id', v_tel.id,
      'vehicle_id', v_tel.vehicle_id,
      'odometer_miles', v_tel.odometer_miles,
      'fuel_level_pct', v_tel.fuel_level_pct,
      'driver_safety_score', v_safety_score,
      'maintenance_due', (v_vehicle.next_service_miles IS NOT NULL AND COALESCE(v_tel.odometer_miles, v_vehicle.odometer_miles) >= v_vehicle.next_service_miles)
    );
  END IF;

  IF p_action = 'dashboard' THEN
    RETURN (
      SELECT jsonb_build_object(
        'total_vehicles', COUNT(*)::int,
        'active_vehicles', COUNT(*) FILTER (WHERE status = 'active')::int,
        'maintenance_alerts', COUNT(*) FILTER (WHERE next_service_miles IS NOT NULL AND odometer_miles >= next_service_miles)::int,
        'low_fuel_alerts', COUNT(*) FILTER (WHERE fuel_level_pct <= 20)::int,
        'avg_driver_safety_score', COALESCE(ROUND(AVG(driver_safety_score), 2), 100)
      )
      FROM vehicles
      WHERE tenant_id = p_tenant
    );
  END IF;

  RAISE EXCEPTION 'Unknown fleet action: %', p_action USING ERRCODE = 'P0400';
END;
$$;
