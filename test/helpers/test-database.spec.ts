import { resolveTestDatabaseUrl } from './test-database.js';

describe('resolveTestDatabaseUrl', () => {
  it.each(['127.0.0.1', 'localhost'])(
    'uses the Compose PostgreSQL host for loopback URL %s',
    (hostname) => {
      const url = `postgresql://user:password@${hostname}:5432/test_db`;

      expect(new URL(resolveTestDatabaseUrl(url, 'postgres')!).hostname).toBe(
        'postgres',
      );
    },
  );

  it('preserves an explicit database host outside Compose', () => {
    const url = 'postgresql://user:password@db.example.test:5432/test_db';

    expect(resolveTestDatabaseUrl(url, undefined)).toBe(url);
  });

  it('keeps a missing test database URL missing', () => {
    expect(resolveTestDatabaseUrl(undefined, 'postgres')).toBeUndefined();
  });

  it('loads local .env settings if no test database URL was supplied', async () => {
    vi.stubEnv('INVENTORY_TEST_DATABASE_URL', undefined);
    vi.doMock('node:fs', () => ({ existsSync: () => true }));
    const load = vi
      .spyOn(process, 'loadEnvFile')
      .mockImplementation(() => undefined);
    try {
      vi.resetModules();
      const { testDatabaseUrl } = await import('./test-database.js');
      expect(testDatabaseUrl).toBeUndefined();
      expect(load).toHaveBeenCalledWith('.env');
    } finally {
      load.mockRestore();
      vi.doUnmock('node:fs');
      vi.unstubAllEnvs();
    }
  });
});
