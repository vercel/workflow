import {
  type Event,
  eventIdToSlot,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type World,
} from '@workflow/world';
import { runtimeLogger } from '../../logger.js';
import * as Attribute from '../../telemetry/semantic-conventions.js';
import { REPLAY_RESOLVE_DATA } from '../helpers.js';
import type { ExternalWork } from './log-state.js';
import {
  getOrchestratorReadTimeoutMs,
  readWithDeadline,
} from './read-deadline.js';

/**
 * Default interval of the orchestrator's log-tail poll while no live push
 * covers the run, in milliseconds: the World has no `events.subscribe`, the
 * subscription failed or ended, or the push showed it missed an event.
 */
export const DEFAULT_ORCHESTRATOR_POLL_INTERVAL_MS = 2_000;

/**
 * Interval of the orchestrator's log-tail poll while no live push covers the
 * run (`WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS`, default
 * {@link DEFAULT_ORCHESTRATOR_POLL_INTERVAL_MS}). `0` disables polling, which
 * leaves the live feed (when the World has one) and queue wakes.
 */
export function getOrchestratorPollIntervalMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS;
  if (raw === undefined || raw === '') {
    return DEFAULT_ORCHESTRATOR_POLL_INTERVAL_MS;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_ORCHESTRATOR_POLL_INTERVAL_MS;
}

/**
 * Default interval of the log-tail poll while the World's live push is up,
 * in milliseconds. The poll is then only the safety net for a push that
 * never arrives without any sign: the push is dense and in slot order, and a
 * closed or ended subscription reports itself (see {@link LiveLogFeed}).
 */
export const DEFAULT_ORCHESTRATOR_FEED_POLL_INTERVAL_MS = 10_000;

/**
 * Interval of the log-tail poll while the live push is up
 * (`WORKFLOW_ORCHESTRATOR_FEED_POLL_INTERVAL_MS`, default
 * {@link DEFAULT_ORCHESTRATOR_FEED_POLL_INTERVAL_MS}). {@link LiveLogFeed}
 * never polls more often than its interval without a push, so `0` means the
 * same interval as without one.
 */
export function getOrchestratorFeedPollIntervalMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.WORKFLOW_ORCHESTRATOR_FEED_POLL_INTERVAL_MS;
  if (raw === undefined || raw === '') {
    return DEFAULT_ORCHESTRATOR_FEED_POLL_INTERVAL_MS;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_ORCHESTRATOR_FEED_POLL_INTERVAL_MS;
}

/**
 * How far the log-tail poll's interval backs off while the live feed is
 * healthy: up to this many times the live-push interval. Each poll that finds
 * nothing the feed had not already delivered doubles the interval; any sign
 * of feed trouble puts it back at the interval without a push.
 */
export const ORCHESTRATOR_POLL_MAX_BACKOFF_FACTOR = 2;

/**
 * How far the log-tail poll's interval backs off while no live push covers
 * the run, in milliseconds. Each poll that finds nothing doubles the interval
 * from `WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS` up to this (never below that
 * interval). A poll that delivers an event, a failed poll, feed trouble or a
 * write by the delivery itself ({@link LiveLogFeed.noteActivity}) puts it
 * back at once. On a World without `events.subscribe` a 10-minute inline
 * body then costs about 65 reads instead of 300, and an outcome another writer
 * commits during a quiet stretch reaches the delivery up to this much later.
 * No event is lost.
 */
export const ORCHESTRATOR_POLL_MAX_INTERVAL_MS = 10_000;

/** Default of {@link getOrchestratorLingerMs}, in milliseconds. */
export const DEFAULT_ORCHESTRATOR_LINGER_MS = 5_000;

/** Default of {@link getOrchestratorHookLingerMs}, in milliseconds. */
export const DEFAULT_ORCHESTRATOR_HOOK_LINGER_MS = 5_000;

/**
 * Default of {@link getOrchestratorRateWaitMs}: a call is woken about this
 * long before its slot, which covers a queue delivery's latency (about 1.5 s
 * at p99) and a cold start, and it waits the rest in process. It is what lets
 * the World's grace stay near its 5-second floor.
 */
