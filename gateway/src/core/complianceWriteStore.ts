/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { Pool, PoolClient } from 'pg';
import { GatewayError } from '../errors';
import { withStepUpEvidence } from './stepUpAudit';
import { AuditLogEntry, AuditLogStore } from './auditLogStore';
import {
  ComplianceDecisionRecord,
  ComplianceStore,
  OracleProgressionBlockRecord,
} from './complianceStore';

/**
 * Writes for one trade run one at a time and get their time in that order, so the last write is
 * always the latest state. With `unchangedSince`, a write is refused if the state changed after it.
 */
export interface ComplianceWriteStore {
  saveDecisionWithAudit(
    decision: ComplianceDecisionRecord,
    auditEntry: AuditLogEntry,
    unchangedSince?: string,
  ): Promise<ComplianceDecisionRecord>;
  saveBlockStateWithAudit(
    block: OracleProgressionBlockRecord,
    auditEntry: AuditLogEntry,
    unchangedSince?: string,
  ): Promise<OracleProgressionBlockRecord>;
}

function nextWriteTime(
  tradeId: string,
  decidedAt: string | undefined,
  blockUpdatedAt: string | undefined,
  unchangedSince: string | undefined,
): string {
  const changedAt = Math.max(
    ...[decidedAt, blockUpdatedAt].map((time) => (time ? Date.parse(time) : 0)),
  );
  // A comparison with an unreadable time is false, so it is refused too.
  if (unchangedSince !== undefined && !(changedAt < Date.parse(unchangedSince))) {
    throw new GatewayError(
      409,
      'CONFLICT',
      'The compliance state of this trade changed after the operation was attempted; record a new decision instead',
      { tradeId },
    );
  }
  return new Date(Math.max(Date.now(), changedAt + 1)).toISOString();
}

function decidedAtTime(decision: ComplianceDecisionRecord, time: string): ComplianceDecisionRecord {
  return { ...decision, decidedAt: time, audit: { ...decision.audit, createdAt: time } };
}

function updatedAtTime(
  block: OracleProgressionBlockRecord,
  time: string,
): OracleProgressionBlockRecord {
  return {
    ...block,
    ...(block.blockState === 'blocked' ? { blockedAt: time } : { resumedAt: time }),
    updatedAt: time,
    audit: { ...block.audit, createdAt: time },
  };
}

/**
 * The lock is a separate statement: the read after it must see what the previous holder committed.
 * The columns hold UTC without a zone, so the read names the zone.
 */
async function lockTradeForWrite(
  client: PoolClient,
  tradeId: string,
  unchangedSince: string | undefined,
): Promise<string> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `compliance:${tradeId}`,
  ]);
  const { rows } = await client.query<{ decidedAt: Date | null; blockUpdatedAt: Date | null }>(
    `SELECT
       (SELECT MAX(decided_at) AT TIME ZONE 'UTC'
        FROM compliance_decisions WHERE trade_id = $1) AS "decidedAt",
       (SELECT updated_at AT TIME ZONE 'UTC'
        FROM oracle_progression_blocks WHERE trade_id = $1) AS "blockUpdatedAt"`,
    [tradeId],
  );
  return nextWriteTime(
    tradeId,
    rows[0].decidedAt?.toISOString(),
    rows[0].blockUpdatedAt?.toISOString(),
    unchangedSince,
  );
}

