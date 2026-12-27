// SPDX-License-Identifier: Apache-2.0
module.exports = class IndexerReplayEvidence1798286400000 {
  name = 'IndexerReplayEvidence1798286400000';

  async up(db) {
    await db.query(`CREATE TABLE indexer_event_identity (
      id varchar PRIMARY KEY, digest varchar NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$')
    )`);
    await db.query(`CREATE TABLE indexer_quarantine_observation (
      digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
      payload jsonb NOT NULL, observed_at timestamptz NOT NULL DEFAULT now()
    )`);
  }

  async down() {
    throw new Error(
      'Preserve indexer replay evidence. Use a compatible image or a reviewed forward migration.',
    );
  }
};
