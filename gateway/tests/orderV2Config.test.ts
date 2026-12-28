/** SPDX-License-Identifier: Apache-2.0 */
import { loadConfigModule, withEnv } from './helpers/gatewayConfigTestHarness';

const ESCROW = '0x2222222222222222222222222222222222222222';
const CODEHASH = `0x${'Ab'.repeat(32)}`;

function load(
  address: string | undefined,
  codehash: string | undefined,
  deploymentBlock: string | undefined = address && '120',
) {
  let found: unknown;
  withEnv(
    {
      GATEWAY_SETTLEMENT_RUNTIME: 'base-sepolia',
      GATEWAY_ORDER_ESCROW_V2_ADDRESS: address,
      GATEWAY_ORDER_ESCROW_V2_CODEHASH: codehash,
      GATEWAY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK: deploymentBlock,
    },
    () => {
      const { orderEscrowV2Address, orderEscrowV2Codehash } = loadConfigModule().loadConfig();
      found = [orderEscrowV2Address, orderEscrowV2Codehash];
    },
  );
  return found;
}

test('the order escrow is named together with its reviewed code', () => {
  expect(load(undefined, undefined)).toEqual([undefined, undefined]);
  expect(load(ESCROW, CODEHASH)).toEqual([ESCROW, CODEHASH.toLowerCase()]);
});

test.each([
  [ESCROW, undefined],
  [undefined, CODEHASH],
  [ESCROW, '0x12'],
])('refuses the escrow %s with the code hash %s', (address, codehash) => {
  expect(() => load(address, codehash)).toThrow('GATEWAY_ORDER_ESCROW_V2_CODEHASH');
});

test.each([[undefined], ['0'], ['0x10'], ['12.5']])(
  'refuses an escrow whose scan would start at %s',
  (deploymentBlock) => {
    expect(() => load(ESCROW, CODEHASH, deploymentBlock ?? '')).toThrow(
      'GATEWAY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK',
    );
  },
);
