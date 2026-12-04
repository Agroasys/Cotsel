-- SPDX-License-Identifier: Apache-2.0
SET LOCAL lock_timeout = '5s';
CREATE TABLE gasless_create_trade_commands (
    command_id UUID PRIMARY KEY,
    handoff_id TEXT NOT NULL UNIQUE REFERENCES settlement_handoffs(handoff_id) ON DELETE RESTRICT,
    application_request_id TEXT NOT NULL CHECK (length(application_request_id) > 0),
    owner_service_id TEXT NOT NULL CHECK (length(owner_service_id) BETWEEN 1 AND 128),
    request_fingerprint TEXT NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
    request_payload JSONB NOT NULL CHECK (jsonb_typeof(request_payload) = 'object' AND request_payload->>'requestId' IS NOT DISTINCT FROM application_request_id),
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','leased','signing','unknown','completed','observed','dead_letter')),
    generation BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
    attempt_count INT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    lease_token UUID,
    lease_expires_at TIMESTAMPTZ,
    signing_started_at TIMESTAMPTZ,
    transaction_hash TEXT CHECK (transaction_hash IS NULL OR transaction_hash ~ '^0x[0-9a-f]{64}$'),
    outcome_status TEXT,
    failure_code TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK ((state = 'leased' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND signing_started_at IS NULL)
        OR (state IN ('signing','unknown','completed','observed') AND signing_started_at IS NOT NULL)
        OR (state IN ('pending','dead_letter') AND signing_started_at IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL)),
    CHECK (state <> 'completed' OR transaction_hash IS NOT NULL),
    CHECK (state <> 'observed' OR (transaction_hash IS NOT NULL AND outcome_status IN ('confirmed','reverted','replaced')))
);
CREATE TABLE gasless_create_trade_attempts (
    event_id BIGSERIAL PRIMARY KEY,
    command_id UUID NOT NULL REFERENCES gasless_create_trade_commands(command_id) ON DELETE RESTRICT,
    event_type TEXT NOT NULL CHECK (event_type IN ('accepted','claimed','retry_scheduled','signing','unknown','completed','observed','dead_letter','redriven')),
    generation BIGINT NOT NULL CHECK (generation >= 0),
    actor TEXT,
    reason TEXT,
    evidence_reference TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (event_type <> 'redriven' OR (actor IS NOT NULL AND reason IS NOT NULL AND evidence_reference IS NOT NULL AND length(actor) BETWEEN 1 AND 128 AND length(reason) BETWEEN 1 AND 64 AND length(evidence_reference) BETWEEN 1 AND 128))
);
CREATE INDEX gasless_create_trade_due ON gasless_create_trade_commands(available_at, created_at, command_id) WHERE state IN ('pending','leased');
CREATE INDEX gasless_create_trade_unresolved ON gasless_create_trade_commands(state, updated_at) WHERE state IN ('signing','unknown','dead_letter');
CREATE INDEX gasless_create_trade_attempt_history ON gasless_create_trade_attempts(command_id, event_id);
CREATE FUNCTION protect_create_trade_command() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'create_trade_command_evidence_immutable'; END IF;
    IF (to_jsonb(NEW) - ARRAY['state','generation','attempt_count','lease_token','lease_expires_at','signing_started_at','transaction_hash','outcome_status','failure_code','available_at','updated_at'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['state','generation','attempt_count','lease_token','lease_expires_at','signing_started_at','transaction_hash','outcome_status','failure_code','available_at','updated_at'])
    THEN RAISE EXCEPTION 'create_trade_command_identity_immutable'; END IF;
    IF OLD.signing_started_at IS NOT NULL AND (NEW.signing_started_at IS DISTINCT FROM OLD.signing_started_at
       OR NEW.generation <> OLD.generation OR NEW.lease_token IS DISTINCT FROM OLD.lease_token
       OR NEW.state NOT IN ('signing','unknown','completed','observed'))
    THEN RAISE EXCEPTION 'create_trade_signing_fence_irreversible'; END IF;
    IF OLD.state IN ('completed','observed') AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'create_trade_terminal_immutable'; END IF;
    IF OLD.transaction_hash IS NOT NULL AND NEW.transaction_hash IS DISTINCT FROM OLD.transaction_hash THEN RAISE EXCEPTION 'create_trade_hash_immutable'; END IF;
    RETURN NEW;
END; $$;
CREATE FUNCTION protect_create_trade_attempt() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'create_trade_attempt_history_immutable'; END; $$;
CREATE TRIGGER create_trade_command_guard BEFORE UPDATE OR DELETE ON gasless_create_trade_commands FOR EACH ROW EXECUTE FUNCTION protect_create_trade_command();
CREATE TRIGGER create_trade_command_no_truncate BEFORE TRUNCATE ON gasless_create_trade_commands FOR EACH STATEMENT EXECUTE FUNCTION protect_create_trade_command();
CREATE TRIGGER create_trade_attempt_guard BEFORE UPDATE OR DELETE ON gasless_create_trade_attempts FOR EACH ROW EXECUTE FUNCTION protect_create_trade_attempt();
CREATE TRIGGER create_trade_attempt_no_truncate BEFORE TRUNCATE ON gasless_create_trade_attempts FOR EACH STATEMENT EXECUTE FUNCTION protect_create_trade_attempt();
REVOKE ALL ON FUNCTION protect_create_trade_command(), protect_create_trade_attempt() FROM PUBLIC;
ALTER TABLE gasless_create_trade_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE gasless_create_trade_commands FORCE ROW LEVEL SECURITY;
ALTER TABLE gasless_create_trade_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE gasless_create_trade_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY create_trade_command_service ON gasless_create_trade_commands USING (current_setting('app.service_name',true)='gateway') WITH CHECK (current_setting('app.service_name',true)='gateway');
CREATE POLICY create_trade_attempt_service ON gasless_create_trade_attempts USING (current_setting('app.service_name',true)='gateway') WITH CHECK (current_setting('app.service_name',true)='gateway');
REVOKE ALL ON gasless_create_trade_commands, gasless_create_trade_attempts FROM PUBLIC;
DO $$ DECLARE runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user',true),'');
BEGIN IF runtime_user IS NULL THEN RAISE EXCEPTION 'app.runtime_db_user is required'; END IF;
EXECUTE format('REVOKE ALL ON gasless_create_trade_commands, gasless_create_trade_attempts FROM %I',runtime_user);
EXECUTE format('REVOKE ALL ON SEQUENCE gasless_create_trade_attempts_event_id_seq FROM %I',runtime_user);
EXECUTE format('GRANT SELECT,INSERT,UPDATE ON gasless_create_trade_commands TO %I',runtime_user);
EXECUTE format('GRANT SELECT,INSERT ON gasless_create_trade_attempts TO %I',runtime_user);
EXECUTE format('GRANT USAGE ON SEQUENCE gasless_create_trade_attempts_event_id_seq TO %I',runtime_user);
END; $$;
