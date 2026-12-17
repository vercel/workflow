/**
 * The clock of one queue delivery, shared by the runtime's delivery watchdog
 * (`@workflow/core`) and a World's own settlement guard.
 *
 * A delivery that awaits something that never settles (a World request held
 * before it reaches a socket, say) otherwise sits until the platform kills the
 * invocation, with its queue message leased the whole time. A
 * {@link DeliveryWatch} bounds that on a real timer. It is an inactivity
 * clock: what it measures is the "SDK time" since the delivery last made
 * progress.
 *
 * SDK time is wall time, less the time spent in waits that are long on
 * purpose (a user's step body, a timer-backed linger, a throttled write
 * waiting out its `Retry-After`, a wait on another delivery's execution). Code
 * that starts such a wait calls {@link pauseDeliveryWatch}, from any package,
 * and the delivery's watches stop counting until it resumes them.
 *
 * Progress is a tracked operation ({@link trackDeliveryOperation}) that
 * settled successfully: it sets the counted time back to zero. So a delivery
 * may run for as long as the runtime lets it (thousands of steps inline), and
 * is abandoned only once nothing it tracks has completed for a whole limit.
 * An operation that fails is not progress: a loop that keeps retrying against
 * a backend that is down is abandoned at the limit like an await that never
 * settles. An operation that never settles never resets anything, whatever
 * the operations around it do, with one exception: operations of the same
 * delivery that keep succeeding beside it (there is no such background loop
 * in the runtime today) would keep the watch alive.
 *
 * Watches nest: the World's guard runs the runtime's handler, which starts its
 * own watch under it. A pause reaches the enclosing guard, and abandoning the
 * guard abandons the runtime's watch.
 *
 * This module imports nothing, so it loads in any JavaScript runtime. The
 * `AsyncLocalStorage` that carries the current watch across awaits is supplied
 * by whichever Node-side package starts a watch first
 * ({@link ensureDeliveryWatchStorage}); until then there is no current watch
 * and every helper here is a no-op.
 */

/**
 * Env var that sets the delivery watchdog's inactivity limit, in ms of SDK
 * time. `0` disables the watchdog (and a World's settlement guard with it).
 */
export const DELIVERY_WATCHDOG_ENV = 'WORKFLOW_DELIVERY_WATCHDOG_MS';

/**
 * The delivery watchdog's inactivity limit when neither it nor the replay
 * timeout is overridden: the default replay timeout plus 30s, so a replay
 * that is merely slow is ended by the replay budget first. `@workflow/core`
 * derives its limit from the effective replay timeout; a World's guard starts
 * from this and is raised to cover the runtime's watch once that starts under
 * it.
 */
export const DEFAULT_DELIVERY_WATCHDOG_MS = 270_000;

/**
 * The longest delay a JavaScript timer takes (2^31 - 1 ms, about 24.8 days):
 * `setTimeout` runs a longer one after 1ms. The most
 * {@link DELIVERY_WATCHDOG_ENV} is read as, and the most any one timer of a
 * watch is armed for.
 */
export const MAX_DELIVERY_WATCH_TIMER_MS = 2_147_483_647;

/** The `AsyncLocalStorage<DeliveryWatch>` surface this module uses. */
export interface DeliveryWatchStorage {
  getStore(): DeliveryWatch | undefined;
  run<T>(store: DeliveryWatch, fn: () => T): T;
}

// On `globalThis` so every bundled copy of this module (one per bundler
// layer) and every package that starts a watch share one storage.
const StorageKey = Symbol.for('@workflow/world//deliveryWatchStorage/v1');
const globalStore = globalThis as typeof globalThis &
  Record<symbol, DeliveryWatchStorage | undefined>;

/**
 * Registers the storage that carries the current {@link DeliveryWatch},
 * creating it on first use. The first caller in the process wins.
 */
export function ensureDeliveryWatchStorage(
  create: () => DeliveryWatchStorage
): DeliveryWatchStorage {
  globalStore[StorageKey] ??= create();
  return globalStore[StorageKey];
}

/** The watch of the delivery this code runs in, if it runs in one. */
export function currentDeliveryWatch(): DeliveryWatch | undefined {
  return globalStore[StorageKey]?.getStore();
}

/**
 * The watch a World's settlement guard started for the delivery this code
 * runs in: the current watch, when it is a live guard (one created with
 * `marginOverInnerMs`). The runtime's watchdog nests under it.
 */
export function enclosingDeliveryGuard(): DeliveryWatch | undefined {
  const current = currentDeliveryWatch();
  return current?.isLiveGuard ? current : undefined;
}

const NOOP = (): void => {};

/**
 * Settles a tracked operation. Pass `false` when it failed: only an operation
 * that succeeded is progress, and resets the delivery's inactivity clock.
 */
export type SettleDeliveryOperation = (succeeded?: boolean) => void;

/**
 * Stops the current delivery's watches from counting until the returned
 * function is called (once; later calls do nothing). For a wait that is long
 * on purpose. A no-op outside a delivery.
 */
