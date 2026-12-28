/** SPDX-License-Identifier: Apache-2.0 */
import type { RequestContext } from '../middleware/requestContext';
import type { DownstreamServiceOrchestrator } from './serviceOrchestrator';
import { parseTreasuryResponse } from './treasuryWorkflowSupport';

export type TreasuryHistoryScope = 'entry' | 'batch';

export interface TreasuryHistoryReader {
  read(
    scope: TreasuryHistoryScope,
    recordId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown>;
}

const PATHS = { entry: 'entries', batch: 'sweep-batches' } as const;

/** Read-only. Treasury owns the history and exposes no correction command to operators. */
export class TreasuryHistoryService implements TreasuryHistoryReader {
  constructor(private readonly orchestrator: Pick<DownstreamServiceOrchestrator, 'fetch'>) {}

  async read(
    scope: TreasuryHistoryScope,
    recordId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown> {
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: `/api/treasury/v1/${PATHS[scope]}/${recordId}/history`,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: `treasury:${scope}-history`,
    });
    return parseTreasuryResponse(response, 'Failed to read treasury record history');
  }
}
