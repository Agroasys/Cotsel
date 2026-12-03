/** SPDX-License-Identifier: Apache-2.0 */
import { AgroasysEscrow__factory } from '@agroasys/sdk';
import { Interface } from 'ethers';
import type { GatewayConfig } from '../src/config/env';
import { buildSigningPayloadDraft } from '../src/core/governanceSigning';

const contract = new Interface(AgroasysEscrow__factory.abi);
const incidentRef = `0x${'12'.repeat(32)}`;
const config = {
  chainId: 84532,
  escrowAddress: '0x1111111111111111111111111111111111111111',
} as GatewayConfig;

it('encodes a scoped proposal identically to the compiled escrow ABI, including trade zero', () => {
  const input = {
    actionId: 'test',
    intentKey: 'test',
    actionType: 'unpause' as const,
    contractMethod: 'proposeUnpause',
    expiresAt: '2026-12-04T00:00:00Z',
    auditReference: 'COTSEL-641',
    nonce: 0,
    unpauseBinding: { scope: 'TRADE' as const, tradeId: '0', incidentRef },
  };
  const signing = buildSigningPayloadDraft(
    config,
    input,
    '0x2222222222222222222222222222222222222222',
  );
  expect(signing.txRequest.data).toBe(
    contract.encodeFunctionData('proposeUnpause', [2, '0', incidentRef]),
  );
});
