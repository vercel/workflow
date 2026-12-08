import { execSync } from 'node:child_process';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { EntityConflictError, InBandSupersededError } from '@workflow/errors';
import {
  type AnyEventRequest,
  type BatchEventRequest,
  type CreateEventParams,
  type EventBatchResult,
  IN_BAND_SEQ_AT_RUN_CREATION,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createClient } from '../src/drizzle/index.js';
import { createEventsStorage, createHooksStorage } from '../src/storage.js';
import { TestPool } from './pool.js';

/**
 * `events.transferHooks` on world-postgres: a set of hook tokens moves from
 * one run to another in one transaction, all or none. A transfer that cannot
 * take every token takes none, so the set is never split between two runs,
 * also while other runs claim the same tokens on their own connections.
 */
describe('hook transfer (world-postgres)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  const RIVALS = 4;
  const ROUNDS = 6;

  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: TestPool;
  let events: ReturnType<typeof createEventsStorage>;
  let hooks: ReturnType<typeof createHooksStorage>;
  const rivalPools: TestPool[] = [];
  let rivalEvents: ReturnType<typeof createEventsStorage>[] = [];

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:15-alpine').start();
    const dbUrl = container.getConnectionUri();
    process.env.DATABASE_URL = dbUrl;
    process.env.WORKFLOW_POSTGRES_URL = dbUrl;
    execSync('pnpm db:push', {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: process.env,
    });
    pool = new TestPool({ connectionString: dbUrl, max: 4 });
    events = createEventsStorage(createClient(pool));
    hooks = createHooksStorage(createClient(pool));
    for (let i = 0; i < RIVALS + 1; i++) {
      rivalPools.push(new TestPool({ connectionString: dbUrl, max: 2 }));
    }
    rivalEvents = rivalPools.map((p) => createEventsStorage(createClient(p)));
    await Promise.all(rivalPools.map((p) => p.query('SELECT 1')));
  }, 120_000);

  afterAll(async () => {
    await Promise.all(rivalPools.map((p) => p.end()));
    await pool?.end();
    await container?.stop();
  });

  type Mode = { fenced?: boolean };
  const specOf = ({ fenced }: Mode) =>
    fenced ? SPEC_VERSION_SINGLE_ORCHESTRATOR : SPEC_VERSION_CURRENT;

  const event = (
    eventType: string,
    rest: Record<string, unknown> = {}
  ): AnyEventRequest =>
    ({
      eventType,
      specVersion: SPEC_VERSION_CURRENT,
      ...rest,
    }) as AnyEventRequest;

  /** The in-band count a fenced run's next write names. */
  async function seqInBand(runId: string): Promise<number> {
    const page = await events.list({ runId, pagination: { limit: 1000 } });
    return page.snapshot!.seqInBand;
  }

  async function inBand(
    runId: string,
    mode: Mode
  ): Promise<CreateEventParams | undefined> {
    return mode.fenced
      ? { inBand: true, expectedSeqInBand: await seqInBand(runId) }
      : undefined;
  }

  async function runningRun(mode: Mode = {}): Promise<string> {
    const runId = `wrun_${ulid()}`;
    const specVersion = specOf(mode);
    await events.create(
      runId,
      event('run_created', {
        specVersion,
        eventData: {
          deploymentId: 'dpl_1',
          workflowName: 'wf',
          input: new Uint8Array([1]),
        },
      })
    );
    await events.create(
      runId,
      event('run_started', { specVersion }),
      mode.fenced
        ? { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
        : undefined
    );
    return runId;
  }

  /** A running source run holding every token. */
  async function sourceHolding(tokens: string[], mode: Mode = {}) {
    const source = await runningRun(mode);
    for (const token of tokens) {
      await events.create(
        source,
        event('hook_created', {
          specVersion: specOf(mode),
          correlationId: `hook_${ulid()}`,
          eventData: { token },
        }),
        await inBand(source, mode)
      );
    }
    return source;
  }

  const transferOf = (
    tokens: string[],
    fromRunId: string,
    mode: Mode = {}
  ): BatchEventRequest[] =>
    tokens.map((token) => ({
      event: event('hook_created', {
        specVersion: specOf(mode),
        correlationId: `hook_${ulid()}`,
        eventData: { token, force: { fromRunId } },
      }) as BatchEventRequest['event'],
    }));

  const owners = (tokens: string[]) =>
    Promise.all(
      tokens.map(async (token) => {
        const { rows } = await pool.query(
          'SELECT run_id FROM workflow.workflow_hooks WHERE token = $1',
          [token]
        );
        expect(rows.length).toBeLessThanOrEqual(1);
        return (rows[0] as { run_id: string } | undefined)?.run_id;
      })
    );

  const eventTypes = async (runId: string) =>
    (await events.list({ runId, pagination: { limit: 1000 } })).data.map(
      (e) => e.eventType
    );

  const types = (result: EventBatchResult) =>
    result.results.map((r) => r.event?.eventType);

  const tokensFor = (name: string) =>
    ['inbox', 'slack', 'email'].map(
      (channel) => `${name}:${channel}:${ulid()}`
    );

  for (const fenced of [false, true]) {
    test(`takes every token from the named run in one write${fenced ? ' (fenced)' : ''}`, async () => {
      const mode = { fenced };
      const tokens = tokensFor('take');
      const source = await sourceHolding(tokens, mode);
      const successor = await runningRun(mode);
      const before = fenced ? await seqInBand(successor) : undefined;

      const result = await events.transferHooks!(
        successor,
        transferOf(tokens, source, mode),
        await inBand(successor, mode)
      );

      expect(types(result)).toEqual(tokens.map(() => 'hook_created'));
      for (const [i, item] of result.results.entries()) {
        expect(item.event?.eventData).toMatchObject({
          token: tokens[i],
          forceClaimedFrom: { runId: source },
        });
        expect(item.hook).toMatchObject({
          runId: successor,
          token: tokens[i],
          claimedFrom: { runId: source },
        });
      }
      expect(await owners(tokens)).toEqual(tokens.map(() => successor));
      const sourceLog = await eventTypes(source);
      expect(sourceLog.filter((t) => t === 'hook_disposed')).toHaveLength(
        tokens.length
      );
      if (fenced) {
        expect(result.allocated).toBe(tokens.length);
        expect(await seqInBand(successor)).toBe(before! + tokens.length);
      }
    });

    test(`takes no token when one of them has moved to an unrelated run${fenced ? ' (fenced)' : ''}`, async () => {
      // The successor learned the source's run ID while the source held all
      // three tokens; before the transfer landed, an unrelated run came to
      // hold one of them.
      const mode = { fenced };
      const tokens = tokensFor('moved');
      const source = await sourceHolding(tokens.slice(0, 2), mode);
      const unrelated = await sourceHolding(tokens.slice(2), mode);
      const successor = await runningRun(mode);
      const sourceLog = await eventTypes(source);
      const unrelatedLog = await eventTypes(unrelated);
      const before = fenced ? await seqInBand(successor) : undefined;

      const result = await events.transferHooks!(
        successor,
        transferOf(tokens, source, mode),
        await inBand(successor, mode)
      );

      expect(result.results.map((r) => r.event?.eventData)).toEqual([
        {
          token: tokens[0],
          conflictingRunId: source,
          forceRefusedReason: 'transfer-refused',
        },
        {
          token: tokens[1],
          conflictingRunId: source,
          forceRefusedReason: 'transfer-refused',
        },
        {
          token: tokens[2],
          conflictingRunId: unrelated,
          forceRefusedReason: 'owner-mismatch',
        },
      ]);
      expect(await owners(tokens)).toEqual([source, source, unrelated]);
      expect(await eventTypes(source)).toEqual(sourceLog);
      expect(await eventTypes(unrelated)).toEqual(unrelatedLog);
      expect(await hooks.list({ runId: successor })).toMatchObject({
        data: [],
      });
      expect((await eventTypes(successor)).slice(-3)).toEqual([
        'hook_conflict',
        'hook_conflict',
        'hook_conflict',
      ]);
      if (fenced) {
        expect(result.allocated).toBe(tokens.length);
        expect(await seqInBand(successor)).toBe(before! + tokens.length);
      }
    });
  }

  test('a stale in-band transfer is refused before anything moves', async () => {
    const mode = { fenced: true };
    const tokens = tokensFor('stale');
    const source = await sourceHolding(tokens, mode);
    const successor = await runningRun(mode);

    const error = await events.transferHooks!(
      successor,
      transferOf(tokens, source, mode),
      {
        inBand: true,
        expectedSeqInBand: (await seqInBand(successor)) + 1,
      }
    ).catch((err: unknown) => err);

    expect(InBandSupersededError.is(error)).toBe(true);
    expect(await owners(tokens)).toEqual(tokens.map(() => source));
  });

  test('rejects a retry of a committed transfer whole, changing nothing', async () => {
    const tokens = tokensFor('retry');
    const source = await sourceHolding(tokens);
    const successor = await runningRun();
    const sent = transferOf(tokens, source);
    await events.transferHooks!(successor, sent);
    const log = await eventTypes(successor);

    const retry = await events.transferHooks!(successor, sent).catch(
      (err: unknown) => err
    );

    expect(EntityConflictError.is(retry)).toBe(true);
    expect(await eventTypes(successor)).toEqual(log);
    expect(await owners(tokens)).toEqual(tokens.map(() => successor));
  });

  for (const fenced of [false, true]) {
    test(`a transfer racing guarded claims on its tokens never splits the set${fenced ? ' (fenced)' : ''}`, async () => {
      const mode = { fenced };
      for (let round = 0; round < ROUNDS; round++) {
        const tokens = Array.from(
          { length: RIVALS },
          (_, i) => `race:${i}:${ulid()}`
        );
        const source = await sourceHolding(tokens, mode);
        const successor = await runningRun(mode);
        const rivals = await Promise.all(tokens.map(() => runningRun(mode)));
        const successorParams = await inBand(successor, mode);
        const rivalParams = await Promise.all(
          rivals.map((rival) => inBand(rival, mode))
        );

        const [moved, ...single] = await Promise.all([
          rivalEvents[RIVALS]!.transferHooks!(
            successor,
            transferOf(tokens, source, mode),
            successorParams
          ),
          ...rivals.map((rival, i) =>
            rivalEvents[i]!.create(
              rival,
              event('hook_created', {
                specVersion: specOf(mode),
                correlationId: `hook_${ulid()}`,
                eventData: { token: tokens[i], force: { fromRunId: source } },
              }),
              rivalParams[i]
            )
          ),
        ]);

        const held = await owners(tokens);
        const transfer = moved as EventBatchResult;
        if (types(transfer).every((t) => t === 'hook_created')) {
          expect(held).toEqual(tokens.map(() => successor));
          for (const result of single) {
            expect(
              (result as { event: { eventType: string } }).event.eventType
            ).toBe('hook_conflict');
          }
        } else {
          expect(types(transfer).every((t) => t === 'hook_conflict')).toBe(
            true
          );
          expect(held).not.toContain(successor);
          expect(await hooks.list({ runId: successor })).toMatchObject({
            data: [],
          });
        }
      }
    });
  }

  test('two transfers of one set from the same run: one takes every token, the other none', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const tokens = tokensFor('twice');
      const source = await sourceHolding(tokens);
      const [first, second] = await Promise.all([runningRun(), runningRun()]);

      const results = await Promise.all([
        rivalEvents[0]!.transferHooks!(first, transferOf(tokens, source)),
        rivalEvents[1]!.transferHooks!(second, transferOf(tokens, source)),
      ]);

      const winners = results.filter((r) =>
        types(r).every((t) => t === 'hook_created')
      );
      expect(winners).toHaveLength(1);
      const loser = results.find((r) => r !== winners[0])!;
      const winner = results[0] === winners[0] ? first : second;
      expect(types(loser).every((t) => t === 'hook_conflict')).toBe(true);
      for (const item of loser.results) {
        expect(item.event?.eventData).toMatchObject({
          conflictingRunId: winner,
          forceRefusedReason: 'owner-mismatch',
        });
      }
      expect(await owners(tokens)).toEqual(tokens.map(() => winner));
    }
  });
});
