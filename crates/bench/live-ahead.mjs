// Only the delivery's imports are redirected. The reference runs these
// functions directly from the SDK in the same process.
import * as observation from '../../packages/core/dist/runtime/out-of-band-observation.js';
import * as ahead from '../../packages/core/dist/runtime/spec9/run-ahead.js';
import * as placement from '../../packages/core/dist/runtime/spec9/speculative-placement.js';
import { eventIdToSlot } from '../../packages/world/dist/index.js';
import { decide } from './live-dispatch.mjs';
import { currentDriver } from './live-workflow.mjs';

export {
  disableRunAheadFor,
  disableRunAheadLiveOrderFor,
  isRunAheadDisabledFor,
  isRunAheadLiveOrderDisabledFor,
  RunAheadStopError,
} from '../../packages/core/dist/runtime/spec9/run-ahead.js';

const key = (event) =>
  event && { eventType: event.eventType, correlationId: event.correlationId };

export function observeOutOfBandWriters(input) {
  const driver = currentDriver();
  if (!driver) return observation.observeOutOfBandWriters(input);
  const hooks = [];
  let external = 0;
  for (const item of input.items) {
    const id = item.correlationId;
    if (item.type === 'step' && !input.selfExecutedStepIds.has(id)) external++;
    if (item.type === 'hook')
      hooks.push({
        id,
        system: !!item.isSystem,
        abort: observation.isAlwaysObservedHook(item),
        observed: input.observedHookIds?.has(id),
        disposed: !!item.disposed,
      });
  }
  driver.stats.boundaries++;
  return decide({
    boundary: {
      hooks,
      external,
      waitDue: input.waitDue,
      marked: !!input.speculativeDecisions,
    },
  });
}

export function runAheadContextFor(input) {
  if (!currentDriver()) return ahead.runAheadContextFor(input);
  return {
    sensitiveHookIds: new Set(input.observation.sensitive),
    selfStepIds: input.selfStepIds,
  };
}

export function runAheadHazard(event, context, isOwn) {
  if (!currentDriver()) return ahead.runAheadHazard(event, context, isOwn);
  const { correlationId: id, eventType } = event;
  const reason = decide({
    hazard: {
      key: key(event),
      own: isOwn(event),
      sensitive: id !== undefined && context.sensitiveHookIds.has(id),
      selfStep: id !== undefined && context.selfStepIds.has(id),
    },
  });
  switch (reason) {
    case 'hook':
      return `${eventType} for a hook the workflow may be waiting on`;
    case 'step':
      return `${eventType} of a step this delivery does not run`;
    case 'wait':
      return 'wait_completed written by another writer';
  }
}

export function admitBelowSpeculation(event, sensitiveHookIds) {
  if (!currentDriver())
    return ahead.admitBelowSpeculation(event, sensitiveHookIds);
  return decide({
    admit: {
      key: key(event),
      sensitive: sensitiveHookIds.has(event.correlationId),
    },
  });
}

export function speculativeSlotFor(input) {
  const driver = currentDriver();
  if (!driver) return placement.speculativeSlotFor(input);
  driver.stats.placements++;
  return decide({
    placement: {
      predicted: input.predicted,
      held: input.heldMaxSlot ?? 0,
      unconfirmed: [...input.unconfirmedSlots],
    },
  });
}

export function foldReadEvents(events, speculativeAt) {
  const driver = currentDriver();
  if (!driver) return placement.foldReadEvents(events, speculativeAt);
  const pending = events.map((e) => speculativeAt(e.eventId));
  // No candidates for an echo or displacement. If any slot overlaps, Rust
  // must see the entire read to decide how far the cursor can advance.
  if (!driver.allDecisions && pending.every((e) => e === undefined))
    return { fold: events.slice(), complete: true, displaced: false };
  const result = decide({
    fold: events.map((e, i) => [key(e), key(pending[i])]),
  });
  if (result.displaced) driver.stats.displacements++;
  return { ...result, fold: result.fold.map((i) => events[i]) };
}

export function displacesSpeculation(event, speculativeAt) {
  if (!currentDriver())
    return placement.displacesSpeculation(event, speculativeAt);
  return foldReadEvents([event], speculativeAt).displaced;
}

export function settledOutcomeFold(input) {
  if (!currentDriver()) return placement.settledOutcomeFold(input);
  return decide({ outcome: input });
}

export function committedBelowPrediction(aliases) {
  const driver = currentDriver();
  if (!driver) return placement.committedBelowPrediction(aliases);
  driver.stats.repairs++;
  return decide({
    movedDown: Array.from(aliases, ([a, b]) => [
      eventIdToSlot(a),
      eventIdToSlot(b),
    ]),
  });
}
