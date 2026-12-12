-- SPDX-License-Identifier: Apache-2.0
SET LOCAL lock_timeout = '5s';

CREATE TABLE governance_alert_outbox (
    request_id TEXT NOT NULL,
    block_hash TEXT NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
    classification TEXT NOT NULL CHECK (classification IN ('unmatched', 'intent_mismatch', 'late_broadcast')),
    retry_after TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (request_id, block_hash, classification)
);

CREATE INDEX idx_governance_alert_outbox_due ON governance_alert_outbox (retry_after);

ALTER TABLE governance_alert_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE governance_alert_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY governance_alert_outbox_service ON governance_alert_outbox
    USING (current_setting('app.service_name', true) = 'gateway')
    WITH CHECK (current_setting('app.service_name', true) = 'gateway');
REVOKE ALL ON governance_alert_outbox FROM PUBLIC;

DO $$
DECLARE runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user', true), '');
BEGIN
    IF runtime_user IS NULL THEN
        RAISE EXCEPTION 'app.runtime_db_user is required';
    END IF;
    EXECUTE format('REVOKE ALL ON governance_alert_outbox FROM %I', runtime_user);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON governance_alert_outbox TO %I', runtime_user);
    EXECUTE format('GRANT UPDATE (retry_after) ON governance_alert_outbox TO %I', runtime_user);
END $$;
