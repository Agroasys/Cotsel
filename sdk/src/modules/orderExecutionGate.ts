/** SPDX-License-Identifier: Apache-2.0 */

export class OrderExecutionHeldError extends Error {
  readonly code = 'ORDER_EXECUTION_HELD';
  constructor(action: string) {
    super(`Order settlement is not approved for activation, so ${action} was refused`);
    this.name = 'OrderExecutionHeldError';
  }
}

export interface OrderExecutionGate {
  assertEnabled(action: string): void;
}

/**
 * The only gate that a service entry point uses. No setting can open it. Activation needs a reviewed
 * code change after the legal, commercial, audit and deployment approvals exist.
 */
export const HELD_ORDER_EXECUTION: OrderExecutionGate = {
  assertEnabled(action) {
    throw new OrderExecutionHeldError(action);
  },
};
