import { DeliveryStalledError } from '@workflow/errors';
import {
  currentDeliveryWatch,
  DeliveryWatch,
  MAX_DELIVERY_WATCH_TIMER_MS,
  MessageId,
  trackDeliveryOperation,
  type World,
} from '@workflow/world';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { isRetryableWorldError } from '../classify-error.js';
import { runtimeLogger } from '../logger.js';
import { trace } from '../telemetry.js';
import { REPLAY_TIMEOUT_MS } from './constants.js';
import {
  assertDeliveryLive,
  DELIVERY_WATCHDOG_MARGIN_MS,
  enterStepBody,
  getDeliveryWatchdogMs,
  liveDelivery,
  pauseDeliveryWatchdog,
  runWithDeliveryWatchdog,
  withDeliveryWatchdog,
} from './delivery-watchdog.js';
import { queueMessages } from './helpers.js';
import { withRunInputs } from './invocations.js';
import { runSingleFlight } from './step-single-flight.js';

const LIMIT_MS = 1_000;
const never = <T>(): Promise<T> => new Promise<T>(() => {});
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** The outcome of a delivery, without an unhandled rejection in between. */
function settled<T>(delivery: Promise<T>) {
  const state: { value?: T; error?: unknown; done: boolean } = { done: false };
  delivery.then(
    (value) => {
      state.value = value;
      state.done = true;
    },
    (error) => {
      state.error = error;
      state.done = true;
    }
  );
  return state;
}

