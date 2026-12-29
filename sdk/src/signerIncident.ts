/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * What two independent nodes say about an order transaction that a signer may have signed, when the service has no
 * clear answer. It only reads. It never signs, sends or changes anything, and what it cannot prove it calls unclear.
 */
import type { JsonRpcProvider, TransactionReceipt } from 'ethers';
import { AgroasysEscrow__factory } from './types/typechain-types/factories/src/AgroasysEscrow.sol/AgroasysEscrow__factory';
import { OrderEscrowV2__factory } from './types/typechain-types/factories/src/OrderEscrowV2.sol/OrderEscrowV2__factory';
import { findNonceUser } from './nonceUser';

const WITNESS_TIMEOUT_MS = 20_000;

export interface SignerAttempt {
  chainId: number;
  escrowAddress: string;
  orderKey: string;
  role: 'oracle' | 'relayer';
  signerAddress: string;
  nonce: number | null;
  /** The hash that the service stored, if its signer answered. */
  transactionHash: string | null;
  /** The exact call of the instruction, which recognizes it when there is no hash. It can hold a signature. */
  callData: string;
}

interface Execution {
  transactionHash: string;
  blockNumber: number;
  blockHash: string;
  succeeded: boolean;
}

/** What one node shows at a final block. */
interface Observation {
  nonceUsed: boolean | null;
  /** The final transaction of the signer with this nonce, or with the stored hash. */
  execution: (Execution & { isThisInstruction: boolean }) | null;
  signerAuthorized: boolean;
  order: { phase: string; remaining: string; disputeEvidence: string; openCorrections: string };
}

export type SignerIncidentFinding =
  | 'ORIGINAL_SUCCEEDED'
  | 'ORIGINAL_REVERTED'
  | 'NONCE_USED_BY_ANOTHER'
  | 'SIGNER_REMOVED'
  | 'NOT_CLEAR';

export interface SignerIncidentEvidence {
  finding: SignerIncidentFinding;
  /** What a person can propose now. Nothing in the services acts on it. */
  proposal: string;
  /** Whether the original transaction can still change something. `null` when that is not known. */
  originalCanRun: boolean | null;
  /** Why the result is not clear. */
  missing: string | null;
  finalBlock: { number: number; hash: string } | null;
  observation: Observation | null;
}

const WAIT_FOR_FINALITY =
  'Wait until the transaction is final. That is normal after a new transaction.';
const PROPOSALS: Record<SignerIncidentFinding, string> = {
  ORIGINAL_SUCCEEDED:
    'Reconcile the original transaction. Do not send another one. If the service does not record it, close the record through the approved recovery.',
  ORIGINAL_REVERTED:
    'The original changed nothing and cannot run again. If the service does not record that, close the record through the approved recovery.',
  NONCE_USED_BY_ANOTHER:
    'The original cannot run any more. Explain the other transaction first: if no service of this system sent it, treat the key as compromised.',
  SIGNER_REMOVED:
    'The escrow refuses the original while this signer stays removed. Never authorize this signer again. Close the record through the approved recovery.',
  NOT_CLEAR:
    'Keep the reservation and wait. If it stays unclear, start the exceptional recovery. Time alone proves nothing.',
};

export type SignerIncidentWitness = Pick<
  JsonRpcProvider,
  | 'getNetwork'
  | 'getBlock'
  | 'getTransactionCount'
  | 'getTransactionReceipt'
  | 'getTransaction'
  | 'call'
>;

