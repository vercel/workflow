// The TS local World and the Rust World share the data directory's database:
// each opens a file the other created without migrating it again, and both
// create the same schema. Each World runs in its own process
// (schema.child.mjs), so the file is shared across processes.

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createWorld as createLocalWorld } from '@workflow/world-local';
import { createWorld } from '@workflow/world-sqlite-rust';
import { expect, test } from 'vitest';

const child = fileURLToPath(new URL('./schema.child.mjs', import.meta.url));

async function withDirectories(
  fn: (...directories: string[]) => Promise<void>
) {
  const parent = await mkdtemp(join(tmpdir(), 'workflow-sqlite-'));
  try {
    await fn(join(parent, 'a'), join(parent, 'b'));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

/** Opens the database in `dataDir` with one World, in its own process. */
async function open(world: 'ts' | 'rust', dataDir: string) {
  await promisify(execFile)(process.execPath, [child, world, dataDir]);
}

function query(dataDir: string, sql: string) {
  const db = new DatabaseSync(join(dataDir, 'world.db'));
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

/**
 * The schema as SQLite records it, with the statements that created it. The
 * statements are compared without comments and with whitespace collapsed,
 * which leaves their tokens: the Rust migrations drop the TS indentation.
 */
function schemaOf(dataDir: string) {
  return {
    userVersion: query(dataDir, 'PRAGMA user_version'),
    objects: query(
      dataDir,
      'SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name'
    ).map((object) => ({
      ...object,
      sql: (object.sql as string | null)
        ?.replace(/--.*$/gm, '')
        .replace(/\s+/g, ' ')
        .trim(),
    })),
  };
}

function runIds(dataDir: string) {
  return query(dataDir, 'SELECT run_id FROM runs');
}

// @lat: [[world-sqlite#Tests#Shared database files]]
test('the Rust World creates the schema the TS local World creates', () =>
  withDirectories(async (rust, ts) => {
    await open('rust', rust);
    await open('ts', ts);
    expect(schemaOf(rust)).toEqual(schemaOf(ts));
  }));

test('the TS local World opens a database the Rust World created', () =>
  withDirectories(async (dataDir) => {
    await open('rust', dataDir);
    const schema = schemaOf(dataDir);
    await open('ts', dataDir);
    expect(schemaOf(dataDir)).toEqual(schema);
    expect(runIds(dataDir)).toHaveLength(1);
  }));

test('the Rust World opens a database the TS local World created', () =>
  withDirectories(async (dataDir) => {
    await open('ts', dataDir);
    const schema = schemaOf(dataDir);
    const runs = runIds(dataDir);
    await open('rust', dataDir);
    expect(schemaOf(dataDir)).toEqual(schema);
    expect(runIds(dataDir)).toEqual(runs);
    expect(runs).toHaveLength(1);
  }));

test('both Worlds refuse a newer schema', () =>
  withDirectories(async (dataDir) => {
    await mkdir(dataDir);
    query(dataDir, 'PRAGMA user_version = 1000');
    const local = createLocalWorld({ dataDir });
    let refusal: unknown;
    try {
      await local.runs.list();
    } catch (error) {
      refusal = error;
    } finally {
      await local.close();
    }
    // Both Worlds refuse the file with a message naming its version.
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain('schema 1000');
    expect(() => createWorld({ dataDir }).echo(Buffer.alloc(0))).toThrow(
      'schema 1000'
    );
  }));
