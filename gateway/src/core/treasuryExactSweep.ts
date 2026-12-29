/** SPDX-License-Identifier: Apache-2.0 */
import {
  AgroasysEscrow__factory,
  EscrowRecoveryRegistry__factory,
  HELD_ORDER_EXECUTION,
  OrderExecutionHeldError,
  createManagedRpcProvider,
  treasurySweepBatchReference,
  type OrderExecutionGate,
} from '@agroasys/sdk';
import { AbiCoder, getAddress, Interface, isAddress, keccak256, MaxUint256 } from 'ethers';
import { resolveStepUpPolicy, type GatewayConfig } from '../config/gatewayConfig';
import { GatewayError } from '../errors';
import { evaluateStepUp } from '../middleware/stepUp';
import {
  chainReadFailure,
  findSweepRail,
  isMissingGetter,
  readSweepRail,
  requireOrderV2Unpaused,
  requireRailCode,
  type TreasurySweepRail,
} from './treasurySweepRail';
import type { TreasuryWorkflowMutationContext } from './treasuryWorkflowService';

const abi = new Interface(AgroasysEscrow__factory.abi);
const registryAbi: Interface = EscrowRecoveryRegistry__factory.createInterface();
const ttlSeconds = 300;
export type EmergencySweepAction = 'approve' | 'execute';

/** A prepared withdrawal can be signed and sent, so an address in the settings must not be enough for version 2. */
function requireOpenRail(rail: TreasurySweepRail, gate: OrderExecutionGate): void {
  if (rail.protocol !== 'order_v2') return;
  try {
    gate.assertEnabled('withdraw order fees');
  } catch (error) {
    if (!(error instanceof OrderExecutionHeldError)) throw error;
    throw new GatewayError(409, 'CONFLICT', 'Fee withdrawals of the order escrow are not active', {
      reason: 'ORDER_V2_WITHDRAWALS_HELD',
    });
  }
}

