import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  SetMetadata,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import {
  RATE_LIMIT,
  TenantMissing,
  type RateLimitPort,
} from '../application/quota.ports.js';

const REQUIRE_QUOTA = Symbol('REQUIRE_QUOTA');
export const RequireQuota = (scope: 'tenant' | 'platform' = 'tenant') =>
  SetMetadata(REQUIRE_QUOTA, scope);

@Injectable()
export class QuotaGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(RATE_LIMIT) private readonly quotas: RateLimitPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const scope = this.reflector.getAllAndOverride<'tenant' | 'platform'>(
      REQUIRE_QUOTA,
      [context.getHandler(), context.getClass()],
    );
    if (!scope) return true;
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    if (!request.user || (scope === 'tenant' && !request.tenantId))
      throw new UnauthorizedException();

    try {
      const result = await this.quotas.admitRequest(
        scope === 'tenant' ? request.tenantId : undefined,
      );
      if (result.allowed) return true;
      http.getResponse<Response>().setHeader('Retry-After', result.retryAfter);
      throw new HttpException(
        { message: 'Request rate limit exceeded', code: 'RATE_LIMIT_EXCEEDED' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    } catch (error) {
      if (error instanceof TenantMissing)
        throw new NotFoundException('Tenant not found');
      throw error;
    }
  }
}
