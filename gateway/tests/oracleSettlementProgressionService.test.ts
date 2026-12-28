import { fundedBindingFixture } from './helpers/settlementExecutionBindingFixtures';
/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { OracleSettlementProgressionService } from '../src/core/oracleSettlementProgressionService';
import type { DownstreamServiceOrchestrator } from '../src/core/serviceOrchestrator';
import type { SettlementService } from '../src/core/settlementService';
import type { SettlementHandoffRecord, SettlementStore } from '../src/core/settlementStore';

const handoff = (phase: string, metadata: Record<string, unknown> = {}) =>
  ({
    executionBinding: fundedBindingFixture(phase),
    sourceApiKeyId: 'platform-main',
    platformHandoffId: '42',
    ricardianHash: `0x${'5'.repeat(64)}`,
    handoffId: 'sth-42',
    tradeId: '9001',
    phase,
    metadata,
    reconciliationStatus: 'pending',
  }) as unknown as SettlementHandoffRecord;

const deployment = {
  chainId: 31337,
  escrowAddress: `0x${'1'.repeat(40)}`,
  usdcAddress: `0x${'2'.repeat(40)}`,
};
const noComplianceRecord = {
  getTradeStatus: async () => null,
  getLatestDecision: async () => null,
};
const executionRecorder = () =>
  ({
    recordExecutionEvent: jest.fn().mockResolvedValue({}),
  }) as unknown as SettlementService;

