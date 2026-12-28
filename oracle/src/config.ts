import dotenv from 'dotenv';
import { strict as assert } from 'assert';
import { ethers } from 'ethers';
import { deploymentProfile, parseAllowedOrigins } from '@agroasys/shared-edge';
import { serializeTelemetryRecord } from '@agroasys/shared-telemetry';
import { parsePostgresSslMode } from '@agroasys/shared-db';
import { isCodehash, resolveSettlementRuntime } from '@agroasys/sdk';
import { OracleConfig } from './types';
import { parseOracleSigningPolicy } from './blockchain/oracle-signing-policy';

dotenv.config();

function validateEnv(name: string): string {
  const value = process.env[name];
  assert(value, `${name} is missing`);
  return value;
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function validateEnvUrl(name: string): string {
  const value = validateEnv(name);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL, received "${value}"`);
  }
  assert(
    parsed.protocol === 'http:' || parsed.protocol === 'https:',
    `${name} must use http or https protocol`,
  );
  return value.replace(/\/$/, '');
}

function validateEnvAddress(name: string): string {
  const value = validateEnv(name);
  assert(ethers.isAddress(value), `${name} must be a valid EVM address, received "${value}"`);
  return ethers.getAddress(value);
}

function validateEnvNumber(name: string, fallback?: number): number {
  const value = process.env[name];
  if ((value === undefined || value === '') && fallback !== undefined) {
    return fallback;
  }

  const required = value ?? validateEnv(name);
  const num = parseInt(required, 10);
  assert(!isNaN(num), `${name} must be a number`);
  return num;
}

function validateEnvBool(name: string, fallback: boolean): boolean {
  const value = process.env[name];

  if (!value) {
    return fallback;
  }

  return value.toLowerCase() === 'true';
}

function parseSignerCustodyMode(value: string | undefined): 'raw_private_key' | 'kms' | 'mpc' {
  const normalized = value?.trim() || 'raw_private_key';
  if (normalized === 'raw_private_key' || normalized === 'kms' || normalized === 'mpc') {
    return normalized;
  }
  throw new Error('ORACLE_SIGNER_CUSTODY_MODE must be raw_private_key, kms, or mpc');
}

function parseUrlList(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }

  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map((value) => value.replace(/\/$/, ''));
}

/** All three belong together. Without them the service starts, and it sends no version 2 payment. */
function readPaymentPermitConfig(): OracleConfig['orderPaymentPermits'] {
  const names = ['BASE_URL', 'API_KEY', 'API_SECRET'].map((name) => `ORACLE_GATEWAY_${name}`);
  const [url, apiKey, apiSecret] = names.map(optionalEnv);
  if (!url && !apiKey && !apiSecret) return undefined;
  assert(url && apiKey && apiSecret, `${names.join(', ')} must be set together`);
  return { gatewayUrl: validateEnvUrl(names[0]), apiKey, apiSecret };
}

function readOrderEscrowV2() {
  const codehash = optionalEnv('ORDER_ESCROW_V2_CODEHASH')?.toLowerCase();
  if (!optionalEnv('ORDER_ESCROW_V2_ADDRESS') && !codehash) return {};
  const orderEscrowV2Address = validateEnvAddress('ORDER_ESCROW_V2_ADDRESS');
  assert(
    codehash && isCodehash(codehash),
    'ORDER_ESCROW_V2_CODEHASH must be the 32-byte hash of the reviewed code at ORDER_ESCROW_V2_ADDRESS',
  );
  return { orderEscrowV2Address, orderEscrowV2Codehash: codehash };
}

export function loadConfig(): OracleConfig {
  try {
    const nodeEnv = process.env.NODE_ENV || 'development';
    const profile = deploymentProfile(nodeEnv);
    const cotselEnvironment = optionalEnv('COTSEL_ENVIRONMENT') ? profile : nodeEnv;
    const notificationsEnabled = validateEnvBool('NOTIFICATIONS_ENABLED', false);
    const notificationsWebhookUrl = process.env.NOTIFICATIONS_WEBHOOK_URL;
    const indexerGraphqlRequestTimeoutMs = validateEnvNumber('INDEXER_GQL_TIMEOUT_MS', 10000);
    const retryAttempts = validateEnvNumber('RETRY_ATTEMPTS', 3);
    const retryDelay = validateEnvNumber('RETRY_DELAY', 1000);
    const hmacNonceTtlSeconds = validateEnvNumber('HMAC_NONCE_TTL_SECONDS', 600);
    const manualApprovalEnabled = validateEnvBool('ORACLE_MANUAL_APPROVAL_ENABLED', false);
    const oracleSignerCustodyMode = parseSignerCustodyMode(process.env.ORACLE_SIGNER_CUSTODY_MODE);
    const oracleKmsKeyId = optionalEnv('ORACLE_KMS_KEY_ID');
    const oracleKmsExpectedAddress = optionalEnv('ORACLE_KMS_EXPECTED_ADDRESS');
    const oracleManagedSignerUrl = optionalEnv('ORACLE_MANAGED_SIGNER_URL')?.replace(/\/+$/, '');
    const oracleManagedSignerApiKey = optionalEnv('ORACLE_MANAGED_SIGNER_API_KEY');
    const oracleManagedSignerRequestTimeoutMs = process.env.ORACLE_MANAGED_SIGNER_REQUEST_TIMEOUT_MS
      ? validateEnvNumber('ORACLE_MANAGED_SIGNER_REQUEST_TIMEOUT_MS')
      : undefined;

    if (oracleSignerCustodyMode === 'kms') {
      assert(
        oracleKmsKeyId,
        'ORACLE_KMS_KEY_ID is required when ORACLE_SIGNER_CUSTODY_MODE is kms',
      );
      assert(
        oracleKmsExpectedAddress && ethers.isAddress(oracleKmsExpectedAddress),
        'ORACLE_KMS_EXPECTED_ADDRESS must be a valid EVM address when ORACLE_SIGNER_CUSTODY_MODE is kms',
      );
      assert(
        !optionalEnv('ORACLE_PRIVATE_KEY'),
        'ORACLE_PRIVATE_KEY must not be set when ORACLE_SIGNER_CUSTODY_MODE is kms',
      );
      assert(
        !oracleManagedSignerUrl && !oracleManagedSignerApiKey,
        'KMS custody uses direct IAM authentication; managed signer URL and API key must not be set',
      );
    }

    if (oracleSignerCustodyMode === 'mpc') {
      assert(
        oracleManagedSignerUrl,
        'ORACLE_MANAGED_SIGNER_URL is required when ORACLE_SIGNER_CUSTODY_MODE is mpc',
      );
      assert(
        oracleManagedSignerUrl.startsWith('https://'),
        'Managed Oracle signer custody requires an https ORACLE_MANAGED_SIGNER_URL',
      );
      assert(
        oracleManagedSignerApiKey,
        'Managed Oracle signer custody requires ORACLE_MANAGED_SIGNER_API_KEY',
      );
      // Only meaningful in managed-signer (kms/mpc) mode; the timeout is unused otherwise.
      assert(
        oracleManagedSignerRequestTimeoutMs === undefined ||
          oracleManagedSignerRequestTimeoutMs >= 1000,
        'ORACLE_MANAGED_SIGNER_REQUEST_TIMEOUT_MS must be >= 1000',
      );
    }

    const oracleSigningPolicy =
      oracleSignerCustodyMode === 'raw_private_key'
        ? undefined
        : parseOracleSigningPolicy(optionalEnv('ORACLE_SIGNING_POLICY_JSON'));
    if (
      oracleSignerCustodyMode === 'kms' &&
      oracleSigningPolicy?.expectedSignerAddress !== ethers.getAddress(oracleKmsExpectedAddress!)
    )
      throw new Error('Oracle KMS identity must match ORACLE_SIGNING_POLICY_JSON');

    assert(
      cotselEnvironment !== 'production' || oracleSignerCustodyMode !== 'raw_private_key',
      'Production Oracle must use KMS/MPC signer custody; raw private-key custody is not allowed',
    );

    if (notificationsEnabled) {
      assert(
        notificationsWebhookUrl,
        'NOTIFICATIONS_WEBHOOK_URL is required when NOTIFICATIONS_ENABLED=true',
      );
    }
    assert(
      indexerGraphqlRequestTimeoutMs >= 1000 && indexerGraphqlRequestTimeoutMs <= 60000,
      'INDEXER_GQL_TIMEOUT_MS must be between 1000 and 60000',
    );

    const runtime = resolveSettlementRuntime({
      runtimeKey: optionalEnv('SETTLEMENT_RUNTIME'),
      rpcUrl: process.env.RPC_URL ? validateEnvUrl('RPC_URL') : undefined,
      rpcFallbackUrls: parseUrlList(process.env.RPC_FALLBACK_URLS),
      chainId: process.env.CHAIN_ID ? validateEnvNumber('CHAIN_ID') : null,
      explorerBaseUrl: optionalEnv('EXPLORER_BASE_URL'),
      escrowAddress: validateEnvAddress('ESCROW_ADDRESS'),
      usdcAddress: optionalEnv('USDC_ADDRESS') ? validateEnvAddress('USDC_ADDRESS') : null,
    });

    // Naming a reconciliation database turns the PRES-11 containment guard on.
    // Left unset, the oracle logs that it is submitting progressions with no
    // containment gate in front of them, which is a deployment choice rather
    // than something that can be half-configured.
    const reconciliationDbName = optionalEnv('RECONCILIATION_DB_NAME');

    const config: OracleConfig = {
      nodeEnv,
      cotselEnvironment,
      // server
      port: validateEnvNumber('PORT'),
      apiKey: validateEnv('API_KEY'),
      hmacSecret: validateEnv('HMAC_SECRET'),
      corsAllowedOrigins: parseAllowedOrigins(process.env.ORACLE_CORS_ALLOWED_ORIGINS),
      corsAllowNoOrigin: validateEnvBool('ORACLE_CORS_ALLOW_NO_ORIGIN', false),
      rateLimitEnabled: validateEnvBool('ORACLE_RATE_LIMIT_ENABLED', true),
      rateLimitRedisUrl: process.env.ORACLE_RATE_LIMIT_REDIS_URL?.trim() || undefined,

      // network
      rpcUrl: runtime.rpcUrl,
      rpcFallbackUrls: runtime.rpcFallbackUrls,
      rpcQuorum: process.env.RPC_QUORUM ? validateEnvNumber('RPC_QUORUM') : undefined,
      rpcStallTimeoutMs: process.env.RPC_STALL_TIMEOUT_MS
        ? validateEnvNumber('RPC_STALL_TIMEOUT_MS')
        : undefined,
      chainId: runtime.chainId,
      escrowAddress: runtime.escrowAddress
        ? ethers.getAddress(runtime.escrowAddress)
        : validateEnvAddress('ESCROW_ADDRESS'),
      usdcAddress: runtime.usdcAddress
        ? ethers.getAddress(runtime.usdcAddress)
        : validateEnvAddress('USDC_ADDRESS'),
      ...readOrderEscrowV2(),
      orderPaymentPermits: readPaymentPermitConfig(),
      settlementRuntimeKey: runtime.runtimeKey,
      networkName: runtime.networkName,
      explorerBaseUrl: runtime.explorerBaseUrl,
      oracleSignerCustodyMode,
      oraclePrivateKey:
        oracleSignerCustodyMode === 'raw_private_key'
          ? validateEnv('ORACLE_PRIVATE_KEY')
          : optionalEnv('ORACLE_PRIVATE_KEY'),
      oracleKmsKeyId,
      oracleSigningPolicy,
      oracleKmsExpectedAddress: oracleKmsExpectedAddress
        ? ethers.getAddress(oracleKmsExpectedAddress)
        : undefined,
      oracleManagedSignerUrl,
      oracleManagedSignerApiKey,
      oracleManagedSignerRequestTimeoutMs,

      // oracle db
      dbHost: validateEnv('DB_HOST'),
      dbPort: validateEnvNumber('DB_PORT'),
      dbName: validateEnv('DB_NAME'),
      dbUser: validateEnv('DB_USER'),
      dbPassword: validateEnv('DB_PASSWORD'),
      dbSslMode: parsePostgresSslMode(process.env.DB_SSL_MODE),

      // reconciliation db (read-only containment gate)
      //
      // The dedicated reader presents reconciliation's service identity for
      // RLS, but has only SELECT permission on the containment tables.
      reconciliationDbName,
      reconciliationDbHost: optionalEnv('RECONCILIATION_DB_HOST') ?? validateEnv('DB_HOST'),
      reconciliationDbPort: validateEnvNumber(
        'RECONCILIATION_DB_PORT',
        validateEnvNumber('DB_PORT'),
      ),
      reconciliationDbUser: reconciliationDbName
        ? validateEnv('RECONCILIATION_DB_USER')
        : undefined,
      reconciliationDbPassword: reconciliationDbName
        ? validateEnv('RECONCILIATION_DB_PASSWORD')
        : undefined,
      reconciliationDbSslMode: parsePostgresSslMode(
        process.env.RECONCILIATION_DB_SSL_MODE ?? process.env.DB_SSL_MODE,
      ),

      // indexer graphql api
      indexerGraphqlUrl: validateEnvUrl('INDEXER_GRAPHQL_URL'),
      indexerGraphqlRequestTimeoutMs,

      // retry
      retryAttempts,
      retryDelay,
      hmacNonceTtlSeconds,

      // notifications
      notificationsEnabled,
      notificationsWebhookUrl,
      notificationsEscalationWebhookUrl: optionalEnv('NOTIFICATIONS_ESCALATION_WEBHOOK_URL'),
      notificationsCooldownMs: validateEnvNumber('NOTIFICATIONS_COOLDOWN_MS', 300000),
      notificationsRequestTimeoutMs: validateEnvNumber('NOTIFICATIONS_REQUEST_TIMEOUT_MS', 5000),
      manualApprovalEnabled,
    };

    assert(
      config.retryAttempts >= 0 && config.retryAttempts <= 10,
      'RETRY_ATTEMPTS must be between 0 and 10',
    );
    assert(
      config.retryDelay >= 100 && config.retryDelay <= 30000,
      'RETRY_DELAY must be between 100 and 30000',
    );
    assert(
      config.hmacNonceTtlSeconds >= 60 && config.hmacNonceTtlSeconds <= 3600,
      'HMAC_NONCE_TTL_SECONDS must be between 60 and 3600',
    );
    assert(
      config.rpcQuorum === undefined || (config.rpcQuorum >= 1 && config.rpcQuorum <= 10),
      'RPC_QUORUM must be between 1 and 10',
    );
    assert(
      config.rpcStallTimeoutMs === undefined ||
        (config.rpcStallTimeoutMs >= 250 && config.rpcStallTimeoutMs <= 30000),
      'RPC_STALL_TIMEOUT_MS must be between 250 and 30000',
    );
    assert(config.notificationsCooldownMs >= 0, 'NOTIFICATIONS_COOLDOWN_MS must be >= 0');
    assert(
      config.notificationsRequestTimeoutMs >= 1000,
      'NOTIFICATIONS_REQUEST_TIMEOUT_MS must be >= 1000',
    );

    return config;
  } catch (error) {
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    console.error(
      serializeTelemetryRecord({
        level: 'error',
        message: 'Oracle config validation failed',
        error: normalizedError.message,
        service: 'oracle',
        env: process.env.NODE_ENV || 'development',
      }),
    );
    throw normalizedError;
  }
}

export const config = loadConfig();
