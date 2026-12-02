import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { applyMigrations } from '../../scripts/migrate.mjs';
import { describeWithTestDatabase, testDatabaseUrl } from '../helpers/test-database.js';

const migrationDir = join(import.meta.dirname, '../../src/shared/infrastructure/database/migrations');
const migration015 = '015_ledger_account_uuid_and_nonnegative_balances.sql';
const interim015 = '015_ledger_account_uuid.sql';
const readMigration = (file: string) => readFile(join(migrationDir, file), 'utf8');
const quiet = { log: () => undefined };

describeWithTestDatabase('ledger migration upgrade', () => {
  let admin: Pool;
  let pool: Pool;
  let schema: string;
  let files: string[];

  beforeEach(async () => {
    schema = `ledger_upgrade_${randomUUID().replaceAll('-', '')}`;
    admin = new Pool({ connectionString: testDatabaseUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
    files = (await readdir(migrationDir)).filter((file) => file.endsWith('.sql'));
    await applyMigrations(pool, files.filter((file) => file < migration015), readMigration, quiet);
  });

  afterEach(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('upgrades posted journal lines and restores the append-only trigger', async () => {
    await pool.query(`
      INSERT INTO ledger_accounts (account_id, name, type, tenant_id)
      VALUES ('legacy-wallet-account', 'Wallet', 'ASSET', 'tenant-a'),
             ('legacy-funding-account', 'Funding', 'ASSET', 'tenant-a');
      INSERT INTO wallets (wallet_id, tenant_id, ledger_account_id)
      VALUES (gen_random_uuid(), 'tenant-a', 'legacy-wallet-account');
      INSERT INTO journal_entries (entry_id, description, posted_at, tenant_id)
      VALUES ('posted-before-upgrade', 'Existing posting', now(), 'tenant-a');
      INSERT INTO journal_entry_lines (entry_id, line_number, account_id, side, amount_minor_units, currency)
      VALUES ('posted-before-upgrade', 1, 'legacy-wallet-account', 'DEBIT', 500, 'USD'),
             ('posted-before-upgrade', 2, 'legacy-funding-account', 'CREDIT', 500, 'USD');
      INSERT INTO ledger_account_balances (account_id, currency, balance_minor_units)
      VALUES ('legacy-wallet-account', 'USD', 500), ('legacy-funding-account', 'USD', -500);
    `);

    await applyMigrations(pool, files, readMigration, quiet);

    const wallet = await pool.query(`
      SELECT wallet.ledger_account_id, line.account_id, line.amount_minor_units, balance.balance_minor_units
        FROM wallets AS wallet
        JOIN journal_entry_lines AS line ON line.account_id = wallet.ledger_account_id
        JOIN ledger_account_balances AS balance ON balance.account_id = wallet.ledger_account_id
       WHERE line.entry_id = 'posted-before-upgrade'
    `);
    expect(wallet.rows).toEqual([{
      ledger_account_id: expect.stringMatching(/^[\da-f-]{36}$/),
      account_id: wallet.rows[0]?.ledger_account_id,
      amount_minor_units: '500',
      balance_minor_units: '500',
    }]);
    await expect(pool.query("UPDATE journal_entry_lines SET memo = 'changed' WHERE entry_id = 'posted-before-upgrade'"))
      .rejects.toMatchObject({ code: '55000' });
  });

  it.each([migration015, interim015])('skips the recorded UUID conversion (%s) and upgrades legacy replay records', async (recordedName) => {
    await applyMigrations(pool, [migration015], readMigration, quiet);
    await pool.query('UPDATE schema_migrations SET migration_name = $1 WHERE migration_name = $2', [recordedName, migration015]);
    await pool.query(`
      INSERT INTO journal_entries (entry_id, description, posted_at, tenant_id)
      VALUES ('legacy-replay', 'Existing posting', now(), 'tenant-a');
      INSERT INTO journal_entry_lines (entry_id, line_number, account_id, side, amount_minor_units, currency)
      SELECT 'legacy-replay', line.number, account.account_id, line.side, 500, 'USD'
      FROM ledger_accounts AS account
      CROSS JOIN (VALUES (1, 'DEBIT'), (2, 'CREDIT')) AS line(number, side)
      WHERE account.name = 'Platform order clearing';
      INSERT INTO idempotency_keys (scope, key, fingerprint, state, response_status, response_body, expires_at)
      VALUES ('ledger:post', 'legacy-key', 'legacy-fingerprint', 'COMPLETED', 201, '{"id":"legacy-replay"}', now() + interval '1 hour');
    `);

    const read = vi.fn(readMigration);
    await applyMigrations(pool, files, read, quiet);
    expect(read).not.toHaveBeenCalledWith(migration015);
    const replay = await pool.query("SELECT scope, fingerprint, response_body FROM idempotency_keys WHERE key = 'legacy-key'");
    expect(replay.rows).toEqual([{
      scope: 'ledger:post:tenant:tenant-a',
      fingerprint: 'legacy-fingerprint',
      response_body: { id: 'legacy-replay' },
    }]);
    const clearing = await pool.query("SELECT account_id FROM ledger_accounts WHERE system_key = 'ORDER_CLEARING'");
    expect(clearing.rows).toHaveLength(1);
    await expect(pool.query(`
      INSERT INTO ledger_account_balances (account_id, currency, balance_minor_units)
      VALUES ($1, 'USD', -1)
    `, [clearing.rows[0]!.account_id])).resolves.toMatchObject({ rowCount: 1 });
  });
});
