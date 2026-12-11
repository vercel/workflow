/**
 * Verifies that spec 9 QuickJS deliveries reuse `delivery.ts`'s memoized
 * encryption key across setup, VM execution, and inline step execution (at most
 * one `getEncryptionKeyForRun` call per delivery, even when encryption is off
 * or multiple inline steps run).
 */

import { FatalError } from '@workflow/errors';
import type { World } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { deriveRunPayloadKeys } from '../../serialization/encryption.js';
import {
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../../serialization.js';
import { isEncryptedData } from '../../serialization-format.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

registerStepFunction('qjs_key_reuse_step', async (n: number) => n + 1);
registerStepFunction(
  'qjs_key_reuse_fatal',
  Object.assign(
    async () => {
      throw new FatalError('fatal');
    },
    { maxRetries: 0 }
  )
);

const MULTI_STEP_WORKFLOW = `
  const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const step = useStep("qjs_key_reuse_step");
  const fatal = useStep("qjs_key_reuse_fatal");
  async function workflow(count) {
    let acc = 0;
    for (let i = 0; i < count; i++) {
      acc = await step(acc);
    }
    // A failing step dehydrates its error with the same key.
    try {
      await fatal();
    } catch {}
    return acc;
  }${registerWorkflow()}
`;

beforeEach(() => {
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe('spec 9 QuickJS encryption key reuse', () => {
  it.each([
    { label: 'unencrypted (returns undefined)', key: undefined },
    {
      label: 'encrypted (returns 32-byte key)',
      key: new Uint8Array(32).fill(9),
    },
  ])('calls getEncryptionKeyForRun at most once per delivery ($label)', async ({
    key,
  }) => {
    const backing = new AppendOnlyWorld();
    const runId = `wrun_key_${Math.random().toString(36).slice(2)}`;
    const getEncryptionKeyForRun = vi.fn(async () => key);
    const runKeys = key ? await deriveRunPayloadKeys(key) : undefined;

    const baseWorld = backing.asWorld();
    const world: World = {
      ...baseWorld,
      getEncryptionKeyForRun,
    };
    backing.seedRun({
      runId,
      workflowName: 'workflow',
      deploymentId: 'dpl_test',
      status: 'pending',
      executionContext: { workflowVm: 'quickjs' },
      input: await dehydrateWorkflowArguments([5], runId, runKeys, []),
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    setWorld(world);
    await workflowEntrypoint(MULTI_STEP_WORKFLOW)(
      new Request('https://example.test')
    );

    getEncryptionKeyForRun.mockClear();
    const start = backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      requestedAt: new Date(),
    });
    await backing.deliver(start);

    expect(getEncryptionKeyForRun).toHaveBeenCalledTimes(1);
    expect(
      backing.events.filter((e) => e.eventType === 'step_failed')
    ).toHaveLength(1);
    if (runKeys) {
      // Every payload the delivery wrote is still ciphertext.
      const payloads = backing.events.flatMap((e) => {
        const data = (e as { eventData?: Record<string, unknown> }).eventData;
        return ['input', 'result', 'error', 'output'].flatMap((field) =>
          data?.[field] === undefined ? [] : [data[field]]
        );
      });
      expect(payloads.length).toBeGreaterThan(0);
      expect(payloads.filter((p) => !isEncryptedData(p))).toEqual([]);
      const completed = backing.events.find(
        (e) => e.eventType === 'run_completed'
      ) as { eventData: { output: Uint8Array } } | undefined;
      expect(
        await hydrateWorkflowReturnValue(
          completed?.eventData.output,
          runId,
          runKeys,
          []
        )
      ).toBe(5);
    } else {
      expect(await runResult(backing)).toBe(5);
    }
  });
});
