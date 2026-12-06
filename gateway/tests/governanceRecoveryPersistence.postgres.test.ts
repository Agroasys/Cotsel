/** SPDX-License-Identifier: Apache-2.0 */
import { Pool } from 'pg';
import { createPostgresGovernanceActionStore } from '../src/core/governancePostgresStore';
import {
  buildSigningPayloadDraft,
  finalizeSigningPayload,
  ensurePreparedSigningPayload,
} from '../src/core/governanceSigning';
import { baseTestGatewayConfig } from './support/testConfig';
import { buildGovernanceTestAction as buildAction } from './helpers/governanceActionFixture';
import {
  dockerAvailable,
  withGovernancePostgres as withPostgres,
} from './helpers/governancePostgresHarness';

describe('immutable recovery approval database evidence', () => {
  const integrationTest = dockerAvailable ? test : test.skip;
  integrationTest(
    'round-trips the reviewed uint256 recovery identity through the runtime database role',
    async () => {
      await withPostgres(async (port) => {
        const pool = new Pool({
          host: '127.0.0.1',
          port,
          database: 'gateway_test',
          user: 'gateway_runtime',
          password: 'gateway-runtime-test',
          options: '-c app.service_name=gateway',
        });
        try {
          const store = createPostgresGovernanceActionStore(pool);
          const action = buildAction();
          const originalSigning = action.signing!;
          action.category = 'unpause';
          action.contractMethod = 'approveUnpause';
          action.audit.unpauseBinding = {
            scope: 'TRADE',
            tradeId: '0',
            incidentRef: `0x${'12'.repeat(32)}`,
            proposalNonce: '9007199254740993',
            proposalHash: '0x' + '1'.repeat(64),
          };
          action.signing = finalizeSigningPayload(
            buildSigningPayloadDraft(
              {
                ...baseTestGatewayConfig,
                chainId: 31337,
                escrowAddress: originalSigning.contractAddress,
              },
              {
                actionId: action.actionId,
                intentKey: action.intentKey,
                actionType: action.category,
                contractMethod: action.contractMethod,
                unpauseBinding: action.audit.unpauseBinding,
                recoveryRegistryAddress: '0x0000000000000000000000000000000000000641',
                expiresAt: action.expiresAt!,
                auditReference: action.audit.ticketRef,
                nonce: 7,
              },
              originalSigning.signerWallet,
            ),
            originalSigning.simulation,
          );
          await store.save(action);
          const recovered = (await store.get(action.actionId))!;
          expect(recovered.audit.unpauseBinding).toEqual(action.audit.unpauseBinding);
          expect(ensurePreparedSigningPayload(recovered).unpauseBinding).toEqual(
            action.audit.unpauseBinding,
          );
          await expect(
            store.save({
              ...recovered,
              audit: {
                ...recovered.audit,
                unpauseBinding: {
                  ...recovered.audit.unpauseBinding!,
                  proposalNonce: '9007199254740994',
                },
              },
            }),
          ).rejects.toThrow('intent and audit evidence are immutable');
        } finally {
          await pool.end();
        }
      });
    },
    120_000,
  );
});
