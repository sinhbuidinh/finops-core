import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

vi.mock('pg', () => ({ Pool: vi.fn() }));

const script = fileURLToPath(new URL('./migrate.mjs', import.meta.url));
const originalArgv = process.argv;

beforeEach(() => {
  vi.resetModules();
  vi.mocked(Pool).mockReset();
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

it('requires confirmation before opening the database for a refresh', async () => {
  process.argv = [process.execPath, script, '--refresh'];
  await expect(import('./migrate.mjs')).rejects.toThrow(
    'db:refresh -- --confirm',
  );
  expect(Pool).not.toHaveBeenCalled();
});

it('uses the migration directory and closes the pool even if connecting fails', async () => {
  process.argv = [process.execPath, script];
  const error = new Error('database unavailable');
  const end = vi.fn().mockResolvedValue(undefined);
  vi.mocked(Pool).mockImplementation(function () {
    return {
      connect: vi.fn().mockRejectedValue(error),
      end,
    } as unknown as Pool;
  });

  await expect(import('./migrate.mjs')).rejects.toBe(error);
  expect(end).toHaveBeenCalledOnce();
});