export const DEFAULT_ORCHESTRATOR_RATE_WAIT_MS = 5_000;

/**
 * How long past a rate limit call's slot an in-process wait ends
 * (`waitForNearRateSlot` on the node engine): a World whose clock is a few milliseconds behind
 * this one refuses a `rate_acquired` at the slot itself as too early, and
 * that costs a whole-second queue timer.
 */
export const RATE_SLOT_MARGIN_MS = 15;

/**
 * The in-process backoffs (ms) of a `rate_acquired` the World refuses as too
 * early (`acquireRate`, on either engine): its clock is behind this one by more than
 * {@link RATE_SLOT_MARGIN_MS}. About 150 ms in all, after which the call's
 * queue timer takes over. The World never grants a slot early, so these only
 * trade latency, never correctness.
 */
export const RATE_TOO_EARLY_RETRY_MS = [10, 20, 40, 80] as const;

/**
 * How far ahead an `experimental_rateLimit()` call's slot may be for the
 * orchestrator delivery that finds it waiting to wait for it in process
 * (`WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS`, default
 * {@link DEFAULT_ORCHESTRATOR_RATE_WAIT_MS}), instead of suspending until a
 * queued timer wakes the run. A queue delay is whole seconds and its delivery
 * adds latency, so a call whose slot is half a second away would otherwise
 * go ahead well over a second after it. The timer is still sent first, so a
 * delivery that dies while it waits leaves the run woken all the same. Never
 * past the delivery's inline deadline. `0` disables it.
 */
export function getOrchestratorRateWaitMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS;
  if (raw === undefined || raw === '') {
    return DEFAULT_ORCHESTRATOR_RATE_WAIT_MS;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_ORCHESTRATOR_RATE_WAIT_MS;
}

/**
 * How long an orchestrator delivery stays live after its last pass found
 * nothing to run, while the run still waits on a background step
 * (`WORKFLOW_ORCHESTRATOR_LINGER_MS`, default
 * {@link DEFAULT_ORCHESTRATOR_LINGER_MS}). Every event another writer appends
 * in that time starts a new pass in the same delivery, and the next pass that
 * finds nothing to run starts the time again, so a burst of resumes or step
 * outcomes is handled by one warm invocation instead of one queued wake each.
 * Only taken while the World's live feed (`events.subscribe`) is live: a
 * World without one, a subscription that failed, or one that goes down
 * during the linger ends it, since waiting on the poll alone costs a
 * function held open for a poll's latency (`LiveLogFeed.isLive`). A run that
 * waits only on open hooks lingers for {@link getOrchestratorHookLingerMs},
 * which is never longer (the two defaults are equal); a step that takes
 * longer than the window ends the delivery, and its outcome's wake starts the
 * next one. `0` disables every linger.
 */
export function getOrchestratorLingerMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.WORKFLOW_ORCHESTRATOR_LINGER_MS;
  if (raw === undefined || raw === '') return DEFAULT_ORCHESTRATOR_LINGER_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_ORCHESTRATOR_LINGER_MS;
}

/**
 * How long an orchestrator delivery lingers (see
 * {@link getOrchestratorLingerMs}) when the run waits on open hooks and no
 * background step (`WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS`, default
 * {@link DEFAULT_ORCHESTRATOR_HOOK_LINGER_MS}), and never longer than
 * `WORKFLOW_ORCHESTRATOR_LINGER_MS` (whose default it equals, so it is
 * shorter only when either is set). Any open hook is enough to take it (see
 * `externalWorkOf`), however rarely it is resumed, so a run with a long-lived
 * approval or cancel hook beside a polling `sleep()` holds each of its
 * deliveries this long after its last pass; the short default keeps that
 * cost small while a burst of resumes still lands on one warm invocation,
 * since each resume starts the time again. `0` disables it.
 */
