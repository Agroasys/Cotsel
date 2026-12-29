-- Order escrow V2: what happens to a fee event that left the chain, or that Treasury could not book by itself.
--
-- The original rows are never edited. A person proposes one resolution, another person decides, and both are kept.
-- No resolution declares anything reconciled: the only ones that change the books either book the exact amount of the
-- event, or take back entries that nothing has paid out.
SET LOCAL lock_timeout = '5s';

-- A quarantined fee and a withdrawal have no ledger entry, and they can leave the chain like any other event.
ALTER TABLE treasury_chain_reorg_events
    ALTER COLUMN ledger_entry_id DROP NOT NULL,
    ADD COLUMN order_v2_fee_event_id INT REFERENCES treasury_order_v2_fee_events(id) ON DELETE RESTRICT,
    ADD CONSTRAINT treasury_chain_reorg_events_subject
        CHECK (num_nonnulls(ledger_entry_id, order_v2_fee_event_id) = 1);

CREATE TABLE treasury_order_v2_resolutions (
    id SERIAL PRIMARY KEY,
    order_v2_fee_event_id INT NOT NULL REFERENCES treasury_order_v2_fee_events(id) ON DELETE RESTRICT,
    action VARCHAR(16) NOT NULL
        CHECK (action IN ('RESTORE', 'ADJUST', 'REVERSE', 'REBIND_SWEEP', 'ESCALATE', 'KEEP_QUARANTINE')),
    finding VARCHAR(32) CHECK (finding IN (
        'UNAUTHORIZED_WITHDRAWAL', 'COMPROMISED_AUTHORITY', 'UNCERTAIN_SIGNING',
        'UNKNOWN_WITHDRAWAL', 'WRONGLY_ATTRIBUTED', 'APPROVED_RECOVERY', 'OTHER')),
    components JSONB,
    sweep_evidence JSONB,
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
    evidence_reference TEXT NOT NULL CHECK (length(trim(evidence_reference)) > 0),
    proposed_by VARCHAR(255) NOT NULL CHECK (length(trim(proposed_by)) > 0),
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    CONSTRAINT treasury_order_v2_resolutions_shape CHECK (
        (action = 'ESCALATE') = (finding IS NOT NULL)
        AND (action IN ('RESTORE', 'ADJUST')) = (components IS NOT NULL)
        AND (action = 'REBIND_SWEEP') = (sweep_evidence IS NOT NULL)
    )
);
CREATE INDEX idx_treasury_order_v2_resolutions_event
    ON treasury_order_v2_resolutions (order_v2_fee_event_id, id);

CREATE TABLE treasury_order_v2_resolution_decisions (
    resolution_id INT PRIMARY KEY REFERENCES treasury_order_v2_resolutions(id) ON DELETE RESTRICT,
    decision VARCHAR(8) NOT NULL CHECK (decision IN ('APPROVED', 'REJECTED')),
    decided_by VARCHAR(255) NOT NULL CHECK (length(trim(decided_by)) > 0),
    note TEXT,
    decided_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE FUNCTION treasury_order_v2_resolutions_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION '% is append-only; % is not permitted', TG_TABLE_NAME, TG_OP;
END;
$$;
CREATE TRIGGER treasury_order_v2_resolutions_immutable
    BEFORE UPDATE OR DELETE ON treasury_order_v2_resolutions
    FOR EACH ROW EXECUTE FUNCTION treasury_order_v2_resolutions_append_only();
CREATE TRIGGER treasury_order_v2_resolution_decisions_immutable
    BEFORE UPDATE OR DELETE ON treasury_order_v2_resolution_decisions
    FOR EACH ROW EXECUTE FUNCTION treasury_order_v2_resolutions_append_only();

-- A reversed entry stays as it was. The mark names the approved decision that took it out of the books.
ALTER TABLE treasury_ledger_entries
    ADD COLUMN reversed_by_resolution_id INT REFERENCES treasury_order_v2_resolutions(id) ON DELETE RESTRICT;
-- Two decisions that are approved at the same moment cannot both book the fee.
CREATE UNIQUE INDEX treasury_ledger_entries_order_v2_booked_once
    ON treasury_ledger_entries (order_v2_fee_event_id, component_type)
    WHERE order_v2_fee_event_id IS NOT NULL AND reversed_by_resolution_id IS NULL;

CREATE FUNCTION treasury_protect_entry_reversal() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.reversed_by_resolution_id IS NOT NULL THEN
        RAISE EXCEPTION 'A reversal of a ledger entry is final';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM treasury_order_v2_resolutions r
        JOIN treasury_order_v2_resolution_decisions d ON d.resolution_id = r.id AND d.decision = 'APPROVED'
        WHERE r.id = NEW.reversed_by_resolution_id AND r.action = 'REVERSE'
          AND r.order_v2_fee_event_id = OLD.order_v2_fee_event_id
    ) THEN
        RAISE EXCEPTION 'A ledger entry is reversed only by an approved resolution of its own fee event';
    END IF;
    IF EXISTS (SELECT 1 FROM sweep_batch_entries WHERE ledger_entry_id = OLD.id AND allocation_status = 'ALLOCATED') THEN
        RAISE EXCEPTION 'A ledger entry that a sweep batch holds cannot be reversed';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER treasury_ledger_entry_reversal
    BEFORE UPDATE ON treasury_ledger_entries FOR EACH ROW
    WHEN (NEW.reversed_by_resolution_id IS DISTINCT FROM OLD.reversed_by_resolution_id)
    EXECUTE FUNCTION treasury_protect_entry_reversal();

