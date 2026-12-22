// Only loaded by the experiment's isolated spec 9 import hook. All scheduling
// decisions inside the scoped handler come from Rust, including cold resumes.
import assert from 'node:assert/strict';
import { active, currentDriver } from './live-context.mjs';
import { WorkflowSuspension } from '../../packages/core/dist/global.js';
import { ReplayPayloadCache as ReferenceCache } from '../../packages/core/dist/replay-payload-cache.js';
import { readDynamicWorkflowMetadata } from '../../packages/core/dist/runtime/dynamic-workflow.js';
import {
  bindStateContext,
  StateContext,
} from '../../packages/core/dist/serialization/state-refs.js';
import {
  dehydrateWorkflowReturnValue,
  getWorkflowRevivers,
  prepareReplayPayload,
} from '../../packages/core/dist/serialization.js';
import { lockSpecVersionMessage } from '../../packages/core/dist/workflow/lock-call.js';
import { rateLimitSpecVersionMessage } from '../../packages/core/dist/workflow/rate-limit-call.js';
import { replayWorkflow as reference } from '../../packages/core/dist/workflow.js';
import { FatalError } from '../../packages/errors/dist/index.js';
import { eventIdToSlot } from '../../packages/world/dist/index.js';
import { nodeGuest, quickGuest } from './guest.mjs';
import { transfer } from './handles.mjs';
import { LivePayloads } from './live-payload.mjs';
import { deliveryCodec } from './live-serialization.mjs';
import { stateGuest } from './live-state.mjs';
import {
  bundleInput,
  prepareEvents,
  prepareHistory,
  tokenGenerator,
} from './production.mjs';
import { sdkValues } from './sdk-values.mjs';

const values = sdkValues();
const versionMessages = {
  10: rateLimitSpecVersionMessage,
  11: lockSpecVersionMessage,
};

export {
  compileDynamicWorkflowBundle,
  compileWorkflowBundle,
  resumeWorkflow,
} from '../../packages/core/dist/workflow.js';

export { currentDriver };

// Rust's prepareHistory/prepareEvents consume the actual frame bytes, not
// the SDK cache's event-keyed promises. Keep the per-run state and lazy
// reads, but don't also decrypt and inflate a second copy of each event.
class OnDemandCache extends ReferenceCache {
  prepareEvent() {}
  async prewarm() {}
}

export function ReplayPayloadCache(key) {
  const driver = currentDriver();
  if (!driver) return new ReferenceCache(key);
  const profile = driver.stats.profile;
  if (!profile) return new OnDemandCache(key);
  return new OnDemandCache(key, (value, resolved) => {
    profile.prewarmCount++;
    return prepareReplayPayload(value, resolved);
  });
}

export function simulatorHandler(handler, driver) {
  return (request) => {
    // A delivery owns its guests, even when a competing delivery of the same
    // run supersedes it. Dropping a suspension must also free a parked VM.
    const guests = new Set();
    const sessions = [];
    let closed = false;
    function create() {
      if (closed) throw Error('closed simulator delivery');
      const session = driver.create();
      sessions.push(session);
      return session;
    }
    // The dispatch engine's timer claims belong to this queue invocation,
    // not the whole scenario or a guest that can restart during delivery.
    const scope = { driver: driver && { ...driver, create }, guests };
    return active.run(scope, async () => {
      try {
        return await handler(request);
      } finally {
        closed = true;
        try {
          for (const guest of guests) guest.dispose();
        } finally {
          for (const session of sessions) session.close?.();
        }
      }
    });
  };
}

async function drive(engine, guest, payloads, tag, message) {
  let frame = engine.advance(
    Buffer.concat([Buffer.from(tag), transfer.encode(message)])
  );
  while (frame[0] === 71) {
    const body = frame.subarray(1);
    let reply = payloads ? payloads.reply(guest, body) : guest.runBinary(body);
    if (reply instanceof Promise) reply = await reply;
    frame = engine.advance(Buffer.concat([Buffer.from('LG'), reply]));
  }
  if (frame[0] === 69) throw Error(frame.subarray(1).toString());
  assert.equal(frame[0], 68, 'expected simulator decision');
  const value = transfer.decode(frame.subarray(1));
  return payloads ? payloads.decision(value) : value;
}