export function getOrchestratorHookLingerMs(
  env: Record<string, string | undefined> = process.env
): number {
  const lingerMs = getOrchestratorLingerMs(env);
  const raw = env.WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS;
  if (raw === undefined || raw === '') {
    return Math.min(DEFAULT_ORCHESTRATOR_HOOK_LINGER_MS, lingerMs);
  }
  const value = Number(raw);
  return Math.min(
    Number.isFinite(value) && value >= 0
      ? value
      : DEFAULT_ORCHESTRATOR_HOOK_LINGER_MS,
    lingerMs
  );
}

/**
 * The linger window for what a run waits on (`externalWorkOf`): the full
 * window for a background step, the hook window for open hooks alone, and
 * none when it waits on nothing outside its orchestrator.
 */
export function getOrchestratorLingerMsFor(
  work: ExternalWork | undefined,
  env: Record<string, string | undefined> = process.env
): number {
  if (work === 'step') return getOrchestratorLingerMs(env);
  if (work === 'hook') return getOrchestratorHookLingerMs(env);
  return 0;
}

/**
 * How far ahead an open wait may be due for an orchestrator delivery with
 * nothing left to run to stay live until it is, and complete it in process
 * (`WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS`, default
 * `WORKFLOW_ORCHESTRATOR_LINGER_MS`, and never more than it). `0` disables
 * it.
 *
 * The window compares with the wait's deadline less
 * {@link ORCHESTRATOR_WAIT_LINGER_SLACK_MS}, inclusively, so a sleep as long as
 * the window still lingers when the deadline the workflow computed runs a
 * little ahead of this host's clock (the VM's clock follows event times the
 * World stamped).
 *
 * Without it, a run that loops on a short `sleep()` ends its delivery at
 * every sleep, and the wait's timer starts a new invocation, which loads the
 * run's whole log again. Lingering keeps the replay session and reads only
 * the events after it. The timer is armed before the delivery lingers, so a
 * delivery that dies mid-sleep still has the run woken. It holds a function
 * open for at most the sleep's length, which the full window bounds the same
 * way it bounds the linger on a background step. Taken under the same
 * conditions as that linger: only while the live feed is live, and only for
 * a wait due before the invocation's inline deadline less its margin.
 */
export function getOrchestratorWaitLingerMs(
  env: Record<string, string | undefined> = process.env
): number {
  const lingerMs = getOrchestratorLingerMs(env);
  const raw = env.WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS;
  if (raw === undefined || raw === '') return lingerMs;
  const value = Number(raw);
  return Math.min(
    Number.isFinite(value) && value >= 0 ? value : lingerMs,
    lingerMs
  );
}

/**
 * How long a linger taken for a wait runs past the wait's deadline, so that a
 * timer that fires a little before the deadline does not end it first, and
 * how far past the wait window a wait may be due and still count (see
 * {@link getOrchestratorWaitLingerMs}). The linger ends as soon as the wait
 * is due; this only bounds it.
 */
export const ORCHESTRATOR_WAIT_LINGER_SLACK_MS = 1_000;

/**
 * When a delivery with nothing left to run stops lingering (epoch ms), or
 * `undefined` when it does not linger: the later of the window for what the
 * run waits on outside its orchestrator ({@link getOrchestratorLingerMsFor})
 * and, when the earliest open wait is due within
 * {@link getOrchestratorWaitLingerMs} (plus
 * {@link ORCHESTRATOR_WAIT_LINGER_SLACK_MS}) and no later than `capMs`, that wait's
 * deadline (plus {@link ORCHESTRATOR_WAIT_LINGER_SLACK_MS}). Never past
 * `capMs`, the inline deadline less its margin. A wait due past the cap does
 * not count: the delivery could not complete it, and its queued timer does.
 */