-- Where each fee event stands now. Every reader uses this one answer.
--   held: custody and security look at this order or withdrawal. It starts with the proposal, so that nothing moves
--   while people decide, and only an independent rejection of the finding ends it.
CREATE VIEW treasury_order_v2_fee_standing WITH (security_invoker = true) AS
SELECT event.id AS fee_event_id,
       CASE
         WHEN event.orphaned_at IS NOT NULL THEN 'ORPHANED'
         WHEN event.disposition = 'SWEPT' THEN CASE
           WHEN EXISTS (
             SELECT 1 FROM treasury_claim_events claim
             WHERE claim.source_event_id = 'order_v2:' || event.id AND claim.matched_sweep_batch_id IS NOT NULL
           ) OR EXISTS (
             SELECT 1 FROM treasury_order_v2_resolutions r
             JOIN treasury_order_v2_resolution_decisions d ON d.resolution_id = r.id AND d.decision = 'APPROVED'
             WHERE r.order_v2_fee_event_id = event.id AND r.action = 'REBIND_SWEEP'
           ) THEN 'MATCHED' ELSE 'UNMATCHED' END
         WHEN EXISTS (
           SELECT 1 FROM treasury_ledger_entries entry
           WHERE entry.order_v2_fee_event_id = event.id AND entry.reversed_by_resolution_id IS NULL
         ) THEN 'BOOKED'
         ELSE 'QUARANTINED'
       END AS standing,
       EXISTS (
         SELECT 1 FROM treasury_order_v2_resolutions r
         JOIN treasury_order_v2_fee_events subject ON subject.id = r.order_v2_fee_event_id
         LEFT JOIN treasury_order_v2_resolution_decisions d ON d.resolution_id = r.id
         WHERE r.finding IN ('UNAUTHORIZED_WITHDRAWAL', 'COMPROMISED_AUTHORITY', 'UNCERTAIN_SIGNING')
           AND d.decision IS DISTINCT FROM 'REJECTED'
           AND subject.chain_id = event.chain_id AND subject.escrow_address = event.escrow_address
           AND (subject.order_key = event.order_key OR subject.sweep_batch_reference = event.sweep_batch_reference)
       ) AS held
FROM treasury_order_v2_fee_events event;

-- An entry that left the chain, and the entry that an approved resolution booked for the same money afterwards.
CREATE VIEW treasury_order_v2_entry_successors WITH (security_invoker = true) AS
SELECT earlier.id AS ledger_entry_id, later.id AS successor_id
FROM treasury_ledger_entries earlier
JOIN treasury_order_v2_fee_events gone ON gone.id = earlier.order_v2_fee_event_id AND gone.orphaned_at IS NOT NULL
JOIN treasury_order_v2_fee_events present
  ON present.chain_id = gone.chain_id AND present.escrow_address = gone.escrow_address
 AND present.order_key = gone.order_key AND present.orphaned_at IS NULL
JOIN treasury_ledger_entries later
  ON later.order_v2_fee_event_id = present.id AND later.reversed_by_resolution_id IS NULL
 AND later.component_type = earlier.component_type AND later.amount_raw = earlier.amount_raw
WHERE earlier.reversed_by_resolution_id IS NULL;

-- One order pays its fees once, however often its block was replaced. The entries of all its events together can
-- therefore never be put in batches, or handed to a payout partner, for more than the fee itself.
CREATE FUNCTION treasury_assert_order_v2_fee_used_once() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    entry RECORD;
    used_amount NUMERIC;
    used_component NUMERIC;
    new_amount NUMERIC;