function restoreHook(item, observed, serializationGlobal) {
  if (item.tokenRetentionUntil !== undefined)
    item.tokenRetentionUntil = new Date(item.tokenRetentionUntil);
  if (item.observed) observed.add(item.correlationId);
  if (item.metadata?.$workflow === 'null') item.metadata = null;
  if (item.metadata)
    item.metadata = values.restore(item.metadata, () =>
      getWorkflowRevivers(serializationGlobal)
    );
  if (item.abortRequested)
    item.abortReason =
      item.abortReason?.$workflow === 'null'
        ? null
        : values.restore(item.abortReason);
}

function suspension(items, serializationGlobal) {
  const queue = new Map();
  const observed = new Set();
  for (const item of items) {
    if (item.type === 'rate') item.expiresAt = new Date(item.expiresAt);
    if (item.type === 'wait') item.resumeAt = new Date(item.resumeAt);
    if (item.type === 'hook') restoreHook(item, observed, serializationGlobal);
    if (item.type === 'attribute' && !item.allowReservedAttributes)
      delete item.allowReservedAttributes;
    queue.set(item.correlationId, item);
  }
  const result = new WorkflowSuspension(queue, serializationGlobal);
  result.observedHookIds = observed;
  return result;
}

// Only rehydrate the changed suffix. A mark can pull an event ahead of the
// first changed slot, so expand the cut backwards before ordering either view.
async function repairViews(run, key, known, next, rebase, codec, state) {
  const physical = (a, b) =>
    eventIdToSlot(a.eventId) - eventIdToSlot(b.eventId);
  const before = known.toSorted(physical);
  const after = next.toSorted(physical);
  const aliases = Array.from(rebase.aliases, ([a, b]) => [
    eventIdToSlot(a),
    eventIdToSlot(b),
  ]);
  let cut = 0;
  while (cut < before.length && before[cut] === after[cut]) cut++;
  for (const [from] of aliases) cut = Math.min(cut, from - 1);
  for (let i = Math.max(before.length, after.length) - 1; i >= cut; i--) {
    cut = Math.min(
      cut,
      before[i]?.consumedThrough ?? cut,
      after[i]?.consumedThrough ?? cut
    );
  }
  const changed = after.slice(cut);
  const admitted = [];
  for (const e of changed) {
    if (
      (e.eventType === 'noop' || e.eventType.startsWith('hook_')) &&
      rebase.admitBelow(e)
    )
      admitted.push(eventIdToSlot(e.eventId));
  }
  return {
    after: cut,
    aliases,
    admitted,
    previous: await prepareEvents(run, before.slice(cut), key, codec, state),
    corrected: await prepareEvents(run, changed, key, codec, state),
  };
}

