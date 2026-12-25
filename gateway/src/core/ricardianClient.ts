/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { diagnosticReason, GatewayError } from '../errors';
import type { DownstreamServiceOrchestrator } from './serviceOrchestrator';

export interface RicardianDocumentRecord {
  id: string;
  requestId: string;
  tenantId: string;
  documentRef: string;
  hash: string;
  rulesVersion: string;
  canonicalJson: Record<string, unknown>;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface RicardianDocumentRegistration {
  requestId: string;
  /** Authenticated platform service key id that owns the document. */
  tenantId: string;
  documentRef: string;
  terms: Record<string, unknown>;
  metadata: Record<string, unknown>;
}

/** What Ricardian says about a registration made before tenants were recorded. Never its terms. */
export interface UntenantedRicardianReference {
  hash: string;
  documentRef: string;
  termKeys: string[];
}

interface RicardianHashResponse {
  success?: boolean;
  data?: RicardianDocumentRecord & Partial<UntenantedRicardianReference>;
  error?: string;
  code?: string;
}

async function parseOptionalJson(response: Response): Promise<RicardianHashResponse | null> {
  const text = await response.text();
  if (!text.trim()) {
    return null;
  }

  try {
    return JSON.parse(text) as RicardianHashResponse;
  } catch {
    return null;
  }
}

function isDocumentRecord(value: unknown): value is RicardianDocumentRecord {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof (value as RicardianDocumentRecord).hash === 'string' &&
    typeof (value as RicardianDocumentRecord).documentRef === 'string' &&
    typeof (value as RicardianDocumentRecord).requestId === 'string' &&
    typeof (value as RicardianDocumentRecord).tenantId === 'string' &&
    typeof (value as RicardianDocumentRecord).createdAt === 'string',
  );
}

export class RicardianClient {
  private readonly orchestrator?: DownstreamServiceOrchestrator;
  private readonly baseUrl?: string;
  private readonly requestTimeoutMs?: number;

  constructor(
    orchestratorOrBaseUrl: DownstreamServiceOrchestrator | string | undefined,
    requestTimeoutMs?: number,
  ) {
    if (typeof orchestratorOrBaseUrl === 'string' || orchestratorOrBaseUrl === undefined) {
      this.baseUrl = orchestratorOrBaseUrl;
      this.requestTimeoutMs = requestTimeoutMs;
      return;
    }

    this.orchestrator = orchestratorOrBaseUrl;
  }

  /**
   * Complete canonical terms and metadata, scoped to the owning tenant. Ricardian answers 404 for
   * another tenant's document, exactly as for an unknown hash.
   */
  async getDocument(hash: string, tenantId: string): Promise<RicardianDocumentRecord> {
    try {
      const response = this.orchestrator
        ? await this.orchestrator.fetch('ricardian', {
            method: 'GET',
            path: `/api/ricardian/v1/hash/${encodeURIComponent(hash)}/document`,
            query: { tenantId },
            readOnly: true,
            authenticated: true,
            operation: 'ricardian:getDocument',
          })
        : await this.fetchLegacy(hash, tenantId);
      const payload = await parseOptionalJson(response);

      if (response.status === 404) {
        throw new GatewayError(404, 'NOT_FOUND', 'Ricardian document not found', {
          hash,
          upstream: 'ricardian',
        });
      }

      if (!response.ok) {
        throw new GatewayError(
          502,
          'UPSTREAM_UNAVAILABLE',
          'Ricardian service request failed',
          { upstream: 'ricardian', status: response.status, code: payload?.code ?? null },
          { reason: payload?.error ?? null },
        );
      }

      if (!payload?.success || !isDocumentRecord(payload.data)) {
        throw new GatewayError(
          502,
          'UPSTREAM_UNAVAILABLE',
          'Ricardian service returned an invalid payload',
          {
            upstream: 'ricardian',
          },
        );
      }

      return payload.data;
    } catch (error) {
      if (error instanceof GatewayError) {
        throw error;
      }

      throw new GatewayError(
        502,
        'UPSTREAM_UNAVAILABLE',
        'Ricardian service request failed',
        {
          upstream: 'ricardian',
        },
        { reason: diagnosticReason(error) },
      );
    }
  }

