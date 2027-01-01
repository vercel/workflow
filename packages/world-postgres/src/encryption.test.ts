import { hkdfSync, randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createKeyListResolver,
  type EncryptionKeyEntry,
  parseEncryptionKeysEnv,
  toWorldKeyFunction,
} from './encryption.js';
import { createWorld } from './index.js';

// The streamer opens its LISTEN connection when the World is created; these
// tests only read how createWorld() configures encryption.
vi.mock('./streamer.js', () => ({
  createStreamer: () => ({ streams: {}, close: async () => {} }),
}));

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2027-01-15T00:00:00Z');
const runIdAt = (time: number) => `wrun_${ulid(time)}`;
const rootKey = () => randomBytes(32).toString('base64');
const hex = (key: Uint8Array | undefined) =>
  key && Buffer.from(key).toString('hex');

describe('createKeyListResolver', () => {
  const k1 = rootKey();
  const k2 = rootKey();
  const entries: EncryptionKeyEntry[] = [
    { id: 'k2', from: new Date(T0 + 30 * DAY).toISOString(), key: k2 },
    { id: 'k1', from: new Date(T0).toISOString(), key: k1 },
  ];
  const resolve = createKeyListResolver(entries);

  it('stores runs created before the oldest entry unencrypted', async () => {
    expect(await resolve(runIdAt(T0 - 1))).toBeUndefined();
  });

  it('uses the newest entry whose from is at or before the run creation time', async () => {
    const onlyK1 = createKeyListResolver([entries[1]]);
    const onlyK2 = createKeyListResolver([{ ...entries[0], from: T0 }]);
    const early = runIdAt(T0);
    const late = runIdAt(T0 + 30 * DAY);
    expect(hex(await resolve(early))).toBe(hex(await onlyK1(early)));
    expect(hex(await resolve(late))).toBe(hex(await onlyK2(late)));
    expect(hex(await resolve(late))).not.toBe(hex(await onlyK1(late)));
  });

  it('derives a distinct 32-byte key per run, the same in every process', async () => {
    const a = runIdAt(T0 + DAY);
    const b = runIdAt(T0 + DAY);
    const keyA = await resolve(a);
    expect(keyA).toHaveLength(32);
    expect(hex(keyA)).not.toBe(hex(await resolve(b)));
    // Another process builds its own resolver from the same list.
    expect(hex(await createKeyListResolver(entries)(a))).toBe(hex(keyA));
  });

  // The derivation is a compatibility contract: runs encrypted by the World
  // module the docs used to describe must stay readable with the built-in
  // key list, without a cutoff.
  it('matches HKDF-SHA256(root, zero salt, "workflow-postgres|<runId>")', async () => {
    const runId = runIdAt(T0 + DAY);
    const expected = hkdfSync(
      'sha256',
      Buffer.from(k1, 'base64'),
      new Uint8Array(32),
      `workflow-postgres|${runId}`,
      32
    );
    expect(hex(await resolve(runId))).toBe(
      Buffer.from(expected).toString('hex')
    );
  });

  it('stores runs under a null entry unencrypted and keeps older entries', async () => {
    const withOff = createKeyListResolver([
      { id: 'off', from: T0 + 10 * DAY, key: null },
      ...entries.slice(1),
    ]);
    expect(await withOff(runIdAt(T0 + 10 * DAY))).toBeUndefined();
    const older = runIdAt(T0 + DAY);
    expect(hex(await withOff(older))).toBe(hex(await resolve(older)));
  });

  it('accepts from as a Date or epoch milliseconds, and raw key bytes', async () => {
    const runId = runIdAt(T0 + DAY);
    const bytes = createKeyListResolver([
      { id: 'k1', from: new Date(T0), key: Buffer.from(k1, 'base64') },
    ]);
    const millis = createKeyListResolver([{ id: 'k1', from: T0, key: k1 }]);
    expect(hex(await bytes(runId))).toBe(hex(await resolve(runId)));
    expect(hex(await millis(runId))).toBe(hex(await resolve(runId)));
  });

  it('reads an ISO from with an offset, or a bare date, as an absolute time', async () => {
    const runId = runIdAt(T0);
    const utc = createKeyListResolver([{ id: 'k1', from: T0, key: k1 }]);
    for (const from of [
      '2027-01-15',
      '2027-01-15T00:00:00Z',
      '2027-01-15T01:00:00+01:00',
    ]) {
      const resolver = createKeyListResolver([{ id: 'k1', from, key: k1 }]);
      expect(hex(await resolver(runId))).toBe(hex(await utc(runId)));
      expect(await resolver(runIdAt(T0 - 1))).toBeUndefined();
    }
  });

  it('stores IDs without a ULID time unencrypted', async () => {
    expect(await resolve('wrun_test')).toBeUndefined();
    expect(await resolve('not-a-run-id')).toBeUndefined();
  });

  it.each([
    ['a key that is not base64', [{ id: 'k', from: T0, key: 'not base64!' }]],
    [
      'a key that is not 32 bytes',
      [{ id: 'k', from: T0, key: randomBytes(16).toString('base64') }],
    ],
    ['an invalid from', [{ id: 'k', from: 'soon', key: rootKey() }]],
    // Read in each process's local timezone, so hosts would disagree
    [
      'a from without a timezone',
      [{ id: 'k', from: '2027-01-15T00:00:00', key: rootKey() }],
    ],
    [
      'a from in a non-ISO format',
      [{ id: 'k', from: 'Jan 15 2027', key: rootKey() }],
    ],
    ['a missing id', [{ from: T0, key: rootKey() }]],
    [
      'a duplicate id',
      [
        { id: 'k', from: T0, key: rootKey() },
        { id: 'k', from: T0 + DAY, key: rootKey() },
      ],
    ],
    [
      'a duplicate from',
      [
        { id: 'a', from: T0, key: rootKey() },
        { id: 'b', from: T0, key: rootKey() },
      ],
    ],
  ])('rejects %s', (_, list) => {
    expect(() =>
      createKeyListResolver(list as unknown as EncryptionKeyEntry[])
    ).toThrow(/Invalid Postgres World encryption keys/);
  });
});

