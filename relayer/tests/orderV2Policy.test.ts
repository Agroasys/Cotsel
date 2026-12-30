/** SPDX-License-Identifier: Apache-2.0 */
import { encodeOrderInstructionV2, parseOrderRelayInstructionV2 } from '@agroasys/sdk';
import { validateSigningRequest } from '../src/signingPolicy';
import { escrowAddress, usdcAddress } from './helpers';
import {
  buyer,
  supplier,
  config,
  NOW,
  now,
  open,
  bind,
  binding,
  acceptance,
  request,
} from './helpers/orderV2Requests';

test('signs an acceptance of the buyer for the approved order escrow', async () => {
  const signed = validateSigningRequest(request(await acceptance()), config, now, open);
  expect(signed.policyContext).toMatchObject({ kind: 'order_v2' });
});

test('stays closed while version 2 is not activated, and without its escrow address', async () => {
  const valid = request(await acceptance());
  expect(() => validateSigningRequest(valid, config, now)).toThrow('not activated');
  const unconfigured = { ...config, orderEscrowV2: undefined };
  expect(() => validateSigningRequest(valid, unconfigured, now, open)).toThrow('not approved');
});

test('refuses everything that it cannot derive from the signed order', async () => {
  const valid = await acceptance();
  const silence = parseOrderRelayInstructionV2({ binding, action: { type: 'release_expired' } });
  const refused: [unknown, string][] = [
    [request(valid, { to: escrowAddress }), 'recipient is not approved'],
    [request(valid, { to: usdcAddress }), 'recipient is not approved'],
    [
      request(valid, { data: encodeOrderInstructionV2(silence as never) }),
      'does not match the order',
    ],
    [request(valid, { operation: 'order_v2_release_expired' }), 'policy shape'],
    [
      request(valid, { operation: 'order_v2_release_origin' }),
      'not approved for the gasless relayer',
    ],
    [request(valid, { operation: 'create_trade', to: escrowAddress }), 'does not match operation'],
    [request(await acceptance(supplier)), 'did not sign'],
    [request(valid, { context: { inspectionOpenedAt: String(NOW) } }), 'did not sign'],
    [request(valid, { context: { signBefore: String(NOW) } }), 'signing time'],
    [request(valid, { context: { signBefore: String(NOW + 901) } }), 'signing time'],
    [request(valid, { context: { extra: 'field' } }), 'policy shape'],
    [
      request(await acceptance(buyer, bind({ tokenAddress: escrowAddress }))),
      'different deployment',
    ],
    [request(await acceptance(buyer, bind({ escrowAddress }))), 'different deployment'],
    [
      request(silence, { context: { instruction: { binding, action: { type: 'pay' } } } }),
      'not valid',
    ],
  ];
  for (const [input, reason] of refused)
    expect(() => validateSigningRequest(input, config, now, open)).toThrow(reason);
  expect(validateSigningRequest(request(silence), config, now, open).operation).toBe(
    'order_v2_release_expired',
  );
});

test('a pause of new trades stops funding before the instruction is read', () => {
  const paused = { ...config, newTradeIntakePaused: true };
  for (const operation of ['order_v2_fund_order', 'order_v2_approve_enrollment'])
    expect(() =>
      validateSigningRequest(
        { ...request({ binding, action: { type: 'release_expired' } } as never), operation },
        paused,
        now,
        open,
      ),
    ).toThrow('intake is paused');
});
