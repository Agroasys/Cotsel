/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { JsonRpcProvider } from 'ethers';
import { GatewayError } from '../src/errors';
import { GovernanceStatusService } from '../src/core/governanceStatusService';

type GovernanceContract = ConstructorParameters<typeof GovernanceStatusService>[1];

function createGovernanceContractMock(
  overrides: Partial<GovernanceContract> = {},
): GovernanceContract {
  return {
    paused: jest.fn().mockResolvedValue(false),
    claimsPaused: jest.fn().mockResolvedValue(false),
    oracleActive: jest.fn().mockResolvedValue(false),
    oracleAddress: jest.fn().mockResolvedValue('0x0000000000000000000000000000000000000000'),
    treasuryAddress: jest.fn().mockResolvedValue('0x0000000000000000000000000000000000000000'),
    treasuryPayoutAddress: jest
      .fn()
      .mockResolvedValue('0x0000000000000000000000000000000000000000'),
    claimableUsdc: jest.fn().mockResolvedValue(0n),
    governanceApprovals: jest.fn().mockResolvedValue(0n),
    governanceEpoch: jest.fn().mockResolvedValue(4n),
    governanceTimelock: jest.fn().mockResolvedValue(0n),
    requiredApprovals: jest.fn().mockResolvedValue(0n),
    GOVERNANCE_PROPOSAL_TTL: jest.fn().mockResolvedValue(86400n),
    hasActiveUnpauseProposal: jest.fn().mockResolvedValue(false),
    unpauseHasApproved: jest.fn().mockResolvedValue(false),
    unpauseProposal: jest.fn().mockResolvedValue({
      proposalNonce: 0n,
      scope: 0n,
      tradeId: 0n,
      incidentRef: `0x${'00'.repeat(32)}`,
      approvalCount: 0n,
      executed: false,
      createdAt: 0n,
      proposer: '0x0000000000000000000000000000000000000000',
      epoch: 0n,
    }),
    oracleUpdateCounter: jest.fn().mockResolvedValue(0n),
    oracleUpdateHasApproved: jest.fn().mockResolvedValue(false),
    oracleUpdateProposals: jest.fn().mockResolvedValue({
      newOracle: '0x0000000000000000000000000000000000000000',
      approvalCount: 0n,
      executed: false,
      createdAt: 0n,
      eta: 0n,
      proposer: '0x0000000000000000000000000000000000000000',
      emergencyFastTrack: false,
      epoch: 4n,
    }),
    oracleUpdateProposalExpiresAt: jest.fn().mockResolvedValue(0n),
    oracleUpdateProposalCancelled: jest.fn().mockResolvedValue(false),
    treasuryPayoutAddressUpdateCounter: jest.fn().mockResolvedValue(0n),
    treasuryPayoutAddressUpdateHasApproved: jest.fn().mockResolvedValue(false),
    treasuryPayoutAddressUpdateProposals: jest.fn().mockResolvedValue({
      newPayoutReceiver: '0x0000000000000000000000000000000000000000',
      approvalCount: 0n,
      executed: false,
      createdAt: 0n,
      eta: 0n,
      proposer: '0x0000000000000000000000000000000000000000',
      epoch: 4n,
    }),
    treasuryPayoutAddressUpdateProposalExpiresAt: jest.fn().mockResolvedValue(0n),
    treasuryPayoutAddressUpdateProposalCancelled: jest.fn().mockResolvedValue(false),
    ...overrides,
  };
}

