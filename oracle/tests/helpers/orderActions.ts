/** SPDX-License-Identifier: Apache-2.0 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Pool } from 'pg';
import { id } from 'ethers';
import {
  OrderEscrowV2__factory,
  type OrderFundingBindingV2,
  type OrderOracleActionV2,
} from '@agroasys/sdk';
import { runVersionedMigrations } from '@agroasys/shared-db/migrate';
import { createOracleDispatchWitnesses } from '../../src/blockchain/dispatch-finality';
import { createPostgresOracleActionLock } from '../../src/core/oracle-action-lock';
import {
  OrderActionService,
  type OrderActionResult,
} from '../../src/order-v2/order-action-service';
import { OrderEscrowClient } from '../../src/order-v2/order-escrow-client';
import { TriggerStatus } from '../../src/types/trigger';
import { ConfirmationWorker } from '../../src/worker/confirmation-worker';
import { OrderChain } from './orderChain';

/** Needs a local PostgreSQL, a local `anvil` and compiled contracts. */

export const GRAMS = '2000000000';
export const OPEN = { assertEnabled: () => undefined };

/** Setup for the order action suites: a new database, a new local chain and the real client. */
export function setupOrderActions(usePool: (pool: Pool) => void) {
  let chain: OrderChain;
  let admin: Pool;
  let owner: Pool;
  let database: string;
  let client: OrderEscrowClient;
  let pool: Pool;
  let requests = 0;

  beforeAll(async () => {
    const url = new URL(
      process.env.ORACLE_DISPATCH_POSTGRES_ADMIN_URL ??
        'postgresql://postgres:postgres@127.0.0.1:5432/postgres',
    );
    if (!['127.0.0.1', 'localhost'].includes(url.hostname))
      throw new Error('Local disposable PostgreSQL is required');
    admin = new Pool({ connectionString: url.toString() });
    database = `oracle_orders_${randomBytes(6).toString('hex')}`;
    await admin.query(`CREATE ROLE ${database}_runtime LOGIN PASSWORD 'local-fixture' NOBYPASSRLS`);
    await admin.query(`CREATE DATABASE ${database}`);
    url.pathname = `/${database}`;
    owner = new Pool({ connectionString: url.toString(), max: 1 });
    await owner.query(`SET app.runtime_db_user='${database}_runtime'`);
    await runVersionedMigrations({
      pool: owner,
      serviceName: 'oracle',
      runtimeDbUser: `${database}_runtime`,
      manifestPath: path.resolve(__dirname, '../../src/database/migrations.json'),
    });
    url.username = `${database}_runtime`;
    url.password = 'local-fixture';
    pool = new Pool({
      connectionString: url.toString(),
      options: '-c app.service_name=oracle',
      max: 8,
    });
    usePool(pool);
    chain = await OrderChain.start();
    client = new OrderEscrowClient(
      chain.deployment,
      chain.provider,
      chain.oracle,
      createOracleDispatchWitnesses([
        `http://127.0.0.1:${chain.port}`,
        `http://localhost:${chain.port}`,
      ]),
    );
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await chain?.stop();
    await pool?.end();
    await owner?.end();
    if (database) {
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.query(`DROP ROLE IF EXISTS ${database}_runtime`);
    }
    await admin?.end();
  });

  const service = (options: Partial<ConstructorParameters<typeof OrderActionService>[0]> = {}) =>
    new OrderActionService({
      client,
      gate: OPEN,
      lock: createPostgresOracleActionLock(pool),
      containment: {
        assertOrderMayProgress: async () => undefined,
        assertMayProgress: async () => undefined,
        checkReadiness: async () => undefined,
        close: async () => undefined,
      },
      requirePermit: async () => undefined,
      manualApproval: false,
      ...options,
    });
  const request = (
    binding: OrderFundingBindingV2,
    action: OrderOracleActionV2,
    requestId = `request-${(requests += 1)}`,
  ) => ({ requestId, requestHash: null, instruction: { binding, action } });

  /** The production worker with the real events of the local chain behind the indexer interface. */
  const confirm = async (indexed = true) => {
    const events = OrderEscrowV2__factory.createInterface();
    const indexer = {
      findOrderEvent: async (wanted: { transactionHash: string; eventName: string }) => {
        const receipt = await chain.provider.getTransactionReceipt(wanted.transactionHash);
        const log = receipt?.logs.find(
          (given) =>
            given.address === chain.escrowAddress &&
            events.parseLog(given)?.name === wanted.eventName,
        );
        return indexed && receipt && log
          ? { id: 'event', blockNumber: receipt.blockNumber, blockHash: receipt.blockHash }
          : null;
      },
    };
    const worker = new ConfirmationWorker(indexer as never, {} as never, undefined, client);
    await (Reflect.get(worker, 'pollConfirmations') as () => Promise<void>).call(worker);
  };
  const settle = async (result: OrderActionResult) => {
    expect(result).toMatchObject({ outcome: 'submitted', refusal: null });
    await chain.finalize();
    await confirm();
    const row = await pool.query<{ status: string }>(
      'SELECT status FROM oracle_triggers WHERE idempotency_key=$1',
      [result.idempotencyKey],
    );
    expect(row.rows[0].status).toBe(TriggerStatus.CONFIRMED);
  };
  const handover = async (): Promise<OrderOracleActionV2> => ({
    type: 'release_origin',
    evidence: id('custody'),
    netGrams: GRAMS,
    handedOverAt: String(await chain.now()),
  });
  const hold = (name: string): OrderOracleActionV2 => ({
    type: 'hold_correction',
    correction: id(name),
    raisedAt: '1',
  });

  return {
    get chain() {
      return chain;
    },
    get client() {
      return client;
    },
    get owner() {
      return owner;
    },
    get pool() {
      return pool;
    },
    service,
    request,
    confirm,
    settle,
    handover,
    hold,
  };
}