export async function investigateSignerAttempt(
  witnesses: readonly SignerIncidentWitness[],
  attempt: SignerAttempt,
): Promise<SignerIncidentEvidence> {
  const unclear = (missing: string, known: Partial<SignerIncidentEvidence> = {}) => ({
    finding: 'NOT_CLEAR' as const,
    proposal: PROPOSALS.NOT_CLEAR,
    originalCanRun: null,
    missing,
    finalBlock: null,
    observation: null,
    ...known,
  });
  if (witnesses.length !== 2) return unclear('Two independent nodes are needed');

  let finalBlock: { number: number; hash: string };
  let observation: Observation;
  try {
    const heads = await askAll(witnesses, async (witness) => {
      const [network, head] = await Promise.all([
        witness.getNetwork(),
        witness.getBlock('finalized'),
      ]);
      if (network.chainId !== BigInt(attempt.chainId) || !head) throw new Error('unusable node');
      return head.number;
    });
    // The nodes are compared at one block that both call final.
    const at = Math.min(...heads);
    const [first, second] = await askAll(witnesses, async (witness) => ({
      hash: (await witness.getBlock(at))?.hash,
      observation: await observe(witness, attempt, at),
    }));
    if (!first?.hash || JSON.stringify(first) !== JSON.stringify(second))
      return unclear('The two nodes do not agree');
    finalBlock = { number: at, hash: first.hash };
    observation = first.observation;
  } catch {
    // The error can contain the address of the node with its key.
    return unclear('A node did not answer completely');
  }

  const known = { finalBlock, observation };
  const { execution, nonceUsed, signerAuthorized } = observation;
  if (execution) {
    const finding = !execution.isThisInstruction
      ? 'NONCE_USED_BY_ANOTHER'
      : execution.succeeded
        ? 'ORIGINAL_SUCCEEDED'
        : 'ORIGINAL_REVERTED';
    return {
      finding,
      proposal: PROPOSALS[finding],
      originalCanRun: false,
      missing: null,
      ...known,
    };
  }
  // Without the nonce, the original may have run before the signer was removed.
  if (nonceUsed === null) return unclear('The nonce of the original is not recorded', known);
  if (nonceUsed) return unclear('The nonce is used, but the nodes do not show by what', known);
  if (!signerAuthorized)
    return {
      finding: 'SIGNER_REMOVED',
      proposal: PROPOSALS.SIGNER_REMOVED,
      originalCanRun: false,
      missing: null,
      ...known,
    };
  if (attempt.transactionHash && (await isMined(witnesses, attempt.transactionHash)))
    return unclear('The original is mined, but not final', {
      ...known,
      proposal: WAIT_FOR_FINALITY,
      originalCanRun: true,
    });
  return unclear(
    attempt.transactionHash
      ? 'The original is signed and not final. It can still run'
      : 'The original may be signed. It can still run',
    { ...known, originalCanRun: true },
  );
}

async function observe(
  witness: SignerIncidentWitness,
  attempt: SignerAttempt,
  at: number,
): Promise<Observation> {
  const { escrowAddress, orderKey, signerAddress: address, nonce, transactionHash } = attempt;
  const blockTag = { blockTag: at };
  const escrow = OrderEscrowV2__factory.connect(escrowAddress, witness as JsonRpcProvider);
  const roles = AgroasysEscrow__factory.connect(
    await escrow.governanceSource(blockTag),
    witness as JsonRpcProvider,
  );
  const [trade, signerAuthorized, used] = await Promise.all([
    escrow.getTrade(orderKey, blockTag),
    attempt.role === 'relayer'
      ? roles.isRelayer(address, blockTag)
      : roles.oracleAddress(blockTag).then((oracle) => sameText(oracle, address)),
    nonce === null ? null : witness.getTransactionCount(address, at).then((count) => count > nonce),
  ]);
  // The stored hash comes first, because the search by nonce needs the older state of the node.
  let receipt = transactionHash ? await finalReceipt(witness, transactionHash, at) : null;
  if (!receipt && used && nonce !== null) {
    const user = await findNonceUser(witness, { address, nonce }, at);
    receipt = user && (await finalReceipt(witness, user.hash, at));
  }
  const transaction = receipt && (await witness.getTransaction(receipt.hash));
  return {
    nonceUsed: used,
    execution:
      receipt && transaction
        ? {
            transactionHash: receipt.hash.toLowerCase(),
            blockNumber: receipt.blockNumber,
            blockHash: receipt.blockHash.toLowerCase(),
            succeeded: receipt.status === 1,
            isThisInstruction:
              sameText(transaction.from, address) &&
              sameText(transaction.to, escrowAddress) &&
              sameText(transaction.data, attempt.callData),
          }
        : null,
    signerAuthorized,
    order: {
      phase: String(trade.phase),
      remaining: String(trade.remaining),
      disputeEvidence: trade.disputeEvidence,
      openCorrections: String(trade.openCorrections),
    },
  };
}

/** A hint for the reader only. One node is enough, because no finding depends on it. */
async function isMined(
  witnesses: readonly SignerIncidentWitness[],
  hash: string,
): Promise<boolean> {
  const receipts = await askAll(witnesses, (witness) => witness.getTransactionReceipt(hash)).catch(
    () => [],
  );
  return receipts.some(Boolean);
}

async function finalReceipt(
  witness: SignerIncidentWitness,
  hash: string,
  at: number,
): Promise<TransactionReceipt | null> {
  const receipt = await witness.getTransactionReceipt(hash);
  if (!receipt || receipt.blockNumber > at) return null;
  const block = await witness.getBlock(receipt.blockNumber);
  if (block?.hash !== receipt.blockHash) throw new Error('not canonical');
  return receipt;
}

const sameText = (left: string | null, right: string) =>
  left?.toLowerCase() === right.toLowerCase();

async function askAll<T>(
  witnesses: readonly SignerIncidentWitness[],
  ask: (witness: SignerIncidentWitness) => Promise<T>,
): Promise<T[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all(witnesses.map(ask)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), WITNESS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
