import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { AnyEventRequest, EventResult } from '../events.js';
import type { Storage, WorldCapabilities } from '../interfaces.js';
import type { ListWorkflowRunsParams, WorkflowRunStatus } from '../runs.js';
import { SPEC_VERSION_CURRENT } from '../spec-version.js';

/**
 * Conformance for `runs.list({ attributes })`, the run attribute filter.
 *
 * A World that declares `capabilities.runAttributeFilter`:
 *
 * - returns only runs whose attributes hold every listed key with exactly the
 *   listed value (keys are ANDed), across workflows;
 * - combines the filter with `workflowName`, `status` and pagination, and
 *   pages over the filtered runs only;
 * - finds a run by the value an `attr_set` wrote, and no longer by the value
 *   it replaced or the key it removed;
 * - treats `attributes: {}` as no filter.
 *
 * The filter tests are skipped on a World that does not declare it, which
 * must instead refuse a non-empty filter with a
 * `WorkflowWorldError` (`code: 'INVALID_ARGUMENT'`, `field: 'attributes'`)
 * rather than ignoring it, and still accepts `attributes: {}`.
 *
 * Import it from a World's own test file (by relative path, like the other
 * test-support modules) and call it at module level. The tests share the
 * World's data with each other and with other tests, so each one tags its
 * runs with a fresh value and filters by it.
 */
export interface RunAttributeFilterConformanceOptions {
  /** Describe-block name, usually the World's name. */
  name: string;
  /** The storage under test. Called once per test. */
  storage: () => Pick<Storage, 'runs' | 'events'>;
  /** The capabilities the World under test declares (`World.capabilities`). */
  capabilities: () => WorldCapabilities | undefined;
  /** A run id for `run_created`, or `null` when the World mints it. */
  newRunId: () => string | null;
}

/**
 * `@workflow/world` cannot depend on `@workflow/errors`, so the error is
 * recognized the way its own `is()` guard does it: by name.
 */
function isInvalidAttributesArgument(value: unknown): boolean {
  return (
    value instanceof Error &&
    value.name === 'WorkflowWorldError' &&
    (value as { code?: unknown }).code === 'INVALID_ARGUMENT' &&
    (value as { field?: unknown }).field === 'attributes'
  );
}

/** `create` without its overloads, so a test can pass any request. */
type CreateAny = (
  runId: string | null,
  data: AnyEventRequest
) => Promise<EventResult>;

