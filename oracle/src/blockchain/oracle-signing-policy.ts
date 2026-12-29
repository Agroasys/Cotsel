/** SPDX-License-Identifier: Apache-2.0 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { Interface, getAddress, type TransactionRequest } from 'ethers';
import {
  buildManagedSignerIntentHash,
  encodeOrderInstructionV2,
  type ManagedSignerTransactionIntent,
  type OrderInstructionV2,
  type OrderOracleActionV2,
} from '@agroasys/sdk';
import { parseOracleSigningPolicy, type OracleSigningPolicy } from './oracle-policy-config';
import { TriggerType } from '../types/trigger';
import { serializeOracleSigningTransaction } from './managed-signer';

export { parseOracleSigningPolicy, type OracleSigningPolicy } from './oracle-policy-config';

export interface OracleSigningCommand {
  commandId: string;
  /** A V1 `TriggerType`, or an `ORDER_V2_` type when `orderInstruction` is present. */
  triggerType: string;
  tradeId: string;
  orderInstruction?: OrderInstructionV2<OrderOracleActionV2>;
}
export interface OracleSigningClaim {
  command: OracleSigningCommand;
  intent: ManagedSignerTransactionIntent;
  intentHash: string;
  policyDigest: string;
}
export interface OracleTransactionAuthority {
  prepare(
    transaction: TransactionRequest,
    signerAddress: string,
  ): Promise<ManagedSignerTransactionIntent>;
}
export type ClaimOracleSigningRequest = (claim: OracleSigningClaim) => Promise<void>;

const commands = new AsyncLocalStorage<OracleSigningCommand>();
export function withOracleSigningCommand<T>(
  command: OracleSigningCommand,
  work: () => Promise<T>,
): Promise<T> {
  return commands.run(Object.freeze({ ...command }), work);
}

const abi = new Interface([
  'function releaseFundsStage1(uint256)',
  'function confirmInspectionAvailable(uint256,uint256)',
  'function finalizeAfterDisputeWindow(uint256)',
]);
function approvedCalldata(command: OracleSigningCommand): string {
  if (command.orderInstruction) return encodeOrderInstructionV2(command.orderInstruction);
  if (!/^(0|[1-9][0-9]*)$/.test(command.tradeId) || BigInt(command.tradeId) >= 2n ** 256n)
    throw new Error('Oracle signing command has an invalid trade identity');
  switch (command.triggerType) {
    case TriggerType.RELEASE_STAGE_1:
      return abi.encodeFunctionData('releaseFundsStage1', [command.tradeId]);
    case TriggerType.CONFIRM_ARRIVAL:
    case TriggerType.CONFIRM_INSPECTION_AVAILABLE_STANDARD:
      return abi.encodeFunctionData('confirmInspectionAvailable', [command.tradeId, 72 * 3600]);
    case TriggerType.CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL:
      return abi.encodeFunctionData('confirmInspectionAvailable', [command.tradeId, 48 * 3600]);
    case TriggerType.FINALIZE_TRADE:
      return abi.encodeFunctionData('finalizeAfterDisputeWindow', [command.tradeId]);
    default:
      throw new Error('Oracle signing command operation is not permitted');
  }
}

export function createOracleTransactionAuthority(
  config: { chainId: number; escrowAddress: string; policy: OracleSigningPolicy },
  claim: ClaimOracleSigningRequest,
): OracleTransactionAuthority {
  const policy = parseOracleSigningPolicy(JSON.stringify(config.policy));
  const escrowAddress = getAddress(config.escrowAddress);
  const policyDigest = createHash('sha256')
    .update(JSON.stringify({ chainId: config.chainId, escrowAddress, ...policy }))
    .digest('hex');
  return {
    async prepare(transaction, signerAddress) {
      const command = commands.getStore();
      if (!command?.commandId || command.commandId.length > 512)
        throw new Error('Oracle signing requires a durably dispatched command');
      if (
        getAddress(signerAddress) !== policy.expectedSignerAddress ||
        [
          transaction.accessList,
          transaction.authorizationList,
          transaction.blobs,
          transaction.blobVersionedHashes,
          transaction.maxFeePerBlobGas,
        ].some((value) => value !== undefined && value !== null)
      )
        throw new Error('Oracle signing identity or transaction envelope is not permitted');
      const intent = {
        requestId: `oracle:${createHash('sha256').update(command.commandId).digest('hex')}`,
        signerAddress: policy.expectedSignerAddress,
        ...serializeOracleSigningTransaction(transaction),
      };
      const intentHash = buildManagedSignerIntentHash(intent);
      const fee = BigInt(intent.type === 0 ? intent.gasPriceWei! : intent.maxFeePerGasWei!);
      if (
        intent.chainId !== config.chainId ||
        getAddress(intent.to) !== escrowAddress ||
        intent.value !== '0' ||
        intent.data.toLowerCase() !== approvedCalldata(command).toLowerCase() ||
        !policy.transactionTypes.includes(intent.type) ||
        BigInt(intent.gasLimit) <= 0n ||
        BigInt(intent.gasLimit) > BigInt(policy.maxGasLimit) ||
        fee > BigInt(policy.maxFeePerGasWei) ||
        BigInt(intent.gasLimit) * fee > BigInt(policy.maxNativeCostWei)
      )
        throw new Error(
          'Oracle transaction does not match the approved command and signing policy',
        );
      // A committed claim is permanent, including when signing succeeds but its response is lost.
      await claim({ command, intent, intentHash, policyDigest });
      return intent;
    },
  };
}
