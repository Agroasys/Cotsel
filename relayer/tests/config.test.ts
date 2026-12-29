import { loadRelayerConfig } from '../src/config';
import { relayerWallet } from './helpers';

const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'production',
  PORT: '3300',
  RELAYER_API_KEYS_JSON:
    '{"id":"gateway","secret":"test-secret-at-least-thirty-two-bytes","active":true}',
  RELAYER_AUTH_MAX_SKEW_SECONDS: '300',
  RELAYER_AUTH_NONCE_TTL_SECONDS: '600',
  RELAYER_CHAIN_ID: '84532',
  RELAYER_ESCROW_ADDRESS: '0x1000000000000000000000000000000000000001',
  RELAYER_KMS_EXPECTED_ADDRESS: relayerWallet.address,
  RELAYER_KMS_KEY_ID: 'alias/cotsel-staging-relayer-signer',
  RELAYER_REDIS_URL: 'rediss://redis.example.test:6379',
  RELAYER_SIGNER_CUSTODY_MODE: 'kms',
  RELAYER_USDC_ADDRESS: '0x2000000000000000000000000000000000000002',
};

function withEnv(overrides: Record<string, string | undefined>, callback: () => void): void {
  const snapshot = { ...process.env };
  process.env = { ...snapshot, ...BASE_ENV };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    callback();
  } finally {
    process.env = snapshot;
  }
}

test('loads a production KMS-only relayer configuration', () => {
  withEnv({}, () => {
    expect(loadRelayerConfig()).toMatchObject({
      chainId: 84532,
      kmsExpectedAddress: relayerWallet.address,
      kmsKeyId: 'alias/cotsel-staging-relayer-signer',
      nodeEnv: 'production',
    });
  });
});

test.each([
  ['raw custody mode', { RELAYER_SIGNER_CUSTODY_MODE: 'raw_private_key' }],
  ['private key material', { RELAYER_PRIVATE_KEY: `0x${'1'.repeat(64)}` }],
  ['missing Redis replay store', { RELAYER_REDIS_URL: undefined }],
  ['plaintext Redis replay store', { RELAYER_REDIS_URL: 'redis://redis.example.test:6379' }],
  ['wrong expected address', { RELAYER_KMS_EXPECTED_ADDRESS: 'not-an-address' }],
] as const)('rejects %s', (_name, overrides) => {
  withEnv(overrides, () => expect(() => loadRelayerConfig()).toThrow());
});

test.each(['staging', 'production', 'Staging'])(
  'rejects %s with a development NODE_ENV before selecting local Redis policy',
  (profile) => {
    withEnv(
      {
        COTSEL_ENVIRONMENT: profile,
        NODE_ENV: 'development',
        RELAYER_REDIS_URL: 'redis://localhost:6379',
      },
      () => {
        expect(() => loadRelayerConfig()).toThrow(
          `NODE_ENV must be production when COTSEL_ENVIRONMENT=${profile.toLowerCase()}`,
        );
      },
    );
  },
);

test('new-trade signing starts stopped, preserves an explicit open policy, and rejects ambiguous input', () => {
  withEnv({ RELAYER_NEW_TRADE_INTAKE_PAUSED: undefined }, () => {
    expect(loadRelayerConfig().newTradeIntakePaused).toBe(true);
  });
  withEnv({ RELAYER_NEW_TRADE_INTAKE_PAUSED: 'false' }, () => {
    expect(loadRelayerConfig().newTradeIntakePaused).toBe(false);
  });
  withEnv({ RELAYER_NEW_TRADE_INTAKE_PAUSED: 'sometimes' }, () => {
    expect(() => loadRelayerConfig()).toThrow('must be true or false');
  });
});

test('the order escrow of version 2 is optional and differs from the other contracts', () => {
  withEnv({}, () => expect(loadRelayerConfig().orderEscrowV2).toBeUndefined());
  const escrowAddress = '0x3000000000000000000000000000000000000003';
  const codehash = `0x${'c'.repeat(64)}`;
  const complete = {
    RELAYER_ORDER_ESCROW_V2_ADDRESS: escrowAddress,
    RELAYER_ORDER_ESCROW_V2_CODEHASH: `0x${'C'.repeat(64)}`,
    RELAYER_ORDER_ESCROW_V2_RPC_URL: 'https://rpc.example.test',
  };
  const { RELAYER_ORDER_ESCROW_V2_RPC_URL: rpcUrl } = complete;
  withEnv(complete, () =>
    expect(loadRelayerConfig().orderEscrowV2).toEqual({ escrowAddress, codehash, rpcUrl }),
  );
  const refused = (changes: Record<string, string>, message: string) =>
    withEnv({ ...complete, ...changes }, () => expect(() => loadRelayerConfig()).toThrow(message));
  refused({ RELAYER_ORDER_ESCROW_V2_ADDRESS: BASE_ENV.RELAYER_USDC_ADDRESS }, 'must differ');
  // An address without its code hash or its node would be trusted without a check.
  for (const name of Object.keys(complete)) refused({ [name]: '' }, `${name} is required`);
  refused({ RELAYER_ORDER_ESCROW_V2_CODEHASH: '0xabc' }, '32-byte hash');
  refused({ RELAYER_ORDER_ESCROW_V2_RPC_URL: 'http://rpc.example.test' }, 'https://');
});
