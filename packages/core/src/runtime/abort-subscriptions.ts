import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  StreamError,
  StreamExpiredError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  type Event,
  isTerminalWorkflowRunStatus,
  type World,
} from '@workflow/world';
import { runtimeLogger } from '../logger.js';
import { publishLocalAbort } from '../serialization/abort-local.js';
import { frameAbortStreamPayload } from '../serialization/abort-stream.js';
import {
  type EncryptionKeyParam,
  resolveEncryptionKey,
} from '../serialization/encryption.js';
import { peekFormatPrefix } from '../serialization/format.js';
import { hydrateStepArguments } from '../serialization.js';
import { isEncryptedData } from '../serialization-format.js';
import { getAbortStreamIdFromToken } from '../util.js';
import { AbortPublicationError } from './abort-publication-error.js';
import { childAbortToken } from './abort-subscription-token.js';
import { type EventCreator, resolveRunEncryptionKey } from './helpers.js';
import { resumeHookOnWorld } from './resume-hook.js';
import { runBounded } from './settle-all.js';

interface AbortNotice {
  aborted: true;
  reason?: unknown;
}

const decoder = new TextDecoder();
const PAGE_SIZE = 100;
const RESUME_CONCURRENCY = 16;

export async function readAbortSourceKey(world: World, sourceRunId: string) {
  if (!world.getEncryptionKeyForRun) return undefined;
  // Passing the id alone would derive a key for the current deployment on
  // Vercel, even if another deployment created the source controller.
  const { deploymentId } = await world.runs.get(sourceRunId, {
    resolveData: 'none',
  });
  return resolveRunEncryptionKey(world, sourceRunId, { deploymentId });
}

/** Each World chunk is a whole write, unlike reads from the live byte stream. */
function abortPacket(chunk: Uint8Array): Uint8Array {
  if (peekFormatPrefix(chunk)) return chunk; // Legacy unframed packet.
  if (
    chunk.length < 4 ||
    new DataView(chunk.buffer, chunk.byteOffset, 4).getUint32(0) !==
      chunk.length - 4
  ) {
    throw new Error('Invalid stored abort stream frame');
  }
  return chunk.subarray(4);
}

function isExpiredStream(error: unknown): boolean {
  return (
    RunExpiredError.is(error) ||
    StreamExpiredError.is(error) ||
    ((StreamError.is(error) || WorkflowWorldError.is(error)) &&
      error.status === 410)
  );
}

export function controllerToken(event: Event | undefined): string | undefined {
  if (
    event?.eventType === 'hook_created' &&
    event.eventData?.isSystem &&
    event.eventData.token.startsWith('abrt_')
  ) {
    return event.eventData.token;
  }
}

/** Read the source log if its stream is missing bytes (a gap or retention). */
async function readRecordedAbort(
  world: World,
  runId: string,
  token: string,
  sourceHookId: string | undefined,
  includeReason = false
): Promise<AbortNotice | null> {
  let cursor: string | undefined;
  let hookId: string | undefined;
  try {
    do {
      const params = {
        runId,
        resolveData: 'none' as const,
        pagination: { cursor, limit: 100, sortOrder: 'asc' as const },
      };
      // Older descriptors didn't carry the controller's hook id. Only those
      // need to discover its creation in the run's full history.
      const page = sourceHookId
        ? await world.events.listByCorrelationId({
            ...params,
            correlationId: sourceHookId,
          })
        : await world.events.list(params);
      hookId ??= page.data.find(
        (event) => controllerToken(event) === token
      )?.correlationId;
      const receipt = page.data.find(
        (event) =>
          event.eventType === 'hook_received' && event.correlationId === hookId
      );
      if (receipt) {
        return includeReason
          ? readAbortReason(world, runId, receipt.eventId)
          : { aborted: true };
      }
      if (!page.hasMore) break;
      cursor = page.cursor ?? undefined;
    } while (cursor);
  } catch (error) {
    if (!WorkflowRunNotFoundError.is(error) && !RunExpiredError.is(error)) {
      throw error;
    }
  }
  return null;
}

async function readAbortReason(
  world: World,
  runId: string,
  eventId: string
): Promise<AbortNotice> {
  try {
    const full = await world.events.get(runId, eventId, { resolveData: 'all' });
    const packet =
      full.eventType === 'hook_received' && full.eventData?.payload;
    if (packet instanceof Uint8Array)
      return await hydrateAbortNotice(world, runId, packet);
  } catch (error) {
    if (!isExpiredStream(error) && !WorkflowRunNotFoundError.is(error))
      throw error;
  }
  return { aborted: true };
}

