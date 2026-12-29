import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
export const exportKeys = new Map([['application-key', publicKey]]);
export const fundingScope = { chainId: 31337, escrowAddress: `0x${'1'.repeat(40)}` };
export const orderKeyOf = (digit: string) => `0x${digit.repeat(64)}`;
const word = orderKeyOf;

export const fundingRecord = (orderKey: string, changes: Record<string, unknown> = {}) => ({
  orderKey,
  fundingTxHash: word('a'),
  fundingBlockHash: word('b'),
  fundedAgreementDigest: word('c'),
  settlementPolicyHash: word('d'),
  ricardianHash: word('e'),
  buyerAddress: `0x${'2'.repeat(40)}`,
  supplierAddress: `0x${'3'.repeat(40)}`,
  revision: '1',
  logisticsFee: '0',
  platformFees: '40',
  totalAmount: '1000',
  firstTranche: '400',
  finalTranche: '560',
  ...changes,
});

/** An export as the application writes it. `manifest` changes what is signed, `after` what is stored. */
export function signedExport({
  records = [fundingRecord(orderKeyOf('4'))],
  cutoff = new Date(),
  manifest = {},
  after = {},
  key = privateKey,
}: {
  records?: unknown[];
  cutoff?: Date;
  manifest?: Record<string, unknown>;
  after?: Record<string, unknown>;
  key?: KeyObject;
} = {}): string {
  const recordsText = JSON.stringify(records);
  const manifestText = JSON.stringify({
    schemaVersion: 'agroasys.order-v2-funding-export.v1',
    exportId: randomUUID(),
    service: 'agroasys-backend',
    keyId: 'application-key',
    createdAt: cutoff.toISOString(),
    cutoff: cutoff.toISOString(),
    chainId: String(fundingScope.chainId),
    escrowAddress: fundingScope.escrowAddress,
    protocolVersion: 'order_v2',
    recordCount: records.length,
    recordsDigest: createHash('sha256').update(recordsText).digest('hex'),
    ...manifest,
  });
  const signature = sign('sha256', Buffer.from(manifestText), key).toString('base64');
  return JSON.stringify({ manifest: manifestText, records: recordsText, signature, ...after });
}
