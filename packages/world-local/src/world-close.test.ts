import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const agentClose = vi.hoisted(() => ({
  impl: undefined as (() => Promise<void>) | undefined,
}));
const rawCloses = vi.hoisted(() => ({ count: 0 }));

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  class ConfigurableAgent extends actual.Agent {
    constructor(options: ConstructorParameters<typeof actual.Agent>[0]) {
      super(options);
      Object.defineProperty(this, 'close', { value: agentClose.impl });
    }
  }
  return { ...actual, Agent: ConfigurableAgent };
});

vi.mock('./db/driver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db/driver.js')>();
  return {
    ...actual,
    openRawDatabase: (file: string) => {
      const raw = actual.openRawDatabase(file);
      const close = raw.close;
      raw.close = () => {
        rawCloses.count++;
        close();
      };
      return raw;
    },
  };
});

const { createWorld } = await import('./index.js');

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'world-close-'));
  rawCloses.count = 0;
});

afterEach(() => {
  agentClose.impl = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

async function writtenWorld() {
  const world = createWorld({ dataDir, recoverActiveRuns: false });
  await world.streams.write('run_01ABC', 'stream', 'chunk\n');
  return world;
}

it('close() resolves and closes the database when the Agent has no close(), as on Bun (#6092)', async () => {
  const world = await writtenWorld();

  await expect(world.close()).resolves.toBeUndefined();

  expect(rawCloses.count).toBe(1);
});

it('close() still closes the database when closing the queue fails', async () => {
  const failure = new Error('agent close failed');
  agentClose.impl = () => Promise.reject(failure);
  const world = await writtenWorld();

  await expect(world.close()).rejects.toBe(failure);

  expect(rawCloses.count).toBe(1);
});
