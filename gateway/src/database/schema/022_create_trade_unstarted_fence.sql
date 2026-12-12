-- SPDX-License-Identifier: Apache-2.0
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION protect_create_trade_command() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'create_trade_command_evidence_immutable'; END IF;
    IF (to_jsonb(NEW) - ARRAY['state','generation','attempt_count','lease_token','lease_expires_at','signing_started_at','transaction_hash','outcome_status','failure_code','available_at','updated_at'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['state','generation','attempt_count','lease_token','lease_expires_at','signing_started_at','transaction_hash','outcome_status','failure_code','available_at','updated_at'])
    THEN RAISE EXCEPTION 'create_trade_command_identity_immutable'; END IF;
    IF OLD.signing_started_at IS NOT NULL AND (NEW.signing_started_at IS DISTINCT FROM OLD.signing_started_at
       OR NEW.generation <> OLD.generation OR NEW.lease_token IS DISTINCT FROM OLD.lease_token
       OR NEW.state NOT IN ('signing','unknown','completed','observed'))
       AND NOT ((
          -- Only the live owner may release a fence for an attempt that never invoked the executor.
          OLD.state = 'signing' AND OLD.lease_expires_at > clock_timestamp()
          AND NEW.state IN ('pending','dead_letter')
          AND NEW.generation = OLD.generation AND NEW.attempt_count = OLD.attempt_count
          AND NEW.signing_started_at IS NULL AND NEW.lease_token IS NULL AND NEW.lease_expires_at IS NULL
          AND OLD.transaction_hash IS NULL AND NEW.transaction_hash IS NULL AND NEW.outcome_status IS NULL
          AND NEW.failure_code IS NOT NULL
          AND NEW.failure_code IN ('pre_signing_validation','pre_signing_unavailable')
          AND NOT EXISTS (
              SELECT 1 FROM public.gasless_nonce_reservations n
              WHERE n.resource_type = 'settlement_handoff' AND n.resource_id = OLD.handoff_id
                AND n.operation = 'create_trade'
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.gasless_transaction_outcomes o
              WHERE o.resource_type = 'settlement_handoff' AND o.resource_id = OLD.handoff_id
                AND o.operation = 'create_trade'
          )
       ) IS TRUE)
    THEN RAISE EXCEPTION 'create_trade_signing_fence_irreversible'; END IF;
    IF OLD.state IN ('completed','observed') AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'create_trade_terminal_immutable'; END IF;
    IF OLD.transaction_hash IS NOT NULL AND NEW.transaction_hash IS DISTINCT FROM OLD.transaction_hash THEN RAISE EXCEPTION 'create_trade_hash_immutable'; END IF;
    RETURN NEW;
END; $$;
