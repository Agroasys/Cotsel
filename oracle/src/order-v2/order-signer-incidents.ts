/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * The version 2 transactions of the Oracle that have no result yet, with what two nodes say about each of them. It
 * reads only. The open dispatch already stops the signer, and nothing here can lift it.
 */
import {
  encodeOrderInstructionV2,
  reportSignerIncidents,
  SIGNER_UNRESOLVED_AFTER_SECONDS,
  type SignerIncidentReport,
  type SignerIncidentWitness,
} from '@agroasys/sdk';
import { readOnlyQuery } from '@agroasys/shared-db';
import type { Pool } from 'pg';
import { storedInstruction, type OrderTrigger } from './order-trigger';

type Row = OrderTrigger & {
  dispatch_signer_scope: string;
  dispatch_started_at: Date;
  nonce: string | null;
};
type Version1Row = { record: string; nonce: string | null; state: string; since: Date };

const OPEN = `dispatch_finality_evidence IS NULL AND displaced_by IS NULL
  AND dispatch_started_at <= NOW() - make_interval(secs => $1)`;
const NONCE = 'COALESCE(dispatch_nonce, signing_transaction_nonce)::text AS nonce';

export async function readOracleIncidents(
  pool: Pool,
  witnesses: readonly SignerIncidentWitness[],
): Promise<SignerIncidentReport> {
  const [rows, version1] = await Promise.all([
    // An attempt without a hash can be closed here, although the managed signer may have signed it. Its nonce is
    // then never signed again, so it still needs a result.
    readOnlyQuery<Row>(
      pool,
      `SELECT *, ${NONCE} FROM oracle_triggers WHERE order_action IS NOT NULL AND ${OPEN}
         AND (tx_hash IS NOT NULL OR status<>'TERMINAL_FAILURE' OR signing_transaction_nonce IS NOT NULL)
       ORDER BY dispatch_started_at, id`,
      [SIGNER_UNRESOLVED_AFTER_SECONDS],
    ),
    readOnlyQuery<Version1Row>(
      pool,
      `SELECT idempotency_key AS record, ${NONCE}, status AS state, dispatch_started_at AS since
       FROM oracle_triggers WHERE order_action IS NULL AND ${OPEN} ORDER BY dispatch_started_at, id`,
      [SIGNER_UNRESOLVED_AFTER_SECONDS],
    ),
  ]);
  return reportSignerIncidents({
    witnesses,
    rows,
    recordOf: ({ idempotency_key }) => idempotency_key,
    read(row) {
      const instruction = storedInstruction(row);
      const [chainId, signerAddress] = row.dispatch_signer_scope.split(':');
      return {
        record: row.idempotency_key,
        requestId: row.request_id,
        intentDigest: row.order_instruction_digest,
        action: instruction.action.type,
        state: row.status,
        since: row.dispatch_started_at.toISOString(),
        attempt: {
          chainId: Number(chainId),
          escrowAddress: instruction.binding.escrowAddress,
          orderKey: instruction.binding.orderKey,
          role: 'oracle',
          signerAddress,
          nonce: row.nonce === null ? null : Number(row.nonce),
          transactionHash: row.tx_hash,
          callData: encodeOrderInstructionV2(instruction),
        },
      };
    },
    // A stored transaction keeps the signer until that same transaction is final.
    waitsForOwnTransaction: ({ attempt }) => attempt.transactionHash !== null,
    isRecorded: async (hash) =>
      (
        await readOnlyQuery(pool, 'SELECT 1 FROM oracle_triggers WHERE lower(tx_hash)=$1 LIMIT 1', [
          hash,
        ])
      ).length > 0,
    version1: version1.map(({ nonce, since, ...given }) => ({
      ...given,
      nonce: nonce === null ? null : Number(nonce),
      since: since.toISOString(),
    })),
  });
}
