-- Feature #27: OSHA/EPA pre-job safety checklists with a PPE photo gate.
--
-- Managers keep safety checklist templates. A template applies to every job
-- (scope 'all'), to jobs that will use a pesticide or non-pesticide product
-- from the verified catalog (scope 'pesticide' / 'non_pesticide'), or to jobs
-- that will use one specific catalog product (scope 'product').
--
-- Before a job goes to in_progress, the assigned technician (or staff) submits
-- a job safety log: the catalog products they will apply, a confirmation of
-- every required item on each applicable checklist, and a PPE photo when any
-- applicable checklist requires one. Logs are append-only audit records that
-- snapshot the checklist text and product identity as they were at submission.
--
-- The gate is a trigger on jobs, so it holds for every path that starts a job:
-- job_api clock_in/update, callback return visits, inspections and any direct
-- ORM update in a backend. A tenant with no active checklist is not gated.
--
-- All four backends call safety_api(action, tenant, actor, body):
--   checklists      list templates (staff see inactive ones with include_inactive)
--   save_checklist  create or update a template (managers); bumps version
--   requirements    what a job needs before it starts, for the chosen products
--   submit          record a job safety log (assigned technician or staff)
--   logs            audit log list for export (staff), no photo data
--   log             one log with its PPE photo (staff or the assigned technician)
--   summary         compliance dashboard numbers for a date range (staff)
BEGIN;

