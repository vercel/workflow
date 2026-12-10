/**
 * `events.transferHooks` on the local World: a set of hook tokens moves from
 * one run to another in one write, all or none. A transfer that cannot take
 * every token (one has moved to an unrelated run, say) takes none, and every
 * hook of it gets a `hook_conflict`, so the set is never split between the
 * two runs.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EntityConflictError,
  InBandSupersededError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  type BatchEventRequest,
  type CreateEventBatchParams,
  type EventResult,
  HOOK_TRANSFER_MAX_HOOKS,
  SPEC_VERSION_CURRENT,
  type Storage,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHook } from '../test-helpers.js';
import { createStorage } from './index.js';

describe('local World hook transfer', () => {
  let testDir: string;
  let storage: Storage;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hook-transfer-'));
    storage = createStorage(testDir);
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  async function runningRun(workflowName: string): Promise<string> {
    const { run } = await storage.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: {
        deploymentId: `dpl_${workflowName}`,
        workflowName,
        input: new Uint8Array(),
      },
    });
    const runId = run!.runId;
    await storage.events.create(runId, {
      eventType: 'run_started',
      specVersion: SPEC_VERSION_CURRENT,
    });
    return runId;
  }

  const eventTypes = async (runId: string) =>
    (await storage.events.list({ runId, pagination: {} })).data.map(
      (e) => e.eventType
    );

  const owners = async (tokens: string[]) =>
    Promise.all(
      tokens.map(async (token) => (await storage.hooks.getByToken(token)).runId)
    );

  /** One forced creation per token, all from `fromRunId`. */
  const transferOf = (
    tokens: string[],
    fromRunId: string,
    prefix = 'hook_successor'
  ): BatchEventRequest[] =>
    tokens.map((token, i) => ({
      event: {
        eventType: 'hook_created',
        specVersion: SPEC_VERSION_CURRENT,
        correlationId: `${prefix}_${i}`,
        eventData: { token, force: { fromRunId } },
      },
    }));

  const transfer = (
    runId: string,
    events: BatchEventRequest[],
    params?: CreateEventBatchParams
  ) => storage.events.transferHooks!(runId, events, params);

  /** A source run holding every token. */
  async function sourceHolding(tokens: string[], prefix = 'hook_source') {
    const source = await runningRun('source');
    for (const [i, token] of tokens.entries()) {
      await createHook(storage, source, { hookId: `${prefix}_${i}`, token });
    }
    return source;
  }

  it('takes every token from the named run in one write', async () => {
    const tokens = ['session:inbox', 'slack:alice', 'email:alice'];
    const source = await sourceHolding(tokens);
    const successor = await runningRun('successor');

    const result = await transfer(successor, transferOf(tokens, source));

    expect(result.results.map((r) => r.event?.eventType)).toEqual(
      tokens.map(() => 'hook_created')
    );
    for (const [i, item] of result.results.entries()) {
      expect(item.status).toBe(200);
      expect(item.event?.eventData).toMatchObject({
        token: tokens[i],
        forceClaimedFrom: { runId: source, hookId: `hook_source_${i}` },
      });
      expect(item.hook).toMatchObject({
        runId: successor,
        token: tokens[i],
        claimedFrom: { runId: source, workflowName: 'source' },
      });
    }
    expect(await owners(tokens)).toEqual(tokens.map(() => successor));
    expect(await eventTypes(source)).toEqual([
      'run_created',
      'run_started',
      ...tokens.map(() => 'hook_created'),
      ...tokens.map(() => 'hook_disposed'),
    ]);
    // The transfer's events sit at consecutive slots of the successor's log.
    const slots = result.results.map((r) =>
      Number(r.event!.eventId.slice('evnt_'.length))
    );
    expect(slots).toEqual(slots.map((_, i) => slots[0]! + i));
  });

  it('takes no token when one of them has moved to an unrelated run', async () => {
    // The successor learned the source's run ID while the source held all
    // three tokens. Before the transfer landed, the source let one go and an
    // unrelated run took it.
    const tokens = ['session:inbox', 'slack:alice', 'email:alice'];
    const source = await sourceHolding(tokens.slice(0, 2));
    const unrelated = await runningRun('unrelated');
    await createHook(storage, unrelated, {
      hookId: 'hook_unrelated',
      token: tokens[2]!,
    });
    const successor = await runningRun('successor');
    const sourceLog = await eventTypes(source);
    const unrelatedLog = await eventTypes(unrelated);

    const result = await transfer(successor, transferOf(tokens, source));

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
    expect(result.results.every((r) => r.hook === undefined)).toBe(true);
    // Nothing moved, and neither holder heard anything.
    expect(await owners(tokens)).toEqual([source, source, unrelated]);
    expect(await eventTypes(source)).toEqual(sourceLog);
    expect(await eventTypes(unrelated)).toEqual(unrelatedLog);
    expect(await eventTypes(successor)).toEqual([
      'run_created',
      'run_started',
      ...tokens.map(() => 'hook_conflict'),
    ]);
    const hooks = await storage.hooks.list({ runId: successor });
    expect(hooks.data).toEqual([]);
  });

  it('an in-band transfer allocates one position per hook, fenced once', async () => {
    const tokens = ['session:inbox', 'slack:alice'];
    const source = await sourceHolding(tokens);
    const successor = await runningRun('successor');
    const before = await storage.events.list({
      runId: successor,
      pagination: {},
    });
    const seqInBand = before.snapshot!.seqInBand;

    const stale = await transfer(successor, transferOf(tokens, source), {
      inBand: true,
      expectedSeqInBand: seqInBand + 1,
    }).catch((error: unknown) => error);
    expect(InBandSupersededError.is(stale)).toBe(true);
    expect(await owners(tokens)).toEqual([source, source]);

    const result = await transfer(successor, transferOf(tokens, source), {
      inBand: true,
      expectedSeqInBand: seqInBand,
    });

    expect(result.allocated).toBe(tokens.length);
    const after = await storage.events.list({
      runId: successor,
      pagination: {},
    });
    expect(after.snapshot!.seqInBand).toBe(seqInBand + tokens.length);
    expect(await owners(tokens)).toEqual([successor, successor]);
  });

  it('an in-band transfer that is refused still allocates one position per hook', async () => {
    const tokens = ['session:inbox', 'slack:alice'];
    const source = await sourceHolding(tokens.slice(0, 1));
    const successor = await runningRun('successor');
    const before = await storage.events.list({
      runId: successor,
      pagination: {},
    });
    const seqInBand = before.snapshot!.seqInBand;

    const result = await transfer(successor, transferOf(tokens, source), {
      inBand: true,
      expectedSeqInBand: seqInBand,
    });

    expect(result.results.map((r) => r.event?.eventType)).toEqual([
      'hook_conflict',
      'hook_conflict',
    ]);
    expect(result.allocated).toBe(tokens.length);
  });

  it('rejects a retry of a committed transfer whole, changing nothing', async () => {
    const tokens = ['session:inbox', 'slack:alice'];
    const source = await sourceHolding(tokens);
    const successor = await runningRun('successor');
    await transfer(successor, transferOf(tokens, source));
    const log = await eventTypes(successor);

    const retry = await transfer(successor, transferOf(tokens, source)).catch(
      (error: unknown) => error
    );

    expect(EntityConflictError.is(retry)).toBe(true);
    expect(await eventTypes(successor)).toEqual(log);
    expect(await owners(tokens)).toEqual([successor, successor]);
  });

  it('refuses a malformed transfer before writing anything', async () => {
    const source = await sourceHolding(['a', 'b']);
    const other = await runningRun('other');
    const successor = await runningRun('successor');
    const [a, b] = transferOf(['a', 'b'], source);
    const malformed: BatchEventRequest[][] = [
      [],
      // Two runs named.
      [a!, transferOf(['b'], other, 'hook_other')[0]!],
      // The same token twice.
      [a!, { event: { ...a!.event, correlationId: 'hook_again' } }],
      // An unconditional force.
      [
        a!,
        {
          event: {
            ...b!.event,
            eventData: { token: 'b', force: true },
          } as BatchEventRequest['event'],
        },
      ],
      // Taking from itself.
      transferOf(['a'], successor),
      transferOf(
        Array.from({ length: HOOK_TRANSFER_MAX_HOOKS + 1 }, (_, i) => `t${i}`),
        source
      ),
    ];
    for (const events of malformed) {
      const error = await transfer(successor, events).catch(
        (err: unknown) => err
      );
      expect(WorkflowWorldError.is(error)).toBe(true);
      expect((error as WorkflowWorldError).status).toBe(400);
    }
    expect(await eventTypes(successor)).toEqual(['run_created', 'run_started']);
    expect(await owners(['a', 'b'])).toEqual([source, source]);
  });

  it('a transfer racing guarded claims on its tokens never splits the set', async () => {
    const tokens = ['session:inbox', 'slack:alice', 'email:alice'];
    for (let round = 0; round < 8; round++) {
      const roundTokens = tokens.map((t) => `${t}:${round}`);
      const source = await sourceHolding(roundTokens, `hook_source_${round}`);
      const successor = await runningRun('successor');
      const rivals = await Promise.all(
        roundTokens.map((_, i) => runningRun(`rival-${i}`))
      );

      // Every round starts the writes in a different order, so the transfer
      // runs before, between and after the single claims.
      const writes: Promise<unknown>[] = rivals.map((rival, i) =>
        storage.events.create(rival, {
          eventType: 'hook_created',
          specVersion: SPEC_VERSION_CURRENT,
          correlationId: `hook_rival_${round}_${i}`,
          eventData: { token: roundTokens[i]!, force: { fromRunId: source } },
        })
      );
      const moving = transfer(
        successor,
        transferOf(roundTokens, source, `hook_successor_${round}`)
      );
      writes.splice(round % (rivals.length + 1), 0, moving);
      await Promise.all(writes);
      const moved = await moving;
      const single = (await Promise.all(
        writes.filter((write) => write !== moving)
      )) as EventResult[];

      const held = await owners(roundTokens);
      const transferWon = moved.results.every(
        (r) => r.event?.eventType === 'hook_created'
      );
      if (transferWon) {
        expect(held).toEqual(roundTokens.map(() => successor));
        for (const result of single) {
          expect(result.event.eventType).toBe('hook_conflict');
        }
      } else {
        // Every hook of the transfer was refused, and the successor holds
        // none of the tokens.
        expect(
          moved.results.every((r) => r.event?.eventType === 'hook_conflict')
        ).toBe(true);
        expect(held).not.toContain(successor);
      }
    }
  });
});
