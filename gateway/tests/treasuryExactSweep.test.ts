/** SPDX-License-Identifier: Apache-2.0 */
import {
  AgroasysEscrow__factory,
  EscrowRecoveryRegistry__factory,
  createManagedRpcProvider,
  treasurySweepBatchReference,
} from '@agroasys/sdk';
import { AbiCoder, Interface, keccak256 } from 'ethers';
import { createApp } from '../src/app';
import {
  buildExactTreasurySweep,
  exactTreasurySweepAvailable,
} from '../src/core/treasuryExactSweep';
import {
  classifyExactSweepActivity,
  readExactSweepResolution,
  readExactTreasuryExecutionEvidence,
} from '../src/core/treasuryPreparationEvidence';
import type {
  TreasuryWorkflowClient,
  TreasuryWorkflowMutationContext,
} from '../src/core/treasuryWorkflowService';
import { createTreasuryRouter } from '../src/routes/treasury';
import { sendInProcessRequest } from './support/inProcessHttp';
import { baseTestGatewayConfig } from './support/testConfig';
import { createTreasurySessionClient } from './support/treasurySessions';
import { parseAudit } from '../src/routes/treasuryRequest';

jest.mock('@agroasys/sdk', () => ({
  ...jest.requireActual('@agroasys/sdk'),
  createManagedRpcProvider: jest.fn(),
}));

const abi = AgroasysEscrow__factory.createInterface();
const registryAbi: Interface = EscrowRecoveryRegistry__factory.createInterface();
const signer = '0x0000000000000000000000000000000000000021';
const receiver = '0x0000000000000000000000000000000000000022';
const hash = `0x${'ab'.repeat(32)}`;
const now = 1_800_000_000;
const block = { number: 25, hash, timestamp: now - 10 };
const config = {
  ...baseTestGatewayConfig,
  stepUpAcceptedStrengths: ['hardware_webauthn'],
  stepUpMaxAgeSeconds: 300,
};
const batch = {
  batchId: 3,
  batchKey: 'approved-3',
  amountRaw: '42',
  payoutReceiver: receiver,
  escrowAddress: config.escrowAddress,
};
const context = {
  session: {
    expiresAt: now + 3600,
    authentication: { authTime: now - 60, strength: 'hardware_webauthn' },
  },
  signerPolicy: { binding: { walletAddress: signer } },
} as TreasuryWorkflowMutationContext;

function providerFor(
  options: {
    legacy?: boolean;
    alreadyExecuted?: boolean;
    payoutReceiver?: string;
    chainId?: bigint;
  } = {},
) {
  const provider = {
    getNetwork: async () => ({ chainId: options.chainId ?? BigInt(config.chainId) }),
    getBlock: async () => block,
    getTransactionCount: async () => 4,
    call: jest.fn(async ({ data }: { data: string }) => {
      if (data.startsWith(abi.getFunction('treasurySweepExecuted').selector)) {
        return options.legacy
          ? '0x'
          : abi.encodeFunctionResult('treasurySweepExecuted', [options.alreadyExecuted ?? false]);
      }
      if (data === abi.getFunction('usdcToken').selector)
        return abi.encodeFunctionResult('usdcToken', [config.usdcAddress]);
      if (data === abi.getFunction('treasuryAddress').selector)
        return abi.encodeFunctionResult('treasuryAddress', [signer]);
      if (data === abi.getFunction('treasuryPayoutAddress').selector)
        return abi.encodeFunctionResult('treasuryPayoutAddress', [
          options.payoutReceiver ?? receiver,
        ]);
      return '0x';
    }),
  };
  jest.mocked(createManagedRpcProvider).mockReturnValue(provider as never);
  return provider;
}

beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now * 1000));
afterEach(() => jest.restoreAllMocks());