  /** Names a pre-tenant registration so it can be matched to a handoff. 404 when a tenant owns it. */
  async getUntenantedReference(hash: string): Promise<UntenantedRicardianReference> {
    if (!this.orchestrator) {
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Ricardian service is not configured', {
        upstream: 'ricardian',
      });
    }
    let status: number;
    let reference: Partial<UntenantedRicardianReference> | undefined;
    let answered = false;
    try {
      const response = await this.orchestrator.fetch('ricardian', {
        method: 'GET',
        path: `/api/ricardian/v1/hash/${encodeURIComponent(hash)}/untenanted-reference`,
        readOnly: true,
        authenticated: true,
        operation: 'ricardian:getUntenantedReference',
      });
      status = response.status;
      const payload = await parseOptionalJson(response);
      reference = payload?.data;
      answered = payload?.success === false;
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError(
        502,
        'UPSTREAM_UNAVAILABLE',
        'Ricardian service request failed',
        { upstream: 'ricardian' },
        { reason: diagnosticReason(error) },
      );
    }
    // A Ricardian version without this route also answers 404, but not in the service's own format.
    if (status === 404 && answered) {
      throw new GatewayError(404, 'NOT_FOUND', 'Ricardian document not found', {
        hash,
        upstream: 'ricardian',
      });
    }
    if (
      status !== 200 ||
      typeof reference?.hash !== 'string' ||
      typeof reference.documentRef !== 'string' ||
      !Array.isArray(reference.termKeys) ||
      !reference.termKeys.every((key) => typeof key === 'string')
    ) {
      throw new GatewayError(502, 'UPSTREAM_UNAVAILABLE', 'Ricardian service request failed', {
        upstream: 'ricardian',
        status,
      });
    }
    return reference as UntenantedRicardianReference;
  }

  async registerDocument(input: RicardianDocumentRegistration): Promise<RicardianDocumentRecord> {
    try {
      const response = this.orchestrator
        ? await this.orchestrator.fetch('ricardian', {
            method: 'POST',
            path: '/api/ricardian/v1/hash',
            body: { ...input },
            readOnly: false,
            authenticated: true,
            operation: 'ricardian:registerDocument',
          })
        : await this.fetchLegacyRegistration(input);
      const payload = await parseOptionalJson(response);

      if (response.status === 409) {
        throw new GatewayError(409, 'CONFLICT', 'Ricardian document conflicts with history', {
          upstream: 'ricardian',
          reason: payload?.error ?? null,
          code: payload?.code ?? null,
        });
      }

      if (!response.ok) {
        throw new GatewayError(
          502,
          'UPSTREAM_UNAVAILABLE',
          'Ricardian service request failed',
          { upstream: 'ricardian', status: response.status, code: payload?.code ?? null },
          { reason: payload?.error ?? null },
        );
      }

      if (!payload?.success || !isDocumentRecord(payload.data)) {
        throw new GatewayError(
          502,
          'UPSTREAM_UNAVAILABLE',
          'Ricardian service returned an invalid payload',
          {
            upstream: 'ricardian',
          },
        );
      }

      return payload.data;
    } catch (error) {
      if (error instanceof GatewayError) {
        throw error;
      }

      throw new GatewayError(
        502,
        'UPSTREAM_UNAVAILABLE',
        'Ricardian service request failed',
        {
          upstream: 'ricardian',
        },
        { reason: diagnosticReason(error) },
      );
    }
  }

  private async fetchLegacy(hash: string, tenantId: string): Promise<Response> {
    if (!this.baseUrl) {
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Ricardian service is not configured', {
        upstream: 'ricardian',
      });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs ?? 5_000);

    try {
      const query = new URLSearchParams({ tenantId });
      return await fetch(`${this.baseUrl}/hash/${encodeURIComponent(hash)}/document?${query}`, {
        method: 'GET',
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new GatewayError(504, 'UPSTREAM_UNAVAILABLE', 'Ricardian service request timed out', {
          upstream: 'ricardian',
          timeoutMs: this.requestTimeoutMs ?? 5_000,
        });
      }

      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async fetchLegacyRegistration(input: RicardianDocumentRegistration): Promise<Response> {
    if (!this.baseUrl) {
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Ricardian service is not configured', {
        upstream: 'ricardian',
      });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs ?? 5_000);

    try {
      return await fetch(`${this.baseUrl}/hash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new GatewayError(504, 'UPSTREAM_UNAVAILABLE', 'Ricardian service request timed out', {
          upstream: 'ricardian',
          timeoutMs: this.requestTimeoutMs ?? 5_000,
        });
      }

      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}
