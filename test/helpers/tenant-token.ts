import { createHmac } from 'node:crypto';

const MILLISECONDS_PER_SECOND = 1_000;
const TOKEN_TTL_SECONDS = 300;

export function createTenantToken(secret: string, tenant: string | string[], subject: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const tenantClaims = Array.isArray(tenant) ? { tenant_ids: tenant } : { tenant_id: tenant };
  const exp = Math.floor(Date.now() / MILLISECONDS_PER_SECOND) + TOKEN_TTL_SECONDS;
  const payload = Buffer.from(JSON.stringify({ sub: subject, ...tenantClaims, exp })).toString('base64url');
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}
