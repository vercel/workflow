// The SDK owns asynchronous I/O and error objects. Rust owns the queue of
// intents and is the only source of a request's fence and read position.
import assert from 'node:assert/strict';
import {
  setTimeout as delay,
  setImmediate as nextTurn,
} from 'node:timers/promises';
import { isRetryableWorldError } from '../../packages/core/dist/classify-error.js';
import { getRunAheadDepth } from '../../packages/core/dist/runtime/constants.js';
import {
  isAnsweredRefusal,
  newWorldErrorStats,
  OrchestratorSupersededError,
  InBandWriter as ReferenceWriter,
  withWrittenEventData,
} from '../../packages/core/dist/runtime/spec9/in-band-writer.js';
import {
  disableRunAheadFor,
  disableRunAheadLiveOrderFor,
  RunAheadStopError,
} from '../../packages/core/dist/runtime/spec9/run-ahead.js';
import { InBandSupersededError } from '../../packages/errors/dist/index.js';
import { eventIdToSlot } from '../../packages/world/dist/index.js';
import { transfer } from './handles.mjs';
import { currentDriver } from './live-workflow.mjs';
import { operationId } from './production-event.mjs';

export * from '../../packages/core/dist/runtime/spec9/in-band-writer.js';

export function InBandWriter(world, runId, options = {}) {
  const driver = currentDriver();
  return driver
    ? new SimulatorWriter(driver, world, runId, options)
    : new ReferenceWriter(world, runId, options);
}

function key(event) {
  return { eventType: event.eventType, correlationId: operationId(event) };
}

function writtenEvent(event, request, fresh) {
  // Postgres stores the request's version on a conflict but omits it
  // from the immediate receipt. Rust has verified the alternate event
  // type, slot and correlation. Never restamp an echo or a history read.
  if (
    fresh &&
    event.eventType === 'hook_conflict' &&
    request.eventType === 'hook_created' &&
    event.specVersion === undefined
  ) {
    return { ...event, specVersion: request.specVersion };
  }
  return withWrittenEventData(event, request, fresh);
}

function stamp(time, consumedThrough) {
  return { occurredAt: BigInt(+new Date(time)), consumedThrough };
}

// LT v1 mirrors bridge/src/compact.rs. Keep uncommon operations (including
// retry and restriction) on the named LW protocol.
const eventTuple = (k) => k && [k.eventType, k.correlationId];
const stampTuple = (s) => [s.occurredAt, s.consumedThrough];
function compactCommand(input) {
  if (input.begin) {
    const { ticket, committedStart } = input.begin;
    return { begin: [ticket, committedStart] };
  }
  if (input.queue) {
    const { key, eventCount, consumedThrough, required, ahead } = input.queue;
    return {
      queue: [eventTuple(key), eventCount, consumedThrough, required, ahead],
    };
  }
  if (input.accepted) {
    const { ticket, slot, key, allocated, hasMore } = input.accepted;
    return { accepted: [ticket, slot, eventTuple(key), allocated, hasMore] };
  }
  if (input.queueAhead) {
    const { items, eventCount, join } = input.queueAhead;
    const rows = items.map(({ key, payloadBytes, stamp }) => [
      eventTuple(key),
      payloadBytes,
      stampTuple(stamp),
    ]);
    return { queueAhead: [rows, eventCount, join] };
  }
  if (input.aheadAccepted) {
    const { ticket, results, allocated, hasMore } = input.aheadAccepted;
    const rows = results.map(
      (r) => r && [eventTuple(r.key), r.slot, stampTuple(r.stamp)]
    );
    return { aheadAccepted: [ticket, rows, allocated, hasMore] };
  }
}

function verifyStamp(world, reason) {
  if (reason === 'time') disableRunAheadFor(world);
  if (reason === 'mark') disableRunAheadLiveOrderFor(world);
  throw new RunAheadStopError(`speculative receipt: ${reason}`);
}

export function payloadBytes(event) {
  return Object.values(event.eventData ?? {}).reduce(
    (sum, value) => sum + (ArrayBuffer.isView(value) ? value.byteLength : 0),
    0
  );
}

function failure(error, now) {
  if (InBandSupersededError.is(error)) return 'superseded';
  if (isAnsweredRefusal(error)) return 'refused';
  if (!isRetryableWorldError(error)) return 'unknown';
  const retryAfterMs = Math.ceil(Math.max(0, error.retryAfter ?? 0) * 1000);
  return {
    transient: { nowMs: BigInt(now), retryAfterMs: BigInt(retryAfterMs) },
  };
}

