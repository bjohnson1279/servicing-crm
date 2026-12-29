-- Emails to customers when a visit is requested, booked, moved or cancelled.
--
-- A trigger on jobs queues them, so they cover every way a visit changes: customers online
-- (booking_api), the dispatch board, staff booking and all four backends.
--
--   requested  a new customer asked for a visit online and the office has not confirmed it
--   booked     a visit became scheduled; also sent, worded as a move, when its time changes
--   cancelled  a visit the customer had been told about was cancelled
--
-- visit_notices holds what the customer was last told about each visit. An email goes out only
-- when that is no longer true, so moving a card back and forth on the dispatch board sends nothing.
--
-- Not emailed here:
--   * Draft visits that staff create. The customer hears when they are scheduled.
--   * Return visits: the callback workflow sends its own messages.
--   * Recurring visits when job generation creates them: it queues its own message.
--     Moving or cancelling one is emailed here.
--   * Visits in the past, and customers who turned email off.
BEGIN;

ALTER TABLE notification_queue ADD COLUMN IF NOT EXISTS subject varchar(200);

CREATE TABLE IF NOT EXISTS visit_notices (
  job_id uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  state varchar(12) NOT NULL CHECK (state IN ('requested', 'booked', 'cancelled')),
  visit_start timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Records what the customer is being told and queues the email.
CREATE OR REPLACE FUNCTION visit_notice(j jobs, new_state text, starts timestamptz, moved boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
 zone text := visit_local_zone(j.tenant_id);
 target text;
 visit text;
 subject text;
 message text;
BEGIN
 INSERT INTO visit_notices AS v (job_id, state, visit_start) VALUES (j.id, new_state, starts)
 ON CONFLICT (job_id) DO UPDATE SET state = excluded.state, visit_start = excluded.visit_start, updated_at = now();

 IF NOT coalesce((SELECT p.email_enabled FROM notification_preferences p WHERE p.customer_id = j.customer_id), true) THEN RETURN; END IF;
 SELECT e.email_address INTO target FROM customer_emails e WHERE e.customer_id = j.customer_id
 ORDER BY e.is_primary DESC NULLS LAST, e.created_at, e.id LIMIT 1;
 IF target IS NULL THEN
  SELECT u.email INTO target FROM customers c JOIN users u ON u.id = c.user_id WHERE c.id = j.customer_id;
 END IF;
 IF target IS NULL THEN RETURN; END IF;

 visit := to_char(starts AT TIME ZONE zone, 'FMDay, FMMonth FMDD')
  || CASE WHEN j.scheduled_end > j.scheduled_start
      THEN to_char(starts AT TIME ZONE zone, '", from "FMHH12:MI AM') || to_char((starts + (j.scheduled_end - j.scheduled_start)) AT TIME ZONE zone, '" to "FMHH12:MI AM')
      ELSE to_char(starts AT TIME ZONE zone, '" at "FMHH12:MI AM') END
  || coalesce(', at ' || (SELECT p.address FROM properties p WHERE p.id = j.property_id), '');
 CASE
  WHEN new_state = 'cancelled' THEN
   subject := 'Your service visit is canceled';
   message := 'Your service visit is canceled. It was set for ' || visit || E'.\n\nTo book another visit, sign in to the customer portal or contact us.';
  WHEN new_state = 'requested' THEN
   subject := CASE WHEN moved THEN 'Your visit request has moved' ELSE 'We received your visit request' END;
   message := CASE WHEN moved THEN 'Your visit request has moved to ' ELSE 'We received your request for a service visit on ' END || visit
    || E'.\n\nWe are holding this time and will email you when it is confirmed.';
  ELSE
   subject := CASE WHEN moved THEN 'Your service visit has moved' ELSE 'Your service visit is booked' END;
   message := CASE WHEN moved THEN 'Your service visit has moved to ' ELSE 'Your service visit is booked for ' END || visit
    || E'.\n\nIf you need to reschedule or cancel, sign in to the customer portal or contact us.';
 END CASE;
 INSERT INTO notification_queue (tenant_id, customer_id, job_id, channel, contact_target, subject, message_content, status, scheduled_for)
 SELECT j.tenant_id, j.customer_id, j.id, 'EMAIL', target, subject, message || E'\n\n' || t.name, 'pending', now() FROM tenants t WHERE t.id = j.tenant_id;
END $$;

CREATE OR REPLACE FUNCTION jobs_visit_notice() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 told visit_notices%ROWTYPE;
BEGIN
 IF NEW.purpose = 'return_visit' THEN RETURN NULL; END IF;
 IF TG_OP = 'INSERT' THEN
  IF NEW.status = 'scheduled' AND NEW.scheduled_start > now() THEN
   IF NEW.contract_id IS NULL THEN PERFORM visit_notice(NEW, 'booked', NEW.scheduled_start, false);
   ELSE INSERT INTO visit_notices (job_id, state, visit_start) VALUES (NEW.id, 'booked', NEW.scheduled_start);
   END IF;
  END IF;
  RETURN NULL;
 END IF;
 IF (NEW.status, NEW.scheduled_start) IS NOT DISTINCT FROM (OLD.status, OLD.scheduled_start) THEN RETURN NULL; END IF;

 -- Messages still waiting to go out describe a visit that has changed.
 IF NEW.status = 'cancelled' OR NEW.scheduled_start IS DISTINCT FROM OLD.scheduled_start THEN
  UPDATE notification_queue SET status = 'cancelled' WHERE job_id = NEW.id AND status = 'pending';
 END IF;

 SELECT * INTO told FROM visit_notices WHERE job_id = NEW.id;
 -- Visits scheduled before this migration.
 IF told.job_id IS NULL AND OLD.status = 'scheduled' AND OLD.scheduled_start IS NOT NULL THEN
  told.state := 'booked';
  told.visit_start := OLD.scheduled_start;
 END IF;

 IF NEW.status = 'cancelled' THEN
  IF told.state IN ('requested', 'booked') AND told.visit_start > now() THEN
   PERFORM visit_notice(NEW, 'cancelled', told.visit_start, false);
  END IF;
 ELSIF NEW.scheduled_start > now() THEN
  IF NEW.status = 'scheduled' AND (told.state, told.visit_start) IS DISTINCT FROM ('booked', NEW.scheduled_start) THEN
   PERFORM visit_notice(NEW, 'booked', NEW.scheduled_start, coalesce(told.state = 'booked', false));
  ELSIF NEW.status = 'draft' AND told.state = 'requested' AND told.visit_start <> NEW.scheduled_start THEN
   PERFORM visit_notice(NEW, 'requested', NEW.scheduled_start, true);
  END IF;
 END IF;
 RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS jobs_visit_notice ON jobs;
CREATE TRIGGER jobs_visit_notice AFTER INSERT OR UPDATE OF status, scheduled_start ON jobs
 FOR EACH ROW EXECUTE FUNCTION jobs_visit_notice();

DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servicing_crm_runtime') THEN
  GRANT EXECUTE ON FUNCTION visit_notice(jobs, text, timestamptz, boolean) TO servicing_crm_runtime;
  GRANT SELECT, INSERT, UPDATE ON visit_notices TO servicing_crm_runtime;
  GRANT SELECT, INSERT, UPDATE ON notification_queue TO servicing_crm_runtime;
 END IF;
END $$;

COMMIT;
