/** SPDX-License-Identifier: Apache-2.0 */
import {
  getAddress,
  keccak256,
  toUtf8Bytes,
  Transaction,
  type Signer,
  type TransactionLike,
} from 'ethers';
import {
  buildManagedSignerIntentHash,
  orderRelayExpiriesV2,
  type ManagedSignerPolicyContext,
  type OrderRelayRequestV2,
} from '@agroasys/sdk';
import type { GaslessNonceReservationStore } from '../gaslessNonceReservationStore';
import {
  serializeManagedSignerTransaction,
  validateManagedSignerForBroadcast,
  type ManagedSignerValidationRecorder,
} from '../managedSignerIntentValidation';
import {
  ManagedSignerRefusedError,
  type ManagedSignerRequest,
  type ManagedSignerTransport,
} from '../managedSignerTransport';
import type { OrderCommand } from './orderCommandRow';

const SIGNING_WINDOW_SECONDS = 300n;
/** Less time than this is not enough to sign, send and mine a transaction. */
const SHORTEST_SIGNING_WINDOW_SECONDS = 30n;

export type SignableTransaction = TransactionLike<string> & { nonce: number; gasLimit: bigint };
type OrderContext = Extract<ManagedSignerPolicyContext, { kind: 'order_v2' }>;

export interface OrderSigner {
  /**
   * Whether a second transaction can be signed for a nonce that an earlier one did not use. The managed
   * signer never does that, so an earlier transaction must use its nonce itself.
   */
  readonly replacesNonces: boolean;
  address(): Promise<string>;
  sign(
    transaction: SignableTransaction,
    command: OrderCommand,
    inspectionOpenedAt?: string,
  ): Promise<{ hash: string; raw: string }>;
}

/** Nothing was sent to the signer, because another transaction owns the nonce. */
export class OrderNonceTakenError extends Error {
  constructor() {
    super('Another transaction reserved this relayer nonce');
    this.name = 'OrderNonceTakenError';
  }
}

/** The signer said no, or gave no answer, before a nonce was taken. Other orders go on. */
export class OrderNotSignedError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'OrderNotSignedError';
  }
}

function signed(raw: string): { hash: string; raw: string } {
  const { hash } = Transaction.from(raw);
  if (!hash) throw new Error('The relayer signer returned an unsigned transaction');
  return { hash, raw };
}

/** For local work. The configuration refuses a local key in production. */
export function createLocalOrderSigner(signer: Signer): OrderSigner {
  return {
    replacesNonces: true,
    address: () => signer.getAddress(),
    sign: async (transaction) => signed(await signer.signTransaction(transaction)),
  };
}

/** The approved relayer service holds the key, checks the instruction again and signs each nonce once. */
export function createManagedOrderSigner(dependencies: {
  transport: ManagedSignerTransport;
  expectedAddress: string;
  reservations: GaslessNonceReservationStore;
  recordValidation: ManagedSignerValidationRecorder;
  now?: () => number;
}): OrderSigner {
  const { transport, reservations, recordValidation, now = Date.now } = dependencies;
  const expected = getAddress(dependencies.expectedAddress);

  return {
    replacesNonces: false,

    async address() {
      if (getAddress(await transport.getSignerAddress()) !== expected)
        throw new Error('The managed signer uses a different address');
      return expected;
    },

    async sign(transaction, command, inspectionOpenedAt) {
      const { commandId, chainId, attemptToken, instruction } = command;
      const relayed = instruction as OrderRelayRequestV2;
      const time = BigInt(Math.floor(now() / 1000));
      // The relayer signs nothing that can outlive the authorization behind it.
      const signBefore = [time + SIGNING_WINDOW_SECONDS, ...orderRelayExpiriesV2(relayed)].reduce(
        (first, end) => (end < first ? end : first),
      );
      if (signBefore < time + SHORTEST_SIGNING_WINDOW_SECONDS)
        throw new OrderNotSignedError('The authorization of this instruction ends too soon');
      const operation = `order_v2_${command.action}` as ManagedSignerRequest['operation'];
      const serialized = serializeManagedSignerTransaction(transaction);
      const requestId = keccak256(
        toUtf8Bytes(
          JSON.stringify([operation, chainId, commandId, attemptToken, serialized.nonce]),
        ),
      );
      const intent = { requestId, signerAddress: expected, ...serialized };
      const intentHash = buildManagedSignerIntentHash(intent);
      const policyContext: OrderContext = {
        kind: 'order_v2',
        resourceId: commandId,
        signBefore: String(signBefore),
        instruction: relayed,
        ...(inspectionOpenedAt ? { inspectionOpenedAt } : {}),
      };
      const request: ManagedSignerRequest = {
        custodyMode: 'kms',
        operation,
        signerAddress: expected,
        requestId,
        intentHash,
        transaction: serialized,
        policyContext,
      };
      // A refusal after the nonce is taken would block every later transaction of this key.
      if (!transport.checkTransaction) throw new Error('The managed signer cannot check a request');
      await transport.checkTransaction(request).catch((error: unknown) => {
        throw new OrderNotSignedError(
          error instanceof ManagedSignerRefusedError
            ? 'The relayer policy refuses this instruction'
            : 'The managed signer is unavailable',
        );
      });
      const reservation = await reservations
        .reserve({
          chainId,
          signerAddress: expected,
          transactionNonce: serialized.nonce,
          requestId,
          applicationRequestId: commandId,
          resourceType: 'order_v2_command',
          resourceId: commandId,
          operation,
          intentHash,
        })
        .catch(() => {
          throw new OrderNonceTakenError();
        });
      await reservations.beginSigning(reservation);
      const answer = await transport.signTransaction(request);
      const result = signed(
        await validateManagedSignerForBroadcast(
          answer,
          intent,
          { operation, applicationRequestId: commandId, resourceId: commandId },
          recordValidation,
        ),
      );
      await reservations.recordSigned(reservation, result.hash);
      return result;
    },
  };
}
