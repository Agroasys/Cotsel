/** SPDX-License-Identifier: Apache-2.0 */
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const { DataSource } = require(path.join(root, 'indexer/node_modules/typeorm'));
const { createOrmConfig } = require(
  require.resolve('@subsquid/typeorm-config', {
    paths: [require.resolve(path.join(root, 'indexer/node_modules/@subsquid/typeorm-store'))],
  }),
);
const { processBatch } = require(path.join(root, 'indexer/lib/main'));
const models = require(path.join(root, 'indexer/lib/model'));
const { ESCROW_EVENT_TOPICS } = require(path.join(root, 'indexer/lib/eventTopics'));

async function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const database = new DataSource({
    ...createOrmConfig({ projectDir: path.join(root, 'indexer') }),
    type: 'postgres',
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    username: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    entities: Object.values(models).filter((value) => typeof value === 'function'),
    synchronize: false,
  });
  await database.initialize();
  try {
    await database.transaction(async (manager) => {
      const store = {
        get: (entity, id) => manager.getRepository(entity).findOneBy({ id }),
        find: (entity) => manager.getRepository(entity).find(),
        async upsert(entities) {
          const groups = new Map();
          for (const entity of entities) {
            const group = groups.get(entity.constructor) ?? [];
            group.push(entity);
            groups.set(entity.constructor, group);
          }
          for (const [entity, items] of groups)
            await manager.getRepository(entity).upsert(items, ['id']);
        },
      };
      const blocks = input.blocks.map((block) => ({
        ...block,
        logs: block.logs
          .filter((log) => ESCROW_EVENT_TOPICS.includes(log.topics[0]))
          .map((log) => ({ ...log, getTransaction: () => ({ hash: log.transactionHash }) })),
      }));
      const quiet = () => {};
      await processBatch({
        blocks,
        store,
        log: { info: quiet, warn: quiet, error: quiet, debug: quiet },
      });
      const boundary = blocks.at(-1).header;
      await manager.query(
        'INSERT INTO squid_processor.status(id,height,hash) VALUES(0,$1,$2) ON CONFLICT(id) DO UPDATE SET height=EXCLUDED.height,hash=EXCLUDED.hash',
        [boundary.height, boundary.hash],
      );
    });
  } finally {
    await database.destroy();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  },
);
