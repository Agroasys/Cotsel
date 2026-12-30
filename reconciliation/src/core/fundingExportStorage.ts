/** SPDX-License-Identifier: Apache-2.0 */
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';

/** About 60,000 orders. A larger file is not read into memory. */
const MAX_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

/** The newest export of one escrow and the version under which the storage keeps it. */
export async function readFundingExport(
  storage: Pick<S3Client, 'send'>,
  bucket: string,
  { chainId, escrowAddress }: { chainId: number; escrowAddress: string },
): Promise<{ body: string; version: string }> {
  const { Body, ContentLength, VersionId } = await storage.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: `order-v2-funding/${chainId}/${escrowAddress}.json`,
    }),
    { abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  if (!VersionId) throw new Error('The storage of the funding export keeps no versions');
  if (!Body || ContentLength === undefined || ContentLength > MAX_BYTES)
    throw new Error('The funding export is empty or too large');
  return { body: await Body.transformToString('utf-8'), version: VersionId };
}
