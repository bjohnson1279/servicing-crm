-- Wave 61: Enterprise Slice 3 — Inspection Treatment Proposals, Customer Consent & Auto-Treatment Job Provisioning
-- Extends canonical inspection_api with:
--   - persisted inspection_proposals table (tenant-scoped)
--   - propose_treatment (persists proposal row + preserves Slice 2 response contract)
--   - list_proposals (lists proposals for an inspection or tenant)
--   - record_consent (customer or staff approves proposal -> auto-provisions linked draft treatment job)
--   - decline_proposal (marks proposal declined with reason)

CREATE TABLE IF NOT EXISTS inspection_proposals (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  inspection_id uuid NOT NULL REFERENCES inspections(id),
  recommended_service varchar(200) NOT NULL,
  estimated_amount numeric(12, 2) NOT NULL DEFAULT 0.00 CHECK (estimated_amount >= 0),
  notes text NOT NULL,
  status varchar(24) NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepted', 'declined')),
  proposed_by uuid NOT NULL REFERENCES users(id),
  consented_by uuid REFERENCES users(id),
  consent_signature text,
  decline_reason text,
  treatment_job_id uuid REFERENCES jobs(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inspection_proposals_tenant_inspection_idx
  ON inspection_proposals(tenant_id, inspection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS inspection_proposals_treatment_job_idx
  ON inspection_proposals(treatment_job_id);

DO $$
DECLARE
  fn_sql text;
BEGIN
  SELECT replace(
    replace(
      pg_get_functiondef('inspection_api(text,uuid,uuid,jsonb)'::regprocedure),
      'FUNCTION public.inspection_api(',
      'FUNCTION public.inspection_api_slice2('
    ),
    'inspection_api.action',
    'inspection_api_slice2.action'
  ) INTO fn_sql;
  EXECUTE fn_sql;
END $$;

CREATE OR REPLACE FUNCTION inspection_api(action text, tenant uuid, actor uuid, body jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  role_name text;
  is_staff boolean;
  is_customer boolean;
  enabled boolean;
  i inspections;
  p inspection_proposals;
  out_view jsonb;
  recommended_service text;
  estimated_amount numeric(12, 2);
  notes_text text;
  reason_text text;
  sig_text text;
  new_job_id uuid;
  cust_user_id uuid;
  proposal_list jsonb;
BEGIN
  IF action NOT IN ('propose_treatment', 'list_proposals', 'record_consent', 'decline_proposal') THEN
    RETURN inspection_api_slice2(action, tenant, actor, body);
  END IF;

  IF jsonb_typeof(body) IS DISTINCT FROM 'object' OR octet_length(body::text) > 200000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Object required';
  END IF;

  SELECT role::text INTO role_name FROM users WHERE id = actor AND tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0401', MESSAGE = 'Invalid identity';
  END IF;
  is_staff := role_name IN ('SUPER_ADMIN', 'MANAGER', 'DISPATCHER', 'CUSTOMER_SERVICE_REP', 'CSR');
  is_customer := role_name = 'CUSTOMER';

  SELECT inspections_enabled INTO enabled FROM tenants WHERE id = tenant FOR SHARE;
  IF NOT enabled THEN
    RAISE EXCEPTION USING ERRCODE = 'P0503', MESSAGE = 'Inspections are not enabled';
  END IF;

  IF action = 'propose_treatment' THEN
    out_view := inspection_api_slice2(action, tenant, actor, body);
    recommended_service := btrim(COALESCE(body->>'recommended_service', ''));
    notes_text := btrim(COALESCE(body->>'notes', ''));
    estimated_amount := COALESCE((body->>'estimated_amount')::numeric(12, 2), 0.00);

    INSERT INTO inspection_proposals(
      tenant_id, inspection_id, recommended_service, estimated_amount, notes, status, proposed_by
    )
    VALUES (
      tenant, (body->>'id')::uuid, recommended_service, estimated_amount, notes_text, 'proposed', actor
    )
    RETURNING * INTO p;

    RETURN out_view || jsonb_build_object(
      'proposal', to_jsonb(p) || jsonb_build_object('estimated_amount', p.estimated_amount::text)
    );
  END IF;

  IF action = 'list_proposals' THEN
    IF NOT is_staff AND NOT is_customer AND role_name <> 'TECHNICIAN' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Insufficient permissions';
    END IF;
    IF body ? 'id' THEN
      SELECT * INTO i FROM inspections WHERE id = (body->>'id')::uuid AND tenant_id = tenant FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Inspection not found';
      END IF;
      IF is_customer THEN
        SELECT user_id INTO cust_user_id FROM customers WHERE id = i.customer_id;
        IF cust_user_id IS DISTINCT FROM actor THEN
          RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Forbidden';
        END IF;
      END IF;
      SELECT COALESCE(jsonb_agg(to_jsonb(pr) ORDER BY pr.created_at DESC, pr.id), '[]'::jsonb)
      INTO proposal_list
      FROM inspection_proposals pr
      WHERE pr.tenant_id = tenant AND pr.inspection_id = i.id;
    ELSE
      IF NOT is_staff THEN
        RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Office staff required';
      END IF;
      SELECT COALESCE(jsonb_agg(to_jsonb(pr) ORDER BY pr.created_at DESC, pr.id), '[]'::jsonb)
      INTO proposal_list
      FROM inspection_proposals pr
      WHERE pr.tenant_id = tenant;
    END IF;
    RETURN jsonb_build_object('proposals', proposal_list);
  END IF;

  -- record_consent / decline_proposal operate on a specific proposal_id (or latest proposed on inspection id)
  IF NOT is_staff AND NOT is_customer THEN
    RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Customer or office staff required';
  END IF;

  IF body ? 'proposal_id' THEN
    SELECT * INTO p FROM inspection_proposals WHERE id = (body->>'proposal_id')::uuid AND tenant_id = tenant FOR UPDATE;
  ELSIF body ? 'id' THEN
    SELECT * INTO p FROM inspection_proposals
    WHERE inspection_id = (body->>'id')::uuid AND tenant_id = tenant AND status = 'proposed'
    ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  ELSE
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'proposal_id or inspection id is required';
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0404', MESSAGE = 'Proposal not found';
  END IF;

  SELECT * INTO i FROM inspections WHERE id = p.inspection_id AND tenant_id = tenant FOR UPDATE;
  IF is_customer THEN
    SELECT user_id INTO cust_user_id FROM customers WHERE id = i.customer_id;
    IF cust_user_id IS DISTINCT FROM actor THEN
      RAISE EXCEPTION USING ERRCODE = 'P0403', MESSAGE = 'Customer does not own this inspection';
    END IF;
  END IF;

  IF p.status <> 'proposed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Proposal has already been finalized';
  END IF;

  IF action = 'record_consent' THEN
    sig_text := NULLIF(btrim(COALESCE(body->>'signature_data_url', '')), '');
    INSERT INTO jobs(tenant_id, customer_id, property_id, status)
    VALUES (tenant, i.customer_id, i.property_id, 'draft')
    RETURNING id INTO new_job_id;

    UPDATE inspection_proposals
    SET status = 'accepted',
        consented_by = actor,
        consent_signature = sig_text,
        treatment_job_id = new_job_id,
        updated_at = now()
    WHERE id = p.id
    RETURNING * INTO p;

    INSERT INTO inspection_events(inspection_id, actor_id, action, revision, reason)
    VALUES (i.id, actor, 'record_consent', i.revision, 'Accepted proposal ' || p.id::text || ' -> job ' || new_job_id::text);

    RETURN jsonb_build_object('proposal', to_jsonb(p), 'treatment_job_id', new_job_id);
  END IF;

  -- decline_proposal
  reason_text := btrim(COALESCE(body->>'reason', ''));
  IF length(reason_text) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Decline reason is required';
  END IF;

  UPDATE inspection_proposals
  SET status = 'declined',
      consented_by = actor,
      decline_reason = reason_text,
      updated_at = now()
  WHERE id = p.id
  RETURNING * INTO p;

  INSERT INTO inspection_events(inspection_id, actor_id, action, revision, reason)
  VALUES (i.id, actor, 'decline_proposal', i.revision, reason_text);

  RETURN jsonb_build_object('proposal', to_jsonb(p));
END $$;
