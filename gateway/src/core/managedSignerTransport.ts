/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { getAddress, isAddress } from 'ethers';
import type {
  ManagedSignerPolicyContext,
  ManagedSignerResponsePayload,
  OrderRelayRequestV2,
} from '@agroasys/sdk';
import { GatewayError } from '../errors';
import type { GaslessExecutorConfig } from './gaslessExecutorConfig';
import type {
  GaslessCreateTradeExecutionInput,
  GaslessUserAction,
  GaslessWalletUsdcTransferExecutionInput,
} from './gaslessExecutionTypes';
import type { ManagedSignerRequestTransaction } from './managedSignerIntentValidation';
import { createServiceAuthHeaders } from './serviceAuth';
import { fetchSigner } from './signerHttps';

export type ManagedSignerGaslessConfig = GaslessExecutorConfig;

export interface ManagedSignerRequest {
  custodyMode: 'kms' | 'mpc';
  operation:
    | GaslessCreateTradeExecutionInput['action']
    | GaslessUserAction
    | GaslessWalletUsdcTransferExecutionInput['action']
    | `order_v2_${OrderRelayRequestV2['action']['type']}`;
  signerAddress: string;
  requestId: string;
  intentHash: string;
  transaction: ManagedSignerRequestTransaction;
  policyContext: ManagedSignerPolicyContext;
}

/** The relayer policy refused a request that it only checked. Nothing was claimed or signed. */
export class ManagedSignerRefusedError extends Error {
  constructor() {
    super('The relayer policy refuses this transaction');
    this.name = 'ManagedSignerRefusedError';
  }
}

export interface ManagedSignerTransport {
  /** Asks the relayer policy without signing. It throws `ManagedSignerRefusedError` for a clear refusal. */
  checkTransaction?(request: ManagedSignerRequest): Promise<void>;
  getSignerAddress(): Promise<string>;
  signTransaction(request: ManagedSignerRequest): Promise<ManagedSignerResponsePayload>;
}

export function createManagedSignerTransport(
  config: ManagedSignerGaslessConfig,
): ManagedSignerTransport {
  return createHttpManagedSignerTransport(config);
}

export function createHttpManagedSignerTransport(
  config: ManagedSignerGaslessConfig,
): ManagedSignerTransport {
  if (!config.gaslessManagedSignerUrl) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'Gasless managed signer URL is not configured',
    );
  }

  const signerPath = '/api/signers/gasless-relayer/sign-transaction';
  const checkPath = '/api/signers/gasless-relayer/check-transaction';
  const signerAddressPath = '/api/signers/gasless-relayer/address';
  const signerAddressUrl = `${config.gaslessManagedSignerUrl}${signerAddressPath}`;
  const requestTimeoutMs = config.gaslessManagedSignerRequestTimeoutMs ?? 30_000;

  function authHeaders(
    method: 'GET' | 'POST',
    path: string,
    body?: string,
  ): Record<string, string> {
    if (config.gaslessManagedSignerApiKey && config.gaslessManagedSignerApiSecret) {
      return {
        ...createServiceAuthHeaders({
          apiKey: config.gaslessManagedSignerApiKey,
          apiSecret: config.gaslessManagedSignerApiSecret,
          method,
          path,
          body,
        }),
      };
    }
    if (config.gaslessManagedSignerApiKey) {
      return { Authorization: `Bearer ${config.gaslessManagedSignerApiKey}` };
    }
    return {};
  }

  const post = (path: string, request: ManagedSignerRequest) => {
    const body = JSON.stringify(request);
    return fetchSigner(
      `${config.gaslessManagedSignerUrl}${path}`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'content-type': 'application/json',
          ...authHeaders('POST', path, body),
        },
        body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      },
      config.gaslessManagedSignerCaPem,
    );
  };

  return {
    async getSignerAddress() {
      const response = await fetchSigner(
        signerAddressUrl,
        {
          method: 'GET',
          headers: { Accept: 'application/json', ...authHeaders('GET', signerAddressPath) },
          signal: AbortSignal.timeout(requestTimeoutMs),
        },
        config.gaslessManagedSignerCaPem,
      );
      if (!response.ok) {
        throw new GatewayError(
          response.status >= 500 ? 503 : 502,
          'UPSTREAM_UNAVAILABLE',
          'Gasless managed signer address lookup failed',
          { signerStatus: response.status },
        );
      }
      const payload = (await response.json()) as { signerAddress?: unknown };
      if (!isAddress(String(payload.signerAddress))) {
        throw new GatewayError(
          502,
          'UPSTREAM_UNAVAILABLE',
          'Gasless managed signer returned an invalid address',
        );
      }
      return getAddress(String(payload.signerAddress));
    },

    async checkTransaction(request) {
      const response = await post(checkPath, request);
      if (response.ok) return;
      const answer = (await response.json().catch(() => null)) as { code?: unknown } | null;
      if (response.status === 403 && answer?.code === 'SIGNING_POLICY_REJECTED')
        throw new ManagedSignerRefusedError();
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'The managed signer could not check the transaction',
        { signerStatus: response.status },
      );
    },

    async signTransaction(request) {
      const response = await post(signerPath, request);

      if (!response.ok) {
        throw new GatewayError(
          response.status >= 500 ? 503 : 502,
          'UPSTREAM_UNAVAILABLE',
          'Gasless managed signer rejected transaction signing request',
          {
            signerStatus: response.status,
            custodyMode: request.custodyMode,
            operation: request.operation,
          },
        );
      }

      return (await response.json()) as ManagedSignerResponsePayload;
    },
  };
}
