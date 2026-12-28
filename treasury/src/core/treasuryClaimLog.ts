/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * WP-4 B-08. Re-derives a `TreasuryClaimed` event from the receipt the chain
 * returns, so a sweep batch is matched against what the escrow actually
 * emitted rather than against the indexer's copy of it.
 *
 * A successful receipt at the right height proves only that *some* transaction
 * landed. A stale or poisoned indexer record can name one that carries no claim
 * log, or a different claim, and still copy the amount and receiver the batch
 * expects. The emitter, the event topic and the decoded arguments are what bind
 * the batch to the sweep that moved the fees.
 */
import { Interface } from 'ethers';
import { AgroasysEscrow__factory, EscrowRecoveryRegistry__factory } from '@agroasys/sdk';
import { normalizeLogAddress, type SettlementLog } from './chainCanonicality';

const escrowInterface = AgroasysEscrow__factory.createInterface();
const treasuryClaimedEvent = escrowInterface.getEvent('TreasuryClaimed');
const treasurySweepEvent = escrowInterface.getEvent('TreasurySweepExecuted');
const registryInterface = EscrowRecoveryRegistry__factory.createInterface();
const emergencySweepEvent = registryInterface.getEvent('EmergencyTreasurySweepExecuted');

export const TREASURY_CLAIMED_TOPIC = treasuryClaimedEvent.topicHash.toLowerCase();

export interface TreasuryClaimFields {
  treasuryIdentity: string;
  payoutReceiver: string;
  amountRaw: string;
  triggeredBy: string | null;
}

export type TreasuryClaimLogVerdict =
  | { matched: true; claim: TreasuryClaimFields; exactBatch?: true }
  | { matched: false; detail: string };

/** Decoded with the escrow ABI; anything that is not this event is null. */
export function decodeTreasuryClaimedLog(log: SettlementLog): TreasuryClaimFields | null {
  const topics = (log.topics ?? []).map((topic) => String(topic).trim().toLowerCase());
  if (topics[0] !== TREASURY_CLAIMED_TOPIC) {
    return null;
  }

  try {
    const decoded = escrowInterface.decodeEventLog(
      treasuryClaimedEvent,
      (log.data ?? '0x').trim(),
      topics,
    );
    return {
      treasuryIdentity: String(decoded.treasuryIdentity).toLowerCase(),
      payoutReceiver: String(decoded.payoutReceiver).toLowerCase(),
      amountRaw: BigInt(decoded.amount).toString(),
      triggeredBy: String(decoded.triggeredBy).toLowerCase(),
    };
  } catch {
    return null;
  }
}

function sameAddress(left: string | null, right: string | null): boolean {
  return (left ?? '').trim().toLowerCase() === (right ?? '').trim().toLowerCase();
}

function sameAmount(left: string, right: string): boolean {
  try {
    return BigInt(left) === BigInt(right);
  } catch {
    return false;
  }
}

/** Whether the only token movement of the escrow in this receipt is exactly the given one. */
export function movesExactly(
  logs: ReadonlyArray<SettlementLog>,
  tokenAddress: string,
  expected: { from: string; to: string; amountRaw: string },
): boolean {
  const token = new Interface([
    'event Transfer(address indexed from,address indexed to,uint256 value)',
  ]);
  const transfers = logs
    .filter((log) => normalizeLogAddress(log.address) === normalizeLogAddress(tokenAddress))
    .flatMap((log) => {
      try {
        const parsed = token.parseLog({ topics: [...(log.topics ?? [])], data: log.data ?? '0x' });
        return parsed?.name === 'Transfer' &&
          (sameAddress(String(parsed.args.from), expected.from) ||
            sameAddress(String(parsed.args.to), expected.from))
          ? [parsed]
          : [];
      } catch {
        return [];
      }
    });
  const [transfer] = transfers;
  return (
    transfers.length === 1 &&
    sameAddress(String(transfer.args.from), expected.from) &&
    sameAddress(String(transfer.args.to), expected.to) &&
    sameAmount(String(transfer.args.value), expected.amountRaw) &&
    BigInt(expected.amountRaw) > 0n
  );
}

/**
 * The receipt must carry exactly one `TreasuryClaimed` log from the expected
 * escrow, and its decoded arguments must equal the claim being matched. More
 * than one is refused rather than guessed between.
 */
