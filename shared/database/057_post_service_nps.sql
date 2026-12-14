-- Feature #20: automated post-service NPS surveys and the NPS signal for churn scoring.
--
-- queue_post_service_survey(job, portal_url) is called by every backend after
-- job_api completes a job ('update' or 'clock_out' to status completed). It is
-- idempotent and safe to call more than once for the same job.
--
-- Rules, shared by all four backends:
--   * Only standard jobs (not callback return visits) in status 'completed'.
--   * One survey per job, and at most one survey per customer every 30 days.
--   * Honors #19 consent: SMS only to a phone with receives_sms on and
--     notification_preferences.sms_enabled not false; email only when
--     email_enabled is not false. A customer with neither gets no survey.
--   * The survey expires after 7 days; messages go out 1 hour after completion.
--
-- customer_nps_signal(customer) returns the most recent NPS answer from the
-- last 365 days as a health-score factor, or NULL when there is none:
--   promoter (9-10) +10, passive (7-8) 0, detractor (0-6) -20.
BEGIN;

CREATE INDEX IF NOT EXISTS idx_surveys_customer_sent ON surveys(customer_id, sent_at DESC);

CREATE OR REPLACE FUNCTION queue_post_service_survey(target_job uuid, portal_url text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
 j jobs%ROWTYPE;
 new_survey uuid;
 survey_link text;
 sms_target text;
 email_target text;
 send_at timestamptz := now() + interval '1 hour';
BEGIN
 IF target_job IS NULL OR portal_url IS NULL OR btrim(portal_url) = '' THEN RETURN NULL; END IF;

 -- Row lock serializes concurrent calls for the same job.
 SELECT * INTO j FROM jobs WHERE id = target_job FOR UPDATE;
 IF NOT FOUND OR j.status::text <> 'completed' OR j.purpose <> 'standard' THEN RETURN NULL; END IF;
 IF EXISTS (SELECT 1 FROM surveys s WHERE s.job_id = j.id) THEN RETURN NULL; END IF;
 IF EXISTS (SELECT 1 FROM surveys s WHERE s.customer_id = j.customer_id AND s.sent_at > now() - interval '30 days') THEN
  RETURN NULL;
 END IF;

 SELECT ph.phone_number INTO sms_target
 FROM customer_phones ph
 LEFT JOIN notification_preferences p ON p.customer_id = ph.customer_id
 WHERE ph.customer_id = j.customer_id AND ph.receives_sms AND COALESCE(p.sms_enabled, true)
 ORDER BY ph.is_primary DESC NULLS LAST, ph.created_at, ph.id
 LIMIT 1;

 SELECT e.email_address INTO email_target
 FROM customer_emails e
 LEFT JOIN notification_preferences p ON p.customer_id = e.customer_id
 WHERE e.customer_id = j.customer_id AND COALESCE(p.email_enabled, true)
 ORDER BY e.is_primary DESC NULLS LAST, e.created_at, e.id
 LIMIT 1;

 IF email_target IS NULL THEN
  SELECT u.email INTO email_target
  FROM customers c
  JOIN users u ON u.id = c.user_id
  LEFT JOIN notification_preferences p ON p.customer_id = c.id
  WHERE c.id = j.customer_id AND COALESCE(p.email_enabled, true);
 END IF;

 IF sms_target IS NULL AND email_target IS NULL THEN RETURN NULL; END IF;

 INSERT INTO surveys (tenant_id, customer_id, job_id, technician_id, status, sent_at, expires_at)
 VALUES (j.tenant_id, j.customer_id, j.id, j.technician_id, 'sent', now(), now() + interval '7 days')
 RETURNING id INTO new_survey;

 survey_link := rtrim(btrim(portal_url), '/') || '/surveys/' || new_survey;

 IF sms_target IS NOT NULL THEN
  INSERT INTO notification_queue (tenant_id, customer_id, job_id, channel, contact_target, message_content, status, scheduled_for)
  VALUES (j.tenant_id, j.customer_id, j.id, 'SMS', sms_target,
   'How did we do on today''s service? Rate us from 0 to 10: ' || survey_link || ' Reply STOP to opt out.',
   'pending', send_at);
 END IF;

 IF email_target IS NOT NULL THEN
  INSERT INTO notification_queue (tenant_id, customer_id, job_id, channel, contact_target, message_content, status, scheduled_for)
  VALUES (j.tenant_id, j.customer_id, j.id, 'EMAIL', email_target,
   'Thank you for choosing us for today''s service. How likely are you to recommend us to a friend? '
   || 'It takes one click to answer: ' || survey_link,
   'pending', send_at);
 END IF;

 RETURN new_survey;
END $$;

CREATE OR REPLACE FUNCTION customer_nps_signal(target_customer uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
 SELECT jsonb_build_object(
   'score', r.nps_score,
   'category', CASE WHEN r.nps_score >= 9 THEN 'promoter' WHEN r.nps_score >= 7 THEN 'passive' ELSE 'detractor' END,
   'adjustment', CASE WHEN r.nps_score >= 9 THEN 10 WHEN r.nps_score >= 7 THEN 0 ELSE -20 END,
   'respondedAt', r.responded_at,
   'surveyId', s.id)
 FROM survey_responses r
 JOIN surveys s ON s.id = r.survey_id
 WHERE s.customer_id = target_customer
   AND r.nps_score IS NOT NULL
   AND r.responded_at > now() - interval '365 days'
 ORDER BY r.responded_at DESC, r.id DESC
 LIMIT 1
$$;

COMMIT;
