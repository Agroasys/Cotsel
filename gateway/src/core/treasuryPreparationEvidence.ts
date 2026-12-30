/** SPDX-License-Identifier: Apache-2.0 */
import {
  AgroasysEscrow__factory,
  EscrowRecoveryRegistry__factory,
  createManagedRpcProvider,
} from '@agroasys/sdk';
import type { Provider } from 'ethers';
import type { Pool } from 'pg';
import type { GatewayConfig } from '../config/gatewayConfig';
import type { GovernanceObservedTransaction } from './governanceMutationTypes';
import { GatewayError } from '../errors';
import {
  configuredSweepRails,
  findSweepRail,
  isMissingGetter,
  requireRailCode,
} from './treasurySweepRail';

export type EmergencyApprovalResolution = { intentHash: string; signerWallet: string };

export async function classifyExactSweepActivity(
  pool: Pool,
  batchReference: string,
  transaction: GovernanceObservedTransaction,
  timestamp: number,
  approval?: EmergencyApprovalResolution,
): Promise<'unmatched' | 'intent_mismatch' | 'late_broadcast' | 'matched'> {
  const result = await pool.query<{ preparation: Record<string, unknown> }>(
    `SELECT metadata->'preparation' AS preparation FROM audit_log
     WHERE event_type = $2 AND action_id = $1 AND status = 'success'`,
    [
      batchReference,
      approval
        ? 'treasury.sweep_batch.emergency_approval_prepared'
        : 'treasury.sweep_batch.execution_prepared',
    ],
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
    if (approval) {
      const emergency = preparation.emergency;
      if (
        typeof emergency !== 'object' ||
        emergency === null ||
        !('action' in emergency) ||
        emergency.action !== 'approve' ||
        !('intentHash' in emergency) ||
        emergency.intentHash !== approval.intentHash ||
        transaction.from?.toLowerCase() !== approval.signerWallet
      ) {
        continue;
      }
    }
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
const registryAbi = EscrowRecoveryRegistry__factory.createInterface();
const emergencySelector = registryAbi.getFunction('executeEmergencyTreasurySweep').selector;

export async function readExactSweepResolution(
  pool: Pool,
  config: GatewayConfig,
  batchId: number,
  batchReference: string,
  approval?: EmergencyApprovalResolution,
) {
  const result = await pool.query<{ expires_at: string; escrow_address: string }>(
    `SELECT metadata->'preparation'->>'expiresAt' AS expires_at,
            lower(COALESCE(metadata->'preparation'->>'escrowAddress', metadata->'preparation'->'txRequest'->>'to'))
              AS escrow_address
     FROM audit_log
     WHERE event_type = $4 AND action_id = $1
       AND status = 'success' AND metadata->'preparation'->>'batchId' = $2
       AND metadata->'preparation'->'txRequest'->>'chainId' = $3
       AND ($5::text IS NULL OR (metadata->'preparation'->'emergency'->>'intentHash' = $5
         AND lower(metadata->'preparation'->'txRequest'->>'from') = $6))`,
    [
      batchReference,
      String(batchId),
      String(config.chainId),
      approval
        ? 'treasury.sweep_batch.emergency_approval_prepared'
        : 'treasury.sweep_batch.execution_prepared',
      approval?.intentHash.toLowerCase() ?? null,
      approval?.signerWallet.toLowerCase() ?? null,
    ],
  );
  if (!result.rows.length) {
    throw new GatewayError(409, 'CONFLICT', 'The Gateway has no matching sweep preparation');
  }
  // The recorded escrow decides where to look. The replay guard of another escrow would say "not executed".
  const [{ escrow_address: escrowAddress }] = result.rows;
  const rail = findSweepRail(config, escrowAddress);
  if (!rail || result.rows.some(({ escrow_address }) => escrow_address !== escrowAddress)) {
    throw new GatewayError(
      409,
      'CONFLICT',
      'The sweep was prepared for an escrow that this Gateway does not serve',
    );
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
  await requireRailCode(provider, rail, finalized.number);
  const data = abi.encodeFunctionData('treasurySweepExecuted', [batchReference]);
  const resultData = await provider.call({
    to: rail.escrowAddress,
    data,
    blockTag: finalized.number,
  });
  const [executed] = abi.decodeFunctionResult('treasurySweepExecuted', resultData);
  let approved = false;
  if (approval && !executed) {
    const registryData = await provider.call({
      to: rail.escrowAddress,
      data: abi.encodeFunctionData('recoveryRegistry'),
      blockTag: finalized.number,
    });
    const [registry] = abi.decodeFunctionResult('recoveryRegistry', registryData);
    const result = await provider.call({
      to: registry,
      data: registryAbi.encodeFunctionData('emergencyTreasuryHasApproved', [
        approval.intentHash,
        approval.signerWallet,
      ]),
      blockTag: finalized.number,
    });
    [approved] = registryAbi.decodeFunctionResult('emergencyTreasuryHasApproved', result);
  }
  const canonical = await provider.getBlock(finalized.number);
  if (canonical?.hash !== finalized.hash) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'The finalized Treasury block changed during verification',
    );
  }
  const status = executed
    ? 'executed'
    : approved
      ? 'approved'
      : deadlines.every((deadline) => finalized.timestamp * 1000 >= deadline)
        ? 'expired_unexecuted'
        : 'pending';
  return {
    status,
    protocol: rail.protocol,
    escrowAddress: rail.escrowAddress,
    blockNumber: finalized.number,
    blockHash: finalized.hash,
  } as const;
}

/** The address again, when it is the recovery registry of an escrow that this Gateway serves. */
async function findServedRegistry(
  provider: Pick<Provider, 'call'>,
  config: GatewayConfig,
  address: string,
  blockTag: number,
): Promise<string | undefined> {
  for (const { escrowAddress } of configuredSweepRails(config)) {
    const result = await provider
      .call({ to: escrowAddress, data: abi.encodeFunctionData('recoveryRegistry'), blockTag })
      .catch((error: unknown) => {
        if (isMissingGetter(error)) return '0x';
        throw error;
      });
    if (result === '0x') continue;
    const [registry] = abi.decodeFunctionResult('recoveryRegistry', result);
    if (registry.toLowerCase() === address.toLowerCase()) return registry.toLowerCase();
  }
  return undefined;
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
    !transaction.to ||
    transaction.chainId !== BigInt(config.chainId) ||
    transaction.blockNumber === null ||
    !transaction.blockHash
  )
    return undefined;
  const block = await provider.getBlock(transaction.blockNumber);
  if (!block?.hash || block.hash.toLowerCase() !== transaction.blockHash.toLowerCase()) {
    return undefined;
  }
  let batchReference: string;
  let emergencyExecution: { registry: string; administrator: string } | undefined;
  if (transaction.data.startsWith(claimSelector) && findSweepRail(config, transaction.to)) {
    [batchReference] = abi.decodeFunctionData('claimTreasuryExact', transaction.data);
  } else if (transaction.data.startsWith(emergencySelector)) {
    const registry = await findServedRegistry(
      provider,
      config,
      transaction.to,
      transaction.blockNumber,
    );
    if (!registry) return undefined;
    const [sweep] = registryAbi.decodeFunctionData(
      'executeEmergencyTreasurySweep',
      transaction.data,
    );
    batchReference = sweep.batchReference;
    emergencyExecution = {
      registry,
      administrator: transaction.from.toLowerCase(),
    };
  } else {
    return undefined;
  }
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
    ...(emergencyExecution ? { emergencyExecution } : {}),
  };
}
