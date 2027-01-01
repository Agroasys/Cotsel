/** SPDX-License-Identifier: Apache-2.0 */
import type { OrderExecutionGate } from '@agroasys/sdk';
import type { OrderChain } from '../../../oracle/tests/helpers/orderChain';
import type { AuthSession } from '../../src/core/authSessionClient';
import { createPostgresAuditLogStore } from '../../src/core/auditLogStore';
import type { DownstreamServiceOrchestrator } from '../../src/core/serviceOrchestrator';
import { TreasuryWorkflowService } from '../../src/core/treasuryWorkflowService';
import type { TreasuryWorkflowMutationContext } from '../../src/core/treasuryWorkflowTypes';
import { baseTestGatewayConfig } from '../support/testConfig';
import type { createUserActionEnginePostgres } from './userActionEnginePostgres';

type Database = Awaited<ReturnType<typeof createUserActionEnginePostgres>>['runtime'];

/** The Gateway of this local chain. Its version 1 escrow is the one that names the roles of version 2. */
export async function withdrawalConfig(chain: OrderChain) {
  let deploymentBlock = 1;
  while ((await chain.provider.getCode(chain.escrowAddress, deploymentBlock)) === '0x')
    deploymentBlock += 1;
  return {
    ...baseTestGatewayConfig,
    chainId: chain.deployment.chainId,
    rpcUrl: `http://127.0.0.1:${chain.port}`,
    rpcFallbackUrls: [],
    escrowAddress: await chain.escrow.governanceSource(),
    usdcAddress: chain.tokenAddress,
    orderEscrowV2Address: chain.escrowAddress,
    orderEscrowV2Codehash: chain.codehash,
    orderEscrowV2DeploymentBlock: deploymentBlock,
    stepUpAcceptedStrengths: ['hardware_webauthn'],
    stepUpMaxAgeSeconds: 300,
  };
}

/** The Gateway service, with a Treasury that answers through `answer`. */
export const withdrawalService = (
  database: Database,
  config: Awaited<ReturnType<typeof withdrawalConfig>>,
  answer: (path: string, body: Record<string, unknown>) => Promise<unknown>,
  gate?: OrderExecutionGate,
) =>
  new TreasuryWorkflowService(
    {
      fetch: async (_service: string, request: { path: string; body?: Record<string, unknown> }) =>
        Response.json({ success: true, data: await answer(request.path, request.body ?? {}) }),
    } as unknown as DownstreamServiceOrchestrator,
    createPostgresAuditLogStore(database),
    { pool: database, config },
    gate,
  );

/** An operator who has just signed in again and signs with this wallet. */
export function withdrawalOperator(
  walletAddress: string,
  now: number,
): TreasuryWorkflowMutationContext {
  return {
    session: {
      userId: 'treasury-operator',
      accountId: 'treasury-operator',
      role: 'admin',
      expiresAt: now + 3_600,
      authentication: { authTime: now, strength: 'hardware_webauthn' },
    } as unknown as AuthSession,
    signerPolicy: {
      actionClass: 'treasury_execute',
      binding: { bindingId: 'binding', walletAddress },
    },
    route: '/treasury/sweep-batches/1/prepare-execution',
    method: 'POST',
    audit: { reason: 'Approved fee withdrawal', ticketRef: 'FIN-1', evidenceReferences: ['FIN-1'] },
  } as unknown as TreasuryWorkflowMutationContext;
}
