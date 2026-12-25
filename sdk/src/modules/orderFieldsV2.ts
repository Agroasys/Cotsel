/** SPDX-License-Identifier: Apache-2.0 */
import { getAddress, isHexString, ZeroAddress, ZeroHash } from 'ethers';

// Field readers for order instructions. They accept one canonical form of each value.

export const UINT64 = (1n << 64n) - 1n;
export const UINT256 = (1n << 256n) - 1n;

export const invalid = (what: string): never => {
  throw new Error(`The order instruction has an invalid ${what}`);
};

export function record(
  value: unknown,
  keys: readonly string[],
  what: string,
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(what);
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key)))
    return invalid(what);
  return row;
}

export function word(value: unknown, what: string, zeroAllowed = false): string {
  if (!isHexString(value, 32)) return invalid(what);
  const canonical = value.toLowerCase();
  return canonical === ZeroHash && !zeroAllowed ? invalid(what) : canonical;
}

export function uint(value: unknown, max: bigint, what: string): string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(value) || BigInt(value) > max)
    return invalid(what);
  return value;
}

export function address(value: unknown, what: string): string {
  try {
    const canonical = getAddress(value as string);
    if (canonical !== ZeroAddress) return canonical.toLowerCase();
  } catch {
    // Reported below with the field name.
  }
  return invalid(what);
}
