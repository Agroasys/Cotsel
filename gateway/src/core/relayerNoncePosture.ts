/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';
import {
  createRpcObserver,
  rpcEndpoints,
  rpcQuantity,
  type RpcObservationConfig,
  type RpcObserver,
} from './rpcObservation';

interface NonceQueryReader {
  query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

const MAXIMUM_SIGNERS = 5;
const MAXIMUM_BLOCKERS = 20;

export interface NonceBlocker {
  nonce: string;
  reservationStatus: 'reserved' | 'signing' | 'signed';
  outcomeStatus: string | null;
  failureCode: string | null;
  resourceType: string;
  resourceId: string;
  operation: string;
  requestId: string;
  transactionHash: string | null;
  reservedAt: string;
}

export interface SignerNoncePosture {
  signerAddress: string;
  /** Next nonce the chain will accept, and the same count including the provider's mempool. */
  chainNonce: string | null;
  pendingNonce: string | null;
  highestReservedNonce: string;
  /** The nonce the chain waits for, when no reservation holds it but later ones exist. */
  missingNonce: string | null;
  unresolved: number;
  /** Oldest nonce first. */
  blockers: NonceBlocker[];
}

export interface RelayerNoncePosture {
  source: 'gasless_nonce_reservations';
  queriedAt: string;
  /** Most recently used first. */
  signers: SignerNoncePosture[];
  /** False when more signers hold reservations than this read returns. */
  complete: boolean;
}

export interface RelayerNonceReader {
  getNoncePosture(): Promise<RelayerNoncePosture>;
}

// A reverted or replaced transaction still consumed its nonce, so it no longer blocks later ones.
const UNRESOLVED = `(o.outcome_status IS NULL OR o.outcome_status NOT IN ('confirmed','reverted','replaced'))`;

/** Evidence only. It never signs, cancels, replaces or funds anything. */
export class RelayerNoncePostureService implements RelayerNonceReader {
  private readonly observe: RpcObserver;

  constructor(
    private readonly config: RpcObservationConfig,
    private readonly database: NonceQueryReader,
    observe?: RpcObserver,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.observe = observe ?? createRpcObserver(Math.min(config.rpcReadTimeoutMs, 5000));
  }

  async getNoncePosture(): Promise<RelayerNoncePosture> {
    const signers = await this.rows(
      `SELECT n.signer_address AS signer, max(n.transaction_nonce)::text AS highest,
         count(*) FILTER (WHERE ${UNRESOLVED})::int AS unresolved
       FROM gasless_nonce_reservations n
       LEFT JOIN gasless_transaction_outcomes o ON o.transaction_hash = n.signed_transaction_hash
       WHERE n.chain_id = $1
       GROUP BY n.signer_address ORDER BY max(n.updated_at) DESC LIMIT $2`,
      [this.config.chainId, MAXIMUM_SIGNERS + 1],
    );
    return {
      source: 'gasless_nonce_reservations',
      queriedAt: this.now().toISOString(),
      signers: await Promise.all(
        signers.slice(0, MAXIMUM_SIGNERS).map((row) => this.signerPosture(row)),
      ),
      complete: signers.length <= MAXIMUM_SIGNERS,
    };
  }

  private async signerPosture(row: Record<string, unknown>): Promise<SignerNoncePosture> {
    const signerAddress = String(row.signer);
    const [blockers, chainNonce, pendingNonce] = await Promise.all([
      this.blockers(signerAddress),
      this.transactionCount(signerAddress, 'latest'),
      this.transactionCount(signerAddress, 'pending'),
    ]);
    return {
      signerAddress,
      chainNonce: chainNonce?.toString() ?? null,
      pendingNonce: pendingNonce?.toString() ?? null,
      highestReservedNonce: String(row.highest),
      missingNonce: await this.missingNonce(signerAddress, chainNonce, String(row.highest)),
      unresolved: Number(row.unresolved),
      blockers,
    };
  }

  private async blockers(signerAddress: string): Promise<NonceBlocker[]> {
    const rows = await this.rows(
      `SELECT n.transaction_nonce::text AS nonce, n.reservation_status AS "reservationStatus",
         o.outcome_status AS "outcomeStatus", o.failure_code AS "failureCode",
         n.resource_type AS "resourceType", n.resource_id AS "resourceId", n.operation,
         n.application_request_id AS "requestId", n.signed_transaction_hash AS "transactionHash",
         n.created_at AS "reservedAt"
       FROM gasless_nonce_reservations n
       LEFT JOIN gasless_transaction_outcomes o ON o.transaction_hash = n.signed_transaction_hash
       WHERE n.chain_id = $1 AND n.signer_address = $2 AND ${UNRESOLVED}
       ORDER BY n.transaction_nonce LIMIT $3`,
      [this.config.chainId, signerAddress, MAXIMUM_BLOCKERS],
    );
    return rows.map((row) => ({
      ...(row as unknown as NonceBlocker),
      reservedAt: (row.reservedAt as Date).toISOString(),
    }));
  }

  private async missingNonce(
    signerAddress: string,
    chainNonce: bigint | null,
    highest: string,
  ): Promise<string | null> {
    if (chainNonce === null || BigInt(highest) <= chainNonce) return null;
    const held = await this.rows(
      `SELECT 1 FROM gasless_nonce_reservations
       WHERE chain_id = $1 AND signer_address = $2 AND transaction_nonce = $3`,
      [this.config.chainId, signerAddress, chainNonce.toString()],
    );
    return held.length ? null : chainNonce.toString();
  }

  /** The first configured provider that answers, or null. */
  private async transactionCount(
    signerAddress: string,
    tag: 'latest' | 'pending',
  ): Promise<bigint | null> {
    for (const { url } of rpcEndpoints(this.config)) {
      try {
        const chainId = rpcQuantity(await this.observe(url, 'eth_chainId', []));
        if (chainId !== BigInt(this.config.chainId)) continue;
        return rpcQuantity(
          await this.observe(url, 'eth_getTransactionCount', [signerAddress, tag]),
        );
      } catch {
        continue;
      }
    }
    return null;
  }

  private async rows(sql: string, values: unknown[]): Promise<Record<string, unknown>[]> {
    try {
      return (await this.database.query(sql, values)).rows;
    } catch {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'Relayer nonce reservations are unavailable',
      );
    }
  }
}
