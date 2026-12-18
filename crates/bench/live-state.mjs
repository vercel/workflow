// State records are part of the storage codec, not scheduler operations.
// The SDK context owns JS object identity; Rust transports the records.
import { types } from 'node:util';
import {
  isFrozenState,
  StateContext,
  StateSourceRef,
  stateSourceId,
} from '../../packages/core/dist/serialization/state-refs.js';
import { slotToEventId } from '../../packages/world/dist/index.js';
import { transfer } from './handles.mjs';
import { sdkValues } from './sdk-values.mjs';

const values = sdkValues({ sourceRef: StateSourceRef });
const isState = (value) =>
  value?.$workflow === 'extension' && value.type === 'js.StateRefV1';

function mapArgs(input, map) {
  if (Array.isArray(input)) return input.map(map);
  if (input?.type !== 'js.Method') return input;
  return { ...input, data: { ...input.data, args: input.data.args.map(map) } };
}

export function needsState(input) {
  const list = Array.isArray(input) ? input : input?.data?.args;
  return list?.some(isState);
}

// Step inputs are not part of a run's version history. Only an already
// committed reference is stable; a fresh snapshot compares by value.
export function replayInput(input, prior, argument, replay) {
  if (!needsState(input)) return input;
  let readers;
  return mapArgs(input, (value) => {
    if (!isState(value) || value.data.kind === 'ref') return value;
    if (value.data.kind === 'full')
      return values.tag('Frozen', value.data.value);
    // The SDK can also have stored a guest-derived input as a patch.
    // Reconstruct it in isolation: reading a future slot while preparing
    // replay must not make its versions or hook strings available to writes.
    readers ??= stateReaders(
      replay ? replay.forStep() : inputBase(prior, argument),
      true
    );
    return values.tag(
      'Frozen',
      values.project(values.restore(value, () => readers))
    );
  });
}

function inputBase(prior, argument) {
  const context = new StateContext();
  context.addSource(stateSourceId('run-input'), argument);
  const readers = stateReaders(context, false);
  for (const event of prior) {
    if (event.eventType === 'hook_received')
      context.addSource(stateSourceId(event), event.eventData.payload);
    if (event.eventType === 'step_completed' && isState(event.eventData.result))
      values.restore(event.eventData.result, () => readers);
  }
  return context;
}

export function storeInput(input, context) {
  const list = Array.isArray(input) ? input : input?.data?.args;
  if (!list?.some((value) => value?.type === 'js.Frozen')) return input;
  context.beginWrite();
  return mapArgs(input, (value) => {
    if (value?.$workflow !== 'extension' || value.type !== 'js.Frozen')
      return value;
    const frozen = values.freeze(values.restore(value.data));
    const record = context.reduceInput(frozen);
    if (!record) throw Error('Invalid frozen step input');
    return values.tag('StateRefV1', structuredClone(values.project(record)));
  });
}

export function storeOutput(value, context) {
  if (!context?.writesRecords || types.isProxy(value) || !isFrozenState(value))
    return;
  context.beginWrite();
  const record = context.reduce(value);
  if (!record) return;
  // Only the newly written record crosses the binding. Its carried fields
  // may still be frozen, even after the SDK made the top-level copy.
  return values.tag('StateRefV1', structuredClone(values.project(record)));
}

export function stateReaders(context, input) {
  return {
    StateRefV1: input ? context.reviveInput : context.revive,
    StateSrcV1: context.reviveSourceRef,
  };
}

// Attach one context to one replay, including all its retained resumes.
// A speculative suffix can be replaced. Only a Rust activation, never
// scanning a proposed suffix, makes its versions and source strings visible.
export function stateGuest(guest, argument, context = new StateContext()) {
  context.addSource(stateSourceId('run-input'), argument);
  const readers = stateReaders(context, false);
  let active = false;
  function observe(events) {
    active ||= events.some(
      (e) =>
        e.eventType === 'hook_received' ||
        (e.eventType === 'step_completed' && isState(e.eventData.result))
    );
  }
  function deliverState(data) {
    // Apply the committed record on the host, but send only the change
    // to the guest. Its prior objects retain their identity.
    const record = values.restore(data, () => readers);
    if (record.kind === 'patch')
      record.ops = context.resolveSourceRefs(record.ops);
    const restored = context.revive(record);
    return record.kind === 'source'
      ? values.project(restored)
      : values.tag('StateValue', values.project(record));
  }

  function deliver(frame) {
    const { turn, hook_slot: slot } = frame.Activate;
    for (const job of turn.jobs) {
      if (slot !== undefined) {
        context.addSource(
          stateSourceId({
            eventType: 'hook_received',
            eventId: slotToEventId(slot),
          }),
          job.value
        );
      } else if (isState(job.value)) {
        job.value = deliverState(job.value.data);
        return true;
      }
    }
    return false;
  }
  return {
    ...guest,
    observe,
    ...(guest.runValue && {
      runValue(frame) {
        deliver(frame);
        return guest.runValue(frame);
      },
    }),
    runBinary(bytes) {
      if (!active) return guest.runBinary(bytes);
      const frame = transfer.decode(bytes);
      return guest.runBinary(deliver(frame) ? transfer.encode(frame) : bytes);
    },
  };
}
