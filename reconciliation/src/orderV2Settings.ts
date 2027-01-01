/** SPDX-License-Identifier: Apache-2.0 */
import { S3Client } from '@aws-sdk/client-s3';
import { deploymentProfile } from '@agroasys/shared-edge/deploymentProfile';
import { parsePublicKeys } from '@agroasys/shared-db/reconciliationEvidence';
import type { ReconciliationConfig } from './config';
import { readFundingExport } from './core/fundingExportStorage';
import { readDeployment } from './order-v2-coverage-cli';
import type { OrderV2ReviewSettings } from './orderV2Daemon';

const PREFIX = 'RECONCILIATION_ORDER_ESCROW_V2_';
const read = (name: string) => process.env[`${PREFIX}${name}`]?.trim() || undefined;
const required = (name: string) => {
  const value = read(name);
  if (!value) throw new Error(`${PREFIX}${name} is missing`);
  return value;
};

export function configuredFundingPublicKeys() {
  const keys = parsePublicKeys(required('FUNDING_PUBLIC_KEYS'));
  if (!keys.size) throw new Error(`${PREFIX}FUNDING_PUBLIC_KEYS names no key`);
  return keys;
}

/** The scheduled review of version 2, or null when this service has no version 2 escrow. */
export function configuredOrderV2Review(config: ReconciliationConfig): {
  settings: OrderV2ReviewSettings;
  readExport: () => Promise<{ body: string; version: string }>;
} | null {
  if (!read('ADDRESS')) return null;
  const input = readDeployment(
    Object.entries({
      rpc: config.rpcUrl,
      'witness-rpc': required('WITNESS_RPC_URL'),
      graphql: required('INDEXER_GRAPHQL_URL'),
      coverage: required('INDEXER_COVERAGE_URL'),
      chain: String(config.chainId),
      escrow: required('ADDRESS'),
      asset: config.usdcAddress,
      'code-hash': required('CODEHASH'),
      'governance-source': required('GOVERNANCE_SOURCE'),
      'governance-code-hash': required('GOVERNANCE_CODEHASH'),
      'deployment-block': required('DEPLOYMENT_BLOCK'),
    }).flatMap(([name, value]) => [`--${name}`, value]),
    { internalIndexer: true },
  );
  const endpoint = read('FUNDING_ENDPOINT');
  if (endpoint && deploymentProfile(process.env.NODE_ENV || 'development') !== 'local')
    throw new Error(`${PREFIX}FUNDING_ENDPOINT is refused outside COTSEL_ENVIRONMENT=local`);
  const bucket = required('FUNDING_BUCKET');
  const storage = new S3Client({
    region: required('FUNDING_REGION'),
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  });
  const deployment = { chainId: config.chainId, escrowAddress: input.deployment.escrow };
  return {
    settings: {
      input,
      publicKeys: configuredFundingPublicKeys(),
      leaseTtlMs: config.leaseTtlMs,
      leaseHeartbeatMs: config.leaseHeartbeatMs,
    },
    readExport: () => readFundingExport(storage, bucket, deployment),
  };
}
