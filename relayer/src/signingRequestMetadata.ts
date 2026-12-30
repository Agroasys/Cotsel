/** SPDX-License-Identifier: Apache-2.0 */
import { createHash } from 'node:crypto';
import { RelayerError } from './errors';
import type { RelayerSigningRequest } from './signingPolicy';
import type { SigningRequestMetadata } from './signingRequestLedger';

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function signingRequestMetadata(
  request: RelayerSigningRequest,
  callerId: string,
  signerKeyId: string,
): SigningRequestMetadata {
  const context = request.policyContext;
  const deadline =
    context.kind === 'wallet_usdc_transfer'
      ? BigInt(context.validBefore)
      : context.kind === 'create_trade'
        ? [BigInt(context.authorizationDeadline), BigInt(context.usdcValidBefore)].reduce((a, b) =>
            a < b ? a : b,
          )
        : BigInt(context.kind === 'order_v2' ? context.signBefore : context.authorizationDeadline);
  // Date has a finite range; refuse unrepresentable expiry before consuming or signing.
  if (deadline > 8_640_000_000_000n)
    throw new RelayerError(
      400,
      'INVALID_AUTHORIZATION_EXPIRY',
      'Signing authorization expiry is outside the supported range',
    );
  return {
    requestId: request.requestId,
    intentHash: request.intentHash,
    requestHash: digest(canonicalJson(request)),
    callerId,
    operation: request.operation,
    chainId: request.transaction.chainId,
    signerAddress: request.signerAddress,
    transactionNonce: request.transaction.nonce,
    transactionType: request.transaction.type,
    signerKeyFingerprint: digest(signerKeyId),
    authorizationExpiresAt: new Date(Number(deadline) * 1000).toISOString(),
  };
}
