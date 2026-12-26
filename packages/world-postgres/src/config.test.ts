import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONNECTION_STRING,
  resolveConnectionStrings,
  resolveMigrationConnectionString,
  resolvePreparedStatementsEnv,
} from './config.js';

describe('connection string resolution', () => {
  it('auto-discovers Neon DATABASE_URL + DATABASE_URL_UNPOOLED', () => {
    expect(
      resolveConnectionStrings(
        {},
        {
          DATABASE_URL: 'postgres://ep-foo-pooler.neon.tech/neondb',
          DATABASE_URL_UNPOOLED: 'postgres://ep-foo.neon.tech/neondb',
        }
      )
    ).toEqual({
      connectionString: 'postgres://ep-foo-pooler.neon.tech/neondb',
      directConnectionString: 'postgres://ep-foo.neon.tech/neondb',
    });
  });

  it('auto-discovers Supabase POSTGRES_URL + POSTGRES_URL_NON_POOLING', () => {
    expect(
      resolveConnectionStrings(
        {},
        {
          POSTGRES_URL: 'postgres://aws-0.pooler.supabase.com:6543/postgres',
          POSTGRES_URL_NON_POOLING:
            'postgres://aws-0.pooler.supabase.com:5432/postgres',
        }
      )
    ).toEqual({
      connectionString: 'postgres://aws-0.pooler.supabase.com:6543/postgres',
      directConnectionString:
        'postgres://aws-0.pooler.supabase.com:5432/postgres',
    });
  });

  it('pairs DATABASE_URL with WORKFLOW_POSTGRES_DIRECT_URL (e.g. PlanetScale)', () => {
    expect(
      resolveConnectionStrings(
        {},
        {
          DATABASE_URL: 'postgres://host.horizon.psdb.cloud:6432/app',
          WORKFLOW_POSTGRES_DIRECT_URL:
            'postgres://host.horizon.psdb.cloud:5432/app',
        }
      )
    ).toEqual({
      connectionString: 'postgres://host.horizon.psdb.cloud:6432/app',
      directConnectionString: 'postgres://host.horizon.psdb.cloud:5432/app',
    });
  });

  it('does not mix WORKFLOW_POSTGRES_URL with app DATABASE_URL_UNPOOLED or POSTGRES_URL_NON_POOLING', () => {
    expect(
      resolveConnectionStrings(
        {},
        {
          WORKFLOW_POSTGRES_URL: 'postgres://workflow-db:5432/wf',
          DATABASE_URL: 'postgres://app-pooler:6543/app',
          DATABASE_URL_UNPOOLED: 'postgres://app-direct:5432/app',
          POSTGRES_URL_NON_POOLING: 'postgres://app-direct2:5432/app',
        }
      )
    ).toEqual({
      connectionString: 'postgres://workflow-db:5432/wf',
      directConnectionString: undefined,
    });
  });

  it('pairs WORKFLOW_POSTGRES_URL with WORKFLOW_POSTGRES_DIRECT_URL', () => {
    expect(
      resolveConnectionStrings(
        {},
        {
          WORKFLOW_POSTGRES_URL: 'postgres://wf-pooler:6432/wf',
          WORKFLOW_POSTGRES_DIRECT_URL: 'postgres://wf-direct:5432/wf',
        }
      )
    ).toEqual({
      connectionString: 'postgres://wf-pooler:6432/wf',
      directConnectionString: 'postgres://wf-direct:5432/wf',
    });
  });

  it('does not pull env direct URLs when caller passes connectionString or pool explicitly', () => {
    const env = {
      WORKFLOW_POSTGRES_DIRECT_URL: 'postgres://env-direct:5432/db',
      DATABASE_URL_UNPOOLED: 'postgres://env-unpooled:5432/db',
    };
    expect(
      resolveConnectionStrings(
        { connectionString: 'postgres://explicit:5432/db' },
        env
      )
    ).toEqual({
      connectionString: 'postgres://explicit:5432/db',
      directConnectionString: undefined,
    });
    expect(resolveConnectionStrings({ pool: {} as any }, env)).toEqual({
      directConnectionString: undefined,
    });
    expect(
      resolveConnectionStrings(
        {
          pool: {} as any,
          directConnectionString: 'postgres://explicit-direct:5432/db',
        },
        env
      )
    ).toEqual({
      directConnectionString: 'postgres://explicit-direct:5432/db',
    });
  });

  it('falls back to default localhost connection string when no env var is set', () => {
    expect(resolveConnectionStrings({}, {})).toEqual({
      connectionString: DEFAULT_CONNECTION_STRING,
      directConnectionString: undefined,
    });
  });

  it('treats whitespace-only env vars and empty connectionString as unset', () => {
    expect(
      resolveConnectionStrings(
        { connectionString: '   ' },
        {
          WORKFLOW_POSTGRES_URL: '  ',
          DATABASE_URL: 'postgres://real-db:5432/app',
          WORKFLOW_POSTGRES_DIRECT_URL: ' ',
          DATABASE_URL_UNPOOLED: 'postgres://real-direct:5432/app',
        }
      )
    ).toEqual({
      connectionString: 'postgres://real-db:5432/app',
      directConnectionString: 'postgres://real-direct:5432/app',
    });
  });

  it('uses WORKFLOW_POSTGRES_DIRECT_URL for both queries and LISTEN when set alone', () => {
    expect(
      resolveConnectionStrings(
        {},
        { WORKFLOW_POSTGRES_DIRECT_URL: 'postgres://direct-only:5432/db' }
      )
    ).toEqual({
      connectionString: 'postgres://direct-only:5432/db',
      directConnectionString: 'postgres://direct-only:5432/db',
    });
  });

  it('does not cross-pair DATABASE_URL with POSTGRES_URL_NON_POOLING when POSTGRES_URL points to a different DB', () => {
    expect(
      resolveConnectionStrings(
        {},
        {
          DATABASE_URL: 'postgres://rds.example.com:5432/main',
          POSTGRES_URL: 'postgres://other.supabase.com:6543/postgres',
          POSTGRES_URL_NON_POOLING:
            'postgres://other.supabase.com:5432/postgres',
        }
      )
    ).toEqual({
      connectionString: 'postgres://rds.example.com:5432/main',
      directConnectionString: undefined,
    });
  });
});

