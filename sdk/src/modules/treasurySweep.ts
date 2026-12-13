/** SPDX-License-Identifier: Apache-2.0 */
import { id } from 'ethers';

export function treasurySweepBatchReference(batchId: number, batchKey: string): string {
  if (!Number.isSafeInteger(batchId) || batchId < 1 || !batchKey.trim()) {
    throw new Error('Treasury sweep batch identity is invalid');
  }

  return id(JSON.stringify(['cotsel:treasury-sweep:v1', batchId, batchKey]));
}
