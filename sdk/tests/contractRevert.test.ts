/** SPDX-License-Identifier: Apache-2.0 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgroasysEscrow__factory, isContractRefusal, isContractRevert } from '../src';
import { isError, JsonRpcProvider, Network } from 'ethers';

/** A node over real HTTP, because `ethers` itself decides what an error answer of a node becomes. */
describe('telling a contract that refuses from a node that fails', () => {
  let answer: Record<string, unknown> | string;
  let server: Server;
  let provider: JsonRpcProvider;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const { id } = JSON.parse(Buffer.concat(chunks).toString()) as { id: number };
        response.setHeader('content-type', 'application/json');
        response.end(
          typeof answer === 'string' ? answer : JSON.stringify({ jsonrpc: '2.0', id, ...answer }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const network = Network.from(31337);
    provider = new JsonRpcProvider(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      network,
      { staticNetwork: network, batchMaxCount: 1 },
    );
  });
  afterAll(async () => {
    provider.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const readTreasury = async () => {
    const escrow = AgroasysEscrow__factory.connect(`0x${'11'.repeat(20)}`, provider);
    return escrow.treasuryAddress().then(
      () => {
        throw new Error('The read did not fail');
      },
      (error: unknown) => error,
    );
  };

  it.each([
    ['a rate limit', { code: -32005, message: 'limit exceeded' }],
    ['a block that the node does not have', { code: -32000, message: 'header not found' }],
    ['an internal error', { code: -32603, message: 'Internal error' }],
    ['an error with data of its own', { code: -32001, message: 'busy', data: { retryIn: 5 } }],
  ])('takes %s for a node that fails', async (_name, error) => {
    answer = { error };
    const failure = await readTreasury();
    expect(isError(failure, 'CALL_EXCEPTION')).toBe(true);
    expect([isContractRevert(failure), isContractRefusal(failure)]).toEqual([false, false]);
  });

  it.each([
    ['with data', { code: 3, message: 'execution reverted', data: '0x12345678' }],
    ['with empty data', { code: 3, message: 'execution reverted', data: '0x' }],
    ['without data', { code: -32000, message: 'execution reverted' }],
    [
      'inside the error of a proxy',
      { code: -32603, message: 'failed', data: { message: 'VM Exception: revert' } },
    ],
  ])('takes a revert %s for a refusal', async (_name, error) => {
    answer = { error };
    const refusal = await readTreasury();
    expect([isContractRevert(refusal), isContractRefusal(refusal)]).toEqual([true, true]);
  });

  it('takes an answer of the contract that cannot be read for a refusal, but not for a revert', async () => {
    answer = { result: '0x' };
    const refusal = await readTreasury();
    expect([isContractRevert(refusal), isContractRefusal(refusal)]).toEqual([false, true]);
  });

  it('takes an answer without a result for a node that fails', async () => {
    answer = '[]';
    const failure = await readTreasury();
    expect([isContractRevert(failure), isContractRefusal(failure)]).toEqual([false, false]);
  });
});
