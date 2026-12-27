-- SPDX-License-Identifier: Apache-2.0
-- Order escrow V2 instructions. One row is one instruction, whichever service sends it.
SET LOCAL lock_timeout = '5s';
CREATE TABLE order_v2_commands (
 command_id UUID PRIMARY KEY,
 owner_service_id TEXT NOT NULL CHECK (owner_service_id <> ''),
 source_operation_id TEXT NOT NULL CHECK (source_operation_id <> ''),
 -- Another operation asked for exactly this instruction while it was live. This row only remembers its id.
 alias_of UUID REFERENCES order_v2_commands(command_id),
 -- This row was stored as already ended and never was an instruction to carry out.
 born_ended BOOLEAN NOT NULL DEFAULT FALSE,
 chain_id BIGINT NOT NULL CHECK (chain_id > 0),
 escrow_address TEXT NOT NULL CHECK (escrow_address ~ '^0x[0-9a-f]{40}$'),
 order_key TEXT NOT NULL CHECK (order_key ~ '^0x[0-9a-f]{64}$'),
 action TEXT NOT NULL,
 action_key TEXT NOT NULL,
 executor TEXT NOT NULL CHECK (executor IN ('oracle','relayer')),
 effect TEXT NOT NULL CHECK (effect IN ('fund','payout','protect','record')),
 instruction JSONB NOT NULL,
 instruction_digest TEXT NOT NULL CHECK (instruction_digest ~ '^0x[0-9a-f]{64}$'),
 -- Chain time when the request arrived. It decides whether a dispute was raised in time.
 received_at_chain_time BIGINT NOT NULL CHECK (received_at_chain_time > 0),
 -- waiting: nothing is signed. sending: an executor may be using its key. submitted: the hash is known.
 -- refused: the contract can never accept it. withdrawn: replaced or taken back before it was signed.
 state TEXT NOT NULL DEFAULT 'waiting'
  CHECK (state IN ('waiting','sending','submitted','finalized','reverted','refused','withdrawn')),
 refusal TEXT,
 reason TEXT,
 attempt_token UUID,
 sending_started_at TIMESTAMPTZ,
 signer_address TEXT CHECK (signer_address IS NULL OR signer_address ~ '^0x[0-9a-f]{40}$'),
 transaction_nonce BIGINT CHECK (transaction_nonce IS NULL OR transaction_nonce >= 0),
 transaction_hash TEXT UNIQUE CHECK (transaction_hash IS NULL OR transaction_hash ~ '^0x[0-9a-f]{64}$'),
 signed_transaction TEXT,
 -- Another transaction may take the nonce of this one, or took it already.
 gives_way BOOLEAN NOT NULL DEFAULT FALSE CHECK (NOT gives_way OR state='submitted'),
 earlier_hashes TEXT[] NOT NULL DEFAULT '{}',
 -- For each lost transaction, the final one that both nodes saw with its nonce. Entries are only added.
 nonce_replacements JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(nonce_replacements) = 'array'),
 -- Attempts that ended without effect. The Oracle needs a new request after each of them.
 ended_attempts INTEGER NOT NULL DEFAULT 0 CHECK (ended_attempts >= 0),
 -- Operations that wait to replace this one, in their order of arrival. Only the last one may do it.
 replacements TEXT[] NOT NULL DEFAULT '{}',
 evidence JSONB,
 -- The time of the insert under the lock of the order, so a later row always has a later time.
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE (owner_service_id, source_operation_id),
 CHECK (alias_of IS NULL OR born_ended),
 CHECK (NOT born_ended OR state = 'withdrawn'),
 CHECK ((state IN ('sending','submitted')) = (attempt_token IS NOT NULL)),
 CHECK (state NOT IN ('submitted','finalized','reverted') OR transaction_hash IS NOT NULL),
 CHECK ((state IN ('finalized','reverted')) = (evidence IS NOT NULL))
);
-- Per service, because a service that only claims to own an order must not block its real owner.
CREATE UNIQUE INDEX order_v2_one_live_command_per_action ON order_v2_commands(owner_service_id,action_key)
 WHERE state IN ('waiting','sending','submitted');
-- Two payments of one order can never be in flight together, even if their actions differ.
CREATE UNIQUE INDEX order_v2_one_payout_in_flight ON order_v2_commands(chain_id,escrow_address,order_key)
 WHERE effect = 'payout' AND state IN ('sending','submitted');
CREATE INDEX order_v2_commands_order ON order_v2_commands(chain_id,escrow_address,order_key,created_at);
CREATE INDEX order_v2_commands_signer ON order_v2_commands(signer_address,transaction_nonce)
 WHERE state IN ('sending','submitted');

CREATE FUNCTION guard_order_v2_command() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE changing TEXT[] := ARRAY['state','refusal','reason','attempt_token','sending_started_at',
 'signer_address','transaction_nonce','transaction_hash','signed_transaction','gives_way','earlier_hashes',
 'nonce_replacements', 'ended_attempts','replacements','evidence','updated_at'];
BEGIN
 IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'order_v2_command_history_immutable'; END IF;
 IF (to_jsonb(NEW) - changing) IS DISTINCT FROM (to_jsonb(OLD) - changing)
 THEN RAISE EXCEPTION 'order_v2_command_identity_immutable'; END IF;
 IF OLD.state IN ('finalized','reverted','refused','withdrawn')
 THEN RAISE EXCEPTION 'order_v2_command_terminal'; END IF;
 IF OLD.transaction_hash IS NOT NULL AND NEW.transaction_hash IS DISTINCT FROM OLD.transaction_hash
  AND NOT OLD.transaction_hash = ANY(NEW.earlier_hashes)
 THEN RAISE EXCEPTION 'order_v2_command_hash_lost'; END IF;
 IF NOT NEW.nonce_replacements @> OLD.nonce_replacements
 THEN RAISE EXCEPTION 'order_v2_command_evidence_lost'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER order_v2_command_guard BEFORE UPDATE OR DELETE ON order_v2_commands
 FOR EACH ROW EXECUTE FUNCTION guard_order_v2_command();
CREATE TRIGGER order_v2_command_truncate_guard BEFORE TRUNCATE ON order_v2_commands
 FOR EACH STATEMENT EXECUTE FUNCTION guard_order_v2_command();

ALTER TABLE order_v2_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_v2_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY order_v2_commands_service ON order_v2_commands
 USING (current_app_service_name()='gateway') WITH CHECK (current_app_service_name()='gateway');
DO $$ DECLARE runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user',true),'');
BEGIN IF runtime_user IS NOT NULL THEN
 EXECUTE format('GRANT SELECT,INSERT,UPDATE ON order_v2_commands TO %I',runtime_user);
END IF; END $$;
