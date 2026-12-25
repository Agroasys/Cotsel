/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';
import { id } from 'ethers';
import { EscrowRecoveryRegistry__factory, type OrderFundingBindingV2 } from '@agroasys/sdk';
import {
  createOracleTransactionAuthority,
  parseOracleSigningPolicy,
} from '../src/blockchain/oracle-signing-policy';
import { createPostgresOracleSigningClaim } from '../src/database/oracle-signing-claim';
import { setupOrderActions } from './helpers/orderActions';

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

suite('what stops a payment that the Oracle was asked to send', () => {
  const f = setupOrderActions((pool) => {
    mockPool = pool;
  });
  const { service, request, settle, handover, hold } = f;
  const refuse = async () => {
    throw new Error('a dispute is recorded');
  };
  const phase = async ({ orderKey }: OrderFundingBindingV2) =>
    (await f.chain.escrow.getTrade(orderKey)).phase;
  const loseBroadcast = () =>
    jest.spyOn(f.client, 'broadcast').mockRejectedValueOnce(new Error('connection refused'));

  describe('the permit of the Gateway', () => {
    test('is needed before the signature, and a refusal leaves nothing behind', async () => {
      const binding = await f.chain.fund();
      const sign = jest.spyOn(f.client, 'sign');
      const release = request(binding, await handover());
      expect(await service({ requirePermit: refuse }).execute(release)).toMatchObject({
        outcome: 'unsent',
        transactionHash: null,
      });
      expect(sign).not.toHaveBeenCalled();
      // The signer is free, and the same request may run once it is allowed.
      await settle(await service({ requirePermit: refuse }).execute(request(binding, hold('one'))));
      const other = await f.chain.fund();
      await settle(await service().execute(request(other, await handover())));
    });

    test('is needed again before the first broadcast and before every repeat', async () => {
      const binding = await f.chain.fund();
      const release = request(binding, await handover());
      const broadcast = jest.spyOn(f.client, 'broadcast');
      const requirePermit = jest.fn().mockResolvedValueOnce(undefined).mockImplementation(refuse);
      const stopped = service({ requirePermit });
      expect((await stopped.execute(release)).outcome).toBe('submitted');
      expect((await stopped.execute(release)).outcome).toBe('submitted');
      expect(requirePermit.mock.calls.map(([, signed]) => signed as boolean)).toEqual([
        false,
        true,
        true,
      ]);
      expect(broadcast).not.toHaveBeenCalled();
      // The hold of the same order still goes out. It takes the nonce of the payment.
      await settle(await stopped.execute(request(binding, hold('protected'))));
      expect(await phase(binding)).toBe(1n);
    });
  });

  describe('a managed signer, which signs each nonce once', () => {
    /** The real durable claim stands before the local key, as it does before the managed one. */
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
    const needsRecovery = {
      outcome: 'unsent',
      transactionHash: null,
      reason: expect.stringContaining('needs recovery'),
    };
    /** Signed, stored and never seen by any node. */
    const losePayment = async () => {
      const binding = await f.chain.fund();
      loseBroadcast();
      const lost = await service().execute(request(binding, await handover()));
      expect(lost.outcome).toBe('submitted');
      return { binding, lost };
    };
    const dispute = async ({ orderKey }: OrderFundingBindingV2) => {
      const escrow = f.chain.escrow.connect(f.chain.buyer);
      await (await escrow.protectDispute(orderKey, id('complaint'))).wait();
    };

    test('a lost payment uses up its own nonce once a dispute is final on chain', async () => {
      const signed = useManagedSigner();
      const { binding, lost } = await losePayment();
      const wanted = request(binding, hold('review'));
      // Nothing proves yet that the payment would be refused, so it stays here and so does the hold.
      expect(await service().execute(wanted)).toMatchObject(needsRecovery);
      expect(await phase(binding)).toBe(1n);

      await dispute(binding);
      // One block is not final. The payment must not be sent on that.
      const broadcast = jest.spyOn(f.client, 'broadcast').mockClear();
      await service().execute(wanted);
      expect(broadcast).not.toHaveBeenCalled();

      await f.chain.finalize();
      // Its permit is refused, because a protection is recorded. This is no payment any more.
      await service({ requirePermit: refuse }).execute(wanted);
      expect(broadcast).toHaveBeenCalledTimes(1);
      const receipt = await f.chain.provider.getTransactionReceipt(lost.transactionHash!);
      expect(receipt?.status).toBe(0);
      expect(await phase(binding)).toBe(1n);

      await f.chain.finalize();
      await f.confirm();
      await settle(await service().execute(wanted));
      // Each nonce was signed once.
      const nonces = signed.mock.calls.map(([{ nonce }]) => nonce);
      expect(new Set(nonces).size).toBe(nonces.length);
    });

    test('a lost payment is not sent on a final pause, because the pause can be lifted', async () => {
      useManagedSigner();
      const { binding, lost } = await losePayment();
      const [one, two] = f.chain.admins;
      const wanted = request(binding, hold('review'));
      const broadcast = jest.spyOn(f.client, 'broadcast').mockClear();
      await (await f.chain.escrow.connect(one).pauseTrade(binding.orderKey)).wait();
      await f.chain.finalize();
      expect((await service({ requirePermit: refuse }).execute(wanted)).outcome).toBe('unsent');

      const registry = EscrowRecoveryRegistry__factory.connect(
        await f.chain.escrow.recoveryRegistry(),
        one,
      );
      await (await registry.proposeUnpause(2, binding.orderKey, id('incident'))).wait();
      const [nonce, hash] = [await registry.proposalNonce(), await registry.proposalHash()];
      await (await registry.connect(two).approveUnpause(nonce, hash)).wait();
      // The last final block still shows the pause, and a payment would run now.
      expect(await f.chain.escrow.orderPaused(binding.orderKey)).toBe(false);
      expect((await service({ requirePermit: refuse }).execute(wanted)).outcome).toBe('unsent');
      expect(broadcast).not.toHaveBeenCalled();
      expect(await f.chain.provider.getTransactionReceipt(lost.transactionHash!)).toBeNull();
      expect(await phase(binding)).toBe(1n);

      // A dispute is final, so the payment can then use up its nonce and free the signer.
      await dispute(binding);
      await f.chain.finalize();
      await service({ requirePermit: refuse }).execute(wanted);
      await f.chain.finalize();
      await f.confirm();
      await settle(await service().execute(wanted));
      expect(await phase(binding)).toBe(1n);
    });

    test('a lost answer of the signer is never followed by a second signature', async () => {
      const [first, second] = [await f.chain.fund(), await f.chain.fund()];
      const signed = useManagedSigner();
      const managed = signed.getMockImplementation()!;
      signed.mockImplementationOnce(async (transaction) => {
        await managed(transaction);
        throw new Error('connection closed');
      });
      await service().execute(request(first, await handover()));
      signed.mockClear();
      const wanted = request(second, hold('another order'));
      expect(await service().execute(wanted)).toMatchObject(needsRecovery);
      expect(await service().execute(wanted)).toMatchObject(needsRecovery);
      expect(signed).not.toHaveBeenCalled();
    });
  });
});
