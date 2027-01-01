/** SPDX-License-Identifier: Apache-2.0 */
import { ChainPostureService } from '../src/core/chainPosture';
import type { IndexerDiagnostic } from '../src/core/operationsDiagnosticsService';
import type { RpcObserver } from '../src/core/rpcObservation';
import { baseTestGatewayConfig } from './support/testConfig';

const hash = (digit: string) => `0x${digit.repeat(64)}`;
const config = {
  ...baseTestGatewayConfig,
  chainId: 31337,
  rpcUrl: 'https://primary.example/secret-key',
  rpcFallbackUrls: ['https://fallback.example/secret-key'],
};
const checkpoint = {
  chainId: '31337',
  escrowAddress: config.escrowAddress,
  blockNumber: '90',
  blockHash: hash('9'),
};
const indexer = (value: typeof checkpoint | null = checkpoint) =>
  jest.fn(async () => ({ checkpoint: value }) as IndexerDiagnostic);

interface FakeNode {
  chainId?: string;
  code?: string;
  finalized?: number;
  hashes?: Record<number, string>;
  down?: boolean;
}

function network(nodes: Record<string, FakeNode>): RpcObserver {
  return async (url, method, params) => {
    const node = nodes[new URL(url).hostname.split('.')[0]];
    if (node.down) throw new Error(`connect ECONNREFUSED ${url}`);
    const finalized = node.finalized ?? 100;
    if (method === 'eth_chainId') return node.chainId ?? '0x7a69';
    if (method === 'eth_blockNumber') return `0x${(finalized + 5).toString(16)}`;
    if (method === 'eth_getCode') return node.code ?? '0x60';
    const block = params[0] === 'finalized' ? finalized : Number(params[0]);
    return { number: `0x${block.toString(16)}`, hash: node.hashes?.[block] ?? hash('9') };
  };
}
const read = (nodes: Record<string, FakeNode>, readIndexer = indexer()) =>
  new ChainPostureService(config, readIndexer, network(nodes)).getChainPosture();

describe('chain posture', () => {
  test('does not count two URLs of one host as agreement', async () => {
    const service = new ChainPostureService(
      { ...config, rpcFallbackUrls: ['https://primary.example/other-key'] },
      indexer(),
      network({ primary: {} }),
    );
    expect(await service.getChainPosture()).toMatchObject({ agreement: 'not_compared' });
  });

  test('compares providers at a block both report as final and measures lag to the highest one', async () => {
    const posture = await read({ primary: { finalized: 100 }, fallback: { finalized: 97 } });
    expect(posture).toMatchObject({ agreement: 'agreed', comparedBlock: '97' });
    expect(posture.providers.map((row) => row.comparedHash)).toEqual([hash('9'), hash('9')]);
    expect(posture.indexer).toEqual({
      checkpointBlock: '90',
      finalizedBlock: '100',
      lagBlocks: '10',
      canonical: true,
    });
  });

  test('reports a fork instead of choosing a side', async () => {
    const posture = await read({ primary: {}, fallback: { hashes: { 100: hash('a') } } });
    expect(posture.agreement).toBe('diverged');
    expect(posture.providers.map((row) => row.comparedHash)).toEqual([hash('9'), hash('a')]);
  });

  test('flags a checkpoint that one provider holds under another hash', async () => {
    const posture = await read({ primary: {}, fallback: { hashes: { 90: hash('b') } } });
    expect(posture).toMatchObject({ agreement: 'agreed', indexer: { canonical: false } });
  });

  test.each([
    ['unavailable', { down: true }],
    ['wrong_chain', { chainId: '0x1' }],
    ['contract_missing', { code: '0x' }],
  ] as const)('never counts a %s provider as agreement', async (state, fallback) => {
    const posture = await read({ primary: {}, fallback });
    expect(posture.agreement).toBe('not_compared');
    expect(posture.providers[1]).toMatchObject({ label: 'Fallback 1', state, comparedHash: null });
  });

  test('stays readable, without URLs, when every provider and the indexer fail', async () => {
    const posture = await read(
      { primary: { down: true }, fallback: { down: true } },
      indexer(null),
    );
    expect(posture).toMatchObject({
      agreement: 'not_compared',
      comparedBlock: null,
      indexer: { lagBlocks: null, canonical: null },
    });
    expect(JSON.stringify(posture)).not.toMatch(/example|secret-key/);
  });
});
