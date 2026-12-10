'use strict';

const crypto = require('crypto');

const SIGNATURE_HEX_REGEX = /^[a-f0-9]{64}$/i;
const API_KEY_MAX_LENGTH = 128;
const HUMAN_PRINCIPAL_ID_REGEX = /^[a-z0-9][a-z0-9:._@/-]{0,127}$/;
const NONCE_MAX_LENGTH = 255;
const SHARED_HMAC_KEY_ID = '__shared_hmac__';

function signOracleRequest({ secret, token, method, target, timestamp, nonce, body }) {
  const canonical = JSON.stringify([
    'cotsel-oracle-v2',
    method.toUpperCase(),
    target,
    timestamp,
    nonce,
    bodyHash(body),
    bodyHash(token),
  ]);
  return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
}

function bodyHash(rawBody) {
  return crypto
    .createHash('sha256')
    .update(rawBody || Buffer.alloc(0))
    .digest('hex');
}

function timingSafeHexEquals(a, b) {
  const normalizedA = String(a || '')
    .trim()
    .toLowerCase();
  const normalizedB = String(b || '')
    .trim()
    .toLowerCase();

  if (!SIGNATURE_HEX_REGEX.test(normalizedA) || !SIGNATURE_HEX_REGEX.test(normalizedB)) {
    return false;
  }

  const aBuffer = Buffer.from(normalizedA, 'hex');
  const bBuffer = Buffer.from(normalizedB, 'hex');

  if (aBuffer.length !== bBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(aBuffer, bBuffer);
}

function authError(res, statusCode, code, message, onAuthFailure) {
  onAuthFailure(code);
  res.status(statusCode).json({
    success: false,
    code,
    error: message,
  });
}

function unauthorized(res, code, message, onAuthFailure) {
  authError(res, 401, code, message, onAuthFailure);
}

function forbidden(res, message, onAuthFailure) {
  authError(res, 403, 'AUTH_FORBIDDEN', message, onAuthFailure);
}

function unavailable(req, res, error, options, onAuthFailure) {
  // Keep authentication independent of the HTTP response package. Match shared-http/response.js
  // correlationIdFor: header order, validation and invalid-header fallback.
  // serviceAuth.test.js exercises the same contract, including request-id fallback.
  const incoming = ['x-correlation-id', 'x-request-id']
    .map((header) => req.header(header))
    .find((value) => typeof value === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(value));
  const correlationId = incoming || crypto.randomUUID();
  try {
    if (typeof options.onNonceStoreError === 'function') {
      options.onNonceStoreError(correlationId, error);
    }
  } catch {
    // A diagnostic callback must not prevent the authentication refusal.
  }
  try {
    onAuthFailure('AUTH_UNAVAILABLE');
  } catch {
    // Metrics callbacks cannot prevent the stable unavailable response either.
  }
  if (typeof res.setHeader === 'function') res.setHeader('x-correlation-id', correlationId);
  res.status(503).json({
    success: false,
    code: 'AUTH_UNAVAILABLE',
    error: 'Authentication service unavailable',
    correlationId,
  });
}

function requestPathAndQuery(req) {
  const url = req.originalUrl;
  const separatorIndex = url.indexOf('?');

  if (separatorIndex === -1) {
    return { path: url, query: '' };
  }

  return {
    path: url.slice(0, separatorIndex),
    query: url.slice(separatorIndex + 1),
  };
}

function parseActiveFlag(rawActive, index) {
  if (typeof rawActive === 'boolean') {
    return rawActive;
  }

  throw new Error(`API_KEYS_JSON[${index}].active must be a boolean true or false`);
}

function firstHeader(req, headerNames) {
  for (const headerName of headerNames) {
    const value = req.header(headerName);
    if (value && value.trim()) {
      return value.trim();
    }
  }

  return undefined;
}

function resolvePrincipal(apiKey, options) {
  if (apiKey) {
    if (apiKey.length > API_KEY_MAX_LENGTH) {
      return null;
    }

    const apiKeyRecord = options.lookupApiKey(apiKey);
    if (!apiKeyRecord) {
      return null;
    }

    return {
      id: apiKeyRecord.id,
      secret: apiKeyRecord.secret,
      active: apiKeyRecord.active,
      humanPrincipalId: apiKeyRecord.humanPrincipalId,
      scheme: 'api_key',
    };
  }

  if (options.sharedSecret && options.sharedSecret.trim()) {
    return {
      id: SHARED_HMAC_KEY_ID,
      secret: options.sharedSecret.trim(),
      active: true,
      scheme: 'shared_secret',
    };
  }

  return null;
}

function deriveNonce(parts) {
  return crypto
    .createHash('sha256')
    .update([parts.method, parts.path, parts.query, parts.bodySha256, parts.timestamp].join('\n'))
    .digest('hex')
    .slice(0, NONCE_MAX_LENGTH);
}

function buildServiceAuthCanonicalString(parts) {
  return [
    parts.method,
    parts.path,
    parts.query,
    parts.bodySha256,
    parts.timestamp,
    parts.nonce,
  ].join('\n');
}

function signServiceAuthCanonicalString(secret, canonicalString) {
  return crypto.createHmac('sha256', secret).update(canonicalString).digest('hex');
}

function parseServiceApiKeys(raw) {
  if (!raw || !raw.trim()) {
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('API_KEYS_JSON must be valid JSON');
  }

  const records = Array.isArray(parsed) ? parsed : [parsed];

  return records.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`API_KEYS_JSON[${index}] must be an object`);
    }

    const candidate = entry;
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    const secret = typeof candidate.secret === 'string' ? candidate.secret.trim() : '';
    const active = parseActiveFlag(candidate.active, index);
    const humanPrincipalId =
      typeof candidate.humanPrincipalId === 'string'
        ? candidate.humanPrincipalId.trim()
        : undefined;

    if (!id) {
      throw new Error('API_KEYS_JSON[].id is required');
    }

    if (id.length > API_KEY_MAX_LENGTH) {
      throw new Error(`API_KEYS_JSON[${index}].id must be <= ${API_KEY_MAX_LENGTH} characters`);
    }

    if (!secret) {
      throw new Error(`API_KEYS_JSON[${index}].secret is required`);
    }

    if (
      candidate.humanPrincipalId !== undefined &&
      (!humanPrincipalId || !HUMAN_PRINCIPAL_ID_REGEX.test(humanPrincipalId))
    ) {
      throw new Error(
        `API_KEYS_JSON[${index}].humanPrincipalId must be a canonical lowercase identity with <= 128 characters`,
      );
    }

    return {
      id,
      secret,
      active,
      ...(humanPrincipalId ? { humanPrincipalId } : {}),
    };
  });
}

