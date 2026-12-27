-- SPDX-License-Identifier: Apache-2.0

-- Incidents of version 2 orders. A version 2 order has no numeric trade id, so version 1 rows cannot hold it.
-- Each incident keeps its own row. A new difference after a release opens the next episode.
SET LOCAL lock_timeout = '5s';

CREATE TABLE reconcile_order_containments (
    incident_reference TEXT PRIMARY KEY CHECK (incident_reference ~ '^RECON-[0-9]{8}-[A-F0-9]{8}$'),
    chain_id BIGINT NOT NULL CHECK (chain_id > 0),
    escrow_address TEXT NOT NULL CHECK (escrow_address ~ '^0x[a-f0-9]{40}$'),
    order_key TEXT NOT NULL CHECK (order_key ~ '^0x[a-f0-9]{64}$'),
    episode INTEGER NOT NULL CHECK (episode > 0),
    state TEXT NOT NULL CHECK (state IN ('CONTAINED', 'RECONCILED_PENDING_APPROVAL', 'RELEASED')),
    codes TEXT[] NOT NULL CHECK (cardinality(codes) > 0),
    -- Every difference that both witnesses reported in this incident, with its checkpoint.
    findings JSONB NOT NULL CHECK (jsonb_typeof(findings) = 'array'),
    last_reviewed_block BIGINT NOT NULL CHECK (last_reviewed_block > 0),
    pause_observed_block BIGINT CHECK (pause_observed_block > 0),
    opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cleared_at TIMESTAMPTZ,
    approval JSONB,
    approval_tx_hash TEXT UNIQUE CHECK (approval_tx_hash ~ '^0x[a-f0-9]{64}$'),
    released_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (chain_id, escrow_address, order_key, episode),
    CHECK ((state = 'CONTAINED') = (cleared_at IS NULL)),
    CHECK ((state = 'RELEASED') = (released_at IS NOT NULL)),
    CHECK (state <> 'RELEASED' OR (
        approval IS NOT NULL AND approval_tx_hash IS NOT NULL AND pause_observed_block IS NOT NULL))
);
CREATE UNIQUE INDEX uq_reconcile_order_containments_open
    ON reconcile_order_containments(chain_id, escrow_address, order_key) WHERE state <> 'RELEASED';

CREATE FUNCTION protect_reconcile_order_containment() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' OR OLD.state = 'RELEASED'
       OR (NEW.state = 'RELEASED' AND OLD.state <> 'RECONCILED_PENDING_APPROVAL')
       OR ROW(NEW.incident_reference, NEW.chain_id, NEW.escrow_address, NEW.order_key, NEW.episode, NEW.opened_at)
          IS DISTINCT FROM
          ROW(OLD.incident_reference, OLD.chain_id, OLD.escrow_address, OLD.order_key, OLD.episode, OLD.opened_at)
    THEN
        RAISE EXCEPTION 'order containment history is immutable' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER reconcile_order_containments_history
    BEFORE UPDATE OR DELETE ON reconcile_order_containments
    FOR EACH ROW EXECUTE FUNCTION protect_reconcile_order_containment();

DO $$
DECLARE runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user', true), '');
BEGIN
    IF runtime_user IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON reconcile_order_containments TO %I', runtime_user);
    END IF;
END
$$;
ALTER TABLE reconcile_order_containments ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconcile_order_containments FORCE ROW LEVEL SECURITY;
CREATE POLICY reconcile_order_containments_service ON reconcile_order_containments
    USING (current_app_service_name() = 'reconciliation')
    WITH CHECK (current_app_service_name() = 'reconciliation');
