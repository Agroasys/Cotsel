/** SPDX-License-Identifier: Apache-2.0 */

type FieldCheck = (value: unknown) => boolean;
export type OwnerRow = Record<string, string | number | null>;

export const text: FieldCheck = (value) => typeof value === 'string' && value.length > 0;
export const count: FieldCheck = (value) => Number.isSafeInteger(value) && Number(value) >= 0;
export const time: FieldCheck = (value) =>
  text(value) &&
  /^\d{4}-\d{2}-\d{2}T/.test(String(value)) &&
  !Number.isNaN(Date.parse(String(value)));
export const optional =
  (check: FieldCheck): FieldCheck =>
  (value) =>
    value === null || check(value);
export const oneOf =
  (...allowed: string[]): FieldCheck =>
  (value) =>
    allowed.includes(String(value));

/** Keeps only the listed fields, so nothing an owner adds later can pass through unreviewed. */
export function pick(value: unknown, fields: Record<string, FieldCheck>): OwnerRow {
  const row = (value ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(fields).map(([name, valid]) => {
      if (!valid(row[name])) throw new Error(`Invalid owner field ${name}`);
      return [name, row[name] as string | number | null];
    }),
  );
}
