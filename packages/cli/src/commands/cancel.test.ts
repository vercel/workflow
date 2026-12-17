import { fileURLToPath } from 'node:url';
import { Config } from '@oclif/core';
import type { CancellationJobSnapshot, World } from '@workflow/world';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { performCancellationJob } from '../lib/cancellation-job.js';

const state = vi.hoisted(() => ({
  setupCliWorld: vi.fn(),
  performBulkCancel: vi.fn(),
  cancelRun: vi.fn(),
}));

vi.mock('../lib/inspect/setup.js', () => ({
  setupCliWorld: state.setupCliWorld,
}));

vi.mock('../lib/bulk-cancel.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/bulk-cancel.js')>()),
  performBulkCancel: state.performBulkCancel,
}));

vi.mock('@workflow/core/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@workflow/core/runtime')>()),
  cancelRun: state.cancelRun,
}));

const { default: Cancel } = await import('./cancel.js');

const VALID_RUN = 'wrun_01K4BZQ5T2J8HXFM6WD3PNAVCE';

async function runCancel(argv: string[]): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | undefined;
}> {
  const config = await Config.load(
    fileURLToPath(new URL('../..', import.meta.url))
  );
  const printed: string[] = [];
  const out: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => {
    out.push(args.map(String).join(' '));
  });
  const errorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });
  let exitCode: number | undefined;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((
    code?: number
  ) => {
    exitCode ??= code ?? 0;
    return undefined as never;
  }) as never);
  try {
    await Cancel.run(argv, config).catch(() => undefined);
    return { stdout: out.join('\n'), stderr: printed.join('\n'), exitCode };
  } finally {
    exitSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
    process.exitCode = 0;
  }
}

beforeEach(() => {
  state.setupCliWorld.mockReset().mockResolvedValue({});
  state.performBulkCancel.mockReset().mockResolvedValue({ exitCode: 0 });
  state.cancelRun.mockReset().mockResolvedValue(undefined);
  process.exitCode = 0;
});

