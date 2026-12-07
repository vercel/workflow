import { hkdfSync } from 'node:crypto';
import { ulidToDate, type WorkflowRun } from '@workflow/world';

/**
 * One root key of an encryption key list, and the time from which it applies.
 */
export interface EncryptionKeyEntry {
  /** Names the entry in error messages. Unique within the list. */
  id: string;
  /**
   * The first run creation time this entry applies to: an ISO 8601 string
   * with `Z` or a UTC offset (or a bare `YYYY-MM-DD` date, read as UTC), a
   * `Date`, or epoch milliseconds.
   */
  from: string | Date | number;
  /**
   * A 32-byte root key, as a base64 string or raw bytes, or `null` for "no
   * key": runs created from `from` until the next entry are stored
   * unencrypted.
   */
  key: string | Uint8Array | null;
}

/**
 * Resolves a run's 32-byte encryption key from its ID, or `undefined` to
 * store the run unencrypted. `context` carries the run's `deploymentId` when
 * the caller knows it.
 */
export type GetEncryptionKeyForRun = (
  runId: string,
  context?: { deploymentId?: string } & Record<string, unknown>
) => Promise<Uint8Array | undefined>;

interface ResolvedEntry {
  from: number;
  root: Buffer | null;
}

const ROOT_KEY_BYTES = 32;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const RUN_ID_PREFIX = 'wrun_';
/**
 * ISO 8601 times that mean the same instant in every process: a date-time
 * with `Z` or an offset, or a bare date, which `Date.parse` reads as UTC. A
 * date-time without either is read in the process's local timezone, so the
 * same key list would map a run to different entries on different hosts.
 */
const ABSOLUTE_TIME =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/i;

/**
 * The HKDF `info` label for a run's key. Part of every stored ciphertext's
 * key, so changing it makes existing encrypted runs unreadable.
 */
const runKeyInfo = (runId: string) => `workflow-postgres|${runId}`;

function invalid(message: string): Error {
  return new Error(`Invalid Postgres World encryption keys: ${message}`);
}

function parseRootKey(id: string, key: EncryptionKeyEntry['key']) {
  if (key === null) return null;
  if (typeof key === 'string') {
    if (!BASE64.test(key)) {
      throw invalid(`entry ${JSON.stringify(id)}: key is not base64`);
    }
    key = Buffer.from(key, 'base64');
  }
  if (!(key instanceof Uint8Array) || key.byteLength !== ROOT_KEY_BYTES) {
    throw invalid(
      `entry ${JSON.stringify(id)}: key must be ${ROOT_KEY_BYTES} bytes, or null`
    );
  }
  return Buffer.from(key);
}

function parseFrom(id: string, from: EncryptionKeyEntry['from']): number {
  if (typeof from === 'string' && !ABSOLUTE_TIME.test(from)) {
    throw invalid(
      `entry ${JSON.stringify(id)}: from must be an ISO 8601 time with Z or a UTC offset, such as 2027-01-15T00:00:00Z`
    );
  }
  const time =
    from instanceof Date
      ? from.getTime()
      : typeof from === 'number'
        ? from
        : typeof from === 'string'
          ? Date.parse(from)
          : Number.NaN;
  if (!Number.isFinite(time)) {
    throw invalid(`entry ${JSON.stringify(id)}: from is not a valid time`);
  }
  return time;
}

/**
 * Validates a key list and sorts it newest first. Throws on a malformed
 * entry, a duplicate `id` or a duplicate `from`, so a World configured with a
 * bad list refuses to start instead of picking a key nobody intended.
 */
function resolveEntries(entries: readonly EncryptionKeyEntry[]) {
  if (!Array.isArray(entries)) {
    throw invalid('expected an array of { id, from, key } entries');
  }
  const ids = new Set<string>();
  const froms = new Set<number>();
  const resolved: ResolvedEntry[] = entries.map((entry) => {
    const id = entry?.id;
    if (typeof id !== 'string' || id === '') {
      throw invalid('every entry needs a non-empty string id');
    }
    if (ids.has(id)) throw invalid(`duplicate id ${JSON.stringify(id)}`);
    ids.add(id);
    const from = parseFrom(id, entry.from);
    if (froms.has(from)) {
      throw invalid(
        `entry ${JSON.stringify(id)}: another entry has the same from`
      );
    }
    froms.add(from);
    return { from, root: parseRootKey(id, entry.key) };
  });
  return resolved.sort((a, b) => b.from - a.from);
}

/**
 * Parses the JSON key list of WORKFLOW_POSTGRES_ENCRYPTION_KEYS. Returns
 * `undefined` when the variable is unset or empty.
 */
export function parseEncryptionKeysEnv(
  value: string | undefined
): EncryptionKeyEntry[] | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid('WORKFLOW_POSTGRES_ENCRYPTION_KEYS is not valid JSON');
  }
  if (!Array.isArray(parsed)) {
    throw invalid(
      'WORKFLOW_POSTGRES_ENCRYPTION_KEYS must be a JSON array of { id, from, key } entries'
    );
  }
  return parsed as EncryptionKeyEntry[];
}

/**
 * A key function for a root key list. Each run uses the newest entry whose
 * `from` is at or before the run's creation time, read from the ULID in its
 * ID, so every process maps a run to the same entry without I/O. The run's
 * key is HKDF-SHA256 of that entry's root key, with 32 zero bytes as salt and
 * `workflow-postgres|<runId>` as info. Runs created before the oldest entry,
 * or under a `null` entry, are stored unencrypted.
 */
export function createKeyListResolver(
  entries: readonly EncryptionKeyEntry[]
): GetEncryptionKeyForRun {
  const resolved = resolveEntries(entries);
  const salt = new Uint8Array(32);
  return async (runId) => {
    if (!runId.startsWith(RUN_ID_PREFIX)) return undefined;
    // An ID without a ULID time can't have been encrypted by this resolver
    // either, so treating it as unencrypted keeps reads consistent.
    const createdAt = ulidToDate(runId.slice(RUN_ID_PREFIX.length))?.getTime();
    if (createdAt === undefined) return undefined;
    const entry = resolved.find((candidate) => candidate.from <= createdAt);
    if (!entry?.root) return undefined;
    return new Uint8Array(
      hkdfSync('sha256', entry.root, salt, runKeyInfo(runId), 32)
    );
  };
}

/**
 * The World's `getEncryptionKeyForRun()`, which the runtime calls either with
 * a run or with a run ID and a context. Both shapes reach `resolve` as a run
 * ID and the run's `deploymentId`, so they return the same key.
 */
export function toWorldKeyFunction(resolve: GetEncryptionKeyForRun) {
  function getEncryptionKeyForRun(
    run: WorkflowRun
  ): Promise<Uint8Array | undefined>;
  function getEncryptionKeyForRun(
    runId: string,
    context?: Record<string, unknown>
  ): Promise<Uint8Array | undefined>;
  function getEncryptionKeyForRun(
    run: WorkflowRun | string,
    context?: Record<string, unknown>
  ) {
    return typeof run === 'string'
      ? resolve(run, context)
      : resolve(run.runId, { deploymentId: run.deploymentId });
  }
  return getEncryptionKeyForRun;
}
