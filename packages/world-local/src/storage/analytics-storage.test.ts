import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  HookNotFoundError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  ANALYTICS_EVENTS_GET_MANY_LIMIT,
  ANALYTICS_PAGE_LIMIT,
  ANALYTICS_RUN_SCOPED_PAGE_LIMIT,
  AnalyticsAttributeKeySchema,
  AnalyticsEventSchema,
  AnalyticsHookSchema,
  AnalyticsRunSchema,
  AnalyticsStepSchema,
  AnalyticsWaitSchema,
  type PaginatedResponse,
  SPEC_VERSION_CURRENT,
  startHookId,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseFor } from '../db/index.js';
import { SCHEMA_VERSION } from '../db/schema.js';
import { createWorld } from '../index.js';
import { createStorage, type LocalStorage } from '../storage/index.js';
import {
  completeWait,
  createHook,
  createRun,
  createStep,
  createWait,
  disposeHook,
  updateRun,
  updateStep,
} from '../test-helpers.js';
import {
  ANALYTICS_DEFAULT_PAGE_LIMIT,
  HOOK_CREATIONS_INDEX,
} from './analytics-storage.js';

/**
 * `world.analytics` on the Local World, against a real SQLite database in a
 * temporary data directory. Every row is also parsed with the Analytics
 * schemas from `@workflow/world`, so a shape the CLI or the web UI could not
 * read fails here.
 */

let dataDir: string;
let storage: LocalStorage;

beforeEach(() => {
  vi.stubEnv('WORKFLOW_LOCAL_SQLITE_KEEP_CONNECTIONS', '1');
  dataDir = mkdtempSync(path.join(tmpdir(), 'analytics-storage-'));
  storage = createStorage(dataDir);
});

