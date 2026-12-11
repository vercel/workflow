import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '@oclif/core';
import { SPEC_VERSION_CURRENT, type World } from '@workflow/world';
import { createWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { performBulkCancel } from '../lib/bulk-cancel.js';
import { setJsonMode } from '../lib/config/log.js';

/**
 * `workflow inspect` against a real Local World, which has `world.analytics`:
 * the listings read it, and print what they printed from storage, except
 * where a flag only the analytics path applies now takes effect.
 */

const state = vi.hoisted(() => ({
  world: null as World | null,
  setupCliWorld: vi.fn(),
}));

vi.mock('../lib/inspect/setup.js', () => ({
  setupCliWorld: state.setupCliWorld,
}));

const { default: Inspect } = await import('./inspect.js');

const ORDER = 'workflow//./src/workflows/order//processOrder';
const DIGEST = 'workflow//./src/workflows/mail//sendDigest';
const CHARGE = 'step//./src/workflows/order//chargeCard';

let dataDir: string;
let world: World;

beforeEach(() => {
  vi.stubEnv('WORKFLOW_LOCAL_SQLITE_KEEP_CONNECTIONS', '1');
  dataDir = mkdtempSync(path.join(tmpdir(), 'inspect-local-analytics-'));
  world = createWorld({ dataDir });
  state.world = world;
  state.setupCliWorld.mockReset().mockImplementation(async (flags) => {
    setJsonMode(Boolean(flags.json));
    return state.world;
  });
  process.exitCode = 0;
});

afterEach(async () => {
  setJsonMode(false);
  vi.useRealTimers();
  await world.close?.();
  rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const bytes = (text: string) => new TextEncoder().encode(text);

const create = (
  runId: string | null,
  event: Record<string, unknown>
): ReturnType<World['events']['create']> =>
  world.events.create(runId, {
    specVersion: SPEC_VERSION_CURRENT,
    ...event,
  } as never);

async function newRun(workflowName: string, attributes?: object) {
  const { run } = await create(null, {
    eventType: 'run_created',
    eventData: {
      deploymentId: 'dpl_test',
      workflowName,
      input: bytes('secret-input'),
      ...(attributes ? { attributes } : {}),
    },
  });
  return run!.runId;
}

/** A finished run with a retried step, a sleep and a received hook. */
async function finishedRun() {
  const runId = await newRun(ORDER, { region: 'eu' });
  await create(runId, { eventType: 'run_started' });
  await create(runId, {
    eventType: 'step_created',
    correlationId: 'step_a',
    eventData: { stepName: CHARGE, input: bytes('secret-step') },
  });
  await create(runId, { eventType: 'step_started', correlationId: 'step_a' });
  await create(runId, {
    eventType: 'step_completed',
    correlationId: 'step_a',
    eventData: { result: bytes('secret-result') },
  });
  await create(runId, {
    eventType: 'wait_created',
    correlationId: 'wait_a',
    eventData: { resumeAt: new Date('2026-01-01T00:00:00.000Z') },
  });
  await create(runId, { eventType: 'wait_completed', correlationId: 'wait_a' });
  await create(runId, {
    eventType: 'hook_created',
    correlationId: 'hook_a',
    eventData: { token: 'tok-secret' },
  });
  await create(runId, {
    eventType: 'run_completed',
    eventData: { output: bytes('secret-output') },
  });
  return runId;
}

async function runInspect(argv: string[]) {
  const config = await Config.load(
    fileURLToPath(new URL('../..', import.meta.url))
  );
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args) => {
    out.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    err.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'warn').mockImplementation((...args) => {
    err.push(args.map(String).join(' '));
  });
  const write = vi.spyOn(process.stdout, 'write');
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
  try {
    await Inspect.run(argv, config).catch(() => undefined);
  } finally {
    exit.mockRestore();
  }
  const calls = write.mock.calls.slice();
  write.mockRestore();
  for (const [chunk] of calls) {
    if (chunk !== '') out.push(String(chunk));
  }
  vi.restoreAllMocks();
  return { stdout: out.join('\n'), stderr: err.join('\n') };
}

/** The same World with no analytics: the storage read path. */
function storageOnly(): World {
  const { analytics: _omit, ...rest } = world;
  return rest as World;
}

describe('workflow inspect on the Local World reads world.analytics', () => {
  it('has analytics, so the listings take the analytics path', () => {
    expect(world.analytics).toBeDefined();
  });

  it.each([
    ['runs', []],
    ['steps', ['--runId']],
    ['events', ['--runId']],
    ['hooks', ['--runId']],
  ])('prints the same %s table as the storage path', async (resource, flags) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01') });
    const runId = await finishedRun();
    await newRun(DIGEST);
    vi.useRealTimers();
    const argv = [
      resource,
      ...flags.flatMap((flag) => [flag, runId]),
      '--backend',
      'local',
    ];
    const viaAnalytics = await runInspect(argv);
    state.world = storageOnly();
    const viaStorage = await runInspect(argv);
    expect(viaAnalytics.stdout).toBe(viaStorage.stdout);
    expect(viaAnalytics.stdout).toContain(runId.slice(-4));
  });

  it('lists runs as metadata in --json, without payloads', async () => {
    const runId = await finishedRun();
    const { stdout } = await runInspect([
      'runs',
      '--json',
      '--backend',
      'local',
    ]);
    const page = JSON.parse(stdout);
    expect(page.data).toMatchObject([
      { runId, status: 'completed', workflowName: ORDER },
    ]);
    expect(stdout).not.toContain('secret');
  });

  it('lists events without eventData, so no hook token is printed', async () => {
    const runId = await finishedRun();
    state.world = storageOnly();
    const before = await runInspect([
      'events',
      '--runId',
      runId,
      '--json',
      '--backend',
      'local',
    ]);
    // The storage path printed the hook token in eventData.
    expect(before.stdout).toContain('tok-secret');
    state.world = world;
    const { stdout } = await runInspect([
      'events',
      '--runId',
      runId,
      '--json',
      '--backend',
      'local',
    ]);
    const events = JSON.parse(stdout);
    expect(events.map((e: { eventType: string }) => e.eventType)).toContain(
      'hook_created'
    );
    expect(stdout).not.toContain('tok-secret');
    expect(stdout).not.toContain('eventData');
    expect(
      events.find((e: { eventType: string }) => e.eventType === 'step_created')
    ).toMatchObject({ stepName: CHARGE, workflowName: ORDER });
  });

  it('filters runs by --attribute, which storage ignored with a warning', async () => {
    const eu = await newRun(ORDER, { region: 'eu' });
    await newRun(ORDER, { region: 'us' });
    const { stdout, stderr } = await runInspect([
      'runs',
      '--attribute',
      'region=eu',
      '--json',
      '--backend',
      'local',
    ]);
    expect(stderr).not.toContain('--attribute is ignored');
    expect(
      JSON.parse(stdout).data.map((r: { runId: string }) => r.runId)
    ).toEqual([eu]);
  });

  it('bounds runs by --since/--until, which storage ignored with a warning', async () => {
    // Finished long before the window. A run still pending or running
    // stays active, so it would be listed.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01') });
    const old = await newRun(ORDER);
    await create(old, { eventType: 'run_cancelled' });
    vi.useRealTimers();
    const recent = await newRun(ORDER);
    const { stdout, stderr } = await runInspect([
      'runs',
      '--since',
      '1h',
      '--json',
      '--backend',
      'local',
    ]);
    expect(stderr).not.toContain('--since/--until are ignored');
    expect(
      JSON.parse(stdout).data.map((r: { runId: string }) => r.runId)
    ).toEqual([recent]);
  });

  it('lists attribute keys, which failed without analytics', async () => {
    await newRun(ORDER, { region: 'eu', tier: 'gold' });
    await newRun(DIGEST, { region: 'us' });
    state.world = storageOnly();
    const before = await runInspect(['attributes', '--backend', 'local']);
    expect(before.stderr).toContain('requires a backend with the analytics');
    state.world = world;
    process.exitCode = 0;
    const { stdout } = await runInspect([
      'attributes',
      '--json',
      '--backend',
      'local',
    ]);
    expect(JSON.parse(stdout).data).toMatchObject([
      { key: 'region', runCount: 2 },
      { key: 'tier', runCount: 1 },
    ]);
    expect(process.exitCode).toBe(0);
  });

  it("lists a finished run's sleeps by wait id and status", async () => {
    const runId = await finishedRun();
    const { stdout } = await runInspect([
      'sleeps',
      '--runId',
      runId,
      '--json',
      '--backend',
      'local',
    ]);
    expect(JSON.parse(stdout)).toMatchObject([
      {
        runId,
        waitId: 'wait_a',
        status: 'completed',
        resumeAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });
});

describe('workflow cancel on the Local World', () => {
  const logger = () => {
    const lines: string[] = [];
    return {
      lines,
      log: (m: string) => lines.push(m),
      warn: (m: string) => lines.push(m),
      error: (m: string) => lines.push(m),
    };
  };

  it('cancels only the runs --attribute selects', async () => {
    const eu = await newRun(ORDER, { region: 'eu' });
    const us = await newRun(ORDER, { region: 'us' });
    const out = logger();
    const outcome = await performBulkCancel({
      world,
      attributes: { region: 'eu' },
      limit: 10,
      confirm: true,
      logger: out,
    });
    expect(outcome.exitCode).toBe(0);
    expect((await world.runs.get(eu)).status).toBe('cancelled');
    expect((await world.runs.get(us)).status).toBe('pending');
  });

  it('cancels every pending run without filters, as the storage path did', async () => {
    const a = await newRun(ORDER);
    const b = await newRun(DIGEST);
    const done = await finishedRun();
    const outcome = await performBulkCancel({
      world,
      limit: 10,
      confirm: true,
      logger: logger(),
    });
    expect(outcome.exitCode).toBe(0);
    for (const runId of [a, b]) {
      expect((await world.runs.get(runId)).status).toBe('cancelled');
    }
    expect((await world.runs.get(done)).status).toBe('completed');
  });
});

describe('WORKFLOW_LOCAL_ANALYTICS=0 on the Local World', () => {
  /** A run that failed with an error payload, which the storage path lists. */
  async function failedRun() {
    const runId = await newRun(ORDER, { region: 'eu' });
    await create(runId, { eventType: 'run_started' });
    await create(runId, {
      eventType: 'run_failed',
      eventData: { error: { message: 'card declined', stack: 'at charge' } },
    });
    return runId;
  }

  it('has no analytics, so the CLI prints exactly what the storage path prints', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01') });
    const failed = await failedRun();
    const finished = await finishedRun();
    vi.useRealTimers();
    const storagePath = storageOnly();

    vi.stubEnv('WORKFLOW_LOCAL_ANALYTICS', '0');
    const optedOut = createWorld({ dataDir });
    try {
      expect(optedOut.analytics).toBeUndefined();
      for (const argv of [
        ['runs', '--json'],
        ['runs'],
        ['steps', '--runId', finished, '--json'],
        ['events', '--runId', finished, '--json'],
        ['sleeps', '--runId', finished, '--json'],
        ['hooks', '--runId', finished, '--json'],
      ]) {
        state.world = storagePath;
        const viaStorage = await runInspect([...argv, '--backend', 'local']);
        state.world = optedOut;
        const viaOptOut = await runInspect([...argv, '--backend', 'local']);
        expect(viaOptOut.stdout, argv.join(' ')).toBe(viaStorage.stdout);
      }
      // As before analytics: a failed run's error message is in the list.
      state.world = optedOut;
      const { stdout } = await runInspect([
        'runs',
        '--json',
        '--backend',
        'local',
      ]);
      const failedRow = JSON.parse(stdout).data.find(
        (row: { runId: string }) => row.runId === failed
      );
      expect(failedRow.error).toMatchObject({ message: 'card declined' });
    } finally {
      await optedOut.close?.();
    }
  });

  it('still lists attributes only with analytics, as before', async () => {
    await newRun(ORDER, { region: 'eu' });
    vi.stubEnv('WORKFLOW_LOCAL_ANALYTICS', 'false');
    const optedOut = createWorld({ dataDir });
    try {
      state.world = optedOut;
      const { stderr } = await runInspect(['attributes', '--backend', 'local']);
      expect(stderr).toContain('requires a backend with the analytics');
    } finally {
      await optedOut.close?.();
    }
  });
});
