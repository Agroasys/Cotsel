import path from 'path';

const BASE_ENV: Record<string, string> = {
  PORT: '3601',
  API_KEY: 'oracle-api-key',
  HMAC_SECRET: 'oracle-hmac-secret',
  ESCROW_ADDRESS: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
  USDC_ADDRESS: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  ORACLE_PRIVATE_KEY: '0x0123456789012345678901234567890123456789012345678901234567890123',
  DB_HOST: 'localhost',
  DB_PORT: '5432',
  DB_NAME: 'oracle',
  DB_USER: 'postgres',
  DB_PASSWORD: 'postgres',
  INDEXER_GRAPHQL_URL: 'https://indexer.example.com/graphql',
  INDEXER_GQL_TIMEOUT_MS: '10000',
  RETRY_ATTEMPTS: '3',
  RETRY_DELAY: '1000',
  HMAC_NONCE_TTL_SECONDS: '600',
  NOTIFICATIONS_ENABLED: 'false',
  NOTIFICATIONS_WEBHOOK_URL: '',
  NOTIFICATIONS_COOLDOWN_MS: '300000',
  NOTIFICATIONS_REQUEST_TIMEOUT_MS: '5000',
  ORACLE_MANUAL_APPROVAL_ENABLED: 'false',
};

function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const snapshot = process.env;
  process.env = { ...snapshot, ...BASE_ENV };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
      continue;
    }

    process.env[key] = value;
  }

  try {
    fn();
  } finally {
    process.env = snapshot;
    jest.resetModules();
  }
}

function loadConfigModule(): typeof import('./config') {
  const modulePath = path.resolve(__dirname, './config');
  jest.resetModules();
  let loaded!: typeof import('./config');
  jest.isolateModules(() => {
    loaded = jest.requireActual(modulePath) as typeof import('./config');
  });
  return loaded;
}

describe('INDEXER_GQL_TIMEOUT_MS validation', () => {
  test('rejects value below 1000', () => {
    withEnv({ INDEXER_GQL_TIMEOUT_MS: '999' }, () => {
      expect(() => loadConfigModule()).toThrow(
        'INDEXER_GQL_TIMEOUT_MS must be between 1000 and 60000',
      );
    });
  });

  test('rejects value above 60000', () => {
    withEnv({ INDEXER_GQL_TIMEOUT_MS: '60001' }, () => {
      expect(() => loadConfigModule()).toThrow(
        'INDEXER_GQL_TIMEOUT_MS must be between 1000 and 60000',
      );
    });
  });
});

