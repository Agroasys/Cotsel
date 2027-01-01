/** SPDX-License-Identifier: Apache-2.0 */
import { SERVICE_ROUTES_PER_MINUTE } from '../src/httpSecurity';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { id, Wallet } from 'ethers';
import {
  buildOrderFundingTypedDataV2,
  hashOrderSettlementPolicyV2,
  parseOrderFundingRequestV2,
  type OrderFundingRequestV2,
} from '@agroasys/sdk';
import {
  createHeldOrderRuntime,
  createOrderCommandService,
} from '../src/core/orderV2/orderCommandRuntime';
import { createOrderOracleClient } from '../src/core/orderV2/orderOracleClient';
import { createOrderSignedTermsCheck } from '../src/core/orderV2/orderSignedTerms';
import type { OrderCommand } from '../src/core/orderV2/orderCommandRow';
import { createServiceAuthHeaders } from '../src/core/serviceAuth';
import { config, startServer, withServiceAuth } from './helpers/settlementRoutesFixture';

const COMMAND = '00000000-0000-4000-8000-000000000001';

describe('order escrow V2 boundary of the Gateway', () => {
  test('every route is held by default and authenticates before it answers', async () => {
    const { server, baseUrl } = await startServer();
    try {
      for (const route of [
        'fundings',
        'instructions',
        `commands/${COMMAND}/refresh`,
        'instructions/withdraw',
        'order-state',
        'payment-permits',
      ]) {
        const path = `/settlement/order-v2/${route}`;
        const send = (headers: Record<string, string>) =>
          fetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: '{}',
          });
        expect((await send({})).status).toBe(401);
        const held = await send(withServiceAuth(`/api/dashboard-gateway/v1${path}`, {}) as never);
        expect(held.status).toBe(409);
        expect(await held.json()).toMatchObject({
          error: { details: { reason: 'ORDER_EXECUTION_HELD' } },
        });
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  describe('payment permits', () => {
    const keys = [
      { id: 'platform-main', secret: 'super-secret', active: true },
      { id: 'oracle', secret: 'oracle-secret', active: true },
    ];
    const ask = async (
      apiKey: string,
      route: string,
      given: Record<string, unknown> = {},
      orderV2OracleServiceId = 'oracle',
    ) => {
      const mayPay = jest.fn(async () => true);
      const { server, baseUrl } = await startServer(
        { orderV2OracleServiceId, settlementServiceAuthApiKeysJson: JSON.stringify(keys) },
        {},
        { orderV2: { service: { mayPay } as never, gate: { assertEnabled: () => undefined } } },
      );
      try {
        const { secret: apiSecret } = keys.find(({ id: key }) => key === apiKey)!;
        const path = `/api/dashboard-gateway/v1${route}`;
        const response = await fetch(`${baseUrl}${route}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...createServiceAuthHeaders({ apiKey, apiSecret, method: 'POST', path, body: given }),
          },
          body: JSON.stringify(given),
        });
        return { status: response.status, body: await response.json(), mayPay };
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    };
    const permits = '/settlement/order-v2/payment-permits';
    const question = { requestId: `${COMMAND}:1`, instructionDigest: id('payment'), signed: false };

    test('stays bounded without the shared limiter', async () => {
      const { server, baseUrl } = await startServer({}, {}, {});
      try {
        const answers = new Set<number>();
        for (let sent = 0; sent < SERVICE_ROUTES_PER_MINUTE; sent += 1)
          answers.add((await fetch(`${baseUrl}${permits}`, { method: 'POST' })).status);
        expect([...answers]).toEqual([401]);
        expect((await fetch(`${baseUrl}${permits}`, { method: 'POST' })).status).toBe(429);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    test('answers only the key of the Oracle', async () => {
      const allowed = await ask('oracle', permits, question);
      expect(allowed).toMatchObject({ status: 200, body: { data: { allowed: true } } });
      expect(allowed.mayPay).toHaveBeenCalledWith(
        question.requestId,
        question.instructionDigest,
        question.signed,
      );
      const refused = await ask('platform-main', permits, question);
      expect(refused.status).toBe(403);
      expect(refused.mayPay).not.toHaveBeenCalled();
      expect((await ask('oracle', permits, question, '')).status).toBe(403);
      expect((await ask('oracle', permits, { ...question, more: 1 })).status).toBe(400);
      expect((await ask('oracle', permits, { ...question, signed: 'no' })).status).toBe(400);
      expect((await ask('oracle', permits, { ...question, instructionDigest: 1 })).status).toBe(
        400,
      );
    });

    test.each([
      '/settlement/order-v2/fundings',
      '/settlement/order-v2/instructions',
      '/settlement/order-v2/order-state',
      '/settlement/handoffs',
      '/wallet/usdc/gasless-transfers',
    ])('the key of the Oracle cannot use %s', async (route) => {
      expect(await ask('oracle', route)).toMatchObject({ status: 403 });
    });
  });

  test('exists only for a configured escrow and the reviewed key mode', () => {
    const build = (changes: object) =>
      createOrderCommandService({ ...config, ...changes }, {
        pool: {},
        orchestrator: {},
        ricardian: {},
        reconciliation: null,
        gate: { assertEnabled: () => undefined },
      } as never);
    const orderEscrowV2Address = '0x0000000000000000000000000000000000000777';
    const escrow = { orderEscrowV2Address, orderEscrowV2Codehash: `0x${'c'.repeat(64)}` };
    expect(build({})).toBeNull();
    expect(build({ orderEscrowV2Address })).toBeNull();
    expect(build({ ...escrow, gaslessExecutionEnabled: false })).toBeNull();
    expect(build({ ...escrow, gaslessSignerCustodyMode: 'kms' })).toBeNull();
    expect(build(escrow)).not.toBeNull();
    // Production never signs with a local key. The approved relayer service needs its pinned address.
    expect(build({ ...escrow, nodeEnv: 'production' })).toBeNull();
    const managed = {
      ...escrow,
      nodeEnv: 'production',
      gaslessSignerCustodyMode: 'kms',
      gaslessManagedSignerUrl: 'https://relayer.internal:3300',
      gaslessKmsExpectedAddress: '0x0000000000000000000000000000000000000555',
    };
    expect(build(managed)).not.toBeNull();
    expect(build({ ...managed, gaslessKmsExpectedAddress: undefined })).toBeNull();
  });

  test('a fully configured deployment is still held', () => {
    const { gate, service } = createHeldOrderRuntime(
      {
        ...config,
        orderEscrowV2Address: '0x0000000000000000000000000000000000000777',
        orderEscrowV2Codehash: `0x${'c'.repeat(64)}`,
      },
      { pool: {}, orchestrator: {}, ricardian: {}, reconciliation: null } as never,
    );
    expect(() => gate.assertEnabled('fund_order')).toThrow('not approved for activation');
    expect(() => service!.fund('platform-main', 'operation', {})).toThrow(
      'not approved for activation',
    );
    // The server has no other way to serve version 2.
    const server = readFileSync(join(__dirname, '../src/server.ts'), 'utf8');
    expect(server).toContain('orderV2: createHeldOrderRuntime(');
    expect(server).not.toContain('createOrderCommandService');
  });

  test('only a clear refusal of the Oracle counts as not sent', async () => {
    const command = {
      commandId: COMMAND,
      action: 'release_origin',
      instruction: {},
      earlierHashes: [],
    };
    const ask = async (status: number, body: unknown) => {
      const fetchOracle = jest.fn(async () => new Response(JSON.stringify(body), { status }));
      return createOrderOracleClient({ fetch: fetchOracle } as never).execute(
        command as unknown as OrderCommand,
      );
    };
    const answer = (idempotencyKey: string, outcome: string) => ({
      success: true,
      data: { idempotencyKey, outcome, transactionHash: null, refusal: null, reason: null },
    });
    expect(await ask(200, answer(`key:${COMMAND}`, 'unsent'))).toMatchObject({ kind: 'answer' });
    expect(await ask(409, { success: false })).toMatchObject({ kind: 'declined' });
    expect(await ask(400, { success: false })).toMatchObject({ kind: 'declined' });
    // The ended attempt of an earlier command says nothing about this one.
    expect(await ask(200, answer('key:earlier', 'reverted'))).toEqual({ kind: 'unknown' });
    expect(await ask(200, { success: true, data: null })).toEqual({ kind: 'unknown' });
    for (const status of [401, 429, 500, 503])
      expect(await ask(status, { success: false })).toEqual({ kind: 'unknown' });
    const offline = createOrderOracleClient({
      fetch: jest.fn().mockRejectedValue(new Error('timeout')),
    } as never);
    expect(await offline.observe(command as unknown as OrderCommand)).toEqual({ kind: 'unknown' });
  });

  describe('signed terms', () => {
    const [buyer, supplier] = ['buyer', 'supplier'].map((name) => new Wallet(id(name)));
    const documents = { origin_custody: [], destination_receipt: [] };
    const readable = {
      version: 1,
      originIndependentInspectionRequired: false,
      originCustody: { location: 'Origin warehouse', receivingParty: 'Warehouse operator' },
      destinationReceiptMode: 'assigned_carrier',
      destinationHandoverLocation: 'Final warehouse',
      destinationReceivingParty: 'Receiving company',
      destinationDeliveryDeadline: '2027-03-21T04:00:00.000Z',
      inspectionLocation: 'Final warehouse',
      inspectionHours: 72,
      minimumNetGrams: '2000000000',
      maximumNetGrams: '2000000000',
      requiredDocuments: [],
    };
    const policy = {
      fundingExpiresAt: '1800504000',
      originHandoverBy: '1800849600',
      dispatchBy: '1801022400',
      deliveryBy: '1805601600',
      longStopAt: '1807761600',
      minimumNetGrams: '2000000000',
      maximumNetGrams: '2000000000',
      inspectionSeconds: '259200',
      cureSeconds: '432000',
      allowsDeemedAcceptance: false,
      reinspectionSeconds: '0',
      allowsOriginRefund: false,
      feesKeptBeforeOrigin: '0',
      originEvidenceHash: id(
        JSON.stringify([
          'agroasys.origin-evidence.v1',
          'Origin warehouse',
          'Warehouse operator',
          false,
          documents.origin_custody,
        ]),
      ),
      destinationEvidenceHash: id(
        JSON.stringify([
          'agroasys.destination-evidence.v1',
          'Final warehouse',
          'Receiving company',
          'Final warehouse',
          null,
          false,
          'documented',
          documents.destination_receipt,
        ]),
      ),
    };
    const policyHash = hashOrderSettlementPolicyV2(policy as never);
    // The marketplace compiler registers these periods as numbers, while a request carries strings.
    const registered = {
      ...policy,
      inspectionSeconds: 259200,
      cureSeconds: 432000,
      reinspectionSeconds: 0,
    };
    const settlementPolicy = { protocol: 'order_v2', policyHash, terms: registered };
    const ricardianHash = id('registered terms');
    const signedRequest = async (logisticsFee = 0n) => {
      const escrow = '0x0000000000000000000000000000000000000777';
      const asset = '0x0000000000000000000000000000000000000888';
      const marketplaceNamespace = id('synthetic marketplace');
      const { domain, types, value } = buildOrderFundingTypedDataV2(
        { chainId: 31337n, escrow, asset, marketplaceNamespace },
        {
          orderId: id('order'),
          revision: 1n,
          buyer: buyer.address,
          supplier: supplier.address,
          ricardianHash,
          policyHash,
          total: 100n + logisticsFee,
          logisticsFee,
          platformFees: 0n,
          firstTranche: 60n,
          finalTranche: 40n,
        },
      );
      const buyerSignature = await buyer.signTypedData(domain, types, value);
      return parseOrderFundingRequestV2({
        version: 'agroasys.order-funding-request.v2',
        policy,
        marketplaceNamespace,
        orderId: id('order'),
        ricardianHash,
        escrowAddress: escrow,
        tokenAddress: asset,
        buyerAddress: buyer.address,
        supplierAddress: supplier.address,
        chainId: '31337',
        revision: '1',
        totalAmount: String(100n + logisticsFee),
        logisticsAmount: String(logisticsFee),
        platformFeesAmount: '0',
        firstTranche: '60',
        finalTranche: '40',
        transferValidAfter: '0',
        transferValidBefore: '1800504000',
        buyerSignature,
        supplierSignature: await supplier.signTypedData(domain, types, value),
        transferSignature: buyerSignature,
      });
    };
    let request: OrderFundingRequestV2;
    beforeAll(async () => {
      request = await signedRequest();
    });

    const check = (terms: unknown, hash = ricardianHash.slice(2), funding = request) => {
      const getDocument = jest.fn(async () => ({
        hash,
        documentRef: 'agroasys-order:42:terms:1',
        canonicalJson: JSON.stringify({ terms }),
      }));
      return {
        getDocument,
        run: () => createOrderSignedTermsCheck({ getDocument } as never)(funding, 'platform-main'),
      };
    };

    test('accept only the policy that the owning service registered', async () => {
      const valid = check({ fulfillment_verification: { ...readable, settlementPolicy } });
      await expect(valid.run()).resolves.toBeUndefined();
      expect(valid.getDocument).toHaveBeenCalledWith(ricardianHash.slice(2), 'platform-main');
    });

    test('both wallet signatures cannot add freight excluded by the registered terms', async () => {
      const freight = await signedRequest(8_100_000_000n);
      const registeredTerms = (charges_paid: string) => ({
        fulfillment_verification: { ...readable, settlementPolicy },
        delivery_terms: { version: 1, charges_paid },
      });
      for (const payment of ['not_funded', 'direct', 'unknown']) {
        await expect(
          check(registeredTerms(payment), undefined, freight).run(),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
      }
      for (const delivery_terms of [null, {}, { version: 2, charges_paid: 'platform' }]) {
        await expect(
          check({ ...registeredTerms('platform'), delivery_terms }, undefined, freight).run(),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
      }
      await expect(
        check(
          { fulfillment_verification: { ...readable, settlementPolicy } },
          undefined,
          freight,
        ).run(),
      ).resolves.toBeUndefined();
      await expect(check(registeredTerms('not_funded')).run()).resolves.toBeUndefined();
      await expect(
        check(registeredTerms('platform'), undefined, freight).run(),
      ).resolves.toBeUndefined();
    });

    test('refuse other terms, other policies and altered readable terms', async () => {
      const other = { ...registered, inspectionSeconds: 86400 };
      for (const terms of [
        undefined,
        {},
        { fulfillment_verification: readable },
        {
          fulfillment_verification: {
            ...readable,
            settlementPolicy: {
              ...settlementPolicy,
              terms: other,
              policyHash: hashOrderSettlementPolicyV2(other as never),
            },
          },
        },
        {
          fulfillment_verification: { ...readable, inspectionHours: 24, settlementPolicy },
        },
      ])
        await expect(check(terms).run()).rejects.toMatchObject({ name: 'GatewayError' });
      const valid = { fulfillment_verification: { ...readable, settlementPolicy } };
      await expect(check(valid, 'ab'.repeat(32)).run()).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    test('an unreachable registry never counts as approval', async () => {
      const getDocument = jest.fn().mockRejectedValue(new Error('unreachable'));
      await expect(
        createOrderSignedTermsCheck({ getDocument } as never)(request, 'platform-main'),
      ).rejects.toThrow('unreachable');
    });
  });
});