export function pauseDeliveryWatch(reason: string): () => void {
  return currentDeliveryWatch()?.pause(reason) ?? NOOP;
}

/**
 * Notes that an operation of the current delivery started. Call the returned
 * function when it settles, with `false` if it failed. One that succeeded is
 * the delivery's progress: it resets the inactivity clock of its watches. A
 * watch that expires names the operation that started last and has not
 * settled, which is the await that hung.
 */
export function trackDeliveryOperation(label: string): SettleDeliveryOperation {
  return currentDeliveryWatch()?.track(label) ?? NOOP;
}

/**
 * The signal of the current delivery: aborted once the delivery was abandoned
 * (its watch expired), with the error it was abandoned with as the reason.
 * Undefined outside a delivery.
 */
export function deliveryAbandonedSignal(): AbortSignal | undefined {
  return currentDeliveryWatch()?.signal;
}

/**
 * Throws the error the current delivery was abandoned with, if it was. Called
 * before a write, so a handler that outlived its delivery cannot write
 * underneath the redelivery.
 */
export function throwIfDeliveryAbandoned(): void {
  const signal = currentDeliveryWatch()?.signal;
  if (signal?.aborted) throw signal.reason;
}

/**
 * Captures the delivery this code runs in, and returns a function that throws
 * the error that delivery was abandoned with, once it was. For an operation
 * that may start another request later (a retry after a failed attempt, the
 * next chunk of a batch): call this as the operation starts and the returned
 * function before each request, so an abandoned delivery may finish a request
 * already on the wire but never starts a new one. The delivery is captured
 * here, not read when the check runs, so the check is about the delivery that
 * started the operation wherever its continuation runs. Outside a delivery
 * the returned function does nothing.
 */
export function abandonedDeliveryCheck(): () => void {
  const signal = currentDeliveryWatch()?.signal;
  if (!signal) return NOOP;
  return () => {
    if (signal.aborted) throw signal.reason;
  };
}

/** An operation a watch saw start and not settle. */
export interface PendingDeliveryOperation {
  label: string;
  /** How long ago it started, in wall-clock ms. */
  pendingMs: number;
}

export interface DeliveryWatchOptions {
  /** SDK time the delivery may go without progress, in ms. */
  limitMs: number;
  /**
   * Called once, when the delivery made no progress for `limitMs` of SDK
   * time. The watch does not abort itself:
   * the callback builds the error and passes it to {@link DeliveryWatch.abort}.
   */
  onExpire: (watch: DeliveryWatch) => void;
  /**
   * The enclosing watch, when this one runs inside a World's guard for the
   * same delivery (see {@link enclosingDeliveryGuard}). Pauses and tracked
   * operations reach it too, and its abort aborts this watch. Never implied
   * from the async context: a World that delivers in-process starts one
   * delivery from inside another, and those are unrelated.
   */
  parent?: DeliveryWatch;
  /**
   * Makes this watch a World's guard: how much longer than the runtime's
   * watch, which starts under it, this one runs. Its limit is raised to the
   * inner limit plus this, so the inner watch always expires first. A guard
   * counts nothing until an inner watch starts: a runtime with no watch
   * reports no pauses, and a guard over it would expire during a step body.
   */
  marginOverInnerMs?: number;
}

/**
 * One delivery's inactivity deadline (SDK time since its last progress), the
 * operations in flight under it, and the signal that says the delivery was
 * abandoned.
 */
export class DeliveryWatch {
  private limit: number;
  private readonly marginOverInnerMs: number | undefined;
  private readonly onExpire: (watch: DeliveryWatch) => void;
  private readonly parent: DeliveryWatch | undefined;
  private readonly controller = new AbortController();
  /** SDK time of the closed intervals since the last progress. */
  private countedMs = 0;
  /** When the open interval began; `undefined` while paused or stopped. */
  private intervalStartedAt: number | undefined;
  private pauses = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  /** For a guard: whether an inner watch started under it. */
  private covering = false;
  private readonly operations = new Map<
    symbol,
    { label: string; startedAt: number }
  >();

  constructor(options: DeliveryWatchOptions) {
    this.limit = options.limitMs;
    this.marginOverInnerMs = options.marginOverInnerMs;
    this.onExpire = options.onExpire;
    this.parent = options.parent;
    this.parent?.coverInner(this.limit);
    const parentSignal = this.parent?.signal;
    if (parentSignal?.aborted) {
      this.abort(parentSignal.reason);
    } else {
      parentSignal?.addEventListener(
        'abort',
        () => this.abort(parentSignal.reason),
        { once: true }
      );
    }
    // A guard starts counting once the runtime's watch starts under it (see
    // `coverInner`): only a runtime that has a watch reports its pauses.
    if (this.marginOverInnerMs === undefined) {
      this.intervalStartedAt = Date.now();
      this.arm();
    }
  }