BEGIN
    SELECT e.id, e.component_type, e.amount_raw::numeric AS amount, e.reversed_by_resolution_id AS reversed_by,
           v.chain_id, v.escrow_address, v.order_key, v.amount_raw::numeric AS fee, s.held
      INTO entry
      FROM treasury_ledger_entries e
      JOIN treasury_order_v2_fee_events v ON v.id = e.order_v2_fee_event_id
      JOIN treasury_order_v2_fee_standing s ON s.fee_event_id = v.id
     WHERE e.id = NEW.ledger_entry_id;
    IF NOT FOUND THEN
        RETURN NEW;
    END IF;
    IF entry.reversed_by IS NOT NULL OR entry.held THEN
        RAISE EXCEPTION 'Ledger entry % was reversed, or is held for custody and security', entry.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'treasury_order_v2_fee_used_once';
    END IF;

    PERFORM 1 FROM treasury_order_v2_fee_events
     WHERE chain_id = entry.chain_id AND escrow_address = entry.escrow_address AND order_key = entry.order_key
     ORDER BY id FOR UPDATE;
    IF TG_TABLE_NAME = 'sweep_batch_entries' THEN
        new_amount := NEW.entry_amount_raw::numeric;
        SELECT COALESCE(SUM(a.entry_amount_raw::numeric), 0),
               COALESCE(SUM(a.entry_amount_raw::numeric) FILTER (WHERE e.component_type = entry.component_type), 0)
          INTO used_amount, used_component
          FROM sweep_batch_entries a
          JOIN sweep_batches b ON b.id = a.sweep_batch_id AND b.status <> 'VOID'
          JOIN treasury_ledger_entries e ON e.id = a.ledger_entry_id
          JOIN treasury_order_v2_fee_events v ON v.id = e.order_v2_fee_event_id
         WHERE a.id <> NEW.id AND a.allocation_status = 'ALLOCATED' AND v.chain_id = entry.chain_id
           AND v.escrow_address = entry.escrow_address AND v.order_key = entry.order_key;
    ELSE
        new_amount := entry.amount;
        SELECT COALESCE(SUM(e.amount_raw::numeric), 0),
               COALESCE(SUM(e.amount_raw::numeric) FILTER (WHERE e.component_type = entry.component_type), 0)
          INTO used_amount, used_component
          FROM treasury_ledger_entries e
          JOIN treasury_order_v2_fee_events v ON v.id = e.order_v2_fee_event_id
         WHERE e.id <> entry.id AND v.chain_id = entry.chain_id
           AND v.escrow_address = entry.escrow_address AND v.order_key = entry.order_key
           AND EXISTS (SELECT 1 FROM payout_lifecycle_events p WHERE p.ledger_entry_id = e.id
                         AND p.state IN ('AWAITING_EXTERNAL_CONFIRMATION', 'EXTERNAL_EXECUTION_CONFIRMED'));
    END IF;
    IF used_amount + new_amount > entry.fee OR used_component + new_amount > entry.amount THEN
        RAISE EXCEPTION 'The fee of ledger entry % was used before, by an entry whose block left the chain', entry.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'treasury_order_v2_fee_used_once';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER sweep_batch_entries_order_v2_once
    BEFORE INSERT OR UPDATE ON sweep_batch_entries FOR EACH ROW
    WHEN (NEW.allocation_status = 'ALLOCATED')
    EXECUTE FUNCTION treasury_assert_order_v2_fee_used_once();
CREATE TRIGGER payout_lifecycle_order_v2_once
    BEFORE INSERT ON payout_lifecycle_events FOR EACH ROW
    WHEN (NEW.state IN ('READY_FOR_EXTERNAL_HANDOFF', 'AWAITING_EXTERNAL_CONFIRMATION'))
    EXECUTE FUNCTION treasury_assert_order_v2_fee_used_once();

DO $$
DECLARE
    runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user', true), '');
BEGIN
    IF runtime_user IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT ON TABLE treasury_order_v2_resolutions, treasury_order_v2_resolution_decisions TO %I', runtime_user);
        EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE treasury_order_v2_resolutions_id_seq TO %I', runtime_user);
        EXECUTE format('GRANT SELECT ON treasury_order_v2_fee_standing, treasury_order_v2_entry_successors TO %I', runtime_user);
    END IF;
END $$;

ALTER TABLE treasury_order_v2_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE treasury_order_v2_resolutions FORCE ROW LEVEL SECURITY;
CREATE POLICY treasury_order_v2_resolutions_service_isolation ON treasury_order_v2_resolutions
    FOR ALL
    USING (current_app_service_name() = 'treasury')
    WITH CHECK (current_app_service_name() = 'treasury');
ALTER TABLE treasury_order_v2_resolution_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE treasury_order_v2_resolution_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY treasury_order_v2_resolution_decisions_service_isolation ON treasury_order_v2_resolution_decisions
    FOR ALL
    USING (current_app_service_name() = 'treasury')
    WITH CHECK (current_app_service_name() = 'treasury');
