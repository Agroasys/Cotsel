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
    entry_ids INT[],
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
    evidence_reference TEXT NOT NULL CHECK (length(trim(evidence_reference)) > 0),
    proposed_by VARCHAR(255) NOT NULL CHECK (length(trim(proposed_by)) > 0),
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    CONSTRAINT treasury_order_v2_resolutions_shape CHECK (
        (action = 'ESCALATE') = (finding IS NOT NULL)
        AND (action IN ('RESTORE', 'ADJUST')) = (components IS NOT NULL)
        AND (action = 'REBIND_SWEEP') = (sweep_evidence IS NOT NULL)
        AND (action = 'REVERSE') = (entry_ids IS NOT NULL)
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
    IF EXISTS (SELECT 1 FROM treasury_order_v2_used_entries WHERE ledger_entry_id = OLD.id) THEN
        RAISE EXCEPTION 'A ledger entry that a sweep batch or a payout partner has cannot be reversed';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER treasury_ledger_entry_reversal
    BEFORE UPDATE ON treasury_ledger_entries FOR EACH ROW
    WHEN (NEW.reversed_by_resolution_id IS DISTINCT FROM OLD.reversed_by_resolution_id)
    EXECUTE FUNCTION treasury_protect_entry_reversal();

-- Views and triggers compare these columns as text: PostgreSQL rewrites a list of VARCHAR values when it restores a
-- dump, and the restored schema would then no longer match its fingerprint.

-- What custody and security look at: every event of the order, or of the withdrawal, that a finding names. It starts
-- with the proposal, so that nothing moves while people decide, and only an independent rejection of it ends it.
CREATE VIEW treasury_order_v2_held_events WITH (security_invoker = true) AS
SELECT event.id AS fee_event_id
FROM treasury_order_v2_resolutions r
JOIN treasury_order_v2_fee_events subject ON subject.id = r.order_v2_fee_event_id
LEFT JOIN treasury_order_v2_resolution_decisions d ON d.resolution_id = r.id
JOIN treasury_order_v2_fee_events event
  ON event.chain_id = subject.chain_id AND event.escrow_address = subject.escrow_address
 AND (event.order_key = subject.order_key OR event.sweep_batch_reference = subject.sweep_batch_reference)
WHERE r.finding::text IN ('UNAUTHORIZED_WITHDRAWAL', 'COMPROMISED_AUTHORITY', 'UNCERTAIN_SIGNING')
  AND d.decision IS DISTINCT FROM 'REJECTED';

-- Both versions take their administrators, treasury and signers from one contract. A finding that this shared authority
-- is compromised therefore stops the money of both, until another person rejects it.
CREATE VIEW treasury_shared_authority_findings WITH (security_invoker = true) AS
SELECT r.id AS resolution_id, r.order_v2_fee_event_id AS fee_event_id
FROM treasury_order_v2_resolutions r
LEFT JOIN treasury_order_v2_resolution_decisions d ON d.resolution_id = r.id
WHERE r.finding::text = 'COMPROMISED_AUTHORITY' AND d.decision IS DISTINCT FROM 'REJECTED';

-- Where each fee event stands now. Every reader uses this one answer.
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
       EXISTS (SELECT 1 FROM treasury_order_v2_held_events h WHERE h.fee_event_id = event.id) AS held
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

-- The Gateway prepares a withdrawal for signing right after this moment. NULL: nobody was ever given one to sign.
ALTER TABLE sweep_batches ADD COLUMN exact_execution_authorized_at TIMESTAMPTZ;

-- The name that a withdrawal of this batch has on chain. It ties the two together before anybody matches them.
-- Only the service can compute it, so this step does not guess it for a batch that is older.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM sweep_batch_entries a JOIN treasury_ledger_entries e ON e.id = a.ledger_entry_id
               WHERE e.order_v2_fee_event_id IS NOT NULL) THEN
        RAISE EXCEPTION 'A sweep batch already holds order escrow V2 fees, but has no name on chain';
    END IF;
END $$;
ALTER TABLE sweep_batches ADD COLUMN order_v2_reference TEXT UNIQUE CHECK (order_v2_reference ~ '^0x[0-9a-f]{64}$');