export function orchestratorLingerUntil(
  params: {
    work: ExternalWork | undefined;
    /** The earliest open wait's deadline, epoch ms. */
    nextWaitAtMs: number | undefined;
    nowMs: number;
    capMs: number;
  },
  env: Record<string, string | undefined> = process.env
): { untilMs: number; forWait: boolean } | undefined {
  const { work, nextWaitAtMs, nowMs, capMs } = params;
  const externalMs = getOrchestratorLingerMsFor(work, env);
  const waitWindowMs = getOrchestratorWaitLingerMs(env);
  let untilMs = externalMs > 0 ? nowMs + externalMs : nowMs;
  let forWait = false;
  if (
    nextWaitAtMs !== undefined &&
    waitWindowMs > 0 &&
    nextWaitAtMs <= capMs &&
    nextWaitAtMs - ORCHESTRATOR_WAIT_LINGER_SLACK_MS - nowMs <= waitWindowMs
  ) {
    const waitUntilMs = nextWaitAtMs + ORCHESTRATOR_WAIT_LINGER_SLACK_MS;
    if (waitUntilMs > untilMs) {
      untilMs = waitUntilMs;
      forWait = true;
    }
  }
  untilMs = Math.min(untilMs, capMs);
  return untilMs > nowMs ? { untilMs, forWait } : undefined;
}

/** What a linger was taken for: a wait due soon, or work done elsewhere. */
export type LingerKind = 'wait' | ExternalWork;

/** The kind of a linger {@link orchestratorLingerUntil} decided. */
export function lingerKindOf(
  linger: { forWait: boolean },
  work: ExternalWork | undefined
): LingerKind {
  return linger.forWait || work === undefined ? 'wait' : work;
}

/**
 * Time one delivery lingered, by kind, as span attributes. A delivery can
 * linger several times and for different reasons, so each kind keeps its own
 * total rather than the last linger overwriting one value.
 */
export class LingerTimes {
  private readonly totals: Record<LingerKind, number> = {
    wait: 0,
    step: 0,
    hook: 0,
  };

  add(kind: LingerKind, ms: number): Record<string, number> {
    this.totals[kind] += ms;
    return {
      ...Attribute.WorkflowLingerWaitMs(this.totals.wait),
      ...Attribute.WorkflowLingerStepMs(this.totals.step),
      ...Attribute.WorkflowLingerHookMs(this.totals.hook),
    };
  }
}

/**
 * Feeds the events other writers append to a run into a live orchestrator,
 * in slot order and without gaps.
 *
 * Two sources: the World's optional `events.subscribe` push, and a poll of
 * the log tail. An event is accepted only when it occupies exactly the next
 * slot after the last accepted one, so a late, duplicated or out-of-order
 * push is dropped and the poll fills in. Correctness never depends on the
 * push.
 *
 * Without a live push, the poll backs off too: each poll that finds nothing
 * doubles the interval, up to {@link ORCHESTRATOR_POLL_MAX_INTERVAL_MS}, and
 * a poll that delivers an event, a failed poll or a write by the delivery
 * itself ({@link noteActivity}) puts it back at the interval without a push.
 *
 * With a push, the poll is the safety net for a push that never arrives, so it runs at the
 * live-push interval only while the push is demonstrably keeping up: the
 * subscription is live and the previous poll found nothing the push had not
 * already delivered. It starts there when the subscription opens, and each
 * clean poll doubles the interval, up to
 * {@link ORCHESTRATOR_POLL_MAX_BACKOFF_FACTOR} times the live-push interval.
 * A feed error, a failed poll, a poll that delivers an event the push missed,
 * or a pushed event that leaves a gap behind it puts the interval back at the
 * one without a push at once, rescheduling a poll that was due later.
 *
 * What the push can miss without a sign is only the newest event, with
 * nothing pushed after it and the socket still open: a later push would show
 * the gap, and a closed socket or an ended subscription calls `onError`. The
 * capped backoff bounds how long such an event waits for the poll.
 */
export class LiveLogFeed {
  private nextSlot: number;
  private unsubscribe: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private polling = false;
  private stopped = false;
  private cursor: string | null;
  private readonly pending = new Map<number, Event>();
  /** Whether the World's push subscription is live. */
  private feedLive = false;
  /** The interval the next scheduled poll waits. */
  private currentIntervalMs: number;
  /** When the scheduled poll is due, if one is scheduled. */
  private timerDueAtMs: number | undefined;

