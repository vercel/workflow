// Narrow, delivery-scoped spec 9 queue adapter. Only metadata crosses LQ;
// serialized step arguments and original events stay with the host.
import assert from 'node:assert/strict';
import { getStepFunction } from '../../packages/core/dist/private.js';
import {
  DEFAULT_STEP_MAX_RETRIES,
  WAIT_TIMER_SEND_CONCURRENCY,
} from '../../packages/core/dist/runtime/constants.js';
import { runDispatchContext } from '../../packages/core/dist/runtime/helpers.js';
import { runBounded } from '../../packages/core/dist/runtime/settle-all.js';
import * as rules from '../../packages/core/dist/runtime/spec9/creator-rules.js';
import * as first from '../../packages/core/dist/runtime/spec9/first-delivery.js';
import { getOrchestratorRateWaitMs } from '../../packages/core/dist/runtime/spec9/live-feed.js';
import * as log from '../../packages/core/dist/runtime/spec9/log-state.js';
import * as steps from '../../packages/core/dist/runtime/spec9/step-delivery.js';
import * as messages from '../../packages/core/dist/runtime/spec9/step-message.js';
import * as retention from '../../packages/core/dist/runtime/spec9/step-retention.js';
import * as timers from '../../packages/core/dist/runtime/spec9/wait-timer.js';
import { getWaitContinuationMaxDelaySeconds } from '../../packages/core/dist/runtime/wait-continuation.js';
import { transfer } from './handles.mjs';
import { currentDriver } from './live-workflow.mjs';

export {
  invocationResends,
  waitCreatorMessageId,
  withRetryCreator,
} from '../../packages/core/dist/runtime/spec9/creator-rules.js';
export {
  dueWaits,
  externalWorkOf,
  nextTimerAt,
  openWaits,
  stepCreationOf,
} from '../../packages/core/dist/runtime/spec9/log-state.js';
export { sendStepDispatchMessages } from '../../packages/core/dist/runtime/spec9/step-message.js';
export {
  coalescedTimerHorizonMs,
  lockTimerAtMs,
  waitTimerDelaySeconds,
} from '../../packages/core/dist/runtime/spec9/wait-timer.js';

// Only these pure decisions recur with byte-identical inputs on long chains.
// The adapters read the results without mutating them. Never memoize claims,
// the step cursor, or any other operation that changes Rust state.
export function decide(input) {
  const driver = currentDriver();
  const bytes = Buffer.concat([Buffer.from('LQ'), transfer.encode([1, input])]);
  let memo;
  if (!driver.allDecisions && bytes.length <= 256) {
    if (input.boundary) memo = 'lastBoundary';
    else if (input.inline) memo = 'lastInline';
    else if (input.create) memo = 'lastCreation';
    else if (input.outcome) memo = 'lastOutcome';
    if (memo && driver[memo]?.bytes.equals(bytes)) return driver[memo].value;
  }
  driver.dispatch ??= driver.create();
  const frame = driver.dispatch.advance(bytes);
  if (frame[0] === 69) {
    driver.stats.dispatchError = frame.subarray(1).toString();
    throw Error(driver.stats.dispatchError);
  }
  assert.equal(frame[0], 81, 'expected dispatch response');
  driver.observeDispatch?.(input, bytes.length + frame.length);
  const value = transfer.decode(frame.subarray(1));
  if (memo) driver[memo] = { bytes, value };
  return value;
}

// Project queue metadata before the orchestrator chooses how to start.
// The same binding is used for JS VMs and external language guests.
export function planStart(facts) {
  const driver = currentDriver();
  if (!driver) return first.planStart(facts);
  const plan = decide({
    startup: {
      ...facts,
      turbo: facts.turbo ?? null,
      deliveryCount: facts.deliveryCount ?? null,
      ageMs: facts.ageMs == null ? null : BigInt(facts.ageMs),
    },
  });
  driver.stats.startPlan = plan.start;
  return plan;
}

export function planInline(facts) {
  const driver = currentDriver();
  if (!driver) return first.planInline(facts);
  const plan = decide({ inline: facts });
  driver.stats.inlinePlans = (driver.stats.inlinePlans ?? 0) + 1;
  return plan;
}

function ms(value) {
  const time = value == null ? NaN : +new Date(value);
  return Number.isFinite(time) ? BigInt(time) : null;
}