-- An entry that a batch holds, or that was handed to a payout partner at least once. Its money is accounted for by
-- this entry, also when its block leaves the chain: the entry that replaces it is proof, and is never paid itself.
CREATE VIEW treasury_order_v2_handed_entries WITH (security_invoker = true) AS
SELECT p.ledger_entry_id FROM payout_lifecycle_events p
WHERE p.state::text IN ('AWAITING_EXTERNAL_CONFIRMATION', 'EXTERNAL_EXECUTION_CONFIRMED')
UNION SELECT h.ledger_entry_id FROM treasury_partner_handoffs h;

CREATE VIEW treasury_order_v2_used_entries WITH (security_invoker = true) AS
SELECT entry.id AS ledger_entry_id
FROM treasury_ledger_entries entry
WHERE entry.order_v2_fee_event_id IS NOT NULL
  AND (EXISTS (SELECT 1 FROM sweep_batch_entries a
               WHERE a.ledger_entry_id = entry.id AND a.allocation_status = 'ALLOCATED')
    OR EXISTS (SELECT 1 FROM treasury_order_v2_handed_entries handed WHERE handed.ledger_entry_id = entry.id));

-- Every event that decides about a batch: the fees in it, and the withdrawals that name it, matched or not.
CREATE VIEW treasury_order_v2_batch_events WITH (security_invoker = true) AS
SELECT a.sweep_batch_id, entry.order_v2_fee_event_id AS fee_event_id
FROM sweep_batch_entries a
JOIN treasury_ledger_entries entry ON entry.id = a.ledger_entry_id
WHERE a.allocation_status = 'ALLOCATED' AND entry.order_v2_fee_event_id IS NOT NULL
UNION SELECT batch.id, withdrawal.id
FROM sweep_batches batch
JOIN treasury_order_v2_fee_events withdrawal ON withdrawal.sweep_batch_reference = batch.order_v2_reference;

-- An entry is held with its own order, and with everything else in its batch: one withdrawal pays them all. While the
-- shared authority is in doubt, every entry of both versions is held.
CREATE VIEW treasury_order_v2_held_entries WITH (security_invoker = true) AS
SELECT entry.id AS ledger_entry_id
FROM treasury_ledger_entries entry
WHERE entry.order_v2_fee_event_id IN (SELECT fee_event_id FROM treasury_order_v2_held_events)
   OR EXISTS (SELECT 1 FROM treasury_shared_authority_findings)
UNION SELECT a.ledger_entry_id
FROM sweep_batch_entries a
WHERE a.allocation_status = 'ALLOCATED' AND a.sweep_batch_id IN (
    SELECT decides.sweep_batch_id FROM treasury_order_v2_batch_events decides
    JOIN treasury_order_v2_held_events held ON held.fee_event_id = decides.fee_event_id);

-- Whether custody holds one of these entries. It first waits for every decision that is being written about them, so
-- the answer stays true until the transaction of the caller ends. Entries come before events, as in every other write.
-- A finding about the shared authority counts from its commit: a step that is written at that moment came before it.
CREATE FUNCTION treasury_order_v2_held(entry_ids INT[]) RETURNS BOOLEAN
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM treasury_shared_authority_findings) THEN
        RETURN true;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM treasury_ledger_entries
                   WHERE id = ANY(entry_ids) AND order_v2_fee_event_id IS NOT NULL) THEN
        RETURN false;
    END IF;
    PERFORM 1 FROM treasury_ledger_entries WHERE id = ANY(entry_ids) ORDER BY id FOR SHARE;
    PERFORM 1 FROM treasury_order_v2_fee_events event
     WHERE event.id IN (
        SELECT same.id
        FROM treasury_order_v2_fee_events same
        JOIN treasury_order_v2_fee_events subject
          ON same.chain_id = subject.chain_id AND same.escrow_address = subject.escrow_address
         AND (same.order_key = subject.order_key OR same.sweep_batch_reference = subject.sweep_batch_reference)
        WHERE subject.id IN (SELECT order_v2_fee_event_id FROM treasury_ledger_entries WHERE id = ANY(entry_ids))
           OR subject.id IN (
                SELECT decides.fee_event_id FROM sweep_batch_entries a
                JOIN treasury_order_v2_batch_events decides ON decides.sweep_batch_id = a.sweep_batch_id
                WHERE a.ledger_entry_id = ANY(entry_ids) AND a.allocation_status = 'ALLOCATED'))
     ORDER BY event.id FOR UPDATE;
    RETURN EXISTS (SELECT 1 FROM treasury_order_v2_held_entries WHERE ledger_entry_id = ANY(entry_ids));