test.each([
  ['prepare-execution', false, signer, 403],
  ['prepare-execution', true, receiver, 403],
  ['prepare-execution', true, signer, 200],
  ['resolve-execution', true, receiver, 403],
  ['resolve-execution', true, signer, 200],
] as const)(
  'applies the emergency signer policy to %s (governance capability %s, signer %s)',
  async (route, hasGovernance, signerWallet, expectedStatus) => {
    const prepareExactSweep = jest.fn().mockResolvedValue({});
    const resolveExactSweep = jest.fn().mockResolvedValue({});
    const routeConfig = { ...config, enableMutations: true, writeAllowlist: ['uid-admin'] };
    const treasuryRouter = createTreasuryRouter({
      config: routeConfig,
      authSessionClient: createTreasurySessionClient('admin', {
        capabilities: [
          'treasury:read',
          'treasury:execute_match',
          ...(hasGovernance ? (['governance:write'] as const) : []),
        ],
        signerAuthorizations: [
          {
            bindingId: 'emergency-admin',
            actionClass: 'governance',
            walletAddress: signer,
            environment: 'test',
            approvedAt: '2026-03-14T00:00:00.000Z',
            approvedBy: 'policy-owner',
            ticketRef: 'FIN-211',
            notes: null,
          },
        ],
      }),
      treasuryReadService: { getTreasurySnapshot: jest.fn() },
      treasuryWorkflowService: {
        prepareExactSweep,
        resolveExactSweep,
      } as unknown as TreasuryWorkflowClient,
    });
    const app = createApp(routeConfig, {
      version: '0.1.0',
      commitSha: 'test',
      buildTime: '2026-03-14T00:00:00.000Z',
      readinessCheck: async () => [],
      extraRouter: treasuryRouter,
    });
    const response = await sendInProcessRequest(app, {
      method: 'POST',
      path: `/api/dashboard-gateway/v1/treasury/sweep-batches/3/${route}`,
      headers: { authorization: 'Bearer sess-admin', 'content-type': 'application/json' },
      body: JSON.stringify({
        signerWallet,
        emergencyAction: 'approve',
        audit: {
          reason: 'Approve emergency sweep',
          ticketRef: 'FIN-211',
          evidenceReferences: [hash],
        },
        batchReference: treasurySweepBatchReference(batch.batchId, batch.batchKey),
        approvalIntentHash: hash,
      }),
    });
    expect(response.status).toBe(expectedStatus);
    const service = route === 'prepare-execution' ? prepareExactSweep : resolveExactSweep;
    expect(service).toHaveBeenCalledTimes(expectedStatus === 200 ? 1 : 0);
  },
);

