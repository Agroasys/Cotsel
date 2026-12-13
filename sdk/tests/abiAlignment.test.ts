/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { AgroasysEscrow__factory } from '../src/types/typechain-types/factories/src/AgroasysEscrow.sol/AgroasysEscrow__factory';
import { EscrowRecoveryRegistry__factory } from '../src/types/typechain-types/factories/src/EscrowRecoveryRegistry.sol/EscrowRecoveryRegistry__factory';
import type { JsonFragment } from 'ethers';

type EventFragment = JsonFragment & {
  type: 'event';
  name: string;
  inputs: Array<{ type: string }>;
};

describe('Escrow ABI alignment', () => {
  const abi = AgroasysEscrow__factory.abi;
  const asEvent = (value: JsonFragment | null | undefined): EventFragment | undefined => {
    if (!value || value.type !== 'event' || !value.name || !Array.isArray(value.inputs)) {
      return undefined;
    }

    return value as EventFragment;
  };

  test('uses unpause proposal flow and not direct unpause()', () => {
    const fnNames = abi.filter((item) => item.type === 'function').map((item) => item.name);

    expect(fnNames).toContain('recoveryRegistry');
    expect(fnNames).toContain('applyRecovery');
    const recoveryNames = EscrowRecoveryRegistry__factory.abi
      .filter((item) => item.type === 'function')
      .map((item) => item.name);
    expect(recoveryNames).toContain('proposeUnpause');
    expect(recoveryNames).toContain('approveUnpause');
    expect(recoveryNames).toContain('cancelUnpauseProposal');
    expect(recoveryNames).not.toContain('unpause');
    expect(fnNames).not.toContain('approveUnpause');
    expect(fnNames).not.toContain('unpause');
  });

  test('OracleUpdateProposed includes emergencyFastTrack flag', () => {
    const event = asEvent(
      abi.find((item) => item.type === 'event' && item.name === 'OracleUpdateProposed'),
    );

    expect(event).toBeDefined();
    expect(event?.inputs.map((input) => input.type)).toEqual([
      'uint256',
      'address',
      'address',
      'uint256',
      'bool',
    ]);
  });

  test('contains treasury sweep and payout receiver governance methods', () => {
    const fnNames = abi.filter((item) => item.type === 'function').map((item) => item.name);

    expect(fnNames).not.toContain('claimTreasury');
    expect(fnNames).toContain('claimTreasuryExact');
    expect(fnNames).toContain('treasuryPayoutAddress');
    expect(fnNames).toContain('proposeTreasuryPayoutAddressUpdate');
    expect(fnNames).toContain('approveTreasuryPayoutAddressUpdate');
    expect(fnNames).toContain('executeTreasuryPayoutAddressUpdate');
    expect(fnNames).toContain('cancelExpiredTreasuryPayoutAddressUpdateProposal');
  });

  test('TreasuryClaimed event has deterministic reconciliation fields', () => {
    const event = asEvent(
      abi.find((item) => item.type === 'event' && item.name === 'TreasuryClaimed'),
    );

    expect(event).toBeDefined();
    expect(event?.inputs.map((input) => input.type)).toEqual([
      'address',
      'address',
      'uint256',
      'address',
    ]);
  });
});
