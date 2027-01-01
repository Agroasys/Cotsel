/** SPDX-License-Identifier: Apache-2.0 */
import { fetchSigner } from './signerHttps';
import type { GatewayConfig } from '../config/gatewayConfig';
import type { DownstreamServiceOrchestrator } from './serviceOrchestrator';

export interface ServiceVersionObservation {
  key: string;
  version: { version: string; commitSha: string | null; buildTime: string | null } | null;
  versionState: 'available' | 'unavailable';
  reason?: 'not_applicable' | 'not_configured' | 'owner_unavailable';
}
export interface OperationsVersionsReader {
  read(): Promise<ServiceVersionObservation[]>;
}

const VERSION_PATHS = {
  oracle: '/api/oracle/version',
  treasury: '/api/treasury/v1/version',
  ricardian: '/api/ricardian/v1/version',
} as const;

/** Version destinations come exclusively from the configured owner routes. */
export class OperationsServiceVersions implements OperationsVersionsReader {
  constructor(
    private readonly config: Pick<
      GatewayConfig,
      | 'indexerCoverageUrl'
      | 'reconciliationBaseUrl'
      | 'authBaseUrl'
      | 'indexerRequestTimeoutMs'
      | 'gaslessManagedSignerUrl'
      | 'gaslessManagedSignerCaPem'
    >,
    private readonly orchestrator: DownstreamServiceOrchestrator,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async read(): Promise<ServiceVersionObservation[]> {
    const authenticated = Object.entries(VERSION_PATHS).map(([key, path]) =>
      this.observe(key, () =>
        this.orchestrator.fetch(key as keyof typeof VERSION_PATHS, {
          method: 'GET',
          path,
          readOnly: true,
          authenticated: true,
          retryBudget: 0,
          operation: `${key}:version`,
        }),
      ),
    );
    return Promise.all([
      ...authenticated,
      this.readPrivate('indexer', this.config.indexerCoverageUrl, '/version', true),
      this.readPrivate('reconciliation', this.config.reconciliationBaseUrl, '/version'),
      this.readPrivate('auth', this.config.authBaseUrl, '/api/auth/v1/version'),
      this.readPrivate('relayer', this.config.gaslessManagedSignerUrl, '/api/relayer/version'),
      Promise.resolve({
        key: 'notifications',
        version: null,
        versionState: 'unavailable' as const,
        reason: 'not_applicable' as const,
      }),
    ]);
  }

  private readPrivate(
    key: string,
    base: string | undefined,
    path: string,
    replace = false,
  ): Promise<ServiceVersionObservation> {
    if (!base)
      return Promise.resolve({
        key,
        version: null,
        versionState: 'unavailable',
        reason: 'not_configured',
      });
    return this.observe(key, (signal) => {
      const url = new URL(base);
      url.pathname = replace
        ? url.pathname.replace(/\/coverage\/?$/, path)
        : `${url.pathname.replace(/\/$/, '')}${path}`;
      url.search = '';
      const options = {
        signal,
        redirect: 'error' as const,
        headers: { accept: 'application/json' },
      };
      if (key === 'relayer' && this.config.gaslessManagedSignerCaPem) {
        return fetchSigner(url.toString(), options, this.config.gaslessManagedSignerCaPem);
      }
      return this.fetcher(url, {
        signal,
        redirect: 'error',
        headers: { accept: 'application/json' },
      });
    });
  }

  private async observe(
    key: string,
    load: (signal: AbortSignal) => Promise<Response>,
  ): Promise<ServiceVersionObservation> {
    const unavailable: ServiceVersionObservation = {
      key,
      version: null,
      versionState: 'unavailable',
      reason: 'owner_unavailable',
    };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async (): Promise<ServiceVersionObservation> => {
          const response = await load(controller.signal);
          if (!response.ok) return unavailable;
          const body = (await response.json()) as Record<string, unknown>;
          if (!body || body.service !== key || !body.version || typeof body.version !== 'object')
            return unavailable;
          const value = body.version as Record<string, unknown>;
          if (typeof value.version !== 'string' || !/^[a-zA-Z0-9.+-]{1,100}$/.test(value.version))
            return unavailable;
          const commitSha =
            typeof value.commitSha === 'string' && /^[a-f0-9]{40}$/i.test(value.commitSha)
              ? value.commitSha
              : null;
          const buildTime =
            typeof value.buildTime === 'string' && Number.isFinite(Date.parse(value.buildTime))
              ? new Date(value.buildTime).toISOString()
              : null;
          return {
            key,
            version: { version: value.version, commitSha, buildTime },
            versionState: 'available',
          };
        })(),
        new Promise<ServiceVersionObservation>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(unavailable);
          }, this.config.indexerRequestTimeoutMs);
        }),
      ]);
    } catch {
      return unavailable;
    } finally {
      clearTimeout(timer);
    }
  }
}
