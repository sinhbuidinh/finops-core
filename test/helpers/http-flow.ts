import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterEach, beforeEach, expect, type MockInstance, vi } from 'vitest';

const generatedCorrelationId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function useHttpFlow() {
  const entries: unknown[] = [];
  let output: MockInstance<typeof console.log>;

  beforeEach(() => {
    entries.length = 0;
    output = vi.spyOn(console, 'log').mockImplementation((message: unknown) => {
      if (typeof message === 'string' && message.startsWith('{"timestamp":')) {
        entries.push(JSON.parse(message));
      }
    });
  });

  afterEach(() => {
    output.mockRestore();
  });

  return (server: App, correlationId: string | null = randomUUID()) => {
    const client = request(server);
    return (method: 'get' | 'post' | 'patch', path: string) => {
      const call = client[method](path);
      if (correlationId !== null) call.set('x-correlation-id', correlationId);

      return call.expect(({ headers, status }) => {
        const receivedId = headers['x-correlation-id'];
        if (correlationId === null) {
          expect(receivedId).toMatch(generatedCorrelationId);
        } else {
          expect(receivedId).toBe(correlationId);
        }
        const expected = expect.objectContaining({
          level: 'info',
          message: 'HTTP request completed',
          correlationId: receivedId,
          details: [
            {
              action: 'http-request',
              outcome: status >= 400 ? 'failed' : 'success',
              method: method.toUpperCase(),
              path: path.split('?')[0],
              statusCode: status,
              durationMs: expect.any(Number),
            },
          ],
        });
        const index = entries.findIndex((entry) =>
          expected.asymmetricMatch(entry),
        );
        expect(
          index,
          `Missing correlated completion log for ${method.toUpperCase()} ${path} (${status})`,
        ).toBeGreaterThanOrEqual(0);
        entries.splice(index, 1);
      });
    };
  };
}
