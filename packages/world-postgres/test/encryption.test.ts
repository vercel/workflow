import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { importKey } from '@workflow/core/encryption';
import { hydrateWorkflowReturnValue } from '@workflow/core/serialization';
import { isEncryptedData } from '@workflow/core/serialization-format';
import {
  createFetcher,
  startServer,
} from '@workflow/world-testing/dist/src/util.mjs';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createWorld } from '../dist/index.js';

// End to end over a real database: a World configured only through
// WORKFLOW_POSTGRES_ENCRYPTION_KEYS stores a run's payloads encrypted, and a
// separate process with the same key list decrypts them.
if (process.platform === 'win32') {
  test.skip('skipped on Windows since it relies on a docker container', () => {});
} else {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:15-alpine').start();
    const dbUrl = container.getConnectionUri();
    process.env.WORKFLOW_POSTGRES_URL = dbUrl;
    process.env.DATABASE_URL = dbUrl;
    execSync('pnpm db:push', {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: process.env,
    });
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  async function runAddition(from: Date) {
    const keys = JSON.stringify([
      { id: 'k1', from, key: randomBytes(32).toString('base64') },
    ]);
    const server = await startServer({
      world: './dist/index.js',
      env: { WORKFLOW_POSTGRES_ENCRYPTION_KEYS: keys },
    }).then(createFetcher);
    const { runId } = await server.invoke(
      'workflows/addition.ts',
      'addition',
      [1, 2]
    );
    const run = await vi.waitFor(
      async () => {
        const run = await server.getRun(runId);
        expect(run.status).toBe('completed');
        return run;
      },
      { interval: 200, timeout: 25_000 }
    );
    return { run, keys };
  }

  test(
    'encrypts runs created after the first entry',
    { timeout: 60_000 },
    async () => {
      const { run, keys } = await runAddition(new Date(Date.now() - 60_000));
      expect(isEncryptedData(run.input)).toBe(true);
      expect(isEncryptedData(run.output)).toBe(true);

      const previous = process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS;
      process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS = keys;
      const reader = createWorld();
      try {
        const raw = await reader.getEncryptionKeyForRun?.(run.runId);
        if (!raw) throw new Error('expected a key for an encrypted run');
        const output = await hydrateWorkflowReturnValue(
          run.output,
          run.runId,
          await importKey(raw)
        );
        expect(output).toEqual(3);
      } finally {
        await reader.close?.();
        if (previous === undefined)
          delete process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS;
        else process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS = previous;
      }
    }
  );

  test(
    'stores runs created before the first entry unencrypted',
    { timeout: 60_000 },
    async () => {
      const { run } = await runAddition(
        new Date(Date.now() + 24 * 60 * 60 * 1000)
      );
      expect(isEncryptedData(run.output)).toBe(false);
      expect(
        await hydrateWorkflowReturnValue(run.output, run.runId, undefined)
      ).toEqual(3);
    }
  );
}
