import { serviceVersion } from '@agroasys/shared-edge';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { RelayerReadinessResult } from './readiness';
import helmet from 'helmet';
import {
  createServiceAuthMiddleware,
  parseServiceApiKeys,
  type NonceStore,
  type ServiceApiKey,
} from '@agroasys/shared-auth';
import { getAddress } from 'ethers';
import { validateManagedSignerTransaction, type OrderExecutionGate } from '@agroasys/sdk';
import type { RelayerConfig } from './config';
import { RelayerError } from './errors';
import type { RelayerSigner } from './kmsRelayerSigner';
import { logger } from './logger';
import { requireOrderEscrowCode, type OrderEscrowCodeCheck } from './orderEscrowCode';
import { isOrderV2Operation } from './orderV2Policy';
import { validateSigningRequest } from './signingPolicy';
import type { SigningRequestLedger } from './signingRequestLedger';
import { signingRequestMetadata } from './signingRequestMetadata';

const MINIMUM_API_SECRET_BYTES = 32;

export interface RelayerAppDependencies {
  signer: RelayerSigner;
  authNonceStore: NonceStore;
  signingRequests: SigningRequestLedger;
  now?: () => Date;
  /** Only a local test supplies one. The service that runs keeps version 2 closed. */
  orderExecution?: OrderExecutionGate;
  /** Without it the relayer signs no call of version 2. */
  orderEscrowCode?: OrderEscrowCodeCheck;
  /** Dependency readiness for /api/relayer/ready; liveness stays at /api/relayer/health. */
  readinessCheck?: () => Promise<RelayerReadinessResult>;
}

function apiKeyLookup(apiKeysJson: string): (id: string) => ServiceApiKey | undefined {
  const records = parseServiceApiKeys(apiKeysJson);
  if (!records.some((record) => record.active)) {
    throw new Error('RELAYER_API_KEYS_JSON must contain an active API key');
  }
  if (
    records.some((record) => Buffer.byteLength(record.secret, 'utf8') < MINIMUM_API_SECRET_BYTES)
  ) {
    throw new Error(
      `RELAYER_API_KEYS_JSON secrets must contain at least ${MINIMUM_API_SECRET_BYTES} bytes`,
    );
  }
  const keys = new Map(records.map((record) => [record.id, record]));
  return (id) => keys.get(id);
}

function errorHandler(error: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (error instanceof RelayerError) {
    logger.warn('Relayer request rejected', {
      method: req.method,
      path: req.path,
      statusCode: error.statusCode,
      code: error.code,
    });
    res.status(error.statusCode).json({ success: false, code: error.code, error: error.message });
    return;
  }
  if (
    error instanceof SyntaxError &&
    'status' in error &&
    (error as SyntaxError & { status?: number }).status === 400
  ) {
    res
      .status(400)
      .json({ success: false, code: 'INVALID_JSON', error: 'Request body is invalid' });
    return;
  }
  logger.error('Relayer request failed', {
    method: req.method,
    path: req.path,
    error: error instanceof Error ? error.message : String(error),
  });
  res.status(503).json({
    success: false,
    code: 'SIGNER_UNAVAILABLE',
    error: 'Relayer signer is unavailable',
  });
}

/** A checked request must still be valid when the caller sends it for signing. */
const CHECK_MARGIN_MS = 60_000;
/** The proof of the check still counts for the signature that follows it, and not for a later one. */
const CODE_PROOF_MS = 2 * CHECK_MARGIN_MS;

