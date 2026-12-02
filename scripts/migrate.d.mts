import type { Pool } from 'pg';

export function applyMigrations(
  pool: Pool,
  files: string[],
  readMigration: (file: string) => string | Promise<string>,
  options?: { baseline?: boolean; refresh?: boolean; log?: (message: string) => void },
): Promise<{ applied: number; skipped: number }>;