function project(event, leases) {
  const data = event.eventData;
  switch (event.eventType) {
    case 'step_created':
      return { created: { inline: data.inline === true } };
    case 'step_started':
      return {
        started: {
          inline: data?.inline === true && data.stepName !== undefined,
        },
      };
    case 'step_retrying':
      return {
        retrying: {
          stamped: typeof data.creatorMessageId === 'string',
          retryAfter: ms(data.retryAfter),
        },
      };
    case 'step_completed':
    case 'step_failed':
      return 'terminal';
    case 'run_completed':
    case 'run_cancelled':
    case 'run_failed':
      return 'runTerminal';
    case 'lock_acquired':
      if (leases)
        return { lockAcquired: { expiresAt: ms(data.leaseExpiresAt) } };
      return;
    case 'lock_released':
      if (leases) return 'lockReleased';
      return;
  }
}

function stepRows(events, originals, leases = false) {
  const rows = [];
  for (const event of events) {
    const kind = project(event, leases);
    if (!kind) continue;
    originals?.push(event);
    rows.push({
      id: event.correlationId ?? '',
      at: ms(event.createdAt),
      event: kind,
    });
  }
  return rows;
}

function timestamps(record) {
  for (const field of ['firstStartedAt', 'lastStartedAt']) {
    if (record[field] == null) delete record[field];
    else record[field] = new Date(record[field]);
  }
  return record;
}

export function analyzeLogSteps(events) {
  const driver = currentDriver();
  if (!driver) return log.analyzeLogSteps(events);
  if (driver.fullScan) {
    const originals = [];
    return stepStates(
      decide({ steps: stepRows(events, originals) }),
      originals
    );
  }
  // Both delivery call sites only consult open steps. Keep history in
  // physical order, and check the actual immutable events, not their IDs:
  // a run-ahead repair can replace an event at the very same slot.
  const last = driver.stepView;
  const extendsView =
    last &&
    last.events.length <= events.length &&
    last.events.every((e, i) => e === events[i]);
  if (extendsView && last.events.length === events.length) return last.open;
  const originals = extendsView ? last.originals : [];
  const after = extendsView ? originals.length : null;
  const rows = stepRows(
    extendsView ? events.slice(last.events.length) : events,
    originals
  );
  const open =
    extendsView && rows.length === 0
      ? last.open
      : stepStates(decide({ openSteps: { after, rows } }), originals);
  driver.stepView = { events: events.slice(), originals, open };
  return open;
}

function stepStates(states, originals) {
  return states.map(({ creation, ...state }) => {
    const event = originals[creation];
    return {
      ...timestamps(state),
      correlationId: event.correlationId,
      stepName: event.eventData.stepName,
      createdEventId: event.eventId,
      ...(event.eventType === 'step_created' && {
        createdAt: new Date(event.createdAt),
      }),
    };
  });
}

export function passesResendGate(params) {
  if (!currentDriver()) return rules.passesResendGate(params);
  return decide({
    gate: { deliveryCount: params.deliveryCount, recovery: !!params.recovery },
  });
}

export function stepsToReenqueue(params) {
  if (!currentDriver()) return rules.stepsToReenqueue(params);
  const { events, deliveryCount, recovery, nowMs, exclude } = params;
  const { resend, tooOld } = decide({
    resend: {
      rows: stepRows(events),
      deliveryCount,
      recovery: !!recovery,
      now: BigInt(nowMs),
    },
  });
  // Coalesced calls share the SDK's invocation-local ledger.
  const fresh = (id) => !exclude?.has(id);
  return { resend: resend.filter(fresh), tooOld: tooOld.filter(fresh) };
}

