// SPDX-License-Identifier: Apache-2.0
module.exports = class IndexerRebuildHold1798322400000 {
  name = 'IndexerRebuildHold1798322400000';

  async up(db) {
    await db.query(`CREATE TABLE public.indexer_rebuild_hold (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      reason text NOT NULL,
      observed_at timestamptz NOT NULL DEFAULT now()
    )`);
  }

  async down() {
    throw new Error('Preserve chain divergence evidence. Rebuild into an empty database.');
  }
};
