/** SPDX-License-Identifier: Apache-2.0 */
import type {
  OperationsVersionsReader,
  ServiceVersionObservation,
} from './operationsServiceVersions';
import type { GatewayConfig } from '../config/env';
import { GatewayError } from '../errors';

interface DiagnosticQueryReader {
  query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
type Config = Pick<
  GatewayConfig,
  | 'indexerCoverageUrl'
  | 'indexerRequestTimeoutMs'
  | 'chainId'
  | 'escrowAddress'
  | 'commitSha'
  | 'buildTime'
>;
export interface IndexerDiagnostic {
  state: 'ready' | 'unavailable' | 'degraded';
  source: 'indexer_probe';
  checkedAt: string;
  observedAt: string | null;
  checkpoint: {
    chainId: string;
    escrowAddress: string;
    blockNumber: string;
    blockHash: string;
  } | null;
  checks: Array<{ name: string; ready: boolean }>;
  reason: string | null;
}
export interface RelayerAttemptsQuery {
  limit: number;
  offset: number;
  handoffId?: string;
}
export interface OperationsDiagnosticsReader {
  getDiagnostics(): Promise<OperationsDiagnosticsSnapshot>;
  listRelayerAttempts(input: RelayerAttemptsQuery): Promise<RelayerAttemptsSnapshot>;
}
export interface OperationsDiagnosticsSnapshot {
  generatedAt: string;
  services: ServiceVersionObservation[];
  indexer: IndexerDiagnostic;
  runbooks: Array<{ id: string; title: string; path: string }>;
}
export interface RelayerAttemptsSnapshot {
  source: 'settlement_execution_events';
  queriedAt: string;
  items: Array<{
    eventId: string;
    handoffId: string;
    tradeId: string;
    eventType: string;
    transactionHash: string | null;
    requestId: string;
    createdAt: string;
  }>;
  pagination: { limit: number; offset: number; hasMore: boolean };
}
const CHECK_NAMES = [
  'startup-preflight',
  'chain-rpc',
  'quarantine',
  'checkpoint-freshness',
  'checkpoint-on-chain',
];
const RUNBOOKS = [
  {
    id: 'first-response',
    title: 'First 15 minutes',
    path: 'docs/incidents/first-15-minutes-checklist.md',
  },
  {
    id: 'indexer-quarantine',
    title: 'Indexer poison-log recovery',
    path: 'docs/runbooks/indexer-poison-log-recovery.md',
  },
  {
    id: 'canonical-chain',
    title: 'Canonical-chain evidence',
    path: 'docs/runbooks/treasury-canonical-chain-evidence.md',
  },
];
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid owner contract');
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('Invalid owner field');
  return value;
}

/** Read-only diagnostics. No signer, RPC, private URL or arbitrary metadata leaves this boundary. */
export class OperationsDiagnosticsService implements OperationsDiagnosticsReader {
  constructor(
    private readonly config: Config,
    private readonly version: string,
    private readonly database: DiagnosticQueryReader,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => Date = () => new Date(),
    private readonly versions?: OperationsVersionsReader,
  ) {}

  async getDiagnostics(): Promise<OperationsDiagnosticsSnapshot> {
    return {
      generatedAt: this.now().toISOString(),
      services: [
        {
          key: 'gateway',
          version: {
            version: this.version,
            commitSha: this.config.commitSha,
            buildTime: this.config.buildTime,
          },
          versionState: 'available',
        },
        ...(this.versions
          ? await this.versions.read()
          : [
              'oracle',
              'indexer',
              'reconciliation',
              'treasury',
              'ricardian',
              'auth',
              'relayer',
              'notifications',
            ].map((key) => ({
              key,
              version: null,
              versionState: 'unavailable' as const,
              reason:
                key === 'notifications' ? ('not_applicable' as const) : ('not_configured' as const),
            }))),
      ],
      indexer: await this.readIndexer(),
      runbooks: RUNBOOKS.map((runbook) => ({ ...runbook })),
    };
  }