  constructor(
    private readonly world: Pick<World, 'events'>,
    private readonly runId: string,
    options: {
      /** Highest slot the orchestrator already holds. */
      afterSlot: number;
      /** `events.list` cursor positioned after that slot. */
      cursor: string | null;
      /** Poll interval while no live push covers the run; `0` never polls. */
      pollIntervalMs: number;
      /**
       * Poll interval while the live push is up. Never below
       * `pollIntervalMs`; defaults to it.
       */
      feedPollIntervalMs?: number;
      onEvents: (events: Event[]) => void;
      /**
       * Called once when a live push subscription goes down: `onError`, or
       * `subscribe` throwing. Not called for {@link stop}, nor when the World
       * has no `events.subscribe` (the feed is then never live).
       */
      onFeedDown?: () => void;
      /**
       * Called with every error a call to the World gave the feed: a poll
       * that failed or ran out of time, a push subscription that went down.
       * Not called for {@link stop}.
       */
      onWorldError?: (error: unknown) => void;
    }
  ) {
    this.nextSlot = options.afterSlot + 1;
    this.cursor = options.cursor;
    this.pollIntervalMs = options.pollIntervalMs;
    this.feedPollIntervalMs = Math.max(
      options.feedPollIntervalMs ?? 0,
      options.pollIntervalMs
    );
    this.currentIntervalMs = options.pollIntervalMs;
    this.onEvents = options.onEvents;
    this.onFeedDown = options.onFeedDown;
    this.onWorldError = options.onWorldError;
  }

  /**
   * Whether the World's push subscription is live: it was opened and has
   * reported no error, and the feed is not stopped. A subscription that
   * never acknowledges and never errors still counts as live; the capped
   * poll backoff bounds what it can miss.
   */
  get isLive(): boolean {
    return this.feedLive && !this.stopped;
  }

  /** The interval the next scheduled poll waits, in milliseconds. */
  get nextPollIntervalMs(): number {
    return this.currentIntervalMs;
  }

  private readonly pollIntervalMs: number;
  private readonly feedPollIntervalMs: number;
  private readonly onEvents: (events: Event[]) => void;
  private readonly onFeedDown: (() => void) | undefined;
  private readonly onWorldError: ((error: unknown) => void) | undefined;

  /** Reports a World error, unless the feed is stopped. */
  private worldError(error: unknown): void {
    if (this.stopped) return;
    this.onWorldError?.(error);
  }

