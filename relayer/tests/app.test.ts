import { createTestSigningRequestLedger } from './helpers';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInMemoryNonceStore } from '@agroasys/shared-auth';
import {
  AgroasysEscrow__factory,
  createServiceAuthHeaders,
  validateManagedSignerResponse,
} from '@agroasys/sdk';
import { Interface } from 'ethers';
import { createRelayerApp } from '../src/app';
import type { RelayerSigner } from '../src/kmsRelayerSigner';
import { buildSigningRequest, config, relayerWallet, serviceAuthSecret } from './helpers';

const addressPath = '/api/signers/gasless-relayer/address';
const signingPath = '/api/signers/gasless-relayer/sign-transaction';
const checkPath = '/api/signers/gasless-relayer/check-transaction';

function authHeaders(method: 'GET' | 'POST', path: string, body?: string, nonce?: string) {
  return createServiceAuthHeaders({
    apiKey: 'gateway',
    apiSecret: serviceAuthSecret,
    method,
    path,
    body,
    nonce,
  });
}

describe('gasless relayer HTTP boundary', () => {
  let server: Server;
  let baseUrl: string;
  let signer: RelayerSigner;
  let policyNow: Date;
  let ledger: ReturnType<typeof createTestSigningRequestLedger>;

  const send = (request = buildSigningRequest(), path = signingPath) => {
    const body = JSON.stringify(request);
    return fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders('POST', path, body) },
      body,
    });
  };

  beforeEach(async () => {
    signer = {
      getAddress: jest.fn(async () => relayerWallet.address),
      signTransaction: jest.fn(async (request) => {
        const transaction = request.transaction;
        return relayerWallet.signTransaction({
          chainId: transaction.chainId,
          to: transaction.to,
          data: transaction.data,
          value: transaction.value,
          nonce: transaction.nonce,
          gasLimit: transaction.gasLimit,
          type: transaction.type,
          ...(transaction.type === 2
            ? {
                maxFeePerGas: transaction.maxFeePerGasWei,
                maxPriorityFeePerGas: transaction.maxPriorityFeePerGasWei,
              }
            : { gasPrice: transaction.gasPriceWei }),
        });
      }),
    };
    policyNow = new Date();
    ledger = createTestSigningRequestLedger();
    const app = createRelayerApp(config, {
      signer,
      authNonceStore: createInMemoryNonceStore(),
      signingRequests: ledger,
      now: () => policyNow,
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  test('keeps health public but protects signer identity', async () => {
    expect((await fetch(`${baseUrl}/api/relayer/health`)).status).toBe(200);
    const version = await fetch(`${baseUrl}/api/relayer/version`);
    expect(version.status).toBe(200);
    expect(await version.json()).toMatchObject({
      service: 'relayer',
      version: { version: '1.0.0' },
    });
    expect((await fetch(`${baseUrl}${addressPath}`)).status).toBe(401);
    const response = await fetch(`${baseUrl}${addressPath}`, {
      headers: { ...authHeaders('GET', addressPath, undefined, 'address-once') },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ signerAddress: relayerWallet.address });
  });

  test('rejects a weak service-auth secret before serving requests', () => {
    expect(() =>
      createRelayerApp(
        {
          ...config,
          apiKeysJson: JSON.stringify({ id: 'gateway', secret: 'weak-secret', active: true }),
        },
        {
          signer,
          authNonceStore: createInMemoryNonceStore(),
          signingRequests: createTestSigningRequestLedger(),
        },
      ),
    ).toThrow('at least 32 bytes');
  });

  test('signs only an authenticated request and returns a transaction bound to its intent', async () => {
    const request = buildSigningRequest();
    const body = JSON.stringify(request);
    const response = await fetch(`${baseUrl}${signingPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders('POST', signingPath, body, 'sign-once'),
      },
      body,
    });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(
      validateManagedSignerResponse(payload, {
        requestId: request.requestId,
        signerAddress: request.signerAddress,
        ...request.transaction,
      }),
    ).toMatchObject({ requestId: request.requestId, signerAddress: relayerWallet.address });
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
  });

  test('checks a request without claiming or signing it', async () => {
    const accepted = await send(buildSigningRequest(), checkPath);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ accepted: true });
    // It leaves room for the signing call, so a request that ends within a minute is refused here.
    policyNow = new Date('2100-01-01T00:00:00Z');
    const refused = await send(buildSigningRequest(), checkPath);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'SIGNING_POLICY_REJECTED' });
    const anonymous = await fetch(`${baseUrl}${checkPath}`, { method: 'POST' });
    expect(anonymous.status).toBe(401);
    expect(signer.signTransaction).not.toHaveBeenCalled();
    policyNow = new Date();
    expect((await send()).status).toBe(200);
  });

  test('rejects an HMAC nonce replay before signing', async () => {
    const body = JSON.stringify(buildSigningRequest());
    const headers = {
      'content-type': 'application/json',
      ...authHeaders('POST', signingPath, body, 'replayed-hmac-nonce'),
    };
    expect(
      (await fetch(`${baseUrl}${signingPath}`, { method: 'POST', headers, body })).status,
    ).toBe(200);
    expect(
      (await fetch(`${baseUrl}${signingPath}`, { method: 'POST', headers, body })).status,
    ).toBe(401);
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
  });

  test('rejects a consumed requestId even with fresh authentication', async () => {
    const body = JSON.stringify(buildSigningRequest());
    const send = (nonce: string) =>
      fetch(`${baseUrl}${signingPath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...authHeaders('POST', signingPath, body, nonce),
        },
        body,
      });
    expect((await send('request-first')).status).toBe(200);
    expect((await send('request-second')).status).toBe(409);
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
  });

  test('rejects a body changed after authentication', async () => {
    const request = buildSigningRequest();
    const approvedBody = JSON.stringify(request);
    const changedBody = JSON.stringify({ ...request, operation: 'open_dispute' });
    const response = await fetch(`${baseUrl}${signingPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders('POST', signingPath, approvedBody, 'changed-body'),
      },
      body: changedBody,
    });
    expect(response.status).toBe(401);
    expect(signer.signTransaction).not.toHaveBeenCalled();
  });

  test('rejects direct finalization before invoking the KMS signer', async () => {
    const request = buildSigningRequest();
    const directData = new Interface(AgroasysEscrow__factory.abi).encodeFunctionData(
      'finalizeAfterDisputeWindow',
      [1n],
    );
    const body = JSON.stringify({
      ...request,
      transaction: { ...request.transaction, data: directData },
    });
    const response = await fetch(`${baseUrl}${signingPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders('POST', signingPath, body, 'direct-finalization'),
      },
      body,
    });
    expect(response.status).toBe(403);
    expect(signer.signTransaction).not.toHaveBeenCalled();
  });

  test('reports malformed JSON as a client error without invoking the signer', async () => {
    const body = '{';
    const response = await fetch(`${baseUrl}${signingPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders('POST', signingPath, body, 'malformed-json'),
      },
      body,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'INVALID_JSON' });
    expect(signer.signTransaction).not.toHaveBeenCalled();
  });
  test('commits the permanent claim before KMS and completion before returning the signed bytes', async () => {
    const steps: string[] = [];
    const begin = ledger.begin.bind(ledger);
    const complete = ledger.complete.bind(ledger);
    jest.spyOn(ledger, 'begin').mockImplementation(async (input) => {
      steps.push('claim');
      return begin(input);
    });
    jest.spyOn(ledger, 'complete').mockImplementation(async (id, hash) => {
      steps.push('complete');
      await complete(id, hash);
    });
    const sign = signer.signTransaction;
    signer.signTransaction = jest.fn(async (request) => {
      expect(steps).toEqual(['claim']);
      steps.push('sign');
      return sign(request);
    });
    expect((await send()).status).toBe(200);
    expect(steps).toEqual(['claim', 'sign', 'complete']);
  });

  test('concurrent authenticated duplicates sign once', async () => {
    const responses = await Promise.all([send(), send()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
  });

  test('a ledger outage fails before signing', async () => {
    jest.spyOn(ledger, 'begin').mockRejectedValue(new Error('database unavailable'));
    expect((await send()).status).toBe(503);
    expect(signer.signTransaction).not.toHaveBeenCalled();
  });

  test('an ambiguous claim commit is never retried through KMS', async () => {
    const begin = ledger.begin.bind(ledger);
    jest.spyOn(ledger, 'begin').mockImplementationOnce(async (input) => {
      await begin(input);
      throw new Error('connection lost after database commit');
    });
    expect((await send()).status).toBe(503);
    expect((await send()).status).toBe(409);
    expect(signer.signTransaction).not.toHaveBeenCalled();
  });

  test('KMS failure leaves the request and EOA nonce permanently unavailable', async () => {
    jest.spyOn(signer, 'signTransaction').mockRejectedValueOnce(new Error('KMS timeout'));
    const unknown = jest.spyOn(ledger, 'uncertain');
    expect((await send()).status).toBe(503);
    expect(unknown).toHaveBeenCalledWith('signing-request-1');
    expect((await send()).status).toBe(409);
    expect((await send(buildSigningRequest({ requestId: 'different-request' }))).status).toBe(409);
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
  });

  test('completion persistence failure withholds signed bytes and prevents re-signing', async () => {
    jest
      .spyOn(ledger, 'complete')
      .mockRejectedValueOnce(new Error('completion commit unavailable'));
    const response = await send();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('signedTransaction');
    expect((await send()).status).toBe(409);
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
  });

  test('losing the success response does not permit signing the request again', async () => {
    const response = await send();
    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect((await send()).status).toBe(409);
    const original = buildSigningRequest();
    const changed = buildSigningRequest({ transaction: { ...original.transaction, nonce: 8 } });
    expect((await send(changed)).status).toBe(409);
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
  });
  test('authorization expiry during a delayed claim prevents signing and retains the claim', async () => {
    const begin = ledger.begin.bind(ledger);
    jest.spyOn(ledger, 'begin').mockImplementationOnce(async (input) => {
      const accepted = await begin(input);
      policyNow = new Date('2101-01-01T00:00:00Z');
      return accepted;
    });
    expect((await send()).status).toBe(403);
    expect(signer.signTransaction).not.toHaveBeenCalled();
    policyNow = new Date();
    expect((await send()).status).toBe(409);
  });
});
