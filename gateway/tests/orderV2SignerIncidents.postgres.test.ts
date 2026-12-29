/** SPDX-License-Identifier: Apache-2.0 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { id, JsonRpcProvider } from 'ethers';
import {
  AgroasysEscrow__factory,
  type OrderFundingBindingV2,
  type SignerIncidentReport,
} from '@agroasys/sdk';
import { readRelayerIncidents } from '../src/core/orderV2/orderSignerIncidents';
import { BASE_ENV } from './helpers/gatewayConfigTestHarness';
import { startManagedRelayer } from './helpers/localManagedRelayer';
import { createOrderV2Fixture, type OrderV2Fixture } from './helpers/orderV2Fixture';
import { testPostgresPort } from './helpers/userActionEnginePostgres';

const enabled =
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL) &&
  process.env.RUN_GATEWAY_ORDER_CHAIN === 'true';
const RELAYER_REMOVE = 5;
jest.setTimeout(90_000);

/** A payment whose signature exists, but whose answer never reached the Gateway. */
(enabled ? describe : describe.skip)('the report about unclear relayer transactions', () => {
  let fixture: OrderV2Fixture;
  let relayerService: Awaited<ReturnType<typeof startManagedRelayer>>;
  let witnesses: JsonRpcProvider[];

  beforeEach(async () => {
    fixture = await createOrderV2Fixture(undefined, async (chain, database) => {
      relayerService = await startManagedRelayer(chain, database);
      return relayerService.signer;
    });
    witnesses = ['127.0.0.1', 'localhost'].map(
      (host) =>
        new JsonRpcProvider(`http://${host}:${fixture.chain.port}`, undefined, {
          cacheTimeout: -1,
        }),
    );
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    witnesses?.forEach((witness) => witness.destroy());
    await relayerService?.close();
    await fixture?.close();
  });

  const query = (text: string, values: unknown[] = []) =>
    fixture.database.owner.query<Record<string, unknown>>(text, values);
  const records = async () =>
    Promise.all(
      ['order_v2_commands', 'gasless_nonce_reservations', 'gasless_transaction_outcomes'].map(
        async (table) => (await query(`SELECT * FROM ${table} ORDER BY 1`)).rows,
      ),
    );
  /** The report runs as the restricted role of the service, and nothing may differ after it. */
  const report = async (): Promise<SignerIncidentReport> => {
    const before = [await records(), relayerService.control.signed.length];
    const block = await fixture.chain.provider.getBlockNumber();
    const broadcast = jest.spyOn(fixture.relayer, 'broadcast');
    const calls = broadcast.mock.calls.length;
    const result = await readRelayerIncidents(fixture.database.runtime, witnesses);
    expect([await records(), relayerService.control.signed.length]).toEqual(before);
    expect(await fixture.chain.provider.getBlockNumber()).toBe(block);
    expect(broadcast).toHaveBeenCalledTimes(calls);
    return result;
  };
  const older = (commandId: string) =>
    query(
      `UPDATE order_v2_commands SET sending_started_at = NOW() - INTERVAL '1 day' WHERE command_id=$1`,
      [commandId],
    );
  const loseAnswer = async () => {
    const { actions, chain, deliver, instruct } = fixture;
    const binding = await deliver();
    const action = await actions.acceptance(binding);
    const sign = chain.relayerWallet.signTransaction.bind(chain.relayerWallet);
    let raw = '';
    jest.spyOn(chain.relayerWallet, 'signTransaction').mockImplementationOnce(async (request) => {
      raw = await sign(request);
      return raw;
    });
    relayerService.control.loseAnswer = true;
    const command = await instruct(binding, action);
    relayerService.control.loseAnswer = false;
    expect(command).toMatchObject({ state: 'sending', transactionHash: null });
    await older(command.commandId);
    const { rows } = await query(
      'SELECT transaction_nonce::int AS nonce FROM order_v2_commands WHERE command_id=$1',
      [command.commandId],
    );
    return { action, binding, command, nonce: rows[0]!.nonce as number, raw };
  };
  const send = async (raw: string) => {
    const { hash } = await fixture.chain.provider.broadcastTransaction(raw);
    await fixture.chain.finalize();
    return hash;
  };
  /** Whether another order still gets a relayer transaction. */
  const canPayAnother = async (binding: OrderFundingBindingV2) => {
    const other = await fixture.instruct(binding, await fixture.actions.acceptance(binding));
    return other.state === 'submitted';
  };

  test('bytes that no node received can still run, and the report holds no signature', async () => {
    const other = await fixture.deliver();
    const { action, binding, command, nonce } = await loseAnswer();
    const result = await report();
    expect(result).toMatchObject({ unreadable: [], version1: [] });
    expect(result.incidents).toEqual([
      expect.objectContaining({
        record: command.commandId,
        action: 'release_accepted',
        state: 'sending',
        stopsSigner: true,
        transactionRecordedHere: null,
        attempt: {
          chainId: fixture.chain.deployment.chainId,
          escrowAddress: fixture.chain.escrowAddress.toLowerCase(),
          orderKey: binding.orderKey,
          role: 'relayer',
          signerAddress: fixture.chain.relayerWallet.address.toLowerCase(),
          nonce,
          transactionHash: null,
        },
        evidence: expect.objectContaining({ finding: 'NOT_CLEAR', originalCanRun: true }),
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain(action.signature.slice(2, 40));
    expect(await canPayAnother(other)).toBe(false);
  });

  test('a payment that ran without a record is found by its nonce', async () => {
    const other = await fixture.deliver();
    const { raw } = await loseAnswer();
    const hash = await send(raw);
    const { incidents } = await report();
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      stopsSigner: false,
      transactionRecordedHere: false,
      evidence: {
        finding: 'ORIGINAL_SUCCEEDED',
        originalCanRun: false,
        observation: {
          execution: { transactionHash: hash, isThisInstruction: true },
          order: { phase: '4', remaining: '0' },
        },
      },
    });
    expect(await canPayAnother(other)).toBe(true);
  });

  test('a payment that reverted is told apart from one that ran', async () => {
    const { binding, raw } = await loseAnswer();
    const { buyer, escrow } = fixture.chain;
    await (await escrow.connect(buyer).protectDispute(binding.orderKey, id('complaint'))).wait();
    await send(raw);
    const { incidents } = await report();
    expect(incidents[0]!.evidence).toMatchObject({
      finding: 'ORIGINAL_REVERTED',
      originalCanRun: false,
      observation: { order: { remaining: '40000000' } },
    });
  });

  test('another transaction with the nonce is named, and version 1 is not taken for a stranger', async () => {
    const { nonce } = await loseAnswer();
    const { provider, relayerWallet } = fixture.chain;
    const outside = await relayerWallet.sendTransaction({ to: relayerWallet.address, nonce });
    await outside.wait();
    await fixture.chain.finalize();
    const finding = { finding: 'NONCE_USED_BY_ANOTHER', originalCanRun: false };
    expect((await report()).incidents[0]).toMatchObject({
      stopsSigner: false,
      transactionRecordedHere: false,
      evidence: { ...finding, observation: { execution: { transactionHash: outside.hash } } },
    });
    await query(
      `INSERT INTO gasless_transaction_outcomes(transaction_hash,application_request_id,resource_type,
         resource_id,operation,chain_id,signer_address,transaction_nonce,transaction_type,
         destination_address,value_wei,gas_limit,gas_price_wei,calldata_hash,intent_hash,outcome_status)
       VALUES($1,'v1','settlement_handoff','v1','create_trade',$2,$3,$4,0,$3,0,21000,1,$5,$5,
         'broadcast_pending')`,
      [
        outside.hash,
        String((await provider.getNetwork()).chainId),
        relayerWallet.address,
        nonce,
        id('v1'),
      ],
    );
    expect((await report()).incidents[0]).toMatchObject({
      transactionRecordedHere: true,
      evidence: finding,
    });
  });

  test('after the final removal of the relayer, the lost payment can only revert', async () => {
    const { binding, raw } = await loseAnswer();
    const { admins, advance, escrow, finalize, provider, relayerWallet } = withChain();
    const governance = AgroasysEscrow__factory.connect(await escrow.governanceSource(), admins[0]);
    const proposal = await governance.adminChangeCounter();
    const zero = '0x0000000000000000000000000000000000000000';
    await (
      await governance.proposeAdminChange(RELAYER_REMOVE, relayerWallet.address, zero, 0)
    ).wait();
    await (await governance.connect(admins[1]!).approveAdminChange(proposal)).wait();
    await advance(Number(await governance.governanceTimelock()) + 1);
    await finalize();
    await (await governance.executeAdminChange(proposal)).wait();
    // The removal has one block, and that is not final.
    expect((await report()).incidents[0]!.evidence.finding).toBe('NOT_CLEAR');
    await finalize();
    expect((await report()).incidents[0]).toMatchObject({
      stopsSigner: true,
      evidence: { finding: 'SIGNER_REMOVED', originalCanRun: false },
    });
    const hash = await send(raw);
    expect((await provider.getTransactionReceipt(hash))?.status).toBe(0);
    expect((await escrow.getTrade(binding.orderKey)).remaining).toBe(40_000_000n);
  });

  test('one unreadable record and the open work of version 1 do not hide anything', async () => {
    const first = await loseAnswer();
    await query(
      `INSERT INTO gasless_nonce_reservations(reservation_id,chain_id,signer_address,transaction_nonce,
         request_id,application_request_id,resource_type,resource_id,operation,intent_hash,
         reservation_status,lease_token,signing_started_at,created_at)
       VALUES(gen_random_uuid(),$1,$2,900,'v1','v1','settlement_handoff','v1','create_trade',$3,'signing',
         gen_random_uuid(),NOW(),NOW() - INTERVAL '1 day')`,
      [
        fixture.chain.deployment.chainId,
        fixture.chain.relayerWallet.address.toLowerCase(),
        id('v1'),
      ],
    );
    const client = await fixture.database.owner.connect();
    await client.query('BEGIN; SET LOCAL session_replication_role=replica');
    await client.query(`UPDATE order_v2_commands SET instruction='{}'::jsonb WHERE command_id=$1`, [
      first.command.commandId,
    ]);
    await client.query('COMMIT');
    client.release();
    expect(await report()).toMatchObject({
      incidents: [],
      unreadable: [first.command.commandId],
      version1: [{ nonce: 900, state: 'signing' }],
    });
  });

  test('the command prints the report and nothing else', async () => {
    await loseAnswer();
    const { chain, database } = fixture;
    const run = (rpcUrl: string) =>
      promisify(execFile)(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', 'src/orderSignerIncidents.ts'],
        {
          cwd: path.resolve(__dirname, '..'),
          env: {
            ...BASE_ENV,
            PATH: process.env.PATH,
            NODE_ENV: 'development',
            DB_HOST: '127.0.0.1',
            DB_PORT: String(testPostgresPort()),
            DB_NAME: database.name,
            DB_USER: database.name,
            DB_PASSWORD: 'local-test-only',
            GATEWAY_CHAIN_ID: String(chain.deployment.chainId),
            GATEWAY_USDC_ADDRESS: chain.deployment.tokenAddress,
            GATEWAY_RPC_URL: rpcUrl,
            GATEWAY_RPC_FALLBACK_URLS: `http://localhost:${chain.port}`,
          },
        },
      );
    const printed = await run(`http://127.0.0.1:${chain.port}`);
    const { readAt, ...found } = JSON.parse(printed.stdout) as Record<string, unknown>;
    expect(Date.parse(String(readAt))).not.toBeNaN();
    expect(found).toEqual(JSON.parse(JSON.stringify(await report())));

    // A node that cannot be reached leaves it unclear, and its address stays out of the output.
    const unreachable = await run('http://127.0.0.1:1/secret-node-key');
    expect(unreachable.stdout + unreachable.stderr).not.toContain('secret-node-key');
    expect(JSON.parse(unreachable.stdout)).toMatchObject({
      incidents: [{ evidence: { finding: 'NOT_CLEAR', originalCanRun: null } }],
    });
  });

  function withChain() {
    const { chain } = fixture;
    return {
      admins: chain.admins,
      advance: (seconds: number) => chain.advance(seconds),
      escrow: chain.escrow,
      finalize: () => chain.finalize(),
      provider: chain.provider,
      relayerWallet: chain.relayerWallet,
    };
  }
});