export function stepDispatchMessage(params) {
  const driver = currentDriver();
  if (!driver) return messages.stepDispatchMessage(params);
  const { run, step, traceCarrier, delaySeconds, hookResumeTiming } = params;
  const { correlationId: stepId, stepName, stepCreatedEventId, input } = step;
  const plan = decide({
    dispatch: {
      id: stepId,
      name: stepName,
      createdAt: ms(step.stepCreatedAt),
      inputBytes: input instanceof Uint8Array ? input.byteLength : null,
      attempt: step.stepAttempt,
      resent: !!step.resent,
      delaySeconds,
      maxRetries:
        getStepFunction(stepName)?.maxRetries ?? DEFAULT_STEP_MAX_RETRIES,
    },
  });
  driver.stats.stepMessages++;
  return {
    message: {
      runId: run.runId,
      stepId,
      stepName,
      traceCarrier,
      requestedAt: new Date(),
      runContext: runDispatchContext(run),
      ...(stepCreatedEventId && { stepCreatedEventId }),
      ...(plan.stepCreatedAt != null && { stepCreatedAt: plan.stepCreatedAt }),
      ...(plan.carryInput && { stepInput: { input } }),
      ...(plan.stepAttempt != null && { stepAttempt: plan.stepAttempt }),
      ...(plan.stepResent && { stepResent: true }),
      ...(hookResumeTiming && { hookResumeTiming }),
    },
    opts: {
      idempotencyKey: plan.idempotencyKey,
      retentionSeconds: plan.retentionSeconds,
      ...(plan.delaySeconds != null && { delaySeconds: plan.delaySeconds }),
    },
  };
}

export function stepMessageRetentionSeconds(max) {
  return currentDriver()
    ? decide({ retention: max })
    : retention.stepMessageRetentionSeconds(max);
}
export function retryOutlivesMessage(params) {
  if (!currentDriver()) return retention.retryOutlivesMessage(params);
  return decide({
    expired: {
      createdAt: ms(params.messageCreatedAt),
      retention: params.retentionSeconds,
      retryAt: BigInt(params.retryAtMs),
    },
  });
}

export function stepDeliveryNeedsLogRead(params) {
  const driver = currentDriver();
  if (!driver) return steps.stepDeliveryNeedsLogRead(params);
  driver.initial = timestamps(
    decide({ initial: { ...params, stepResent: !!params.stepResent } })
  );
  return driver.initial.action === 'read';
}
export function firstDeliveryDecision(attempt) {
  const driver = currentDriver();
  if (!driver) return steps.firstDeliveryDecision(attempt);
  assert.equal(driver.initial.action, 'run');
  driver.stats.stepDecisions++;
  return driver.initial;
}
export function decideStepDelivery(params) {
  const driver = currentDriver();
  if (!driver) return steps.decideStepDelivery(params);
  driver.stats.stepDecisions++;
  const originals = [];
  const decision = timestamps(
    decide({
      delivery: {
        rows: stepRows(params.events, originals, true),
        id: params.stepId,
        maxRetries: params.maxRetries,
        now: BigInt(params.nowMs),
      },
    })
  );
  if (decision.lostLock !== undefined) {
    const { correlationId, eventData } = originals[decision.lostLock];
    const key =
      eventData.key ??
      params.events.find(
        (e) =>
          e.eventType === 'lock_created' && e.correlationId === correlationId
      )?.eventData.key ??
      '';
    decision.lock = {
      key,
      fencingToken: eventData.fencingToken,
      leaseExpiresAt: new Date(eventData.leaseExpiresAt),
    };
    delete decision.lostLock;
    delete decision.lastStartedAt;
  }
  return decision;
}
export function stepDeliveryStalled(params) {
  if (!currentDriver()) return steps.stepDeliveryStalled(params);
  return decide({
    stalled: {
      rows: stepRows(params.events),
      id: params.stepId,
      window: params.windowMs ?? steps.STEP_DELIVERY_STALL_WINDOW_MS,
      now: BigInt(params.nowMs),
    },
  });
}

const waitRow = (wait) => ({
  id: wait.correlationId,
  creator: rules.waitCreatorMessageId(wait.event),
  due: BigInt(
    Number.isFinite(wait.resumeAtMs) ? wait.resumeAtMs : Number.MAX_SAFE_INTEGER
  ),
});

