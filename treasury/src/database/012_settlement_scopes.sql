-- Version 1 and order escrow V2 are exported and closed apart, so that a problem in one does not hold the other.
SET LOCAL lock_timeout = '5s';

-- Every earlier export left version 2 out.
ALTER TABLE treasury_export_jobs
    ADD COLUMN scope VARCHAR(2) NOT NULL DEFAULT 'V1' CHECK (scope IN ('V1', 'V2'));
CREATE FUNCTION protect_treasury_export_scope() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.scope IS DISTINCT FROM OLD.scope THEN
        RAISE EXCEPTION 'treasury_export_job_identity_is_immutable';
    END IF;
    RETURN NEW;
END;
$$;
-- The limits of 010, for each version on its own: exports of one version do not use up those of the other.
CREATE OR REPLACE FUNCTION bound_treasury_export_storage() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        PERFORM pg_advisory_xact_lock(20261102, 896);
        IF EXISTS (SELECT 1 FROM public.treasury_export_jobs WHERE caller_id=NEW.caller_id AND idempotency_key_hash=NEW.idempotency_key_hash) THEN
            RETURN NEW;
        END IF;
        IF (SELECT count(*) FROM public.treasury_export_jobs WHERE scope=NEW.scope AND caller_id=NEW.caller_id) >= 10
           OR (SELECT count(*) FROM public.treasury_export_jobs WHERE scope=NEW.scope) >= 100 THEN
            RAISE EXCEPTION 'treasury_export_storage_budget_exceeded';
        END IF;
    ELSIF NEW.attempt > 3 THEN
        RAISE EXCEPTION 'treasury_export_attempt_budget_exceeded';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER treasury_export_job_scope BEFORE UPDATE ON treasury_export_jobs
    FOR EACH ROW EXECUTE FUNCTION protect_treasury_export_scope();

-- The evidence that allowed a close, for one scope or for the whole period (ALL). Closing one scope does not close
-- the period: that needs every scope, and reads all evidence again. A row is never changed.
CREATE TABLE accounting_period_scope_closes (
    id SERIAL PRIMARY KEY,
    accounting_period_id INT NOT NULL REFERENCES accounting_periods(id) ON DELETE RESTRICT,
    scope VARCHAR(3) NOT NULL CHECK (scope IN ('V1', 'V2', 'ALL')),
    closed_by TEXT NOT NULL CHECK (length(closed_by) > 0),
    close_reason TEXT,
    close_packet JSONB NOT NULL CHECK (COALESCE(close_packet->'ready_for_close' = 'true'::jsonb, false)),
    closed_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (accounting_period_id, scope)
);

DO $$
DECLARE
    runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user', true), '');
BEGIN
    IF runtime_user IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT ON TABLE accounting_period_scope_closes TO %I', runtime_user);
        EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE accounting_period_scope_closes_id_seq TO %I', runtime_user);
    END IF;
END $$;

ALTER TABLE accounting_period_scope_closes ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounting_period_scope_closes FORCE ROW LEVEL SECURITY;
CREATE POLICY accounting_period_scope_closes_service_isolation ON accounting_period_scope_closes
    FOR ALL
    USING (current_app_service_name() = 'treasury')
    WITH CHECK (current_app_service_name() = 'treasury');
