import express from 'express';
import { AddressInfo } from 'node:net';
import { createHttpRateLimiter } from '@agroasys/shared-edge';
jest.mock('../src/middleware/middleware', () => ({
  authMiddleware(req: express.Request, res: express.Response, _next: express.NextFunction) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
  },
  hmacMiddleware(_req: express.Request, _res: express.Response, next: express.NextFunction) {
    next();
  },
}));
import { createRouter } from '../src/api/routes';
import { oracleRateLimitPolicy } from '../src/httpSecurity';

async function withServer(
  app: express.Express,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

async function request(baseUrl: string, path: string, init?: RequestInit) {
  return fetch(`${baseUrl}${path}`, init);
}

describe('oracle rate-limit wiring', () => {
  test('order instructions stay bounded without the shared limiter', async () => {
    const app = express();
    app.use('/api/oracle', createRouter({} as never));
    await withServer(app, async (baseUrl) => {
      const paths = ['', '/status', '/cancel'].map((end) => `/api/oracle/order-v2/actions${end}`);
      for (let sent = 0; sent < 120; sent += 1) {
        const { status } = await request(baseUrl, paths[sent % 3], { method: 'POST' });
        expect(status).toBe(401);
      }
      for (const path of paths) {
        expect((await request(baseUrl, path, { method: 'POST' })).status).toBe(429);
      }
    });
  });

  test('mutation routes are throttled more tightly than health routes', async () => {
    const limiter = await createHttpRateLimiter({
      enabled: true,
      nodeEnv: 'development',
      keyPrefix: 'oracle-test',
      classifyRoute: oracleRateLimitPolicy,
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/oracle',
      limiter.middleware,
      createRouter({} as never, async () => ({ ready: true, dependencies: [] })),
    );

    try {
      await withServer(app, async (baseUrl) => {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const response = await request(baseUrl, '/api/oracle/release-stage1', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tradeId: 'trade-1', requestId: 'req-1' }),
          });
          expect(response.status).toBe(401);
        }

        const blocked = await request(baseUrl, '/api/oracle/release-stage1', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tradeId: 'trade-1', requestId: 'req-1' }),
        });
        expect(blocked.status).toBe(429);

        for (let attempt = 0; attempt < 21; attempt += 1) {
          const response = await request(baseUrl, '/api/oracle/health');
          expect(response.status).toBe(200);
        }
      });
    } finally {
      await limiter.close();
    }
  });
});

test('version polling cannot exhaust the financial-action rate bucket', async () => {
  const limiter = await createHttpRateLimiter({
    enabled: true,
    nodeEnv: 'development',
    keyPrefix: 'version-isolation',
    classifyRoute: oracleRateLimitPolicy,
  });
  const app = express();
  app.use('/api/oracle', limiter.middleware, createRouter({} as never));
  try {
    await withServer(app, async (baseUrl) => {
      for (let index = 0; index < 20; index += 1) {
        expect((await request(baseUrl, '/api/oracle/version')).status).toBe(401);
      }
      expect((await request(baseUrl, '/api/oracle/version')).status).toBe(429);
      expect(
        (await request(baseUrl, '/api/oracle/release-stage1', { method: 'POST' })).status,
      ).toBe(401);
      expect((await request(baseUrl, '/api/oracle/health')).status).toBe(200);
    });
  } finally {
    await limiter.close();
  }
});

test.each(['actions', 'actions/status', 'actions/cancel'])(
  'order-v2/%s is throttled before authentication',
  async (route) => {
    const limiter = await createHttpRateLimiter({
      enabled: true,
      nodeEnv: 'development',
      keyPrefix: `order-v2-${route}`,
      classifyRoute: oracleRateLimitPolicy,
    });
    const app = express();
    app.use('/api/oracle', limiter.middleware, createRouter({} as never));
    try {
      await withServer(app, async (baseUrl) => {
        const statuses: number[] = [];
        for (let index = 0; index < 21; index += 1)
          statuses.push(
            (await request(baseUrl, `/api/oracle/order-v2/${route}`, { method: 'POST' })).status,
          );
        // 401 comes from authentication, so the last request never reached it.
        expect(statuses).toEqual([...Array<number>(20).fill(401), 429]);
      });
    } finally {
      await limiter.close();
    }
  },
);

test('production rejects an enabled limiter without Redis', async () => {
  await expect(
    createHttpRateLimiter({
      enabled: true,
      nodeEnv: 'production',
      keyPrefix: 'oracle',
      classifyRoute: oracleRateLimitPolicy,
    }),
  ).rejects.toThrow('ORACLE_RATE_LIMIT_REDIS_URL is required');
});

const redisUrl = process.env.ORACLE_RATE_LIMIT_TEST_REDIS_URL;
const productionRedisTest = redisUrl ? test : test.skip;
productionRedisTest.each(['actions', 'actions/status', 'actions/cancel'])(
  'production Redis shares the order-v2/%s limit across replicas',
  async (route) => {
    const keyPrefix = `oracle-production-test-${route.replace('/', '-')}-${Date.now()}`;
    const options = {
      enabled: true,
      nodeEnv: 'production',
      redisUrl,
      keyPrefix,
      classifyRoute: oracleRateLimitPolicy,
    };
    const first = await createHttpRateLimiter(options);
    const second = await createHttpRateLimiter(options);
    expect(first.mode).toBe('redis');
    expect(second.mode).toBe('redis');
    const makeApp = (middleware: typeof first.middleware) => {
      const app = express();
      app.use('/api/oracle', middleware, createRouter({} as never));
      return app;
    };
    try {
      await withServer(makeApp(first.middleware), async (firstUrl) => {
        await withServer(makeApp(second.middleware), async (secondUrl) => {
          for (let index = 0; index < 20; index += 1) {
            const url = index % 2 === 0 ? firstUrl : secondUrl;
            expect(
              (await request(url, `/api/oracle/order-v2/${route}`, { method: 'POST' })).status,
            ).toBe(401);
          }
          expect(
            (await request(secondUrl, `/api/oracle/order-v2/${route}`, { method: 'POST' })).status,
          ).toBe(429);
        });
      });
    } finally {
      await first.close();
      await second.close();
    }
  },
  20_000,
);