export function runAttributeFilterConformance(
  options: RunAttributeFilterConformanceOptions
): void {
  const { name, storage, capabilities, newRunId } = options;
  const create: CreateAny = (runId, data) =>
    (storage().events.create as CreateAny)(runId, data);

  async function createRun(
    attributes: Record<string, string>,
    workflowName = 'attrFilterWorkflow'
  ): Promise<string> {
    const created = await create(newRunId(), {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: {
        deploymentId: 'dpl_attr_filter',
        workflowName,
        input: new Uint8Array([1]),
        attributes,
      },
    } as AnyEventRequest);
    return created.run!.runId;
  }

  async function startRun(runId: string): Promise<void> {
    await create(runId, {
      eventType: 'run_started',
      specVersion: SPEC_VERSION_CURRENT,
    } as AnyEventRequest);
  }

  async function setAttributes(
    runId: string,
    changes: { key: string; value: string | null }[]
  ): Promise<void> {
    await create(runId, {
      eventType: 'attr_set',
      specVersion: SPEC_VERSION_CURRENT,
      correlationId: `attr_${randomUUID()}`,
      eventData: { changes, writer: { type: 'workflow' } },
    } as AnyEventRequest);
  }

  async function listIds(params: ListWorkflowRunsParams): Promise<string[]> {
    const page = await storage().runs.list({ resolveData: 'none', ...params });
    return page.data.map((run) => run.runId);
  }

  // Read inside each test: a World's capabilities may need setup that runs
  // in its hooks, after collection.
  const supported = () => capabilities()?.runAttributeFilter === true;
  const filterTest = (title: string, fn: () => Promise<void>) =>
    test(title, async (ctx) => {
      if (!supported()) ctx.skip();
      await fn();
    });

  describe(`runs.list attribute filter (${name})`, () => {
    test('accepts an empty filter as no filter', async () => {
      const runId = await createRun({ order: randomUUID() });
      const ids = await listIds({
        attributes: {},
        pagination: { limit: 1000 },
      });
      expect(ids).toContain(runId);
    });

    test('refuses a non-empty filter it does not declare it can apply', async (ctx) => {
      if (supported()) ctx.skip();
      const error = await storage()
        .runs.list({ attributes: { order: '7' } })
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(isInvalidAttributesArgument(error)).toBe(true);
    });

    filterTest(
      'returns only the runs holding the value, across workflows',
      async () => {
        const order = randomUUID();
        const a = await createRun({ order }, 'attrFilterA');
        const b = await createRun({ order, other: 'x' }, 'attrFilterB');
        await createRun({ order: `${order}-not` }, 'attrFilterA');
        await createRun({ unrelated: order }, 'attrFilterA');
        await createRun({}, 'attrFilterA');

        const ids = await listIds({ attributes: { order } });
        expect(ids.sort()).toEqual([a, b].sort());
      }
    );

    filterTest('ANDs several keys', async () => {
      const tenant = randomUUID();
      const both = await createRun({ tenant, region: 'eu' });
      await createRun({ tenant, region: 'us' });
      await createRun({ tenant });
      await createRun({ region: 'eu' });

      expect(await listIds({ attributes: { tenant, region: 'eu' } })).toEqual([
        both,
      ]);
    });

    filterTest('combines with workflowName and status', async () => {
      const tenant = randomUUID();
      const pendingA = await createRun({ tenant }, 'attrFilterA');
      const runningA = await createRun({ tenant }, 'attrFilterA');
      await startRun(runningA);
      const runningB = await createRun({ tenant }, 'attrFilterB');
      await startRun(runningB);

      expect(
        await listIds({ attributes: { tenant }, workflowName: 'attrFilterA' })
      ).toEqual(expect.arrayContaining([pendingA, runningA]));
      expect(
        await listIds({ attributes: { tenant }, workflowName: 'attrFilterA' })
      ).toHaveLength(2);
      expect(
        (
          await listIds({
            attributes: { tenant },
            status: 'running',
          })
        ).sort()
      ).toEqual([runningA, runningB].sort());
      expect(
        await listIds({
          attributes: { tenant },
          workflowName: 'attrFilterA',
          status: ['running'] satisfies WorkflowRunStatus[],
        })
      ).toEqual([runningA]);
    });

    filterTest('pages over the filtered runs only', async () => {
      const batch = randomUUID();
      const matching: string[] = [];
      for (let i = 0; i < 5; i++) {
        matching.push(await createRun({ batch }));
        // Interleave non-matching runs so a page cannot be filled by them.
        await createRun({ batch: `${batch}-other` });
      }

      for (const sortOrder of ['asc', 'desc'] as const) {
        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        while (true) {
          const page = await storage().runs.list({
            attributes: { batch },
            resolveData: 'none',
            pagination: { limit: 2, cursor, sortOrder },
          });
          pages++;
          seen.push(...page.data.map((run) => run.runId));
          if (!page.hasMore) break;
          cursor = page.cursor ?? undefined;
          expect(cursor).toBeDefined();
        }
        expect(pages).toBe(3);
        expect(new Set(seen).size).toBe(5);
        expect([...seen].sort()).toEqual([...matching].sort());
      }
    });

    filterTest(
      'follows attr_set: new value found, old value and removed key not',
      async () => {
        const before = randomUUID();
        const after = randomUUID();
        const runId = await createRun({ state: before, keep: before });

        await setAttributes(runId, [
          { key: 'state', value: after },
          { key: 'keep', value: null },
        ]);

        expect(await listIds({ attributes: { state: after } })).toEqual([
          runId,
        ]);
        expect(await listIds({ attributes: { state: before } })).toEqual([]);
        expect(await listIds({ attributes: { keep: before } })).toEqual([]);

        const added = randomUUID();
        await setAttributes(runId, [{ key: 'added', value: added }]);
        expect(await listIds({ attributes: { added, state: after } })).toEqual([
          runId,
        ]);
      }
    );
  });
}
