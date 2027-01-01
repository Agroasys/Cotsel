/** SPDX-License-Identifier: Apache-2.0 */
import { hashOrderSettlementPolicyV2 } from '@agroasys/sdk';
import { id, Signature, Wallet } from 'ethers';
import { testExports as gaslessSettlementExecutionTestExports } from '../src/core/gaslessSettlementExecutionService';
import { executionBindingFixture } from './helpers/settlementExecutionBindingFixtures';
import {
  createGaslessExecutionScopeHash,
  createGaslessPayloadHash,
} from '../src/core/gaslessRequestNormalization';
import { loadOpenApiSpec } from '../src/openapi/spec';
import { createSchemaValidator, hasOperation } from '../src/openapi/contract';
import type { RicardianClient } from '../src/core/ricardianClient';
import {
  config,
  buildConfirmedSubmission,
  startServer,
  withServiceAuth,
  buildGaslessCreateTradeBody,
  buildGaslessUserActionBody,
} from './helpers/settlementRoutesFixture';

describe('gateway settlement routes contract', () => {
  const spec = loadOpenApiSpec();
  const validateHandoffResponse = createSchemaValidator(
    spec,
    '#/components/schemas/SettlementHandoffResponse',
  );
  const validateMutationResponse = createSchemaValidator(
    spec,
    '#/components/schemas/SettlementExecutionEventMutationResponse',
  );
  const validateGaslessExecutionResponse = createSchemaValidator(
    spec,
    '#/components/schemas/SettlementGaslessCreateTradeExecutionResponse',
  );
  const validateSponsoredWalletTransferResponse = createSchemaValidator(
    spec,
    '#/components/schemas/SponsoredWalletUsdcTransferResponse',
  );
  const validateEventListResponse = createSchemaValidator(
    spec,
    '#/components/schemas/SettlementExecutionEventListResponse',
  );

  test('reads retained wallet operations using service authentication without operator login or new execution', async () => {
    const { server, baseUrl, walletOutcomes } = await startServer();
    try {
      const path =
        '/api/dashboard-gateway/v1/wallet/usdc/gasless-transfers/transfer-original/outcomes';
      const denied = await fetch(
        `${baseUrl}/wallet/usdc/gasless-transfers/transfer-original/outcomes`,
      );
      expect(denied.status).toBe(401);
      const response = await fetch(
        `${baseUrl}/wallet/usdc/gasless-transfers/transfer-original/outcomes`,
        { headers: { ...withServiceAuth(path, null, 'GET') } },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(
        expect.objectContaining({
          success: true,
          data: { platformTransferId: 'transfer-original', outcomes: [] },
        }),
      );
      expect(walletOutcomes.listWalletTransferOutcomes).toHaveBeenCalledWith(
        'platform-main',
        'transfer-original',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('OpenAPI spec exposes settlement ingress routes', () => {
    expect(hasOperation(spec, 'post', '/settlement/handoffs')).toBe(true);
    expect(hasOperation(spec, 'get', '/settlement/capabilities')).toBe(true);
    expect(hasOperation(spec, 'post', '/settlement/ricardian-documents')).toBe(true);
    expect(hasOperation(spec, 'post', '/settlement/handoffs/{handoffId}/oracle-execution')).toBe(
      true,
    );
    expect(hasOperation(spec, 'post', '/settlement/gasless-executions/create-trade')).toBe(true);
    expect(hasOperation(spec, 'post', '/settlement/gasless-executions/user-action')).toBe(true);
    expect(hasOperation(spec, 'post', '/settlement/gasless-executions/operator-action')).toBe(
      false,
    );
    expect(hasOperation(spec, 'post', '/wallet/usdc/gasless-transfers')).toBe(true);
    expect(hasOperation(spec, 'post', '/settlement/handoffs/{handoffId}/execution-events')).toBe(
      true,
    );
    expect(hasOperation(spec, 'get', '/settlement/handoffs/{handoffId}/execution-events')).toBe(
      true,
    );
  });

  test('reports settlement release capabilities through service authentication', async () => {
    const ricardianClient = {
      registerDocument: jest.fn(),
    } as unknown as RicardianClient;
    const { server, baseUrl } = await startServer({}, {}, {}, ricardianClient);
    const path = '/api/dashboard-gateway/v1/settlement/capabilities';

    try {
      const response = await fetch(`${baseUrl}/settlement/capabilities`, {
        headers: { ...withServiceAuth(path, null, 'GET') },
      });
      const payload = await response.json();

      expect(response.status).toBe(200);
      expect(payload.data).toEqual({
        contractVersion: 'settlement_boundary_v1',
        capabilities: {
          ricardianDocumentRegistration: true,
          atomicExecutionEventCallbackOutbox: true,
          durableOracleExecutionEvents: false,
          immutableUserActionBindings: false,
          enabledUserActions: [],
        },
      });
    } finally {
      server.close();
    }
  });

  test('registers server-owned commercial terms through the authenticated Ricardian boundary', async () => {
    const ricardianClient = {
      registerDocument: jest.fn().mockResolvedValue({
        id: 7,
        requestId: 'order-42-v1',
        documentRef: 'agroasys-order:42:terms:1',
        hash: 'a'.repeat(64),
        rulesVersion: 'RICARDIAN_CANONICAL_V1',
        canonicalJson: '{}',
        metadata: { orderId: 42 },
        createdAt: '2026-07-26T00:00:00.000Z',
      }),
    } as unknown as RicardianClient;
    const { server, baseUrl } = await startServer({}, {}, {}, ricardianClient);
    const body = {
      requestId: 'order-42-v1',
      documentRef: 'agroasys-order:42:terms:1',
      terms: { total: 1250 },
      metadata: { orderId: 42 },
    };
    const path = '/api/dashboard-gateway/v1/settlement/ricardian-documents';

    try {
      const response = await fetch(`${baseUrl}/settlement/ricardian-documents`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'order-42-v1',
          ...withServiceAuth(path, body),
        },
        body: JSON.stringify(body),
      });
      const payload = await response.json();

      expect(response.status).toBe(202);
      expect(payload.data.hash).toBe('a'.repeat(64));
      // The tenant is the authenticated platform key, never a caller-supplied value.
      expect(ricardianClient.registerDocument).toHaveBeenCalledWith({
        ...body,
        tenantId: 'platform-main',
      });

      const spoofBody = { ...body, requestId: 'order-42-v2', tenantId: 'platform-other' };
      const spoofResponse = await fetch(`${baseUrl}/settlement/ricardian-documents`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'order-42-v2',
          ...withServiceAuth(path, spoofBody),
        },
        body: JSON.stringify(spoofBody),
      });

      expect(spoofResponse.status).toBe(400);
      expect(ricardianClient.registerDocument).toHaveBeenCalledTimes(1);

      const verifiedTerms = {
        version: 1,
        inspectorAppointment: {
          inspectorUserId: 77,
          stages: ['origin_custody', 'destination_receipt'],
          validFrom: '2026-12-01T00:00:00.000Z',
          validUntil: '2027-04-15T04:00:00.000Z',
        },
        originCustody: { location: 'Origin warehouse', receivingParty: 'Warehouse operator' },
        destinationReceiptMode: 'assigned_carrier',
        destinationHandoverLocation: 'Final warehouse',
        destinationReceivingParty: 'Buyer receiving company',
        destinationDeliveryDeadline: '2027-03-21T04:00:00.000Z',
        inspectionLocation: 'Final warehouse',
        inspectionHours: 72,
        minimumNetGrams: '2000000000',
        maximumNetGrams: '2000000000',
        requiredDocuments: [
          {
            stage: 'origin_custody',
            key: 'weight',
            issuer: 'Survey company',
            responsibleParty: 'supplier',
          },
          {
            stage: 'origin_custody',
            key: 'receipt',
            issuer: 'Warehouse',
            responsibleParty: 'carrier',
          },
        ],
        // Synthetic vector generated by the Agroasys commercial revision policy compiler.
        settlementPolicy: {
          protocol: 'order_v2',
          policyHash: '0xbbdc18143a181794978ffc0c3ff670c54f98d4ab7ad5d00b3eb2b4ab7db06a06',
          terms: {
            fundingExpiresAt: '1800504000',
            originHandoverBy: '1800849600',
            dispatchBy: '1801022400',
            deliveryBy: '1805601600',
            longStopAt: '1807761600',
            minimumNetGrams: '2000000000',
            maximumNetGrams: '2000000000',
            inspectionSeconds: 259200,
            cureSeconds: 432000,
            allowsDeemedAcceptance: false,
            reinspectionSeconds: 0,
            allowsOriginRefund: false,
            feesKeptBeforeOrigin: '0',
            originEvidenceHash:
              '0xf3bfe0fff4524a1d60d7438ecf8fbb8a56707168199b52f03bb3e8831815ef21',
            destinationEvidenceHash:
              '0xc5944f598a62181499dd40f3276c40bad141f2280eb92ee354f3746a43142165',
          },
        },
      };
      const sendRegistration = async (requestId: string, fulfillment: unknown) => {
        const proposal = { ...body, requestId, terms: { fulfillment_verification: fulfillment } };
        return fetch(`${baseUrl}/settlement/ricardian-documents`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': requestId,
            ...withServiceAuth(path, proposal),
          },
          body: JSON.stringify(proposal),
        });
      };
      expect((await sendRegistration('order-42-policy-v2', verifiedTerms)).status).toBe(202);
      expect(
        (
          await sendRegistration('order-42-changed-quantity', {
            ...verifiedTerms,
            minimumNetGrams: '1999000000',
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await sendRegistration('order-42-changed-consignee', {
            ...verifiedTerms,
            destinationReceivingParty: 'Other receiver',
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await sendRegistration('order-42-changed-clock', {
            ...verifiedTerms,
            settlementPolicy: {
              ...verifiedTerms.settlementPolicy,
              terms: { ...verifiedTerms.settlementPolicy.terms, allowsDeemedAcceptance: true },
            },
          })
        ).status,
      ).toBe(400);
      // Deemed acceptance must be readable in the signed terms and match the executable policy.
      const deemedTerms = {
        ...verifiedTerms.settlementPolicy.terms,
        allowsDeemedAcceptance: true,
      };
      const deemed = {
        ...verifiedTerms,
        deemedAcceptanceAllowed: true,
        settlementPolicy: {
          ...verifiedTerms.settlementPolicy,
          terms: deemedTerms,
          policyHash: hashOrderSettlementPolicyV2(deemedTerms as never),
        },
      };
      // The two agreed inspections are executable, so the only fault below is the missing inspector.
      const inspectedTerms = {
        ...verifiedTerms.settlementPolicy.terms,
        originEvidenceHash: id(
          JSON.stringify([
            'agroasys.origin-evidence.v1',
            'Origin warehouse',
            'Warehouse operator',
            true,
            [
              ['receipt', 'Warehouse', 'carrier'],
              ['weight', 'Survey company', 'supplier'],
            ],
          ]),
        ),
      };
      const withInspectedOrigin = {
        ...verifiedTerms,
        originIndependentInspectionRequired: true,
        settlementPolicy: {
          ...verifiedTerms.settlementPolicy,
          terms: inspectedTerms,
          policyHash: hashOrderSettlementPolicyV2(inspectedTerms as never),
        },
      };
      const rejected = {
        'order-42-unsigned-deemed': { ...deemed, deemedAcceptanceAllowed: undefined },
        'order-42-unexecuted-deemed': { ...verifiedTerms, deemedAcceptanceAllowed: true },
        'order-42-unknown-notice': { ...verifiedTerms, inspectionNotice: 'by post' },
        'order-42-changed-notice': { ...verifiedTerms, inspectionNotice: 'platform' },
        'order-42-changed-fees': {
          ...verifiedTerms,
          settlementPolicy: {
            ...verifiedTerms.settlementPolicy,
            terms: { ...verifiedTerms.settlementPolicy.terms, feesKeptBeforeOrigin: '1' },
          },
        },
        'order-42-no-inspector': { ...withInspectedOrigin, inspectorAppointment: undefined },
        'order-42-no-origin-inspector': {
          ...withInspectedOrigin,
          inspectorAppointment: {
            ...verifiedTerms.inspectorAppointment,
            stages: ['destination_receipt'],
          },
        },
      };
      for (const [requestId, terms] of Object.entries(rejected))
        expect((await sendRegistration(requestId, terms)).status).toBe(400);
      expect(ricardianClient.registerDocument).toHaveBeenCalledTimes(2);
      expect((await sendRegistration('order-42-deemed', deemed)).status).toBe(202);
      expect((await sendRegistration('order-42-inspected', withInspectedOrigin)).status).toBe(202);
      const plain = { ...verifiedTerms, inspectorAppointment: undefined };
      expect((await sendRegistration('order-42-plain', plain)).status).toBe(202);
      expect(ricardianClient.registerDocument).toHaveBeenCalledTimes(5);
    } finally {
      server.close();
    }
  });

  test('gasless executor argument builders match escrow call order', () => {
    const body = buildGaslessCreateTradeBody('handoff-abi');

    const args = gaslessSettlementExecutionTestExports.buildCreateTradeArguments(body as never);
    const usdcAuthorization = body.usdcAuthorization as {
      validAfter: string;
      validBefore: string;
      nonce: string;
      v: number;
      r: string;
      s: string;
    };

    expect(args[0]).toBe(body.buyerAddress);
    expect(args[1]).toBe(body.supplierAddress);
    expect(args[11]).toEqual({
      validAfter: usdcAuthorization.validAfter,
      validBefore: usdcAuthorization.validBefore,
      nonce: usdcAuthorization.nonce,
      v: usdcAuthorization.v,
      r: usdcAuthorization.r,
      s: usdcAuthorization.s,
    });

    const userActionBody = buildGaslessUserActionBody('handoff-user-action-abi');
    const userActionArgs = gaslessSettlementExecutionTestExports.buildUserActionArguments(
      userActionBody as never,
    );
    expect(userActionArgs).toEqual([
      userActionBody.tradeId,
      (userActionBody.userAuthorization as { nonce: string }).nonce,
      (userActionBody.userAuthorization as { deadline: string }).deadline,
      (userActionBody.userAuthorization as { signature: string }).signature,
    ]);
  });

  test('settlement ingress disabled rejects requests instead of bypassing auth', async () => {
    const { server, baseUrl } = await startServer({ settlementIngressEnabled: false });

    try {
      const response = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-disabled',
        },
        body: JSON.stringify({
          platformId: 'agroasys-platform',
          platformHandoffId: 'handoff-disabled',
          tradeId: 'TRD-disabled',
          phase: 'lock',
          settlementChannel: 'cotsel_escrow',
          displayCurrency: 'USD',
          displayAmount: 1000,
        }),
      });
      const payload = await response.json();

      expect(response.status).toBe(403);
      expect(payload.error.code).toBe('FORBIDDEN');
      expect(payload.error.details.reason).toBe('settlement_ingress_disabled');
    } finally {
      server.close();
    }
  });

  test('settlement ingress disabled does not block later non-settlement routes', async () => {
    const { server, baseUrl } = await startServer({ settlementIngressEnabled: false });

    try {
      const response = await fetch(`${baseUrl}/after-settlement`);
      const payload = await response.json();

      expect(response.status).toBe(200);
      expect(payload.success).toBe(true);
    } finally {
      server.close();
    }
  });

  test('service-authenticated handoff and execution event routes return schema-valid responses', async () => {
    const { server, baseUrl } = await startServer();

    try {
      const handoffBody = {
        platformId: 'agroasys-platform',
        platformHandoffId: 'handoff-1',
        tradeId: 'TRD-9001',
        phase: 'stage_1',
        settlementChannel: 'cotsel_escrow',
        displayCurrency: 'USD',
        displayAmount: 125000,
        assetSymbol: 'USDC',
        assetAmount: 125000,
        ricardianHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        externalReference: 'EXT-9001',
        metadata: { source: 'contract-test' },
      };

      const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-1',
          'X-Request-Id': 'req-handoff-1',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
        },
        body: JSON.stringify(handoffBody),
      });
      const handoffPayload = await handoffResponse.json();

      expect(handoffResponse.status).toBe(202);
      expect(validateHandoffResponse(handoffPayload)).toBe(true);

      const handoffId = handoffPayload.data.handoffId as string;
      const eventBody = {
        eventType: 'submitted',
        executionStatus: 'submitted',
        reconciliationStatus: 'pending',
        providerStatus: 'dispatch_received',
        txHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        detail: 'Dispatch accepted by settlement engine.',
        metadata: { queue: 'primary' },
        observedAt: '2026-03-11T12:00:00.000Z',
      };
      const eventPath = `/api/dashboard-gateway/v1/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`;

      const eventResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'event-1',
            'X-Request-Id': 'req-event-1',
            ...withServiceAuth(eventPath, eventBody),
          },
          body: JSON.stringify(eventBody),
        },
      );
      const eventPayload = await eventResponse.json();

      expect(eventResponse.status).toBe(202);
      expect(validateMutationResponse(eventPayload)).toBe(true);
      expect(eventPayload.data.callbackDelivery.status).toBe('disabled');

      const listResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          headers: {
            'X-Request-Id': 'req-events-list',
            ...withServiceAuth(eventPath, null, 'GET'),
          },
        },
      );
      const listPayload = await listResponse.json();

      expect(listResponse.status).toBe(200);
      expect(validateEventListResponse(listPayload)).toBe(true);
      expect(listPayload.data).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  test('settlement service routes bypass earlier operator-auth routers', async () => {
    const { server, baseUrl } = await startServer(
      {},
      {},
      { includeProtectedRouterBeforeSettlement: true },
    );

    try {
      const handoffBody = {
        platformId: 'agroasys-platform',
        platformHandoffId: 'handoff-before-auth-router',
        tradeId: 'TRD-before-auth-router',
        phase: 'stage_1',
        settlementChannel: 'cotsel_escrow',
        displayCurrency: 'USD',
        displayAmount: 125000,
      };

      const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-before-auth-router',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
        },
        body: JSON.stringify(handoffBody),
      });
      const handoffPayload = await handoffResponse.json();

      expect(handoffResponse.status).toBe(202);
      expect(validateHandoffResponse(handoffPayload)).toBe(true);
    } finally {
      server.close();
    }
  });

  test('service-authenticated gasless create-trade execution records receipt-backed confirmed events', async () => {
    const { server, baseUrl, gaslessSettlementService } = await startServer({
      gaslessLowBalanceAlertWei: 1_100_000_000_000_000_000n,
      gaslessMinExecutorBalanceWei: 1_000_000_000_000_000n,
    });

    try {
      const boundRequest = buildGaslessCreateTradeBody('pending');
      const handoffBody = {
        ricardianHash: boundRequest.ricardianHash,
        externalReference: 'controlled-operation',
        executionBinding: executionBindingFixture(
          boundRequest as never,
          'platform-main',
          config.usdcAddress,
        ),
        metadata: {
          executionScopeVersion: 'gasless_create_trade_scope_v1',
          executionScopeHash: createGaslessExecutionScopeHash(boundRequest as never),
        },
        platformId: 'agroasys-platform',
        platformHandoffId: 'handoff-gasless',
        tradeId: 'TRD-gasless',
        phase: 'gasless_create_trade',
        settlementChannel: 'cotsel_escrow',
        displayCurrency: 'USD',
        displayAmount: 1000,
        assetSymbol: 'USDC',
        assetAmount: 1000,
      };
      const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-gasless',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
        },
        body: JSON.stringify(handoffBody),
      });
      const handoffPayload = await handoffResponse.json();
      const handoffId = handoffPayload.data.handoffId as string;

      const { payloadHash: _payloadHash, ...boundFields } = boundRequest;
      const gaslessBody: Record<string, unknown> = {
        ...boundFields,
        handoffId,
        payloadHash: createGaslessPayloadHash({ ...boundFields, handoffId } as never),
      };
      const gaslessPath = '/api/dashboard-gateway/v1/settlement/gasless-executions/create-trade';
      const gaslessResponse = await fetch(`${baseUrl}/settlement/gasless-executions/create-trade`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'gasless-create-trade-1',
          'X-Request-Id': 'req-gasless-create',
          ...withServiceAuth(gaslessPath, gaslessBody),
        },
        body: JSON.stringify(gaslessBody),
      });
      const gaslessPayload = await gaslessResponse.json();

      expect(gaslessResponse.status).toBe(202);
      expect(validateGaslessExecutionResponse(gaslessPayload)).toBe(true);
      expect(gaslessPayload.data.txHash).toBe(
        '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      );
      expect(gaslessPayload.data.handoff.executionStatus).toBe('confirmed');

      const eventPath = `/api/dashboard-gateway/v1/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`;
      const listResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          headers: {
            ...withServiceAuth(eventPath, null, 'GET'),
          },
        },
      );
      const listPayload = await listResponse.json();

      expect(listPayload.data.map((event: { eventType: string }) => event.eventType)).toEqual([
        'confirmed',
        'submitted',
        'simulation_completed',
        'queued',
        'accepted',
      ]);
      expect(listPayload.data[0].metadata).toEqual(
        expect.objectContaining({
          action: 'create_trade',
          gasUsed: '210000',
          effectiveGasPriceWei: '1000000000',
          nativeCostWei: '210000000000000',
          executorBalanceWei: '1000000000000000000',
          minExecutorBalanceWei: '1000000000000000',
          lowBalanceAlertWei: '1100000000000000000',
          executorAddress: '0x1111111111111111111111111111111111111111',
          chainId: config.chainId,
          contractAddress: config.escrowAddress,
          buyerAddress: gaslessBody.buyerAddress,
          supplierAddress: gaslessBody.supplierAddress,
          totalAmount: gaslessBody.totalAmount,
          logisticsAmount: gaslessBody.logisticsAmount,
          platformFeesAmount: gaslessBody.platformFeesAmount,
          supplierFirstTranche: gaslessBody.supplierFirstTranche,
          supplierSecondTranche: gaslessBody.supplierSecondTranche,
          ricardianHash: gaslessBody.ricardianHash,
          payloadHash: gaslessBody.payloadHash,
        }),
      );
      const readiness = gaslessSettlementService.getRelayerReadiness();
      expect(readiness.executorBalanceWei).toBe('1000000000000000000');
      expect(readiness.capacityPolicy).toEqual(
        expect.objectContaining({
          targetTransactionsPerDay: 500,
          burstTransactionsPerHour: 84,
          failClosed: false,
        }),
      );
      expect(readiness.alerts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'gasless_low_executor_balance',
            severity: 'critical',
          }),
        ]),
      );
    } finally {
      server.close();
    }
  });

  test('service-authenticated wallet USDC authorization is relayed once with sponsored receipt evidence', async () => {
    const executeWalletUsdcTransfer = jest
      .fn()
      .mockResolvedValue(
        buildConfirmedSubmission(
          '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        ),
      );
    const { server, baseUrl } = await startServer({}, { executeWalletUsdcTransfer });
    try {
      const wallet = Wallet.createRandom();
      const value = '12500000';
      const validBefore = String(Math.floor(Date.now() / 1000) + 600);
      const nonce = `0x${'ab'.repeat(32)}`;
      const authorizationSignature = await wallet.signTypedData(
        {
          name: 'USD Coin',
          version: '2',
          chainId: config.chainId,
          verifyingContract: config.usdcAddress,
        },
        {
          TransferWithAuthorization: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'validAfter', type: 'uint256' },
            { name: 'validBefore', type: 'uint256' },
            { name: 'nonce', type: 'bytes32' },
          ],
        },
        {
          from: wallet.address,
          to: '0x2222222222222222222222222222222222222222',
          value,
          validAfter: '0',
          validBefore,
          nonce,
        },
      );
      const signature = Signature.from(authorizationSignature);
      const body = {
        action: 'wallet_usdc_transfer',
        platformTransferId: 'wallet-transfer-1',
        chainId: config.chainId,
        tokenAddress: config.usdcAddress,
        authorizationDomainName: 'USD Coin',
        from: wallet.address,
        to: '0x2222222222222222222222222222222222222222',
        value,
        validAfter: '0',
        validBefore,
        nonce,
        v: signature.v,
        r: signature.r,
        s: signature.s,
      };
      const path = '/api/dashboard-gateway/v1/wallet/usdc/gasless-transfers';
      const request = () =>
        fetch(`${baseUrl}/wallet/usdc/gasless-transfers`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'wallet-usdc-transfer-1',
            'X-Request-Id': 'req-wallet-usdc-transfer',
            ...withServiceAuth(path, body),
          },
          body: JSON.stringify(body),
        });

      const first = await request();
      const firstPayload = await first.json();
      const replay = await request();
      const replayPayload = await replay.json();

      expect(first.status).toBe(202);
      expect(replay.status).toBe(202);
      expect(validateSponsoredWalletTransferResponse(firstPayload)).toBe(true);
      expect(firstPayload.data).toEqual(
        expect.objectContaining({
          platformTransferId: 'wallet-transfer-1',
          txHash: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
          receipt: expect.objectContaining({ gasUsed: '210000' }),
        }),
      );
      expect(replayPayload).toEqual(firstPayload);
      expect(executeWalletUsdcTransfer).toHaveBeenCalledTimes(1);
      expect(executeWalletUsdcTransfer).toHaveBeenCalledWith(
        expect.objectContaining({ from: wallet.address, value, nonce }),
      );
    } finally {
      server.close();
    }
  });

  test.each([
    'open_dispute',
    'finalize_after_dispute_window',
    'cancel_locked_timeout',
    'refund_in_transit_timeout',
    'finalize_after_inspection_acceptance',
  ] as const)(
    'service-authenticated %s execution rejects a legacy handoff before acceptance or signing',
    async (action) => {
      const { server, baseUrl } = await startServer();

      try {
        const handoffBody = {
          platformId: 'agroasys-platform',
          platformHandoffId: 'handoff-user-action',
          tradeId: 'TRD-user-action',
          phase: 'dispute',
          settlementChannel: 'cotsel_escrow',
          displayCurrency: 'USD',
          displayAmount: 1000,
          assetSymbol: 'USDC',
          assetAmount: 1000,
        };
        const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'handoff-user-action',
            ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
          },
          body: JSON.stringify(handoffBody),
        });
        const handoffPayload = await handoffResponse.json();
        const handoffId = handoffPayload.data.handoffId as string;

        const gaslessBody = buildGaslessUserActionBody(handoffId, { action });
        const gaslessPath = '/api/dashboard-gateway/v1/settlement/gasless-executions/user-action';
        const gaslessResponse = await fetch(
          `${baseUrl}/settlement/gasless-executions/user-action`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Idempotency-Key': 'gasless-user-action-1',
              'X-Request-Id': 'req-gasless-user-action',
              ...withServiceAuth(gaslessPath, gaslessBody),
            },
            body: JSON.stringify(gaslessBody),
          },
        );
        const gaslessPayload = await gaslessResponse.json();

        expect(gaslessResponse.status).toBe(409);
        expect(gaslessPayload.error).toEqual(
          expect.objectContaining({
            code: 'CONFLICT',
            message: expect.stringContaining('settlement_client_upgrade_required'),
          }),
        );

        const eventPath = `/api/dashboard-gateway/v1/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`;
        const listResponse = await fetch(
          `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
          {
            headers: {
              ...withServiceAuth(eventPath, null, 'GET'),
            },
          },
        );
        const listPayload = await listResponse.json();

        expect(listPayload.data).toEqual([]);
      } finally {
        server.close();
      }
    },
  );

  test('gasless relayer pause fails closed before settlement telemetry is accepted', async () => {
    const { server, baseUrl } = await startServer({ gaslessBroadcastPaused: true });

    try {
      const handoffBody = {
        platformId: 'agroasys-platform',
        platformHandoffId: 'handoff-gasless-paused',
        tradeId: 'TRD-gasless-paused',
        phase: 'lock',
        settlementChannel: 'cotsel_escrow',
        displayCurrency: 'USD',
        displayAmount: 1000,
        assetSymbol: 'USDC',
        assetAmount: 1000,
      };
      const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-gasless-paused',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
        },
        body: JSON.stringify(handoffBody),
      });
      const handoffPayload = await handoffResponse.json();
      const handoffId = handoffPayload.data.handoffId as string;
      const gaslessBody = buildGaslessCreateTradeBody(handoffId);
      const gaslessPath = '/api/dashboard-gateway/v1/settlement/gasless-executions/create-trade';
      const gaslessResponse = await fetch(`${baseUrl}/settlement/gasless-executions/create-trade`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'gasless-create-trade-paused',
          ...withServiceAuth(gaslessPath, gaslessBody),
        },
        body: JSON.stringify(gaslessBody),
      });
      const gaslessPayload = await gaslessResponse.json();

      expect(gaslessResponse.status).toBe(503);
      expect(gaslessPayload.error.code).toBe('UPSTREAM_UNAVAILABLE');
      expect(gaslessPayload.error.message).toContain('broadcast is paused');

      const eventPath = `/api/dashboard-gateway/v1/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`;
      const listResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          headers: {
            ...withServiceAuth(eventPath, null, 'GET'),
          },
        },
      );
      const listPayload = await listResponse.json();
      expect(listPayload.data).toEqual([]);
    } finally {
      server.close();
    }
  });

  test('gasless execution serializes broadcasts to avoid nonce races', async () => {
    const observedConcurrency: number[] = [];
    let inFlight = 0;
    let txIndex = 0;
    const { server, baseUrl } = await startServer(
      {},
      {
        async executeCreateTrade() {
          inFlight += 1;
          observedConcurrency.push(inFlight);
          await new Promise((resolve) => setTimeout(resolve, 30));
          inFlight -= 1;
          txIndex += 1;
          return buildConfirmedSubmission(`0x${txIndex.toString(16).padStart(64, 'e')}`);
        },
      },
    );

    try {
      const issuedRequests = new Map<string, Record<string, unknown>>();
      async function createHandoff(label: string): Promise<string> {
        const boundRequest = buildGaslessCreateTradeBody('pending', {
          ricardianHash: `0x${(label === 'a' ? '1' : '2').repeat(64)}`,
        });
        const handoffBody = {
          ricardianHash: boundRequest.ricardianHash,
          externalReference: 'controlled-operation',
          executionBinding: executionBindingFixture(
            boundRequest as never,
            'platform-main',
            config.usdcAddress,
          ),
          metadata: {
            executionScopeVersion: 'gasless_create_trade_scope_v1',
            executionScopeHash: createGaslessExecutionScopeHash(boundRequest as never),
          },
          platformId: 'agroasys-platform',
          platformHandoffId: `handoff-gasless-queue-${label}`,
          tradeId: `TRD-gasless-queue-${label}`,
          phase: 'gasless_create_trade',
          settlementChannel: 'cotsel_escrow',
          displayCurrency: 'USD',
          displayAmount: 1000,
          assetSymbol: 'USDC',
          assetAmount: 1000,
        };
        const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': `handoff-gasless-queue-${label}`,
            ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
          },
          body: JSON.stringify(handoffBody),
        });
        const payload = await handoffResponse.json();
        const handoffId = payload.data.handoffId as string;
        const { payloadHash: _payloadHash, ...boundFields } = boundRequest;
        issuedRequests.set(handoffId, {
          ...boundFields,
          handoffId,
          payloadHash: createGaslessPayloadHash({ ...boundFields, handoffId } as never),
        });
        return handoffId;
      }

      const handoffIds = await Promise.all([createHandoff('a'), createHandoff('b')]);
      const gaslessPath = '/api/dashboard-gateway/v1/settlement/gasless-executions/create-trade';
      const responses = await Promise.all(
        handoffIds.map((handoffId, index) => {
          const body = issuedRequests.get(handoffId)!;
          return fetch(`${baseUrl}/settlement/gasless-executions/create-trade`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Idempotency-Key': `gasless-create-trade-queue-${index}`,
              ...withServiceAuth(gaslessPath, body),
            },
            body: JSON.stringify(body),
          });
        }),
      );

      expect(responses.map((response) => response.status)).toEqual([202, 202]);
      expect(Math.max(...observedConcurrency)).toBe(1);
      expect(observedConcurrency).toEqual([1, 1]);
    } finally {
      server.close();
    }
  });

  test('does not expose the unauthorized direct relayer finalization route', async () => {
    const { server, baseUrl } = await startServer();

    try {
      const body = { action: 'finalize_after_dispute_window', tradeId: '42' };
      const path = '/api/dashboard-gateway/v1/settlement/gasless-executions/operator-action';
      const response = await fetch(`${baseUrl}/settlement/gasless-executions/operator-action`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'removed-operator-action',
          ...withServiceAuth(path, body),
        },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(404);
    } finally {
      server.close();
    }
  });

  test('gasless create-trade rejects expired, mismatched, and tampered execution envelopes', async () => {
    const { server, baseUrl } = await startServer();

    try {
      const handoffBody = {
        platformId: 'agroasys-platform',
        platformHandoffId: 'handoff-gasless-reject',
        tradeId: 'TRD-gasless-reject',
        phase: 'lock',
        settlementChannel: 'cotsel_escrow',
        displayCurrency: 'USD',
        displayAmount: 1000,
      };
      const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-gasless-reject',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
        },
        body: JSON.stringify(handoffBody),
      });
      const handoffPayload = await handoffResponse.json();
      const handoffId = handoffPayload.data.handoffId as string;
      const gaslessPath = '/api/dashboard-gateway/v1/settlement/gasless-executions/create-trade';
      const pastEpoch = (Math.floor(Date.now() / 1000) - 60).toString();
      const futureEpoch = (Math.floor(Date.now() / 1000) + 60).toString();

      for (const [label, body, expectedMessage] of [
        [
          'expired',
          buildGaslessCreateTradeBody(handoffId, {
            expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
          }),
          'expired',
        ],
        [
          'wrong-chain',
          buildGaslessCreateTradeBody(handoffId, { chainId: 999 }),
          'chainId does not match',
        ],
        [
          'wrong-contract',
          buildGaslessCreateTradeBody(handoffId, {
            contractAddress: '0x0000000000000000000000000000000000000123',
          }),
          'contractAddress is not allowlisted',
        ],
        [
          'tampered-hash',
          {
            ...buildGaslessCreateTradeBody(handoffId),
            payloadHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
          },
          'payloadHash does not match',
        ],
        [
          'buyer-usdc-mismatch',
          buildGaslessCreateTradeBody(handoffId, {
            buyerAddress: '0x0000000000000000000000000000000000000222',
          }),
          'buyerAddress must match',
        ],
        [
          'usdc-destination-mismatch',
          {
            ...buildGaslessCreateTradeBody(handoffId),
            usdcAuthorization: {
              ...(buildGaslessCreateTradeBody(handoffId).usdcAuthorization as Record<
                string,
                unknown
              >),
              to: '0x0000000000000000000000000000000000000123',
            },
          },
          'usdcAuthorization.to must match',
        ],
        [
          'amount-breakdown-mismatch',
          buildGaslessCreateTradeBody(handoffId, { supplierSecondTranche: '1' }),
          'totalAmount must match settlement amount breakdown',
        ],
        [
          'buyer-authorization-expired',
          buildGaslessCreateTradeBody(handoffId, {
            buyerAuthorization: {
              ...(buildGaslessCreateTradeBody(handoffId).buyerAuthorization as Record<
                string,
                unknown
              >),
              deadline: pastEpoch,
            },
          }),
          'buyerAuthorization.deadline has expired',
        ],
        [
          'usdc-authorization-future',
          buildGaslessCreateTradeBody(handoffId, {
            usdcAuthorization: {
              ...(buildGaslessCreateTradeBody(handoffId).usdcAuthorization as Record<
                string,
                unknown
              >),
              validAfter: futureEpoch,
            },
          }),
          'usdcAuthorization.validAfter is in the future',
        ],
        [
          'usdc-authorization-expired',
          buildGaslessCreateTradeBody(handoffId, {
            usdcAuthorization: {
              ...(buildGaslessCreateTradeBody(handoffId).usdcAuthorization as Record<
                string,
                unknown
              >),
              validBefore: pastEpoch,
            },
          }),
          'usdcAuthorization.validBefore has expired',
        ],
      ] as const) {
        const response = await fetch(`${baseUrl}/settlement/gasless-executions/create-trade`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': `gasless-create-trade-${label}`,
            ...withServiceAuth(gaslessPath, body),
          },
          body: JSON.stringify(body),
        });
        const payload = await response.json();

        expect(response.status).toBe(400);
        expect(payload.error.code).toBe('VALIDATION_ERROR');
        expect(payload.error.message).toContain(expectedMessage);
      }

      const eventPath = `/api/dashboard-gateway/v1/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`;
      const listResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          headers: {
            ...withServiceAuth(eventPath, null, 'GET'),
          },
        },
      );
      const listPayload = await listResponse.json();
      expect(listPayload.data).toEqual([]);
    } finally {
      server.close();
    }
  });

  test('gasless create-trade must match handoff ricardian hash before execution telemetry', async () => {
    const { server, baseUrl } = await startServer();

    try {
      const handoffBody = {
        platformId: 'agroasys-platform',
        platformHandoffId: 'handoff-gasless-ricardian',
        tradeId: 'TRD-gasless-ricardian',
        phase: 'lock',
        settlementChannel: 'cotsel_escrow',
        displayCurrency: 'USD',
        displayAmount: 1000,
        ricardianHash: '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      };
      const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-gasless-ricardian',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
        },
        body: JSON.stringify(handoffBody),
      });
      const handoffPayload = await handoffResponse.json();
      const handoffId = handoffPayload.data.handoffId as string;
      const gaslessBody = buildGaslessCreateTradeBody(handoffId);
      const gaslessPath = '/api/dashboard-gateway/v1/settlement/gasless-executions/create-trade';

      const response = await fetch(`${baseUrl}/settlement/gasless-executions/create-trade`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'gasless-create-trade-ricardian',
          ...withServiceAuth(gaslessPath, gaslessBody),
        },
        body: JSON.stringify(gaslessBody),
      });
      const payload = await response.json();

      expect(response.status).toBe(409);
      expect(payload.error.code).toBe('CONFLICT');
      expect(payload.error.message).toContain('ricardianHash does not match');

      const eventPath = `/api/dashboard-gateway/v1/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`;
      const listResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          headers: {
            ...withServiceAuth(eventPath, null, 'GET'),
          },
        },
      );
      const listPayload = await listResponse.json();
      expect(listPayload.data).toEqual([]);
    } finally {
      server.close();
    }
  });

  test('gasless create-trade records failed telemetry when simulation fails before broadcast', async () => {
    const { server, baseUrl } = await startServer(
      {},
      {
        async simulateCreateTrade() {
          throw new Error('simulation reverted: authorization deadline expired');
        },
      },
    );

    try {
      const boundRequest = buildGaslessCreateTradeBody('pending');
      const handoffBody = {
        ricardianHash: boundRequest.ricardianHash,
        externalReference: 'controlled-operation',
        executionBinding: executionBindingFixture(
          boundRequest as never,
          'platform-main',
          config.usdcAddress,
        ),
        metadata: {
          executionScopeVersion: 'gasless_create_trade_scope_v1',
          executionScopeHash: createGaslessExecutionScopeHash(boundRequest as never),
        },
        platformId: 'agroasys-platform',
        platformHandoffId: 'handoff-gasless-sim-fail',
        tradeId: 'TRD-gasless-sim-fail',
        phase: 'gasless_create_trade',
        settlementChannel: 'cotsel_escrow',
        displayCurrency: 'USD',
        displayAmount: 1000,
      };
      const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-gasless-sim-fail',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
        },
        body: JSON.stringify(handoffBody),
      });
      const handoffPayload = await handoffResponse.json();
      const handoffId = handoffPayload.data.handoffId as string;
      const { payloadHash: _payloadHash, ...boundFields } = boundRequest;
      const gaslessBody = {
        ...boundFields,
        handoffId,
        payloadHash: createGaslessPayloadHash({ ...boundFields, handoffId } as never),
      };
      const gaslessPath = '/api/dashboard-gateway/v1/settlement/gasless-executions/create-trade';
      const gaslessResponse = await fetch(`${baseUrl}/settlement/gasless-executions/create-trade`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'gasless-create-trade-sim-fail',
          ...withServiceAuth(gaslessPath, gaslessBody),
        },
        body: JSON.stringify(gaslessBody),
      });
      const gaslessPayload = await gaslessResponse.json();

      expect(gaslessResponse.status).toBe(502);
      expect(gaslessPayload.error.code).toBe('UPSTREAM_UNAVAILABLE');

      const eventPath = `/api/dashboard-gateway/v1/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`;
      const listResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          headers: {
            ...withServiceAuth(eventPath, null, 'GET'),
          },
        },
      );
      const listPayload = await listResponse.json();

      expect(listPayload.data.map((event: { eventType: string }) => event.eventType)).toEqual([
        'failed',
        'queued',
        'accepted',
      ]);
      expect(listPayload.data[0].detail).toContain('simulation reverted');
    } finally {
      server.close();
    }
  });

  test('submitted execution events reject unsupported payload fields', async () => {
    const { server, baseUrl } = await startServer();

    try {
      const handoffBody = {
        platformId: 'agroasys-platform',
        platformHandoffId: 'handoff-compat',
        tradeId: 'TRD-compat',
        phase: 'stage_1',
        settlementChannel: 'cotsel_escrow',
        displayCurrency: 'USD',
        displayAmount: 125000,
      };

      const handoffResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-compat',
          'X-Request-Id': 'req-handoff-compat',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', handoffBody),
        },
        body: JSON.stringify(handoffBody),
      });
      const handoffPayload = await handoffResponse.json();
      const handoffId = handoffPayload.data.handoffId as string;

      const eventBody = {
        eventType: 'submitted',
        executionStatus: 'submitted',
        reconciliationStatus: 'pending',
        legacyExecutionRef: 'archived-chain-reference',
        observedAt: '2026-03-11T12:00:00.000Z',
      };
      const eventPath = `/api/dashboard-gateway/v1/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`;

      const eventResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'event-compat',
            'X-Request-Id': 'req-event-compat',
            ...withServiceAuth(eventPath, eventBody),
          },
          body: JSON.stringify(eventBody),
        },
      );
      const eventPayload = await eventResponse.json();

      expect(eventResponse.status).toBe(400);
      expect(eventPayload.error.code).toBe('VALIDATION_ERROR');
      expect(eventPayload.error.message).toContain('unsupported fields');
      expect(eventPayload.error.details.unsupportedFields).toEqual(['legacyExecutionRef']);
    } finally {
      server.close();
    }
  });

  test('service auth, idempotency, and state machine violations are enforced', async () => {
    const { server, baseUrl } = await startServer();

    try {
      const createBody = {
        platformId: 'agroasys-platform',
        platformHandoffId: 'handoff-2',
        tradeId: 'TRD-9002',
        phase: 'lock',
        settlementChannel: 'cotsel_escrow',
        displayCurrency: 'USD',
        displayAmount: 5000,
      };

      const createResponse = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-2',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', createBody),
        },
        body: JSON.stringify(createBody),
      });
      const createPayload = await createResponse.json();
      const handoffId = createPayload.data.handoffId as string;

      const unauthenticated = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-missing-auth',
        },
        body: JSON.stringify(createBody),
      });
      expect(unauthenticated.status).toBe(401);

      const conflictingReplay = await fetch(`${baseUrl}/settlement/handoffs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'handoff-2',
          ...withServiceAuth('/api/dashboard-gateway/v1/settlement/handoffs', {
            ...createBody,
            displayAmount: 6000,
          }),
        },
        body: JSON.stringify({
          ...createBody,
          displayAmount: 6000,
        }),
      });
      expect(conflictingReplay.status).toBe(409);

      const invalidTransitionBody = {
        eventType: 'reconciled',
        executionStatus: 'confirmed',
        reconciliationStatus: 'matched',
        observedAt: '2026-03-11T12:30:00.000Z',
      };
      const eventPath = `/api/dashboard-gateway/v1/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`;
      const invalidTransition = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'event-invalid-transition',
            ...withServiceAuth(eventPath, invalidTransitionBody),
          },
          body: JSON.stringify(invalidTransitionBody),
        },
      );

      expect(invalidTransition.status).toBe(409);

      const submitBody = {
        eventType: 'submitted',
        executionStatus: 'submitted',
        reconciliationStatus: 'pending',
        observedAt: '2026-03-11T12:20:00.000Z',
      };
      const submitResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'event-submitted-before-confirm',
            ...withServiceAuth(eventPath, submitBody),
          },
          body: JSON.stringify(submitBody),
        },
      );
      expect(submitResponse.status).toBe(202);

      const confirmBody = {
        eventType: 'confirmed',
        executionStatus: 'confirmed',
        reconciliationStatus: 'pending',
        observedAt: '2026-03-11T12:20:30.000Z',
      };
      const confirmResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'event-confirmed',
            ...withServiceAuth(eventPath, confirmBody),
          },
          body: JSON.stringify(confirmBody),
        },
      );
      const confirmPayload = await confirmResponse.json();
      expect(confirmResponse.status).toBe(409);
      expect(confirmPayload.error.message).toBe(
        'Chain outcomes are recorded only from gateway-verified finalized evidence',
      );

      for (const executionStatus of ['reverted', 'replaced']) {
        const outcomeBody = { ...confirmBody, eventType: executionStatus, executionStatus };
        const outcomeResponse = await fetch(
          `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Idempotency-Key': `event-${executionStatus}`,
              ...withServiceAuth(eventPath, outcomeBody),
            },
            body: JSON.stringify(outcomeBody),
          },
        );
        expect(outcomeResponse.status).toBe(409);
      }

      const listAfterRefusal = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        { headers: { ...withServiceAuth(eventPath, null, 'GET') } },
      );
      const refusalList = await listAfterRefusal.json();
      expect(
        refusalList.data.map((event: { executionStatus: string }) => event.executionStatus),
      ).toEqual(['submitted']);

      const staleReconcileBody = {
        eventType: 'reconciled',
        executionStatus: 'failed',
        reconciliationStatus: 'matched',
        observedAt: '2026-03-11T12:31:00.000Z',
      };
      const staleReconcileResponse = await fetch(
        `${baseUrl}/settlement/handoffs/${encodeURIComponent(handoffId)}/execution-events`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'event-reconcile-mutates-execution',
            ...withServiceAuth(eventPath, staleReconcileBody),
          },
          body: JSON.stringify(staleReconcileBody),
        },
      );

      expect(staleReconcileResponse.status).toBe(409);
    } finally {
      server.close();
    }
  });
});