class SimulatorWriter {
  supportsBatch = false;
  listeners = new Set();
  tail = Promise.resolve();
  queued = 0;
  drainDue = false;
  isStopped = false;
  isSuperseded = false;
  view = { highest: 0, predicted: 1, awaited: 0 };

  constructor(driver, world, runId, { resend, stats }) {
    assert.ok(world.capabilities.inBandFence);
    // World Sim, SQLite and Postgres append individually. The
    // append-only test World also exercises batches and their barrier.
    this.supportsBatch =
      driver.batchCreations === true && !!world.events.createBatch;
    assert.ok(
      this.supportsBatch ||
        ((world.simQueue || driver.workbench) && !world.events.createBatch)
    );
    this.world = world;
    this.runId = runId;
    this.worldErrorStats = stats ?? newWorldErrorStats();
    this.stats = driver.stats;
    this.createEngine = driver.create;
    this.compact = !driver.namedFrames;
    this.policy = {
      windowMs: resend?.windowMs ?? 0,
      depth: getRunAheadDepth(),
      batchOutcomeBarrier:
        this.supportsBatch && world.capabilities.batchOutcomeBarrier === true,
      resolvedBatchReports: world.capabilities.resolvedBatchReports === true,
      serialBatchTargetBytes: world.capabilities.serialBatchTargetBytes ?? 0,
      deadlineMs: resend?.deadlineMs == null ? null : BigInt(resend.deadlineMs),
    };
    if (driver.fullScan) this.open();
  }

  open() {
    this.engine = this.createEngine();
    this.exchange([1, this.policy]);
  }

  exchange(input, compact = false) {
    const frame = this.engine.advance(
      Buffer.concat([
        Buffer.from(compact ? 'LT' : 'LW'),
        transfer.encode(input),
      ])
    );
    if (frame[0] === 69) throw Error(frame.subarray(1).toString());
    assert.equal(frame[0], compact ? 84 : 87, 'expected Rust writer frame');
    if (compact) {
      const [action, expected, highest, predicted, awaited, collect] =
        transfer.decode(frame.subarray(1));
      this.view = { expected, highest, predicted, awaited, collect };
      return action;
    }
    if (frame.length === 1) return;
    this.view = transfer.decode(frame.subarray(1));
    return this.view.action;
  }

  advance(input) {
    try {
      // Step-only messages and redundant wakes often never use a writer.
      if (!this.engine) this.open();
      const command = this.compact && compactCommand(input);
      if (command) return this.exchange([1, command], true);
      return this.exchange([2, input]);
    } catch (error) {
      this.isStopped = true;
      this.stopCause = error;
      this.stats.writerError = String(error);
      throw error;
    }
  }

  get expectedSeqInBand() {
    return this.view.expected ?? undefined;
  }
  get hasSnapshot() {
    return this.expectedSeqInBand !== undefined;
  }
  get highestKnownSlot() {
    return this.view.highest;
  }
  get awaitedWritesInFlight() {
    return this.view.awaited;
  }
  predictNextSlot() {
    return this.view.predicted;
  }
  adoptSnapshot({ seq, seqInBand }, { keepFence = false } = {}) {
    if (!this.isStopped) this.advance({ load: { seq, seqInBand, keepFence } });
  }
  observeSlot(slot) {
    if (slot > this.view.highest) this.advance({ observe: { slot } });
  }
  observeEvent(event) {
    const slot = eventIdToSlot(event.eventId);
    if (slot > this.view.highest)
      this.advance({ observe: { slot, key: key(event) } });
  }

