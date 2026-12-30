/** SPDX-License-Identifier: Apache-2.0 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { id, type JsonRpcProvider, Wallet, ZeroAddress, ZeroHash } from 'ethers';
import type { Pool } from 'pg';
import {
  AgroasysEscrow__factory,
  encodeOrderEnrollmentV2,
  encodeOrderFundingV2,
  encodeOrderInstructionV2,
  type OrderFundingBindingV2,
  type OrderInstructionV2,
} from '@agroasys/sdk';
import { createOracleDispatchWitnesses } from '../src/blockchain/dispatch-finality';
import {
  createOracleTransactionAuthority,
  parseOracleSigningPolicy,
} from '../src/blockchain/oracle-signing-policy';
import { createPostgresOracleSigningClaim } from '../src/database/oracle-signing-claim';
import { readOracleIncidents } from '../src/order-v2/order-signer-incidents';
import { GRAMS, setupOrderActions } from './helpers/orderActions';

/** Needs a local PostgreSQL, a local `anvil` and compiled contracts. */

const suite = process.env.RUN_ORACLE_ORDER_CHAIN === 'true' ? describe : describe.skip;
let mockPool: Pool;
jest.mock('../src/database/connection', () => ({
  pool: {
    query: (...args: unknown[]) => Reflect.apply(mockPool.query, mockPool, args) as unknown,
    connect: () => mockPool.connect(),
  },
}));
jest.mock('../src/config', () => ({ config: {} }));

