-- Order Escrow V2 fee movements, one row for each finalized chain event.
--
-- A version 2 event carries only a fee total, and an order is named by a 32-byte key that does not include the
-- escrow. This table keeps the identity that the ledger row cannot express, and it is the place where one order
-- can earn its fees only once. Ledger entries of version 2 point to the event that earned them.
--
-- QUARANTINED holds a real accrual that has no approved division into components. It is never booked as a guess:
-- it stays here with its full amount and stops the period close until Finance decides.
CREATE TABLE treasury_order_v2_fee_events (
    id SERIAL PRIMARY KEY,
    chain_id BIGINT NOT NULL CHECK (chain_id > 0),
    escrow_address VARCHAR(42) NOT NULL CHECK (escrow_address ~ '^0x[0-9a-f]{40}$'),
    event_name VARCHAR(64) NOT NULL,
    order_key CHAR(66) CHECK (order_key ~ '^0x[0-9a-f]{64}$'),
    sweep_batch_reference CHAR(66) CHECK (sweep_batch_reference ~ '^0x[0-9a-f]{64}$'),
    sweep_receiver VARCHAR(42) CHECK (sweep_receiver ~ '^0x[0-9a-f]{40}$'),
    amount_raw treasury_raw_amount NOT NULL,
    disposition VARCHAR(16) NOT NULL CHECK (disposition IN ('BOOKED', 'QUARANTINED', 'SWEPT')),
    quarantine_reason TEXT,
    tx_hash CHAR(66) NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
    log_index INT NOT NULL CHECK (log_index >= 0),
    log_identity_hash CHAR(64) NOT NULL CHECK (log_identity_hash ~ '^[0-9a-f]{64}$'),
    block_number INT NOT NULL CHECK (block_number >= 0),
    block_hash treasury_block_hash NOT NULL,
    occurred_at TIMESTAMP NOT NULL,
    orphaned_at TIMESTAMP,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    CONSTRAINT treasury_order_v2_fee_events_shape CHECK (
        (disposition = 'SWEPT') = (order_key IS NULL)
        AND (disposition = 'SWEPT') = (sweep_batch_reference IS NOT NULL)
        AND (disposition = 'SWEPT') = (sweep_receiver IS NOT NULL)
        AND (disposition = 'QUARANTINED') = (quarantine_reason IS NOT NULL)
    )
);

COMMENT ON COLUMN treasury_order_v2_fee_events.orphaned_at IS
    'Set when a ledger entry of this event was proven to be off the canonical chain. The row stays as evidence.';

CREATE UNIQUE INDEX treasury_order_v2_fee_events_occurrence
    ON treasury_order_v2_fee_events (chain_id, escrow_address, tx_hash, log_index)
    WHERE orphaned_at IS NULL;
-- An order pays its fees once: at the origin release, or when it ends before that.
CREATE UNIQUE INDEX treasury_order_v2_fee_events_one_accrual
    ON treasury_order_v2_fee_events (chain_id, escrow_address, order_key)
    WHERE order_key IS NOT NULL AND orphaned_at IS NULL;

ALTER TABLE treasury_ledger_entries
    ADD COLUMN order_v2_fee_event_id INT REFERENCES treasury_order_v2_fee_events(id) ON DELETE RESTRICT;

DO $$
DECLARE
    runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user', true), '');
BEGIN
    IF runtime_user IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE (orphaned_at) ON TABLE treasury_order_v2_fee_events TO %I', runtime_user);
        EXECUTE format('GRANT USAGE, SELECT, UPDATE ON SEQUENCE treasury_order_v2_fee_events_id_seq TO %I', runtime_user);
    END IF;
END $$;

ALTER TABLE treasury_order_v2_fee_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE treasury_order_v2_fee_events FORCE ROW LEVEL SECURITY;
CREATE POLICY treasury_order_v2_fee_events_service_isolation ON treasury_order_v2_fee_events
    FOR ALL
    USING (current_app_service_name() = 'treasury')
    WITH CHECK (current_app_service_name() = 'treasury');