CREATE TABLE IF NOT EXISTS safety_checklists (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name varchar(160) NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  description text CHECK (description IS NULL OR length(description) <= 2000),
  regulation varchar(160),
  scope varchar(16) NOT NULL CHECK (scope IN ('all', 'pesticide', 'non_pesticide', 'product')),
  catalog_product_id uuid REFERENCES catalog_products(id),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 40),
  requires_ppe_photo boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES users(id),
  updated_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'product') = (catalog_product_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_safety_checklists_tenant_active ON safety_checklists(tenant_id, active);
CREATE INDEX IF NOT EXISTS idx_safety_checklists_product ON safety_checklists(catalog_product_id) WHERE catalog_product_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS job_safety_logs (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  job_id uuid NOT NULL REFERENCES jobs(id),
  technician_id uuid REFERENCES technicians(id),
  submitted_by uuid NOT NULL REFERENCES users(id),
  products jsonb NOT NULL DEFAULT '[]'::jsonb,
  checklists jsonb NOT NULL DEFAULT '[]'::jsonb,
  responses jsonb NOT NULL DEFAULT '{}'::jsonb,
  ppe_photo_data_url text CHECK (ppe_photo_data_url IS NULL OR (ppe_photo_data_url LIKE 'data:image/%' AND length(ppe_photo_data_url) <= 2000000)),
  notes text CHECK (notes IS NULL OR length(notes) <= 2000),
  submitted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_job_safety_logs_job ON job_safety_logs(tenant_id, job_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_safety_logs_submitted ON job_safety_logs(tenant_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_safety_logs_technician ON job_safety_logs(technician_id);
CREATE INDEX IF NOT EXISTS idx_job_safety_logs_submitted_by ON job_safety_logs(submitted_by);

ALTER TABLE safety_checklists ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_safety_logs ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'safety_checklists' AND policyname = 'tenant_isolation_safety_checklists') THEN
    CREATE POLICY tenant_isolation_safety_checklists ON safety_checklists
      USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'job_safety_logs' AND policyname = 'tenant_isolation_job_safety_logs') THEN
    CREATE POLICY tenant_isolation_job_safety_logs ON job_safety_logs
      USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
  END IF;
END $$;

-- Safety logs are compliance evidence: never edited or deleted.
CREATE OR REPLACE FUNCTION job_safety_log_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Safety logs are permanent audit records';
END $$;
DROP TRIGGER IF EXISTS job_safety_log_guard ON job_safety_logs;
CREATE TRIGGER job_safety_log_guard BEFORE UPDATE OR DELETE ON job_safety_logs
  FOR EACH ROW EXECUTE FUNCTION job_safety_log_guard();

-- True when the tenant has at least one active checklist, so its jobs need a safety log to start.
CREATE OR REPLACE FUNCTION safety_required(target_tenant uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM safety_checklists WHERE tenant_id = target_tenant AND active);
$$;

-- The gate. Holds for every path that moves a job into in_progress.
CREATE OR REPLACE FUNCTION jobs_safety_gate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status::text = 'in_progress' AND OLD.status::text IS DISTINCT FROM 'in_progress'
     AND safety_required(NEW.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM job_safety_logs l WHERE l.tenant_id = NEW.tenant_id AND l.job_id = NEW.id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Complete the safety checklist before starting this job';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS jobs_safety_gate ON jobs;
CREATE TRIGGER jobs_safety_gate BEFORE UPDATE OF status ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_safety_gate();

-- Validates a template's items: [{ key, label, required }], unique keys.
CREATE OR REPLACE FUNCTION safety_validate_items(items jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  item jsonb;
  out_items jsonb := '[]'::jsonb;
  seen text[] := ARRAY[]::text[];
  item_key text;
  item_label text;
BEGIN
  IF jsonb_typeof(items) IS DISTINCT FROM 'array' OR jsonb_array_length(items) NOT BETWEEN 1 AND 40 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'A checklist needs 1 to 40 items';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(items) LOOP
    IF jsonb_typeof(item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Checklist items must be objects';
    END IF;
    item_key := lower(btrim(COALESCE(item->>'key', '')));
    item_label := btrim(COALESCE(item->>'label', ''));
    IF item_key !~ '^[a-z0-9_]{1,40}$' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Item keys must be 1 to 40 lowercase letters, digits or underscores';
    END IF;
    IF length(item_label) NOT BETWEEN 1 AND 300 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Item labels must be 1 to 300 characters';
    END IF;
    IF item_key = ANY(seen) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Item keys must be unique';
    END IF;
    IF item ? 'required' AND jsonb_typeof(item->'required') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Item required must be a boolean';
    END IF;
    seen := seen || item_key;
    out_items := out_items || jsonb_build_array(jsonb_build_object(
      'key', item_key,
      'label', item_label,
      'required', COALESCE((item->>'required')::boolean, true)
    ));
  END LOOP;
  RETURN out_items;
END $$;

-- Active catalog products a technician can declare for a job.
CREATE OR REPLACE FUNCTION safety_products(target_tenant uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', p.id,
    'code', p.code,
    'trade_name', v.data->>'trade_name',
    'manufacturer', v.data->>'manufacturer',
    'category', v.data->>'category',
    'identifier_type', v.data->>'identifier_type',
    'identifier_value', v.data->>'identifier_value'
  ) ORDER BY p.code, p.id), '[]'::jsonb)
  FROM catalog_products p
  JOIN catalog_versions v ON v.product_id = p.id AND v.status = 'active' AND v.review_due_at > now()
  WHERE p.tenant_id = target_tenant;
$$;

-- Active checklists that apply to a job using the given products (a safety_products subset).
CREATE OR REPLACE FUNCTION safety_applicable(target_tenant uuid, products jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'name', c.name,
    'description', c.description,
    'regulation', c.regulation,
    'scope', c.scope,
    'catalog_product_id', c.catalog_product_id,
    'items', c.items,
    'requires_ppe_photo', c.requires_ppe_photo,
    'version', c.version
  ) ORDER BY CASE c.scope WHEN 'all' THEN 0 WHEN 'pesticide' THEN 1 WHEN 'non_pesticide' THEN 2 ELSE 3 END, c.name, c.id), '[]'::jsonb)
  FROM safety_checklists c
  WHERE c.tenant_id = target_tenant AND c.active AND (
    c.scope = 'all'
    OR c.scope IN ('pesticide', 'non_pesticide') AND EXISTS (SELECT 1 FROM jsonb_array_elements(products) p WHERE p->>'category' = c.scope)
    OR c.scope = 'product' AND EXISTS (SELECT 1 FROM jsonb_array_elements(products) p WHERE (p->>'id')::uuid = c.catalog_product_id)
  );
$$;

CREATE OR REPLACE FUNCTION safety_log_view(l job_safety_logs, include_photo boolean) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT (to_jsonb(l) - 'ppe_photo_data_url')
    || jsonb_build_object(
      'has_ppe_photo', l.ppe_photo_data_url IS NOT NULL,
      'technician_email', (SELECT u.email FROM technicians t JOIN users u ON u.id = t.user_id WHERE t.id = l.technician_id),
      'submitted_by_email', (SELECT u.email FROM users u WHERE u.id = l.submitted_by),
      'customer_name', (SELECT c.name FROM jobs j JOIN customers c ON c.id = j.customer_id WHERE j.id = l.job_id),
      'property_address', (SELECT p.address FROM jobs j JOIN properties p ON p.id = j.property_id WHERE j.id = l.job_id)
    )
    || CASE WHEN include_photo THEN jsonb_build_object('ppe_photo_data_url', l.ppe_photo_data_url) ELSE '{}'::jsonb END;
$$;

CREATE OR REPLACE FUNCTION safety_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  role_name text;
  staff boolean;
  manager boolean;
  tech uuid;
  j jobs%ROWTYPE;
  c safety_checklists%ROWTYPE;
  l job_safety_logs%ROWTYPE;
  available jsonb;
  chosen jsonb;
  applicable jsonb;
  checklist jsonb;
  item jsonb;
  answers jsonb;
  needs_photo boolean;
  photo text;
  note text;
  new_scope text;
  new_product uuid;
  new_items jsonb;
  page_limit int;
  page_offset int;
  from_ts timestamptz;
  to_ts timestamptz;
  page_items jsonb;
BEGIN
  IF jsonb_typeof(body) IS DISTINCT FROM 'object' OR octet_length(body::text) > 2500000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Object required';
  END IF;

  SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity';
  END IF;
  staff := role_name IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER', 'CUSTOMER_SERVICE_REP', 'CSR');
  manager := role_name IN ('SUPER_ADMIN', 'MANAGER');
  IF NOT staff AND role_name <> 'TECHNICIAN' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Staff or assigned technician required';
  END IF;
  IF NOT staff THEN
    SELECT id INTO tech FROM technicians WHERE user_id = actor;
  END IF;

  IF action = 'checklists' THEN
    RETURN COALESCE((
      SELECT jsonb_agg(to_jsonb(x) - 'created_by' - 'updated_by' ORDER BY x.active DESC, x.name, x.id)
      FROM safety_checklists x
      WHERE x.tenant_id = tenant AND (x.active OR staff AND COALESCE(body->>'include_inactive', 'false') = 'true')
    ), '[]'::jsonb);
  END IF;

  IF action = 'save_checklist' THEN
    IF NOT manager THEN
      RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Manager required';
    END IF;
    IF body ? 'id' AND body->>'id' IS NOT NULL THEN
      SELECT * INTO c FROM safety_checklists WHERE id = (body->>'id')::uuid AND tenant_id = tenant FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Checklist not found';
      END IF;
      IF body ? 'version' AND (body->>'version')::int IS DISTINCT FROM c.version THEN
        RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Checklist changed; reload';
      END IF;
    END IF;

    IF (c.id IS NULL OR body ? 'name') AND length(btrim(COALESCE(body->>'name', ''))) NOT BETWEEN 1 AND 160 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Checklist name must be 1 to 160 characters';
    END IF;
    IF length(body->>'description') > 2000 OR length(body->>'regulation') > 160 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Description or regulation is too long';
    END IF;
    new_scope := COALESCE(body->>'scope', c.scope, 'all');
    IF new_scope NOT IN ('all', 'pesticide', 'non_pesticide', 'product') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Scope must be all, pesticide, non_pesticide or product';
    END IF;
    new_product := CASE WHEN new_scope = 'product' THEN COALESCE((body->>'catalog_product_id')::uuid, c.catalog_product_id) END;
    IF new_scope = 'product' AND NOT EXISTS (SELECT 1 FROM catalog_products WHERE id = new_product AND tenant_id = tenant) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Catalog product not found';
    END IF;
    new_items := safety_validate_items(COALESCE(body->'items', c.items));
    IF body ? 'requires_ppe_photo' AND jsonb_typeof(body->'requires_ppe_photo') IS DISTINCT FROM 'boolean'
       OR body ? 'active' AND jsonb_typeof(body->'active') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'requires_ppe_photo and active must be booleans';
    END IF;

    IF c.id IS NULL THEN
      INSERT INTO safety_checklists (tenant_id, name, description, regulation, scope, catalog_product_id, items, requires_ppe_photo, active, created_by, updated_by)
      VALUES (
        tenant,
        btrim(COALESCE(body->>'name', '')),
        NULLIF(btrim(COALESCE(body->>'description', '')), ''),
        NULLIF(btrim(COALESCE(body->>'regulation', '')), ''),
        new_scope, new_product, new_items,
        COALESCE((body->>'requires_ppe_photo')::boolean, false),
        COALESCE((body->>'active')::boolean, true),
        actor, actor
      ) RETURNING * INTO c;
    ELSE
      UPDATE safety_checklists SET
        name = CASE WHEN body ? 'name' THEN btrim(COALESCE(body->>'name', '')) ELSE name END,
        description = CASE WHEN body ? 'description' THEN NULLIF(btrim(COALESCE(body->>'description', '')), '') ELSE description END,
        regulation = CASE WHEN body ? 'regulation' THEN NULLIF(btrim(COALESCE(body->>'regulation', '')), '') ELSE regulation END,
        scope = new_scope,
        catalog_product_id = new_product,
        items = new_items,
        requires_ppe_photo = COALESCE((body->>'requires_ppe_photo')::boolean, requires_ppe_photo),
        active = COALESCE((body->>'active')::boolean, active),
        version = version + 1,
        updated_by = actor,
        updated_at = now()
      WHERE id = c.id RETURNING * INTO c;
    END IF;

    INSERT INTO audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, new_values)
    VALUES (tenant, actor, role_name, 'safety_checklist_saved', 'safety_checklist', c.id,
      jsonb_build_object('name', c.name, 'scope', c.scope, 'version', c.version, 'active', c.active));
    RETURN to_jsonb(c) - 'created_by' - 'updated_by';
  END IF;

  IF action IN ('requirements', 'submit') THEN
    IF NOT (body ? 'job_id') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'job_id required';
    END IF;
    SELECT * INTO j FROM jobs WHERE id = (body->>'job_id')::uuid AND tenant_id = tenant FOR SHARE;
    IF NOT FOUND OR NOT staff AND (tech IS NULL OR j.technician_id IS DISTINCT FROM tech) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Assigned job not found';
    END IF;

    available := safety_products(tenant);
    -- GET requests pass product_ids as a comma-separated query string.
    IF jsonb_typeof(body->'product_ids') = 'string' THEN
      body := jsonb_set(body, '{product_ids}', COALESCE((
        SELECT jsonb_agg(btrim(x)) FROM unnest(string_to_array(body->>'product_ids', ',')) x WHERE btrim(x) <> ''
      ), '[]'::jsonb));
    END IF;
    IF body ? 'product_ids' AND body->'product_ids' <> 'null'::jsonb THEN
      IF jsonb_typeof(body->'product_ids') IS DISTINCT FROM 'array' OR jsonb_array_length(body->'product_ids') > 50 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'product_ids must be a list of up to 50 catalog products';
      END IF;
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(body->'product_ids') p
        WHERE jsonb_typeof(p) IS DISTINCT FROM 'string'
           OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(available) a WHERE a->>'id' = p #>> '{}')
      ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Product is not an active verified catalog product';
      END IF;
    END IF;
    SELECT COALESCE(jsonb_agg(a ORDER BY a->>'code'), '[]'::jsonb) INTO chosen
    FROM jsonb_array_elements(available) a
    WHERE a->>'id' IN (SELECT p #>> '{}' FROM jsonb_array_elements(COALESCE(NULLIF(body->'product_ids', 'null'::jsonb), '[]'::jsonb)) p);

    applicable := safety_applicable(tenant, chosen);
    needs_photo := EXISTS (SELECT 1 FROM jsonb_array_elements(applicable) x WHERE (x->>'requires_ppe_photo')::boolean);

    IF action = 'requirements' THEN
      SELECT * INTO l FROM job_safety_logs WHERE tenant_id = tenant AND job_id = j.id ORDER BY submitted_at DESC, id DESC LIMIT 1;
      RETURN jsonb_build_object(
        'job_id', j.id,
        'job_status', j.status,
        'required', safety_required(tenant),
        'satisfied', l.id IS NOT NULL,
        'latest_log', CASE WHEN l.id IS NULL THEN NULL ELSE safety_log_view(l, false) END,
        'products', available,
        'selected_products', chosen,
        'checklists', applicable,
        'requires_ppe_photo', needs_photo
      );
    END IF;

    -- submit
    IF j.status::text NOT IN ('draft', 'scheduled', 'in_progress') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Job is no longer active';
    END IF;
    answers := COALESCE(body->'responses', '{}'::jsonb);
    IF jsonb_typeof(answers) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'responses must be an object keyed by checklist id';
    END IF;
    FOR checklist IN SELECT value FROM jsonb_array_elements(applicable) LOOP
      FOR item IN SELECT value FROM jsonb_array_elements(checklist->'items') LOOP
        IF (item->>'required')::boolean
           AND COALESCE(answers #> ARRAY[checklist->>'id', item->>'key'], 'false'::jsonb) IS DISTINCT FROM 'true'::jsonb THEN
          RAISE EXCEPTION USING ERRCODE = 'P0400',
            MESSAGE = 'Confirm every required item: ' || (checklist->>'name') || ' - ' || (item->>'label');
        END IF;
      END LOOP;
    END LOOP;

    photo := NULLIF(btrim(COALESCE(body->>'ppe_photo_data_url', '')), '');
    IF photo IS NOT NULL AND (photo NOT LIKE 'data:image/%' OR length(photo) > 2000000) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'PPE photo must be a data:image/ URL under 2 MB';
    END IF;
    IF needs_photo AND photo IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'A PPE photo is required for this job';
    END IF;
    note := NULLIF(btrim(COALESCE(body->>'notes', '')), '');
    IF length(note) > 2000 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Notes must be 2000 characters or fewer';
    END IF;

    -- Keep only answers to the applicable checklists' items.
    SELECT COALESCE(jsonb_object_agg(x->>'id', (
      SELECT COALESCE(jsonb_object_agg(i->>'key', COALESCE(answers #> ARRAY[x->>'id', i->>'key'], 'false'::jsonb) = 'true'::jsonb), '{}'::jsonb)
      FROM jsonb_array_elements(x->'items') i
    )), '{}'::jsonb) INTO answers
    FROM jsonb_array_elements(applicable) x;

    INSERT INTO job_safety_logs (tenant_id, job_id, technician_id, submitted_by, products, checklists, responses, ppe_photo_data_url, notes)
    VALUES (tenant, j.id, j.technician_id, actor, chosen, applicable, answers, photo, note)
    RETURNING * INTO l;

    INSERT INTO audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, new_values)
    VALUES (tenant, actor, role_name, 'job_safety_log_submitted', 'job', j.id,
      jsonb_build_object('safety_log_id', l.id, 'checklists', (SELECT jsonb_agg(x->>'id') FROM jsonb_array_elements(applicable) x),
        'products', (SELECT jsonb_agg(x->>'code') FROM jsonb_array_elements(chosen) x), 'ppe_photo', photo IS NOT NULL));
    RETURN safety_log_view(l, false);
  END IF;

  IF action = 'log' THEN
    SELECT * INTO l FROM job_safety_logs WHERE id = (body->>'id')::uuid AND tenant_id = tenant;
    IF NOT FOUND OR NOT staff AND (tech IS NULL OR l.technician_id IS DISTINCT FROM tech) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Safety log not found';
    END IF;
    RETURN safety_log_view(l, true);
  END IF;

  IF action IN ('logs', 'summary') THEN
    IF NOT staff THEN
      RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Staff required';
    END IF;
    to_ts := COALESCE(NULLIF(body->>'to', '')::timestamptz, now());
    from_ts := COALESCE(NULLIF(body->>'from', '')::timestamptz, to_ts - interval '30 days');
    IF from_ts > to_ts OR to_ts - from_ts > interval '366 days' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Date range must be ordered and at most 366 days';
    END IF;

    IF action = 'logs' THEN
      page_limit := least(500, greatest(1, COALESCE(NULLIF(body->>'limit', '')::int, 100)));
      page_offset := least(100000, greatest(0, COALESCE(NULLIF(body->>'offset', '')::int, 0)));
      SELECT COALESCE(jsonb_agg(safety_log_view(x, false) ORDER BY x.submitted_at DESC, x.id DESC), '[]'::jsonb) INTO page_items
      FROM (
        SELECT * FROM job_safety_logs y
        WHERE y.tenant_id = tenant AND y.submitted_at >= from_ts AND y.submitted_at <= to_ts
          AND (NULLIF(body->>'job_id', '') IS NULL OR y.job_id = (body->>'job_id')::uuid)
          AND (NULLIF(body->>'technician_id', '') IS NULL OR y.technician_id = (body->>'technician_id')::uuid)
        ORDER BY y.submitted_at DESC, y.id DESC
        LIMIT page_limit + 1 OFFSET page_offset
      ) x;
      RETURN jsonb_build_object(
        'items', CASE WHEN jsonb_array_length(page_items) > page_limit THEN page_items - page_limit ELSE page_items END,
        'has_more', jsonb_array_length(page_items) > page_limit,
        'from', from_ts,
        'to', to_ts
      );
    END IF;

    -- summary: jobs started in the range, and whether each had a safety log before it started.
    RETURN (
      WITH started AS (
        SELECT x.id, x.technician_id, x.actual_arrival,
          EXISTS (SELECT 1 FROM job_safety_logs s WHERE s.tenant_id = tenant AND s.job_id = x.id AND s.submitted_at <= x.actual_arrival + interval '1 minute') AS compliant
        FROM jobs x
        WHERE x.tenant_id = tenant AND x.actual_arrival >= from_ts AND x.actual_arrival <= to_ts
      ), logs AS (
        SELECT * FROM job_safety_logs s WHERE s.tenant_id = tenant AND s.submitted_at >= from_ts AND s.submitted_at <= to_ts
      )
      SELECT jsonb_build_object(
        'from', from_ts,
        'to', to_ts,
        'required', safety_required(tenant),
        'active_checklists', (SELECT count(*) FROM safety_checklists WHERE tenant_id = tenant AND active),
        'jobs_started', (SELECT count(*) FROM started),
        'jobs_compliant', (SELECT count(*) FROM started WHERE compliant),
        'compliance_rate', (SELECT CASE WHEN count(*) = 0 THEN NULL ELSE round(100.0 * count(*) FILTER (WHERE compliant) / count(*), 1) END FROM started),
        'logs_submitted', (SELECT count(*) FROM logs),
        'logs_with_ppe_photo', (SELECT count(*) FROM logs WHERE ppe_photo_data_url IS NOT NULL),
        'by_technician', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('technician_id', t.technician_id, 'technician_email', u.email, 'jobs_started', t.n, 'jobs_compliant', t.ok) ORDER BY u.email NULLS LAST)
          FROM (SELECT technician_id, count(*) AS n, count(*) FILTER (WHERE compliant) AS ok FROM started GROUP BY technician_id) t
          LEFT JOIN technicians tt ON tt.id = t.technician_id LEFT JOIN users u ON u.id = tt.user_id
        ), '[]'::jsonb),
        'by_checklist', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('checklist_id', k.id, 'name', k.name, 'logs', k.n) ORDER BY k.n DESC, k.name)
          FROM (SELECT x->>'id' AS id, min(x->>'name') AS name, count(*) AS n FROM logs, jsonb_array_elements(logs.checklists) x GROUP BY x->>'id') k
        ), '[]'::jsonb),
        'noncompliant_jobs', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('job_id', s.id, 'technician_id', s.technician_id, 'actual_arrival', s.actual_arrival) ORDER BY s.actual_arrival DESC)
          FROM (SELECT * FROM started WHERE NOT compliant ORDER BY actual_arrival DESC LIMIT 50) s
        ), '[]'::jsonb)
      )
    );
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Unknown safety action';
END $$;

COMMIT;