async function hydrateAbortNotice(
  world: World,
  sourceRunId: string,
  packet: Uint8Array
): Promise<AbortNotice> {
  const key = isEncryptedData(packet)
    ? await readAbortSourceKey(world, sourceRunId)
    : undefined;
  return hydrateStepArguments(packet, sourceRunId, key);
}

/** A closed stream can have an abandoned first position and a later packet. */
async function readFirstChunk(world: World, runId: string, stream: string) {
  let cursor: string | undefined;
  for (;;) {
    const page = await world.streams.getChunks(runId, stream, {
      limit: 1,
      cursor,
    });
    if (page.data[0] || !page.hasMore || !page.cursor) return page;
    cursor = page.cursor;
  }
}

/**
 * The caller has committed the receiving hook. Register BEFORE checking the
 * source packet, while the aborter writes its packet BEFORE scanning the
 * registry. Either the scan includes us or the check returns the abort.
 * Nothing stays running in either process after registration.
 */
export async function registerAbortSubscription(
  world: World,
  sourceRunId: string,
  sourceHookToken: string,
  childRunId: string,
  sourceHookId?: string
): Promise<AbortNotice | null> {
  const stream = getAbortStreamIdFromToken(sourceHookToken);
  let writeError: unknown;
  try {
    await world.streams.write(sourceRunId, `${stream}_subscribers`, childRunId);
  } catch (error) {
    // A racing abort may have sealed the registry first. Only its published
    // packet (or a definitive expiry) can make a failed append unnecessary.
    writeError = error;
  }
  try {
    const { data, done } = await readFirstChunk(world, sourceRunId, stream);
    if (!data[0]) {
      if (done || isExpiredStream(writeError)) {
        return readRecordedAbort(
          world,
          sourceRunId,
          sourceHookToken,
          sourceHookId
        );
      }
      if (writeError !== undefined) {
        // A sealed registry can reject this append while an abandoned source
        // stream position hides its packet until close. Its hook receipt is
        // already committed, so the log can answer without waiting for fanout.
        // Vercel also rejects opening a registry on a parent that already
        // returned. Read its status before its history: once terminal, it
        // cannot still be about to record a new abort.
        const source = await world.runs.get(sourceRunId, {
          resolveData: 'none',
        });
        const recorded = await readRecordedAbort(
          world,
          sourceRunId,
          sourceHookToken,
          sourceHookId,
          true
        );
        if (recorded || isTerminalWorkflowRunStatus(source.status))
          return recorded;
        throw writeError;
      }
      return null;
    }
    const packet = abortPacket(data[0].data);
    return await hydrateAbortNotice(world, sourceRunId, packet);
  } catch (error) {
    if (!isExpiredStream(error)) throw error;
    return readRecordedAbort(world, sourceRunId, sourceHookToken, sourceHookId);
  }
}

/** A retried fanout starts at the last fully delivered page. */
async function lastCheckpoint(world: World, runId: string, stream: string) {
  let cursor: string | undefined;
  let checkpoint: string | undefined;
  do {
    const page = await world.streams.getChunks(runId, stream, {
      cursor,
      limit: 1000,
    });
    const last = page.data.at(-1);
    if (last) checkpoint = decoder.decode(last.data);
    cursor = page.cursor ?? undefined;
  } while (cursor);
  return checkpoint;
}

function permanentlyRejectedChild(world: World, error: unknown): boolean {
  // Unknown failures (including auth errors, slot conflicts and outages)
  // retain the page for redelivery. Only abandon a wake we know the target
  // cannot accept, and report the specific child below.
  if (world.isDeploymentUnavailableError?.(error)) return true;
  if (WorkflowWorldError.is(error) && error.code === 'INVALID_ARGUMENT')
    return true;
  const { name, status, statusCode } = (error ?? {}) as {
    name?: string;
    status?: number;
    statusCode?: number;
  };
  return (
    [400, 413, 422].includes(status ?? statusCode ?? 0) ||
    name === 'BadRequestError' ||
    name === 'PayloadTooLargeError'
  );
}

type ChildResumeFailure = { childRunId: string; error: string };

