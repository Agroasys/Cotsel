/** SPDX-License-Identifier: Apache-2.0 */
import {
  AgroasysEscrow__factory,
  createManagedRpcProvider,
  treasurySweepBatchReference,
} from '@agroasys/sdk';
import { getAddress, Interface, isAddress, isError, MaxUint256 } from 'ethers';
import { resolveStepUpPolicy, type GatewayConfig } from '../config/gatewayConfig';
import { GatewayError } from '../errors';
import { evaluateStepUp } from '../middleware/stepUp';
import type { TreasuryWorkflowMutationContext } from './treasuryWorkflowService';

const abi = new Interface(AgroasysEscrow__factory.abi);
const ttlSeconds = 300;

export async function exactTreasurySweepAvailable(config: GatewayConfig): Promise<boolean> {
  if (!isAddress(config.escrowAddress)) return false;
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    stallTimeoutMs: config.rpcReadTimeoutMs,
    quorum: config.rpcQuorum,
  });
  try {
    const network = await provider.getNetwork();
    if (network.chainId !== BigInt(config.chainId)) throw new Error('Unexpected execution chain');

    let result: string;
    try {
      result = await provider.call({
        to: config.escrowAddress,
        data: abi.encodeFunctionData('treasurySweepExecuted', ['0x' + '0'.repeat(64)]),
      });
    } catch (error) {
      // Older escrows lack this getter. Providers report an empty revert in several forms.
      if (
        isError(error, 'CALL_EXCEPTION') &&
        (error.data === null || error.data === undefined || error.data === '0x')
      ) {
        return false;
      }
      throw error;
    }
    if (result === '0x') return false;
    if (abi.decodeFunctionResult('treasurySweepExecuted', result)[0] === false) return true;
    throw new Error('Unexpected exact sweep capability response');
  } catch {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'The exact sweep capability could not be verified',
    );
  }
}

export async function buildExactTreasurySweep(
  config: GatewayConfig,
  batchId: number,
  approved: Record<string, unknown>,
  context: TreasuryWorkflowMutationContext,
) {
  const { batchKey, amountRaw, payoutReceiver, escrowAddress } = approved;
  const signer = context.signerPolicy?.binding?.walletAddress;
  if (
    approved.batchId !== batchId ||
    typeof signer !== 'string' ||
    !isAddress(signer) ||
    typeof batchKey !== 'string' ||
    !batchKey.trim() ||
    typeof amountRaw !== 'string' ||
    !/^[1-9]\d{0,77}$/.test(amountRaw) ||
    BigInt(amountRaw) > MaxUint256 ||
    typeof payoutReceiver !== 'string' ||
    !isAddress(payoutReceiver) ||
    typeof escrowAddress !== 'string' ||
    !isAddress(escrowAddress) ||
    getAddress(escrowAddress) !== getAddress(config.escrowAddress)
  ) {
    throw new GatewayError(
      409,
      'CONFLICT',
      'Treasury batch does not match the approved execution rail',
    );
  }

  const from = getAddress(signer);
  const to = getAddress(escrowAddress);
  const receiver = getAddress(payoutReceiver);
  const batchReference = treasurySweepBatchReference(batchId, batchKey);
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    stallTimeoutMs: config.rpcReadTimeoutMs,
    quorum: config.rpcQuorum,
  });
  const [network, block] = await Promise.all([provider.getNetwork(), provider.getBlock('latest')]);
  if (network.chainId !== BigInt(config.chainId) || !block?.hash) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'Treasury execution chain cannot be verified',
    );
  }

  let tokenAddress: string;
  let treasury: string;
  let chainReceiver: string;
  try {
    const results = await Promise.all(
      ['treasurySweepExecuted', 'usdcToken', 'treasuryAddress', 'treasuryPayoutAddress'].map(
        async (method) => {
          const args = method === 'treasurySweepExecuted' ? [batchReference] : [];
          const data = abi.encodeFunctionData(method, args);
          const result = await provider.call({ to, data, blockTag: block.number });
          return abi.decodeFunctionResult(method, result)[0];
        },
      ),
    );
    if (results[0]) {
      throw new GatewayError(409, 'CONFLICT', 'Treasury batch already executed on chain');
    }
    tokenAddress = getAddress(results[1]);
    treasury = getAddress(results[2]);
    chainReceiver = getAddress(results[3]);
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    throw new GatewayError(
      409,
      'CONFLICT',
      'Exact Treasury sweep is unavailable on this escrow cohort',
    );
  }
  if (
    treasury !== from ||
    receiver === treasury ||
    receiver !== chainReceiver ||
    tokenAddress !== getAddress(config.usdcAddress)
  ) {
    throw new GatewayError(
      409,
      'CONFLICT',
      'Treasury signer, receiver or token does not match the approved on-chain rail',
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const policy = resolveStepUpPolicy(config);
  const authentication = context.session.authentication;
  if (
    !evaluateStepUp(authentication, policy, now).fresh ||
    authentication?.authTime === undefined ||
    authentication.authTime === null
  ) {
    throw new GatewayError(
      403,
      'FORBIDDEN',
      'A recent strong step-up is required to prepare a sweep',
    );
  }

  const deadline = Math.min(
    now + ttlSeconds,
    authentication.authTime + policy.maxAgeSeconds,
    context.session.expiresAt,
  );
  if (deadline <= Math.max(now, block.timestamp)) {
    throw new GatewayError(403, 'FORBIDDEN', 'Treasury sweep authorization has expired');
  }
  const data = abi.encodeFunctionData('claimTreasuryExact', [
    batchReference,
    amountRaw,
    receiver,
    deadline,
  ]);
  const [, nonce] = await Promise.all([
    provider.call({ from, to, data, blockTag: block.number }).catch(() => {
      throw new GatewayError(409, 'CONFLICT', 'Exact Treasury sweep did not simulate successfully');
    }),
    provider.getTransactionCount(from, 'pending'),
  ]);
  const canonicalBlock = await provider.getBlock(block.number);
  if (canonicalBlock?.hash !== block.hash || Math.floor(Date.now() / 1000) >= deadline) {
    throw new GatewayError(
      409,
      'CONFLICT',
      'Treasury preparation could not be bound to a current canonical block',
    );
  }

  return {
    simulationBlockNumber: block.number,
    batchId,
    batchReference,
    amountRaw,
    payoutReceiver: receiver,
    tokenAddress,
    expiresAt: new Date(deadline * 1000).toISOString(),
    txRequest: { chainId: config.chainId, from, to, data, value: '0' as const, nonce },
  };
}