END;
$$;
CREATE FUNCTION treasury_sweep_batch_held(batch_id INT) RETURNS BOOLEAN
LANGUAGE sql AS $$
    SELECT treasury_order_v2_held(ARRAY(
        SELECT ledger_entry_id FROM sweep_batch_entries
        WHERE sweep_batch_id = batch_id AND allocation_status = 'ALLOCATED'));
$$;

-- No step of the money while custody holds it, or while the chain does not have the fee that the step pays out. What
-- a bank or a partner reports is stored all the same: these triggers are not on the tables of their reports.
CREATE FUNCTION treasury_require_order_v2_batch_free() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF treasury_sweep_batch_held(NEW.id) THEN
        RAISE EXCEPTION 'Sweep batch % is held for custody and security', NEW.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'treasury_order_v2_held';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER sweep_batches_order_v2_free
    BEFORE UPDATE ON sweep_batches FOR EACH ROW
    WHEN (NEW.status IS DISTINCT FROM OLD.status)
    EXECUTE FUNCTION treasury_require_order_v2_batch_free();

CREATE FUNCTION treasury_assert_order_v2_entry_free(entry_id INT) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
    IF treasury_order_v2_held(ARRAY[entry_id]) THEN
        RAISE EXCEPTION 'Ledger entry % is held for custody and security', entry_id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'treasury_order_v2_held';
    END IF;
    IF EXISTS (
        SELECT 1 FROM treasury_ledger_entries entry
        WHERE entry.id = entry_id AND entry.order_v2_fee_event_id IS NOT NULL AND entry.canonicality_state = 'ORPHANED'
          AND NOT EXISTS (
            SELECT 1 FROM treasury_order_v2_entry_successors s
            JOIN treasury_ledger_entries later ON later.id = s.successor_id AND later.canonicality_state = 'CANONICAL'
            WHERE s.ledger_entry_id = entry.id)
    ) THEN
        RAISE EXCEPTION 'The fee of ledger entry % left the chain, and no proven entry replaces it', entry_id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'treasury_order_v2_left_chain';
    END IF;
END;
$$;
CREATE FUNCTION treasury_require_order_v2_entry_free() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM treasury_assert_order_v2_entry_free(NEW.ledger_entry_id);
    RETURN NEW;
END;
$$;
CREATE TRIGGER payout_lifecycle_order_v2_free
    BEFORE INSERT ON payout_lifecycle_events FOR EACH ROW
    WHEN (NEW.state = 'EXTERNAL_EXECUTION_CONFIRMED')
    EXECUTE FUNCTION treasury_require_order_v2_entry_free();
