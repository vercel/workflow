// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SPEC_VERSION_CURRENT, type World } from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The web UI's run and hook listings on the Local World, which has
 * `world.analytics`: both read it, against a real data directory.
 */
describe('the web UI lists a Local World through world.analytics', () => {
  let base: string;
  let seedWorld: World;
  let runIds: string[];
  let hookRunId: string;
  let actions: typeof import('./workflow-server-actions.server');

  beforeAll(async () => {
    base = mkdtempSync(path.join(tmpdir(), 'web-local-analytics-'));
    const dataDir = path.join(base, '.workflow-data');
    vi.stubEnv('WORKFLOW_TARGET_WORLD', 'local');
    vi.stubEnv('WORKFLOW_LOCAL_DATA_DIR', dataDir);
    const { createWorld } = await import('@workflow/world-local');
    seedWorld = createWorld({ dataDir });
    const create = (
      id: string | null,
      event: Record<string, unknown>
    ): ReturnType<World['events']['create']> =>
      seedWorld.events.create(id, {
        specVersion: SPEC_VERSION_CURRENT,
        ...event,
      } as never);
    runIds = [];
    for (const workflowName of [
      'workflow//./src/workflows/order//processOrder',
      'workflow//./src/workflows/mail//sendDigest',
      'workflow//./src/workflows/order//processOrder',
    ]) {
      const { run } = await create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'dpl_test',
          workflowName,
          input: new TextEncoder().encode('secret-input'),
        },
      });
      runIds.push(run!.runId);
    }
    hookRunId = runIds[0];
    await create(hookRunId, { eventType: 'run_started' });
    await create(hookRunId, {
      eventType: 'hook_created',
      correlationId: 'hook_live',
      eventData: { token: 'tok-live' },
    });
    await create(hookRunId, {
      eventType: 'hook_created',
      correlationId: 'hook_done',
      eventData: { token: 'tok-done' },
    });
    await create(hookRunId, {
      eventType: 'hook_disposed',
      correlationId: 'hook_done',
    });
    actions = await import('./workflow-server-actions.server');
  }, 120_000);

  afterAll(async () => {
    await seedWorld?.close?.();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it(
    'lists runs in storage order, as metadata',
    { timeout: 20_000 },
    async () => {
      const result = await actions.fetchRuns({}, { limit: 2 });
      if (!result.success) throw new Error(result.error.message);
      const stored = await seedWorld.runs.list({ resolveData: 'none' });
      expect(result.data.data.map((run) => run.runId)).toEqual(
        stored.data.slice(0, 2).map((run) => run.runId)
      );
      expect(result.data.hasMore).toBe(true);
      expect(JSON.stringify(result.data)).not.toContain('"input"');
      const next = await actions.fetchRuns(
        {},
        { limit: 2, cursor: result.data.cursor }
      );
      if (!next.success) throw new Error(next.error.message);
      expect(next.data.data.map((run) => run.runId)).toEqual([
        stored.data[2].runId,
      ]);
      const filtered = await actions.fetchRuns(
        {},
        { workflowName: 'workflow//./src/workflows/mail//sendDigest' }
      );
      if (!filtered.success) throw new Error(filtered.error.message);
      expect(filtered.data.data.map((run) => run.runId)).toEqual([runIds[1]]);
    }
  );

  it(
    "lists a run's hooks with their status, disposed ones included, without tokens",
    { timeout: 20_000 },
    async () => {
      const result = await actions.fetchHooks(
        {},
        { runId: hookRunId, sortOrder: 'asc' }
      );
      if (!result.success) throw new Error(result.error.message);
      const byId = [...result.data.data].sort((a, b) =>
        a.hookId.localeCompare(b.hookId)
      );
      expect(byId).toMatchObject([
        { hookId: 'hook_done', status: 'disposed' },
        { hookId: 'hook_live', status: 'created' },
      ]);
      expect(JSON.stringify(result.data)).not.toContain('tok-');
      // Storage lists only the live one.
      const stored = await seedWorld.hooks.list({
        runId: hookRunId,
        resolveData: 'none',
      });
      expect(stored.data.map((hook) => hook.hookId)).toEqual(['hook_live']);
      // The token is still fetched on demand, from storage.
      const token = await actions.fetchHookToken({}, hookRunId, 'hook_live');
      expect(token).toMatchObject({
        success: true,
        data: { token: 'tok-live' },
      });
    }
  );

  it(
    "lists the project's hooks without a run, as storage does, without tokens",
    { timeout: 20_000 },
    async () => {
      const result = await actions.fetchHooks({}, { sortOrder: 'asc' });
      if (!result.success) throw new Error(result.error.message);
      // The run-less listing covers the hooks storage lists: the live one.
      expect(result.data.data).toMatchObject([
        { runId: hookRunId, hookId: 'hook_live', status: 'created' },
      ]);
      expect(result.data.pageInfo).toBeUndefined();
      expect(JSON.stringify(result.data)).not.toContain('tok-');
    }
  );
});