describe('parseEncryptionKeysEnv', () => {
  it('treats an unset or blank variable as no keys', () => {
    expect(parseEncryptionKeysEnv(undefined)).toBeUndefined();
    expect(parseEncryptionKeysEnv('  ')).toBeUndefined();
  });

  it('rejects invalid JSON and non-array values', () => {
    expect(() => parseEncryptionKeysEnv('[{')).toThrow(/not valid JSON/);
    expect(() => parseEncryptionKeysEnv('{"id":"k"}')).toThrow(/JSON array/);
  });
});

describe('toWorldKeyFunction', () => {
  it('passes both call shapes to the resolver as a run ID and deploymentId', async () => {
    const resolve = vi.fn(async () => new Uint8Array(32));
    const getKey = toWorldKeyFunction(resolve);
    await getKey('wrun_a', { deploymentId: 'v1' });
    await getKey({ runId: 'wrun_b', deploymentId: 'v2' } as never);
    expect(resolve.mock.calls).toEqual([
      ['wrun_a', { deploymentId: 'v1' }],
      ['wrun_b', { deploymentId: 'v2' }],
    ]);
  });
});

describe('createWorld encryption configuration', () => {
  // Nothing listens on port 1: the pool connects lazily, and no test here
  // runs a query.
  const connectionString = 'postgres://world:world@127.0.0.1:1/world';
  const previous = process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS;
  afterEach(() => {
    if (previous === undefined)
      delete process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS;
    else process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS = previous;
  });
  const keyList = () => [{ id: 'k1', from: T0, key: rootKey() }];

  it('has no getEncryptionKeyForRun without keys or a callback', async () => {
    delete process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS;
    const world = createWorld({ connectionString });
    expect(world.getEncryptionKeyForRun).toBeUndefined();
    await world.close?.();
  });

  it('reads WORKFLOW_POSTGRES_ENCRYPTION_KEYS even when a config is passed', async () => {
    process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS = JSON.stringify(keyList());
    const world = createWorld({ connectionString });
    expect(await world.getEncryptionKeyForRun?.(runIdAt(T0))).toHaveLength(32);
    await world.close?.();
  });

  it('uses a getEncryptionKeyForRun callback', async () => {
    delete process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS;
    const key = new Uint8Array(32).fill(7);
    const world = createWorld({
      connectionString,
      getEncryptionKeyForRun: async () => key,
    });
    expect(await world.getEncryptionKeyForRun?.('wrun_x')).toBe(key);
    await world.close?.();
  });

  it('refuses to start with a malformed key list or with a callback and keys', () => {
    process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS = '[{"id":"k1"}]';
    expect(() => createWorld({ connectionString })).toThrow(
      /Invalid Postgres World encryption keys/
    );
    delete process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS;
    expect(() =>
      createWorld({
        connectionString,
        encryptionKeys: keyList(),
        getEncryptionKeyForRun: async () => undefined,
      })
    ).toThrow(/not both/);
  });
});
