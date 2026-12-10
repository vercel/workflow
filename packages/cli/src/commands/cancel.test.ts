import { fileURLToPath } from 'node:url';
import { Config } from '@oclif/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  stderr: string;
  exitCode: number | undefined;
}> {
  const config = await Config.load(
    fileURLToPath(new URL('../..', import.meta.url))
  );
  const printed: string[] = [];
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
    return { stderr: printed.join('\n'), exitCode };
  } finally {
    exitSpy.mockRestore();
    errorSpy.mockRestore();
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
