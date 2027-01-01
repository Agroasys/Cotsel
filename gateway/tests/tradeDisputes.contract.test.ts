import { createApp } from '../src/app';
import type { IndexerGraphqlClient } from '../src/core/indexerGraphqlClient';
import { TradeDisputeService } from '../src/core/tradeDisputes';
import { createSchemaValidator } from '../src/openapi/contract';
import { loadOpenApiSpec } from '../src/openapi/spec';
import { createTradeRouter } from '../src/routes/trades';
import { baseTestGatewayConfig as config } from './support/testConfig';

const spec = loadOpenApiSpec();
const event = {
  timestamp: '2026-12-01T10:00:00.000000Z',
  txHash: `0x${'a'.repeat(64)}`,
  proposer: null,
  approver: null,
  requiredApprovals: null,
  cancelledBy: null,
};
const proposal = {
  proposalId: '3',
  disputeStatus: 'REFUND',
  approvalCount: 1,
  executed: false,
  cancelled: false,
  createdAt: '2026-12-01T10:00:00.000000Z',
  expiresAt: '2999-01-01T00:00:00.000000Z',
  proposer: '0xproposer',
  events: [{ ...event, eventName: 'DisputeSolutionProposed', proposer: '0xproposer' }],
};

async function read(
  disputes: unknown[] | null,
  {
    role = 'admin',
    path = '7',
    governanceChangedAt,
  }: { role?: 'admin' | 'buyer' | null; path?: string; governanceChangedAt?: string } = {},
) {
  const query = jest.fn(async () => ({
    data: {
      trades: disputes ? [{ tradeId: '7', disputes }] : [],
      systemEvents: governanceChangedAt ? [{ timestamp: governanceChangedAt }] : [],
      overviewSnapshotById: { lastIndexedAt: '2026-12-02T10:00:00.000000Z' },
    },
  }));
  const indexer = { query } as unknown as Pick<IndexerGraphqlClient, 'query'>;
  const session = role && {
    userId: 'operator',
    walletAddress: null,
    role,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  const app = createApp(config, {
    version: 'test',
    commitSha: 'test',
    buildTime: 'test',
    readinessCheck: async () => [],
    extraRouter: createTradeRouter({
      authSessionClient: {
        resolveSession: async () => session as never,
        checkReadiness: async () => undefined,
      },
      config,
      tradeReadService: {} as never,
      tradeDisputeService: new TradeDisputeService(indexer),
    }),
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };
    const response = await fetch(
      `http://127.0.0.1:${port}/api/dashboard-gateway/v1/trades/${path}/disputes`,
      { headers: { authorization: 'Bearer session' } },
    );
    return { status: response.status, body: await response.json(), query };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('trade dispute proposals', () => {
  it('closes an open proposal when the administrators change after it', async () => {
    const stateAfter = async (governanceChangedAt: string) =>
      (await read([proposal], { governanceChangedAt })).body.data;
    expect(await stateAfter('2026-12-01T11:00:00.000000Z')).toMatchObject({
      sourceFreshAt: '2026-12-02T10:00:00.000Z',
      proposals: [{ state: 'superseded' }],
    });
    expect((await stateAfter('2026-11-30T11:00:00.000000Z')).proposals[0].state).toBe(
      'awaiting_approvals',
    );
  });

  it('derives each state and the recorded threshold, and matches the contract', async () => {
    const approved = {
      ...event,
      eventName: 'DisputeApproved',
      approver: '0xapprover',
      requiredApprovals: 2,
    };
    const { status, body } = await read([
      { ...proposal, proposalId: '6', expiresAt: null },
      {
        ...proposal,
        proposalId: '5',
        disputeStatus: 'RESOLVE',
        executed: true,
        approvalCount: 2,
        events: [...proposal.events, approved, { ...event, eventName: 'DisputeFinalized' }],
      },
      { ...proposal, proposalId: '4', expiresAt: '2026-01-01T00:00:00Z' },
      {
        ...proposal,
        cancelled: true,
        events: [{ ...event, eventName: 'DisputeProposalExpiredCancelled', cancelledBy: '0xc' }],
      },
    ]);
    expect(status).toBe(200);
    const validate = createSchemaValidator(spec, '#/components/schemas/TradeDisputesResponse');
    expect(validate(body)).toBe(true);
    expect(
      body.data.proposals.map((row: Record<string, unknown>) => [
        row.state,
        row.resolution,
        row.requiredApprovals,
      ]),
    ).toEqual([
      ['awaiting_approvals', 'refund_buyer', null],
      ['executed', 'release_supplier', 2],
      ['expired', 'refund_buyer', null],
      ['cancelled', 'refund_buyer', null],
    ]);
    expect(body.data.proposals[1].events.map((row: { actor: string }) => row.actor)).toEqual([
      '0xproposer',
      '0xapprover',
      null,
    ]);
    expect(body.data.complete).toBe(true);
  });

  it('separates no proposals, no trade, missing records and a malformed owner reply', async () => {
    expect((await read([])).body.data).toMatchObject({
      tradeId: '7',
      proposals: [],
      complete: true,
    });
    expect((await read(null)).status).toBe(404);
    const many = await read(Array.from({ length: 51 }, () => proposal));
    expect(many.body.data.proposals).toHaveLength(50);
    expect(many.body.data.complete).toBe(false);
    expect((await read([{ ...proposal, disputeStatus: 'SPLIT' }])).status).toBe(502);
    expect((await read([{ ...proposal, createdAt: 'yesterday' }])).status).toBe(502);
  });

  it.each([
    [null, 401],
    ['buyer', 403],
  ] as const)('refuses %s before reading the indexer', async (role, expected) => {
    const { status, query } = await read([], { role });
    expect(status).toBe(expected);
    expect(query).not.toHaveBeenCalled();
  });
});
