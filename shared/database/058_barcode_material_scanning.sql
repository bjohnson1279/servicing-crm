-- 058_barcode_material_scanning.sql
-- Feature #29: Barcode/QR Material Scanning & Atomic Inventory Consumption

ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS barcode VARCHAR(128);

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_items_tenant_barcode
  ON inventory_items(tenant_id, barcode)
  WHERE barcode IS NOT NULL;

CREATE OR REPLACE FUNCTION inventory_scan_api(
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
  v_barcode TEXT;
  v_item RECORD;
  v_job RECORD;
  v_tech_id UUID;
  v_qty NUMERIC;
  v_decrement INT;
  v_new_qty INT;
  v_log RECORD;
  v_limit INT := LEAST(GREATEST(COALESCE((v_in->>'limit')::int, 50), 1), 200);
BEGIN
  SELECT role::text INTO v_role
  FROM users
  WHERE id = p_actor AND tenant_id = p_tenant;

  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized actor' USING ERRCODE = 'P0401';
  END IF;

  IF p_action = 'assign_barcode' THEN
    IF v_role NOT IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER') THEN
      RAISE EXCEPTION 'Insufficient permissions to assign inventory barcodes' USING ERRCODE = 'P0403';
    END IF;
    v_barcode := NULLIF(TRIM(COALESCE(v_in->>'barcode', '')), '');
    IF v_barcode IS NULL THEN
      RAISE EXCEPTION 'barcode is required' USING ERRCODE = 'P0400';
    END IF;

    UPDATE inventory_items
    SET barcode = v_barcode, updated_at = NOW()
    WHERE id = (v_in->>'id')::uuid AND tenant_id = p_tenant
    RETURNING * INTO v_item;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Inventory item not found' USING ERRCODE = 'P0404';
    END IF;

    RETURN jsonb_build_object(
      'id', v_item.id,
      'tenant_id', v_item.tenant_id,
      'name', v_item.name,
      'sku', v_item.sku,
      'barcode', v_item.barcode,
      'quantity', v_item.quantity,
      'minimum_threshold', v_item.minimum_threshold,
      'location', v_item.location
    );
  END IF;

  IF p_action = 'lookup_barcode' THEN
    v_barcode := NULLIF(TRIM(COALESCE(v_in->>'barcode', '')), '');
    IF v_barcode IS NULL THEN
      RAISE EXCEPTION 'barcode is required' USING ERRCODE = 'P0400';
    END IF;

    SELECT * INTO v_item
    FROM inventory_items
    WHERE tenant_id = p_tenant AND barcode = v_barcode;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'No inventory item matched barcode' USING ERRCODE = 'P0404';
    END IF;

    RETURN jsonb_build_object(
      'id', v_item.id,
      'tenant_id', v_item.tenant_id,
      'name', v_item.name,
      'sku', v_item.sku,
      'barcode', v_item.barcode,
      'quantity', v_item.quantity,
      'minimum_threshold', v_item.minimum_threshold,
      'low_stock', (v_item.quantity <= v_item.minimum_threshold),
      'unit_cost', v_item.unit_cost,
      'location', v_item.location
    );
  END IF;

  IF p_action = 'scan_consume' THEN
    v_barcode := NULLIF(TRIM(COALESCE(v_in->>'barcode', '')), '');
    v_qty := COALESCE((v_in->>'quantity_used')::numeric, 0);
    IF v_barcode IS NULL OR (v_in->>'job_id') IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'barcode, job_id, and positive quantity_used are required' USING ERRCODE = 'P0400';
    END IF;

    SELECT * INTO v_item
    FROM inventory_items
    WHERE tenant_id = p_tenant AND barcode = v_barcode
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'No inventory item matched barcode' USING ERRCODE = 'P0404';
    END IF;

    SELECT * INTO v_job
    FROM jobs
    WHERE id = (v_in->>'job_id')::uuid AND tenant_id = p_tenant;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Job not found' USING ERRCODE = 'P0404';
    END IF;

    v_tech_id := COALESCE(
      NULLIF(v_in->>'technician_id', '')::uuid,
      (SELECT id FROM technicians WHERE user_id = p_actor LIMIT 1),
      v_job.technician_id
    );
    IF v_tech_id IS NULL THEN
      RAISE EXCEPTION 'technician_id is required for chemical application logging' USING ERRCODE = 'P0400';
    END IF;

    v_decrement := GREATEST(CEIL(v_qty)::int, 1);
    IF v_item.quantity < v_decrement THEN
      RAISE EXCEPTION 'Insufficient inventory stock for barcode % (available: %, requested: %)', v_barcode, v_item.quantity, v_decrement
        USING ERRCODE = 'P0409';
    END IF;

    UPDATE inventory_items
    SET quantity = quantity - v_decrement, updated_at = NOW()
    WHERE id = v_item.id
    RETURNING quantity INTO v_new_qty;

    INSERT INTO chemical_application_logs (
      job_id,
      technician_id,
      inventory_item_id,
      chemical_name,
      quantity_used,
      unit,
      epa_registration_no,
      applied_at
    ) VALUES (
      v_job.id,
      v_tech_id,
      v_item.id,
      v_item.name,
      v_qty,
      COALESCE(NULLIF(TRIM(v_in->>'unit'), ''), 'units'),
      NULLIF(TRIM(COALESCE(v_in->>'epa_registration_no', '')), ''),
      NOW()
    )
    RETURNING * INTO v_log;

    RETURN jsonb_build_object(
      'item_id', v_item.id,
      'barcode', v_item.barcode,
      'sku', v_item.sku,
      'name', v_item.name,
      'decremented_by', v_decrement,
      'remaining_quantity', v_new_qty,
      'low_stock_alert', (v_new_qty <= v_item.minimum_threshold),
      'chemical_log', jsonb_build_object(
        'id', v_log.id,
        'job_id', v_log.job_id,
        'technician_id', v_log.technician_id,
        'inventory_item_id', v_log.inventory_item_id,
        'chemical_name', v_log.chemical_name,
        'quantity_used', v_log.quantity_used,
        'unit', v_log.unit,
        'epa_registration_no', v_log.epa_registration_no,
        'applied_at', v_log.applied_at
      )
    );
  END IF;

  IF p_action = 'list_scans' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', l.id,
              'job_id', l.job_id,
              'inventory_item_id', l.inventory_item_id,
              'barcode', i.barcode,
              'sku', i.sku,
              'chemical_name', l.chemical_name,
              'quantity_used', l.quantity_used,
              'unit', l.unit,
              'applied_at', l.applied_at
            )
            ORDER BY l.applied_at DESC
          )
          FROM (
            SELECT cal.*
            FROM chemical_application_logs cal
            JOIN inventory_items ii ON ii.id = cal.inventory_item_id
            WHERE ii.tenant_id = p_tenant
              AND ii.barcode IS NOT NULL
              AND (v_in->>'job_id' IS NULL OR cal.job_id = (v_in->>'job_id')::uuid)
            ORDER BY cal.applied_at DESC
            LIMIT v_limit
          ) l
          JOIN inventory_items i ON i.id = l.inventory_item_id
        ),
        '[]'::jsonb
      )
    );
  END IF;

  RAISE EXCEPTION 'Unknown inventory_scan action: %', p_action USING ERRCODE = 'P0400';
END;
$$;
