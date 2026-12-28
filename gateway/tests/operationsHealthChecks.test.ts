/** SPDX-License-Identifier: Apache-2.0 */
import { createOperationsHealthChecks } from '../src/core/operationsHealthChecks';
import { OperationsSummaryService } from '../src/core/operationsSummaryService';
import { baseTestGatewayConfig } from './support/testConfig';

const summary = (overrides: object) =>
  new OperationsSummaryService(
    createOperationsHealthChecks(
      { ...baseTestGatewayConfig, ...overrides },
      { probeHealth: jest.fn().mockRejectedValue(new Error('down')) },
      { checkHealth: jest.fn().mockResolvedValue(undefined) },
    ),
  ).getOperationsSummary();

it('raises no notifications alert when no notifications service is deployed', async () => {
  const keys = (await summary({ notificationsBaseUrl: undefined })).services.map(({ key }) => key);
  expect(keys).toEqual(['oracle', 'indexer', 'reconciliation', 'treasury', 'ricardian']);
});

it('still reports a deployed notifications service that is down', async () => {
  const { services } = await summary({ notificationsBaseUrl: 'http://notifications:3010' });
  expect(services.find(({ key }) => key === 'notifications')?.state).not.toBe('healthy');
});
