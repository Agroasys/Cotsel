/** SPDX-License-Identifier: Apache-2.0 */
import {
  AgroasysEscrow__factory,
  OrderEscrowCodeMismatchError,
  OrderEscrowV2__factory,
  requireReviewedOrderEscrowCode,
} from '@agroasys/sdk';
import { getAddress, isAddress, isError, type Interface, type Provider } from 'ethers';
import type { GatewayConfig } from '../config/gatewayConfig';
import { GatewayError } from '../errors';

const escrowAbi = AgroasysEscrow__factory.createInterface();
const orderEscrowAbi: Interface = OrderEscrowV2__factory.createInterface();

type ChainReader = Pick<Provider, 'call' | 'getCode'>;

/**
 * The escrow that holds the fees of a batch. Both versions share `claimTreasuryExact`, its replay guard and the
 * recovery registry. Version 2 names its roles in another contract, and nothing is prepared for code that nobody
 * reviewed.
 */
export type TreasurySweepRail = { escrowAddress: string } & (
  { protocol: 'escrow_v1' } | { protocol: 'order_v2'; codehash: string }
);

/** Older escrows lack some getters. Providers report that empty revert in several forms. */
export const isMissingGetter = (error: unknown): boolean =>
  isError(error, 'CALL_EXCEPTION') &&
  (error.data === null || error.data === undefined || error.data === '0x');

/** A contract that answers with a revert or with nothing refuses. A node that does not answer says nothing about it. */
export function chainReadFailure(error: unknown, refusal: string): GatewayError {
  if (error instanceof GatewayError) return error;
  return isError(error, 'CALL_EXCEPTION') || isError(error, 'BAD_DATA')
    ? new GatewayError(409, 'CONFLICT', refusal)
    : new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'The settlement chain could not be read. Nothing was prepared; try again',
      );
}

export function configuredSweepRails(config: GatewayConfig): TreasurySweepRail[] {
  const { escrowAddress, orderEscrowV2Address, orderEscrowV2Codehash } = config;
  return [
    ...(isAddress(escrowAddress)
      ? [{ protocol: 'escrow_v1' as const, escrowAddress: getAddress(escrowAddress) }]
      : []),
    ...(orderEscrowV2Address && orderEscrowV2Codehash
      ? [
          {
            protocol: 'order_v2' as const,
            escrowAddress: getAddress(orderEscrowV2Address),
            codehash: orderEscrowV2Codehash,
          },
        ]
      : []),
  ];
}

export function findSweepRail(
  config: GatewayConfig,
  escrowAddress: unknown,
): TreasurySweepRail | undefined {
  if (typeof escrowAddress !== 'string' || !isAddress(escrowAddress)) return undefined;
  const wanted = getAddress(escrowAddress);
  return configuredSweepRails(config).find((rail) => rail.escrowAddress === wanted);
}

export async function requireRailCode(
  provider: Pick<ChainReader, 'getCode'>,
  rail: TreasurySweepRail,
  blockNumber: number,
): Promise<void> {
  if (rail.protocol !== 'order_v2') return;
  try {
    await requireReviewedOrderEscrowCode(provider, rail, blockNumber);
  } catch (error) {
    throw error instanceof OrderEscrowCodeMismatchError
      ? new GatewayError(409, 'CONFLICT', error.message)
      : new GatewayError(
          503,
          'UPSTREAM_UNAVAILABLE',
          'The code of the order escrow could not be verified',
        );
  }
}

/** What the escrow itself says about one batch at one block. */
export async function readSweepRail(
  provider: ChainReader,
  rail: TreasurySweepRail,
  batchReference: string,
  blockNumber: number,
): Promise<{ executed: boolean; token: string; treasury: string; receiver: string }> {
  const read = async (to: string, abi: Interface, method: string, args: unknown[] = []) => {
    const result = await provider.call({
      to,
      data: abi.encodeFunctionData(method, args),
      blockTag: blockNumber,
    });
    return abi.decodeFunctionResult(method, result)[0];
  };
  const { escrowAddress } = rail;
  const isOrderV2 = rail.protocol === 'order_v2';
  const roles = isOrderV2
    ? await read(escrowAddress, orderEscrowAbi, 'governanceSource')
    : escrowAddress;
  const [executed, token, treasury, receiver] = await Promise.all([
    read(escrowAddress, escrowAbi, 'treasurySweepExecuted', [batchReference]),
    isOrderV2
      ? read(escrowAddress, orderEscrowAbi, 'asset')
      : read(escrowAddress, escrowAbi, 'usdcToken'),
    read(roles, escrowAbi, 'treasuryAddress'),
    read(escrowAddress, escrowAbi, 'treasuryPayoutAddress'),
  ]);
  return {
    executed,
    token: getAddress(token),
    treasury: getAddress(treasury),
    receiver: getAddress(receiver),
  };
}

/**
 * The claims pause stops a withdrawal in the contract. The global pause of version 2 does not: it stops payments of
 * orders only. The Gateway refuses it all the same until the owner decides otherwise. That is a rule of this service.
 * The Treasury key can still call the contract.
 */
export async function requireOrderV2Unpaused(
  provider: Pick<ChainReader, 'call'>,
  rail: TreasurySweepRail,
  blockNumber: number,
): Promise<void> {
  if (rail.protocol !== 'order_v2') return;
  const read = async (method: 'claimsPaused' | 'globallyPaused') =>
    orderEscrowAbi.decodeFunctionResult(
      method,
      await provider.call({
        to: rail.escrowAddress,
        data: orderEscrowAbi.encodeFunctionData(method),
        blockTag: blockNumber,
      }),
    )[0] as boolean;
  const [claimsPaused, globallyPaused] = await Promise.all([
    read('claimsPaused'),
    read('globallyPaused'),
  ]);
  if (claimsPaused)
    throw new GatewayError(409, 'CONFLICT', 'Fee withdrawals are paused on the order escrow', {
      reason: 'ORDER_V2_CLAIMS_PAUSED',
    });
  if (globallyPaused)
    throw new GatewayError(
      409,
      'CONFLICT',
      'The order escrow is globally paused, so the Gateway prepares no fee withdrawal',
      { reason: 'ORDER_V2_GLOBALLY_PAUSED' },
    );
}
