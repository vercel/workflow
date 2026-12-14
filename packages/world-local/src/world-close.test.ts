import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const agentClose = vi.hoisted(() => ({
  impl: undefined as (() => Promise<void>) | undefined,
}));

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

const { createLocalWorld: createWorld } = await import('./index.js');

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'world-close-'));
});

afterEach(() => {
  agentClose.impl = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

it('close() resolves when the Agent has no close(), as on Bun (#6092)', async () => {
  const world = createWorld({ dataDir, recoverActiveRuns: false });

  await expect(world.close()).resolves.toBeUndefined();
});