export async function replayWorkflow(options) {
  const { driver, guests } = active.getStore();
  if (!driver) return reference(options);
  const { workflowRun, workflowCode, events, encryptionKey } = options;
  // The SDK resolves and validates stored source before invoking replay.
  // Only static runs must use the deployment's original script.
  if (!readDynamicWorkflowMetadata(workflowRun.executionContext))
    assert.equal(workflowCode, driver.code, 'unexpected simulator bundle');
  assert.equal(workflowRun.status, 'running');
  // World Sim deliberately runs both guests against a Node-stamped log.
  // A real workbench run must execute on the VM selected at admission.
  assert.equal(
    workflowRun.executionContext.workflowVm,
    driver.workbench ? driver.guest : 'node'
  );
  // The SDK marks step inputs from a state-aware replay. The bridge returns
  // host-realm values, but the state binding must be local to this replay.
  const serializationGlobal = Object.create(globalThis);
  options.replayPayloadCache.stateContext = new StateContext();
  bindStateContext(
    serializationGlobal,
    options.replayPayloadCache.stateContext
  );
  // The SDK passes consumption order. Give the Rust reader the actual
  // slots, including any marked speculative events, to validate and order.
  let known = events.slice();
  const physical = known
    .slice()
    .sort((a, b) => eventIdToSlot(a.eventId) - eventIdToSlot(b.eventId));
  const codec = deliveryCodec(driver);
  const engine = driver.create();
  const payloads = driver.inlinePayloads ? null : new LivePayloads(engine);
  if (codec) codec.payloads = payloads;
  const { history, argument, metadata } = await prepareHistory(
    workflowRun,
    physical,
    physical.length,
    encryptionKey,
    codec,
    options.startHook
  );
  const input = bundleInput(history, argument, metadata);
  const factory = driver.guest === 'quickjs' ? quickGuest : nodeGuest;
  const createGuest = driver.wrapGuest?.(factory) ?? factory;
  const runtime = driver.external
    ? await driver.external.open(input)
    : await createGuest(
        input,
        driver.program ??
          driver.programFor(
            options.compiledWorkflowScripts.bundleScript,
            driver.guest,
            workflowCode,
            workflowRun.workflowName
          ),
        () => driver.stats.workflowErrors++,
        tokenGenerator(history)
      );
  const guest = stateGuest(
    runtime,
    argument,
    options.replayPayloadCache.stateContext
  );
  guests.add(guest);
  assert.equal(guest.engine, driver.external?.name ?? driver.guest);
  if (driver.workbench) driver.stats.engine = guest.engine;
  function release() {
    if (codec?.payloads === payloads) codec.payloads = null;
    if (guests.delete(guest)) guest.dispose();
  }
  guest.observe(history.events);
  payloads?.events(history.events);
  const stats = driver.stats;
  const state = { replay: options.replayPayloadCache.stateContext };
  function cold() {
    stats.restarts++;
    release();
    return { type: 'replay' };
  }
  const session = {
    workflowRun,
    argumentCount: argument.length,
    async resume(next, rebase) {
      // An alias is a simultaneous rename, never a chain. Let Rust match
      // the two physical views and return only newly visible activations.
      if (rebase) {
        const repair = await repairViews(
          workflowRun,
          encryptionKey,
          known,
          next,
          rebase,
          codec,
          state
        );
        guest.observe(repair.corrected);
        payloads?.events(repair.previous);
        payloads?.events(repair.corrected);
        const decision = await drive(engine, guest, payloads, 'LR', [
          2,
          BigInt(Date.now()),
          repair,
        ]);
        if (decision === 'Replay') return cold();
        known = next.slice();
        stats.rebases++;
        stats.resumes++;
        return resolve(decision);
      }
      const tail = next.slice(known.length);
      if (
        !tail.length ||
        known.some((e, i) => e !== next[i]) ||
        tail.some(
          (e) =>
            e.consumedThrough !== undefined && e.consumedThrough < known.length
        )
      ) {
        return cold();
      }
      const after = known.length;
      known = next.slice();
      tail.sort((a, b) => eventIdToSlot(a.eventId) - eventIdToSlot(b.eventId));
      const rows = await prepareEvents(
        workflowRun,
        tail,
        encryptionKey,
        codec,
        state
      );
      guest.observe(rows);
      payloads?.events(rows);
      stats.resumes++;
      return resolve(
        await drive(engine, guest, payloads, 'LA', [
          2,
          BigInt(Date.now()),
          after,
          rows,
        ])
      );
    },
  };
  async function resolve(decision) {
    if ('RequiresSpec' in decision) {
      release();
      stats.resourceRefusals++;
      const message = versionMessages[decision.RequiresSpec];
      throw new FatalError(message(workflowRun.specVersion));
    }
    if ('Complete' in decision) {
      const { output: value, drain } = decision.Complete;
      const result = value?.$workflow === 'null' ? null : value;
      release();
      const fallback = () =>
        dehydrateWorkflowReturnValue(
          result,
          workflowRun.runId,
          encryptionKey,
          globalThis,
          false,
          true
        );
      const output = await (codec
        ? codec.write(result, false, true, encryptionKey, fallback, true)
        : fallback());
      if (drain.length)
        await options.drainPendingQueue(
          suspension(drain, serializationGlobal),
          workflowRun
        );
      stats.completions++;
      return { type: 'completed', output, resultType: typeof result };
    }
    stats.suspensions++;
    return {
      type: 'suspended',
      suspension: suspension(decision.Suspend, serializationGlobal),
      session,
    };
  }
  stats.starts++;
  return resolve(
    await drive(engine, guest, payloads, 'LS', [2, BigInt(Date.now()), history])
  );
}
