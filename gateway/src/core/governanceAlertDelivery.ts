/** SPDX-License-Identifier: Apache-2.0 */
import { CloudWatchLogsClient, PutLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { serializeTelemetryRecord } from '@agroasys/shared-telemetry';
import type { Pool } from 'pg';

type ClaimedAlert = {
  request_id: string;
  block_hash: string;
  classification: string;
  lease_token: string;
};

export type PublishGovernanceAlerts = (
  alerts: ReadonlyArray<Pick<ClaimedAlert, 'request_id' | 'classification'>>,
) => Promise<void>;

export function cloudWatchGovernanceAlerts(
  logGroupName: string,
  logStreamName: string,
  client = new CloudWatchLogsClient({ maxAttempts: 2 }),
): PublishGovernanceAlerts {
  return async (alerts) => {
    // Use the time of delivery so the alarm can see an incident after a prolonged outage.
    const timestamp = Date.now();
    const response = await client.send(
      new PutLogEventsCommand({
        logGroupName,
        logStreamName,
        logEvents: alerts.map(({ request_id, classification }) => ({
          timestamp,
          message: serializeTelemetryRecord({
            level: 'error',
            timestamp: new Date(timestamp).toISOString(),
            service: 'gateway',
            eventType: 'governance.activity_exception',
            message: 'Finalized governance activity requires investigation',
            requestId: request_id,
            outcome: classification,
          }),
        })),
      }),
      { abortSignal: AbortSignal.timeout(8_000) },
    );
    if (response.rejectedLogEventsInfo) {
      throw new Error('CloudWatch did not accept all governance alert records');
    }
  };
}

export async function deliverGovernanceAlerts(
  pool: Pool,
  publish: PublishGovernanceAlerts,
): Promise<void> {
  const { rows } = await pool.query<ClaimedAlert>(
    `WITH due AS (
       SELECT request_id, block_hash, classification
       FROM governance_alert_outbox
       WHERE retry_after <= clock_timestamp()
       ORDER BY retry_after, request_id, block_hash, classification
       LIMIT 25 FOR UPDATE SKIP LOCKED
     )
     UPDATE governance_alert_outbox AS alert
     SET retry_after = clock_timestamp() + INTERVAL '1 minute'
     FROM due
     WHERE (alert.request_id, alert.block_hash, alert.classification) =
           (due.request_id, due.block_hash, due.classification)
     RETURNING alert.request_id, alert.block_hash, alert.classification,
               alert.retry_after::text AS lease_token`,
  );
  if (!rows.length) return;

  // No database lock crosses this call. A failed delivery or a stopped worker leaves a
  // lease that expires. A stop after receipt but before deletion can repeat an alert.
  await publish(rows);
  await pool.query(
    `DELETE FROM governance_alert_outbox AS alert
     USING UNNEST($1::text[], $2::text[], $3::text[], $4::timestamptz[])
       AS claim(request_id, block_hash, classification, retry_after)
     WHERE (alert.request_id, alert.block_hash, alert.classification, alert.retry_after) =
           (claim.request_id, claim.block_hash, claim.classification, claim.retry_after)`,
    [
      rows.map(({ request_id }) => request_id),
      rows.map(({ block_hash }) => block_hash),
      rows.map(({ classification }) => classification),
      rows.map(({ lease_token }) => lease_token),
    ],
  );
}