CREATE TRIGGER revenue_realizations_order_v2_free
    BEFORE INSERT ON revenue_realizations FOR EACH ROW
    EXECUTE FUNCTION treasury_require_order_v2_entry_free();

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
    -- This takes the locks. Everything below is read after them.
    PERFORM treasury_assert_order_v2_entry_free(NEW.ledger_entry_id);
    SELECT e.id, e.component_type, e.amount_raw::numeric AS amount, e.reversed_by_resolution_id AS reversed_by,
           v.chain_id, v.escrow_address, v.order_key, v.amount_raw::numeric AS fee
      INTO entry
      FROM treasury_ledger_entries e
      JOIN treasury_order_v2_fee_events v ON v.id = e.order_v2_fee_event_id
     WHERE e.id = NEW.ledger_entry_id;
    IF NOT FOUND THEN
        RETURN NEW;
    END IF;
    IF entry.reversed_by IS NOT NULL THEN
        RAISE EXCEPTION 'Ledger entry % was reversed', entry.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'treasury_order_v2_fee_used_once';
    END IF;

    -- The escrow keeps the fee until its withdrawal is proven. Before that there is nothing to hand to a partner.
    IF TG_TABLE_NAME = 'sweep_batch_entries' THEN
        IF NOT EXISTS (SELECT 1 FROM sweep_batches b WHERE b.id = NEW.sweep_batch_id AND b.order_v2_reference IS NOT NULL)
        THEN
            RAISE EXCEPTION 'Sweep batch % has no name on chain', NEW.sweep_batch_id USING ERRCODE = 'check_violation';
        END IF;
    ELSIF (TG_TABLE_NAME = 'treasury_partner_handoffs' OR to_jsonb(NEW)->>'state' = 'AWAITING_EXTERNAL_CONFIRMATION')
        AND NOT EXISTS (
            SELECT 1 FROM sweep_batch_entries a JOIN sweep_batches b ON b.id = a.sweep_batch_id
            WHERE a.ledger_entry_id = entry.id AND a.allocation_status = 'ALLOCATED'
              AND b.status IN ('EXECUTED', 'HANDED_OFF', 'CLOSED'))
    THEN
        RAISE EXCEPTION 'The withdrawal of ledger entry % is not proven, so its fee is still in the escrow', entry.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'treasury_order_v2_not_withdrawn';
    END IF;

    new_amount := entry.amount;
    IF TG_TABLE_NAME = 'sweep_batch_entries' THEN
        new_amount := NEW.entry_amount_raw::numeric;
    END IF;
    -- An entry in a batch counts with its share of the batch, and one that went to a partner with all of it.
    SELECT COALESCE(SUM(other.used), 0),
           COALESCE(SUM(other.used) FILTER (WHERE other.component_type = entry.component_type), 0)
      INTO used_amount, used_component
      FROM (
        SELECT e.component_type,
               CASE WHEN EXISTS (SELECT 1 FROM treasury_order_v2_handed_entries handed WHERE handed.ledger_entry_id = e.id)
                    THEN e.amount_raw::numeric
                    ELSE (SELECT SUM(a.entry_amount_raw::numeric) FROM sweep_batch_entries a
                          WHERE a.ledger_entry_id = e.id AND a.allocation_status = 'ALLOCATED')
               END AS used
          FROM treasury_order_v2_used_entries u
          JOIN treasury_ledger_entries e ON e.id = u.ledger_entry_id
          JOIN treasury_order_v2_fee_events v ON v.id = e.order_v2_fee_event_id
         WHERE e.id <> entry.id AND v.chain_id = entry.chain_id
           AND v.escrow_address = entry.escrow_address AND v.order_key = entry.order_key
      ) other;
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
-- One batch is one withdrawal from one escrow. Also for a release that does not know version 2.
CREATE FUNCTION treasury_require_one_version_in_batch() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM sweep_batches WHERE id = NEW.sweep_batch_id FOR UPDATE;
    IF EXISTS (
        SELECT 1 FROM sweep_batch_entries other
        JOIN treasury_ledger_entries theirs ON theirs.id = other.ledger_entry_id
        JOIN treasury_ledger_entries own ON own.id = NEW.ledger_entry_id
        WHERE other.sweep_batch_id = NEW.sweep_batch_id AND other.allocation_status = 'ALLOCATED'
          AND other.id <> NEW.id
          AND (theirs.order_v2_fee_event_id IS NULL) <> (own.order_v2_fee_event_id IS NULL)
    ) THEN
        RAISE EXCEPTION 'A sweep batch cannot hold fees of two escrow versions' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER sweep_batch_entries_one_version
    BEFORE INSERT OR UPDATE ON sweep_batch_entries FOR EACH ROW
    WHEN (NEW.allocation_status = 'ALLOCATED')
    EXECUTE FUNCTION treasury_require_one_version_in_batch();
CREATE TRIGGER payout_lifecycle_order_v2_once
    BEFORE INSERT ON payout_lifecycle_events FOR EACH ROW
    WHEN (NEW.state::text IN ('READY_FOR_EXTERNAL_HANDOFF', 'AWAITING_EXTERNAL_CONFIRMATION'))
    EXECUTE FUNCTION treasury_assert_order_v2_fee_used_once();
CREATE TRIGGER treasury_partner_handoffs_order_v2_once
    BEFORE INSERT ON treasury_partner_handoffs FOR EACH ROW
    EXECUTE FUNCTION treasury_assert_order_v2_fee_used_once();

-- What was handed out decides whether a fee can be used again, so the history of a fee is only added to.
CREATE FUNCTION treasury_protect_order_v2_payout_history() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM treasury_ledger_entries
               WHERE id = OLD.ledger_entry_id AND order_v2_fee_event_id IS NOT NULL) THEN
        RAISE EXCEPTION 'The payout history of an order escrow V2 fee is append-only';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER payout_lifecycle_order_v2_append_only
    BEFORE UPDATE ON payout_lifecycle_events FOR EACH ROW
    EXECUTE FUNCTION treasury_protect_order_v2_payout_history();

