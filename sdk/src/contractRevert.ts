/** SPDX-License-Identifier: Apache-2.0 */
import { isError, type CallExceptionError } from 'ethers';

/**
 * Whether the contract itself reverted this call. `ethers` gives the code `CALL_EXCEPTION` to every error that a node
 * answers, also to a rate limit or an internal error. Only revert data, or a node that names a revert, is one.
 */
export function isContractRevert(error: unknown): error is CallExceptionError {
  if (!isError(error, 'CALL_EXCEPTION')) return false;
  return (
    typeof error.data === 'string' || /revert/i.test(JSON.stringify(error.info?.error ?? null))
  );
}

/** Whether the contract said no: with a revert, or with an answer that its interface cannot read. */
export function isContractRefusal(error: unknown): boolean {
  // Without a method, `BAD_DATA` is about the answer of the node and not about the contract.
  return isContractRevert(error) || (isError(error, 'BAD_DATA') && Boolean(error.info?.method));
}
