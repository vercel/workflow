import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openRawDatabase } from './driver.js';

let dir: string;
let calls: string[];

class BunLikeDatabase {
  readonly #db: DatabaseSync;
  constructor(file: string) {
    this.#db = new DatabaseSync(file);
  }
  exec(sql: string) {
    this.#db.exec(sql);
  }
  prepare(sql: string) {
    return Object.assign(this.#db.prepare(sql), {
      finalize: () => calls.push(`finalize ${sql}`),
    });
  }
  close() {
    calls.push('close');
    this.#db.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'driver-close-'));
  calls = [];
  Object.defineProperty(process.versions, 'bun', {
    value: '1.3.0',
    configurable: true,
  });
  const getBuiltinModule = process.getBuiltinModule.bind(process);
  vi.spyOn(process, 'getBuiltinModule').mockImplementation(((id: string) =>
    id === 'bun:sqlite'
      ? { Database: BunLikeDatabase }
      : getBuiltinModule(id)) as typeof process.getBuiltinModule);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (process.versions as Record<string, string | undefined>).bun;
  rmSync(dir, { recursive: true, force: true });
});

it('close() finalizes every cached statement once, before closing the database (#6092)', () => {
  const raw = openRawDatabase(path.join(dir, 'world.db'));
  raw.exec('CREATE TABLE t (a)');
  raw.prepare('INSERT INTO t VALUES (?)').run(1);
  raw.prepare('INSERT INTO t VALUES (?)').run(2);
  expect(raw.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 2 });

  raw.close();

  expect(calls).toEqual([
    'finalize INSERT INTO t VALUES (?)',
    'finalize SELECT count(*) AS n FROM t',
    'close',
  ]);
});
