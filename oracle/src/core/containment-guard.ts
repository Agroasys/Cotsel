import { Pool } from 'pg';
import { createServicePool } from '@agroasys/shared-db';
import type { OrderIdentity } from '@agroasys/shared-db/orderContainment';
import { Logger } from '../utils/logger';
import { TradeContainedError, getErrorMessage } from '../utils/errors';
import type { OracleConfig } from '../types';

/**
 * The reconcile tables sit behind row-level security keyed on the service name.
 * The dedicated reader presents reconciliation's identity without receiving
 * reconciliation's write capability.
 */
const RECONCILIATION_SERVICE_NAME = 'reconciliation';

export interface ContainmentGuard {
  /** Throws `TradeContainedError` unless this trade is clear to progress. */
  assertMayProgress(tradeId: string): Promise<void>;
  /** The same for a version 2 order, whose key names it only together with its chain and escrow. */
  assertOrderMayProgress(order: OrderIdentity): Promise<void>;
  /**
   * Readiness: the guard can currently answer, so progressions are not all being refused.
   * An unconfigured guard never answers successfully: it is enforcing nothing.
   */
  checkReadiness(): Promise<void>;
  close(): Promise<void>;
}

/**
 * A guard for deployments with no reconciliation database configured.
 *
 * It permits everything, and says so loudly at startup: a containment control
 * nobody is enforcing must not look like one that is.
 */
const UNGUARDED: ContainmentGuard = {
  async assertMayProgress(): Promise<void> {},
  async assertOrderMayProgress(): Promise<void> {},
  async checkReadiness(): Promise<void> {
    throw new Error('Reconciliation containment is not configured');
  },
  async close(): Promise<void> {},
};

/**
 * Refuse to progress a trade that reconciliation has contained.
 *
 * PRES-11 contains a trade the moment a qualified discrepancy is found — money,
 * parties or agreement identity disagreeing between the chain and the
 * projection. The escrow's own scoped `pauseTrade` is the enforcement of last
 * resort, but it is an admin action that has to be applied by a human, and in
 * the window before it lands the oracle would otherwise happily submit the next
 * milestone for a trade whose settlement facts are in dispute. This closes that
 * window: the containment row itself blocks progression, from the moment
 * reconciliation commits it.
 *
 * Deliberately fail-closed. A guard that cannot read its table does not know
 * whether the trade is contained, and "not known to be contained" is not the
 * same as "clear to settle" — so an unreachable reconciliation database stops
 * progressions rather than waving them through. The read is a single indexed
 * lookup on the settlement path, and the oracle's retry classification treats
 * the refusal as retryable, so a brief outage delays a milestone instead of
 * failing it terminally.
 */
class ReconciliationContainmentGuard implements ContainmentGuard {
  constructor(private readonly pool: Pool) {}

  async checkReadiness(): Promise<void> {
    await this.pool.query('SELECT 1 FROM reconcile_trade_containments LIMIT 1');
    await this.pool.query('SELECT 1 FROM reconcile_order_containments LIMIT 1');
  }

  assertMayProgress(tradeId: string): Promise<void> {
    return this.requireNoIncident(
      tradeId,
      `SELECT incident_reference, state
       FROM reconcile_trade_containments
       WHERE trade_id = $1 AND state <> 'RELEASED'`,
      [tradeId],
    );
  }

  assertOrderMayProgress({ chainId, escrowAddress, orderKey }: OrderIdentity): Promise<void> {
    return this.requireNoIncident(
      orderKey,
      `SELECT incident_reference, state
       FROM reconcile_order_containments
       WHERE chain_id = $1 AND escrow_address = $2 AND order_key = $3 AND state <> 'RELEASED'`,
      [chainId, escrowAddress.toLowerCase(), orderKey.toLowerCase()],
    );
  }

  private async requireNoIncident(
    tradeId: string,
    query: string,
    values: unknown[],
  ): Promise<void> {
    let row: { incident_reference: string; state: string } | undefined;

    try {
      const result = await this.pool.query<{ incident_reference: string; state: string }>(
        query,
        values,
      );
      row = result.rows[0];
    } catch (error: unknown) {
      const message = getErrorMessage(error);
      Logger.error('Containment guard could not be read; refusing to progress the trade', {
        tradeId,
        error: message,
      });
      throw new TradeContainedError(
        tradeId,
        null,
        `Cannot confirm trade ${tradeId} is clear of a reconciliation containment`,
      );
    }

    if (!row) {
      return;
    }

    Logger.error('Refusing to progress a contained trade', {
      tradeId,
      incidentReference: row.incident_reference,
      containmentState: row.state,
    });

    throw new TradeContainedError(
      tradeId,
      row.incident_reference,
      `Trade ${tradeId} is under reconciliation containment ${row.incident_reference} ` +
        `(${row.state}) and must not progress until it is released`,
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** Whether this configuration names a reconciliation reader, which turns containment on. */
export function isContainmentConfigured(
  config: OracleConfig,
): config is OracleConfig &
  Required<
    Pick<OracleConfig, 'reconciliationDbName' | 'reconciliationDbUser' | 'reconciliationDbPassword'>
  > {
  return Boolean(
    config.reconciliationDbName && config.reconciliationDbUser && config.reconciliationDbPassword,
  );
}

/**
 * Staging and production must gate progressions on containment; only local and test profiles
 * may run without it.
 */
export function isContainmentRequired(config: OracleConfig): boolean {
  return config.cotselEnvironment === 'staging' || config.cotselEnvironment === 'production';
}

export function buildContainmentGuard(config: OracleConfig): ContainmentGuard {
  if (!isContainmentConfigured(config)) {
    Logger.warn(
      'No reconciliation database configured: trade progressions are not gated on PRES-11 containment',
      { configKey: 'RECONCILIATION_DB_NAME' },
    );
    return UNGUARDED;
  }

  return new ReconciliationContainmentGuard(
    createServicePool({
      serviceName: RECONCILIATION_SERVICE_NAME,
      connectionRole: 'runtime',
      runtimeDbUser: config.reconciliationDbUser,
      host: config.reconciliationDbHost ?? config.dbHost,
      port: config.reconciliationDbPort ?? config.dbPort,
      database: config.reconciliationDbName,
      user: config.reconciliationDbUser,
      password: config.reconciliationDbPassword,
      sslMode: config.reconciliationDbSslMode ?? config.dbSslMode,
      max: 4,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 2000,
    }),
  );
}

/**
 * The default guard, built from configuration the first time a trade is
 * actually checked.
 *
 * Deferred rather than resolved at import: `TriggerManager` is constructed in
 * unit tests that have no oracle environment, and requiring one just to load
 * the module would make the guard harder to adopt than to skip. In the running
 * service `config` is already loaded by the entrypoint, so the first check
 * reads it straight from the module cache.
 */
export function createContainmentGuard(): ContainmentGuard {
  let resolved: ContainmentGuard | null = null;

  const resolve = async (): Promise<ContainmentGuard> => {
    if (!resolved) {
      const { config } = await import('../config');
      resolved = buildContainmentGuard(config);
    }
    return resolved;
  };

  return {
    async assertMayProgress(tradeId: string): Promise<void> {
      await (await resolve()).assertMayProgress(tradeId);
    },
    async assertOrderMayProgress(order: OrderIdentity): Promise<void> {
      await (await resolve()).assertOrderMayProgress(order);
    },
    async checkReadiness(): Promise<void> {
      await (await resolve()).checkReadiness();
    },
    async close(): Promise<void> {
      await resolved?.close();
    },
  };
}
