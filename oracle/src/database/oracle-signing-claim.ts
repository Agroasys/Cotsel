/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';
import { hashOrderInstructionV2 } from '@agroasys/sdk';
import type { ClaimOracleSigningRequest } from '../blockchain/oracle-signing-policy';
import { durableSigningTransaction } from './durable-signing-transaction';

/** Commit a command- and nonce-bound consumption record before calling either signer transport. */
export function createPostgresOracleSigningClaim(pool: Pool): ClaimOracleSigningRequest {
  return async ({ command, intent, intentHash, policyDigest }) => {
    const { orderInstruction } = command;
    // Each protocol binds its own identity. A command of one can never consume a row of the other.
    const identity = orderInstruction
      ? `AND funded_binding->>'orderKey'=$3 AND order_instruction_digest=$11`
      : `AND funded_binding->>'tradeId'=$3`;
    await durableSigningTransaction(pool, async (client) => {
      const result = await client.query(
        `UPDATE oracle_triggers SET signing_request_id=$4, signing_intent_hash=$5,
           signing_transaction_nonce=$6, signing_policy_digest=$7
         WHERE idempotency_key=$1 AND trigger_type=$2 AND trade_id=$3
           AND dispatch_started_at IS NOT NULL AND dispatch_finality_evidence IS NULL
           AND dispatch_signer_scope=$8 AND signing_request_id IS NULL
           AND funded_binding->>'chainId'=$9 AND lower(funded_binding->>'escrowAddress')=$10
           ${identity}`,
        [
          command.commandId,
          command.triggerType,
          command.tradeId,
          intent.requestId,
          intentHash,
          intent.nonce,
          policyDigest,
          `${intent.chainId}:${intent.signerAddress.toLowerCase()}`,
          String(intent.chainId),
          intent.to.toLowerCase(),
          ...(orderInstruction ? [hashOrderInstructionV2(orderInstruction)] : []),
        ],
      );
      if (result.rowCount !== 1)
        throw new Error('Oracle signing command is absent, mismatched or already consumed');
    });
  };
}
