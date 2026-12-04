import type { ManagedSignerValidationAuditRecord } from '@agroasys/sdk';
import type { Pool } from 'pg';
import { durableSigningTransaction } from './durable-signing-transaction';
import { Logger } from '../utils/logger';

export interface ManagedSignerAuditStore {
  append(record: ManagedSignerValidationAuditRecord): Promise<void>;
}

export function createPostgresManagedSignerAuditStore(pool: Pool): ManagedSignerAuditStore {
  return {
    async append(record) {
      await durableSigningTransaction(pool, async (client) =>
        client.query(
          `INSERT INTO managed_signer_validation_audit (
           request_id,
           intent_hash,
           signed_transaction_hash,
           signer_address,
           transaction_nonce,
           transaction_type,
           outcome,
           failure_reason
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            record.requestId,
            record.intentHash,
            record.signedTransactionHash ?? null,
            record.signerAddress,
            record.nonce,
            record.transactionType,
            record.outcome,
            record.failureReason ?? null,
          ],
        ),
      );
      if (record.outcome === 'rejected') {
        Logger.warn('Managed signer transaction rejected before broadcast', {
          requestId: record.requestId,
          intentHash: record.intentHash,
          signerAddress: record.signerAddress,
          nonce: record.nonce,
          transactionType: record.transactionType,
          failureReason: record.failureReason,
        });
      }
    },
  };
}
