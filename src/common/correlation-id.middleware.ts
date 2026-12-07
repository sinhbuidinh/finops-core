import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';
import { requestContext } from './request-context.js';
import { StructuredLogger } from './structured-logger.js';

const CORRELATION_ID_HEADER = 'x-correlation-id';
const SAFE_CORRELATION_ID = /^[\w.-]{1,128}$/;
const logger = new StructuredLogger();

export function correlationIdMiddleware(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const suppliedId = request.get(CORRELATION_ID_HEADER);
  const correlationId =
    suppliedId && SAFE_CORRELATION_ID.test(suppliedId)
      ? suppliedId
      : randomUUID();

  response.setHeader(CORRELATION_ID_HEADER, correlationId);
  const context = { correlationId };
  const startedAt = performance.now();
  const { method, path } = request;
  response.once('finish', () => {
    requestContext.run(context, () => {
      logger.log('HTTP request completed', {
        method,
        path,
        statusCode: response.statusCode,
        durationMs: performance.now() - startedAt,
      });
    });
  });
  requestContext.run(context, next);
}
