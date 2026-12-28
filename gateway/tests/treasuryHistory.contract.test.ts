import { createApp } from '../src/app';
import { TreasuryHistoryService } from '../src/core/treasuryHistory';
import { createSchemaValidator } from '../src/openapi/contract';
import { loadOpenApiSpec } from '../src/openapi/spec';
import { createTreasuryRouter } from '../src/routes/treasury';
import { baseTestGatewayConfig as config } from './support/testConfig';

const history = {
  scope: 'entry',
  recordId: 501,
  complete: true,
  records: [
    {
      id: 'correction:2',
      kind: 'correction',
      at: '2026-04-06T00:00:00.000Z',
      status: 'COMPLETED',
      otherStatus: 'FAILED',
      actor: 'approver',
      detail: 'Bank statement checked',
      evidenceReference: null,
      approvalReference: 'FIN-42',
      resolvesConflictId: 1,
      resolved: null,
      applied: null,
    },
  ],
};

async function read(
  path: string,
  {
    status = 200,
    capabilities = ['treasury:read'] as string[],
    role = 'admin' as string | null,
  } = {},
) {
  const fetchOwner = jest.fn(async () =>
    Response.json(status === 200 ? { success: true, data: history } : {}, { status }),
  );
  const session = role && {
    userId: 'operator',
    walletAddress: null,
    role,
    capabilities,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  const app = createApp(config, {
    version: 'test',
    commitSha: 'test',
    buildTime: 'test',
    readinessCheck: async () => [],
    extraRouter: createTreasuryRouter({
      authSessionClient: {
        resolveSession: async () => session as never,
        checkReadiness: async () => undefined,
      },
      config,
      treasuryReadService: {} as never,
      treasuryWorkflowService: {} as never,
      treasuryHistory: new TreasuryHistoryService({ fetch: fetchOwner }),
    }),
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };
    const response = await fetch(
      `http://127.0.0.1:${port}/api/dashboard-gateway/v1/treasury/${path}`,
      { headers: { authorization: 'Bearer session' } },
    );
    return { status: response.status, body: await response.json(), fetchOwner };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('treasury record history', () => {
  it('reads the owner history of an entry and a batch', async () => {
    const entry = await read('entries/501/history');
    expect(entry.status).toBe(200);
    const validate = createSchemaValidator(
      loadOpenApiSpec(),
      '#/components/schemas/TreasuryRecordHistoryResponse',
    );
    expect(validate(entry.body)).toBe(true);
    expect(entry.fetchOwner).toHaveBeenCalledWith(
      'treasury',
      expect.objectContaining({ method: 'GET', path: '/api/treasury/v1/entries/501/history' }),
    );
    expect((await read('sweep-batches/11/history')).fetchOwner).toHaveBeenCalledWith(
      'treasury',
      expect.objectContaining({ path: '/api/treasury/v1/sweep-batches/11/history' }),
    );
  });

  it('keeps missing and unavailable distinct and refuses an invalid id before the owner', async () => {
    expect((await read('entries/501/history', { status: 404 })).status).toBe(404);
    expect((await read('entries/501/history', { status: 500 })).status).toBe(502);
    const invalid = await read('entries/abc/history');
    expect(invalid.status).toBe(400);
    expect(invalid.fetchOwner).not.toHaveBeenCalled();
  });

  it.each([
    [{ role: null }, 401],
    [{ role: 'buyer' }, 403],
    [{ capabilities: ['governance:read'] }, 403],
  ])('refuses a session without treasury access: %j', async (session, expected) => {
    const { status, fetchOwner } = await read('entries/501/history', session);
    expect(status).toBe(expected);
    expect(fetchOwner).not.toHaveBeenCalled();
  });
});
