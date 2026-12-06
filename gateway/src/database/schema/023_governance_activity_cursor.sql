CREATE TABLE governance_activity_cursor (
    chain_id BIGINT NOT NULL CHECK (chain_id > 0),
    escrow_address TEXT NOT NULL CHECK (escrow_address ~ '^0x[0-9a-f]{40}$'),
    last_block BIGINT NOT NULL CHECK (last_block > 0),
    last_block_hash TEXT NOT NULL CHECK (last_block_hash ~ '^0x[0-9a-f]{64}$'),
    PRIMARY KEY (chain_id, escrow_address)
);

CREATE INDEX idx_governance_actions_observed_chain_tx
    ON governance_actions (chain_id, tx_hash)
    WHERE tx_hash IS NOT NULL;

DO $$
DECLARE runtime_user TEXT := NULLIF(current_setting('app.runtime_db_user', true), '');
BEGIN
    IF runtime_user IS NULL THEN
        RAISE EXCEPTION 'app.runtime_db_user is required';
    END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON governance_activity_cursor TO %I', runtime_user);
END $$;