describe('GovernanceStatusService', () => {
  test('maps on-chain governance state into the dashboard status shape', async () => {
    const provider = {
      getNetwork: jest.fn().mockResolvedValue({ chainId: 31337n }),
      getBlock: jest.fn().mockResolvedValue({ timestamp: 1000 }),
    } as unknown as JsonRpcProvider;

    const service = new GovernanceStatusService(
      provider,
      createGovernanceContractMock({
        paused: jest.fn().mockResolvedValue(false),
        claimsPaused: jest.fn().mockResolvedValue(true),
        oracleActive: jest.fn().mockResolvedValue(true),
        oracleAddress: jest.fn().mockResolvedValue('0x0000000000000000000000000000000000000011'),
        treasuryAddress: jest.fn().mockResolvedValue('0x0000000000000000000000000000000000000022'),
        treasuryPayoutAddress: jest
          .fn()
          .mockResolvedValue('0x0000000000000000000000000000000000000033'),
        governanceApprovals: jest.fn().mockResolvedValue(2n),
        governanceTimelock: jest.fn().mockResolvedValue(86400n),
        requiredApprovals: jest.fn().mockResolvedValue(1n),
        hasActiveUnpauseProposal: jest.fn().mockResolvedValue(true),
        unpauseProposal: jest.fn().mockResolvedValue({
          proposalNonce: 17n,
          scope: 1n,
          tradeId: 0n,
          incidentRef: `0x${'11'.repeat(32)}`,
          approvalCount: 1n,
          executed: false,
          createdAt: 100n,
          proposer: '0x0000000000000000000000000000000000000099',
          epoch: 4n,
        }),
        oracleUpdateCounter: jest.fn().mockResolvedValue(3n),
        treasuryPayoutAddressUpdateCounter: jest.fn().mockResolvedValue(2n),
        oracleUpdateProposals: jest
          .fn()
          .mockResolvedValueOnce({ createdAt: 10n, executed: false, epoch: 4n })
          .mockResolvedValueOnce({ createdAt: 11n, executed: true, epoch: 4n })
          .mockResolvedValueOnce({ createdAt: 12n, executed: false, epoch: 4n }),
        oracleUpdateProposalExpiresAt: jest
          .fn()
          .mockResolvedValueOnce(4102444800n)
          .mockResolvedValueOnce(4102444800n)
          .mockResolvedValueOnce(1n),
        oracleUpdateProposalCancelled: jest
          .fn()
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(false),
        treasuryPayoutAddressUpdateProposals: jest
          .fn()
          .mockResolvedValueOnce({ createdAt: 20n, executed: false, epoch: 4n })
          .mockResolvedValueOnce({ createdAt: 21n, executed: false, epoch: 4n }),
        treasuryPayoutAddressUpdateProposalExpiresAt: jest
          .fn()
          .mockResolvedValueOnce(4102444800n)
          .mockResolvedValueOnce(4102444800n),
        treasuryPayoutAddressUpdateProposalCancelled: jest
          .fn()
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(true),
      }),
      31337,
      50,
    );

    const snapshot = await service.getGovernanceStatus();

    expect(snapshot).toEqual({
      paused: false,
      claimsPaused: true,
      oracleActive: true,
      oracleAddress: '0x0000000000000000000000000000000000000011',
      treasuryAddress: '0x0000000000000000000000000000000000000022',
      treasuryPayoutAddress: '0x0000000000000000000000000000000000000033',
      governanceApprovalsRequired: 2,
      governanceTimelockSeconds: 86400,
      requiredAdminCount: 1,
      hasActiveUnpauseProposal: true,
      activeUnpauseApprovals: 1,
      activeOracleProposalIds: [0],
      activeTreasuryPayoutReceiverProposalIds: [0],
    });
  });

  test('checkReadiness rejects chain id mismatch', async () => {
    const provider = {
      getNetwork: jest.fn().mockResolvedValue({ chainId: 31338n }),
    } as unknown as JsonRpcProvider;

    const service = new GovernanceStatusService(
      provider,
      createGovernanceContractMock({
        paused: jest.fn().mockResolvedValue(false),
      }),
      31337,
      50,
    );

    await expect(service.checkReadiness()).rejects.toEqual(
      expect.objectContaining<Partial<GatewayError>>({
        statusCode: 503,
        code: 'UPSTREAM_UNAVAILABLE',
      }),
    );
  });

  test('uses latest chain timestamp instead of host time when filtering active proposals', async () => {
    const provider = {
      getNetwork: jest.fn().mockResolvedValue({ chainId: 31337n }),
      getBlock: jest.fn().mockResolvedValue({ timestamp: 500n }),
    } as unknown as JsonRpcProvider;

    const service = new GovernanceStatusService(
      provider,
      createGovernanceContractMock({
        paused: jest.fn().mockResolvedValue(false),
        claimsPaused: jest.fn().mockResolvedValue(false),
        oracleActive: jest.fn().mockResolvedValue(true),
        oracleAddress: jest.fn().mockResolvedValue('0x0000000000000000000000000000000000000011'),
        treasuryAddress: jest.fn().mockResolvedValue('0x0000000000000000000000000000000000000022'),
        treasuryPayoutAddress: jest
          .fn()
          .mockResolvedValue('0x0000000000000000000000000000000000000033'),
        governanceApprovals: jest.fn().mockResolvedValue(2n),
        governanceTimelock: jest.fn().mockResolvedValue(86400n),
        requiredApprovals: jest.fn().mockResolvedValue(1n),
        hasActiveUnpauseProposal: jest.fn().mockResolvedValue(false),
        unpauseProposal: jest.fn().mockResolvedValue({
          proposalNonce: 0n,
          scope: 0n,
          tradeId: 0n,
          incidentRef: `0x${'00'.repeat(32)}`,
          approvalCount: 0n,
          executed: false,
          createdAt: 0n,
          proposer: '0x0',
          epoch: 0n,
        }),
        oracleUpdateCounter: jest.fn().mockResolvedValue(1n),
        oracleUpdateProposals: jest
          .fn()
          .mockResolvedValue({ createdAt: 10n, executed: false, epoch: 4n }),
        oracleUpdateProposalExpiresAt: jest.fn().mockResolvedValue(600n),
        oracleUpdateProposalCancelled: jest.fn().mockResolvedValue(false),
        treasuryPayoutAddressUpdateProposals: jest
          .fn()
          .mockResolvedValue({ createdAt: 0n, executed: false, epoch: 4n }),
        treasuryPayoutAddressUpdateProposalExpiresAt: jest.fn().mockResolvedValue(0n),
        treasuryPayoutAddressUpdateProposalCancelled: jest.fn().mockResolvedValue(false),
      }),
      31337,
      50,
    );

    const snapshot = await service.getGovernanceStatus();

    expect(snapshot.activeOracleProposalIds).toEqual([0]);
    expect(provider.getBlock).toHaveBeenCalledWith('latest');
  });

  test('bounds the active-proposal scan to the most-recent window', async () => {
    const provider = {
      getNetwork: jest.fn().mockResolvedValue({ chainId: 31337n }),
      getBlock: jest.fn().mockResolvedValue({ timestamp: 1000 }),
    } as unknown as JsonRpcProvider;

    // Counter far larger than the 256-id scan window; only the newest window of
    // proposal IDs should ever be read from the RPC provider for a single status
    // request, capping the fan-out regardless of how large the counter grows.
    const oracleUpdateCounter = 5000n;
    const oracleUpdateProposals = jest
      .fn()
      .mockResolvedValue({ createdAt: 0n, executed: false, epoch: 4n });
    const oracleUpdateProposalExpiresAt = jest.fn().mockResolvedValue(0n);
    const oracleUpdateProposalCancelled = jest.fn().mockResolvedValue(false);

    const service = new GovernanceStatusService(
      provider,
      createGovernanceContractMock({
        oracleUpdateCounter: jest.fn().mockResolvedValue(oracleUpdateCounter),
        oracleUpdateProposals,
        oracleUpdateProposalExpiresAt,
        oracleUpdateProposalCancelled,
        treasuryPayoutAddressUpdateCounter: jest.fn().mockResolvedValue(0n),
      }),
      31337,
      50,
    );

    const snapshot = await service.getGovernanceStatus();

    expect(snapshot.activeOracleProposalIds).toEqual([]);
    // Exactly the 256-id window is scanned, never the full 5000-id range.
    expect(oracleUpdateProposals).toHaveBeenCalledTimes(256);
    const scannedIds = oracleUpdateProposals.mock.calls.map(([id]) => id as bigint);
    expect(scannedIds[0]).toBe(oracleUpdateCounter - 256n);
    expect(scannedIds[scannedIds.length - 1]).toBe(oracleUpdateCounter - 1n);
  });

  test('fails readiness when chain RPC probe exceeds the configured timeout', async () => {
    const never = new Promise<never>(() => undefined);
    const provider = {
      getNetwork: jest.fn().mockReturnValue(never),
    } as unknown as JsonRpcProvider;

    const service = new GovernanceStatusService(
      provider,
      createGovernanceContractMock({
        paused: jest.fn().mockReturnValue(never),
      }),
      31337,
      10,
    );

    await expect(service.checkReadiness()).rejects.toEqual(
      expect.objectContaining<Partial<GatewayError>>({
        statusCode: 503,
        code: 'UPSTREAM_UNAVAILABLE',
        details: expect.objectContaining({
          cause: 'timeout',
          upstream: 'chain-rpc',
          operation: 'checkReadiness',
        }),
      }),
    );
  });
});

