-- SPDX-License-Identifier: Apache-2.0

-- Keep legacy rows and writers compatible while persisting new intent envelopes.
-- All existing values are NULL. Enforce writes without an up-front table scan.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.reconcile_alert_outbox
    ADD COLUMN envelope JSONB,
    ADD CONSTRAINT reconcile_alert_outbox_envelope_shape CHECK (
        envelope IS NULL OR (
            jsonb_typeof(envelope) = 'object'
            AND envelope ?& ARRAY[
                'eventId', 'type', 'schemaVersion', 'producer', 'settlementId',
                'orderingKey', 'occurredAt', 'payload'
            ]
        )
    ) NOT VALID;

CREATE FUNCTION public.protect_reconcile_alert_outbox_envelope() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF OLD.envelope IS NOT NULL AND NEW.envelope IS DISTINCT FROM OLD.envelope THEN
        RAISE EXCEPTION 'reconcile_alert_outbox envelope is immutable once written'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER reconcile_alert_outbox_envelope_immutable
    BEFORE UPDATE OF envelope ON public.reconcile_alert_outbox
    FOR EACH ROW EXECUTE FUNCTION public.protect_reconcile_alert_outbox_envelope();