-- A fee leaves the chain as a whole: its event and every entry of it, in one transaction. A fee that is only partly
-- marked could never be restored or reversed.
CREATE FUNCTION treasury_require_whole_order_v2_orphan() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM treasury_order_v2_fee_events
               WHERE id = NEW.order_v2_fee_event_id AND orphaned_at IS NULL)
       OR EXISTS (SELECT 1 FROM treasury_ledger_entries
                  WHERE order_v2_fee_event_id = NEW.order_v2_fee_event_id AND canonicality_state::text <> 'ORPHANED')
    THEN
        RAISE EXCEPTION 'The fee of ledger entry % can only leave the chain as a whole', NEW.id
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER treasury_ledger_entries_whole_orphan AFTER UPDATE ON treasury_ledger_entries
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN (NEW.order_v2_fee_event_id IS NOT NULL AND NEW.canonicality_state = 'ORPHANED'
          AND OLD.canonicality_state IS DISTINCT FROM NEW.canonicality_state)
    EXECUTE FUNCTION treasury_require_whole_order_v2_orphan();

-- A decision changes what an export of version 2 may contain. Exports of version 1 do not look at this fence.
CREATE SEQUENCE treasury_export_resolution_generation CACHE 1;
CREATE FUNCTION advance_treasury_export_resolution_generation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    PERFORM nextval('public.treasury_export_resolution_generation');
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION advance_treasury_export_resolution_generation() FROM PUBLIC;
CREATE TRIGGER treasury_export_source_generation AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON treasury_order_v2_resolutions
FOR EACH STATEMENT EXECUTE FUNCTION advance_treasury_export_resolution_generation();
CREATE TRIGGER treasury_export_source_generation AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON treasury_order_v2_resolution_decisions
FOR EACH STATEMENT EXECUTE FUNCTION advance_treasury_export_resolution_generation();

-- After a return to a release that does not know version 2, its fees may not pass as fees of version 1, and a period
-- that has them may not close without the evidence of a full close.
CREATE FUNCTION treasury_check_export_scope() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM captured
        JOIN public.treasury_export_jobs job ON job.id = captured.job_id
        JOIN public.treasury_ledger_entries entry ON entry.id = captured.ledger_entry_id
        WHERE (entry.order_v2_fee_event_id IS NOT NULL) <> (job.scope = 'V2')
    ) THEN
        RAISE EXCEPTION 'treasury_export_rows_are_of_one_version';
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER treasury_export_rows_scope AFTER INSERT ON treasury_export_rows
    REFERENCING NEW TABLE AS captured FOR EACH STATEMENT EXECUTE FUNCTION treasury_check_export_scope();

CREATE FUNCTION treasury_check_period_close() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.treasury_order_v2_fee_events)
       AND NOT EXISTS (SELECT 1 FROM public.accounting_period_scope_closes
                       WHERE accounting_period_id = NEW.id AND scope = 'ALL') THEN
        RAISE EXCEPTION 'treasury_period_close_needs_its_evidence';
    END IF;
    RETURN NULL;
END;
$$;
-- The service writes the evidence after the status, in the same transaction.
CREATE CONSTRAINT TRIGGER accounting_periods_close_evidence AFTER UPDATE ON accounting_periods
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN (NEW.status = 'CLOSED' AND OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION treasury_check_period_close();

DO $$
DECLARE
    runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user', true), '');
BEGIN
    IF runtime_user IS NOT NULL THEN
        -- UPDATE is only for the lock that an export takes. The triggers above refuse every update.
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE treasury_order_v2_resolutions, treasury_order_v2_resolution_decisions TO %I', runtime_user);
        EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE treasury_order_v2_resolutions_id_seq TO %I', runtime_user);
        EXECUTE format('GRANT SELECT ON treasury_order_v2_held_events, treasury_shared_authority_findings, treasury_order_v2_fee_standing, treasury_order_v2_entry_successors, treasury_order_v2_handed_entries, treasury_order_v2_used_entries, treasury_order_v2_batch_events, treasury_order_v2_held_entries TO %I', runtime_user);
        -- The service never deletes money records.
        EXECUTE format('REVOKE DELETE ON TABLE treasury_ledger_entries, payout_lifecycle_events, sweep_batch_entries, treasury_partner_handoffs FROM %I', runtime_user);
        EXECUTE format('GRANT SELECT ON SEQUENCE treasury_export_resolution_generation TO %I', runtime_user);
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
