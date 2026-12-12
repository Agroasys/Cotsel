/** SPDX-License-Identifier: Apache-2.0 */
import { createTradeCommandDraft } from '../src/core/createTradeCommandStore';
import { GaslessSettlementOutcomeObserver } from '../src/core/gaslessSettlementOutcomeObserver';
import { createPostgresSettlementStore } from '../src/core/settlementStore';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';
import { config } from './helpers/gaslessManagedSignerFixtures';
import {
  localQueue,
  makeDurableTrade,
  recordLocalTransaction,
  localTransactionHash,
} from './helpers/durableCreateTradeFixture';

const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
const receipt = {
  blockNumber: '1234',
  blockHash: `0x${'ab'.repeat(32)}`,
  gasUsed: '22000',
  effectiveGasPriceWei: '1',
};

suite('durable create-trade observation', () => {
  test.each(['observed', 'completed'] as const)(
    'reports a current confirmed %s result and rejects orphaned evidence without reexecution',
    async (terminal) => {
      const database = await createUserActionEnginePostgres();
      try {
        const pool = database.runtime!;
        const input = await makeDurableTrade(pool, 'a', '1');
        let recorder: Awaited<ReturnType<typeof recordLocalTransaction>>['recorder'];
        const execute = jest.fn(async (stored: typeof input) => {
          const evidence = await recordLocalTransaction(pool, stored);
          recorder = evidence.recorder;
          await recorder.markConfirmationPending(evidence.txHash);
          if (terminal === 'observed') throw new Error('process interrupted after broadcast');
          return { txHash: evidence.txHash };
        });
        const gateway = localQueue(pool, execute);
        await expect(gateway.service.executeCreateTrade(input)).rejects.toMatchObject({
          statusCode: 503,
        });
        await gateway.runtime.runOnce();
        const id = createTradeCommandDraft(input, config.usdcAddress).commandId;
        if (terminal === 'observed') {
          expect(await gateway.commands.queueStatus()).toMatchObject({
            ambiguous: 1,
            untracked: false,
          });
        }
        const observer = new GaslessSettlementOutcomeObserver(
          createPostgresSettlementStore(pool),
          gateway.settlement,
        );
        const record = (await recorder!.listRecoveryCandidates(10))[0];
        await observer.onConfirmed(record, receipt);
        await recorder!.markConfirmed(localTransactionHash, receipt);
        await gateway.runtime.runOnce();
        expect(await gateway.commands.inspect(id)).toMatchObject({
          state: terminal,
          outcomeStatus: 'confirmed',
        });
        const result = await gateway.service.executeCreateTrade({ ...input, requestId: 'retry' });
        expect(result).toMatchObject({
          txHash: localTransactionHash,
          confirmedEvent: { eventType: 'confirmed', txHash: localTransactionHash },
        });
        expect(result.submittedEvent.eventType).toBe(
          terminal === 'observed' ? 'confirmation_pending' : 'submitted',
        );
        await recorder!.markOrphaned(localTransactionHash);
        let driftEventId: string | undefined;
        if (terminal === 'completed') {
          // Controlled prior persisted discrepancy; the fixture identity is immutable.
          const drift = await gateway.settlement.recordExecutionEvent({
            handoffId: input.handoffId,
            eventType: 'drift_detected',
            executionStatus: 'confirmed',
            reconciliationStatus: 'drift',
            txHash: localTransactionHash,
            observedAt: new Date().toISOString(),
            requestId: 'prior-drift-observation',
            sourceApiKeyId: null,
            metadata: {
              reconciliationEvidence: {
                schemaVersion: 'cotsel.settlement-observed-amounts.v1',
                observedAmounts: {
                  supplierPayoutUsd: '0.00',
                  treasuryClaimableUsd: '0.00',
                  buyerRefundUsd: '0.00',
                },
              },
            },
          });
          driftEventId = drift.event.eventId;
        }
        // Refuse stale success even before the handoff projection catches up.
        await expect(gateway.service.executeCreateTrade(input)).rejects.toMatchObject({
          statusCode: 503,
        });
        await observer.onOrphaned({
          ...record,
          outcomeStatus: 'confirmation_pending',
          failureCode: 'FINALIZED_BLOCK_ORPHANED',
          blockNumber: receipt.blockNumber,
          blockHash: receipt.blockHash,
        });
        expect(await createPostgresSettlementStore(pool).getHandoff(input.handoffId)).toMatchObject(
          {
            executionStatus: 'confirmation_pending',
            reconciliationStatus: 'pending',
            latestEventType: 'chain_evidence_orphaned',
          },
        );
        const callback = await pool.query(
          `SELECT request_body FROM settlement_callback_deliveries WHERE handoff_id=$1
           AND request_body->>'latestEventType'='chain_evidence_orphaned'`,
          [input.handoffId],
        );
        expect(callback.rows).toHaveLength(1);
        expect(callback.rows[0].request_body).toMatchObject({
          executionStatus: 'confirmation_pending',
          reconciliationStatus: 'pending',
          metadata: { event: { moneyMovementFreezeRequired: true, reconciliationRequired: true } },
        });
        expect(callback.rows[0].request_body.metadata.reconciliationEvidence).toBeUndefined();
        expect(callback.rows[0].request_body.metadata.event).toMatchObject({
          previousReconciliationStatus: terminal === 'completed' ? 'drift' : 'pending',
          priorReconciliationRequiresReview: terminal === 'completed',
          incidentResolutionPerformed: false,
        });
        if (driftEventId) {
          const history = await gateway.settlement.listExecutionEvents(input.handoffId);
          expect(history.find((event) => event.eventId === driftEventId)).toMatchObject({
            eventType: 'drift_detected',
            reconciliationStatus: 'drift',
          });
        }

        await expect(gateway.service.executeCreateTrade(input)).rejects.toMatchObject({
          statusCode: 503,
        });
        expect(await gateway.commands.inspect(id)).toMatchObject({
          state: terminal,
          outcomeStatus: 'confirmation_pending',
          currentOutcomeFailure: 'FINALIZED_BLOCK_ORPHANED',
        });
        expect(execute).toHaveBeenCalledTimes(1);
        await gateway.runtime.stop();
      } finally {
        await database.close();
      }
    },
    30_000,
  );
});
