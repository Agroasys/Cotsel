import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { selectEscrowDecoder } from '../lib/escrowDecoder.js';
import { contractInterface, orderEscrowV2Interface } from '../lib/abi.js';
import { ESCROW_ABI_FINGERPRINT, ORDER_ESCROW_V2_ABI_FINGERPRINT } from '../lib/preflight.js';

const demo = JSON.parse(
  readFileSync(new URL('../../integration/base-sepolia-demo-contract.json', import.meta.url)),
);
const config = {
  cotselEnvironment: 'staging',
  chainId: demo.chainId,
  contractAddress: demo.address,
  startBlock: demo.deploymentBlock,
  expectedContractCodehash: demo.runtimeCodehash,
  expectedAbiFingerprint: demo.indexerAbiFingerprint,
  verifyStartBlockCode: true,
};

test('the pinned staging decoder uses the 49 original event layouts and rejects new topics', () => {
  const selected = selectEscrowDecoder(config);
  assert.equal(selected.fingerprint, demo.indexerAbiFingerprint);
  assert.equal(selected.decoder.fragments.length, 49);
  for (const name of ['TreasurySweepExecuted', 'UnpauseProposalBound']) {
    const topic = contractInterface.getEvent(name).topicHash;
    assert.equal(selected.decoder.parseLog({ topics: [topic], data: '0x' }), null);
  }
  assert.equal(selected.decoder.parseLog({ topics: ['0x' + '12'.repeat(32)], data: '0x' }), null);
  assert.notEqual(selected.fingerprint, ESCROW_ABI_FINGERPRINT);
});

test('staging cannot substitute another identity, disable historical verification or use a newer ABI', () => {
  for (const change of [
    { cotselEnvironment: 'production' },
    { protocolVersion: 'order_v2' },
    { cotselEnvironment: 'local' },
    { chainId: 1 },
    { startBlock: config.startBlock + 1 },
    { verifyStartBlockCode: false },
    { expectedContractCodehash: null },
    { expectedContractCodehash: '0x' + 'ab'.repeat(32) },
    { expectedAbiFingerprint: ESCROW_ABI_FINGERPRINT },
    { expectedAbiFingerprint: null },
  ])
    assert.throws(() => selectEscrowDecoder({ ...config, ...change }), /demo/i);
  const regular = selectEscrowDecoder({ ...config, contractAddress: '0x' + '11'.repeat(20) });
  assert.equal(regular.decoder, contractInterface);
  assert.equal(regular.fingerprint, ESCROW_ABI_FINGERPRINT);
});

test('a newer contract event halts projection and records the demo fingerprint', async (t) => {
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = {
    ...original,
    NODE_ENV: 'production',
    COTSEL_ENVIRONMENT: 'staging',
    DB_HOST: 'localhost',
    DB_NAME: 'indexer_test',
    DB_PORT: '5432',
    DB_USER: 'test',
    DB_PASSWORD: 'test',
    DB_SSL_MODE: 'verify-full',
    RPC_ENDPOINT: 'http://127.0.0.1:18545',
    RATE_LIMIT: '1',
    FINALITY_CONFIRMATION_BLOCKS: '1',
    NOTIFICATIONS_ENABLED: 'false',
    DEMO_INDEXER_ALERTS_DISABLED: 'true',
    CHAIN_ID: String(config.chainId),
    START_BLOCK: String(config.startBlock),
    CONTRACT_ADDRESS: config.contractAddress,
    EXPECTED_ABI_FINGERPRINT: config.expectedAbiFingerprint,
    EXPECTED_CONTRACT_CODEHASH: config.expectedContractCodehash,
    VERIFY_START_BLOCK_CODE: 'true',
  };
  const { processBatch } = await import('../lib/main.js');
  const { createEmptyOverviewCounters } = await import('../lib/overviewAggregate.js');
  const raw = {
    ...contractInterface.encodeEventLog('TreasurySweepExecuted', ['0x' + 'af'.repeat(32)]),
    address: config.contractAddress,
    logIndex: 2,
    transactionIndex: 1,
    getTransaction: () => ({ hash: '0x' + 'cd'.repeat(32) }),
  };
  const retained = [];
  await assert.rejects(
    processBatch(
      {
        blocks: [
          {
            header: { height: config.startBlock + 1, hash: '0xblock', timestamp: 1000 },
            logs: [raw],
          },
        ],
        store: {
          get: async () => createEmptyOverviewCounters(),
          upsert: () => assert.fail('unexpected projection'),
        },
        log: { info() {}, error() {} },
      },
      {
        quarantine: { recordPoisonLog: async (entry) => retained.push(entry) },
        alerts: { poisonLogDetected: async () => {} },
        logger: { error() {} },
      },
    ),
  );
  assert.equal(retained.length, 1);
  assert.equal(retained[0].reason, 'UNDECODABLE');
  assert.equal(retained[0].abiFingerprint, config.expectedAbiFingerprint);
  assert.deepEqual(retained[0].topics, raw.topics);
});

test('an order V2 deployment selects its own decoder and startup fingerprint', () => {
  const selected = selectEscrowDecoder({
    ...config,
    protocolVersion: 'order_v2',
    contractAddress: '0x' + '11'.repeat(20),
    expectedAbiFingerprint: ORDER_ESCROW_V2_ABI_FINGERPRINT,
  });
  assert.equal(selected.decoder, orderEscrowV2Interface);
  assert.equal(selected.fingerprint, ORDER_ESCROW_V2_ABI_FINGERPRINT);
});