  addCommitListener(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  get hasQueuedWork() {
    return this.queued > 0;
  }
  noteWorldError() {
    this.worldErrorStats.errors++;
    this.drainDue = true;
  }
  async drain(settleMore) {
    const start = Date.now();
    this.worldErrorStats.drains++;
    do {
      this.drainDue = false;
      await settleMore?.();
      await this.idle();
    } while (this.drainDue || this.hasQueuedWork);
    this.worldErrorStats.drainMs += Date.now() - start;
  }
  idle() {
    this.flushAhead();
    return this.tail;
  }
  flushAhead() {
    const group = this.openGroup;
    this.openGroup = undefined;
    group?.finish?.();
  }
  // Reads and writes share the same async queue. A snapshot taken in an
  // exclusive read is adopted before the next ticket can be sent.
  exclusive(fn) {
    this.flushAhead();
    this.queued++;
    const result = this.tail.then(async () => {
      try {
        return await fn();
      } finally {
        this.queued--;
      }
    });
    this.tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }
  assertActive() {
    if (this.isSuperseded)
      throw new OrchestratorSupersededError(this.stopCause);
    if (this.isStopped) throw this.stopCause;
    if (this.restricted) throw this.restricted.error;
  }
  stopDecisions(error, mayStillWrite) {
    if (this.isStopped || this.restricted) return;
    this.restricted = { error, mayStillWrite };
    this.flushAhead();
    this.advance('restrict');
  }
  halt(error) {
    if (this.isStopped) return;
    this.flushAhead();
    this.advance('halt');
    this.isStopped = true;
    this.stopCause = error;
  }

  create(data, params) {
    return this.write(data, params, false, false);
  }
  createRequired(data, params, verify) {
    return this.write(data, params, true, false, verify);
  }
  createAhead(data, params, verify) {
    const { occurredAt, consumedThrough, computeInstanceId } = params;
    return this.enqueueAhead(
      [{ event: data, occurredAt, consumedThrough, computeInstanceId }],
      params,
      verify,
      true
    );
  }
  createBatchAhead(batch, params, verify) {
    assert.ok(this.supportsBatch);
    assert.ok(
      batch.every(
        ({ event }) =>
          event.eventType === 'step_started' && event.eventData.inline === true
      ),
      'expected speculative inline starts'
    );
    return this.enqueueAhead(batch, params, verify, false);
  }
  enqueueAhead(batch, params, verify, single) {
    if (this.isStopped) return Promise.reject(this.stopCause);
    const items = batch.map(({ event, occurredAt, consumedThrough }) => ({
      key: key(event),
      payloadBytes: payloadBytes(event),
      stamp: stamp(occurredAt, consumedThrough),
    }));
    const open = this.openGroup;
    const { queued: ticket } = this.advance({
      queueAhead: { items, eventCount: params.eventCount, join: open?.ticket },
    });
    const member = {
      ...Promise.withResolvers(),
      count: batch.length,
      verify,
      single,
    };
    if (open?.ticket === ticket) {
      open.batch.push(...batch);
      open.members.push(member);
      if (params.resolveData === 'all') open.params.resolveData = 'all';
      open.collect = this.view.collect;
      if (!open.collect) open.finish?.();
      else open.idle?.refresh();
    } else {
      const group = {
        ticket,
        collect: this.view.collect,
        batch: [...batch],
        params: { ...params },
        members: [member],
      };
      this.exclusive(async () => {
        if (group.collect && this.openGroup === group && !this.isStopped) {
          const { collect } = this.advance({
            collect: { ticket, previousMs: this.previousMs ?? 0 },
          });
          if (collect) await this.collectGroup(group, collect);
        }
        return this.sendGroup(group);
      }).catch((error) => {
        for (const m of group.members) m.reject(error);
      });
      this.openGroup = group;
    }
    return member.promise;
  }
  // A timer can only wake the existing queue position. Begin still checks
  // the live fence and any restriction. Joins refresh only the idle timer.
  async collectGroup(group, { idleMs, limitMs }) {
    if (!limitMs) return nextTurn();
    const profile = this.stats.profile;
    const started = profile && performance.now();
    const { promise, resolve } = Promise.withResolvers();
    group.finish = resolve;
    group.idle = setTimeout(resolve, idleMs);
    const deadline = setTimeout(resolve, limitMs);
    try {
      await promise;
    } finally {
      clearTimeout(deadline);
      clearTimeout(group.idle);
      group.idle = group.finish = undefined;
      if (profile) {
        profile.collectionMs += performance.now() - started;
        profile.collections++;
      }
    }
  }
  sendGroup(group) {
    if (this.openGroup === group) this.openGroup = undefined;
    if (this.isStopped) this.assertActive();
    if (this.restricted) this.retainOutcomes(group);
    const { batch, params, ticket } = group;
    if (!batch.length) return;
    if (batch.length === 1) {
      const { event, ...fields } = batch[0];
      return this.send(
        ticket,
        event,
        { ...params, ...fields },
        undefined,
        group
      );
    }
    const metadata = {
      requestId: params.requestId,
      ...(params.resolveData === 'all' && { resolveData: 'all' }),
    };
    return this.send(ticket, batch, metadata, undefined, group);
  }
  retainOutcomes(group) {
    const { mayStillWrite, error } = this.restricted;
    const committed = group.batch.map(({ event }) => mayStillWrite([event]));
    const { retained } = this.advance({
      retainOutcomes: { ticket: group.ticket, committed },
    });
    const kept = new Set(retained);
    let first = 0;
    group.members = group.members.filter((member) => {
      // A group member is one outcome or a whole set of new starts.
      // Only the former can survive a restriction.
      const keep = member.single && kept.has(first);
      first += member.count;
      if (!keep) member.reject(error);
      return keep;
    });
    group.batch = retained.map((i) => group.batch[i]);
  }
  createBatch(batch, { eventCount, ...metadata } = {}) {
    assert.ok(this.supportsBatch);
    if (this.isStopped) return Promise.reject(this.stopCause);
    const items = batch.map(({ event, consumedThrough }) => {
      assert.equal(
        consumedThrough,
        undefined,
        'use createBatchAhead for speculative starts'
      );
      return { key: key(event), payloadBytes: payloadBytes(event) };
    });
    const { queued: ticket } = this.advance({
      queueBatch: { items, eventCount },
    });
    return this.exclusive(() => this.send(ticket, batch, metadata));
  }
  write(data, params = {}, required, ahead, verify) {
    if (this.isStopped) return Promise.reject(this.stopCause);
    const { eventCount, consumedThrough, ...metadata } = params;
    const { queued: ticket } = this.advance({
      queue: { key: key(data), eventCount, consumedThrough, required, ahead },
    });
    return this.exclusive(() => this.send(ticket, data, metadata, verify));
  }

  async send(ticket, data, metadata, verify, group) {
    if (this.isStopped) this.assertActive();
    const batch = Array.isArray(data);
    const committedStart = group
      ? !!this.restricted
      : !batch && (this.restricted?.mayStillWrite([data]) ?? false);
    let action = this.advance({ begin: { ticket, committedStart } });
    if (action === 'discard') throw this.restricted.error;
    let previousError;
    // A simulated delivery holds virtual time fixed. Include elapsed retry
    // time so repeated transport failures still exhaust their retry budget.
    const started = performance.now();
    const epoch = Date.now();
    const now = () =>
      Math.max(Date.now(), epoch + Math.floor(performance.now() - started));
    while (action.write) {
      const { ticket: planned, omitPayloadEcho, ...position } = action.write;
      assert.equal(planned, ticket);
      this.stats.writePlans++;
      let result;
      const profile = this.stats.profile;
      const sent = performance.now();
      try {
        const params = { ...metadata, inBand: true, ...position };
        if (omitPayloadEcho) {
          assert.ok(batch && group);
          params.resolveData = 'none';
          params.omitStepPayloadEcho = true;
        }
        result = batch
          ? await this.world.events.createBatch(this.runId, data, params)
          : await this.world.events.create(this.runId, data, params);
        const elapsed = performance.now() - sent;
        this.previousMs = previousError ? 0 : Math.trunc(elapsed);
        if (profile) {
          profile.writeMs += elapsed;
          if (omitPayloadEcho) profile.compactBatches++;
          profile.maxWriteMs = Math.max(elapsed, profile.maxWriteMs);
          if (data.eventType === 'run_started') profile.startWriteMs += elapsed;
          else if (
            data.eventType === 'run_completed' ||
            data.eventType === 'run_failed'
          )
            profile.terminalWriteMs += elapsed;
          else profile.stepWriteMs += elapsed;
          if (profile.sizes.length < 32)
            profile.sizes.push(batch ? data.length : 1);
        }
        if (previousError) this.worldErrorStats.recovered++;
      } catch (error) {
        action = this.recover(ticket, error, previousError, now, data);
        if (action.retryAt !== undefined) {
          action = await this.retry(ticket, action.retryAt, now);
        }
        previousError = error;
        continue;
      }
      const received = profile && performance.now();
      this.lockWakes(result, data);
      const committed = this.commit(ticket, data, result, verify, group);
      if (profile) profile.receiptMs += performance.now() - received;
      return committed;
    }
    this.refuse(action, previousError);
  }

  lockWakes(answer, data) {
    if (answer.lockHandoffs?.length) this.onLockHandoffs?.(answer.lockHandoffs);
    if (answer.lockTick) this.onLockTick?.(answer.lockTick, data.correlationId);
  }

  refuse(action, previousError) {
    if (action === 'refused') throw previousError;
    this.isSuperseded = action === 'superseded';
    this.isStopped = true;
    this.stopCause = previousError;
    if (this.isSuperseded) this.stats.superseded++;
    if (action === 'redeliver') this.stats.redeliveries++;
    this.assertActive();
  }

  recover(ticket, error, previousError, now, data) {
    if (error?.name === 'TooEarlyError') this.lockWakes(error, data);
    if (
      ![409, 425].includes(error?.status) &&
      !['EntityConflictError', 'HookConflictError', 'TooEarlyError'].includes(
        error?.name
      )
    )
      this.noteWorldError();
    const time = now();
    const reason = failure(error, time);
    if (previousError && error instanceof Error) {
      Object.defineProperty(
        error,
        Symbol.for('WORKFLOW_WRITE_AFTER_UNANSWERED_ATTEMPT'),
        { value: true }
      );
    }
    return this.advance({ failed: { ticket, failure: reason } });
  }

  async retry(ticket, at, now) {
    this.worldErrorStats.resends++;
    this.stats.resends++;
    await delay(Math.max(0, at - now()));
    return this.advance({
      retry: { ticket, nowMs: BigInt(Math.max(at, now())) },
    });
  }

  commit(ticket, data, result, verify, group) {
    try {
      if (group) return this.commitAhead(group, result);
      if (Array.isArray(data)) return this.commitBatch(ticket, data, result);
      const { event, allocated, hasMore } = result;
      if (event) assert.equal(event.runId, this.runId);
      const { accepted } = this.advance({
        accepted: {
          ticket,
          slot: event && eventIdToSlot(event.eventId),
          key: event && key(event),
          allocated,
          hasMore: !!hasMore,
        },
      });
      assert.ok(accepted, 'write stopped before acknowledgment');
      if (event) {
        result = {
          ...result,
          event: writtenEvent(event, data, accepted.fresh),
        };
        if (event.eventType === 'run_failed')
          this.recordFailure(data.eventData.errorCode);
        this.onAccepted?.(result.event);
        for (const listener of this.listeners) listener();
      }
      verify?.(result);
      return result;
    } catch (error) {
      this.halt(error);
      throw error;
    }
  }

  recordFailure(code) {
    if (code === 'USER_ERROR') this.stats.userFailures++;
    if (code === 'WORKFLOW_NOT_REGISTERED') this.stats.registrationFailures++;
  }

  commitAhead({ ticket, batch, members }, answer) {
    const items =
      batch.length === 1
        ? [
            answer.event
              ? { status: 200, event: answer.event }
              : { error: 'missing' },
          ]
        : answer.results;
    const results = items.map((item) => {
      if (item.error !== undefined) return null;
      const { event } = item;
      assert.equal(event.runId, this.runId);
      return {
        key: key(event),
        slot: eventIdToSlot(event.eventId),
        stamp: stamp(event.createdAt, event.consumedThrough),
      };
    });
    const { aheadAccepted } = this.advance({
      aheadAccepted: {
        ticket,
        results,
        allocated: answer.allocated,
        hasMore: !!answer.hasMore,
      },
    });
    assert.ok(aheadAccepted, 'speculative writer stopped');
    const { fresh, stop } = aheadAccepted;
    if (stop?.[1] === 'duplicate') verifyStamp(this.world, stop[1]);
    const accepted = this.notifyBatch(batch, items, fresh);
    let index = 0;
    // The skipped-slot report belongs to the whole group. Only the first
    // member receives it. A verifier failure rejects all later members.
    for (const member of members) {
      const slice = accepted.slice(index, index + member.count);
      const report =
        index === 0 ? { events: answer.events, hasMore: answer.hasMore } : {};
      const result = member.single
        ? { event: slice[0].event, ...report }
        : { results: slice, allocated: member.count, ...report };
      index += member.count;
      if (stop && stop[0] < index) {
        // A partial creation reports which starts committed even when its
        // verifier rejects the group. Never hand out a refused outcome.
        if (!member.single && stop[1] === 'refused') member.verify?.(result);
        verifyStamp(this.world, stop[1]);
      }
      member.verify?.(result);
      member.resolve(result);
    }
  }

  commitBatch(ticket, batch, answer) {
    const results = answer.results.map((item) => {
      if (item.error !== undefined) return null;
      assert.equal(item.event.runId, this.runId);
      return { key: key(item.event), slot: eventIdToSlot(item.event.eventId) };
    });
    const { batchAccepted } = this.advance({
      batchAccepted: {
        ticket,
        results,
        allocated: answer.allocated,
        hasMore: !!answer.hasMore,
      },
    });
    assert.ok(batchAccepted, 'batch stopped before acknowledgment');
    // Validate the entire receipt vector before releasing any queue work.
    const accepted = this.notifyBatch(
      batch,
      answer.results,
      batchAccepted.fresh
    );
    return { ...answer, results: accepted };
  }
  notifyBatch(batch, items, fresh) {
    return items.map((item, i) => {
      if (item.error !== undefined) return item;
      const event = writtenEvent(item.event, batch[i].event, fresh[i]);
      this.onAccepted?.(event);
      for (const listener of this.listeners) listener();
      return { ...item, event };
    });
  }
}
