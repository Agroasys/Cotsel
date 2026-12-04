/** SPDX-License-Identifier: Apache-2.0 */
import { createHash } from 'node:crypto';
import { GatewayError } from '../errors';
import type { GaslessCreateTradeExecutionInput } from './gaslessExecutionTypes';
import type { CreateTradeCommandDraft } from './createTradeCommandStore';

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function createTradeCommandDraft(
  input: GaslessCreateTradeExecutionInput,
  tokenAddress: string,
): CreateTradeCommandDraft {
  if (!input.sourceApiKeyId) {
    throw new GatewayError(403, 'FORBIDDEN', 'Issuing service identity is required');
  }
  const hex = createHash('sha256')
    .update(
      JSON.stringify([
        'cotsel.create-trade-command.v1',
        input.sourceApiKeyId,
        input.handoffId,
        input.chainId,
        input.contractAddress.toLowerCase(),
      ]),
    )
    .digest('hex');
  const commandId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const { requestId: _requestId, ...canonical } = input;
  return {
    commandId,
    input,
    tokenAddress,
    fingerprint: createHash('sha256').update(stable(canonical)).digest('hex'),
  };
}
