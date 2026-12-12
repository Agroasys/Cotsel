CREATE TABLE relayer_signing_requests (
    request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 128 AND request_id = btrim(request_id)),
    intent_hash TEXT NOT NULL CHECK (intent_hash ~ '^0x[0-9a-f]{64}$'),
    request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    caller_id TEXT NOT NULL CHECK (length(caller_id) BETWEEN 1 AND 128),
    operation TEXT NOT NULL CHECK (operation IN ('create_trade', 'open_dispute', 'cancel_locked_timeout', 'refund_in_transit_timeout', 'finalize_after_dispute_window', 'finalize_after_inspection_acceptance', 'wallet_usdc_transfer')),
    chain_id BIGINT NOT NULL CHECK (chain_id BETWEEN 1 AND 9007199254740991),
    signer_address TEXT NOT NULL CHECK (signer_address ~ '^0x[0-9a-f]{40}$'),
    transaction_nonce BIGINT NOT NULL CHECK (transaction_nonce BETWEEN 0 AND 9007199254740991),
    transaction_type SMALLINT NOT NULL CHECK (transaction_type IN (0, 2)),
    signer_key_fingerprint TEXT NOT NULL CHECK (signer_key_fingerprint ~ '^[0-9a-f]{64}$'),
    authorization_expires_at TIMESTAMPTZ NOT NULL,
    signing_started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (chain_id, signer_address, transaction_nonce)
);

CREATE TABLE relayer_signing_request_events (
    request_id TEXT PRIMARY KEY REFERENCES relayer_signing_requests(request_id),
    outcome TEXT NOT NULL CHECK (outcome IN ('signed', 'unknown')),
    transaction_hash TEXT CHECK (transaction_hash ~ '^0x[0-9a-f]{64}$'),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK ((outcome = 'signed' AND transaction_hash IS NOT NULL)
        OR (outcome = 'unknown' AND transaction_hash IS NULL))
);

CREATE FUNCTION protect_relayer_signing_evidence() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'relayer signing evidence is immutable';
END;
$$;
CREATE TRIGGER relayer_signing_requests_immutable BEFORE UPDATE OR DELETE ON relayer_signing_requests
FOR EACH ROW EXECUTE FUNCTION protect_relayer_signing_evidence();
CREATE TRIGGER relayer_signing_requests_no_truncate BEFORE TRUNCATE ON relayer_signing_requests
FOR EACH STATEMENT EXECUTE FUNCTION protect_relayer_signing_evidence();
CREATE TRIGGER relayer_signing_events_immutable BEFORE UPDATE OR DELETE ON relayer_signing_request_events
FOR EACH ROW EXECUTE FUNCTION protect_relayer_signing_evidence();
CREATE TRIGGER relayer_signing_events_no_truncate BEFORE TRUNCATE ON relayer_signing_request_events
FOR EACH STATEMENT EXECUTE FUNCTION protect_relayer_signing_evidence();
REVOKE ALL ON FUNCTION protect_relayer_signing_evidence() FROM PUBLIC;

ALTER TABLE relayer_signing_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE relayer_signing_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE relayer_signing_request_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE relayer_signing_request_events FORCE ROW LEVEL SECURITY;
CREATE POLICY relayer_signing_requests_service ON relayer_signing_requests
USING (current_setting('app.service_name', true) = 'relayer')
WITH CHECK (current_setting('app.service_name', true) = 'relayer');
CREATE POLICY relayer_signing_events_service ON relayer_signing_request_events
USING (current_setting('app.service_name', true) = 'relayer')
WITH CHECK (current_setting('app.service_name', true) = 'relayer');

REVOKE ALL ON relayer_signing_requests, relayer_signing_request_events FROM PUBLIC;
DO $$
DECLARE runtime_user TEXT := current_setting('app.runtime_db_user', true);
BEGIN
    IF runtime_user IS NULL OR runtime_user = '' THEN
        RAISE EXCEPTION 'app.runtime_db_user is required';
    END IF;
    EXECUTE format('REVOKE ALL ON relayer_signing_requests, relayer_signing_request_events FROM %I', runtime_user);
    EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', runtime_user);
    EXECUTE format('GRANT SELECT, INSERT ON relayer_signing_requests, relayer_signing_request_events TO %I', runtime_user);
END;
$$;
