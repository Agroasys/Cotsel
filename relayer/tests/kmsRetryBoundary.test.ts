/** SPDX-License-Identifier: Apache-2.0 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getBytes, SigningKey } from 'ethers';
import { createKmsRelayerSigner } from '../src/kmsRelayerSigner';
import { buildSigningRequest, config, relayerWallet } from './helpers';

const environment = { ...process.env };
afterEach(() => {
  process.env = { ...environment };
});

test('AWS retry middleware never repeats a dispatched transaction Sign call', async () => {
  let signCalls = 0;
  const publicKey = Buffer.concat([
    Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex'),
    Buffer.from(getBytes(SigningKey.computePublicKey(relayerWallet.privateKey, false))),
  ]).toString('base64');
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/x-amz-json-1.1');
    if (String(request.headers['x-amz-target']).endsWith('.GetPublicKey')) {
      response.end(
        JSON.stringify({
          KeySpec: 'ECC_SECG_P256K1',
          KeyUsage: 'SIGN_VERIFY',
          PublicKey: publicKey,
        }),
      );
    } else {
      signCalls++;
      response.writeHead(503, { 'x-amzn-errortype': 'ServiceUnavailableException' }).end(
        JSON.stringify({
          __type: 'ServiceUnavailableException',
          message: 'ambiguous dispatched fixture call',
        }),
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.AWS_REGION = 'us-east-1';
  process.env.AWS_ACCESS_KEY_ID = 'fixture';
  process.env.AWS_SECRET_ACCESS_KEY = 'fixture';
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  process.env.AWS_MAX_ATTEMPTS = '5';
  process.env.AWS_ENDPOINT_URL_KMS = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await expect(
      createKmsRelayerSigner(config).signTransaction(buildSigningRequest()),
    ).rejects.toThrow('ambiguous dispatched');
    expect(signCalls).toBe(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