it('reads the proposal nonce from the same tuple as its trade and incident', async () => {
  const contract = createGovernanceContractMock({
    hasActiveUnpauseProposal: jest.fn().mockResolvedValue(true),
    unpauseProposal: jest.fn().mockResolvedValue({
      scope: 2n,
      tradeId: 0n,
      incidentRef: `0x${'12'.repeat(32)}`,
      approvalCount: 1n,
      executed: false,
      createdAt: 100n,
      proposer: '0x0000000000000000000000000000000000000099',
      epoch: 4n,
      proposalNonce: 9007199254740993n,
    }),
  });
  const provider = {
    getNetwork: jest.fn().mockResolvedValue({ chainId: 31337n }),
  } as unknown as JsonRpcProvider;
  const service = new GovernanceStatusService(provider, contract, 31337, 8000);
  expect(await service.getUnpauseProposalState()).toMatchObject({
    scope: 'TRADE',
    tradeId: '0',
    incidentRef: `0x${'12'.repeat(32)}`,
    proposalNonce: '9007199254740993',
    expiresAt: new Date((100 + 86400) * 1000).toISOString(),
  });
  expect(contract.unpauseProposal).toHaveBeenCalledTimes(1);
});

describe('proposals the escrow no longer accepts', () => {
  const provider = {
    getNetwork: jest.fn().mockResolvedValue({ chainId: 31337n }),
    getBlock: jest.fn().mockResolvedValue({ timestamp: 1000 }),
  } as unknown as JsonRpcProvider;
  const service = (
    overrides: Partial<GovernanceContract>,
    recovery?: ConstructorParameters<typeof GovernanceStatusService>[4],
    timeoutMs = 8000,
  ) => {
    const contract = createGovernanceContractMock(overrides);
    return new GovernanceStatusService(provider, contract, 31337, timeoutMs, recovery ?? contract);
  };
  const later = 4102444800n;

  test('omits proposals from an earlier governance epoch and marks a direct read', async () => {
    const reader = service({
      oracleUpdateCounter: jest.fn().mockResolvedValue(2n),
      oracleUpdateProposals: jest.fn(async (id: bigint) => ({
        newOracle: '0x1',
        approvalCount: 2n,
        executed: false,
        createdAt: 10n,
        eta: 20n,
        proposer: '0x2',
        emergencyFastTrack: false,
        epoch: id === 0n ? 3n : 4n,
      })),
      oracleUpdateProposalExpiresAt: jest.fn().mockResolvedValue(later),
      treasuryPayoutAddressUpdateCounter: jest.fn().mockResolvedValue(1n),
      treasuryPayoutAddressUpdateProposals: jest.fn().mockResolvedValue({
        newPayoutReceiver: '0x3',
        approvalCount: 1n,
        executed: false,
        createdAt: 10n,
        eta: 20n,
        proposer: '0x2',
        epoch: 3n,
      }),
      treasuryPayoutAddressUpdateProposalExpiresAt: jest.fn().mockResolvedValue(later),
    });
    expect(await reader.getGovernanceStatus()).toMatchObject({
      activeOracleProposalIds: [1],
      activeTreasuryPayoutReceiverProposalIds: [],
    });
    expect(await reader.getOracleProposalState(0)).toMatchObject({ superseded: true });
    expect(await reader.getOracleProposalState(1)).toMatchObject({ superseded: false });
    expect(await reader.getTreasuryPayoutReceiverProposalState(0)).toMatchObject({
      superseded: true,
    });
  });

  const recovery = (
    epoch: bigint,
    certificate: { expiresAt: bigint; proposalNonce: bigint },
    protectionChanged = false,
  ) => {
    const proposal = {
      scope: 2n,
      tradeId: 42n,
      incidentRef: `0x${'12'.repeat(32)}`,
      approvalCount: 1n,
      executed: false,
      createdAt: 100n,
      proposer: '0x0000000000000000000000000000000000000099',
      epoch,
      proposalNonce: 7n,
    };
    return {
      hasActiveUnpauseProposal: jest.fn(),
      unpauseProposal: jest.fn(),
      unpauseHasApproved: jest.fn(),
      recoverySnapshot: jest.fn().mockResolvedValue({
        proposal,
        hasActive: true,
        proposalHash: `0x${'a'.repeat(64)}`,
        certificateHash: `0x${'b'.repeat(64)}`,
      }),
      clearanceCertificate: jest.fn().mockResolvedValue(certificate),
      proposalProtectionChanged: jest.fn().mockResolvedValue(protectionChanged),
    };
  };

  test('ends an unpause at the earlier of the proposal and certificate expiry', async () => {
    const at = (seconds: number) => new Date(seconds * 1000).toISOString();
    const read = (epoch: bigint, expiresAt: bigint, proposalNonce = 7n) =>
      service({}, recovery(epoch, { expiresAt, proposalNonce })).getUnpauseProposalState();
    expect(await read(4n, 400n)).toMatchObject({ expiresAt: at(400), superseded: false });
    expect(await read(3n, later)).toMatchObject({ expiresAt: at(100 + 86400), superseded: true });
    await expect(read(4n, 400n, 8n)).rejects.toMatchObject({ statusCode: 503 });
  });

  test('marks an unpause as superseded when protection changed after the proposal', async () => {
    const changed = recovery(4n, { expiresAt: later, proposalNonce: 7n }, true);
    expect(await service({}, changed).getUnpauseProposalState()).toMatchObject({
      superseded: true,
    });
    expect(changed.proposalProtectionChanged).toHaveBeenCalledWith(2n, 42n);
  });

  test('reads the threshold alone and gives up before the general chain timeout', async () => {
    const governanceApprovals = jest.fn().mockResolvedValue(2n);
    const oracleUpdateCounter = jest.fn();
    expect(await service({ governanceApprovals, oracleUpdateCounter }).getApprovalThreshold()).toBe(
      2,
    );
    expect(oracleUpdateCounter).not.toHaveBeenCalled();
    jest.useFakeTimers();
    try {
      const slow = service({ governanceApprovals: () => new Promise(() => undefined) });
      const outcome = expect(slow.getApprovalThreshold()).rejects.toMatchObject({
        statusCode: 503,
      });
      await jest.advanceTimersByTimeAsync(2_000);
      await outcome;
    } finally {
      jest.useRealTimers();
    }
  });
});