  start(): void {
    const subscribe = this.world.events.subscribe;
    if (subscribe) {
      // Live until `onError` (which may run synchronously) or a throw says
      // otherwise.
      this.feedLive = true;
      try {
        this.unsubscribe = subscribe.call(
          this.world.events,
          this.runId,
          this.nextSlot - 1,
          (event) => this.offer([event], 'push'),
          {
            onError: (error) => {
              const wasLive = this.feedLive;
              this.feedLive = false;
              this.resetInterval();
              runtimeLogger.debug('Live event feed stopped; polling only', {
                workflowRunId: this.runId,
                error: error instanceof Error ? error.message : String(error),
              });
              if (wasLive) this.feedDown();
              this.worldError(error);
            },
          }
        );
      } catch (error) {
        const wasLive = this.feedLive;
        this.feedLive = false;
        runtimeLogger.debug('Live event feed unavailable; polling only', {
          workflowRunId: this.runId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (wasLive) this.feedDown();
        this.worldError(error);
      }
    }
    if (this.feedLive) this.currentIntervalMs = this.feedPollIntervalMs;
    this.schedulePoll();
  }

  /** Reports a subscription that went down, unless the feed is stopped. */
  private feedDown(): void {
    if (this.stopped) return;
    this.onFeedDown?.();
  }

  stop(): void {
    this.stopped = true;
    this.feedLive = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.timerDueAtMs = undefined;
  }

  /**
   * Poll once now, outside the schedule. Each page read runs under the
   * orchestrator's read deadline, once: a poll that runs out of time ends,
   * and the next scheduled one asks again from the same cursor, instead of
   * one held read stopping every later poll.
   */
  async pollNow(): Promise<void> {
    if (this.polling || this.stopped) return;
    this.polling = true;
    let clean = this.feedLive;
    let failed = false;
    let delivered = 0;
    try {
      let hasMore = true;
      while (hasMore && !this.stopped) {
        const cursor = this.cursor ?? undefined;
        const page = await readWithDeadline(
          (signal) =>
            this.world.events.list({
              runId: this.runId,
              pagination: { sortOrder: 'asc', cursor },
              resolveData: REPLAY_RESOLVE_DATA,
              specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
              ...(signal ? { signal } : {}),
            }),
          {
            timeoutMs: getOrchestratorReadTimeoutMs(),
            attempts: 1,
            label: 'Live event feed poll',
            runId: this.runId,
          }
        );
        this.cursor = page.cursor ?? this.cursor;
        hasMore = page.hasMore;
        // An event only the poll delivered is one the push missed.
        const offered = this.offer(page.data, 'poll');
        delivered += offered;
        if (offered > 0) clean = false;
      }
    } catch (error) {
      clean = false;
      failed = true;
      runtimeLogger.debug('Live event feed poll failed', {
        workflowRunId: this.runId,
        error: error instanceof Error ? error.message : String(error),
      });
      this.worldError(error);
    } finally {
      this.polling = false;
    }
    if (clean && this.feedLive && this.pending.size === 0) {
      this.currentIntervalMs = Math.min(
        this.currentIntervalMs * 2,
        this.feedPollIntervalMs * ORCHESTRATOR_POLL_MAX_BACKOFF_FACTOR
      );
    } else if (
      !this.feedLive &&
      !failed &&
      delivered === 0 &&
      this.pending.size === 0
    ) {
      // Nothing new and no push: back off, up to the no-push cap.
      this.currentIntervalMs = Math.min(
        Math.max(this.currentIntervalMs, this.pollIntervalMs) * 2,
        Math.max(this.pollIntervalMs, ORCHESTRATOR_POLL_MAX_INTERVAL_MS)
      );
    } else {
      this.currentIntervalMs = this.pollIntervalMs;
    }
  }

  private schedulePoll(delayMs = this.currentIntervalMs): void {
    if (this.stopped || this.pollIntervalMs <= 0) return;
    this.timerDueAtMs = Date.now() + delayMs;
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      this.timerDueAtMs = undefined;
      await this.pollNow();
      this.schedulePoll();
    }, delayMs);
    // Never keep a process alive for the poll alone.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /**
   * The delivery wrote to the log itself. Without a live push, the poll's
   * backoff starts over: what the write started (a background step, a timer
   * due soon) is what makes another writer's event likely. With a push, the
   * push covers it and nothing changes.
   */
  noteActivity(): void {
    if (this.stopped || this.feedLive) return;
    this.resetInterval();
  }

  /**
   * Back to the interval without a push: the push may be missing events, or
   * the delivery's own write makes another writer's event likely soon. A poll
   * scheduled later than one interval from now is moved up to it; one in
   * flight schedules the next at the configured interval when it ends.
   */
  private resetInterval(): void {
    this.currentIntervalMs = this.pollIntervalMs;
    if (
      this.timer === undefined ||
      this.timerDueAtMs === undefined ||
      this.timerDueAtMs <= Date.now() + this.pollIntervalMs
    ) {
      return;
    }
    clearTimeout(this.timer);
    this.schedulePoll(this.pollIntervalMs);
  }

  /** Accepts what continues the slot sequence; returns how many it passed on. */
  private offer(events: readonly Event[], source: 'push' | 'poll'): number {
    if (this.stopped) return 0;
    for (const event of events) {
      const slot = eventIdToSlot(event.eventId);
      if (slot === null || slot < this.nextSlot) continue;
      this.pending.set(slot, event);
    }
    const ready: Event[] = [];
    let next = this.pending.get(this.nextSlot);
    while (next !== undefined) {
      ready.push(next);
      this.pending.delete(this.nextSlot);
      this.nextSlot++;
      next = this.pending.get(this.nextSlot);
    }
    // A pushed event above a gap: the push skipped a slot.
    if (source === 'push' && this.pending.size > 0) this.resetInterval();
    if (ready.length > 0) this.onEvents(ready);
    return ready.length;
  }
}