  async listRelayerAttempts(input: RelayerAttemptsQuery): Promise<RelayerAttemptsSnapshot> {
    const values: unknown[] = [input.limit + 1, input.offset];
    const handoffClause = input.handoffId ? 'AND e.handoff_id = $3' : '';
    if (input.handoffId) values.push(input.handoffId);
    const result = await this.database
      .query(
        `SELECT e.event_id AS "eventId", e.handoff_id AS "handoffId", h.trade_id AS "tradeId",
         e.event_type AS "eventType", e.tx_hash AS "transactionHash", e.request_id AS "requestId",
         e.created_at AT TIME ZONE 'UTC' AS "createdAt"
       FROM settlement_execution_events e
       JOIN settlement_handoffs h ON h.handoff_id = e.handoff_id
       WHERE left(e.provider_status, 8) = 'gasless_' ${handoffClause}
       ORDER BY e.created_at DESC, e.event_id DESC LIMIT $1 OFFSET $2`,
        values,
      )
      .catch(() => {
        throw new GatewayError(
          503,
          'UPSTREAM_UNAVAILABLE',
          'Relayer execution history is unavailable',
        );
      });
    return {
      source: 'settlement_execution_events',
      queriedAt: this.now().toISOString(),
      items: result.rows.slice(0, input.limit).map((row) => ({
        eventId: text(row.eventId),
        handoffId: text(row.handoffId),
        tradeId: text(row.tradeId),
        eventType: text(row.eventType),
        transactionHash: row.transactionHash === null ? null : text(row.transactionHash),
        requestId: text(row.requestId),
        createdAt:
          row.createdAt instanceof Date ? row.createdAt.toISOString() : text(row.createdAt),
      })),
      pagination: {
        limit: input.limit,
        offset: input.offset,
        hasMore: result.rows.length > input.limit,
      },
    };
  }

  private async readOwner(url: string): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const response = await this.fetcher(url, {
            signal: controller.signal,
            redirect: 'error',
            headers: { accept: 'application/json' },
          });
          if (response.status !== 200 && response.status !== 503)
            throw new Error('Owner unavailable');
          const body = object(await response.json());
          if (
            body.service !== 'indexer' ||
            typeof body.ready !== 'boolean' ||
            (response.status === 503 && body.ready)
          )
            throw new Error('Invalid owner response');
          return body;
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('Owner timeout'));
          }, this.config.indexerRequestTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readIndexer(): Promise<IndexerDiagnostic> {
    const unavailable: IndexerDiagnostic = {
      state: 'unavailable',
      source: 'indexer_probe',
      checkedAt: this.now().toISOString(),
      observedAt: null,
      checkpoint: null,
      checks: [],
      reason: 'not_configured',
    };
    if (!this.config.indexerCoverageUrl) return unavailable;
    try {
      const coverageUrl = new URL(this.config.indexerCoverageUrl);
      const readyUrl = new URL(coverageUrl);
      readyUrl.pathname = readyUrl.pathname.replace(/\/coverage\/?$/, '/ready');
      // Never forward coverage query strings to another owner route.
      readyUrl.search = '';
      if (readyUrl.pathname === coverageUrl.pathname) throw new Error('Invalid coverage URL');
      const [ready, coverage] = await Promise.all([
        this.readOwner(readyUrl.toString()),
        this.readOwner(coverageUrl.toString()),
      ]);
      if (!Array.isArray(ready.dependencies)) throw new Error('Missing checks');
      const dependencies = ready.dependencies.map(object);
      const checks = CHECK_NAMES.map((name) => {
        const matches = dependencies.filter((item) => item.name === name);
        if (
          matches.length !== 1 ||
          matches[0].required !== true ||
          !['ok', 'unavailable'].includes(String(matches[0].status))
        )
          throw new Error('Invalid checks');
        return { name, ready: matches[0].status === 'ok' };
      });
      if (!ready.ready || checks.some((check) => !check.ready))
        return { ...unavailable, state: 'degraded', checks, reason: 'readiness_failed' };
      if (!coverage.ready) return { ...unavailable, checks, reason: 'coverage_unavailable' };
      const row = object(coverage.checkpoint);
      const checkpoint = {
        chainId: text(row.chainId),
        escrowAddress: text(row.escrowAddress),
        blockNumber: text(row.blockNumber),
        blockHash: text(row.blockHash),
      };
      if (
        checkpoint.chainId !== String(this.config.chainId) ||
        checkpoint.escrowAddress.toLowerCase() !== this.config.escrowAddress.toLowerCase() ||
        !/^\d+$/.test(checkpoint.blockNumber) ||
        !/^0x[0-9a-f]{64}$/i.test(checkpoint.blockHash)
      )
        throw new Error('Invalid checkpoint context');
      const observedAt = text(coverage.observedAt);
      if (!/^\d{4}-\d{2}-\d{2}T/.test(observedAt) || !Number.isFinite(Date.parse(observedAt)))
        throw new Error('Missing observation time');
      return { ...unavailable, state: 'ready', checks, checkpoint, observedAt, reason: null };
    } catch {
      return { ...unavailable, reason: 'owner_unavailable' };
    }
  }
}
