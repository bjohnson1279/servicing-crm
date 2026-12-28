-- 066_customer_login_tokens.sql
-- Emailed one-time sign-in links for the customer portal. Only a SHA-256 hash of
-- each token is stored. Used by POST /api/v1/auth/customer/request-link and /verify.
CREATE TABLE IF NOT EXISTS customer_login_tokens (
  token_hash CHAR(64) PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_customer_login_tokens_user ON customer_login_tokens(user_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servicing_crm_auth') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON customer_login_tokens TO servicing_crm_auth;
  END IF;
END $$;