export function ownedWaitChains(params) {
  const driver = currentDriver();
  if (!driver) return rules.ownedWaitChains(params);
  const { events, messageId, completedWaits, timerFor, redelivery } = params;
  const waits = events
    .filter((e) =>
      ['wait_created', 'lock_created', 'rate_created'].includes(e.eventType)
    )
    .map((e) => ({
      id: e.correlationId,
      creator: rules.waitCreatorMessageId(e),
      due: ms(
        e.eventData.resumeAt ??
          e.eventData.acquireAt ??
          e.eventData.retryAt ??
          0
      ),
    }));
  if (!driver.allDecisions && !waits.length) return new Set();
  const indices = decide({
    owners: {
      waits,
      message: messageId,
      completed: [...completedWaits],
      timerFor,
      redelivery,
    },
  });
  return new Set(indices.map((i) => waits[i].id));
}
export function schedulesWaitTimer(params) {
  if (!currentDriver()) return rules.schedulesWaitTimer(params);
  // For this caller the opaque set contains eligible wait IDs, so there is
  // no per-wait crossing back into Rust to test membership in a chain.
  return !params.wait || params.ownedChains.has(params.correlationId);
}
export function waitTimersToArm(waits, message, timerFor) {
  const driver = currentDriver();
  if (!driver) return rules.waitTimersToArm(waits, message, timerFor);
  if (!driver.allDecisions && !waits.length) return [];
  return decide({ arm: { waits: waits.map(waitRow), message, timerFor } }).map(
    (i) => waits[i]
  );
}
export function chainTimersBeforeCompletion(params) {
  if (!currentDriver()) return rules.chainTimersBeforeCompletion(params);
  const { openWaits, completing } = params;
  return decide({
    before: { waits: openWaits.map(waitRow), completing: [...completing] },
  }).map((i) => openWaits[i]);
}

// An intermediate hop arrives without workflow replay, and uses the same
// deadline grid as the delivery that originally created the wait.
export function waitTimerMessage(params) {
  if (!currentDriver()) return timers.waitTimerMessage(params);
  return planHop(params, false, false, false);
}
function planHop(params, rearm, nearDue, mayHoldCoalesced) {
  const { correlationId, resumeAtMs, nowMs, afterHopAtMs, attempt } = params;
  const plan = decide({
    timer: {
      id: correlationId,
      due: BigInt(resumeAtMs),
      now: BigInt(nowMs),
      maxSeconds: getWaitContinuationMaxDelaySeconds(),
      afterHop: afterHopAtMs == null ? null : BigInt(afterHopAtMs),
      attempt: attempt ?? 0,
      rearm,
      nearDue,
      mayHoldCoalesced,
      ...(params.kind === 'rate' && {
        rateWindowMs: getOrchestratorRateWaitMs(),
      }),
    },
  });
  currentDriver().stats.timerMessages++;
  return {
    ...plan,
    waitContinuation: {
      correlationId,
      attempt: plan.attempt,
      ...(plan.intermediate && { resumeAtMs, hopAtMs: plan.hopAtMs }),
    },
  };
}

export function createWaitTimerSender(params) {
  if (!currentDriver()) return timers.createWaitTimerSender(params);
  const {
    waitContinuation,
    mayHoldCoalescedTimer,
    queue,
    claimed = new Set(),
  } = params;
  // A renewed rate reservation needs a timer for its new deadline,
  // even when this delivery already sent one for the previous slot.
  function release(id) {
    decide({ release: id });
    claimed.delete(id);
  }
  async function deliver(wait, options) {
    if (!Number.isFinite(wait.resumeAtMs)) return;
    const id = wait.correlationId;
    const rearm = waitContinuation?.correlationId === id;
    try {
      const hop = planHop(
        {
          ...wait,
          nowMs: Date.now(),
          attempt: rearm ? waitContinuation.attempt : 0,
        },
        rearm,
        !!options?.nearDue,
        mayHoldCoalescedTimer
      );
      const send = () =>
        queue(hop.waitContinuation, hop.delaySeconds, hop.idempotencyKey);
      if (hop.nearDue)
        await timers.sendNearDueTimerOnce(hop.idempotencyKey, send);
      else await send();
      params.onSent?.(wait, hop);
    } catch (error) {
      release(id);
      throw error;
    }
  }
  return {
    claimed: (id) => claimed.has(id),
    release,
    async send(wait, options) {
      decide({ reserve: [wait.correlationId] });
      claimed.add(wait.correlationId);
      await deliver(wait, options);
    },
    async sendAll(waits, options) {
      if (!waits.length) return;
      const indices = decide({ reserve: waits.map((w) => w.correlationId) });
      for (const i of indices) claimed.add(waits[i].correlationId);
      await runBounded(
        indices.map((i) => () => deliver(waits[i], options)),
        WAIT_TIMER_SEND_CONCURRENCY
      );
    },
  };
}
