// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorld } from '@workflow/world-local';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@workflow/world-local', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@workflow/world-local')>();
  return { ...actual, createWorld: vi.fn(actual.createWorld) };
});

describe("the web UI's Local World data directory", () => {
  let project: string;
  let reenqueueRun: typeof import('./workflow-server-actions.server').reenqueueRun;

  // Loading the server actions module takes most of this file's time (see
  // the queue auth test), so it gets its own budget.
  beforeAll(async () => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), 'web-data-dir-')));
    vi.stubEnv('WORKFLOW_TARGET_WORLD', 'local');
    vi.stubEnv('WORKFLOW_OBSERVABILITY_CWD', project);
    vi.stubEnv('WORKFLOW_LOCAL_DATA_DIR', undefined);
    ({ reenqueueRun } = await import('./workflow-server-actions.server'));
  }, 120_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(project, { recursive: true, force: true });
  });

  it(
    'picks up a data directory the app creates after the UI started',
    { timeout: 20_000 },
    async () => {
      // No workflow has run yet, so there is no data directory to find.
      await reenqueueRun({}, 'wrun_01M6MV000000000000000000000');
      expect(process.env.WORKFLOW_LOCAL_DATA_DIR).toBe(
        path.join(project, '.workflow-data')
      );

      // The app's first run creates its data directory.
      const nextDataDir = path.join(project, '.next', 'workflow-data');
      mkdirSync(nextDataDir, { recursive: true });

      await reenqueueRun({}, 'wrun_01M6MV000000000000000000000');
      expect(process.env.WORKFLOW_LOCAL_DATA_DIR).toBe(nextDataDir);
      // The new World reads that directory, not the first one.
      expect(vi.mocked(createWorld).mock.lastCall?.[0]?.dataDir).toBe(
        nextDataDir
      );
    }
  );
});