test('binds emergency execution to the live exact approval', async () => {
  const registry = '0x0000000000000000000000000000000000000023';
  const batchReference = treasurySweepBatchReference(batch.batchId, batch.batchKey);
  const deadline = now + 100;
  const sweep = [batchReference, batch.amountRaw, receiver, deadline, 2];
  const intentHash = keccak256(
    AbiCoder.defaultAbiCoder().encode(['tuple(bytes32,uint256,address,uint256,uint256)'], [sweep]),
  );
  const emergencyContext: TreasuryWorkflowMutationContext = {
    ...context,
    signerPolicy: { ...context.signerPolicy!, actionClass: 'governance' },
  };
  const provider = providerFor();
  const baseCall = provider.call.getMockImplementation()!;
  provider.call.mockImplementation(async ({ data }) => {
    if (data === abi.getFunction('recoveryRegistry').selector)
      return abi.encodeFunctionResult('recoveryRegistry', [registry]);
    if (data === abi.getFunction('governanceEpoch').selector)
      return abi.encodeFunctionResult('governanceEpoch', [2]);
    if (data.startsWith(registryAbi.getFunction('emergencyTreasuryApprovals')!.selector))
      return registryAbi.encodeFunctionResult('emergencyTreasuryApprovals', [
        intentHash,
        deadline,
        2,
        1,
      ]);
    return baseCall({ data });
  });
  await expect(
    buildExactTreasurySweep(config, batch.batchId, batch, emergencyContext, 'execute'),
  ).resolves.toMatchObject({
    emergency: { action: 'execute', epoch: '2', intentHash },
    txRequest: {
      to: registry,
      data: registryAbi.encodeFunctionData('executeEmergencyTreasurySweep', [sweep]),
    },
  });
  await expect(
    buildExactTreasurySweep(
      config,
      batch.batchId,
      { ...batch, amountRaw: '43' },
      emergencyContext,
      'execute',
    ),
  ).rejects.toThrow('Emergency approval differs from the Finance-approved batch');
  await expect(
    buildExactTreasurySweep(config, batch.batchId, batch, context, 'execute'),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('binds emergency matching to the actual escrow registry and prepared administrator', async () => {
  const registry = '0x0000000000000000000000000000000000000023';
  const reference = treasurySweepBatchReference(batch.batchId, batch.batchKey);
  const data = registryAbi.encodeFunctionData('executeEmergencyTreasurySweep', [
    [reference, batch.amountRaw, receiver, now + 100, 2],
  ]);
  const transaction = {
    hash,
    from: signer,
    to: registry,
    data,
    chainId: BigInt(config.chainId),
    value: 0n,
    nonce: 4,
    blockHash: block.hash,
    blockNumber: block.number,
  };
  const provider = providerFor();
  Object.assign(provider, { getTransaction: jest.fn().mockResolvedValue(transaction) });
  provider.call.mockResolvedValue(abi.encodeFunctionResult('recoveryRegistry', [registry]));
  const query = jest.fn().mockResolvedValue({
    rows: [
      {
        preparation: {
          simulationBlockNumber: block.number - 1,
          expiresAt: new Date((now + 100) * 1000).toISOString(),
          txRequest: {
            from: signer,
            to: registry,
            data,
            chainId: config.chainId,
            value: '0',
            nonce: 4,
          },
        },
      },
    ],
  });
  await expect(
    readExactTreasuryExecutionEvidence({ query } as never, config, hash),
  ).resolves.toEqual({
    batchReference: reference,
    transactionHash: hash,
    blockHash: block.hash,
    emergencyExecution: { registry, administrator: signer },
  });
  transaction.to = receiver;
  await expect(
    readExactTreasuryExecutionEvidence({ query } as never, config, hash),
  ).resolves.toBeUndefined();
});

test('requires evidence for an exact sweep without changing other Treasury audit inputs', () => {
  const audit = { reason: 'Approved Treasury batch transfer', ticketRef: 'FIN-300' };
  expect(() => parseAudit(audit, true)).toThrow('An audit evidence reference is required');
  expect(parseAudit(audit)).toMatchObject(audit);
  expect(
    parseAudit({ ...audit, evidenceReferences: [' incident://FIN-300 '] }, true),
  ).toMatchObject({ evidenceReferences: ['incident://FIN-300'] });
});

test('reports RPC failure separately from legacy sweep capability', async () => {
  providerFor({ legacy: true });
  await expect(exactTreasurySweepAvailable(config)).resolves.toBe(false);
  const unavailable = providerFor();
  unavailable.call.mockRejectedValueOnce(new Error('RPC unavailable'));
  await expect(exactTreasurySweepAvailable(config)).rejects.toMatchObject({
    code: 'UPSTREAM_UNAVAILABLE',
  });
});

test.each(['0x', null, undefined])(
  'accepts an empty getter revert on a legacy cohort (%s)',
  async (data) => {
    const provider = providerFor();
    provider.call.mockRejectedValueOnce(
      Object.assign(new Error('missing getter'), {
        code: 'CALL_EXCEPTION',
        ...(data === undefined ? {} : { data }),
      }),
    );
    await expect(exactTreasurySweepAvailable(config)).resolves.toBe(false);
  },
);

test('does not treat a wrong chain or a nonempty revert as a legacy cohort', async () => {
  const wrongChain = providerFor({ chainId: 1n });
  wrongChain.call.mockRejectedValueOnce({ code: 'CALL_EXCEPTION', data: '0x' });
  await expect(exactTreasurySweepAvailable(config)).rejects.toMatchObject({
    code: 'UPSTREAM_UNAVAILABLE',
  });
  expect(wrongChain.call).not.toHaveBeenCalled();

  providerFor().call.mockRejectedValueOnce({ code: 'CALL_EXCEPTION', data: '0x1234' });
  await expect(exactTreasurySweepAvailable(config)).rejects.toMatchObject({
    code: 'UPSTREAM_UNAVAILABLE',
  });
});

test('encodes and simulates the exact approved batch on the approved rail with bounded expiry', async () => {
  const provider = providerFor();
  const deadline = now + 240;
  const data = abi.encodeFunctionData('claimTreasuryExact', [
    treasurySweepBatchReference(3, 'approved-3'),
    42,
    receiver,
    deadline,
  ]);
  const preparation = await buildExactTreasurySweep(config, 3, batch, context);
  expect(preparation).toMatchObject({
    batchId: 3,
    amountRaw: '42',
    payoutReceiver: receiver,
    expiresAt: new Date(deadline * 1000).toISOString(),
    txRequest: {
      chainId: config.chainId,
      from: signer,
      to: config.escrowAddress,
      data,
      value: '0',
      nonce: 4,
    },
  });
  expect(provider.call).toHaveBeenLastCalledWith({
    from: signer,
    to: config.escrowAddress,
    data,
    blockTag: block.number,
  });
});

test.each([
  [{ legacy: true }, 'unavailable on this escrow cohort'],
  [{ alreadyExecuted: true }, 'already executed on chain'],
  [{ payoutReceiver: signer }, 'does not match the approved on-chain rail'],
])('refuses an unavailable or unsafe execution rail', async (options, reason) => {
  providerFor(options);
  await expect(buildExactTreasurySweep(config, 3, batch, context)).rejects.toThrow(reason);
});

test('recognizes only a later canonical transaction whose fields match the recorded Treasury handoff', async () => {
  providerFor();
  const prepared = await buildExactTreasurySweep(config, 3, batch, context);
  const query = jest.fn().mockResolvedValue({ rows: [{ preparation: prepared }] });
  const request = prepared.txRequest;
  const observed = { ...request, blockNumber: block.number + 1 };
  await expect(
    classifyExactSweepActivity({ query } as never, prepared.batchReference, observed, now),
  ).resolves.toBe('matched');
  await expect(
    classifyExactSweepActivity(
      { query } as never,
      prepared.batchReference,
      { ...observed, nonce: observed.nonce + 1 },
      now,
    ),
  ).resolves.toBe('intent_mismatch');
  await expect(
    classifyExactSweepActivity(
      { query } as never,
      prepared.batchReference,
      { ...observed, blockNumber: block.number },
      now,
    ),
  ).resolves.toBe('intent_mismatch');
  await expect(
    classifyExactSweepActivity({ query } as never, prepared.batchReference, observed, now + 240),
  ).resolves.toBe('late_broadcast');
  query.mockResolvedValue({ rows: [] });
  await expect(
    classifyExactSweepActivity({ query } as never, prepared.batchReference, observed, now),
  ).resolves.toBe('unmatched');
});

test('treats a different-amount sweep of an approved reference by another caller as an intent mismatch', async () => {
  providerFor();
  const prepared = await buildExactTreasurySweep(config, 3, batch, context);
  const query = jest.fn().mockResolvedValue({ rows: [{ preparation: prepared }] });
  const [batchReference, amount, expectedReceiver, deadline] = abi.decodeFunctionData(
    'claimTreasuryExact',
    prepared.txRequest.data,
  );
  const frontRun = {
    ...prepared.txRequest,
    from: '0x0000000000000000000000000000000000000099',
    nonce: 0,
    data: abi.encodeFunctionData('claimTreasuryExact', [
      batchReference,
      1n,
      expectedReceiver,
      deadline,
    ]),
    blockNumber: block.number + 1,
  };
  expect(amount).not.toBe(1n);
  await expect(
    classifyExactSweepActivity({ query } as never, prepared.batchReference, frontRun, now),
  ).resolves.toBe('intent_mismatch');
});

test.each([
  [false, now - 9, 'pending'],
  [false, now - 10, 'expired_unexecuted'],
  [true, now - 20, 'executed'],
] as const)(
  'uses the finalized replay guard and all applicable deadlines',
  async (alreadyExecuted, expiry, status) => {
    const provider = providerFor({ alreadyExecuted });
    const reference = treasurySweepBatchReference(3, 'approved-3');
    const query = jest.fn().mockResolvedValue({
      rows: [
        { expires_at: new Date((now - 20) * 1000).toISOString() },
        { expires_at: new Date(expiry * 1000).toISOString() },
      ],
    });
    await expect(
      readExactSweepResolution({ query } as never, config, 3, reference),
    ).resolves.toEqual({
      status,
      blockNumber: block.number,
      blockHash: block.hash,
    });
    expect(provider.call).toHaveBeenCalledWith({
      to: config.escrowAddress,
      data: abi.encodeFunctionData('treasurySweepExecuted', [reference]),
      blockTag: block.number,
    });
  },
);

test.each([
  [true, 'approved'],
  [false, 'expired_unexecuted'],
] as const)('resolves the finalized historical approval state', async (recorded, status) => {
  const reference = treasurySweepBatchReference(batch.batchId, batch.batchKey);
  const intentHash = `0x${'cd'.repeat(32)}`;
  const registry = '0x0000000000000000000000000000000000000023';
  const getApproval = registryAbi.encodeFunctionData('emergencyTreasuryHasApproved', [
    intentHash,
    signer,
  ]);
  const provider = providerFor();
  const baseCall = provider.call.getMockImplementation()!;
  provider.call.mockImplementation(async ({ data }) => {
    if (data === abi.getFunction('recoveryRegistry').selector) {
      return abi.encodeFunctionResult('recoveryRegistry', [registry]);
    }
    if (data === getApproval) {
      return registryAbi.encodeFunctionResult('emergencyTreasuryHasApproved', [recorded]);
    }
    return baseCall({ data });
  });
  const query = jest.fn().mockResolvedValue({
    rows: [{ expires_at: new Date((now - 20) * 1000).toISOString() }],
  });
  await expect(
    readExactSweepResolution({ query } as never, config, batch.batchId, reference, {
      intentHash,
      signerWallet: signer,
    }),
  ).resolves.toMatchObject({ status, blockHash: block.hash });
  expect(query).toHaveBeenCalledWith(expect.any(String), [
    reference,
    String(batch.batchId),
    String(config.chainId),
    config.escrowAddress.toLowerCase(),
    'treasury.sweep_batch.emergency_approval_prepared',
    intentHash,
    signer,
  ]);
  expect(provider.call).toHaveBeenCalledWith({
    to: registry,
    data: getApproval,
    blockTag: block.number,
  });
});
