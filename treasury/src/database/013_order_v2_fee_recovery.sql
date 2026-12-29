-- Order escrow V2: what a reorganization did to a fee event that has no ledger entry.
SET LOCAL lock_timeout = '5s';

-- A quarantined fee and a withdrawal have no ledger entry, and they can leave the chain like any other event.
ALTER TABLE treasury_chain_reorg_events
    ALTER COLUMN ledger_entry_id DROP NOT NULL,
    ADD COLUMN order_v2_fee_event_id INT REFERENCES treasury_order_v2_fee_events(id) ON DELETE RESTRICT,
    ADD CONSTRAINT treasury_chain_reorg_events_subject
        CHECK (num_nonnulls(ledger_entry_id, order_v2_fee_event_id) = 1);