describe('migration connection string resolution', () => {
  it('prefers direct/unpooled URLs for Neon and Supabase', () => {
    expect(
      resolveMigrationConnectionString({
        DATABASE_URL: 'postgres://ep-foo-pooler.neon.tech/neondb',
        DATABASE_URL_UNPOOLED: 'postgres://ep-foo.neon.tech/neondb',
      })
    ).toBe('postgres://ep-foo.neon.tech/neondb');

    expect(
      resolveMigrationConnectionString({
        POSTGRES_URL: 'postgres://supa:6543/postgres',
        POSTGRES_URL_NON_POOLING: 'postgres://supa:5432/postgres',
      })
    ).toBe('postgres://supa:5432/postgres');

    // Matches createWorld()'s preference for POSTGRES_URL_NON_POOLING over an
    // unrelated DATABASE_URL_UNPOOLED when POSTGRES_URL is the selected DB.
    expect(
      resolveMigrationConnectionString({
        POSTGRES_URL: 'postgres://supa:6543/postgres',
        POSTGRES_URL_NON_POOLING: 'postgres://supa:5432/postgres',
        DATABASE_URL_UNPOOLED: 'postgres://other-db:5432/other',
      })
    ).toBe('postgres://supa:5432/postgres');
  });

  it('keeps WORKFLOW_POSTGRES_URL ahead of app DATABASE_URL_UNPOOLED unless WORKFLOW_POSTGRES_DIRECT_URL is set', () => {
    expect(
      resolveMigrationConnectionString({
        WORKFLOW_POSTGRES_URL: 'postgres://wf:5432/wf',
        DATABASE_URL_UNPOOLED: 'postgres://app:5432/app',
      })
    ).toBe('postgres://wf:5432/wf');

    expect(
      resolveMigrationConnectionString({
        WORKFLOW_POSTGRES_URL: 'postgres://wf-pooler:6432/wf',
        WORKFLOW_POSTGRES_DIRECT_URL: 'postgres://wf-direct:5432/wf',
        DATABASE_URL_UNPOOLED: 'postgres://app:5432/app',
      })
    ).toBe('postgres://wf-direct:5432/wf');

    // Even when WORKFLOW_POSTGRES_URL explicitly equals the default localhost
    // URL, never fall through to an unrelated app DATABASE_URL_UNPOOLED.
    expect(
      resolveMigrationConnectionString({
        WORKFLOW_POSTGRES_URL: DEFAULT_CONNECTION_STRING,
        DATABASE_URL_UNPOOLED: 'postgres://prod-app:5432/app',
      })
    ).toBe(DEFAULT_CONNECTION_STRING);
  });
});

describe('preparedStatements env parsing', () => {
  it('parses 0/false and 1/true and ignores unset or unknown values', () => {
    expect(resolvePreparedStatementsEnv({})).toBeUndefined();
    expect(
      resolvePreparedStatementsEnv({
        WORKFLOW_POSTGRES_PREPARED_STATEMENTS: '0',
      })
    ).toBe(false);
    expect(
      resolvePreparedStatementsEnv({
        WORKFLOW_POSTGRES_PREPARED_STATEMENTS: 'false',
      })
    ).toBe(false);
    expect(
      resolvePreparedStatementsEnv({
        WORKFLOW_POSTGRES_PREPARED_STATEMENTS: '1',
      })
    ).toBe(true);
    expect(
      resolvePreparedStatementsEnv({
        WORKFLOW_POSTGRES_PREPARED_STATEMENTS: 'true',
      })
    ).toBe(true);
    expect(
      resolvePreparedStatementsEnv({
        WORKFLOW_POSTGRES_PREPARED_STATEMENTS: 'maybe',
      })
    ).toBeUndefined();
  });
});
