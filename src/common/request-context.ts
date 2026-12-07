import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export interface RequestContext {
  correlationId: string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function resolveCorrelationId(value?: string | null): string {
  return value && /^[\w.-]{1,128}$/.test(value) ? value : randomUUID();
}
