-- 061_llm_triage_chatbot.sql
-- Feature #30: LLM Triage Chatbot (RAG FAQ Corpus, Intent Detection & CSR Live Chat Handoff)

CREATE TABLE IF NOT EXISTS triage_knowledge_articles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  slug VARCHAR(120) NOT NULL,
  title VARCHAR(255) NOT NULL,
  category VARCHAR(80) NOT NULL DEFAULT 'GENERAL',
  content TEXT NOT NULL,
  keywords JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS triage_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  detected_intent VARCHAR(80) NOT NULL DEFAULT 'GENERAL',
  status VARCHAR(50) NOT NULL DEFAULT 'open',
  handoff_conversation_id UUID REFERENCES chat_conversations(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS triage_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES triage_sessions(id) ON DELETE CASCADE,
  role VARCHAR(20) NOT NULL,
  content TEXT NOT NULL,
  detected_intent VARCHAR(80),
  matched_article_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_triage_articles_tenant ON triage_knowledge_articles(tenant_id, is_active);
CREATE INDEX IF NOT EXISTS idx_triage_sessions_tenant ON triage_sessions(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_triage_sessions_customer ON triage_sessions(customer_id);
CREATE INDEX IF NOT EXISTS idx_triage_sessions_handoff ON triage_sessions(handoff_conversation_id);
CREATE INDEX IF NOT EXISTS idx_triage_messages_session ON triage_messages(session_id, created_at ASC);

CREATE OR REPLACE FUNCTION triage_api(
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
  v_article RECORD;
  v_session RECORD;
  v_msg TEXT;
  v_lower TEXT;
  v_intent TEXT := 'GENERAL';
  v_matched JSONB := '[]'::jsonb;
  v_matched_ids JSONB := '[]'::jsonb;
  v_reply TEXT;
  v_handoff_recommended BOOLEAN := false;
  v_session_id UUID;
  v_session_found BOOLEAN := false;
  v_conv_id UUID;
BEGIN
  SELECT role::text INTO v_role FROM users WHERE id = p_actor AND tenant_id = p_tenant;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized actor' USING ERRCODE = 'P0401';
  END IF;

  IF p_action = 'list_articles' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', a.id, 'slug', a.slug, 'title', a.title, 'category', a.category,
              'content', a.content, 'keywords', a.keywords, 'is_active', a.is_active
            )
            ORDER BY a.updated_at DESC
          )
          FROM triage_knowledge_articles a
          WHERE a.tenant_id = p_tenant AND a.is_active = true
        ),
        '[]'::jsonb
      )
    );
  END IF;

  IF p_action = 'upsert_article' THEN
    IF v_role NOT IN ('SUPER_ADMIN', 'MANAGER', 'CUSTOMER_SERVICE_REP') THEN
      RAISE EXCEPTION 'Insufficient permissions to manage triage knowledge base' USING ERRCODE = 'P0403';
    END IF;
    IF NULLIF(TRIM(COALESCE(v_in->>'slug', '')), '') IS NULL OR NULLIF(TRIM(COALESCE(v_in->>'title', '')), '') IS NULL THEN
      RAISE EXCEPTION 'slug and title are required' USING ERRCODE = 'P0400';
    END IF;

    INSERT INTO triage_knowledge_articles (tenant_id, slug, title, category, content, keywords, is_active)
    VALUES (
      p_tenant,
      TRIM(v_in->>'slug'),
      TRIM(v_in->>'title'),
      COALESCE(NULLIF(TRIM(v_in->>'category'), ''), 'GENERAL'),
      COALESCE(v_in->>'content', ''),
      COALESCE(v_in->'keywords', '[]'::jsonb),
      COALESCE((v_in->>'is_active')::boolean, true)
    )
    ON CONFLICT (tenant_id, slug) DO UPDATE SET
      title = EXCLUDED.title,
      category = EXCLUDED.category,
      content = EXCLUDED.content,
      keywords = EXCLUDED.keywords,
      is_active = EXCLUDED.is_active,
      updated_at = NOW()
    RETURNING * INTO v_article;

    RETURN jsonb_build_object('id', v_article.id, 'slug', v_article.slug, 'title', v_article.title, 'category', v_article.category);
  END IF;

  IF p_action = 'triage' THEN
    v_msg := NULLIF(TRIM(COALESCE(v_in->>'message', '')), '');
    IF v_msg IS NULL THEN
      RAISE EXCEPTION 'message is required' USING ERRCODE = 'P0400';
    END IF;
    v_lower := LOWER(v_msg);

    IF v_lower ~ '(reschedul|move appointment|change time|cancel visit|cancel booking)' THEN
      v_intent := 'RESCHEDULING';
    ELSIF v_lower ~ '(book|schedule|appointment|quote|new service|inspection)' THEN
      v_intent := 'BOOKING';
    ELSIF v_lower ~ '(invoice|bill|payment|charge|refund|card|autopay)' THEN
      v_intent := 'BILLING';
    ELSIF v_lower ~ '(emergency|swarm|bite|sting|chemical spill|urgent|human|agent|representative)' THEN
      v_intent := 'SAFETY_EMERGENCY';
      v_handoff_recommended := true;
    END IF;

    SELECT
      COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'title', a.title, 'content', a.content, 'category', a.category)), '[]'::jsonb),
      COALESCE(jsonb_agg(a.id), '[]'::jsonb)
    INTO v_matched, v_matched_ids
    FROM (
      SELECT *
      FROM triage_knowledge_articles
      WHERE tenant_id = p_tenant
        AND is_active = true
        AND (
          category = v_intent
          OR LOWER(title) LIKE '%' || SPLIT_PART(v_lower, ' ', 1) || '%'
          OR LOWER(content) LIKE '%' || SPLIT_PART(v_lower, ' ', 1) || '%'
        )
      ORDER BY (CASE WHEN category = v_intent THEN 0 ELSE 1 END), updated_at DESC
      LIMIT 3
    ) a;

    IF jsonb_array_length(v_matched) > 0 THEN
      v_reply := (v_matched->0->>'title') || ': ' || (v_matched->0->>'content');
    ELSIF v_intent = 'RESCHEDULING' THEN
      v_reply := 'You can reschedule or cancel upcoming visits with at least 24 hours notice in the Customer Portal.';
    ELSIF v_intent = 'BOOKING' THEN
      v_reply := 'We can check open technician slots and book your service right away in the Booking tab.';
    ELSIF v_intent = 'BILLING' THEN
      v_reply := 'You can view invoices, receipts, and payment methods in Billing, or connect with a CSR for adjustments.';
    ELSE
      v_reply := 'Thanks for reaching out. Let me connect you with a customer service representative if you need further assistance.';
      v_handoff_recommended := true;
    END IF;

    v_session_id := NULLIF(TRIM(COALESCE(v_in->>'session_id', '')), '')::uuid;
    IF v_session_id IS NOT NULL THEN
      UPDATE triage_sessions
      SET detected_intent = v_intent, updated_at = NOW()
      WHERE id = v_session_id AND tenant_id = p_tenant
      RETURNING * INTO v_session;
      v_session_found := FOUND;
    END IF;

    IF NOT v_session_found THEN
      INSERT INTO triage_sessions (tenant_id, customer_id, detected_intent, status)
      VALUES (p_tenant, NULLIF(TRIM(COALESCE(v_in->>'customer_id', '')), '')::uuid, v_intent, 'open')
      RETURNING * INTO v_session;
    END IF;

    INSERT INTO triage_messages (session_id, role, content, detected_intent, matched_article_ids)
    VALUES
      (v_session.id, 'user', v_msg, v_intent, '[]'::jsonb),
      (v_session.id, 'assistant', v_reply, v_intent, v_matched_ids);

    RETURN jsonb_build_object(
      'session_id', v_session.id,
      'detected_intent', v_intent,
      'reply', v_reply,
      'matched_articles', v_matched,
      'handoff_recommended', v_handoff_recommended
    );
  END IF;

  IF p_action = 'handoff_to_csr' THEN
    v_session_id := COALESCE((v_in->>'session_id')::uuid, (v_in->>'id')::uuid);
    SELECT * INTO v_session FROM triage_sessions WHERE id = v_session_id AND tenant_id = p_tenant;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Triage session not found' USING ERRCODE = 'P0404';
    END IF;

    IF v_session.customer_id IS NOT NULL THEN
      INSERT INTO chat_conversations (tenant_id, customer_id, status, subject)
      VALUES (p_tenant, v_session.customer_id, 'open', 'AI Triage Handoff: ' || v_session.detected_intent)
      RETURNING id INTO v_conv_id;
    END IF;

    UPDATE triage_sessions
    SET status = 'handed_off', handoff_conversation_id = v_conv_id, updated_at = NOW()
    WHERE id = v_session.id;

    RETURN jsonb_build_object(
      'session_id', v_session.id,
      'status', 'handed_off',
      'handoff_conversation_id', v_conv_id
    );
  END IF;

  IF p_action = 'list_sessions' THEN
    RETURN jsonb_build_object(
      'items',
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', s.id, 'customer_id', s.customer_id, 'detected_intent', s.detected_intent,
              'status', s.status, 'handoff_conversation_id', s.handoff_conversation_id, 'created_at', s.created_at
            )
            ORDER BY s.created_at DESC
          )
          FROM triage_sessions s
          WHERE s.tenant_id = p_tenant
        ),
        '[]'::jsonb
      )
    );
  END IF;

  RAISE EXCEPTION 'Unknown triage action: %', p_action USING ERRCODE = 'P0400';
END;
$$;
