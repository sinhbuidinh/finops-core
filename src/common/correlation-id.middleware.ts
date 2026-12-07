import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';
import { requestContext, resolveCorrelationId } from './request-context.js';
import { StructuredLogger } from './structured-logger.js';

const CORRELATION_ID_HEADER = 'x-correlation-id';
const logger = new StructuredLogger();

export function correlationIdMiddleware(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const correlationId = resolveCorrelationId(
    request.get(CORRELATION_ID_HEADER),
  );

  response.setHeader(CORRELATION_ID_HEADER, correlationId);
  const context = { correlationId };
  const startedAt = performance.now();
  const { method, path } = request;
  response.once('finish', () => {
    requestContext.run(context, () => {
      logger.log('HTTP request completed', {
        action: 'http-request',
        outcome: response.statusCode >= 400 ? 'failed' : 'success',
        method,
        path,
        statusCode: response.statusCode,
        durationMs: performance.now() - startedAt,
      });
    });
  });
  requestContext.run(context, next);
}
