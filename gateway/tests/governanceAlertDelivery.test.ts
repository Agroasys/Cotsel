/** SPDX-License-Identifier: Apache-2.0 */
import type { CloudWatchLogsClient, PutLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { cloudWatchGovernanceAlerts } from '../src/core/governanceAlertDelivery';

test('treats a partial CloudWatch acceptance as undelivered', async () => {
  const send = jest
    .fn()
    .mockResolvedValue({ rejectedLogEventsInfo: { tooOldLogEventEndIndex: 0 } });
  const publish = cloudWatchGovernanceAlerts(
    'fixture-gateway-log-group',
    'fixture-governance-alert-stream',
    { send } as unknown as CloudWatchLogsClient,
  );
  await expect(
    publish([{ request_id: 'test-incident', classification: 'unmatched' }]),
  ).rejects.toThrow('did not accept all governance alert records');
  const command = send.mock.calls[0][0] as PutLogEventsCommand;
  expect(command.input.logEvents).toHaveLength(1);
  expect(JSON.parse(command.input.logEvents![0].message!)).toMatchObject({
    service: 'gateway',
    eventType: 'governance.activity_exception',
    outcome: 'unmatched',
  });
});