describe('delivery watchdog', () => {
  let logged: ReturnType<typeof vi.spyOn>;

  // `trace` resolves its tracer with a dynamic import the first time, which
  // a faked clock does not advance.
  beforeAll(async () => {
    await trace('warm-up', async () => {});
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', String(LIMIT_MS));
    logged = vi.spyOn(runtimeLogger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    logged.mockRestore();
  });

  describe('budget', () => {
    it('defaults to the replay timeout plus the margin', () => {
      vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', '');
      expect(getDeliveryWatchdogMs()).toBe(
        REPLAY_TIMEOUT_MS + DELIVERY_WATCHDOG_MARGIN_MS
      );
      vi.stubEnv('WORKFLOW_REPLAY_TIMEOUT_MS', '60000');
      expect(getDeliveryWatchdogMs()).toBe(
        60_000 + DELIVERY_WATCHDOG_MARGIN_MS
      );
    });

    it('is overridden by WORKFLOW_DELIVERY_WATCHDOG_MS', () => {
      vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', '5000');
      expect(getDeliveryWatchdogMs()).toBe(5_000);
    });

    it('is never more than a timer can wait', () => {
      vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', '9999999999');
      expect(getDeliveryWatchdogMs()).toBe(MAX_DELIVERY_WATCH_TIMER_MS);
    });

    it('is disabled by 0: the handler runs unwatched and unbounded', async () => {
      vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', '0');
      let watch: DeliveryWatch | undefined;
      const outcome = settled(
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_1' }, () => {
          watch = currentDeliveryWatch();
          return never();
        })
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 1_000);
      expect(watch).toBeUndefined();
      expect(outcome.done).toBe(false);
      expect(logged).not.toHaveBeenCalled();
    });
  });

  it('settles with the handler when it settles in time', async () => {
    await expect(
      runWithDeliveryWatchdog({ kind: 'workflow' }, async () => 'done')
    ).resolves.toBe('done');
    const failure = new Error('handler failed');
    await expect(
      runWithDeliveryWatchdog({ kind: 'workflow' }, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(LIMIT_MS * 10);
    expect(logged).not.toHaveBeenCalled();
  });

  it('rejects an await that never settles, at the budget, naming what hung', async () => {
    const outcome = settled(
      runWithDeliveryWatchdog(
        { kind: 'workflow', runId: 'wrun_1', messageId: 'msg_1', attempt: 2 },
        async () => {
          const settleOuter = trackDeliveryOperation('workflow.execute');
          const settleDone = trackDeliveryOperation('world.runs.get');
          settleDone();
          trackDeliveryOperation('world.events.list');
          await never();
          settleOuter();
        }
      )
    );
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
    expect(outcome.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(DeliveryStalledError.is(outcome.error)).toBe(true);
    expect(outcome.error).toMatchObject({
      runId: 'wrun_1',
      deliveryKind: 'workflow',
      elapsedMs: LIMIT_MS,
      limitMs: LIMIT_MS,
      // The operation that started last and has not settled.
      pendingOperation: 'world.events.list',
      retryable: true,
    });
    // Redelivered by the queue, never a failure of the run.
    expect(isRetryableWorldError(outcome.error)).toBe(true);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.[1]).toMatchObject({
      workflowRunId: 'wrun_1',
      deliveryKind: 'workflow',
      messageId: 'msg_1',
      attempt: 2,
      elapsedSdkMs: LIMIT_MS,
      pendingOperation: 'world.events.list',
      pendingOperations: [
        expect.stringContaining('world.events.list'),
        expect.stringContaining('workflow.execute'),
      ],
    });
  });

  describe('progress', () => {
    it('never abandons a delivery that keeps completing operations, however long they add up to', async () => {
      // An inline run of many fast steps: each claim and outcome write is
      // quick, and together they take 400 limits of SDK time.
      const outcome = settled(
        runWithDeliveryWatchdog(
          { kind: 'workflow', runId: 'wrun_1' },
          async () => {
            for (let step = 0; step < 1_000; step++) {
              await trace('step.claim', () => sleep(LIMIT_MS / 5));
              const leave = enterStepBody('wrun_1');
              await sleep(LIMIT_MS);
              leave();
              await trace('step.outcome', () => sleep(LIMIT_MS / 5));
            }
            return 'done';
          }
        )
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 1_400);
      expect(outcome).toMatchObject({ done: true, value: 'done' });
      expect(logged).not.toHaveBeenCalled();
    });

    it('abandons it one limit after the last operation that completed', async () => {
      const outcome = settled(
        runWithDeliveryWatchdog({ kind: 'workflow' }, async () => {
          for (let i = 0; i < 20; i++) {
            await trace('world.events.create', () => sleep(LIMIT_MS / 2));
          }
          await trace('world.events.list', () => never());
        })
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 10 + LIMIT_MS - 1);
      expect(outcome.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome.error).toMatchObject({
        name: 'DeliveryStalledError',
        // Time since the last progress, not the delivery's whole time.
        elapsedMs: LIMIT_MS,
        pendingOperation: 'world.events.list',
      });
    });

    it('abandons a retry loop whose every attempt fails: a failure is not progress', async () => {
      let attempts = 0;
      const outcome = settled(
        runWithDeliveryWatchdog({ kind: 'workflow' }, async () => {
          while (true) {
            attempts++;
            await trace('world.events.create', async () => {
              await sleep(LIMIT_MS / 10);
              throw new Error('backend is down');
            }).catch(() => {});
          }
        })
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(DeliveryStalledError.is(outcome.error)).toBe(true);
      expect(attempts).toBeGreaterThan(5);
    });
  });

  describe('step bodies', () => {
    it('never fires while a step body is in flight, however long it runs', async () => {
      const outcome = settled(
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_1' }, () => {
          const leave = enterStepBody('wrun_1');
          return new Promise<string>((resolve) =>
            setTimeout(() => {
              leave();
              resolve('step done');
            }, 600_000)
          );
        })
      );
      await vi.advanceTimersByTimeAsync(600_000);
      expect(outcome).toMatchObject({ done: true, value: 'step done' });
      expect(logged).not.toHaveBeenCalled();
    });

    it('counts the time before and after the body, not the body', async () => {
      let leave = (): void => {};
      let watch: DeliveryWatch | undefined;
      const outcome = settled(
        runWithDeliveryWatchdog({ kind: 'step', runId: 'wrun_1' }, async () => {
          watch = currentDeliveryWatch();
          // The claim write: 400ms of SDK time.
          await new Promise((resolve) => setTimeout(resolve, 400));
          leave = enterStepBody('wrun_1');
          await new Promise((resolve) => setTimeout(resolve, 600_000));
          leave();
          // The outcome write never settles.
          await never();
        })
      );
      await vi.advanceTimersByTimeAsync(400 + 600_000);
      expect(watch?.elapsed()).toBe(400);
      expect(outcome.done).toBe(false);
      await vi.advanceTimersByTimeAsync(599);
      expect(outcome.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome.error).toMatchObject({
        name: 'DeliveryStalledError',
        deliveryKind: 'step',
        elapsedMs: LIMIT_MS,
      });
    });

    it('stays held until every concurrent body has returned', async () => {
      let leaveA = (): void => {};
      let leaveB = (): void => {};
      const outcome = settled(
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_1' }, () => {
          leaveA = enterStepBody('wrun_1');
          leaveB = enterStepBody('wrun_1');
          return never();
        })
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 5);
      leaveA();
      // Releasing twice releases once.
      leaveA();
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 5);
      expect(outcome.done).toBe(false);
      leaveB();
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(DeliveryStalledError.is(outcome.error)).toBe(true);
    });

    it("holds every delivery of the body's run, not only the one that runs it", async () => {
      // A delivery that waits on another delivery's execution of a step (the
      // in-process single-flight) is waiting on that body too.
      const waiting = settled(
        runWithDeliveryWatchdog({ kind: 'step', runId: 'wrun_1' }, () =>
          never()
        )
      );
      const otherRun = settled(
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_2' }, () =>
          never()
        )
      );
      let leave = (): void => {};
      const running = settled(
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_1' }, () => {
          leave = enterStepBody('wrun_1');
          return never();
        })
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 3);
      expect(waiting.done).toBe(false);
      expect(running.done).toBe(false);
      // Another run's delivery has its own watchdog, which was not held.
      expect(otherRun.error).toMatchObject({ runId: 'wrun_2' });

      // A delivery of the run that starts while the body runs is held too.
      const late = settled(
        runWithDeliveryWatchdog({ kind: 'step', runId: 'wrun_1' }, () =>
          never()
        )
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 3);
      expect(late.done).toBe(false);

      leave();
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(DeliveryStalledError.is(waiting.error)).toBe(true);
      expect(DeliveryStalledError.is(running.error)).toBe(true);
      expect(DeliveryStalledError.is(late.error)).toBe(true);
    });
  });

  it('does not count a timer-backed linger', async () => {
    const outcome = settled(
      runWithDeliveryWatchdog({ kind: 'workflow' }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 900));
        const resume = pauseDeliveryWatchdog('linger');
        try {
          await new Promise((resolve) => setTimeout(resolve, 30_000));
        } finally {
          resume();
        }
        await new Promise((resolve) => setTimeout(resolve, 99));
        return 'done';
      })
    );
    await vi.advanceTimersByTimeAsync(900 + 30_000 + 99);
    expect(outcome).toMatchObject({ done: true, value: 'done' });
  });

  it('gives each concurrent delivery its own watchdog', async () => {
    const watches: (DeliveryWatch | undefined)[] = [];
    const slow = settled(
      runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_a' }, () => {
        watches.push(currentDeliveryWatch());
        return never();
      })
    );
    await vi.advanceTimersByTimeAsync(600);
    const fast = settled(
      runWithDeliveryWatchdog(
        { kind: 'workflow', runId: 'wrun_b' },
        async () => {
          watches.push(currentDeliveryWatch());
          await new Promise((resolve) => setTimeout(resolve, 700));
          // Still this delivery's watch after an await.
          watches.push(currentDeliveryWatch());
          assertDeliveryLive();
          return 'b';
        }
      )
    );
    await vi.advanceTimersByTimeAsync(400);
    // The first delivery expired; the second, started later, has not.
    expect(slow.error).toMatchObject({ runId: 'wrun_a' });
    expect(fast.done).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(fast).toMatchObject({ done: true, value: 'b' });
    expect(watches[0]).not.toBe(watches[1]);
    expect(watches[1]).toBe(watches[2]);
    expect(currentDeliveryWatch()).toBeUndefined();
  });

  it('does not nest under a watch it merely inherited (a World that delivers in-process)', async () => {
    // The second delivery starts inside the first one's async context, as on
    // a World whose queue runs in this process. It is its own delivery.
    let inner: ReturnType<typeof settled<string>> | undefined;
    const outer = settled(
      runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_a' }, () => {
        setTimeout(() => {
          inner = settled(
            runWithDeliveryWatchdog(
              { kind: 'workflow', runId: 'wrun_b' },
              async () => {
                assertDeliveryLive();
                return 'b';
              }
            )
          );
        }, LIMIT_MS + 100);
        return never();
      })
    );
    await vi.advanceTimersByTimeAsync(LIMIT_MS + 100);
    expect(DeliveryStalledError.is(outer.error)).toBe(true);
    expect(inner).toMatchObject({ done: true, value: 'b' });
  });

  describe('an abandoned handler', () => {
    it('is refused its writes, sends and step bodies; a live one is not', async () => {
      const world = { events: { create: vi.fn() }, queue: vi.fn() };
      let release = (): void => {};
      const afterAbandon: unknown[] = [];
      const outcome = settled(
        runWithDeliveryWatchdog(
          { kind: 'workflow', runId: 'wrun_1' },
          async () => {
            // Live: every guard passes.
            liveDelivery(world).events.create();
            assertDeliveryLive();
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            // The await settled after the watchdog gave up on the delivery.
            for (const act of [
              () => liveDelivery(world).events.create(),
              () => liveDelivery(world).queue(),
              () => assertDeliveryLive(),
            ]) {
              try {
                act();
                afterAbandon.push('allowed');
              } catch (error) {
                afterAbandon.push(error);
              }
            }
            return 'late';
          }
        )
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(DeliveryStalledError.is(outcome.error)).toBe(true);

      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(afterAbandon).toHaveLength(3);
      for (const refusal of afterAbandon) {
        // The error the delivery was rejected with.
        expect(refusal).toBe(outcome.error);
      }
      expect(world.events.create).toHaveBeenCalledTimes(1);
      expect(world.queue).not.toHaveBeenCalled();
      // Its late result changes nothing, and nothing is logged twice.
      expect(outcome.value).toBeUndefined();
      expect(logged).toHaveBeenCalledTimes(1);
    });

    it('no longer holds the watchdogs of later deliveries of its run', async () => {
      const first = settled(
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_1' }, () =>
          never()
        )
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(DeliveryStalledError.is(first.error)).toBe(true);
      const redelivery = settled(
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_1' }, () =>
          never()
        )
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(DeliveryStalledError.is(redelivery.error)).toBe(true);
    });
  });

  it('withDeliveryWatchdog reads the run, kind and message off the delivery', async () => {
    const handler = withDeliveryWatchdog(
      (_message: unknown, _metadata: { messageId: string; attempt: number }) =>
        never<void>()
    );
    const step = settled(
      handler(
        { runId: 'wrun_1', stepId: 'step_1' },
        { messageId: 'msg_1', attempt: 3 }
      )
    );
    const other = settled(handler('tick', { messageId: 'msg_2', attempt: 1 }));
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    expect(step.error).toMatchObject({ runId: 'wrun_1', deliveryKind: 'step' });
    expect(other.error).toMatchObject({ deliveryKind: 'other' });
    expect(logged.mock.calls[0]?.[1]).toMatchObject({
      stepId: 'step_1',
      messageId: 'msg_1',
      attempt: 3,
    });
  });

  describe("under a World's settlement guard", () => {
    it('pauses the guard with it, and is abandoned when the guard expires', async () => {
      const guardExpired = vi.fn((watch: DeliveryWatch) =>
        watch.abort(new Error('guard expired'))
      );
      const guard = new DeliveryWatch({
        limitMs: LIMIT_MS,
        marginOverInnerMs: 500,
        onExpire: guardExpired,
      });
      // Counts nothing until the runtime's watch starts under it.
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 5);
      expect(guardExpired).not.toHaveBeenCalled();

      let leave = (): void => {};
      let refusal: unknown;
      let release = (): void => {};
      vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', '0');
      const unwatched = guard.run(() =>
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_1' }, () =>
          never()
        )
      );
      void unwatched;
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 5);
      // A runtime with no watch never started the guard's clock.
      expect(guardExpired).not.toHaveBeenCalled();

      vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', String(LIMIT_MS * 2));
      const outcome = settled(
        guard.run(() =>
          runWithDeliveryWatchdog(
            { kind: 'workflow', runId: 'wrun_1' },
            async () => {
              leave = enterStepBody('wrun_1');
              await new Promise<void>((resolve) => {
                release = resolve;
              });
              try {
                assertDeliveryLive();
              } catch (error) {
                refusal = error;
              }
            }
          )
        )
      );
      // Raised to outlast the runtime's watch by its margin.
      expect(guard.limitMs).toBe(LIMIT_MS * 2 + 500);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(guard.paused).toBe(true);
      expect(guardExpired).not.toHaveBeenCalled();

      // The runtime's watchdog expires first once the body returned.
      leave();
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 2);
      expect(DeliveryStalledError.is(outcome.error)).toBe(true);
      expect(guardExpired).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(guardExpired).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(refusal).toBe(outcome.error);
    });
  });

  // An abandoned handler is still pending in the process. What it shared
  // with the other deliveries of its process must not be what its own
  // redelivery (same warm instance, seconds later) joins.
  describe('what an abandoned delivery shared with the process', () => {
    const metadata = {
      queueName: '__wkf_workflow_example' as const,
      messageId: MessageId.parse('m'),
      attempt: 1,
    };

    it('frees its step single-flight slot: the redelivery executes afresh', async () => {
      let executions = 0;
      const deliver = () =>
        settled(
          runWithDeliveryWatchdog({ kind: 'step', runId: 'wrun_1' }, () =>
            runSingleFlight(
              'wrun_1',
              'step_1',
              // Hangs the first time only.
              async () => (++executions === 1 ? never<string>() : 'ran'),
              () => 'lost'
            )
          )
        );
      const first = deliver();
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(DeliveryStalledError.is(first.error)).toBe(true);

      const outcomes = [];
      for (let redelivery = 0; redelivery < 3; redelivery++) {
        const next = deliver();
        await vi.advanceTimersByTimeAsync(LIMIT_MS);
        outcomes.push(next);
      }
      expect(outcomes.map(({ value, error }) => value ?? error)).toEqual([
        'ran',
        'ran',
        'ran',
      ]);
      expect(executions).toBe(4);
      expect(logged).toHaveBeenCalledTimes(1);
    });

    it('releases the deliveries that had joined its step execution, as a failed winner', async () => {
      const winner = settled(
        runWithDeliveryWatchdog({ kind: 'step', runId: 'wrun_1' }, () =>
          runSingleFlight(
            'wrun_1',
            'step_2',
            () => never<string>(),
            () => 'lost'
          )
        )
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS / 2);
      const seen: unknown[] = [];
      const loser = settled(
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_1' }, () =>
          runSingleFlight(
            'wrun_1',
            'step_2',
            async () => 'ran',
            (settledWinner) => {
              seen.push(settledWinner);
              return 'lost';
            }
          )
        )
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS / 2);
      expect(DeliveryStalledError.is(winner.error)).toBe(true);
      expect(loser).toMatchObject({ done: true, value: 'lost' });
      expect(seen).toEqual([undefined]);
    });

    it("clears its run's active execution: the redelivery runs the handler again", async () => {
      const world = { capabilities: { invoke: true } } as unknown as World;
      const run = vi.fn(async () =>
        run.mock.calls.length === 1 ? never<string>() : 'ran'
      );
      const handler = withDeliveryWatchdog(withRunInputs(world)(run));
      const first = settled(handler({ runId: 'r' }, metadata));
      await vi.advanceTimersByTimeAsync(LIMIT_MS / 2);
      // A wake that joined the execution before it was abandoned.
      const joined = settled(handler({ runId: 'r' }, metadata));
      await vi.advanceTimersByTimeAsync(LIMIT_MS / 2);
      expect(DeliveryStalledError.is(first.error)).toBe(true);
      expect(joined.error).toBe(first.error);

      for (let redelivery = 0; redelivery < 3; redelivery++) {
        const next = settled(handler({ runId: 'r' }, metadata));
        await vi.advanceTimersByTimeAsync(LIMIT_MS);
        expect(next).toMatchObject({ done: true, value: 'ran' });
      }
      expect(run).toHaveBeenCalledTimes(4);
    });

    it("unblocks its run's input admission: the next invocation is admitted", async () => {
      const create = vi.fn().mockReturnValueOnce(never()).mockResolvedValue({});
      const world = {
        capabilities: { invoke: true, hookResumeDedup: true },
        hooks: {
          get: vi.fn().mockResolvedValue({
            hookId: 'h',
            token: 't',
            runId: 'r',
            specVersion: 7,
          }),
        },
        runs: { get: vi.fn().mockResolvedValue({ status: 'running' }) },
        events: { create },
      } as unknown as World;
      const handler = withDeliveryWatchdog(
        withRunInputs(world)(async () => undefined)
      );
      const invoke = (requestId: string) =>
        settled(
          handler(
            {
              runId: 'r',
              invoke: true,
              requestId,
              input: {
                type: 'hook_resume',
                version: 1,
                hookId: 'h',
                token: 't',
                payload: new Uint8Array([1]),
              },
            },
            metadata
          )
        );
      // Admission hashes the payload on the thread pool, which only real
      // turns of the event loop complete, however long that takes on the
      // machine. So only the watchdog's clock is faked here: nothing can
      // expire while the test waits for a hash, and the waits below poll on
      // the real loop without a deadline of their own.
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const until = async (reached: () => boolean): Promise<void> => {
        while (!reached()) await new Promise((turn) => setImmediate(turn));
      };

      const hung = invoke('one');
      await until(() => create.mock.calls.length === 1);
      // Waits behind the first, whose write never returns.
      const queued = invoke('two');
      await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
      expect(hung.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(DeliveryStalledError.is(hung.error)).toBe(true);

      await until(() => queued.done);
      expect(queued.value).toEqual({ status: 'accepted' });
      const later = invoke('three');
      await until(() => later.done);
      expect(later.value).toEqual({ status: 'accepted' });
      expect(create).toHaveBeenCalledTimes(3);
      expect(logged).toHaveBeenCalledTimes(1);
    });
  });

  // A delivery that waits on another delivery's execution waits through
  // whatever that execution pauses its own watchdog for.
  describe('a delivery that joined another delivery', () => {
    const lingering = async (): Promise<string> => {
      const resume = pauseDeliveryWatchdog('linger');
      await sleep(LIMIT_MS * 20);
      resume();
      return 'ran';
    };

    it("is not abandoned over the step winner's intentional waits", async () => {
      const winner = settled(
        runWithDeliveryWatchdog({ kind: 'workflow', runId: 'wrun_1' }, () =>
          runSingleFlight('wrun_1', 'step_3', lingering, () => 'lost')
        )
      );
      const loser = settled(
        runWithDeliveryWatchdog({ kind: 'step', runId: 'wrun_1' }, () =>
          runSingleFlight(
            'wrun_1',
            'step_3',
            async () => 'ran',
            () => 'lost'
          )
        )
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 19);
      expect(winner.done).toBe(false);
      expect(loser.done).toBe(false);
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(winner).toMatchObject({ done: true, value: 'ran' });
      expect(loser).toMatchObject({ done: true, value: 'lost' });
      expect(logged).not.toHaveBeenCalled();
    });

    it("is not abandoned over the intentional waits of its run's active execution", async () => {
      const world = { capabilities: { invoke: true } } as unknown as World;
      const handler = withDeliveryWatchdog(withRunInputs(world)(lingering));
      const metadata = {
        queueName: '__wkf_workflow_example' as const,
        messageId: MessageId.parse('m'),
        attempt: 1,
      };
      const active = settled(handler({ runId: 'r2' }, metadata));
      const joined = settled(handler({ runId: 'r2' }, metadata));
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 20);
      expect(active).toMatchObject({ done: true, value: 'ran' });
      expect(joined).toMatchObject({ done: true, value: 'ran' });
      expect(logged).not.toHaveBeenCalled();
    });

    it('counts again once the joined execution settled', async () => {
      const outcome = settled(
        (async () => {
          const winner = runWithDeliveryWatchdog(
            { kind: 'workflow', runId: 'wrun_1' },
            () =>
              runSingleFlight(
                'wrun_1',
                'step_4',
                async () => {
                  await trace('world.events.create', () => sleep(1));
                  return 'ran';
                },
                () => 'lost'
              )
          );
          const loser = runWithDeliveryWatchdog(
            { kind: 'step', runId: 'wrun_1' },
            async () => {
              await runSingleFlight(
                'wrun_1',
                'step_4',
                async () => 'ran',
                () => 'lost'
              );
              return never<string>();
            }
          );
          await winner;
          return loser;
        })()
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS + 1);
      expect(DeliveryStalledError.is(outcome.error)).toBe(true);
    });
  });

  describe('batched sends of an abandoned handler', () => {
    it('are refused before they reach the World', async () => {
      const queueBatch = vi.fn(async (_queue: string, messages: unknown[]) =>
        messages.map(() => ({ messageId: MessageId.parse('m') }))
      );
      const world = { queueBatch, queue: vi.fn() } as unknown as World;
      const send = () =>
        queueMessages(world, '__wkf_workflow_example', [
          { message: { runId: 'wrun_1' } },
          { message: { runId: 'wrun_1' } },
        ]);
      let release = (): void => {};
      let late: unknown;
      const outcome = settled(
        runWithDeliveryWatchdog(
          { kind: 'workflow', runId: 'wrun_1' },
          async () => {
            await send();
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            await send().catch((error) => {
              late = error;
            });
          }
        )
      );
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(DeliveryStalledError.is(outcome.error)).toBe(true);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(DeliveryStalledError.is(late)).toBe(true);
      // The live send only.
      expect(queueBatch).toHaveBeenCalledTimes(1);
    });
  });
});