afterEach(() => {
  vi.useRealTimers();
  databaseFor(dataDir).close();
  rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const ORDER = 'workflow//./src/workflows/order//processOrder';
const DIGEST = 'workflow//./src/workflows/mail//sendDigest';
const CHARGE = 'step//./src/workflows/order//chargeCard';
const SHIP = 'step//./src/workflows/order//shipItem';
const SECRET = new TextEncoder().encode('secret-payload');

const at = (iso: string) => vi.setSystemTime(new Date(iso));

async function newRun(
  s: LocalStorage,
  workflowName = ORDER,
  attributes?: Record<string, string>
) {
  const run = await createRun(s, {
    deploymentId: 'dpl_test',
    workflowName,
    input: SECRET,
    ...(attributes ? { attributes } : {}),
  });
  return run.runId;
}

async function setAttribute(runId: string, key: string, value: string) {
  await storage.events.create(runId, {
    eventType: 'attr_set',
    specVersion: SPEC_VERSION_CURRENT,
    eventData: {
      changes: [{ key, value }],
      writer: { type: 'external' },
    },
  } as never);
}

/** Every page of a listing, following its cursor. */
async function walk<T>(
  list: (cursor?: string) => Promise<PaginatedResponse<T>>
): Promise<T[][]> {
  const pages: T[][] = [];
  let cursor: string | undefined;
  do {
    const page = await list(cursor);
    pages.push(page.data);
    cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
    if (page.hasMore) expect(page.cursor).toBeTruthy();
    else if (page.data.length === 0) expect(page.cursor).toBeNull();
  } while (cursor);
  return pages;
}

/** No payload field and no hook token, at any depth. */
function expectMetadataOnly(value: unknown) {
  const text = JSON.stringify(value);
  for (const key of [
    'input',
    'output',
    'error',
    'eventData',
    'metadata',
    'token',
  ]) {
    expect(text).not.toContain(`"${key}"`);
  }
  expect(text).not.toContain('secret-payload');
  expect(text).not.toContain('tok-');
}

async function rejectsInvalid(promise: Promise<unknown>, field: string) {
  const error = await promise.catch((e) => e);
  expect(error).toBeInstanceOf(WorkflowWorldError);
  expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', field });
}

describe('Local World analytics', () => {
  it('is on the World, with usage under it and not at the top level', () => {
    const world = createWorld({ dataDir });
    for (const ns of [
      'runs',
      'attributes',
      'steps',
      'events',
      'hooks',
      'waits',
    ] as const) {
      expect(world.analytics?.[ns]).toBeDefined();
    }
    expect(typeof world.analytics?.usage?.getRun).toBe('function');
    // The deprecated alias stays.
    expect(typeof world.experimental_usage?.getRun).toBe('function');
  });

  describe('runs', () => {
    it('gets one run as metadata', async () => {
      const runId = await newRun(storage, ORDER, { region: 'eu' });
      await updateRun(storage, runId, 'run_started');
      await updateRun(storage, runId, 'run_failed', {
        error: SECRET,
        errorCode: 'USER_ERROR',
      });
      const run = await storage.analytics.runs.get(runId);
      expect(AnalyticsRunSchema.parse(run)).toEqual(run);
      expect(run).toMatchObject({
        runId,
        status: 'failed',
        deploymentId: 'dpl_test',
        workflowName: ORDER,
        attributes: { region: 'eu' },
        errorCode: 'USER_ERROR',
      });
      expect(run.startedAt).toBeInstanceOf(Date);
      expect(run.completedAt).toBeInstanceOf(Date);
      expectMetadataOnly(run);
      // The same run storage returns, minus its payloads.
      const stored = await storage.runs.get(runId, { resolveData: 'none' });
      expect(run.createdAt).toEqual(stored.createdAt);
      expect(run.updatedAt).toEqual(stored.updatedAt);
    });

    it('rejects a run it does not see, like runs.get', async () => {
      await expect(
        storage.analytics.runs.get('wrun_missing')
      ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
      await expect(storage.analytics.runs.get('../x')).rejects.toThrow(
        /Unsafe runId/
      );
    });

    it('lists nothing from an empty data directory', async () => {
      expect(await storage.analytics.runs.list()).toEqual({
        data: [],
        cursor: null,
        hasMore: false,
      });
      // Without a database file it creates none.
      const empty = createStorage(
        mkdtempSync(path.join(tmpdir(), 'analytics-empty-'))
      );
      expect((await empty.analytics.runs.list()).data).toEqual([]);
    });

    it('pages newest first by default, in storage order, both ways', async () => {
      for (let i = 0; i < 5; i++) await newRun(storage);
      const stored = (await storage.runs.list({ resolveData: 'none' })).data;
      for (const sortOrder of ['desc', 'asc'] as const) {
        const pages = await walk((cursor) =>
          storage.analytics.runs.list({
            pagination: { limit: 2, cursor, sortOrder },
          })
        );
        expect(pages.map((p) => p.length)).toEqual([2, 2, 1]);
        const ids = pages.flat().map((run) => run.runId);
        const expected = stored.map((run) => run.runId);
        expect(ids).toEqual(
          sortOrder === 'desc' ? expected : [...expected].reverse()
        );
      }
      // A storage cursor pages the analytics listing the same way.
      const first = await storage.runs.list({
        pagination: { limit: 2 },
        resolveData: 'none',
      });
      const next = await storage.analytics.runs.list({
        pagination: { limit: 2, cursor: first.cursor ?? undefined },
      });
      expect(next.data.map((run) => run.runId)).toEqual(
        stored.slice(2, 4).map((run) => run.runId)
      );
    });

    it('defaults to a page of 40 and bounds the limit like world-vercel', async () => {
      expect(ANALYTICS_DEFAULT_PAGE_LIMIT).toBe(40);
      for (let i = 0; i < 41; i++) await newRun(storage);
      const page = await storage.analytics.runs.list();
      expect(page.data).toHaveLength(40);
      expect(page.hasMore).toBe(true);
      for (const limit of [0, ANALYTICS_PAGE_LIMIT + 1, 1.5]) {
        await rejectsInvalid(
          storage.analytics.runs.list({ pagination: { limit } }),
          'pagination.limit'
        );
      }
      expect(
        (
          await storage.analytics.runs.list({
            pagination: { limit: ANALYTICS_PAGE_LIMIT },
          })
        ).data
      ).toHaveLength(41);
    });

    it('filters by workflow name and status', async () => {
      const order = await newRun(storage, ORDER);
      const digest = await newRun(storage, DIGEST);
      await updateRun(storage, digest, 'run_started');
      const ids = async (params: object) =>
        (await storage.analytics.runs.list(params)).data.map((r) => r.runId);
      expect(await ids({ workflowName: ORDER })).toEqual([order]);
      expect(await ids({ status: 'running' })).toEqual([digest]);
      expect(await ids({ workflowName: ORDER, status: 'running' })).toEqual([]);
      expect(await ids({ workflowName: 'nope' })).toEqual([]);
    });

    it('filters by every attribute pair, latest write wins', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      at('2026-01-01T00:00:00.000Z');
      const a = await newRun(storage, ORDER, { region: 'eu', tier: 'gold' });
      at('2026-01-01T00:00:01.000Z');
      const b = await newRun(storage, ORDER, { region: 'eu' });
      at('2026-01-01T00:00:02.000Z');
      const c = await newRun(storage, ORDER, { region: 'us' });
      await updateRun(storage, c, 'run_started');
      // b moves to us: it no longer matches eu.
      await setAttribute(b, 'region', 'us');
      const ids = async (attributes: Record<string, string>) =>
        (await storage.analytics.runs.list({ attributes })).data.map(
          (r) => r.runId
        );
      expect(await ids({ region: 'eu' })).toEqual([a]);
      expect(await ids({ region: 'us' })).toEqual([c, b]);
      expect(await ids({ region: 'eu', tier: 'gold' })).toEqual([a]);
      expect(await ids({ region: 'us', tier: 'gold' })).toEqual([]);
      expect(await ids({ missing: 'x' })).toEqual([]);
      // An empty filter filters nothing, as on world-vercel.
      expect(await ids({})).toHaveLength(3);
      // A key with JSON path characters is matched as a key.
      const odd = await newRun(storage, ORDER, { 'a.b "c"': 'v' });
      expect(await ids({ 'a.b "c"': 'v' })).toEqual([odd]);
    });

    it('rejects attribute filters world-vercel rejects', async () => {
      const nine = Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [`k${i}`, 'v'])
      );
      await rejectsInvalid(
        storage.analytics.runs.list({ attributes: nine }),
        'attributes'
      );
      await rejectsInvalid(
        storage.analytics.runs.list({ attributes: { k: 'x'.repeat(300) } }),
        'attributes'
      );
    });

    it('keeps runs active in a startTime/endTime window', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      at('2026-01-01T00:00:00.000Z');
      const early = await newRun(storage); // finishes before the window
      await updateRun(storage, early, 'run_started');
      at('2026-01-01T00:30:00.000Z');
      await updateRun(storage, early, 'run_completed', { output: SECRET });
      at('2026-01-01T00:45:00.000Z');
      const spanning = await newRun(storage); // still running
      at('2026-01-01T01:30:00.000Z');
      const inside = await newRun(storage);
      at('2026-01-01T03:00:00.000Z');
      await newRun(storage); // after the window
      const ids = async (startTime: string, endTime: string) =>
        (await storage.analytics.runs.list({ startTime, endTime })).data.map(
          (r) => r.runId
        );
      expect(
        await ids('2026-01-01T01:00:00.000Z', '2026-01-01T02:00:00.000Z')
      ).toEqual([inside, spanning]);
      // The edges are inclusive.
      expect(
        await ids('2026-01-01T00:30:00.000Z', '2026-01-01T00:30:00.000Z')
      ).toEqual([early]);
      // Any parseable time, not only UTC ISO.
      expect(
        await ids('2026-01-01T02:30:00+01:00', '2026-01-01T02:30:00+01:00')
      ).toEqual([inside, spanning]);
    });

    it('rejects a half or malformed window', async () => {
      await rejectsInvalid(
        storage.analytics.runs.list({ startTime: '2026-01-01T00:00:00Z' }),
        'endTime'
      );
      await rejectsInvalid(
        storage.analytics.runs.list({ endTime: '2026-01-01T00:00:00Z' }),
        'startTime'
      );
      await rejectsInvalid(
        storage.analytics.runs.list({ startTime: 'soon', endTime: 'later' }),
        'startTime'
      );
      await rejectsInvalid(
        storage.analytics.runs.list({
          startTime: '2026-01-02T00:00:00Z',
          endTime: '2026-01-01T00:00:00Z',
        }),
        'startTime'
      );
    });

    it('never fails a window for being old: there is no plan window', async () => {
      const runId = await newRun(storage);
      const page = await storage.analytics.runs.list({
        startTime: '1970-01-01T00:00:00.000Z',
        endTime: '2999-01-01T00:00:00.000Z',
      });
      expect(page.data.map((r) => r.runId)).toEqual([runId]);
      expect(page).not.toHaveProperty('pageInfo');
    });

    it('scopes tags as storage does: get is scoped, list reads every tag', async () => {
      const tagged = createStorage(dataDir, 'vitest-0');
      const other = createStorage(dataDir, 'vitest-1');
      const untaggedRun = await newRun(storage, ORDER);
      const taggedRun = await newRun(tagged, DIGEST);
      // get: a tagged World sees its own and untagged runs.
      await expect(tagged.analytics.runs.get(taggedRun)).resolves.toMatchObject(
        { runId: taggedRun }
      );
      await expect(
        tagged.analytics.runs.get(untaggedRun)
      ).resolves.toMatchObject({ runId: untaggedRun });
      for (const s of [storage, other]) {
        await expect(s.analytics.runs.get(taggedRun)).rejects.toBeInstanceOf(
          WorkflowRunNotFoundError
        );
        await expect(s.runs.get(taggedRun)).rejects.toBeInstanceOf(
          WorkflowRunNotFoundError
        );
      }
      // list: every tag, as `storage.runs.list` lists them.
      for (const s of [storage, tagged, other]) {
        const analytics = (await s.analytics.runs.list()).data.map(
          (r) => r.runId
        );
        const stored = (await s.runs.list({ resolveData: 'none' })).data.map(
          (r) => r.runId
        );
        expect(analytics).toEqual(stored);
        expect(analytics.sort()).toEqual([untaggedRun, taggedRun].sort());
      }
    });
  });

  describe('attributes', () => {
    it('lists only text values, as the runs.list attribute filter matches them', async () => {
      const runId = await newRun(storage, ORDER, { region: 'eu' });
      // A value that isn't a string, written to the run record directly:
      // nothing in the World writes one, but both listings must agree.
      databaseFor(dataDir).run(
        "UPDATE runs SET doc = json_set(doc, '$.attributes.count', 7, '$.attributes.empty', json('null')) WHERE run_id = ?",
        runId
      );
      const keys = await storage.analytics.attributes.list();
      expect(keys.data.map((row) => row.key)).toEqual(['region']);
      expect(
        (
          await storage.analytics.runs.list({
            attributes: { count: '7' },
          })
        ).data
      ).toEqual([]);
    });

    it('lists keys alphabetically with run counts and first/last seen', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      at('2026-01-01T00:00:00.000Z');
      const a = await newRun(storage, ORDER, { region: 'eu', tier: 'gold' });
      at('2026-01-01T00:00:05.000Z');
      await newRun(storage, DIGEST, { region: 'us' });
      at('2026-01-01T00:00:09.000Z');
      await setAttribute(a, 'zone', 'z1');
      const page = await storage.analytics.attributes.list();
      for (const row of page.data) {
        expect(AnalyticsAttributeKeySchema.parse(row)).toEqual(row);
      }
      expect(page).toEqual({
        data: [
          {
            key: 'region',
            runCount: 2,
            firstSeenAt: new Date('2026-01-01T00:00:00.000Z'),
            lastSeenAt: new Date('2026-01-01T00:00:09.000Z'),
          },
          {
            key: 'tier',
            runCount: 1,
            firstSeenAt: new Date('2026-01-01T00:00:00.000Z'),
            lastSeenAt: new Date('2026-01-01T00:00:09.000Z'),
          },
          {
            key: 'zone',
            runCount: 1,
            firstSeenAt: new Date('2026-01-01T00:00:00.000Z'),
            lastSeenAt: new Date('2026-01-01T00:00:09.000Z'),
          },
        ],
        cursor: 'zone',
        hasMore: false,
      });
      const digestOnly = await storage.analytics.attributes.list({
        workflowName: DIGEST,
      });
      expect(digestOnly.data).toMatchObject([{ key: 'region', runCount: 1 }]);
    });

    it('pages by key, both ways', async () => {
      await newRun(storage, ORDER, { a: '1', b: '1', c: '1', d: '1', e: '1' });
      for (const sortOrder of ['asc', 'desc'] as const) {
        const pages = await walk((cursor) =>
          storage.analytics.attributes.list({
            pagination: { limit: 2, cursor, sortOrder },
          })
        );
        const keys = pages.flat().map((row) => row.key);
        expect(pages.map((p) => p.length)).toEqual([2, 2, 1]);
        expect(keys).toEqual(
          sortOrder === 'asc'
            ? ['a', 'b', 'c', 'd', 'e']
            : ['e', 'd', 'c', 'b', 'a']
        );
      }
      await rejectsInvalid(
        storage.analytics.attributes.list({
          pagination: { limit: ANALYTICS_PAGE_LIMIT + 1 },
        }),
        'pagination.limit'
      );
    });

    it('keeps runs active in the window and is empty without runs', async () => {
      expect((await storage.analytics.attributes.list()).data).toEqual([]);
      vi.useFakeTimers({ toFake: ['Date'] });
      at('2026-01-01T00:00:00.000Z');
      const old = await newRun(storage, ORDER, { old: '1' });
      await updateRun(storage, old, 'run_started');
      await updateRun(storage, old, 'run_completed', { output: SECRET });
      at('2026-01-02T00:00:00.000Z');
      await newRun(storage, ORDER, { recent: '1' });
      const keys = async (startTime: string, endTime: string) =>
        (
          await storage.analytics.attributes.list({ startTime, endTime })
        ).data.map((row) => row.key);
      expect(
        await keys('2026-01-01T12:00:00.000Z', '2026-01-03T00:00:00.000Z')
      ).toEqual(['recent']);
      expect(
        await keys('2025-12-31T00:00:00.000Z', '2026-01-01T12:00:00.000Z')
      ).toEqual(['old']);
      await rejectsInvalid(
        storage.analytics.attributes.list({ startTime: '2026-01-01' }),
        'endTime'
      );
    });
  });

  describe('steps', () => {
    async function runWithSteps(count: number) {
      const runId = await newRun(storage);
      await updateRun(storage, runId, 'run_started');
      for (let i = 0; i < count; i++) {
        await createStep(storage, runId, {
          stepId: `step_${i}`,
          stepName: i % 2 ? SHIP : CHARGE,
          input: SECRET,
        });
      }
      return runId;
    }

    it('gets one step as metadata', async () => {
      const runId = await runWithSteps(1);
      await updateStep(storage, runId, 'step_0', 'step_started');
      await updateStep(storage, runId, 'step_0', 'step_retrying', {
        error: SECRET,
        retryAfter: new Date('2030-01-01T00:00:00.000Z'),
      });
      const step = await storage.analytics.steps.get(runId, 'step_0');
      expect(AnalyticsStepSchema.parse(step)).toEqual(step);
      expect(step).toMatchObject({
        runId,
        stepId: 'step_0',
        stepName: CHARGE,
        status: 'pending',
        attempt: 1,
        retryAfter: new Date('2030-01-01T00:00:00.000Z'),
      });
      expectMetadataOnly(step);
    });

    it('rejects a step it does not have', async () => {
      const runId = await runWithSteps(1);
      const error = await storage.analytics.steps
        .get(runId, 'step_nope')
        .catch((e) => e);
      expect(error).toBeInstanceOf(WorkflowWorldError);
      expect(error.status).toBe(404);
      await expect(
        storage.analytics.steps.get('wrun_missing', 'step_0')
      ).rejects.toMatchObject({ status: 404 });
    });

    it('pages a run in storage order, both ways', async () => {
      const runId = await runWithSteps(5);
      for (const sortOrder of ['desc', 'asc'] as const) {
        const pages = await walk((cursor) =>
          storage.analytics.steps.list({
            runId,
            pagination: { limit: 2, cursor, sortOrder },
          })
        );
        const stored = await storage.steps.list({
          runId,
          pagination: { limit: 10, sortOrder },
          resolveData: 'none',
        });
        expect(pages.flat().map((s) => s.stepId)).toEqual(
          stored.data.map((s) => s.stepId)
        );
      }
      await rejectsInvalid(
        storage.analytics.steps.list({
          runId,
          pagination: { limit: ANALYTICS_RUN_SCOPED_PAGE_LIMIT + 1 },
        }),
        'pagination.limit'
      );
      // Up to 1000 for a run-scoped listing.
      expect(
        (
          await storage.analytics.steps.list({
            runId,
            pagination: { limit: ANALYTICS_RUN_SCOPED_PAGE_LIMIT },
          })
        ).data
      ).toHaveLength(5);
    });

    it('lists nothing for a run without steps or an unknown run', async () => {
      const runId = await runWithSteps(0);
      for (const id of [runId, 'wrun_missing']) {
        expect(await storage.analytics.steps.list({ runId: id })).toEqual({
          data: [],
          cursor: null,
          hasMore: false,
        });
      }
    });
  });

  describe('events', () => {
    async function busyRun() {
      const runId = await newRun(storage);
      await updateRun(storage, runId, 'run_started');
      await createStep(storage, runId, {
        stepId: 'step_a',
        stepName: CHARGE,
        input: SECRET,
      });
      await updateStep(storage, runId, 'step_a', 'step_started');
      await updateStep(storage, runId, 'step_a', 'step_completed', {
        result: SECRET,
      });
      await createWait(storage, runId, {
        waitId: 'wait_a',
        resumeAt: new Date('2030-01-01T00:00:00.000Z'),
      });
      await createHook(storage, runId, {
        hookId: 'hook_a',
        token: 'tok-a',
        metadata: SECRET,
      });
      return runId;
    }

    it('lists a run as metadata, with the run and step names on each row', async () => {
      const runId = await busyRun();
      const page = await storage.analytics.events.list({ runId });
      for (const event of page.data) {
        expect(AnalyticsEventSchema.parse(event)).toEqual(event);
      }
      expectMetadataOnly(page);
      expect(page.data.map((e) => e.eventType)).toEqual([
        'run_created',
        'run_started',
        'step_created',
        'step_started',
        'step_completed',
        'wait_created',
        'hook_created',
      ]);
      const stored = await storage.events.list({
        runId,
        resolveData: 'none',
      });
      expect(page.data.map((e) => e.eventId)).toEqual(
        stored.data.map((e) => e.eventId)
      );
      const run = await storage.runs.get(runId);
      for (const event of page.data) {
        expect(event).toMatchObject({
          runId,
          workflowName: ORDER,
          deploymentId: 'dpl_test',
          runCreatedAt: run.createdAt,
        });
      }
      const step = page.data.filter((e) => e.correlationId === 'step_a');
      expect(step.map((e) => e.stepName)).toEqual([CHARGE, CHARGE, CHARGE]);
      expect(
        page.data.find((e) => e.eventType === 'wait_created')
      ).toMatchObject({ resumeAt: new Date('2030-01-01T00:00:00.000Z') });
      expect(
        page.data.find((e) => e.eventType === 'hook_created')
      ).toMatchObject({ isWebhook: false, isSystem: false });
    });

    it('filters by event type and correlation id, both and neither', async () => {
      const runId = await busyRun();
      const types = async (params: object) =>
        (await storage.analytics.events.list({ runId, ...params })).data.map(
          (e) => e.eventType
        );
      expect(await types({ eventType: 'step_started' })).toEqual([
        'step_started',
      ]);
      expect(await types({ correlationId: 'step_a' })).toEqual([
        'step_created',
        'step_started',
        'step_completed',
      ]);
      expect(
        await types({ correlationId: 'step_a', eventType: 'step_completed' })
      ).toEqual(['step_completed']);
      expect(await types({ correlationId: 'step_nope' })).toEqual([]);
      expect(await types({ eventType: 'run_failed' })).toEqual([]);
      await expect(
        storage.analytics.events.list({ runId, correlationId: '' })
      ).rejects.toThrow(/Unsafe correlationId/);
    });

    it('pages with storage event cursors, both ways', async () => {
      const runId = await busyRun();
      const all = (await storage.events.list({ runId, resolveData: 'none' }))
        .data;
      for (const sortOrder of ['asc', 'desc'] as const) {
        const pages = await walk((cursor) =>
          storage.analytics.events.list({
            runId,
            pagination: { limit: 3, cursor, sortOrder },
          })
        );
        expect(pages.map((p) => p.length)).toEqual([3, 3, 1]);
        const ids = all.map((e) => e.eventId);
        expect(pages.flat().map((e) => e.eventId)).toEqual(
          sortOrder === 'asc' ? ids : [...ids].reverse()
        );
      }
      const correlated = await walk((cursor) =>
        storage.analytics.events.list({
          runId,
          correlationId: 'step_a',
          pagination: { limit: 1, cursor },
        })
      );
      expect(correlated.map((p) => p.length)).toEqual([1, 1, 1]);
      await rejectsInvalid(
        storage.analytics.events.list({
          runId,
          pagination: { limit: ANALYTICS_RUN_SCOPED_PAGE_LIMIT + 1 },
        }),
        'pagination.limit'
      );
    });

    it('listByCorrelationId is list({ runId, correlationId })', async () => {
      const runId = await busyRun();
      const viaList = await storage.analytics.events.list({
        runId,
        correlationId: 'hook_a',
      });
      const deprecated = await storage.analytics.events.listByCorrelationId({
        runId,
        correlationId: 'hook_a',
      });
      expect(deprecated).toEqual(viaList);
      expect(deprecated.data.map((e) => e.eventType)).toEqual(['hook_created']);
      // Required here: an empty id is not an unfiltered listing.
      await expect(
        storage.analytics.events.listByCorrelationId({
          runId,
          correlationId: '',
        })
      ).rejects.toThrow(/Unsafe correlationId/);
    });

    it('gets one event and many, omitting ids it does not have', async () => {
      const runId = await busyRun();
      const all = (await storage.events.list({ runId, resolveData: 'none' }))
        .data;
      const third = await storage.analytics.events.get(runId, all[2].eventId);
      expect(third).toMatchObject({
        eventId: all[2].eventId,
        eventType: 'step_created',
        stepName: CHARGE,
      });
      expectMetadataOnly(third);
      await expect(
        storage.analytics.events.get(runId, 'evnt_nope')
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        storage.analytics.events.get('wrun_missing', all[0].eventId)
      ).rejects.toMatchObject({ status: 404 });

      const many = await storage.analytics.events.getMany(runId, [
        all[4].eventId,
        all[0].eventId,
        all[4].eventId,
        'evnt_nope',
      ]);
      expect(many.map((e) => e.eventId).sort()).toEqual(
        [all[0].eventId, all[4].eventId].sort()
      );
      expect(
        await storage.analytics.events.getMany('wrun_missing', [all[0].eventId])
      ).toEqual([]);
      await rejectsInvalid(
        storage.analytics.events.getMany(runId, []),
        'eventIds'
      );
      await rejectsInvalid(
        storage.analytics.events.getMany(
          runId,
          Array.from(
            { length: ANALYTICS_EVENTS_GET_MANY_LIMIT + 1 },
            (_, i) => `evnt_${i}`
          )
        ),
        'eventIds'
      );
    });

    it('lists nothing for an unknown run', async () => {
      expect(
        await storage.analytics.events.list({ runId: 'wrun_missing' })
      ).toEqual({ data: [], cursor: null, hasMore: false });
    });
  });

  describe('hooks', () => {
    it('lists every hook of a run with its status, past the run end', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      at('2026-01-01T00:00:00.000Z');
      const runId = await newRun(storage);
      await updateRun(storage, runId, 'run_started');
      at('2026-01-01T00:00:01.000Z');
      await createHook(storage, runId, {
        hookId: 'hook_a',
        token: 'tok-a',
        metadata: SECRET,
      });
      at('2026-01-01T00:00:02.000Z');
      await createHook(storage, runId, { hookId: 'hook_b', token: 'tok-b' });
      at('2026-01-01T00:00:03.000Z');
      await createHook(storage, runId, { hookId: 'hook_c', token: 'tok-c' });
      at('2026-01-01T00:00:04.000Z');
      await storage.events.create(runId, {
        eventType: 'hook_received',
        specVersion: SPEC_VERSION_CURRENT,
        correlationId: 'hook_b',
        eventData: { payload: SECRET },
      } as never);
      at('2026-01-01T00:00:05.000Z');
      await disposeHook(storage, runId, 'hook_c');
      // A second run asks for hook_a's token while it is held.
      const other = await newRun(storage);
      await updateRun(storage, other, 'run_started');
      await storage.events.create(other, {
        eventType: 'hook_created',
        specVersion: SPEC_VERSION_CURRENT,
        correlationId: 'hook_x',
        eventData: { token: 'tok-a' },
      } as never);
      at('2026-01-01T00:00:06.000Z');
      await updateRun(storage, runId, 'run_completed', { output: SECRET });

      const page = await storage.analytics.hooks.list({ runId });
      for (const hook of page.data) {
        expect(AnalyticsHookSchema.parse(hook)).toEqual(hook);
      }
      expectMetadataOnly(page);
      expect(page.data).toEqual([
        {
          runId,
          hookId: 'hook_a',
          status: 'created',
          createdAt: new Date('2026-01-01T00:00:01.000Z'),
          updatedAt: new Date('2026-01-01T00:00:01.000Z'),
          isWebhook: false,
          isSystem: false,
        },
        {
          runId,
          hookId: 'hook_b',
          status: 'received',
          createdAt: new Date('2026-01-01T00:00:02.000Z'),
          updatedAt: new Date('2026-01-01T00:00:04.000Z'),
          receivedAt: new Date('2026-01-01T00:00:04.000Z'),
          isWebhook: false,
          isSystem: false,
        },
        {
          runId,
          hookId: 'hook_c',
          status: 'disposed',
          createdAt: new Date('2026-01-01T00:00:03.000Z'),
          updatedAt: new Date('2026-01-01T00:00:05.000Z'),
          disposedAt: new Date('2026-01-01T00:00:05.000Z'),
          isWebhook: false,
          isSystem: false,
        },
      ]);
      // Storage lists none of them once the run has ended.
      expect(
        (await storage.hooks.list({ runId, resolveData: 'none' })).data
      ).toEqual([]);
      expect(
        (await storage.analytics.hooks.list({ runId: other })).data
      ).toMatchObject([{ hookId: 'hook_x', status: 'conflict' }]);
    });

    it('gets a hook with or without its run id, live, disposed or gone', async () => {
      const runId = await newRun(storage);
      await updateRun(storage, runId, 'run_started');
      await createHook(storage, runId, { hookId: 'hook_live', token: 'tok-l' });
      await createHook(storage, runId, { hookId: 'hook_done', token: 'tok-d' });
      await disposeHook(storage, runId, 'hook_done');
      for (const params of [undefined, { runId }]) {
        await expect(
          storage.analytics.hooks.get('hook_live', params)
        ).resolves.toMatchObject({ hookId: 'hook_live', status: 'created' });
        await expect(
          storage.analytics.hooks.get('hook_done', params)
        ).resolves.toMatchObject({ hookId: 'hook_done', status: 'disposed' });
      }
      // The run ends: its hook rows are deleted, its events remain.
      await updateRun(storage, runId, 'run_completed', { output: SECRET });
      await expect(storage.hooks.get('hook_live')).rejects.toBeInstanceOf(
        HookNotFoundError
      );
      await expect(
        storage.analytics.hooks.get('hook_live')
      ).resolves.toMatchObject({ hookId: 'hook_live', runId });

      await expect(
        storage.analytics.hooks.get('hook_nope')
      ).rejects.toBeInstanceOf(HookNotFoundError);
      // Scoped to the wrong run.
      const other = await newRun(storage);
      await expect(
        storage.analytics.hooks.get('hook_live', { runId: other })
      ).rejects.toBeInstanceOf(HookNotFoundError);
    });

    it("lists a run's start Hook", async () => {
      const result = await storage.events.create(null, {
        eventType: 'run_created',
        specVersion: SPEC_VERSION_CURRENT,
        eventData: {
          deploymentId: 'dpl_test',
          workflowName: ORDER,
          input: SECRET,
          startHook: { token: 'tok-start' },
        },
      } as never);
      const runId = result.run!.runId;
      const hookId = startHookId(runId);
      const page = await storage.analytics.hooks.list({ runId });
      expect(page.data).toMatchObject([
        { hookId, status: 'created', isWebhook: false },
      ]);
      expectMetadataOnly(page);
      await expect(storage.analytics.hooks.get(hookId)).resolves.toMatchObject({
        hookId,
        runId,
      });
    });

    it('pages hooks in storage cursor format, both ways', async () => {
      const runId = await newRun(storage);
      await updateRun(storage, runId, 'run_started');
      for (const id of ['hook_1', 'hook_2', 'hook_3']) {
        await createHook(storage, runId, { hookId: id, token: `tok-${id}` });
      }
      for (const sortOrder of ['asc', 'desc'] as const) {
        const pages = await walk((cursor) =>
          storage.analytics.hooks.list({
            runId,
            pagination: { limit: 2, cursor, sortOrder },
          })
        );
        const stored = await storage.hooks.list({
          runId,
          pagination: { limit: 10, sortOrder },
          resolveData: 'none',
        });
        expect(pages.map((p) => p.length)).toEqual([2, 1]);
        expect(pages.flat().map((h) => h.hookId)).toEqual(
          stored.data.map((h) => h.hookId)
        );
      }
      await rejectsInvalid(
        storage.analytics.hooks.list({
          runId,
          pagination: { limit: ANALYTICS_PAGE_LIMIT + 1 },
        }),
        'pagination.limit'
      );
      expect(
        (await storage.analytics.hooks.list({ runId: 'wrun_missing' })).data
      ).toEqual([]);
    });

    it("lists the project's hooks across runs without a run id", async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      at('2026-01-01T00:00:00.000Z');
      const first = await newRun(storage);
      await updateRun(storage, first, 'run_started');
      const second = await newRun(storage);
      await updateRun(storage, second, 'run_started');
      at('2026-01-01T00:00:01.000Z');
      await createHook(storage, first, { hookId: 'hook_p1', token: 'tok-p1' });
      at('2026-01-01T00:00:02.000Z');
      await createHook(storage, second, { hookId: 'hook_p2', token: 'tok-p2' });
      at('2026-01-01T00:00:03.000Z');
      await createHook(storage, first, { hookId: 'hook_p3', token: 'tok-p3' });
      at('2026-01-01T00:00:04.000Z');
      await storage.events.create(second, {
        eventType: 'hook_received',
        specVersion: SPEC_VERSION_CURRENT,
        correlationId: 'hook_p2',
        eventData: { payload: SECRET },
      } as never);

      const all = await storage.analytics.hooks.list();
      expectMetadataOnly(all);
      for (const hook of all.data) {
        expect(AnalyticsHookSchema.parse(hook)).toEqual(hook);
      }
      expect(all.data.map((h) => [h.runId, h.hookId, h.status])).toEqual([
        [first, 'hook_p1', 'created'],
        [second, 'hook_p2', 'received'],
        [first, 'hook_p3', 'created'],
      ]);
      expect(all.pageInfo).toBeUndefined();

      for (const sortOrder of ['asc', 'desc'] as const) {
        const pages = await walk((cursor) =>
          storage.analytics.hooks.list({
            pagination: { limit: 2, cursor, sortOrder },
          })
        );
        const stored = await storage.hooks.list({
          pagination: { limit: 10, sortOrder },
          resolveData: 'none',
        });
        expect(pages.map((p) => p.length)).toEqual([2, 1]);
        expect(pages.flat().map((h) => h.hookId)).toEqual(
          stored.data.map((h) => h.hookId)
        );
      }
      await rejectsInvalid(
        storage.analytics.hooks.list({
          pagination: { limit: ANALYTICS_PAGE_LIMIT + 1 },
        }),
        'pagination.limit'
      );
    });
    it('matches folding every hook event, for hooks with long delivery histories', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      let second = 0;
      const tick = () =>
        at(new Date(Date.UTC(2026, 0, 1, 0, 0, second++)).toISOString());
      tick();
      const runId = await newRun(storage);
      await updateRun(storage, runId, 'run_started');
      const deliver = async (hookId: string, times: number) => {
        for (let i = 0; i < times; i++) {
          tick();
          await storage.events.create(runId, {
            eventType: 'hook_received',
            specVersion: SPEC_VERSION_CURRENT,
            correlationId: hookId,
            eventData: { payload: SECRET },
          } as never);
        }
      };
      // Hooks created in this order, with deliveries interleaved.
      for (const hookId of ['hook_a', 'hook_b', 'hook_c', 'hook_d']) {
        tick();
        await createHook(storage, runId, { hookId, token: `tok-${hookId}` });
      }
      await deliver('hook_a', 40);
      await deliver('hook_b', 3);
      tick();
      await disposeHook(storage, runId, 'hook_b');
      await deliver('hook_a', 5);
      tick();
      await disposeHook(storage, runId, 'hook_d');

      // The reference: fold every hook event of the run in order.
      const events = await storage.events.list({
        runId,
        pagination: { limit: 1000 },
      });
      const expected = new Map<string, Record<string, unknown>>();
      for (const event of events.data) {
        const id = event.correlationId;
        if (!id) continue;
        if (event.eventType === 'hook_created') {
          expected.set(id, {
            hookId: id,
            status: 'created',
            createdAt: event.createdAt,
            updatedAt: event.createdAt,
          });
        } else if (event.eventType === 'hook_received') {
          const hook = expected.get(id)!;
          if (hook.status !== 'disposed') hook.status = 'received';
          hook.receivedAt = event.createdAt;
          hook.updatedAt = event.createdAt;
        } else if (event.eventType === 'hook_disposed') {
          const hook = expected.get(id)!;
          hook.status = 'disposed';
          hook.disposedAt = event.createdAt;
          hook.updatedAt = event.createdAt;
        }
      }

      const pages = await walk((cursor) =>
        storage.analytics.hooks.list({
          runId,
          pagination: { limit: 1, cursor },
        })
      );
      expect(pages.flat()).toEqual(
        [...expected.values()].map((hook) =>
          expect.objectContaining({ runId, ...hook })
        )
      );
      for (const hook of expected.values()) {
        expect(
          await storage.analytics.hooks.get(hook.hookId as string, { runId })
        ).toEqual(expect.objectContaining(hook));
      }
    });
  });

  describe('hooks through events_hook_creations', () => {
    /** Three hooks created out of write order, so createdAt and seq disagree. */
    async function hooksOutOfWriteOrder() {
      vi.useFakeTimers({ toFake: ['Date'] });
      at('2026-01-01T00:00:00.000Z');
      const runId = await newRun(storage);
      await updateRun(storage, runId, 'run_started');
      // Written in the order c, a, b; created at 3s, 1s, 2s.
      at('2026-01-01T00:00:03.000Z');
      await createHook(storage, runId, { hookId: 'hook_c', token: 'tok-c' });
      at('2026-01-01T00:00:01.000Z');
      await createHook(storage, runId, { hookId: 'hook_a', token: 'tok-a' });
      at('2026-01-01T00:00:02.000Z');
      await createHook(storage, runId, { hookId: 'hook_b', token: 'tok-b' });
      at('2026-01-01T00:00:04.000Z');
      await storage.events.create(runId, {
        eventType: 'hook_received',
        specVersion: SPEC_VERSION_CURRENT,
        correlationId: 'hook_a',
        eventData: { payload: SECRET },
      } as never);
      return runId;
    }

    const ids = (pages: { hookId: string }[][]) =>
      pages.flat().map((hook) => hook.hookId);

    it('creates the index and pages through it in createdAt order, not write order', async () => {
      const runId = await hooksOutOfWriteOrder();
      const asc = await walk((cursor) =>
        storage.analytics.hooks.list({
          runId,
          pagination: { limit: 1, cursor },
        })
      );
      expect(ids(asc)).toEqual(['hook_a', 'hook_b', 'hook_c']);
      expect(asc.flat()[0]).toMatchObject({
        status: 'received',
        receivedAt: new Date('2026-01-01T00:00:04.000Z'),
      });
      const desc = await walk((cursor) =>
        storage.analytics.hooks.list({
          runId,
          pagination: { limit: 2, cursor, sortOrder: 'desc' },
        })
      );
      expect(ids(desc)).toEqual(['hook_c', 'hook_b', 'hook_a']);
      expect(
        databaseFor(dataDir).all(
          "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?",
          HOOK_CREATIONS_INDEX
        )
      ).toHaveLength(1);
      // Created on first use, outside the migrations: the schema version an
      // older world-local checks is unchanged.
      expect(
        databaseFor(dataDir).get<{ user_version: number }>(
          'PRAGMA user_version'
        )?.user_version
      ).toBe(SCHEMA_VERSION);
    });

    it('lists each hook once when its conflicting create was retried', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      at('2026-01-01T00:00:00.000Z');
      // Another run holds tok-x, so every create of hook_b with it conflicts.
      const holder = await newRun(storage);
      await updateRun(storage, holder, 'run_started');
      await createHook(storage, holder, { hookId: 'hook_x', token: 'tok-x' });
      const runId = await newRun(storage);
      await updateRun(storage, runId, 'run_started');
      for (const [second, hookId, token] of [
        ['01', 'hook_b', 'tok-x'],
        ['02', 'hook_b', 'tok-x'],
        ['03', 'hook_b', 'tok-x'],
        ['04', 'hook_c', 'tok-c'],
        ['05', 'hook_d', 'tok-d'],
      ] as const) {
        at(`2026-01-01T00:00:${second}.000Z`);
        await storage.events.create(runId, {
          eventType: 'hook_created',
          specVersion: SPEC_VERSION_CURRENT,
          correlationId: hookId,
          eventData: { token },
        } as never);
      }
      const conflicts = databaseFor(dataDir).all(
        "SELECT 1 FROM events WHERE run_id = ? AND event_type = 'hook_conflict'",
        runId
      );
      expect(conflicts.length).toBeGreaterThan(1);

      for (const sortOrder of ['asc', 'desc'] as const) {
        const pages = await walk((cursor) =>
          storage.analytics.hooks.list({
            runId,
            pagination: { limit: 1, cursor, sortOrder },
          })
        );
        const hooks = pages.flat();
        expect(hooks.map((hook) => hook.hookId)).toEqual(
          sortOrder === 'asc'
            ? ['hook_b', 'hook_c', 'hook_d']
            : ['hook_d', 'hook_c', 'hook_b']
        );
        // hook_b is its first conflict, as folding every event gives.
        expect(hooks.find((hook) => hook.hookId === 'hook_b')).toMatchObject({
          status: 'conflict',
          createdAt: new Date('2026-01-01T00:00:01.000Z'),
        });
      }
    });

    it('falls back to the live hooks when the index cannot be created', async () => {
      const runId = await hooksOutOfWriteOrder();
      // A disposed hook: only the index lists it.
      at('2026-01-01T00:00:05.000Z');
      await createHook(storage, runId, { hookId: 'hook_z', token: 'tok-z' });
      await disposeHook(storage, runId, 'hook_z');
      // Something else holds the index's name, so CREATE INDEX fails.
      databaseFor(dataDir).run(
        `CREATE TABLE ${HOOK_CREATIONS_INDEX} (x INTEGER)`
      );
      const asc = await walk((cursor) =>
        storage.analytics.hooks.list({
          runId,
          pagination: { limit: 1, cursor },
        })
      );
      expect(ids(asc)).toEqual(['hook_a', 'hook_b', 'hook_c']);
      expect(
        databaseFor(dataDir).all(
          "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?",
          HOOK_CREATIONS_INDEX
        )
      ).toHaveLength(0);
    });
  });

  describe('waits', () => {
    async function runWithWaits() {
      vi.useFakeTimers({ toFake: ['Date'] });
      at('2026-01-01T00:00:00.000Z');
      const runId = await newRun(storage);
      await updateRun(storage, runId, 'run_started');
      at('2026-01-01T00:00:01.000Z');
      await createWait(storage, runId, {
        waitId: 'wait_a',
        resumeAt: new Date('2026-01-01T00:00:02.000Z'),
      });
      at('2026-01-01T00:00:02.000Z');
      await completeWait(storage, runId, 'wait_a');
      at('2026-01-01T00:00:03.000Z');
      await createWait(storage, runId, {
        waitId: 'wait_b',
        resumeAt: new Date('2030-01-01T00:00:00.000Z'),
      });
      at('2026-01-01T00:00:04.000Z');
      await createWait(storage, runId, {
        waitId: 'wait_c',
        resumeAt: new Date('2031-01-01T00:00:00.000Z'),
      });
      return runId;
    }

    it('lists waits by correlation id with status, and filters by status', async () => {
      const runId = await runWithWaits();
      const page = await storage.analytics.waits.list({ runId });
      for (const wait of page.data) {
        expect(AnalyticsWaitSchema.parse(wait)).toEqual(wait);
      }
      expect(page.data).toEqual([
        {
          runId,
          waitId: 'wait_a',
          status: 'completed',
          resumeAt: new Date('2026-01-01T00:00:02.000Z'),
          createdAt: new Date('2026-01-01T00:00:01.000Z'),
          updatedAt: new Date('2026-01-01T00:00:02.000Z'),
          completedAt: new Date('2026-01-01T00:00:02.000Z'),
        },
        {
          runId,
          waitId: 'wait_b',
          status: 'waiting',
          resumeAt: new Date('2030-01-01T00:00:00.000Z'),
          createdAt: new Date('2026-01-01T00:00:03.000Z'),
          updatedAt: new Date('2026-01-01T00:00:03.000Z'),
        },
        {
          runId,
          waitId: 'wait_c',
          status: 'waiting',
          resumeAt: new Date('2031-01-01T00:00:00.000Z'),
          createdAt: new Date('2026-01-01T00:00:04.000Z'),
          updatedAt: new Date('2026-01-01T00:00:04.000Z'),
        },
      ]);
      const ids = async (status: 'waiting' | 'completed') =>
        (await storage.analytics.waits.list({ runId, status })).data.map(
          (w) => w.waitId
        );
      expect(await ids('waiting')).toEqual(['wait_b', 'wait_c']);
      expect(await ids('completed')).toEqual(['wait_a']);
    });

    it("keeps a finished run's waits, which storage drops", async () => {
      const runId = await runWithWaits();
      await updateRun(storage, runId, 'run_cancelled');
      expect(
        databaseFor(dataDir).all('SELECT 1 FROM waits WHERE run_id = ?', runId)
      ).toEqual([]);
      expect(
        (await storage.analytics.waits.list({ runId })).data.map(
          (w) => w.waitId
        )
      ).toEqual(['wait_a', 'wait_b', 'wait_c']);
      await expect(
        storage.analytics.waits.get(runId, 'wait_b')
      ).resolves.toMatchObject({ waitId: 'wait_b', status: 'waiting' });
    });

    it('pages both ways and rejects what it does not have', async () => {
      const runId = await runWithWaits();
      for (const sortOrder of ['asc', 'desc'] as const) {
        const pages = await walk((cursor) =>
          storage.analytics.waits.list({
            runId,
            pagination: { limit: 2, cursor, sortOrder },
          })
        );
        expect(pages.map((p) => p.length)).toEqual([2, 1]);
        const ids = ['wait_a', 'wait_b', 'wait_c'];
        expect(pages.flat().map((w) => w.waitId)).toEqual(
          sortOrder === 'asc' ? ids : [...ids].reverse()
        );
      }
      await expect(
        storage.analytics.waits.get(runId, 'wait_nope')
      ).rejects.toMatchObject({ status: 404 });
      expect(
        (await storage.analytics.waits.list({ runId: 'wrun_missing' })).data
      ).toEqual([]);
      await rejectsInvalid(
        storage.analytics.waits.list({
          runId,
          pagination: { limit: ANALYTICS_RUN_SCOPED_PAGE_LIMIT + 1 },
        }),
        'pagination.limit'
      );
    });
  });

  describe('run-scoped listings and tags', () => {
    it("read another tag's run as storage does", async () => {
      const tagged = createStorage(dataDir, 'vitest-0');
      const runId = await newRun(tagged);
      await updateRun(tagged, runId, 'run_started');
      await createStep(tagged, runId, {
        stepId: 'step_t',
        stepName: CHARGE,
        input: SECRET,
      });
      await createWait(tagged, runId, {
        waitId: 'wait_t',
        resumeAt: new Date('2030-01-01T00:00:00.000Z'),
      });
      await createHook(tagged, runId, { hookId: 'hook_t', token: 'tok-t' });
      // The untagged World does not get the run, but storage lists its
      // steps, events and hooks: analytics lists the same.
      await expect(storage.runs.get(runId)).rejects.toBeInstanceOf(
        WorkflowRunNotFoundError
      );
      expect(
        (await storage.steps.list({ runId, resolveData: 'none' })).data
      ).toHaveLength(1);
      expect((await storage.analytics.steps.list({ runId })).data).toHaveLength(
        1
      );
      expect(
        (await storage.events.list({ runId, resolveData: 'none' })).data.length
      ).toBe((await storage.analytics.events.list({ runId })).data.length);
      expect((await storage.analytics.hooks.list({ runId })).data).toHaveLength(
        1
      );
      expect((await storage.analytics.waits.list({ runId })).data).toHaveLength(
        1
      );
    });
  });

  describe('usage', () => {
    it('counts a run and hides another tag, like runs.get', async () => {
      const runId = await newRun(storage);
      await expect(
        storage.analytics.usage!.getRun(runId)
      ).resolves.toMatchObject({ runId, events: 1 });
      const tagged = createStorage(dataDir, 'vitest-0');
      const taggedRun = await newRun(tagged);
      await expect(
        storage.analytics.usage!.getRun(taggedRun)
      ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
    });

    it('is reachable through the World, through its instrumentation', async () => {
      const world = createWorld({ dataDir });
      try {
        const runId = await newRun(storage);
        await expect(
          world.analytics!.usage!.getRun(runId)
        ).resolves.toMatchObject({ runId, events: 1 });
        await expect(world.analytics!.runs.get(runId)).resolves.toMatchObject({
          runId,
        });
      } finally {
        await world.close?.();
      }
    });

    it('keeps the deprecated experimental_usage, which gives the same usage', async () => {
      const world = createWorld({ dataDir });
      try {
        const runId = await newRun(storage);
        const usage = await world.analytics!.usage!.getRun(runId);
        await expect(world.experimental_usage!.getRun(runId)).resolves.toEqual(
          usage
        );
        await expect(
          world.experimental_usage!.getRun('wrun_missing')
        ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
      } finally {
        await world.close?.();
      }
    });

    it('keeps experimental_usage with analytics off, as before analytics', async () => {
      const world = createWorld({ dataDir, analytics: false });
      try {
        expect(world.analytics).toBeUndefined();
        const runId = await newRun(storage);
        await expect(
          world.experimental_usage!.getRun(runId)
        ).resolves.toMatchObject({ runId, events: 1 });
      } finally {
        await world.close?.();
      }
    });
  });
});
