import type { Request, Response } from 'express';
import { HttpError, failure, sendInternalFailure } from '@agroasys/shared-http';
import { ValidationError } from '../utils/errors';
import { Logger } from '../utils/logger';

/**
 * WP-10 I-06. Request and domain refusals keep their message. Anything else is
 * answered with a stable code and a correlation ID; the raw error is only logged.
 */
export function sendOracleError(
  req: Pick<Request, 'headers' | 'path'>,
  res: Response,
  error: unknown,
): void {
  if (error instanceof HttpError) {
    res.status(error.statusCode).json(failure(error.code, error.message));
    return;
  }

  if (error instanceof ValidationError && error.callerSafe) {
    res.status(400).json(failure('ValidationError', error.message));
    return;
  }

  sendInternalFailure(req, res, error, {
    log: (correlationId, cause) =>
      Logger.error('Oracle request failed', {
        correlationId,
        route: req.path,
        errorName: cause instanceof Error ? cause.name : typeof cause,
        error: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}
