/** SPDX-License-Identifier: Apache-2.0 */
import { ethers } from 'ethers';
import { DisputeStatus } from '../src/types/dispute';
import { AuthorizationError, ValidationError } from '../src/types/errors';
import { makeSigner, makeSdkUnit, mockSuccessCall, RECEIPT } from './helpers/adminSDKUnitFixture';

describe('AdminSDK unit', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('pause should call contract and return tx result', async () => {
    const { sdk, contractWithSigner, connect } = makeSdkUnit(true);
    const signer = makeSigner();
    const tx = mockSuccessCall(contractWithSigner.pause);

    const result = await sdk.pause(signer);

    expect(connect).toHaveBeenCalledWith(signer);
    expect(contractWithSigner.pause).toHaveBeenCalledTimes(1);
    expect(tx.wait).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ txHash: RECEIPT.hash, blockNumber: RECEIPT.blockNumber });
  });

  test('pause should reject signer network mismatches before admin verification', async () => {
    const { sdk, connect } = makeSdkUnit(true);
    const signer = makeSigner() as ethers.Signer & {
      provider: { getNetwork: jest.Mock };
    };
    signer.provider.getNetwork.mockResolvedValueOnce({ chainId: 1n });

    await expect(sdk.pause(signer)).rejects.toThrow('wrong network');
    expect(sdk.isAdmin).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  test('unpause flow methods should call matching contract methods', async () => {
    const { sdk, contractWithSigner } = makeSdkUnit(true);
    const signer = makeSigner();

    mockSuccessCall(contractWithSigner.proposeUnpause);
    mockSuccessCall(contractWithSigner.approveUnpause);
    mockSuccessCall(contractWithSigner.cancelUnpauseProposal);

    const incidentRef = ethers.id('unit-global-recovery');
    await expect(sdk.proposeGlobalUnpause(incidentRef, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    await expect(
      sdk.approveUnpause(7n, ethers.id('fixture-reviewed-proposal'), signer),
    ).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    await expect(
      sdk.cancelUnpauseProposal(7n, ethers.id('fixture-reviewed-proposal'), signer),
    ).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });

    expect(contractWithSigner.proposeUnpause).toHaveBeenCalledWith(0, 0n, incidentRef);
    expect(contractWithSigner.approveUnpause).toHaveBeenCalledWith(
      7n,
      ethers.id('fixture-reviewed-proposal'),
    );
    expect(contractWithSigner.cancelUnpauseProposal).toHaveBeenCalledWith(
      7n,
      ethers.id('fixture-reviewed-proposal'),
    );
  });

  test.each([0n, -1n, 2n ** 256n])(
    'rejects invalid recovery identity %s before sending a transaction',
    async (nonce) => {
      const { sdk, contractWithSigner } = makeSdkUnit(true);
      const signer = makeSigner();
      await expect(
        sdk.approveUnpause(nonce, ethers.id('fixture-reviewed-proposal'), signer),
      ).rejects.toThrow(ValidationError);
      await expect(
        sdk.cancelUnpauseProposal(nonce, ethers.id('fixture-reviewed-proposal'), signer),
      ).rejects.toThrow(ValidationError);
      expect(contractWithSigner.approveUnpause).not.toHaveBeenCalled();
      expect(contractWithSigner.cancelUnpauseProposal).not.toHaveBeenCalled();
    },
  );

  test('disableOracleEmergency should call contract and return tx result', async () => {
    const { sdk, contractWithSigner } = makeSdkUnit(true);
    const signer = makeSigner();
    mockSuccessCall(contractWithSigner.disableOracleEmergency);

    await expect(sdk.disableOracleEmergency(signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    expect(contractWithSigner.disableOracleEmergency).toHaveBeenCalledTimes(1);
  });

  test('pauseClaims should call contract and return tx result', async () => {
    const { sdk, contractWithSigner } = makeSdkUnit(true);
    const signer = makeSigner();
    mockSuccessCall(contractWithSigner.pauseClaims);

    await expect(sdk.pauseClaims(signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    expect(contractWithSigner.pauseClaims).toHaveBeenCalledTimes(1);
  });

  test('proposeClaimsUnpause should use the governed scope', async () => {
    const { sdk, contractWithSigner } = makeSdkUnit(true);
    const signer = makeSigner();
    mockSuccessCall(contractWithSigner.proposeUnpause);
    const incidentRef = ethers.id('unit-claims-recovery');

    await expect(sdk.proposeClaimsUnpause(incidentRef, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    expect(contractWithSigner.proposeUnpause).toHaveBeenCalledWith(1, 0n, incidentRef);
  });

  test('pauseClaims and claims recovery should reject non-admin signer', async () => {
    const { sdk } = makeSdkUnit(false);
    const signer = makeSigner();

    await expect(sdk.pauseClaims(signer)).rejects.toBeInstanceOf(AuthorizationError);
    await expect(
      sdk.proposeClaimsUnpause(ethers.id('claims-recovery'), signer),
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  test('pauseTrade should call contract with trade id and return tx result', async () => {
    const { sdk, contractWithSigner } = makeSdkUnit(true);
    const signer = makeSigner();
    mockSuccessCall(contractWithSigner.pauseTrade);

    await expect(sdk.pauseTrade(7n, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    expect(contractWithSigner.pauseTrade).toHaveBeenCalledWith(7n);
    expect(contractWithSigner.pauseTrade).toHaveBeenCalledTimes(1);
  });

  test('proposeTradeUnpause should call the governed trade scope', async () => {
    const { sdk, contractWithSigner } = makeSdkUnit(true);
    const signer = makeSigner();
    mockSuccessCall(contractWithSigner.proposeUnpause);
    const incidentRef = ethers.id('unit-trade-recovery');

    await expect(sdk.proposeTradeUnpause(7n, incidentRef, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    expect(contractWithSigner.proposeUnpause).toHaveBeenCalledWith(2, 7n, incidentRef);
  });

  test('pauseTrade and trade recovery should reject non-admin signer', async () => {
    const { sdk } = makeSdkUnit(false);
    const signer = makeSigner();

    await expect(sdk.pauseTrade(7n, signer)).rejects.toBeInstanceOf(AuthorizationError);
    await expect(
      sdk.proposeTradeUnpause(7n, ethers.id('trade-recovery'), signer),
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  test('dispute expiry cancel should call contract with proposal id', async () => {
    const { sdk, contractWithSigner } = makeSdkUnit(true);
    const signer = makeSigner();
    mockSuccessCall(contractWithSigner.cancelExpiredDisputeProposal);

    await expect(sdk.cancelExpiredDisputeProposal(7n, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    expect(contractWithSigner.cancelExpiredDisputeProposal).toHaveBeenCalledWith(7n);
  });

  test('governance expiry cancel methods should call contract with proposal id', async () => {
    const { sdk, contractWithSigner } = makeSdkUnit(true);
    const signer = makeSigner();
    mockSuccessCall(contractWithSigner.cancelExpiredOracleUpdateProposal);
    mockSuccessCall(contractWithSigner.cancelAdminChangeProposal);

    await expect(sdk.cancelExpiredOracleUpdateProposal(2n, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    await expect(sdk.cancelExpiredAddAdminProposal(3n, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });

    expect(contractWithSigner.cancelExpiredOracleUpdateProposal).toHaveBeenCalledWith(2n);
    expect(contractWithSigner.cancelAdminChangeProposal).toHaveBeenCalledWith(3n);
  });

  test('legacy treasury sweep sends the legacy selector without admin verification', async () => {
    const { sdk } = makeSdkUnit(false);
    const signer = makeSigner() as ethers.Signer & { sendTransaction: jest.Mock };
    signer.sendTransaction = jest
      .fn()
      .mockResolvedValue({ wait: jest.fn().mockResolvedValue(RECEIPT) });

    await expect(sdk.claimTreasury(signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    expect(signer.sendTransaction).toHaveBeenCalledWith({
      to: '0x1000000000000000000000000000000000000001',
      data: ethers.id('claimTreasury()').slice(0, 10),
    });
    expect(sdk.isAdmin).not.toHaveBeenCalled();
  });

  test('treasury sweep should reject signer network mismatches', async () => {
    const { sdk, connect } = makeSdkUnit(false);
    const signer = makeSigner() as ethers.Signer & {
      provider: { getNetwork: jest.Mock };
    };
    signer.provider.getNetwork.mockResolvedValueOnce({ chainId: 1n });

    const sendTransaction = jest.fn();
    Object.assign(signer, { sendTransaction });

    await expect(sdk.claimTreasury(signer)).rejects.toThrow('wrong network');
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(sdk.isAdmin).not.toHaveBeenCalled();
  });

  test('treasury payout receiver governance methods should call matching contract methods', async () => {
    const { sdk, contractWithSigner } = makeSdkUnit(true);
    const signer = makeSigner();
    mockSuccessCall(contractWithSigner.proposeTreasuryPayoutAddressUpdate);
    mockSuccessCall(contractWithSigner.approveTreasuryPayoutAddressUpdate);
    mockSuccessCall(contractWithSigner.executeTreasuryPayoutAddressUpdate);
    mockSuccessCall(contractWithSigner.cancelExpiredTreasuryPayoutAddressUpdateProposal);

    await expect(
      sdk.proposeTreasuryPayoutAddressUpdate('0x2222222222222222222222222222222222222222', signer),
    ).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
      proposalId: undefined,
    });
    await expect(sdk.approveTreasuryPayoutAddressUpdate(11n, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    await expect(sdk.executeTreasuryPayoutAddressUpdate(11n, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });
    await expect(
      sdk.cancelExpiredTreasuryPayoutAddressUpdateProposal(11n, signer),
    ).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
    });

    expect(contractWithSigner.proposeTreasuryPayoutAddressUpdate).toHaveBeenCalledWith(
      '0x2222222222222222222222222222222222222222',
    );
    expect(contractWithSigner.approveTreasuryPayoutAddressUpdate).toHaveBeenCalledWith(11n);
    expect(contractWithSigner.executeTreasuryPayoutAddressUpdate).toHaveBeenCalledWith(11n);
    expect(
      contractWithSigner.cancelExpiredTreasuryPayoutAddressUpdateProposal,
    ).toHaveBeenCalledWith(11n);
  });

  test('proposeOracleUpdate returns proposal id when receipt contains OracleUpdateProposed', async () => {
    const { sdk, contractWithSigner, parseLog } = makeSdkUnit(true);
    const signer = makeSigner();
    const tx = mockSuccessCall(contractWithSigner.proposeOracleUpdate);
    tx.wait.mockResolvedValue({
      ...RECEIPT,
      logs: [
        {
          topics: ['0x1'],
          data: '0x2',
        },
      ],
    });
    parseLog.mockReturnValue({
      name: 'OracleUpdateProposed',
      args: {
        proposalId: 9n,
      },
    });

    await expect(
      sdk.proposeOracleUpdate('0x2222222222222222222222222222222222222222', signer),
    ).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
      proposalId: 9n,
    });
  });

  test('proposeDisputeSolution returns proposal id when receipt contains DisputeSolutionProposed', async () => {
    const { sdk, contractWithSigner, parseLog } = makeSdkUnit(true);
    const signer = makeSigner();
    const tx = mockSuccessCall(contractWithSigner.proposeDisputeSolution);
    tx.wait.mockResolvedValue({
      ...RECEIPT,
      logs: [
        {
          topics: ['0x1'],
          data: '0x2',
        },
      ],
    });
    parseLog.mockReturnValue({
      name: 'DisputeSolutionProposed',
      args: {
        proposalId: 12n,
      },
    });

    await expect(sdk.proposeDisputeSolution(1n, DisputeStatus.REFUND, signer)).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
      proposalId: 12n,
    });
  });

  test('proposeAddAdmin returns proposal id from the unified change event', async () => {
    const { sdk, contractWithSigner, parseLog } = makeSdkUnit(true);
    const signer = makeSigner();
    const tx = mockSuccessCall(contractWithSigner.proposeAdminChange);
    tx.wait.mockResolvedValue({
      ...RECEIPT,
      logs: [
        {
          topics: ['0x1'],
          data: '0x2',
        },
      ],
    });
    parseLog.mockReturnValue({
      name: 'AdminChangeProposed',
      args: {
        proposalId: 14n,
      },
    });

    await expect(
      sdk.proposeAddAdmin('0x2222222222222222222222222222222222222222', signer),
    ).resolves.toEqual({
      txHash: RECEIPT.hash,
      blockNumber: RECEIPT.blockNumber,
      proposalId: 14n,
    });
    expect(contractWithSigner.proposeAdminChange).toHaveBeenCalledWith(
      0,
      ethers.ZeroAddress,
      '0x2222222222222222222222222222222222222222',
      0n,
    );
  });

  test('proposeDisputeSolution should reject unsupported dispute status', async () => {
    const { sdk } = makeSdkUnit(true);
    const signer = makeSigner();

    await expect(
      sdk.proposeDisputeSolution(1n, 99 as DisputeStatus, signer),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test('new admin-only actions should reject non-admin signer', async () => {
    const { sdk } = makeSdkUnit(false);
    const signer = makeSigner();

    await expect(sdk.pause(signer)).rejects.toBeInstanceOf(AuthorizationError);
    await expect(sdk.disableOracleEmergency(signer)).rejects.toBeInstanceOf(AuthorizationError);
    await expect(sdk.cancelExpiredOracleUpdateProposal(1n, signer)).rejects.toBeInstanceOf(
      AuthorizationError,
    );
    await expect(
      sdk.proposeTreasuryPayoutAddressUpdate('0x2222222222222222222222222222222222222222', signer),
    ).rejects.toBeInstanceOf(AuthorizationError);
    await expect(sdk.approveTreasuryPayoutAddressUpdate(1n, signer)).rejects.toBeInstanceOf(
      AuthorizationError,
    );
    await expect(sdk.executeTreasuryPayoutAddressUpdate(1n, signer)).rejects.toBeInstanceOf(
      AuthorizationError,
    );
    await expect(
      sdk.cancelExpiredTreasuryPayoutAddressUpdateProposal(1n, signer),
    ).rejects.toBeInstanceOf(AuthorizationError);
  });
});
