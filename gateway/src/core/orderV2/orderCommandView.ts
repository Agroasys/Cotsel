/** SPDX-License-Identifier: Apache-2.0 */
import { diagnosticReason, GatewayError } from '../../errors';
import type { OrderCommand } from './orderCommandRow';

/** What the owning service sees. Signed bytes, keys and internal attempts stay here. */
export type OrderCommandView = Omit<
  OrderCommand,
  | 'ownerServiceId'
  | 'aliasOf'
  | 'attemptToken'
  | 'signedTransaction'
  | 'instruction'
  | 'actionKey'
  | 'earlierHashes'
  | 'endedAttempts'
>;

export const invalidRequest = (error: unknown) =>
  new GatewayError(400, 'VALIDATION_ERROR', diagnosticReason(error));

export function viewOrderCommand(command: OrderCommand): OrderCommandView {
  const {
    ownerServiceId: _owner,
    aliasOf: _alias,
    attemptToken: _token,
    signedTransaction: _raw,
    instruction: _instruction,
    actionKey: _key,
    earlierHashes: _hashes,
    endedAttempts: _attempts,
    ...view
  } = command;
  return view;
}
