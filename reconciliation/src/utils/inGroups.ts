/** SPDX-License-Identifier: Apache-2.0 */

/** Works on `size` items at a time and keeps their order. `before` runs ahead of each group and can stop the rest. */
export async function inGroups<Item, Result>(
  items: readonly Item[],
  size: number,
  work: (item: Item) => Promise<Result>,
  before: () => void = () => {},
): Promise<Result[]> {
  const results: Result[] = [];
  for (let from = 0; from < items.length; from += size) {
    before();
    results.push(...(await Promise.all(items.slice(from, from + size).map(work))));
  }
  return results;
}
