/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * The version 2 transactions of the relayer that have no result yet, with what two nodes say about each of them. It
 * reads only. The reservation of the nonce already stops the signer, and nothing here can lift it.
 */
import {
  reportSignerIncidents,
  SIGNER_UNRESOLVED_AFTER_SECONDS,
  type SignerIncidentReport,
  type SignerIncidentWitness,
  type UnresolvedVersion1Dispatch,
} from '@agroasys/sdk';
import { readOnlyQuery } from '@agroasys/shared-db';
import type { Pool } from 'pg';
import { encodeOrderCommand } from './orderCommand';
import { ORDER_COMMAND_COLUMNS, readOrderCommand, type OrderCommandRow } from './orderCommandRow';

type Row = OrderCommandRow & { incident_id: string; since: Date };
type Version1Row = { record: string; nonce: string; state: string; since: Date };

const VERSION_1 = `SELECT transaction_hash AS record, transaction_nonce::text AS nonce, outcome_status AS state,
    created_at AS since FROM gasless_transaction_outcomes
   WHERE outcome_status IN ('broadcast_pending','broadcast_unknown','confirmation_pending')
     AND created_at <= NOW() - make_interval(secs => $1)
  UNION ALL SELECT reservation_id::text, transaction_nonce::text, reservation_status, created_at
   FROM gasless_nonce_reservations
   WHERE resource_type<>'order_v2_command' AND reservation_status IN ('reserved','signing')
     AND created_at <= NOW() - make_interval(secs => $1)
  ORDER BY since, record`;

/** Everything that this service ever recorded for its key, in version 1 or version 2. */
const RECORDED = `SELECT 1 FROM order_v2_commands WHERE transaction_hash=$1 OR $1=ANY(earlier_hashes)
  UNION ALL SELECT 1 FROM gasless_transaction_outcomes
   WHERE transaction_hash=$1 OR observed_transaction_hash=$1
  UNION ALL SELECT 1 FROM gasless_nonce_reservations WHERE signed_transaction_hash=$1
  LIMIT 1`;

export async function readRelayerIncidents(
  pool: Pool,
  witnesses: readonly SignerIncidentWitness[],
): Promise<SignerIncidentReport> {
  const [rows, version1] = await Promise.all([
    readOnlyQuery<Row>(
      pool,
      `SELECT ${ORDER_COMMAND_COLUMNS}, command_id AS incident_id, sending_started_at AS since
       FROM order_v2_commands WHERE executor='relayer' AND state IN ('sending','submitted')
         AND sending_started_at <= NOW() - make_interval(secs => $1)
       ORDER BY sending_started_at, command_id`,
      [SIGNER_UNRESOLVED_AFTER_SECONDS],
    ),
    readOnlyQuery<Version1Row>(pool, VERSION_1, [SIGNER_UNRESOLVED_AFTER_SECONDS]),
  ]);
  return reportSignerIncidents({
    witnesses,
    rows,
    recordOf: ({ incident_id }) => incident_id,
    read(row) {
      const command = readOrderCommand(row);
      if (!command.signerAddress) throw new Error('The attempt names no signer');
      return {
        record: command.commandId,
        requestId: `${command.ownerServiceId}:${command.sourceOperationId}`,
        intentDigest: command.digest,
        action: command.action,
        state: command.state,
        since: row.since.toISOString(),
        attempt: {
          chainId: command.chainId,
          escrowAddress: command.escrowAddress,
          orderKey: command.orderKey,
          role: 'relayer',
          signerAddress: command.signerAddress,
          nonce: command.transactionNonce,
          transactionHash: command.transactionHash,
          callData: encodeOrderCommand(command.instruction),
        },
      };
    },
    // A command holds the relayer only through its nonce.
    waitsForOwnTransaction: () => false,
    isRecorded: async (hash) => (await readOnlyQuery(pool, RECORDED, [hash])).length > 0,
    version1: version1.map(({ nonce, since, ...given }): UnresolvedVersion1Dispatch => ({
      ...given,
      nonce: Number(nonce),
      since: since.toISOString(),
    })),
  });
}
