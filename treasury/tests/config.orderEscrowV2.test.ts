// A module of its own, so its constants do not meet those of the other config tests.
export {};

const V1 = `0x${'e1'.repeat(20)}`;
const V2 = `0x${'E2'.repeat(20)}`;
const CODEHASH = `0x${'Ab'.repeat(32)}`;
const INDEXER = 'http://localhost:4351/graphql';
const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  PORT: '3200',
  DB_HOST: 'localhost',
  DB_PORT: '5432',
  DB_NAME: 'agroasys_treasury',
  DB_USER: 'postgres',
  DB_PASSWORD: 'postgres',
  DB_SSL_MODE: 'disable',
  INDEXER_GRAPHQL_URL: 'http://localhost:4350/graphql',
  AUTH_ENABLED: 'false',
  SETTLEMENT_RUNTIME: 'base-sepolia',
  RPC_URL: 'http://127.0.0.1:8545',
  TREASURY_ESCROW_ADDRESS: V1,
  TREASURY_USDC_ADDRESS: `0x${'cc'.repeat(20)}`,
};

describe('Order Escrow V2 accounting config', () => {
  const original = process.env;
  afterEach(() => {
    process.env = original;
    jest.resetModules();
  });

  function load(overrides: Record<string, string>) {
    process.env = { ...original, ...BASE_ENV, ...overrides };
    let found: unknown;
    jest.isolateModules(() => {
      found = (jest.requireActual('../src/config') as typeof import('../src/config')).config
        .orderEscrowV2;
    });
    return found;
  }

  it('is off until it is configured', () => expect(load({})).toBeNull());

  it('names the escrow and its own indexer', () =>
    expect(
      load({
        TREASURY_ORDER_ESCROW_V2_ADDRESS: V2,
        TREASURY_ORDER_ESCROW_V2_INDEXER_GRAPHQL_URL: INDEXER,
        TREASURY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK: '120',
        TREASURY_ORDER_ESCROW_V2_CODEHASH: CODEHASH,
      }),
    ).toEqual({
      escrowAddress: V2.toLowerCase(),
      indexerGraphqlUrl: INDEXER,
      deploymentBlock: 120,
      codehash: CODEHASH.toLowerCase(),
    }));

  it.each([
    ['only the escrow', { TREASURY_ORDER_ESCROW_V2_ADDRESS: V2 }, 'set together'],
    ['only the indexer', { TREASURY_ORDER_ESCROW_V2_INDEXER_GRAPHQL_URL: INDEXER }, 'set together'],
    [
      'a missing code hash',
      {
        TREASURY_ORDER_ESCROW_V2_ADDRESS: V2,
        TREASURY_ORDER_ESCROW_V2_INDEXER_GRAPHQL_URL: INDEXER,
        TREASURY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK: '120',
      },
      'set together',
    ],
    [
      'a code hash that is not a hash',
      {
        TREASURY_ORDER_ESCROW_V2_ADDRESS: V2,
        TREASURY_ORDER_ESCROW_V2_INDEXER_GRAPHQL_URL: INDEXER,
        TREASURY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK: '120',
        TREASURY_ORDER_ESCROW_V2_CODEHASH: '0x12',
      },
      'CODEHASH',
    ],
    [
      'a missing deployment block',
      {
        TREASURY_ORDER_ESCROW_V2_CODEHASH: CODEHASH,
        TREASURY_ORDER_ESCROW_V2_ADDRESS: V2,
        TREASURY_ORDER_ESCROW_V2_INDEXER_GRAPHQL_URL: INDEXER,
      },
      'set together',
    ],
    [
      'a deployment block that is not a block number',
      {
        TREASURY_ORDER_ESCROW_V2_ADDRESS: V2,
        TREASURY_ORDER_ESCROW_V2_INDEXER_GRAPHQL_URL: INDEXER,
        TREASURY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK: '0x10',
        TREASURY_ORDER_ESCROW_V2_CODEHASH: CODEHASH,
      },
      'DEPLOYMENT_BLOCK',
    ],
    [
      'the version 1 escrow',
      {
        TREASURY_ORDER_ESCROW_V2_DEPLOYMENT_BLOCK: '120',
        TREASURY_ORDER_ESCROW_V2_CODEHASH: CODEHASH,
        TREASURY_ORDER_ESCROW_V2_ADDRESS: V1,
        TREASURY_ORDER_ESCROW_V2_INDEXER_GRAPHQL_URL: INDEXER,
      },
      'separate escrow',
    ],
  ])('refuses %s', (_, given, message) => expect(() => load(given)).toThrow(message));
});