  /** SDK time the delivery may go without progress, in ms. */
  get limitMs(): number {
    return this.limit;
  }

  /**
   * Called by a watch that starts under this guard: starts the guard's clock
   * on the first one, and raises its limit to outlast an inner watch of
   * `innerLimitMs`.
   */
  private coverInner(innerLimitMs: number): void {
    if (this.marginOverInnerMs === undefined || this.stopped) return;
    this.limit = Math.max(this.limit, innerLimitMs + this.marginOverInnerMs);
    if (this.covering) {
      this.arm();
      return;
    }
    this.covering = true;
    if (this.pauses === 0) {
      this.intervalStartedAt = Date.now();
      this.arm();
    }
  }

  /** Whether this is a World's guard that has not settled. */
  get isLiveGuard(): boolean {
    return this.marginOverInnerMs !== undefined && !this.stopped;
  }

  /** Aborted once the delivery was abandoned. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Whether a pause is holding the clock. */
  get paused(): boolean {
    return this.pauses > 0;
  }

  /** SDK time counted since the delivery last made progress, in ms. */
  elapsed(): number {
    return (
      this.countedMs +
      (this.intervalStartedAt === undefined
        ? 0
        : Date.now() - this.intervalStartedAt)
    );
  }

  /** Runs `fn` with this watch as the current one. */
  run<T>(fn: () => T): T {
    const storage = globalStore[StorageKey];
    return storage ? storage.run(this, fn) : fn();
  }

  /**
   * Stops counting until the returned function is called. Pauses count: the
   * clock runs again only once every pause was resumed.
   */
  pause(reason: string): () => void {
    const resumeParent = this.parent?.pause(reason);
    if (this.pauses++ === 0) this.closeInterval();
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      if (--this.pauses === 0 && this.counting) {
        this.intervalStartedAt = Date.now();
        this.arm();
      }
      resumeParent?.();
    };
  }

  /**
   * Notes that an operation started; the returned function settles it (once;
   * later calls do nothing). Settled as succeeded, which is the default, it
   * is progress: the counted time starts again from zero, here and in the
   * enclosing guard.
   */
  track(label: string): SettleDeliveryOperation {
    const settleInParent = this.parent?.track(label);
    if (this.stopped) return settleInParent ?? NOOP;
    const key = Symbol(label);
    this.operations.set(key, { label, startedAt: Date.now() });
    return (succeeded = true) => {
      // Gone once settled, and once the watch stopped.
      if (this.operations.delete(key) && succeeded) this.progressed();
      settleInParent?.(succeeded);
    };
  }

  /**
   * The delivery made progress: counts from zero again. The armed timer is
   * left alone (a delivery settles thousands of operations); when it fires it
   * finds the limit not reached and re-arms for what remains.
   */
  private progressed(): void {
    if (this.stopped) return;
    this.countedMs = 0;
    if (this.intervalStartedAt !== undefined) {
      this.intervalStartedAt = Date.now();
    }
  }

  /** The operations that started and have not settled, oldest first. */
  pendingOperations(): PendingDeliveryOperation[] {
    const now = Date.now();
    return [...this.operations.values()].map(({ label, startedAt }) => ({
      label,
      pendingMs: now - startedAt,
    }));
  }

  /** The operation that started last and has not settled. */
  lastPendingOperation(): PendingDeliveryOperation | undefined {
    return this.pendingOperations().at(-1);
  }

  /** Abandons the delivery: aborts {@link signal} with `reason`, and stops. */
  abort(reason: unknown): void {
    this.stop();
    if (!this.controller.signal.aborted) this.controller.abort(reason);
  }

  /** Stops the clock for good: the delivery settled. */
  stop(): void {
    if (this.stopped) return;
    this.closeInterval();
    this.stopped = true;
    this.operations.clear();
  }

  /** Whether the clock runs when no pause holds it. */
  private get counting(): boolean {
    return (
      !this.stopped && (this.marginOverInnerMs === undefined || this.covering)
    );
  }

  private closeInterval(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.intervalStartedAt !== undefined) {
      this.countedMs += Date.now() - this.intervalStartedAt;
      this.intervalStartedAt = undefined;
    }
  }

  private arm(): void {
    if (!this.counting || this.pauses > 0) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    // Clamped: `setTimeout` runs a delay past its maximum after 1ms, which
    // would re-arm in a tight loop. A longer limit is reached over several
    // timers.
    const remainingMs = Math.min(
      Math.max(0, this.limit - this.elapsed()),
      MAX_DELIVERY_WATCH_TIMER_MS
    );
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopped || this.pauses > 0) return;
      // The delivery made progress since the timer was armed, the limit is
      // longer than one timer, or the timer fired a little early against
      // `Date.now()`: wait out what remains.
      if (this.elapsed() < this.limit) {
        this.arm();
        return;
      }
      this.onExpire(this);
    }, remainingMs);
    // Never the reason a process stays alive.
    (this.timer as { unref?: () => void }).unref?.();
  }
}
