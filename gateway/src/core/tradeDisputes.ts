/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';
import type { IndexerGraphqlClient } from './indexerGraphqlClient';

const MAX_PROPOSALS = 50;
const MAX_EVENTS = 50;
const ACTIONS = {
  DisputeSolutionProposed: 'proposed',
  DisputeApproved: 'approved',
  DisputeFinalized: 'finalized',
  DisputeProposalExpiredCancelled: 'cancelled',
} as const;

export const tradeDisputesQuery = `
  query DashboardTradeDisputes($tradeId: String!) {
    trades(where: { tradeId_eq: $tradeId }, limit: 1) {
      tradeId
      disputes(orderBy: createdAt_DESC, limit: ${MAX_PROPOSALS + 1}) {
        proposalId
        disputeStatus
        approvalCount
        executed
        cancelled
        createdAt
        expiresAt
        proposer
        events(orderBy: [blockNumber_ASC, transactionIndex_ASC, logIndex_ASC], limit: ${MAX_EVENTS + 1}) {
          eventName
          timestamp
          txHash
          proposer
          approver
          requiredApprovals
          cancelledBy
        }
      }
    }
    systemEvents(
      where: { eventName_eq: "GovernanceEpochAdvanced" }
      orderBy: timestamp_DESC
      limit: 1
    ) {
      timestamp
    }
    overviewSnapshotById(id: "singleton") {
      lastIndexedAt
    }
  }
`;

interface DisputeEventRow {
  eventName: string;
  timestamp: string;
  txHash: string;
  proposer: string | null;
  approver: string | null;
  requiredApprovals: number | null;
  cancelledBy: string | null;
}
interface DisputeRow {
  proposalId: string;
  disputeStatus: 'REFUND' | 'RESOLVE';
  approvalCount: number;
  executed: boolean;
  cancelled: boolean;
  createdAt: string;
  expiresAt: string | null;
  proposer: string;
  events: DisputeEventRow[];
}

export interface TradeDisputeProposal {
  proposalId: string;
  resolution: 'refund_buyer' | 'release_supplier';
  /** The contract refuses a superseded proposal: the administrators have changed since. */
  state: 'awaiting_approvals' | 'executed' | 'expired' | 'cancelled' | 'superseded';
  approvalCount: number;
  /** Null until an approval event records the threshold. */
  requiredApprovals: number | null;
  proposer: string;
  createdAt: string;
  expiresAt: string | null;
  events: Array<{
    action: (typeof ACTIONS)[keyof typeof ACTIONS];
    actor: string | null;
    at: string;
    txHash: string;
  }>;
}
export interface TradeDisputes {
  tradeId: string;
  proposals: TradeDisputeProposal[];
  /** False when the indexer holds more records than this read returns. */
  complete: boolean;
  /** When the indexer last read the chain. Later proposals are not included. */
  sourceFreshAt: string;
}
export interface TradeDisputeReader {
  read(tradeId: string): Promise<TradeDisputes | null>;
}

function proposalState(
  row: DisputeRow,
  now: number,
  governanceChangedAt: number,
): TradeDisputeProposal['state'] {
  if (row.executed) return 'executed';
  if (row.cancelled) return 'cancelled';
  if (row.expiresAt && Date.parse(row.expiresAt) < now) return 'expired';
  return Date.parse(row.createdAt) < governanceChangedAt ? 'superseded' : 'awaiting_approvals';
}

function mapProposal(
  row: DisputeRow,
  now: number,
  governanceChangedAt: number,
): TradeDisputeProposal {
  if (!['REFUND', 'RESOLVE'].includes(row.disputeStatus) || !Number.isInteger(row.approvalCount)) {
    throw new Error('Invalid dispute proposal');
  }
  return {
    proposalId: row.proposalId,
    resolution: row.disputeStatus === 'REFUND' ? 'refund_buyer' : 'release_supplier',
    state: proposalState(row, now, governanceChangedAt),
    approvalCount: row.approvalCount,
    requiredApprovals:
      row.events
        .map((event) => event.requiredApprovals)
        .filter((threshold) => threshold !== null)
        .pop() ?? null,
    proposer: row.proposer,
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    events: row.events.slice(0, MAX_EVENTS).map((event) => {
      const action = ACTIONS[event.eventName as keyof typeof ACTIONS];
      if (!action) throw new Error('Unknown dispute event');
      return {
        action,
        actor: event.approver ?? event.cancelledBy ?? event.proposer,
        at: new Date(event.timestamp).toISOString(),
        txHash: event.txHash,
      };
    }),
  };
}

/** On-chain dispute proposals. Agroasys owns the commercial case, so none of it appears here. */
export class TradeDisputeService implements TradeDisputeReader {
  constructor(private readonly indexer: Pick<IndexerGraphqlClient, 'query'>) {}

  async read(tradeId: string): Promise<TradeDisputes | null> {
    const response = await this.indexer.query<{
      trades: Array<{ tradeId: string; disputes: DisputeRow[] }>;
      systemEvents: Array<{ timestamp: string }>;
      overviewSnapshotById: { lastIndexedAt: string };
    }>('DashboardTradeDisputes', tradeDisputesQuery, { tradeId });
    try {
      const { trades, systemEvents, overviewSnapshotById } = response.data!;
      if (!trades.length) return null;
      const rows = trades[0].disputes;
      const now = Date.now();
      const governanceChangedAt = systemEvents.length
        ? new Date(systemEvents[0].timestamp).getTime()
        : 0;
      return {
        tradeId: trades[0].tradeId,
        proposals: rows
          .slice(0, MAX_PROPOSALS)
          .map((row) => mapProposal(row, now, governanceChangedAt)),
        complete:
          rows.length <= MAX_PROPOSALS && rows.every((row) => row.events.length <= MAX_EVENTS),
        sourceFreshAt: new Date(overviewSnapshotById.lastIndexedAt).toISOString(),
      };
    } catch {
      throw new GatewayError(
        502,
        'UPSTREAM_UNAVAILABLE',
        'Indexer returned an invalid dispute record',
      );
    }
  }
}