/** Whether an exact withdrawal can be prepared on the escrow that holds the fees of a batch. */
export async function exactTreasurySweepAvailable(
  config: GatewayConfig,
  escrowAddress: string = config.escrowAddress,
  gate: OrderExecutionGate = HELD_ORDER_EXECUTION,
): Promise<boolean> {
  const rail = findSweepRail(config, escrowAddress);
  if (!rail) return false;
  try {
    requireOpenRail(rail, gate);
  } catch {
    return false;
  }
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
        to: rail.escrowAddress,
        data: abi.encodeFunctionData('treasurySweepExecuted', ['0x' + '0'.repeat(64)]),
      });
    } catch (error) {
      if (isMissingGetter(error)) return false;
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
  emergencyAction?: EmergencySweepAction,
  gate: OrderExecutionGate = HELD_ORDER_EXECUTION,
) {
  const { batchKey, amountRaw, payoutReceiver, escrowAddress } = approved;
  const signer = context.signerPolicy?.binding?.walletAddress;
  const rail = findSweepRail(config, escrowAddress);
  if (emergencyAction && context.signerPolicy?.actionClass !== 'governance') {
    throw new GatewayError(403, 'FORBIDDEN', 'A registered governance signer is required');
  }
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
    !rail
  ) {
    throw new GatewayError(
      409,
      'CONFLICT',
      'Treasury batch does not match the approved execution rail',
    );
  }

  requireOpenRail(rail, gate);
  const from = getAddress(signer);
  const to = rail.escrowAddress;
  const receiver = getAddress(payoutReceiver);
  const batchReference = treasurySweepBatchReference(batchId, batchKey);
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    stallTimeoutMs: config.rpcReadTimeoutMs,
    quorum: config.rpcQuorum,
  });
  const unread = (error: unknown): never => {
    throw chainReadFailure(error, 'Treasury execution chain cannot be verified');
  };
  const [network, block] = await Promise.all([
    provider.getNetwork(),
    provider.getBlock('latest'),
  ]).catch(unread);
  if (network.chainId !== BigInt(config.chainId) || !block?.hash) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'Treasury execution chain cannot be verified',
    );
  }

  await requireRailCode(provider, rail, block.number);
  let tokenAddress: string;
  let treasury: string;
  let chainReceiver: string;
  try {
    const state = await readSweepRail(provider, rail, batchReference, block.number);
    if (state.executed) {
      throw new GatewayError(409, 'CONFLICT', 'Treasury batch already executed on chain');
    }
    ({ token: tokenAddress, treasury, receiver: chainReceiver } = state);
    await requireOrderV2Unpaused(provider, rail, block.number);
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    // The reviewed code has every getter, so only the node can have failed.
    if (rail.protocol === 'order_v2') {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'The state of the order escrow could not be verified',
      );
    }
    throw chainReadFailure(error, 'Exact Treasury sweep is unavailable on this escrow cohort');
  }
  if (
    (!emergencyAction && treasury !== from) ||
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

  let deadline = Math.min(
    now + ttlSeconds,
    authentication.authTime + policy.maxAgeSeconds,
    context.session.expiresAt,
  );
  if (deadline <= Math.max(now, block.timestamp)) {
    throw new GatewayError(403, 'FORBIDDEN', 'Treasury sweep authorization has expired');
  }
  let target = to;
  let emergency: { action: EmergencySweepAction; epoch: string; intentHash: string } | undefined;
  let data = abi.encodeFunctionData('claimTreasuryExact', [
    batchReference,
    amountRaw,
    receiver,
    deadline,
  ]);
  if (emergencyAction) {
    const read = async (target: string, iface: Interface, method: string, args: unknown[] = []) => {
      const data = iface.encodeFunctionData(method, args);
      const result = await provider.call({ to: target, data, blockTag: block.number });
      return iface.decodeFunctionResult(method, result);
    };
    try {
      const [[registry], [epoch]] = await Promise.all([
        read(to, abi, 'recoveryRegistry'),
        read(to, abi, 'governanceEpoch'),
      ]);
      target = getAddress(registry);
      const proposalKey = keccak256(
        AbiCoder.defaultAbiCoder().encode(
          ['bytes32', 'uint256', 'address', 'uint256'],
          [batchReference, amountRaw, receiver, epoch],
        ),
      );
      const [approvedHash, approvalDeadline, approvalEpoch] = await read(
        target,
        registryAbi,
        'emergencyTreasuryApprovals',
        [proposalKey],
      );
      const active = approvalEpoch === epoch && approvalDeadline > BigInt(block.timestamp);
      if (!active && emergencyAction === 'execute') {
        throw new GatewayError(
          409,
          'CONFLICT',
          'There is no current emergency approval for this batch',
        );
      }
      const sweepDeadline = active
        ? Number(approvalDeadline)
        : Math.min(deadline, block.timestamp + ttlSeconds);
      if (sweepDeadline > deadline) {
        throw new GatewayError(
          403,
          'FORBIDDEN',
          'Renew your step-up before signing this emergency proposal',
        );
      }
      deadline = sweepDeadline;
      if (deadline <= Math.max(now, block.timestamp)) {
        throw new GatewayError(403, 'FORBIDDEN', 'Emergency sweep authorization has expired');
      }
      const sweep = [batchReference, amountRaw, receiver, deadline, epoch];
      const intentHash = keccak256(
        AbiCoder.defaultAbiCoder().encode(
          ['tuple(bytes32,uint256,address,uint256,uint256)'],
          [sweep],
        ),
      );
      if (active && intentHash !== approvedHash) {
        throw new GatewayError(
          409,
          'CONFLICT',
          'Emergency approval differs from the Finance-approved batch',
        );
      }
      emergency = {
        action: emergencyAction,
        epoch: String(epoch),
        intentHash,
      };
      data = registryAbi.encodeFunctionData(
        emergencyAction === 'approve'
          ? 'approveEmergencyTreasurySweep'
          : 'executeEmergencyTreasurySweep',
        [sweep],
      );
    } catch (error) {
      throw chainReadFailure(
        error,
        'Emergency Treasury approval is unavailable on this escrow cohort',
      );
    }
  }
  const [, nonce] = await Promise.all([
    provider.call({ from, to: target, data, blockTag: block.number }).catch((error) => {
      throw chainReadFailure(error, 'Exact Treasury sweep did not simulate successfully');
    }),
    provider.getTransactionCount(from, 'pending').catch(unread),
  ]);
  const canonicalBlock = await provider.getBlock(block.number).catch(unread);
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
    protocol: rail.protocol,
    escrowAddress: to,
    amountRaw,
    payoutReceiver: receiver,
    tokenAddress,
    expiresAt: new Date(deadline * 1000).toISOString(),
    ...(emergency ? { emergency } : {}),
    txRequest: { chainId: config.chainId, from, to: target, data, value: '0' as const, nonce },
  };
}
