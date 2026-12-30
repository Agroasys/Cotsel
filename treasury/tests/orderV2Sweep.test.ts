/** SPDX-License-Identifier: Apache-2.0 */
import { EscrowRecoveryRegistry__factory, OrderEscrowV2__factory } from '@agroasys/sdk';
import { id, Interface } from 'ethers';
import { verifyOrderV2Sweep } from '../src/core/orderV2Sweep';

const abi = OrderEscrowV2__factory.createInterface();
const registryAbi = EscrowRecoveryRegistry__factory.createInterface();
const token = new Interface([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const address = (byte: string) => `0x${byte.repeat(20)}`;
const [ESCROW, USDC, TREASURY, RECEIVER, OTHER, REGISTRY, ADMIN] = [
  'e2',
  'cc',
  'aa',
  'bb',
  'dd',
  'ee',
  'ad',
].map(address);
const BATCH = id('batch');
const expected = { batchReference: BATCH, receiver: RECEIVER, amountRaw: '5000000' };

const swept = (batch = BATCH, receiver = RECEIVER, amount = 5_000_000n, emitter = ESCROW) => ({
  ...abi.encodeEventLog('TreasurySwept', [batch, receiver, amount]),
  address: emitter,
  index: 1,
});
const moved = (from = ESCROW, to = RECEIVER, amount = 5_000_000n) => ({
  ...token.encodeEventLog('Transfer', [from, to, amount]),
  address: USDC,
  index: 0,
});
const called = (batch = BATCH, amount = 5_000_000n, receiver = RECEIVER) =>
  abi.encodeFunctionData('claimTreasuryExact', [batch, amount, receiver, 1n]);
const verify = (
  logs: object[],
  call?: { sender: string; data: string; emergencyRegistry?: string },
) =>
  verifyOrderV2Sweep(
    {
      finalized: true,
      finalizedBlockNumber: 1,
      blockHash: id('block'),
      escrowAddress: ESCROW,
      tokenAddress: USDC,
      treasuryIdentity: TREASURY,
      finalizedEvidence: {} as never,
      logs: logs as never,
      call,
    },
    expected,
  );
const genuine = { sender: TREASURY, data: called() };
const executed = (batch = BATCH, administrator = ADMIN, emitter = REGISTRY) => ({
  ...registryAbi.encodeEventLog('EmergencyTreasurySweepExecuted', [batch, administrator]),
  address: emitter,
  index: 2,
});
const emergencyCall = (
  method: 'approveEmergencyTreasurySweep' | 'executeEmergencyTreasurySweep',
  batchReference = BATCH,
) =>
  registryAbi.encodeFunctionData(method as 'executeEmergencyTreasurySweep', [
    { batchReference, amount: 5_000_000n, receiver: RECEIVER, deadline: 1n, epoch: 1n },
  ]);
const emergency = {
  sender: ADMIN,
  data: emergencyCall('executeEmergencyTreasurySweep'),
  emergencyRegistry: REGISTRY,
};

describe('the proof of an order escrow V2 sweep', () => {
  it('accepts exactly the approved sweep', () => {
    expect(verify([moved(), swept()], genuine)).toBeNull();
    // Money of other addresses in the same receipt says nothing about the escrow.
    expect(verify([moved(), moved(OTHER, RECEIVER, 7n), swept()], genuine)).toBeNull();
  });

  it.each([
    ['no event', [moved()], genuine, /0 TreasurySwept events/],
    [
      'an event of another escrow',
      [moved(), swept(BATCH, RECEIVER, 5_000_000n, OTHER)],
      genuine,
      /0 T/,
    ],
    ['two sweeps', [moved(), swept(), swept(id('second'))], genuine, /2 TreasurySwept events/],
    ['another batch', [moved(), swept(id('other'))], genuine, /event differs/],
    ['another receiver', [moved(), swept(BATCH, OTHER)], genuine, /event differs/],
    ['another amount', [moved(), swept(BATCH, RECEIVER, 1n)], genuine, /event differs/],
    ['no call', [moved(), swept()], undefined, /call differs/],
    [
      'a call for another batch',
      [moved(), swept()],
      { ...genuine, data: called(id('x')) },
      /call differs/,
    ],
    [
      'a call for another amount',
      [moved(), swept()],
      { ...genuine, data: called(BATCH, 1n) },
      /call d/,
    ],
    ['another function', [moved(), swept()], { ...genuine, data: '0x12345678' }, /call differs/],
    ['another caller', [moved(), swept()], { ...genuine, sender: OTHER }, /not the treasury role/],
    ['no payment', [swept()], genuine, /token movement/],
    ['a payment to another address', [moved(ESCROW, OTHER), swept()], genuine, /token movement/],
    ['a smaller payment', [moved(ESCROW, RECEIVER, 1n), swept()], genuine, /token movement/],
    ['a second payment', [moved(), moved(ESCROW, OTHER, 1n), swept()], genuine, /token movement/],
  ] as const)('refuses %s', (_name, logs, call, reason) => {
    expect(verify([...logs], call)).toMatch(reason);
  });

  it('accepts an emergency sweep that the recovery registry confirms', () => {
    expect(verify([moved(), swept(), executed()], emergency)).toBeNull();
  });

  it.each([
    ['without the registry event', [], emergency, /registry does not confirm/],
    ['confirmed twice', [executed(), executed()], emergency, /registry does not confirm/],
    ['of another batch', [executed(id('x'))], emergency, /registry does not confirm/],
    ['by another administrator', [executed(BATCH, OTHER)], emergency, /registry does not confirm/],
    ['confirmed elsewhere', [executed(BATCH, ADMIN, OTHER)], emergency, /registry does not/],
    [
      'called for another batch',
      [executed()],
      { ...emergency, data: emergencyCall('executeEmergencyTreasurySweep', id('x')) },
      /call differs/,
    ],
    [
      'that was only an approval',
      [executed()],
      { ...emergency, data: emergencyCall('approveEmergencyTreasurySweep') },
      /call differs/,
    ],
    ['with the normal call', [executed()], { ...emergency, data: called() }, /call differs/],
    [
      'sent to the escrow itself',
      [executed()],
      { sender: ADMIN, data: emergency.data },
      /call differs/,
    ],
  ] as const)('refuses an emergency sweep %s', (_name, logs, call, reason) => {
    expect(verify([moved(), swept(), ...logs], call)).toMatch(reason);
  });
});
