-- 062_voip_web_dialer.sql
-- Feature #32: Integrated VoIP Web Dialer (Click-to-Call, Call Recording Storage & Auto Contact Log)

CREATE TABLE IF NOT EXISTS voip_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  caller_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  direction VARCHAR(20) NOT NULL DEFAULT 'OUTBOUND',
  from_number VARCHAR(40),
  to_number VARCHAR(40) NOT NULL,
  status VARCHAR(40) NOT NULL DEFAULT 'initiated',
  duration_seconds INT NOT NULL DEFAULT 0,
  recording_url TEXT,
  twilio_call_sid VARCHAR(100),
  notes TEXT,
  contact_log_id UUID REFERENCES contact_logs(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_voip_calls_tenant_started ON voip_calls(tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_voip_calls_customer ON voip_calls(customer_id);
CREATE INDEX IF NOT EXISTS idx_voip_calls_caller ON voip_calls(caller_user_id);
CREATE INDEX IF NOT EXISTS idx_voip_calls_contact_log ON voip_calls(contact_log_id);

CREATE OR REPLACE FUNCTION voip_api(
  p_action TEXT,
  p_tenant UUID,
  p_actor UUID,
  p_input JSONB DEFAULT '{}'::jsonb
) RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_role TEXT;
  v_email TEXT;
  v_in JSONB := COALESCE(p_input, '{}'::jsonb);
  v_call RECORD;
  v_call_id UUID;
  v_contact_log_id UUID;
  v_summary TEXT;
BEGIN
  SELECT role::text, email INTO v_role, v_email FROM users WHERE id = p_actor AND tenant_id = p_tenant;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized actor' USING ERRCODE = 'P0401';
  END IF;

  IF p_action = 'dialer_config' THEN
    RETURN jsonb_build_object(
      'identity', 'crm-agent-' || p_actor::text,
      'agent_email', v_email,
      'webrtc_enabled', true,
      'recording_enabled', true
    );
  END IF;

  IF p_action = 'initiate_call' THEN
    IF NULLIF(TRIM(COALESCE(v_in->>'to_number', '')), '') IS NULL THEN
      RAISE EXCEPTION 'to_number is required' USING ERRCODE = 'P0400';
    END IF;

    INSERT INTO voip_calls (
      tenant_id, customer_id, caller_user_id, direction, from_number, to_number, status, twilio_call_sid, notes
    ) VALUES (
      p_tenant,
      NULLIF(TRIM(COALESCE(v_in->>'customer_id', '')), '')::uuid,
      p_actor,
      COALESCE(NULLIF(TRIM(v_in->>'direction'), ''), 'OUTBOUND'),
      NULLIF(TRIM(COALESCE(v_in->>'from_number', '')), ''),
      TRIM(v_in->>'to_number'),
      'initiated',
      NULLIF(TRIM(COALESCE(v_in->>'twilio_call_sid', '')), ''),
      v_in->>'notes'
    )
    RETURNING * INTO v_call;

    RETURN jsonb_build_object(
      'id', v_call.id,
      'customer_id', v_call.customer_id,
      'to_number', v_call.to_number,
      'direction', v_call.direction,
      'status', v_call.status,
      'started_at', v_call.started_at
    );
  END IF;

  IF p_action = 'complete_call' THEN
    v_call_id := COALESCE((v_in->>'call_id')::uuid, (v_in->>'id')::uuid);
    SELECT * INTO v_call FROM voip_calls WHERE id = v_call_id AND tenant_id = p_tenant;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'VoIP call not found' USING ERRCODE = 'P0404';
    END IF;

    v_summary := FORMAT(
      'VoIP %s call to %s (%ss)%s',
      v_call.direction,
      v_call.to_number,
      COALESCE((v_in->>'duration_seconds')::int, 0),
      CASE WHEN NULLIF(TRIM(COALESCE(v_in->>'recording_url', '')), '') IS NOT NULL
        THEN ' — Recording: ' || TRIM(v_in->>'recording_url') ELSE '' END
    );

    IF v_call.customer_id IS NOT NULL THEN
      INSERT INTO contact_logs (tenant_id, customer_id, channel, direction, summary)
      VALUES (p_tenant, v_call.customer_id, 'VOICE', v_call.direction, v_summary)
      RETURNING id INTO v_contact_log_id;
    END IF;

    UPDATE voip_calls
    SET
      status = COALESCE(NULLIF(TRIM(v_in->>'status'), ''), 'completed'),
      duration_seconds = GREATEST(COALESCE((v_in->>'duration_seconds')::int, 0), 0),
      recording_url = COALESCE(NULLIF(TRIM(v_in->>'recording_url'), ''), recording_url),
      notes = COALESCE(v_in->>'notes', notes),
      contact_log_id = COALESCE(v_contact_log_id, contact_log_id),
      ended_at = NOW()
    WHERE id = v_call.id
    RETURNING * INTO v_call;

    RETURN jsonb_build_object(
      'id', v_call.id,
      'status', v_call.status,
      'duration_seconds', v_call.duration_seconds,
      'recording_url', v_call.recording_url,
      'contact_log_id', v_call.contact_log_id,
      'ended_at', v_call.ended_at
    );
  END IF;

  IF p_action = 'list_calls' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', c.id,
              'customer_id', c.customer_id,
              'caller_user_id', c.caller_user_id,
              'direction', c.direction,
              'from_number', c.from_number,
              'to_number', c.to_number,
              'status', c.status,
              'duration_seconds', c.duration_seconds,
              'recording_url', c.recording_url,
              'contact_log_id', c.contact_log_id,
              'started_at', c.started_at,
              'ended_at', c.ended_at
            )
            ORDER BY c.started_at DESC
          )
          FROM voip_calls c
          WHERE c.tenant_id = p_tenant
            AND (v_in->>'customer_id' IS NULL OR c.customer_id = (v_in->>'customer_id')::uuid)
        ),
        '[]'::jsonb
      )
    );
  END IF;

  RAISE EXCEPTION 'Unknown voip action: %', p_action USING ERRCODE = 'P0400';
END;
$$;
