/** SPDX-License-Identifier: Apache-2.0 */
import { AgroasysEscrow__factory, createManagedRpcProvider } from '@agroasys/sdk';
import type { Pool } from 'pg';
import type { GatewayConfig } from '../config/gatewayConfig';
import type { GovernanceObservedTransaction } from './governanceMutationTypes';
import { GatewayError } from '../errors';

export async function classifyExactSweepActivity(
  pool: Pool,
  batchReference: string,
  transaction: GovernanceObservedTransaction,
  timestamp: number,
): Promise<'unmatched' | 'intent_mismatch' | 'late_broadcast' | 'matched'> {
  const result = await pool.query<{ preparation: Record<string, unknown> }>(
    `SELECT metadata->'preparation' AS preparation FROM audit_log
     WHERE event_type = 'treasury.sweep_batch.execution_prepared' AND action_id = $1 AND status = 'success'`,
    [batchReference],
  );
  if (!result.rows.length) return 'unmatched';
  let late = false;
  for (const { preparation } of result.rows) {
    const request = preparation?.txRequest as Record<string, unknown> | undefined;
    if (
      !request ||
      typeof preparation.simulationBlockNumber !== 'number' ||
      transaction.blockNumber === null ||
      transaction.blockNumber <= preparation.simulationBlockNumber ||
      request.chainId !== transaction.chainId ||
      String(request.from).toLowerCase() !== transaction.from?.toLowerCase() ||
      String(request.to).toLowerCase() !== transaction.to?.toLowerCase() ||
      String(request.data).toLowerCase() !== transaction.data?.toLowerCase() ||
      request.nonce !== transaction.nonce ||
      request.value !== transaction.value
    )
      continue;
    const deadline = Date.parse(String(preparation.expiresAt));
    if (Number.isFinite(deadline)) {
      if (timestamp * 1000 < deadline) return 'matched';
      late = true;
    }
  }
  return late ? 'late_broadcast' : 'intent_mismatch';
}

const abi = AgroasysEscrow__factory.createInterface();
const claimSelector = abi.getFunction('claimTreasuryExact').selector;

export async function readExactSweepResolution(
  pool: Pool,
  config: GatewayConfig,
  batchId: number,
  batchReference: string,
) {
  const result = await pool.query<{ expires_at: string }>(
    `SELECT metadata->'preparation'->>'expiresAt' AS expires_at
     FROM audit_log
     WHERE event_type = 'treasury.sweep_batch.execution_prepared' AND action_id = $1
       AND status = 'success' AND metadata->'preparation'->>'batchId' = $2
       AND metadata->'preparation'->'txRequest'->>'chainId' = $3
       AND lower(metadata->'preparation'->'txRequest'->>'to') = $4`,
    [batchReference, String(batchId), String(config.chainId), config.escrowAddress.toLowerCase()],
  );
  if (!result.rows.length) {
    throw new GatewayError(409, 'CONFLICT', 'The Gateway has no matching sweep preparation');
  }
  const deadlines = result.rows.map(({ expires_at }) => Date.parse(expires_at));
  if (deadlines.some((deadline) => !Number.isFinite(deadline))) {
    throw new GatewayError(
      409,
      'CONFLICT',
      'A matching sweep preparation has inconsistent evidence',
    );
  }
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    stallTimeoutMs: config.rpcReadTimeoutMs,
    quorum: config.rpcQuorum,
  });
  const [network, finalized] = await Promise.all([
    provider.getNetwork(),
    provider.getBlock('finalized'),
  ]);
  if (network.chainId !== BigInt(config.chainId) || !finalized?.hash) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'A finalized Treasury block could not be verified',
    );
  }
  const data = abi.encodeFunctionData('treasurySweepExecuted', [batchReference]);
  const resultData = await provider.call({
    to: config.escrowAddress,
    data,
    blockTag: finalized.number,
  });
  const canonical = await provider.getBlock(finalized.number);
  if (canonical?.hash !== finalized.hash) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'The finalized Treasury block changed during verification',
    );
  }
  const [executed] = abi.decodeFunctionResult('treasurySweepExecuted', resultData);
  const status = executed
    ? 'executed'
    : deadlines.every((deadline) => finalized.timestamp * 1000 >= deadline)
      ? 'expired_unexecuted'
      : 'pending';
  return { status, blockNumber: finalized.number, blockHash: finalized.hash } as const;
}

export async function readExactTreasuryExecutionEvidence(
  pool: Pool,
  config: GatewayConfig,
  hash: string,
) {
  if (!/^0x[0-9a-f]{64}$/i.test(hash)) return undefined;
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    stallTimeoutMs: config.rpcReadTimeoutMs,
    quorum: config.rpcQuorum,
  });
  const transaction = await provider.getTransaction(hash).catch(() => null);
  if (
    !transaction ||
    !transaction.data.startsWith(claimSelector) ||
    transaction.to?.toLowerCase() !== config.escrowAddress.toLowerCase() ||
    transaction.chainId !== BigInt(config.chainId) ||
    transaction.blockNumber === null ||
    !transaction.blockHash
  )
    return undefined;
  const block = await provider.getBlock(transaction.blockNumber);
  if (!block?.hash || block.hash.toLowerCase() !== transaction.blockHash.toLowerCase()) {
    return undefined;
  }
  const batchReference: string = abi.decodeFunctionData('claimTreasuryExact', transaction.data)[0];
  const classification = await classifyExactSweepActivity(
    pool,
    batchReference,
    {
      chainId: config.chainId,
      from: transaction.from,
      to: transaction.to,
      nonce: transaction.nonce,
      data: transaction.data,
      value: transaction.value.toString(),
      blockNumber: transaction.blockNumber,
    },
    block.timestamp,
  );
  if (classification !== 'matched') return undefined;
  return {
    batchReference,
    transactionHash: transaction.hash.toLowerCase(),
    blockHash: block.hash.toLowerCase(),
  };
}