function createServiceAuthMiddleware(options) {
  const nowSeconds = options.nowSeconds || (() => Math.floor(Date.now() / 1000));
  const onAuthFailure =
    typeof options.onAuthFailure === 'function' ? options.onAuthFailure : () => undefined;
  const onReplayReject =
    typeof options.onReplayReject === 'function' ? options.onReplayReject : () => undefined;

  return async (req, res, next) => {
    if (!options.enabled) {
      next();
      return;
    }

    const apiKey = firstHeader(req, ['X-Api-Key']);
    const timestamp = firstHeader(req, ['x-agroasys-timestamp', 'X-Timestamp']);
    const nonceHeader = firstHeader(req, ['x-agroasys-nonce', 'X-Nonce']);
    const signature = firstHeader(req, ['x-agroasys-signature', 'X-Signature']);

    if (!timestamp || !signature) {
      unauthorized(res, 'AUTH_MISSING_HEADERS', 'Missing authentication headers', onAuthFailure);
      return;
    }

    if (!/^\d+$/.test(timestamp)) {
      unauthorized(res, 'AUTH_INVALID_TIMESTAMP', 'Invalid timestamp format', onAuthFailure);
      return;
    }

    const timestampSeconds = Number.parseInt(timestamp, 10);
    if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) {
      unauthorized(res, 'AUTH_INVALID_TIMESTAMP', 'Invalid timestamp format', onAuthFailure);
      return;
    }

    const skew = Math.abs(nowSeconds() - timestampSeconds);
    if (skew > options.maxSkewSeconds) {
      unauthorized(
        res,
        'AUTH_TIMESTAMP_SKEW',
        'Timestamp outside allowed skew window',
        onAuthFailure,
      );
      return;
    }

    const principal = resolvePrincipal(apiKey, options);
    if (!principal) {
      unauthorized(res, 'AUTH_UNKNOWN_API_KEY', 'Unknown API key', onAuthFailure);
      return;
    }

    if (!principal.active) {
      forbidden(res, 'API key is inactive', onAuthFailure);
      return;
    }

    const { path, query } = requestPathAndQuery(req);
    const bodySha256 = bodyHash(req.rawBody);
    const nonce =
      nonceHeader ||
      deriveNonce({
        method: req.method.toUpperCase(),
        path,
        query,
        bodySha256,
        timestamp,
      });

    if (!nonce.trim() || nonce.length > NONCE_MAX_LENGTH) {
      unauthorized(res, 'AUTH_INVALID_NONCE', 'Invalid nonce format', onAuthFailure);
      return;
    }

    const canonicalString = buildServiceAuthCanonicalString({
      method: req.method.toUpperCase(),
      path,
      query,
      bodySha256,
      timestamp,
      nonce,
    });

    const expectedSignature = signServiceAuthCanonicalString(principal.secret, canonicalString);
    if (!timingSafeHexEquals(signature, expectedSignature)) {
      unauthorized(res, 'AUTH_INVALID_SIGNATURE', 'Invalid signature', onAuthFailure);
      return;
    }

    try {
      const accepted = await options.consumeNonce(principal.id, nonce, options.nonceTtlSeconds);
      if (!accepted) {
        onReplayReject();
        unauthorized(res, 'AUTH_NONCE_REPLAY', 'Replay detected for nonce', onAuthFailure);
        return;
      }
    } catch (error) {
      unavailable(req, res, error, options, onAuthFailure);
      return;
    }

    req.serviceAuth = {
      apiKeyId: principal.id,
      scheme: principal.scheme,
      ...(principal.humanPrincipalId ? { humanPrincipalId: principal.humanPrincipalId } : {}),
    };

    next();
  };
}

module.exports = {
  signOracleRequest,
  buildServiceAuthCanonicalString,
  createServiceAuthMiddleware,
  parseServiceApiKeys,
  signServiceAuthCanonicalString,
};
