import type { Run } from '@workflow/core/runtime';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  setupWorkflowTests,
  teardownWorkflowTests,
  waitForHook,
} from './index.js';

const { listHooks } = vi.hoisted(() => ({ listHooks: vi.fn() }));

vi.mock('@workflow/world-local', () => ({
  initDataDir: vi.fn(),
  createWorld: () => ({
    clear: vi.fn(),
    registerHandler: vi.fn(),
    hooks: { list: listHooks },
    events: {
      list: async () => ({
        data: [{ eventType: 'hook_received', correlationId: 'hook_1' }],
        cursor: null,
        hasMore: false,
      }),
    },
  }),
}));

const run = { runId: 'wrun_1' } as Run<unknown>;
const received = { hookId: 'hook_1', token: 'first' };
const pending = { hookId: 'hook_2', token: 'second' };

beforeEach(async () => {
  listHooks.mockReset();
  await setupWorkflowTests();
});

afterEach(teardownWorkflowTests);

it('follows the cursor to a pending hook on a later page', async () => {
  listHooks.mockImplementation(async ({ pagination }) =>
    pagination?.cursor === 'page-2'
      ? { data: [pending], cursor: 'end', hasMore: false }
      : { data: [received], cursor: 'page-2', hasMore: true }
  );

  await expect(waitForHook(run, { timeout: 200 })).resolves.toEqual(pending);
  expect(listHooks).toHaveBeenCalledTimes(2);
});

it.each([
  { cursor: 'end', hasMore: false },
  { cursor: null, hasMore: true },
])('reads one page per poll for %o', async (page) => {
  listHooks.mockResolvedValue({ data: [received], ...page });

  await expect(
    waitForHook(run, { timeout: 50, pollInterval: 100 })
  ).rejects.toThrow('waitForHook timed out after 50ms');
  expect(listHooks).toHaveBeenCalledTimes(1);
});
