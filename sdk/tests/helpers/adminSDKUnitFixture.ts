import { EscrowRecoveryRegistry__factory } from '../../src/types/typechain-types/factories/src/EscrowRecoveryRegistry.sol/EscrowRecoveryRegistry__factory';
/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { AdminSDK } from '../../src/modules/adminSDK';
import { ethers } from 'ethers';

const UNIT_CONFIG = {
  rpc: 'http://127.0.0.1:8545',
  chainId: 31337,
  escrowAddress: '0x1000000000000000000000000000000000000001',
  usdcAddress: '0x2000000000000000000000000000000000000002',
};

export const RECEIPT = {
  hash: `0x${'1'.repeat(64)}`,
  blockNumber: 123,
  logs: [],
};

type MockTx = {
  wait: jest.Mock;
};

type MockContractWithSigner = {
  pause: jest.Mock;
  proposeUnpause: jest.Mock;
  approveUnpause: jest.Mock;
  cancelUnpauseProposal: jest.Mock;
  disableOracleEmergency: jest.Mock;
  pauseClaims: jest.Mock;
  pauseTrade: jest.Mock;
  proposeDisputeSolution: jest.Mock;
  approveDisputeSolution: jest.Mock;
  cancelExpiredDisputeProposal: jest.Mock;
  proposeOracleUpdate: jest.Mock;
  approveOracleUpdate: jest.Mock;
  executeOracleUpdate: jest.Mock;
  cancelExpiredOracleUpdateProposal: jest.Mock;
  proposeAdminChange: jest.Mock;
  approveAdminChange: jest.Mock;
  executeAdminChange: jest.Mock;
  cancelAdminChangeProposal: jest.Mock;
  claimTreasury: jest.Mock;
  proposeTreasuryPayoutAddressUpdate: jest.Mock;
  approveTreasuryPayoutAddressUpdate: jest.Mock;
  executeTreasuryPayoutAddressUpdate: jest.Mock;
  cancelExpiredTreasuryPayoutAddressUpdateProposal: jest.Mock;
};

type SignerLike = Pick<ethers.Signer, 'getAddress' | 'provider'>;
type AdminSdkContract = AdminSDK['contract'];
type ContractConnector = Pick<AdminSdkContract, 'connect' | 'interface'>;

export function makeSigner(address = '0x1111111111111111111111111111111111111111'): ethers.Signer {
  const provider = {
    getNetwork: jest.fn().mockResolvedValue({ chainId: 31337n }),
  };
  const signer: SignerLike = {
    getAddress: jest.fn().mockResolvedValue(address),
    provider: provider as unknown as ethers.Signer['provider'],
  };
  return signer as unknown as ethers.Signer;
}

export function makeSdkUnit(isAdmin = true) {
  const sdk = new AdminSDK(UNIT_CONFIG);

  const contractWithSigner: MockContractWithSigner = {
    pause: jest.fn(),
    proposeUnpause: jest.fn(),
    approveUnpause: jest.fn(),
    cancelUnpauseProposal: jest.fn(),
    disableOracleEmergency: jest.fn(),
    pauseClaims: jest.fn(),
    pauseTrade: jest.fn(),
    proposeDisputeSolution: jest.fn(),
    approveDisputeSolution: jest.fn(),
    cancelExpiredDisputeProposal: jest.fn(),
    proposeOracleUpdate: jest.fn(),
    approveOracleUpdate: jest.fn(),
    executeOracleUpdate: jest.fn(),
    cancelExpiredOracleUpdateProposal: jest.fn(),
    proposeAdminChange: jest.fn(),
    approveAdminChange: jest.fn(),
    executeAdminChange: jest.fn(),
    cancelAdminChangeProposal: jest.fn(),
    claimTreasury: jest.fn(),
    proposeTreasuryPayoutAddressUpdate: jest.fn(),
    approveTreasuryPayoutAddressUpdate: jest.fn(),
    executeTreasuryPayoutAddressUpdate: jest.fn(),
    cancelExpiredTreasuryPayoutAddressUpdateProposal: jest.fn(),
  };

  const moduleAddress = '0x3000000000000000000000000000000000000003';
  Object.assign(contractWithSigner, {
    recoveryRegistry: jest.fn(async () => moduleAddress),
    getAddress: jest.fn(async () => UNIT_CONFIG.escrowAddress),
    runner: null,
  });
  const registry = {
    ...contractWithSigner,
    escrow: jest.fn(async () => UNIT_CONFIG.escrowAddress),
    connect: jest.fn(() => contractWithSigner),
    getFunction: jest.fn(
      (method: string) => contractWithSigner[method as keyof MockContractWithSigner],
    ),
  };
  jest
    .spyOn(EscrowRecoveryRegistry__factory, 'connect')
    .mockReturnValue(
      registry as unknown as ReturnType<typeof EscrowRecoveryRegistry__factory.connect>,
    );
  const connect = jest.fn().mockReturnValue(contractWithSigner);
  const parseLog = jest.fn().mockReturnValue(undefined);
  const contract = {
    connect,
    recoveryRegistry: jest.fn(async () => moduleAddress),
    getAddress: jest.fn(async () => UNIT_CONFIG.escrowAddress),
    runner: null,
    interface: { parseLog },
  } as unknown as ContractConnector;
  (sdk as unknown as { contract: ContractConnector }).contract = contract;
  jest.spyOn(sdk, 'isAdmin').mockResolvedValue(isAdmin);

  return { sdk, contractWithSigner, connect, parseLog };
}

export function mockSuccessCall(mock: jest.Mock): MockTx {
  const tx: MockTx = {
    wait: jest.fn().mockResolvedValue(RECEIPT),
  };
  mock.mockResolvedValue(tx);
  return tx;
}