describe('cancel flag validation runs before any backend setup', () => {
  it.each([
    ['a valid pair', [VALID_RUN, '--attribute', 'campaignRunId=cmp_123']],
    ['a malformed pair', [VALID_RUN, '--attribute', 'bad']],
  ])('rejects --attribute alongside a run ID (%s)', async (_label, argv) => {
    const { stderr, exitCode } = await runCancel(argv);

    expect(exitCode).toBe(1);
    expect(stderr).toContain('already names one run');
    expect(state.setupCliWorld).not.toHaveBeenCalled();
    expect(state.cancelRun).not.toHaveBeenCalled();
    expect(state.performBulkCancel).not.toHaveBeenCalled();
  });

  it.each([
    [
      'missing separator',
      ['--attribute', 'bad'],
      '--attribute must be key=value',
    ],
    ['empty key', ['--attribute', '=val'], '--attribute must be key=value'],
    [
      'duplicate key',
      ['--attribute', 'a=1', '--attribute', 'a=2'],
      '--attribute "a" was given more than once',
    ],
    [
      'more than 8 pairs',
      Array.from({ length: 9 }, (_, i) => ['--attribute', `k${i}=v`]).flat(),
      '--attribute may be given at most 8 times',
    ],
  ])('rejects malformed --attribute (%s)', async (_label, argv, expected) => {
    const { stderr, exitCode } = await runCancel(argv);

    expect(exitCode).toBe(1);
    expect(stderr).toContain(expected);
    expect(state.setupCliWorld).not.toHaveBeenCalled();
    expect(state.performBulkCancel).not.toHaveBeenCalled();
  });

  it('rejects bulk mode with no filters before backend setup', async () => {
    const { stderr, exitCode } = await runCancel([]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain('--status/--workflowName/--attribute');
    expect(state.setupCliWorld).not.toHaveBeenCalled();
    expect(state.performBulkCancel).not.toHaveBeenCalled();
  });

  it('rejects out-of-range --limit before backend setup', async () => {
    const { stderr, exitCode } = await runCancel([
      '--attribute',
      'campaignRunId=cmp_123',
      '--limit',
      '101',
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain('--limit must be an integer between');
    expect(state.setupCliWorld).not.toHaveBeenCalled();
    expect(state.performBulkCancel).not.toHaveBeenCalled();
  });
});

it('keeps positional run IDs on the original single-run path', async () => {
  const { exitCode, stdout } = await runCancel([VALID_RUN]);
  expect(exitCode).toBe(0);
  expect(stdout).toContain(`Cancelled run ${VALID_RUN}`);
  expect(state.cancelRun).toHaveBeenCalledWith({}, VALID_RUN, {
    cancelReason: 'Cancelled via Workflow CLI',
  });
  expect(state.performBulkCancel).not.toHaveBeenCalled();
});

describe('deferred cancellation', () => {
  const name = 'workflow//./orders//submit';
  const key = '14bde8f1-f9e8-4d0e-8a7f-020fadbeb51d';
  const pending: CancellationJobSnapshot = {
    jobId: VALID_RUN,
    status: 'pending',
    sequence: 0,
    total: null,
    processed: 0,
    cancelled: 0,
    alreadyCancelled: 0,
    notCancellable: 0,
    notFound: 0,
    failed: 0,
    truncated: false,
  };
  const running = { ...pending, status: 'running', sequence: 7, total: 40_000 };
  const completed = {
    ...running,
    status: 'completed',
    sequence: 8,
    processed: 40_000,
    cancelled: 39_999,
    failed: 1,
    truncated: true,
  };

  function mockBackend() {
    const cancellationJobs = {
      start: vi.fn().mockResolvedValue(pending),
      get: vi.fn().mockResolvedValue(running),
      stream: vi.fn(async function* () {
        yield completed;
      }),
    };
    state.setupCliWorld.mockResolvedValue({ cancellationJobs });
    return cancellationJobs;
  }

  it.each([
    ['--deferred'],
    ['--deferred', '-n', '   '],
    ['--deferred', '-n', name, '--limit', '100001'],
    ['--deferred', '-n', name, '--limit', '0'],
    ['--deferred', '-n', name, '--attribute', 'tenant=a'],
    ['--deferred', '-n', name, '--status', 'running'],
    ['--deferred', '-n', name, '--idempotency-key', 'bad'],
    ['--deferred', '-n', name, VALID_RUN],
    ['--job', 'not-an-id'],
    ['--job', VALID_RUN, '--deferred', '-n', name],
    ['--job', VALID_RUN, '--limit', '50'],
    ['--job', VALID_RUN, '-n', name],
    ['--job', VALID_RUN, VALID_RUN],
    ['--watch', '-n', name],
    ['--idempotency-key', key, '-n', name],
  ])('rejects conflicting or unsupported flags before setup (#%#)', async (...argv) => {
    const { stderr, exitCode } = await runCancel(argv);
    expect(exitCode).toBe(1);
    expect(stderr).not.toBe('');
    expect(state.setupCliWorld).not.toHaveBeenCalled();
  });

  it('submits an exact name after confirmation, without listing runs or waiting', async () => {
    const jobs = mockBackend();
    const { exitCode, stdout } = await runCancel([
      '--deferred',
      '-n',
      name,
      '-y',
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`${VALID_RUN} pending: 0/? processed`);
    expect(stdout).toContain(`--job ${VALID_RUN} --watch`);
    expect(jobs.start).toHaveBeenCalledTimes(1);
    expect(jobs.start).toHaveBeenCalledWith({
      idempotencyKey: expect.stringMatching(/^[a-f0-9-]{36}$/),
      workflowName: name,
      limit: 100_000,
      cancelReason: 'Cancelled via Workflow CLI',
    });
    expect(jobs.get).not.toHaveBeenCalled();
    expect(jobs.stream).not.toHaveBeenCalled();
    expect(state.performBulkCancel).not.toHaveBeenCalled();
    expect(state.cancelRun).not.toHaveBeenCalled();
  });

  it('requires affirmative confirmation and describes the server scope', async () => {
    const cancellationJobs = mockBackend();
    const params = {
      action: { workflowName: name, limit: 42_000 },
      world: { cancellationJobs } as unknown as World,
      backend: 'example',
      confirm: false,
      json: false,
    };
    await expect(performCancellationJob(params)).rejects.toThrow(
      '-y/--confirm'
    );
    const promptConfirm = vi.fn().mockResolvedValue(false);
    await expect(
      performCancellationJob({ ...params, promptConfirm })
    ).resolves.toBe(0);
    expect(promptConfirm.mock.calls[0][0]).toContain(
      '42000 pending or running'
    );
    expect(promptConfirm.mock.calls[0][0]).toContain(name);
    expect(promptConfirm.mock.calls[0][0]).toContain('last 30 days');
    expect(cancellationJobs.start).not.toHaveBeenCalled();
  });

  it('watches a new job after the submission snapshot and reports partial failures', async () => {
    const jobs = mockBackend();
    const { exitCode, stdout } = await runCancel([
      '--deferred',
      '-n',
      name,
      '--limit',
      '40000',
      '--idempotency-key',
      key,
      '--watch',
      '-y',
    ]);
    expect(exitCode).toBe(1);
    expect(stdout).toContain('40000/40000 processed');
    expect(stdout).toContain('1 failed');
    expect(stdout).toContain('limit reached');
    expect(jobs.start).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 40_000, idempotencyKey: key })
    );
    expect(jobs.stream).toHaveBeenCalledWith(
      VALID_RUN,
      expect.objectContaining({ after: 0 })
    );
  });

  it('reattaches with --job and emits one JSON snapshot per line from the current sequence', async () => {
    const jobs = mockBackend();
    const { exitCode, stdout } = await runCancel([
      '--job',
      VALID_RUN,
      '--watch',
      '--json',
    ]);
    expect(exitCode).toBe(1);
    expect(stdout.split('\n').map((row) => JSON.parse(row))).toEqual([
      running,
      completed,
    ]);
    expect(jobs.get).toHaveBeenCalledWith(VALID_RUN);
    expect(jobs.stream).toHaveBeenCalledWith(
      VALID_RUN,
      expect.objectContaining({ after: 7 })
    );
    expect(jobs.start).not.toHaveBeenCalled();
  });

  it('checks status once without --watch and never watches an already terminal job', async () => {
    const jobs = mockBackend();
    expect((await runCancel(['--job', VALID_RUN])).exitCode).toBe(0);
    jobs.get.mockResolvedValue({
      ...pending,
      status: 'failed',
      error: 'enumeration failed',
    });
    const { exitCode, stderr } = await runCancel([
      '--job',
      VALID_RUN,
      '--watch',
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('enumeration failed');
    expect(jobs.get).toHaveBeenCalledTimes(2);
    expect(jobs.stream).not.toHaveBeenCalled();
    expect(jobs.start).not.toHaveBeenCalled();
  });

  it('fails closed on Worlds without jobs rather than switching to a synchronous cancel', async () => {
    const { exitCode, stderr } = await runCancel([
      '--deferred',
      '-n',
      name,
      '-y',
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('does not support deferred cancellation');
    expect(state.performBulkCancel).not.toHaveBeenCalled();
  });
});

describe('cancel forwards --attribute into bulk cancel', () => {
  it('unlocks bulk mode with --attribute alone and forwards parsed pairs', async () => {
    const { exitCode } = await runCancel([
      '--attribute',
      'campaignRunId=cmp_123',
      '--attribute',
      'callback=https://example.test/?a=1&b=2',
      '-y',
    ]);

    expect(exitCode).toBe(0);
    expect(state.setupCliWorld).toHaveBeenCalledTimes(1);
    expect(state.performBulkCancel).toHaveBeenCalledTimes(1);
    expect(state.performBulkCancel.mock.calls[0][0]).toMatchObject({
      status: undefined,
      workflowName: undefined,
      attributes: {
        campaignRunId: 'cmp_123',
        callback: 'https://example.test/?a=1&b=2',
      },
      limit: 50,
      confirm: true,
    });
  });

  it('combines --attribute with --status and --workflowName', async () => {
    const { exitCode } = await runCancel([
      '--attribute',
      'tenant=acme',
      '--status',
      'running',
      '--workflowName',
      'workflow//./wf//myWorkflow',
      '--limit',
      '25',
      '-y',
    ]);

    expect(exitCode).toBe(0);
    expect(state.performBulkCancel).toHaveBeenCalledTimes(1);
    expect(state.performBulkCancel.mock.calls[0][0]).toMatchObject({
      status: 'running',
      workflowName: 'workflow//./wf//myWorkflow',
      attributes: { tenant: 'acme' },
      limit: 25,
      confirm: true,
    });
  });
});