describe('oracle runtime config', () => {
  test.each(['staging', 'production', 'Staging', ' PRODUCTION '])(
    '%s cannot bypass production controls with a development NODE_ENV',
    (environment) => {
      withEnv({ COTSEL_ENVIRONMENT: environment, NODE_ENV: 'development' }, () => {
        expect(() => loadConfigModule()).toThrow(
          `NODE_ENV must be production when COTSEL_ENVIRONMENT=${environment.trim().toLowerCase()}`,
        );
      });
    },
  );

  test('resolves base-sepolia defaults from settlement runtime key', () => {
    withEnv(
      {
        SETTLEMENT_RUNTIME: 'base-sepolia',
        RPC_URL: undefined,
        RPC_FALLBACK_URLS: undefined,
        CHAIN_ID: undefined,
        EXPLORER_BASE_URL: undefined,
        USDC_ADDRESS: undefined,
      },
      () => {
        const { loadConfig } = loadConfigModule();
        const config = loadConfig();

        expect(config.settlementRuntimeKey).toBe('base-sepolia');
        expect(config.networkName).toBe('Base Sepolia');
        expect(config.chainId).toBe(84532);
        expect(config.rpcUrl).toBe('https://sepolia.base.org');
        expect(config.explorerBaseUrl).toBe('https://sepolia-explorer.base.org/tx/');
        expect(config.escrowAddress).toBe('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
        expect(config.usdcAddress).toBe('0x036CbD53842c5426634e7929541eC2318f3dCF7e');
      },
    );
  });

  test('browser no-origin CORS is disabled by default', () => {
    withEnv(
      {
        SETTLEMENT_RUNTIME: 'base-sepolia',
        RPC_URL: undefined,
        RPC_FALLBACK_URLS: undefined,
        CHAIN_ID: undefined,
        EXPLORER_BASE_URL: undefined,
        USDC_ADDRESS: undefined,
      },
      () => {
        const { loadConfig } = loadConfigModule();
        const config = loadConfig();
        expect(config.corsAllowNoOrigin).toBe(false);
      },
    );
  });
});

describe('oracle signer custody', () => {
  const RUNTIME_ENV = {
    SETTLEMENT_RUNTIME: 'base-sepolia',
    RPC_URL: undefined,
    RPC_FALLBACK_URLS: undefined,
    CHAIN_ID: undefined,
    EXPLORER_BASE_URL: undefined,
    USDC_ADDRESS: undefined,
  };

  test('defaults to raw_private_key custody', () => {
    withEnv({ ...RUNTIME_ENV }, () => {
      const config = loadConfigModule().loadConfig();
      expect(config.oracleSignerCustodyMode).toBe('raw_private_key');
      expect(config.oraclePrivateKey).toBe(BASE_ENV.ORACLE_PRIVATE_KEY);
    });
  });

  test('rejects an unknown custody mode', () => {
    withEnv({ ORACLE_SIGNER_CUSTODY_MODE: 'smart_wallet' }, () => {
      expect(() => loadConfigModule().loadConfig()).toThrow(
        'ORACLE_SIGNER_CUSTODY_MODE must be raw_private_key, kms, or mpc',
      );
    });
  });

  test('kms custody requires a KMS key identity', () => {
    withEnv({ ORACLE_SIGNER_CUSTODY_MODE: 'kms', ORACLE_PRIVATE_KEY: undefined }, () => {
      expect(() => loadConfigModule().loadConfig()).toThrow(
        'ORACLE_KMS_KEY_ID is required when ORACLE_SIGNER_CUSTODY_MODE is kms',
      );
    });
  });

  test('mpc custody rejects an insecure managed signer url', () => {
    withEnv(
      {
        ORACLE_SIGNER_CUSTODY_MODE: 'mpc',
        ORACLE_PRIVATE_KEY: undefined,
        ORACLE_MANAGED_SIGNER_URL: 'http://signer.internal',
        ORACLE_MANAGED_SIGNER_API_KEY: 'signer-token',
      },
      () => {
        expect(() => loadConfigModule().loadConfig()).toThrow(
          'Managed Oracle signer custody requires an https ORACLE_MANAGED_SIGNER_URL',
        );
      },
    );
  });

  test('mpc custody rejects missing managed signer authentication', () => {
    withEnv(
      {
        ORACLE_SIGNER_CUSTODY_MODE: 'mpc',
        ORACLE_PRIVATE_KEY: undefined,
        ORACLE_MANAGED_SIGNER_URL: 'https://signer.internal',
        ORACLE_MANAGED_SIGNER_API_KEY: undefined,
      },
      () => {
        expect(() => loadConfigModule().loadConfig()).toThrow(
          'Managed Oracle signer custody requires ORACLE_MANAGED_SIGNER_API_KEY',
        );
      },
    );
  });

  const kmsEnv = {
    ...RUNTIME_ENV,
    ORACLE_SIGNER_CUSTODY_MODE: 'kms',
    ORACLE_PRIVATE_KEY: undefined,
    ORACLE_KMS_KEY_ID: 'alias/cotsel-staging-oracle',
    ORACLE_KMS_EXPECTED_ADDRESS: '0x1111111111111111111111111111111111111111',
    ORACLE_SIGNING_POLICY_JSON: JSON.stringify({
      expectedSignerAddress: '0x1111111111111111111111111111111111111111',
      transactionTypes: [0, 2],
      maxGasLimit: '100000',
      maxFeePerGasWei: '1000000000',
      maxNativeCostWei: '100000000000000',
    }),
  };

  test('kms custody refuses a signing policy for another signer', () => {
    withEnv({ ...kmsEnv, ORACLE_KMS_EXPECTED_ADDRESS: '0x' + '22'.repeat(20) }, () => {
      expect(() => loadConfigModule().loadConfig()).toThrow(
        'Oracle KMS identity must match ORACLE_SIGNING_POLICY_JSON',
      );
    });
  });

  test('kms custody resolves a direct AWS KMS identity without a private key', () => {
    withEnv(kmsEnv, () => {
      const config = loadConfigModule().loadConfig();
      expect(config.oracleSignerCustodyMode).toBe('kms');
      expect(config.oraclePrivateKey).toBeUndefined();
      expect(config.oracleKmsKeyId).toBe('alias/cotsel-staging-oracle');
      expect(config.oracleKmsExpectedAddress).toBe('0x1111111111111111111111111111111111111111');
    });
  });

  test('production rejects raw Oracle private-key custody without confusing staging NODE_ENV', () => {
    withEnv(
      {
        ...RUNTIME_ENV,
        NODE_ENV: 'production',
        COTSEL_ENVIRONMENT: 'staging',
        ORACLE_SIGNER_CUSTODY_MODE: 'raw_private_key',
      },
      () => expect(loadConfigModule().loadConfig().oracleSignerCustodyMode).toBe('raw_private_key'),
    );
    withEnv(
      {
        ...RUNTIME_ENV,
        NODE_ENV: 'production',
        COTSEL_ENVIRONMENT: 'production',
        ORACLE_SIGNER_CUSTODY_MODE: 'raw_private_key',
      },
      () => {
        expect(() => loadConfigModule().loadConfig()).toThrow(
          'Production Oracle must use KMS/MPC signer custody',
        );
      },
    );
  });
});
