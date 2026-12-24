module.exports = class OrderEscrowV2Events1797831899023 {
  name = 'OrderEscrowV2Events1797831899023';

  async up(db) {
    await db.query(
      `CREATE TABLE "order_escrow_v2_event" ("id" character varying NOT NULL, "chain_id" text NOT NULL, "escrow_address" text NOT NULL, "order_key" text, "event_name" text NOT NULL, "block_number" integer NOT NULL, "block_hash" text NOT NULL, "tx_hash" text NOT NULL, "transaction_index" integer NOT NULL, "log_index" integer NOT NULL, "occurred_at" TIMESTAMP WITH TIME ZONE NOT NULL, "parameters" jsonb NOT NULL, CONSTRAINT "PK_b1f5e027d72c6af7bb5bd82e49c" PRIMARY KEY ("id"))`,
    );
    await db.query(
      `CREATE INDEX "idx_order_escrow_v2_event_order_key_d7cf526c" ON "order_escrow_v2_event"  ("order_key") `,
    );
    await db.query(
      `CREATE INDEX "idx_order_escrow_v2_event_event_name_2d633743" ON "order_escrow_v2_event"  ("event_name") `,
    );
    await db.query(
      `CREATE INDEX "idx_order_escrow_v2_event_block_number_ee473f03" ON "order_escrow_v2_event"  ("block_number") `,
    );
    await db.query(
      `CREATE INDEX "idx_order_escrow_v2_event_tx_hash_406f4216" ON "order_escrow_v2_event"  ("tx_hash") `,
    );
    await db.query(`CREATE TABLE "escrow_indexer_deployment" (
      id integer PRIMARY KEY CHECK (id = 1),
      chain_id text NOT NULL,
      address text NOT NULL,
      start_block integer NOT NULL,
      protocol text NOT NULL CHECK (protocol IN ('legacy_v1', 'order_v2'))
    )`);
  }

  async down(db) {
    await db.query('DROP TABLE "escrow_indexer_deployment"');
    await db.query('DROP TABLE "order_escrow_v2_event"');
  }
};
