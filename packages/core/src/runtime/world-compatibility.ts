import { WorkflowRuntimeError } from '@workflow/errors';
import type { World } from '@workflow/world';
import {
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_MAX_SUPPORTED,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_SLOT_IDENTITY,
} from '@workflow/world';

/**
 * Rejects a World this runtime cannot speak to.
 *
 * The accepted range is
 * `[SPEC_VERSION_SUPPORTS_SLOT_IDENTITY, SPEC_VERSION_MAX_SUPPORTED]`. Below
 * the floor means an old World package paired with a new runtime, which cannot
 * serve the protocol this runtime speaks. A World that does not number events
 * by position allocates ids the runtime cannot read positions out of. Above the
 * ceiling means a World built against a newer spec than this runtime knows how
 * to read.
 *
 * The floor is deliberately the slot-identity version rather than
 * `SPEC_VERSION_CURRENT`, which now sits one above it at the sealed log. Two
 * reasons, and both are about the window a spec bump is staged over:
 *
 * - `WORKFLOW_SPEC_VERSION=6` puts a deployment back on slot identity, so its
 *   World declares the lower version. Flooring at the version we stamp by
 *   default would make that setting reject the very World it selects,
 *   turning a rollback into a startup failure.
 * - A World package one version behind the runtime it ships alongside is the
 *   normal state mid-bump, and it can still serve the protocol: slot identity
 *   is what the runtime actually requires, and sealed logs are a capability on
 *   top of it that only the backend implements.
 *
 * The range narrows again once `WORKFLOW_SPEC_VERSION` stops accepting
 * versions below the sealed log, exactly as slot identity's own floor did.
 */
export function assertWorldSupportsRuntimeProtocol(
  world: Pick<World, 'specVersion'>
): void {
  const declared = world.specVersion;
  if (
    declared !== undefined &&
    declared !== null &&
    declared >= SPEC_VERSION_SUPPORTS_SLOT_IDENTITY &&
    declared <= SPEC_VERSION_MAX_SUPPORTED
  ) {
    return;
  }

  const supportedVersion = declared ?? 'none';
  throw new WorkflowRuntimeError(
    `This Workflow runtime supports Worlds with spec version ${SPEC_VERSION_SUPPORTS_SLOT_IDENTITY} ` +
      `through ${SPEC_VERSION_MAX_SUPPORTED}, ` +
      `but the configured World declares spec version ${supportedVersion}. ` +
      'Install a World package version compatible with the current Workflow runtime.'
  );
}

/**
 * Rejects a World that does not declare the in-band writer fence
 * (`WorldCapabilities.inBandFence`).
 *
 * On a single-orchestrator run (spec >= 9) the fence is what keeps the run to
 * one writer when two orchestrator deliveries overlap: the spec 9
 * orchestrator takes its in-band count from the `snapshot` of a log load and
 * sends it on every in-band write, and it has no unfenced mode. Against a
 * World without the fence two overlapping deliveries could both write
 * decisions into the log, so the runtime refuses the World instead of
 * running unprotected. Runs of spec 8 and below have their own orchestrator
 * (`./spec8/`), which needs no fence: a World that declares spec 8 creates
 * spec 8 runs and is not checked.
 *
 * Checked where a spec 9 run is created (`start()`) and where its
 * orchestrator delivery begins writing (the `InBandWriter`), so a
 * misconfigured World fails the first `start()` and never writes an unfenced
 * decision. Reads (streams, run and hook lookups) do not need the fence and
 * are not checked.
 */
export function assertWorldSupportsInBandFence(
  world: Pick<World, 'capabilities'>
): void {
  if (world.capabilities?.inBandFence === true) return;
  throw new WorkflowRuntimeError(
    `Spec version ${SPEC_VERSION_SINGLE_ORCHESTRATOR} runs require the in-band ` +
      'writer fence (`capabilities.inBandFence`), which the configured World ' +
      'does not declare. ' +
      'A World that has not implemented the fence should declare ' +
      '`specVersion: mintedSpecVersion()`, which creates spec 8 runs. Once it ' +
      'returns `snapshot: { seq, seqInBand }` from `events.list` and refuses a ' +
      'stale in-band write with `InBandSupersededError` (412), it can declare ' +
      '`capabilities.inBandFence: true` and ' +
      '`specVersion: mintedSpecVersion(process.env, { inBandFence: true })`, ' +
      'which creates spec 9 runs by default (`WORKFLOW_SPEC_VERSION=8` opts out), ' +
      'or spec 10 runs once it also declares `capabilities.rateLimits` and passes `rateLimits: true`. ' +
      'See "Building a World" in the Workflow docs.'
  );
}

/**
 * Rejects a World that does not reserve rate limit slots
 * (`WorldCapabilities.rateLimits`) for a run at spec
 * `SPEC_VERSION_RATE_LIMITS` or later. Such a run may write rate events, and
 * only a World that decides them may hold one.
 */
export function assertWorldSupportsRateLimits(
  world: Pick<World, 'capabilities'>
): void {
  if (world.capabilities?.rateLimits === true) return;
  throw new WorkflowRuntimeError(
    `Spec version ${SPEC_VERSION_RATE_LIMITS} runs require a World that reserves ` +
      'rate limit slots (`capabilities.rateLimits`), which the configured World ' +
      'does not declare. A World that has not implemented them should declare ' +
      '`specVersion: mintedSpecVersion(process.env, { inBandFence: true })`, ' +
      `which never creates spec ${SPEC_VERSION_RATE_LIMITS} runs. ` +
      'See "Building a World" in the Workflow docs.'
  );
}

/**
 * Rejects a World that does not keep concurrency locks
 * (`WorldCapabilities.locks`) for a run at spec `SPEC_VERSION_LOCKS` or
 * later. Such a run may write lock events, and only a World that decides them
 * may hold one.
 */
export function assertWorldSupportsLocks(
  world: Pick<World, 'capabilities'>
): void {
  if (world.capabilities?.locks === true) return;
  throw new WorkflowRuntimeError(
    `Spec version ${SPEC_VERSION_LOCKS} runs require a World that keeps ` +
      'concurrency locks (`capabilities.locks`), which the configured World ' +
      'does not declare. A World that has not implemented them should not pass ' +
      '`locks: true` to `mintedSpecVersion`, which then never creates spec ' +
      `${SPEC_VERSION_LOCKS} runs. See "Building a World" in the Workflow docs.`
  );
}
