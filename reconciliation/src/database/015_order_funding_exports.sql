-- SPDX-License-Identifier: Apache-2.0

-- What the application signed for the version 2 orders, as this service accepted it. An export only grows: an order
-- that was named once stays, with the same funding. Both tables are append-only, so a later export is compared with
-- everything that was accepted before.
SET LOCAL lock_timeout = '5s';

CREATE TABLE reconcile_order_funding_exports (
    export_id UUID PRIMARY KEY,
    chain_id BIGINT NOT NULL CHECK (chain_id > 0),
    escrow_address TEXT NOT NULL CHECK (escrow_address ~ '^0x[a-f0-9]{40}$'),
    cutoff TIMESTAMPTZ NOT NULL,
    records_digest TEXT NOT NULL CHECK (records_digest ~ '^[a-f0-9]{64}$'),
    record_count INTEGER NOT NULL CHECK (record_count >= 0),
    key_id TEXT NOT NULL,
    storage_version TEXT,
    accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (chain_id, escrow_address, cutoff)
);
CREATE TABLE reconcile_order_funding_records (
    chain_id BIGINT NOT NULL,
    escrow_address TEXT NOT NULL,
    order_key TEXT NOT NULL CHECK (order_key ~ '^0x[a-f0-9]{64}$'),
    funding_digest TEXT NOT NULL CHECK (funding_digest ~ '^[a-f0-9]{64}$'),
    first_export_id UUID NOT NULL REFERENCES reconcile_order_funding_exports(export_id),
    PRIMARY KEY (chain_id, escrow_address, order_key)
);

CREATE FUNCTION protect_reconcile_order_funding() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'order funding history is immutable' USING ERRCODE = 'check_violation';
END;
$$;
CREATE TRIGGER reconcile_order_funding_exports_history
    BEFORE UPDATE OR DELETE OR TRUNCATE ON reconcile_order_funding_exports
    FOR EACH STATEMENT EXECUTE FUNCTION protect_reconcile_order_funding();
CREATE TRIGGER reconcile_order_funding_records_history
    BEFORE UPDATE OR DELETE OR TRUNCATE ON reconcile_order_funding_records
    FOR EACH STATEMENT EXECUTE FUNCTION protect_reconcile_order_funding();

-- Which export a run reviewed. A failed run may be repeated with the same export, a finished one may not.
ALTER TABLE reconcile_order_runs
    ADD COLUMN export_id UUID REFERENCES reconcile_order_funding_exports(export_id),
    ADD CONSTRAINT reconcile_order_runs_export CHECK (status <> 'COMPLETED' OR COALESCE(
        manifest->'fundingExport'->>'exportId' = export_id::text, FALSE)) NOT VALID;
CREATE UNIQUE INDEX uq_reconcile_order_runs_export
    ON reconcile_order_runs(export_id) WHERE status = 'COMPLETED';

CREATE OR REPLACE FUNCTION protect_reconcile_order_run() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP IN ('DELETE', 'TRUNCATE') OR OLD.status <> 'RUNNING'
       OR ROW(NEW.run_key, NEW.chain_id, NEW.escrow_address, NEW.lease_owner, NEW.started_at, NEW.export_id)
          IS DISTINCT FROM
          ROW(OLD.run_key, OLD.chain_id, OLD.escrow_address, OLD.lease_owner, OLD.started_at, OLD.export_id)
    THEN
        RAISE EXCEPTION 'order run history is immutable' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

DO $$
DECLARE runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user', true), '');
BEGIN
    IF runtime_user IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT ON reconcile_order_funding_exports, reconcile_order_funding_records TO %I',
            runtime_user);
    END IF;
END
$$;
ALTER TABLE reconcile_order_funding_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconcile_order_funding_exports FORCE ROW LEVEL SECURITY;
CREATE POLICY reconcile_order_funding_exports_service ON reconcile_order_funding_exports
    USING (current_app_service_name() = 'reconciliation')
    WITH CHECK (current_app_service_name() = 'reconciliation');
ALTER TABLE reconcile_order_funding_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconcile_order_funding_records FORCE ROW LEVEL SECURITY;
CREATE POLICY reconcile_order_funding_records_service ON reconcile_order_funding_records
    USING (current_app_service_name() = 'reconciliation')
    WITH CHECK (current_app_service_name() = 'reconciliation');