/** One page is the existing durable retry boundary. */
async function resumeChildren(
  world: World,
  sourceRunId: string,
  sourceHookToken: string,
  notice: AbortNotice,
  children: Set<string>
) {
  let resumed = 0;
  let ended = 0;
  const rejected: ChildResumeFailure[] = [];
  const retrying: ChildResumeFailure[] = [];
  try {
    await runBounded(
      [...children].map((childRunId) => async () => {
        try {
          await resumeHookOnWorld(
            world,
            childAbortToken(childRunId, sourceHookToken),
            notice
          );
          resumed++;
        } catch (error) {
          if (
            HookNotFoundError.is(error) ||
            RunExpiredError.is(error) ||
            WorkflowRunNotFoundError.is(error)
          ) {
            ended++;
            return;
          }
          const failure = {
            childRunId,
            error: error instanceof Error ? error.message : String(error),
          };
          if (permanentlyRejectedChild(world, error)) {
            rejected.push(failure);
            return;
          }
          retrying.push(failure);
          throw error;
        }
      }),
      RESUME_CONCURRENCY
    );
  } finally {
    const counts = {
      workflowRunId: sourceRunId,
      subscribers: children.size,
      resumed,
      ended,
      rejected: rejected.length,
      retrying: retrying.length,
    };
    if (rejected.length || retrying.length) {
      runtimeLogger.warn(
        'Failed to deliver a workflow abort to some children',
        {
          ...counts,
          rejectedChildren: rejected,
          retryingChildren: retrying,
        }
      );
    } else {
      runtimeLogger.debug(
        'Published a workflow abort to subscribed children',
        counts
      );
    }
  }
}

/**
 * Publish the packet, seal the registry and deliver its pages. Closing the
 * source marks fanout complete for a retry interrupted before hook disposal.
 */
export async function publishAbortToSubscribers(
  world: World,
  sourceRunId: string,
  sourceHookToken: string,
  abortPayload: Uint8Array,
  encryptionKey: EncryptionKeyParam,
  freshReceipt = false
): Promise<void> {
  try {
    const stream = getAbortStreamIdFromToken(sourceHookToken);
    // A fresh workflow abort has just committed its receipt. Recovery also
    // handles a previous publisher that wrote the packet and then stopped.
    const existing = freshReceipt
      ? undefined
      : await readFirstChunk(world, sourceRunId, stream);
    if (
      existing?.done ||
      (existing?.hasMore &&
        (await world.streams.getInfo(sourceRunId, stream)).done)
    )
      return;
    const stored = existing?.data[0];
    const packet = stored ? abortPacket(stored.data) : abortPayload;
    publishLocalAbort(sourceRunId, stream, packet);
    if (!stored) {
      await world.streams.write(
        sourceRunId,
        stream,
        frameAbortStreamPayload(packet)
      );
    }
    const subscribers = `${stream}_subscribers`;
    // A registry can have accepted a child behind a gap in its visible
    // prefix. Seal before inspecting it, so those children are discoverable.
    await world.streams.close(sourceRunId, subscribers);
    const info = await world.streams.getInfo(sourceRunId, subscribers);
    if (info.tailIndex >= 0) {
      const checkpoint = stored
        ? await lastCheckpoint(world, sourceRunId, `${subscribers}_cursor`)
        : undefined;
      const notice: AbortNotice = await hydrateStepArguments(
        packet,
        sourceRunId,
        await resolveEncryptionKey(encryptionKey)
      );
      await deliverPages(
        world,
        sourceRunId,
        sourceHookToken,
        subscribers,
        checkpoint,
        notice
      );
    }
    await world.streams.close(sourceRunId, stream);
  } catch (error) {
    throw new AbortPublicationError(error);
  }
}

async function deliverPages(
  world: World,
  sourceRunId: string,
  sourceHookToken: string,
  subscribers: string,
  checkpoint: string | undefined,
  notice: AbortNotice
) {
  let cursor = checkpoint;
  for (;;) {
    const page = await world.streams.getChunks(sourceRunId, subscribers, {
      cursor,
      limit: PAGE_SIZE,
    });
    const children = new Set(
      page.data.map((chunk) => decoder.decode(chunk.data))
    );
    await resumeChildren(world, sourceRunId, sourceHookToken, notice, children);
    if (!page.hasMore && page.done) break;
    if (!page.cursor) throw new Error('Incomplete abort subscriber stream');
    cursor = page.cursor;
    await world.streams.write(sourceRunId, `${subscribers}_cursor`, cursor);
  }
}

/** A settled one-shot hook is also the durable receipt for publication. */
export async function finishAbortPublication(
  world: World,
  runId: string,
  correlationId: string,
  token: string,
  packet: Uint8Array,
  key: EncryptionKeyParam,
  createEvent: EventCreator,
  eventSpecVersion: number,
  freshReceipt = false
): Promise<void> {
  await publishAbortToSubscribers(
    world,
    runId,
    token,
    packet,
    key,
    freshReceipt
  );
  try {
    await createEvent({
      eventType: 'hook_disposed',
      specVersion: eventSpecVersion,
      correlationId,
      eventData: { token },
    });
  } catch (error) {
    // Another publisher may have finished this one-shot hook already.
    if (
      EntityConflictError.is(error) ||
      HookNotFoundError.is(error) ||
      RunExpiredError.is(error)
    )
      return;
    throw new AbortPublicationError(error);
  }
}