async function insertAuditLog(client: PoolClient, entry: AuditLogEntry): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (
      event_type,
      route,
      method,
      request_id,
      correlation_id,
      action_id,
      idempotency_key,
      actor_id,
      actor_user_id,
      actor_wallet_address,
      actor_role,
      status,
      metadata
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)`,
    [
      entry.eventType,
      entry.route,
      entry.method,
      entry.requestId,
      entry.correlationId || null,
      entry.actionId || null,
      entry.idempotencyKey || null,
      entry.actorId || null,
      entry.actorUserId || null,
      entry.actorWalletAddress || null,
      entry.actorRole || null,
      entry.status,
      JSON.stringify(withStepUpEvidence(entry.metadata) || {}),
    ],
  );
}

async function insertComplianceDecision(
  client: PoolClient,
  decision: ComplianceDecisionRecord,
): Promise<void> {
  await client.query(
    `INSERT INTO compliance_decisions (
      decision_id,
      trade_id,
      decision_type,
      result,
      reason_code,
      provider,
      provider_ref,
      subject_id,
      subject_type,
      risk_level,
      correlation_id,
      override_window_ends_at,
      idempotency_key,
      actor_id,
      endpoint,
      intent_hash,
      attestation_ref,
      reason,
      evidence_links,
      ticket_ref,
      actor_session_id,
      actor_wallet,
      actor_role,
      requested_by,
      approved_by,
      decided_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
      $11, $12, $13, $14, $15, $16, $17::jsonb, $18, $19::jsonb, $20, $21, $22, $23, $24, $25::jsonb, $26
    )`,
    [
      decision.decisionId,
      decision.tradeId,
      decision.decisionType,
      decision.result,
      decision.reasonCode,
      decision.provider,
      decision.providerRef,
      decision.subjectId,
      decision.subjectType,
      decision.riskLevel,
      decision.correlationId,
      decision.overrideWindowEndsAt,
      decision.idempotencyKey ?? null,
      decision.actorId ?? null,
      decision.endpoint ?? null,
      decision.intentHash ?? null,
      decision.attestation ? JSON.stringify(decision.attestation) : null,
      decision.audit.reason,
      JSON.stringify(decision.audit.evidenceLinks),
      decision.audit.ticketRef,
      decision.audit.actorSessionId,
      decision.audit.actorWallet,
      decision.audit.actorRole,
      decision.audit.requestedBy,
      JSON.stringify(decision.audit.approvedBy ?? []),
      decision.decidedAt,
    ],
  );
}

async function upsertOracleProgressionBlock(
  client: PoolClient,
  block: OracleProgressionBlockRecord,
): Promise<void> {
  await client.query(
    `INSERT INTO oracle_progression_blocks (
      trade_id,
      latest_decision_id,
      block_state,
      reason_code,
      request_id,
      correlation_id,
      audit_reason,
      evidence_links,
      ticket_ref,
      actor_session_id,
      actor_wallet,
      actor_role,
      requested_by,
      approved_by,
      blocked_at,
      resumed_at,
      updated_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10,
      $11, $12, $13, $14::jsonb, $15, $16, $17
    )
    ON CONFLICT (trade_id) DO UPDATE SET
      latest_decision_id = EXCLUDED.latest_decision_id,
      block_state = EXCLUDED.block_state,
      reason_code = EXCLUDED.reason_code,
      request_id = EXCLUDED.request_id,
      correlation_id = EXCLUDED.correlation_id,
      audit_reason = EXCLUDED.audit_reason,
      evidence_links = EXCLUDED.evidence_links,
      ticket_ref = EXCLUDED.ticket_ref,
      actor_session_id = EXCLUDED.actor_session_id,
      actor_wallet = EXCLUDED.actor_wallet,
      actor_role = EXCLUDED.actor_role,
      requested_by = EXCLUDED.requested_by,
      approved_by = EXCLUDED.approved_by,
      blocked_at = EXCLUDED.blocked_at,
      resumed_at = EXCLUDED.resumed_at,
      updated_at = EXCLUDED.updated_at`,
    [
      block.tradeId,
      block.latestDecisionId,
      block.blockState,
      block.reasonCode,
      block.requestId,
      block.correlationId,
      block.audit.reason,
      JSON.stringify(block.audit.evidenceLinks),
      block.audit.ticketRef,
      block.audit.actorSessionId,
      block.audit.actorWallet,
      block.audit.actorRole,
      block.audit.requestedBy,
      JSON.stringify(block.audit.approvedBy ?? []),
      block.blockedAt,
      block.resumedAt,
      block.updatedAt,
    ],
  );
}

async function runTransactionalWrite<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      const rollbackMessage =
        rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      const originalMessage = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Compliance write rollback failed after original error: ${originalMessage}; rollback error: ${rollbackMessage}`,
      );
    }

    throw error;
  } finally {
    client.release();
  }
}

export function createPostgresComplianceWriteStore(
  pool: Pool,
  store: ComplianceStore,
): ComplianceWriteStore {
  return {
    async saveDecisionWithAudit(decision, auditEntry, unchangedSince) {
      await runTransactionalWrite(pool, async (client) => {
        const time = await lockTradeForWrite(client, decision.tradeId, unchangedSince);
        await insertComplianceDecision(client, decidedAtTime(decision, time));
        await insertAuditLog(client, auditEntry);
      });

      const stored = await store.getDecision(decision.decisionId);
      if (!stored) {
        throw new Error(`Failed to persist compliance decision ${decision.decisionId}`);
      }

      return stored;
    },

    async saveBlockStateWithAudit(block, auditEntry, unchangedSince) {
      await runTransactionalWrite(pool, async (client) => {
        const time = await lockTradeForWrite(client, block.tradeId, unchangedSince);
        await upsertOracleProgressionBlock(client, updatedAtTime(block, time));
        await insertAuditLog(client, auditEntry);
      });

      const stored = await store.getOracleProgressionBlock(block.tradeId);
      if (!stored) {
        throw new Error(
          `Failed to persist oracle progression block state for trade ${block.tradeId}`,
        );
      }

      return stored;
    },
  };
}

export function createPassthroughComplianceWriteStore(
  store: ComplianceStore,
  auditLogStore: AuditLogStore,
): ComplianceWriteStore {
  async function writeTime(tradeId: string, unchangedSince: string | undefined): Promise<string> {
    const [decision, block] = await Promise.all([
      store.getLatestDecision(tradeId),
      store.getOracleProgressionBlock(tradeId),
    ]);
    return nextWriteTime(tradeId, decision?.decidedAt, block?.updatedAt, unchangedSince);
  }

  return {
    async saveDecisionWithAudit(decision, auditEntry, unchangedSince) {
      const time = await writeTime(decision.tradeId, unchangedSince);
      const stored = await store.saveDecision(decidedAtTime(decision, time));
      await auditLogStore.append(auditEntry);
      return stored;
    },

    async saveBlockStateWithAudit(block, auditEntry, unchangedSince) {
      const time = await writeTime(block.tradeId, unchangedSince);
      const stored = await store.saveOracleProgressionBlock(updatedAtTime(block, time));
      await auditLogStore.append(auditEntry);
      return stored;
    },
  };
}
