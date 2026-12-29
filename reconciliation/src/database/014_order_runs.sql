-- SPDX-License-Identifier: Apache-2.0

-- Reviews of a whole version 2 deployment. Every reader of reconcile_runs takes its latest run as evidence about
-- version 1 trades, so version 2 runs have their own table. One row is one run: its result, the orders it covers and
-- the signature are written together or not at all. A dead run is never taken over. It stays, and a new one starts.
SET LOCAL lock_timeout = '5s';

CREATE TABLE reconcile_order_runs (
    run_key TEXT PRIMARY KEY CHECK (length(run_key) BETWEEN 1 AND 255),
    chain_id BIGINT NOT NULL CHECK (chain_id > 0),
    escrow_address TEXT NOT NULL CHECK (escrow_address ~ '^0x[a-f0-9]{40}$'),
    status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'ABANDONED')),
    lease_owner TEXT NOT NULL,
    lease_expires_at TIMESTAMPTZ NOT NULL,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    failure TEXT,
    manifest JSONB,
    signature TEXT CHECK (signature ~ '^[A-Za-z0-9+/]+={0,2}$'),
    key_id TEXT,
    CHECK ((status = 'RUNNING') = (finished_at IS NULL)),
    CHECK ((status = 'FAILED') = (failure IS NOT NULL)),
    CHECK ((status = 'COMPLETED') = (manifest IS NOT NULL)
       AND (status = 'COMPLETED') = (signature IS NOT NULL)
       AND (status = 'COMPLETED') = (key_id IS NOT NULL)),
    CHECK (manifest IS NULL OR COALESCE(
        manifest->>'runKey' = run_key AND manifest->>'keyId' = key_id
        AND manifest->>'chainId' = chain_id::text AND manifest->>'escrowAddress' = escrow_address, FALSE))
);
CREATE UNIQUE INDEX uq_reconcile_order_runs_running
    ON reconcile_order_runs(chain_id, escrow_address) WHERE status = 'RUNNING';
CREATE INDEX idx_reconcile_order_runs_completed
    ON reconcile_order_runs(chain_id, escrow_address, finished_at DESC) WHERE status = 'COMPLETED';

CREATE FUNCTION protect_reconcile_order_run() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP IN ('DELETE', 'TRUNCATE') OR OLD.status <> 'RUNNING'
       OR ROW(NEW.run_key, NEW.chain_id, NEW.escrow_address, NEW.lease_owner, NEW.started_at)
          IS DISTINCT FROM ROW(OLD.run_key, OLD.chain_id, OLD.escrow_address, OLD.lease_owner, OLD.started_at)
    THEN
        RAISE EXCEPTION 'order run history is immutable' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER reconcile_order_runs_history
    BEFORE UPDATE OR DELETE ON reconcile_order_runs
    FOR EACH ROW EXECUTE FUNCTION protect_reconcile_order_run();
CREATE TRIGGER reconcile_order_runs_no_truncate
    BEFORE TRUNCATE ON reconcile_order_runs
    FOR EACH STATEMENT EXECUTE FUNCTION protect_reconcile_order_run();

DO $$
DECLARE runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user', true), '');
BEGIN
    IF runtime_user IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON reconcile_order_runs TO %I', runtime_user);
    END IF;
END
$$;
ALTER TABLE reconcile_order_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconcile_order_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY reconcile_order_runs_service ON reconcile_order_runs
    USING (current_app_service_name() = 'reconciliation')
    WITH CHECK (current_app_service_name() = 'reconciliation');