suite('the report about unclear Oracle transactions', () => {
  const f = setupOrderActions((pool) => {
    mockPool = pool;
  });
  const { service, request, settle, handover, hold } = f;
  let witnesses: JsonRpcProvider[];

  beforeAll(() => {
    witnesses = createOracleDispatchWitnesses([
      `http://127.0.0.1:${f.chain.port}`,
      `http://localhost:${f.chain.port}`,
    ]).map(({ provider }) => provider as JsonRpcProvider);
  });
  afterAll(() => witnesses.forEach((witness) => witness.destroy()));

  const useManagedSigner = () => {
    const authority = createOracleTransactionAuthority(
      {
        chainId: f.chain.deployment.chainId,
        escrowAddress: f.chain.escrowAddress,
        policy: parseOracleSigningPolicy(
          JSON.stringify({
            expectedSignerAddress: f.chain.oracle.address,
            transactionTypes: [0, 2],
            maxGasLimit: '1000000',
            maxFeePerGasWei: '100000000000',
            maxNativeCostWei: '100000000000000000',
          }),
        ),
      },
      createPostgresOracleSigningClaim(f.pool),
    );
    const sign = f.client.sign.bind(f.client);
    return jest.spyOn(f.client, 'sign').mockImplementation(async (transaction) => {
      await authority.prepare(transaction as never, f.chain.oracle.address);
      return sign(transaction);
    });
  };
  /** The records are immutable, so only the owner of this test database can change one. */
  const change = async (key: string, values: string) => {
    const client = await f.owner.connect();
    try {
      await client.query('SET session_replication_role=replica');
      await client.query(`UPDATE oracle_triggers SET ${values} WHERE idempotency_key=$1`, [key]);
    } finally {
      await client.query('RESET session_replication_role');
      client.release();
    }
  };
  const older = (key: string) => change(key, "dispatch_started_at = NOW() - INTERVAL '1 day'");
  const loseAnswer = async () => {
    const binding = await f.chain.fund();
    const signed = useManagedSigner();
    const managed = signed.getMockImplementation()!;
    let raw = '';
    signed.mockImplementationOnce(async (transaction) => {
      ({ raw } = await managed(transaction));
      throw new Error('connection closed');
    });
    const result = await service().execute(request(binding, await handover()));
    expect(result.transactionHash).toBeNull();
    await older(result.idempotencyKey);
    return { binding, key: result.idempotencyKey, raw };
  };
  const loseBroadcast = async () => {
    const binding = await f.chain.fund();
    useManagedSigner();
    jest.spyOn(f.client, 'broadcast').mockRejectedValueOnce(new Error('connection refused'));
    const result = await service().execute(request(binding, await handover()));
    expect(result.outcome).toBe('submitted');
    await older(result.idempotencyKey);
    return { binding, key: result.idempotencyKey, hash: result.transactionHash! };
  };
  const send = async (raw: string) => {
    const { hash } = await f.chain.provider.broadcastTransaction(raw);
    await f.chain.finalize();
    return hash;
  };
  const rows = async () =>
    (await f.owner.query('SELECT * FROM oracle_triggers ORDER BY id')).rows as unknown[];
  const report = async () => {
    const before = await rows();
    const block = await f.chain.provider.getBlockNumber();
    const result = await readOracleIncidents(f.pool, witnesses);
    expect(await rows()).toEqual(before);
    expect(await f.chain.provider.getBlockNumber()).toBe(block);
    return result;
  };
  const incidentOf = async (key: string) =>
    (await report()).incidents.find(({ record }) => record === key);
  const tryAnother = async () =>
    service().execute(request(await f.chain.fund(), hold('another order')));

  test('a lost answer stops the signer until its nonce is used, and a payment that ran is found', async () => {
    const { key, raw } = await loseAnswer();
    expect(await incidentOf(key)).toMatchObject({
      stopsSigner: true,
      transactionRecordedHere: null,
      attempt: { role: 'oracle', transactionHash: null },
      evidence: { finding: 'NOT_CLEAR', originalCanRun: true },
    });
    expect((await tryAnother()).outcome).toBe('unsent');

    const hash = await send(raw);
    expect(await incidentOf(key)).toMatchObject({
      stopsSigner: false,
      transactionRecordedHere: false,
      evidence: {
        finding: 'ORIGINAL_SUCCEEDED',
        observation: { execution: { transactionHash: hash, isThisInstruction: true } },
      },
    });
    await settle(await tryAnother());
  });

  test('a stored transaction whose nonce a stranger used keeps the signer stopped', async () => {
    const { key } = await loseBroadcast();
    expect((await incidentOf(key))!.evidence).toMatchObject({
      finding: 'NOT_CLEAR',
      originalCanRun: true,
      missing: 'The original is signed and not final. It can still run',
    });
    const { oracle } = f.chain;
    const outside = await oracle.sendTransaction({ to: oracle.address });
    await outside.wait();
    await f.chain.finalize();
    expect(await incidentOf(key)).toMatchObject({
      stopsSigner: true,
      transactionRecordedHere: false,
      evidence: {
        finding: 'NONCE_USED_BY_ANOTHER',
        originalCanRun: false,
        observation: { execution: { transactionHash: outside.hash, isThisInstruction: false } },
      },
    });
    expect((await tryAnother()).outcome).toBe('unsent');
    // The next tests need the signer, and no service can close this record.
    await change(key, "status='TERMINAL_FAILURE', displaced_by='test'");
  });

  test('the command prints the report and nothing else', async () => {
    const run = (rpcUrl: string) =>
      promisify(execFile)(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', 'src/order-signer-incidents.ts'],
        {
          cwd: path.resolve(__dirname, '..'),
          env: {
            PATH: process.env.PATH,
            NODE_ENV: 'test',
            ...environment(),
            RPC_URL: rpcUrl,
            RPC_FALLBACK_URLS: `http://localhost:${f.chain.port}`,
          },
        },
      );
    const printed = await run(`http://127.0.0.1:${f.chain.port}`);
    const { readAt, ...found } = JSON.parse(printed.stdout) as Record<string, unknown>;
    expect(Date.parse(String(readAt))).not.toBeNaN();
    expect(found).toEqual(JSON.parse(JSON.stringify(await report())));
    expect((found.incidents as unknown[]).length).toBeGreaterThan(0);

    // A node that cannot be reached leaves everything unclear, and its address stays out of the output.
    const unreachable = await run('http://127.0.0.1:1/secret-node-key');
    expect(unreachable.stdout + unreachable.stderr).not.toContain('secret-node-key');
    expect(
      (
        JSON.parse(unreachable.stdout) as { incidents: { evidence: { finding: string } }[] }
      ).incidents.every(({ evidence }) => evidence.finding === 'NOT_CLEAR'),
    ).toBe(true);
  });

  /** The complete environment of the command. It gets no signer key. */
  function environment() {
    const database = new URL(f.pool.options.connectionString!);
    return {
      PORT: '3001',
      API_KEY: 'local-fixture',
      HMAC_SECRET: 'local-fixture',
      CHAIN_ID: String(f.chain.deployment.chainId),
      ESCROW_ADDRESS: f.chain.escrowAddress,
      USDC_ADDRESS: f.chain.tokenAddress,
      ORACLE_PRIVATE_KEY: `0x${'1'.repeat(64)}`,
      DB_HOST: database.hostname,
      DB_PORT: database.port,
      DB_NAME: database.pathname.slice(1),
      DB_USER: database.username,
      DB_PASSWORD: 'local-fixture',
      INDEXER_GRAPHQL_URL: 'http://127.0.0.1:1/graphql',
    };
  }

  test('every instruction needs the role of its signer, so a removed signer can run none of them', async () => {
    const binding = await f.chain.fund();
    const at = String(await f.chain.now());
    const never = '0x' + '11'.repeat(65);
    const actions: Record<OrderInstructionV2['action']['type'], object> = {
      release_origin: { evidence: id('e'), netGrams: GRAMS, handedOverAt: at },
      confirm_dispatch: { evidence: id('e'), dispatchedAt: at },
      record_notice: { milestone: 'origin_custody', notice: id('n') },
      refund_unperformed: { evidence: id('e') },
      open_inspection: {
        ...{ evidence: id('e'), notice: id('n'), netGrams: GRAMS },
        ...{ deliveredAt: at, silenceAgreed: true },
      },
      open_loss_review: { evidence: id('e'), notice: id('n'), lostAt: at, silenceAgreed: true },
      hold_correction: { correction: id('c'), raisedAt: at },
      resolve_correction: {
        ...{ correction: id('c'), review: id('r'), outcome: 'unchanged' },
        ...{ evidence: ZeroHash, notice: ZeroHash, netGrams: '0', happenedAt: '0' },
      },
      release_accepted: { expiresAt: at, signature: never, deliveryEvidence: id('d') },
      release_expired: {},
      protect_dispute: { evidence: id('e'), expiresAt: at, signature: never },
    };
    const { escrow, provider } = f.chain;
    const stranger = Wallet.createRandom().address;
    const refusal = async (data: string) =>
      provider.call({ from: stranger, to: f.chain.escrowAddress, data }).then(
        () => 'accepted',
        (error: { data: string }) => escrow.interface.parseError(error.data)?.name,
      );
    const relayed = new Set(['release_accepted', 'release_expired', 'protect_dispute']);
    for (const [type, action] of Object.entries(actions))
      expect([
        type,
        await refusal(
          encodeOrderInstructionV2({ binding, action: { type, ...action } } as OrderInstructionV2),
        ),
      ]).toEqual([type, relayed.has(type) ? 'UnauthorizedRelayer' : 'UnauthorizedOracle']);
    const funding = await f.chain.signedRequest();
    const until = BigInt(await f.chain.now()) + 900n;
    expect(await refusal(encodeOrderEnrollmentV2(funding, until))).toBe('UnauthorizedRelayer');
    expect(await refusal(encodeOrderFundingV2(funding))).toBe('UnauthorizedRelayer');
  });

  // Last, because the Oracle of this chain is gone afterwards.
  test('after the final replacement of the Oracle, the lost payment can only revert', async () => {
    const lost = await loseAnswer();
    const [one, two] = f.chain.admins;
    const governance = AgroasysEscrow__factory.connect(
      await f.chain.escrow.governanceSource(),
      one,
    );
    const proposal = await governance.oracleUpdateCounter();
    const successor = Wallet.createRandom().address;
    expect(successor).not.toBe(ZeroAddress);
    await (await governance.proposeOracleUpdate(successor)).wait();
    await (await governance.connect(two).approveOracleUpdate(proposal)).wait();
    await f.chain.advance(Number(await governance.governanceTimelock()) + 1);
    await f.chain.finalize();
    await (await governance.executeOracleUpdate(proposal)).wait();
    expect((await incidentOf(lost.key))!.evidence.finding).toBe('NOT_CLEAR');
    await f.chain.finalize();
    expect(await incidentOf(lost.key)).toMatchObject({
      stopsSigner: true,
      evidence: { finding: 'SIGNER_REMOVED', originalCanRun: false },
    });
    const hash = await send(lost.raw);
    expect((await f.chain.provider.getTransactionReceipt(hash))?.status).toBe(0);
    expect(await remaining(lost.binding)).toBe(112_500_000n);
    expect((await incidentOf(lost.key))!.evidence.finding).toBe('ORIGINAL_REVERTED');
  });
  const remaining = async ({ orderKey }: OrderFundingBindingV2) =>
    (await f.chain.escrow.getTrade(orderKey)).remaining;
});
