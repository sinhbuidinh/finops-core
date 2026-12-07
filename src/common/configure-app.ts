import type { INestApplication } from '@nestjs/common';
import { correlationIdMiddleware } from './correlation-id.middleware.js';
import { HttpExceptionFilter } from './http-exception.filter.js';

export function configureApp(app: INestApplication): void {
  app.use(correlationIdMiddleware);
  app.useGlobalFilters(new HttpExceptionFilter());
}