export function verifyTreasuryClaimLog(params: {
  logs: ReadonlyArray<SettlementLog> | null;
  emitter: string;
  tokenAddress: string;
  treasuryIdentity: string;
  expected: TreasuryClaimFields;
  expectedBatchReference?: string;
  emergencyExecution?: { registry: string; administrator: string };
}): TreasuryClaimLogVerdict {
  if (!params.logs) {
    return {
      matched: false,
      detail: 'Settlement RPC returned the claim receipt without logs',
    };
  }

  const emitter = normalizeLogAddress(params.emitter);
  const claims = params.logs
    .filter((log) => emitter !== null && normalizeLogAddress(log.address) === emitter)
    .map(decodeTreasuryClaimedLog)
    .filter((claim): claim is TreasuryClaimFields => claim !== null);

  if (claims.length !== 1) {
    return {
      matched: false,
      detail: `Claim receipt carries ${claims.length} TreasuryClaimed logs from ${emitter ?? 'an unknown emitter'}, expected exactly one`,
    };
  }

  const [observed] = claims;
  const mismatched = [
    sameAddress(observed.treasuryIdentity, params.expected.treasuryIdentity)
      ? null
      : 'treasuryIdentity',
    sameAddress(observed.payoutReceiver, params.expected.payoutReceiver) ? null : 'payoutReceiver',
    sameAmount(observed.amountRaw, params.expected.amountRaw) ? null : 'amount',
    // An indexer record may omit the trigger; the chain's value is then kept.
    params.expected.triggeredBy === null ||
    sameAddress(observed.triggeredBy, params.expected.triggeredBy)
      ? null
      : 'triggeredBy',
  ].filter((field): field is string => field !== null);

  if (mismatched.length > 0) {
    return {
      matched: false,
      detail: `TreasuryClaimed log on chain differs from the indexed claim in ${mismatched.join(', ')}`,
    };
  }

  if (!sameAddress(observed.treasuryIdentity, params.treasuryIdentity))
    return {
      matched: false,
      detail: 'TreasuryClaimed accounting identity differs from the original escrow treasury',
    };
  if (
    !movesExactly(params.logs, params.tokenAddress, {
      from: params.emitter,
      to: observed.payoutReceiver,
      amountRaw: observed.amountRaw,
    })
  )
    return {
      matched: false,
      detail:
        'Treasury sweep token movement differs from its governed receiver and exact claim amount',
    };
  const exactMarkers = params.logs.filter(
    (log) =>
      normalizeLogAddress(log.address) === emitter &&
      log.topics?.[0]?.toLowerCase() === treasurySweepEvent.topicHash.toLowerCase(),
  );
  if (exactMarkers.length) {
    const [marker] = exactMarkers;
    let expectedSigner = params.treasuryIdentity;
    if (params.emergencyExecution) {
      const { registry, administrator } = params.emergencyExecution;
      const emergencyMarkers = params.logs.filter(
        (log) =>
          sameAddress(normalizeLogAddress(log.address), registry) &&
          log.topics?.[0]?.toLowerCase() === emergencySweepEvent.topicHash.toLowerCase(),
      );
      const [emergencyMarker] = emergencyMarkers;
      let matches = false;
      if (
        emergencyMarkers.length === 1 &&
        emergencyMarker.topics?.length === 3 &&
        emergencyMarker.data === '0x'
      ) {
        try {
          const [reference, signer] = registryInterface.decodeEventLog(
            emergencySweepEvent,
            emergencyMarker.data,
            emergencyMarker.topics,
          );
          matches =
            String(reference).toLowerCase() === params.expectedBatchReference &&
            sameAddress(String(signer), administrator);
        } catch {
          matches = false;
        }
      }
      if (!matches)
        return {
          matched: false,
          detail: 'Missing matching emergency Treasury execution from the recovery registry',
        };
      expectedSigner = registry;
    }
    if (
      exactMarkers.length !== 1 ||
      marker.topics?.length !== 2 ||
      marker.topics[1].toLowerCase() !== params.expectedBatchReference ||
      marker.data !== '0x' ||
      !sameAddress(observed.triggeredBy, expectedSigner)
    ) {
      return {
        matched: false,
        detail: 'Exact sweep receipt differs from the approved batch or Treasury signer',
      };
    }
    return { matched: true, claim: observed, exactBatch: true };
  }
  if (params.emergencyExecution)
    return { matched: false, detail: 'Emergency Treasury execution lacks an exact sweep marker' };
  return { matched: true, claim: observed };
}
