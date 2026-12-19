import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleConnectionErrors } from './connection-errors.js';

/** Just what the helper uses: `'connect'`, `'error'` and `ending`. */
function fakePool() {
  const pool = Object.assign(new EventEmitter(), { ending: false });
  const connect = () => {
    const client = new EventEmitter();
    pool.emit('connect', client);
    return client;
  };
  return { pool, asPool: pool as unknown as Pool, connect };
}

const dropped = () =>
  Object.assign(new Error('terminating connection'), { code: '57P01' });

describe('handleConnectionErrors', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs one line per lost client, and keeps the pool from throwing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pool, asPool, connect } = fakePool();
    handleConnectionErrors(asPool);
    const client = connect();

    client.emit('error', dropped());
    client.emit('error', new Error('Connection terminated unexpectedly'));
    pool.emit('error', dropped());

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[world-postgres] Pooled PostgreSQL connection lost (57P01): terminating connection'
    );
  });

  it('stays quiet once the pool is ending', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pool, asPool, connect } = fakePool();
    handleConnectionErrors(asPool);
    const client = connect();

    pool.ending = true;
    client.emit('error', dropped());

    expect(warn).not.toHaveBeenCalled();
  });

  it('stays quiet while isClosing() returns true', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { asPool, connect } = fakePool();
    let closing = false;
    handleConnectionErrors(asPool, { isClosing: () => closing });

    connect().emit('error', dropped());
    closing = true;
    connect().emit('error', dropped());

    expect(warn).toHaveBeenCalledOnce();
  });
});
