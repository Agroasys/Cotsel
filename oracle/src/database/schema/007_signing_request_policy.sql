-- Stop Oracle mutation workers before applying this transactional migration.
SET LOCAL lock_timeout='5s';
ALTER TABLE oracle_triggers
 ADD COLUMN signing_request_id text,
 ADD COLUMN signing_intent_hash text,
 ADD COLUMN signing_transaction_nonce bigint,
 ADD COLUMN signing_policy_digest text;
-- Historical dispatches have no reconstructable request. Never grant them a new signing identity.
UPDATE oracle_triggers SET signing_request_id='legacy:' || idempotency_key WHERE dispatch_started_at IS NOT NULL;
ALTER TABLE oracle_triggers ADD CONSTRAINT oracle_signing_claim_shape CHECK ((
 (signing_request_id IS NULL AND signing_intent_hash IS NULL AND signing_transaction_nonce IS NULL AND signing_policy_digest IS NULL)
 OR (dispatch_started_at IS NOT NULL AND signing_request_id LIKE 'legacy:%' AND signing_intent_hash IS NULL AND signing_transaction_nonce IS NULL AND signing_policy_digest IS NULL)
 OR (dispatch_started_at IS NOT NULL AND signing_request_id ~ '^oracle:[0-9a-f]{64}$'
   AND signing_intent_hash ~ '^0x[0-9a-f]{64}$' AND signing_transaction_nonce >= 0
   AND signing_policy_digest ~ '^[0-9a-f]{64}$'
   AND signing_intent_hash IS NOT NULL AND signing_transaction_nonce IS NOT NULL AND signing_policy_digest IS NOT NULL)
) IS TRUE);
CREATE UNIQUE INDEX oracle_signing_request_identity ON oracle_triggers(signing_request_id) WHERE signing_request_id IS NOT NULL;
CREATE UNIQUE INDEX oracle_signing_nonce_identity ON oracle_triggers(dispatch_signer_scope,signing_transaction_nonce) WHERE signing_transaction_nonce IS NOT NULL;
CREATE FUNCTION protect_oracle_signing_claim() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='TRUNCATE' THEN RAISE EXCEPTION 'oracle_signing_history_is_retained'; END IF;
 IF TG_OP='INSERT' AND NEW.signing_request_id IS NOT NULL THEN RAISE EXCEPTION 'oracle_signing_requires_existing_dispatch'; END IF;
 IF TG_OP='UPDATE' THEN
  IF OLD.signing_request_id IS NOT NULL AND
   ROW(NEW.signing_request_id,NEW.signing_intent_hash,NEW.signing_transaction_nonce,NEW.signing_policy_digest)
   IS DISTINCT FROM ROW(OLD.signing_request_id,OLD.signing_intent_hash,OLD.signing_transaction_nonce,OLD.signing_policy_digest)
   THEN RAISE EXCEPTION 'oracle_signing_claim_is_immutable'; END IF;
  IF OLD.dispatch_started_at IS NOT NULL AND
   ROW(NEW.idempotency_key,NEW.trigger_type,NEW.trade_id,NEW.funded_binding)
   IS DISTINCT FROM ROW(OLD.idempotency_key,OLD.trigger_type,OLD.trade_id,OLD.funded_binding)
   THEN RAISE EXCEPTION 'oracle_signing_command_is_immutable'; END IF;
  IF OLD.signing_request_id IS NULL AND NEW.signing_request_id IS NOT NULL AND
   (OLD.dispatch_started_at IS NULL OR NEW.signing_request_id LIKE 'legacy:%')
   THEN RAISE EXCEPTION 'oracle_signing_requires_existing_dispatch'; END IF;
 END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION protect_oracle_signing_claim() FROM PUBLIC;
CREATE TRIGGER oracle_signing_claim_guard BEFORE INSERT OR UPDATE ON oracle_triggers FOR EACH ROW EXECUTE FUNCTION protect_oracle_signing_claim();
CREATE TRIGGER oracle_signing_retention_guard BEFORE TRUNCATE ON oracle_triggers FOR EACH STATEMENT EXECUTE FUNCTION protect_oracle_signing_claim();