describe('OracleSettlementProgressionService', () => {
  it.each([
    ['initial_release_after_custody_and_documents', '/api/oracle/release-stage1'],
    ['inspection_available_standard', '/api/oracle/confirm-inspection-available/standard'],
    [
      'inspection_available_packaged_local',
      '/api/oracle/confirm-inspection-available/packaged-local',
    ],
  ])('maps %s to the authoritative oracle command', async (phase, path) => {
    const store = { getHandoff: jest.fn().mockResolvedValue(handoff(phase)) };
    const orchestrator = {
      fetch: jest.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true, status: 'SUBMITTED' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    };
    const settlementService = executionRecorder();
    const service = new OracleSettlementProgressionService(
      store as unknown as SettlementStore,
      orchestrator as unknown as DownstreamServiceOrchestrator,
      settlementService,
      noComplianceRecord,
      () => new Date(),
      deployment,
    );

    const result = await service.executeHandoff('sth-42', 'req-42');

    expect(orchestrator.fetch).toHaveBeenCalledWith(
      'oracle',
      expect.objectContaining({
        method: 'POST',
        path,
        body: { tradeId: '9001', requestId: 'req-42', fundedBinding: fundedBindingFixture(phase) },
        authenticated: true,
        readOnly: false,
      }),
    );
    expect(result).toMatchObject({ handoffId: 'sth-42', phase, oraclePath: path });
    expect(result.disposition).toBe('submitted');
    expect(settlementService.recordExecutionEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        handoffId: 'sth-42',
        eventType: 'submitted',
        executionStatus: 'submitted',
        reconciliationStatus: 'pending',
        providerStatus: 'oracle_submitted',
        requestId: 'req-42',
      }),
    );
  });

  it('classifies a converged initial release as already completed', async () => {
    const store = {
      getHandoff: jest
        .fn()
        .mockResolvedValue(handoff('initial_release_after_custody_and_documents')),
    };
    const orchestrator = {
      fetch: jest.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            status: 'SUBMITTED',
            idempotent: true,
            txHash: `0x${'a'.repeat(64)}`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    };
    const service = new OracleSettlementProgressionService(
      store as unknown as SettlementStore,
      orchestrator as unknown as DownstreamServiceOrchestrator,
      executionRecorder(),
      noComplianceRecord,
      () => new Date(),
      deployment,
    );

    const result = await service.executeHandoff('sth-42', 'req-42');

    expect(result).toMatchObject({
      disposition: 'already_completed',
      oracle: { idempotent: true, txHash: `0x${'a'.repeat(64)}` },
    });
  });

  const finalized = {
    modelVersion: 'cotsel.transaction-finality.v1',
    state: 'finalized',
    final: true,
  };

  async function recordOracleResponse(body: Record<string, unknown>) {
    const store = {
      getHandoff: jest
        .fn()
        .mockResolvedValue(handoff('initial_release_after_custody_and_documents')),
    };
    const orchestrator = {
      fetch: jest.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            txHash: `0x${'b'.repeat(64)}`,
            blockNumber: 123,
            ...body,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    };
    const settlementService = executionRecorder();
    const service = new OracleSettlementProgressionService(
      store as unknown as SettlementStore,
      orchestrator as unknown as DownstreamServiceOrchestrator,
      settlementService,
      noComplianceRecord,
      () => new Date(),
      deployment,
    );

    await service.executeHandoff('sth-42', 'req-confirmed');
    return settlementService.recordExecutionEvent as jest.Mock;
  }

  it('records confirmed oracle truth without marking it reconciled', async () => {
    const recorded = await recordOracleResponse({ status: 'CONFIRMED', finality: finalized });

    expect(recorded).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'confirmed',
        executionStatus: 'confirmed',
        reconciliationStatus: 'pending',
        providerStatus: 'oracle_confirmed',
        txHash: `0x${'b'.repeat(64)}`,
        metadata: expect.objectContaining({ oracleBlockNumber: 123, oracleFinality: finalized }),
      }),
    );
  });

  it.each([
    ['no finality', {}],
    ['a safe position', { finality: { ...finalized, state: 'safe', final: false } }],
    ['a non-final finalized claim', { finality: { ...finalized, final: false } }],
    [
      'another model version',
      { finality: { ...finalized, modelVersion: 'cotsel.transaction-finality.v0' } },
    ],
  ])('keeps a CONFIRMED status with %s as submitted', async (_label, extra) => {
    const recorded = await recordOracleResponse({ status: 'CONFIRMED', ...extra });

    expect(recorded).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'submitted',
        executionStatus: 'submitted',
        metadata: expect.objectContaining({ oracleStatus: 'CONFIRMED' }),
      }),
    );
  });

  it('fails closed for governed dispute resolution instead of auto-executing it', async () => {
    const store = { getHandoff: jest.fn().mockResolvedValue(handoff('dispute_resolution')) };
    const orchestrator = { fetch: jest.fn() };
    const service = new OracleSettlementProgressionService(
      store as unknown as SettlementStore,
      orchestrator as unknown as DownstreamServiceOrchestrator,
      executionRecorder(),
      noComplianceRecord,
      () => new Date(),
      deployment,
    );

    await expect(service.executeHandoff('sth-42', 'req-42')).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT',
    });
    expect(orchestrator.fetch).not.toHaveBeenCalled();
  });

  it.each(['final_release_after_inspection_acceptance', 'final_release_after_notice_deadline'])(
    'rejects unreviewed Oracle-only %s before any remote request or execution event',
    async (phase) => {
      const store = {
        getHandoff: jest.fn().mockResolvedValue(handoff(phase)),
      };
      const orchestrator = { fetch: jest.fn() };
      const recorder = executionRecorder();
      const service = new OracleSettlementProgressionService(
        store as unknown as SettlementStore,
        orchestrator as unknown as DownstreamServiceOrchestrator,
        recorder,
        noComplianceRecord,
      );

      await expect(service.executeHandoff('sth-42', 'req-42')).rejects.toMatchObject({
        statusCode: 409,
        code: 'CONFLICT',
      });
      expect(orchestrator.fetch).not.toHaveBeenCalled();
      expect(recorder.recordExecutionEvent).not.toHaveBeenCalled();
    },
  );

  it('preserves the approved acceptance purpose after the notice window expires', async () => {
    const store = {
      getHandoff: jest.fn().mockResolvedValue(
        handoff('final_release_after_inspection_acceptance', {
          noticeDeadlineAt: '2026-07-17T08:00:00.000Z',
        }),
      ),
    };
    const orchestrator = {
      fetch: jest.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true, status: 'SUBMITTED' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    };
    const service = new OracleSettlementProgressionService(
      store as unknown as SettlementStore,
      orchestrator as unknown as DownstreamServiceOrchestrator,
      executionRecorder(),
      noComplianceRecord,
      () => new Date('2026-07-17T08:00:01.000Z'),
      deployment,
    );

    await expect(service.executeHandoff('sth-42', 'req-42')).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT',
    });
    expect(orchestrator.fetch).not.toHaveBeenCalled();
  });

  it('fails closed when a legacy handoff is not bound to an on-chain trade id', async () => {
    const store = {
      getHandoff: jest.fn().mockResolvedValue({
        ...handoff('inspection_available_standard'),
        tradeId: 'ORD-000042',
      }),
    };
    const orchestrator = { fetch: jest.fn() };
    const service = new OracleSettlementProgressionService(
      store as unknown as SettlementStore,
      orchestrator as unknown as DownstreamServiceOrchestrator,
      executionRecorder(),
      noComplianceRecord,
      () => new Date(),
      deployment,
    );

    await expect(service.executeHandoff('sth-42', 'req-42')).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT',
    });
    expect(orchestrator.fetch).not.toHaveBeenCalled();
  });

  it('fails closed when the oracle rejects or returns malformed truth', async () => {
    const store = {
      getHandoff: jest
        .fn()
        .mockResolvedValue(handoff('initial_release_after_custody_and_documents')),
    };
    const orchestrator = {
      fetch: jest
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ success: false, message: 'wrong state' }), { status: 409 }),
        ),
    };
    const service = new OracleSettlementProgressionService(
      store as unknown as SettlementStore,
      orchestrator as unknown as DownstreamServiceOrchestrator,
      executionRecorder(),
      noComplianceRecord,
      () => new Date(),
      deployment,
    );

    await expect(service.executeHandoff('sth-42', 'req-42')).rejects.toMatchObject({
      statusCode: 502,
      code: 'UPSTREAM_UNAVAILABLE',
    });
  });

  it.each(['TERMINAL_FAILURE', 'EXHAUSTED_NEEDS_REDRIVE', 'PENDING', 'EXECUTING'])(
    'does not complete a handoff when the oracle reports %s',
    async (status) => {
      const store = {
        getHandoff: jest
          .fn()
          .mockResolvedValue(handoff('initial_release_after_custody_and_documents')),
      };
      const orchestrator = {
        fetch: jest.fn().mockResolvedValue(
          new Response(JSON.stringify({ success: status === 'PENDING', status }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      };
      const service = new OracleSettlementProgressionService(
        store as unknown as SettlementStore,
        orchestrator as unknown as DownstreamServiceOrchestrator,
        executionRecorder(),
        noComplianceRecord,
        () => new Date(),
        deployment,
      );

      await expect(service.executeHandoff('sth-42', 'req-42')).rejects.toMatchObject({
        statusCode: 502,
        code: 'UPSTREAM_UNAVAILABLE',
      });
    },
  );
  it('routes an original funded trade only to its approved retained Oracle after cutover', async () => {
    const stored = handoff('initial_release_after_custody_and_documents');
    const fetch = jest
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ success: true, status: 'SUBMITTED' }), { status: 200 }),
      );
    const config = {
      ...deployment,
      chainId: 84532,
      escrowAddress: `0x${'6'.repeat(40)}`,
      retainedSettlementRails: [
        {
          ...deployment,
          rpcUrl: 'https://primary.example.test',
          rpcFallbackUrls: ['https://witness.example.test'],
          railManifestSha256: 'a'.repeat(64),
          indexerCoverageUrl: 'https://indexer.example.test',
          reconciliationCoverageUrl: 'https://recon.example.test',
          executionOracleBaseUrl: 'https://retained-oracle.example.test',
        },
      ],
    };
    const create = (value: typeof config, compliance = noComplianceRecord as never) =>
      new OracleSettlementProgressionService(
        { getHandoff: async () => stored } as never,
        { fetch } as never,
        executionRecorder(),
        compliance,
        () => new Date(),
        value,
      );
    await create(config).executeHandoff('sth-42', 'req-42');
    expect(fetch).toHaveBeenCalledWith(
      `retained_oracle:31337:${deployment.escrowAddress}`,
      expect.objectContaining({
        body: expect.objectContaining({ fundedBinding: stored.executionBinding }),
      }),
    );
    fetch.mockClear();
    const blocked = { getTradeStatus: async () => ({ oracleProgressionBlocked: true }) } as never;
    await expect(create(config, blocked).executeHandoff('sth-42', 'req-42')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'compliance_hold' },
    });
    await expect(
      create({ ...config, retainedSettlementRails: [] }).executeHandoff('sth-42', 'req-42'),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects missing and changed stored bindings before contacting an executor', async () => {
    for (const change of [
      { executionBinding: null },
      { tradeId: '9002' },
      { sourceApiKeyId: 'different-owner' },
      { phase: 'final_release_after_notice_deadline' },
    ]) {
      const fetch = jest.fn();
      const stored = { ...handoff('initial_release_after_custody_and_documents'), ...change };
      const service = new OracleSettlementProgressionService(
        { getHandoff: async () => stored } as never,
        { fetch } as never,
        executionRecorder(),
        noComplianceRecord,
        () => new Date(),
        deployment,
      );
      await expect(service.executeHandoff('sth-42', 'req-42')).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(fetch).not.toHaveBeenCalled();
    }
  });
});