export function createRelayerApp(config: RelayerConfig, dependencies: RelayerAppDependencies) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    express.json({
      limit: '32kb',
      strict: true,
      verify: (req, _res, buffer) => {
        (req as Request).rawBody = Buffer.from(buffer);
      },
    }),
  );

  app.get('/api/relayer/version', (_req, res) => {
    res.status(200).json(serviceVersion('relayer'));
  });

  app.get('/api/relayer/health', (_req, res) => {
    res.status(200).json({ success: true, service: 'gasless-relayer' });
  });

  app.get('/api/relayer/ready', async (_req, res) => {
    const result = dependencies.readinessCheck
      ? await dependencies.readinessCheck()
      : { ready: false, dependencies: [] };
    res.status(result.ready ? 200 : 503).json({
      success: result.ready,
      service: 'gasless-relayer',
      ready: result.ready,
      dependencies: result.dependencies,
    });
  });

  const authenticate = createServiceAuthMiddleware({
    enabled: true,
    maxSkewSeconds: config.authMaxSkewSeconds,
    nonceTtlSeconds: config.authNonceTtlSeconds,
    lookupApiKey: apiKeyLookup(config.apiKeysJson),
    consumeNonce: dependencies.authNonceStore.consume.bind(dependencies.authNonceStore),
    onAuthFailure: (reason) => logger.warn('Relayer authentication rejected', { reason }),
    onReplayReject: () => logger.warn('Relayer authentication replay rejected'),
    onNonceStoreError: (correlationId, error) =>
      logger.error('Authentication nonce store unavailable', { correlationId, error }),
  });
  app.use('/api/signers/gasless-relayer', authenticate);

  app.get('/api/signers/gasless-relayer/address', async (_req, res, next) => {
    try {
      const signerAddress = getAddress(await dependencies.signer.getAddress());
      if (signerAddress !== config.kmsExpectedAddress) {
        throw new Error('Relayer signer address differs from reviewed configuration');
      }
      res.status(200).json({ signerAddress });
    } catch (error) {
      next(error);
    }
  });

  /**
   * Says whether the policy accepts this request. It claims nothing and signs nothing, so a caller can
   * learn of a refusal before it takes a nonce. The policy decides again before the key is used.
   */
  app.post('/api/signers/gasless-relayer/check-transaction', async (req, res, next) => {
    try {
      const later = (dependencies.now?.() ?? new Date()).getTime() + CHECK_MARGIN_MS;
      const { requestId, intentHash, operation } = validateSigningRequest(
        req.body,
        config,
        new Date(later),
        dependencies.orderExecution,
      );
      if (isOrderV2Operation(operation))
        await requireOrderEscrowCode(dependencies.orderEscrowCode, 0);
      res.status(200).json({ accepted: true, requestId, intentHash });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/signers/gasless-relayer/sign-transaction', async (req, res, next) => {
    try {
      const request = validateSigningRequest(
        req.body,
        config,
        dependencies.now?.(),
        dependencies.orderExecution,
      );
      if (isOrderV2Operation(request.operation))
        await requireOrderEscrowCode(dependencies.orderEscrowCode, CODE_PROOF_MS);
      const correlation = {
        requestId: request.requestId,
        intentHash: request.intentHash,
        operation: request.operation,
      };
      let accepted: boolean;
      try {
        accepted = await dependencies.signingRequests.begin(
          signingRequestMetadata(request, req.serviceAuth!.apiKeyId, config.kmsKeyId),
        );
      } catch (error) {
        logger.error('Relayer signing claim outcome unknown', correlation);
        throw error;
      }
      if (!accepted) {
        logger.warn('Relayer signing identity already consumed', correlation);
        throw new RelayerError(409, 'SIGNING_REQUEST_REPLAY', 'requestId was already consumed');
      }
      let signedTransaction: string;
      let evidence;
      try {
        // Database contention must not extend the signed authorization's lifetime.
        validateSigningRequest(request, config, dependencies.now?.(), dependencies.orderExecution);
        signedTransaction = await dependencies.signer.signTransaction(request);
        evidence = validateManagedSignerTransaction(signedTransaction, {
          requestId: request.requestId,
          signerAddress: request.signerAddress,
          ...request.transaction,
        });
        await dependencies.signingRequests.complete(
          request.requestId,
          evidence.signedTransactionHash,
        );
      } catch (error) {
        logger.error('Relayer signing outcome unknown', correlation);
        // Signing may have succeeded even if KMS, validation, persistence or the response failed.
        // The permanent claim is never released; recovery observes hashes and cannot re-sign.
        try {
          await dependencies.signingRequests.uncertain(request.requestId);
        } catch {
          logger.error('Signing outcome evidence could not be appended', {
            requestId: request.requestId,
          });
        }
        throw error;
      }
      logger.info('Relayer transaction signed', {
        apiKeyId: req.serviceAuth?.apiKeyId,
        operation: request.operation,
        requestId: request.requestId,
        intentHash: request.intentHash,
        transactionHash: evidence.signedTransactionHash,
      });
      res.status(200).json({
        requestId: request.requestId,
        intentHash: request.intentHash,
        signerAddress: request.signerAddress,
        signedTransaction,
      });
    } catch (error) {
      next(error);
    }
  });

  app.use((req, res) => {
    res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Route not found' });
  });
  app.use(errorHandler);
  return app;
}
