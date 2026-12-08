import {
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
import { resolveRunEncryptionKey } from './helpers.js';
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

function controllerToken(event: Event | undefined): string | undefined {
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
  includeReason = false
): Promise<AbortNotice | null> {
  let cursor: string | undefined;
  let hookId: string | undefined;
  try {
    do {
      const page = await world.events.list({
        runId,
        resolveData: 'none',
        pagination: { cursor, limit: 100, sortOrder: 'asc' },
      });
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
  childRunId: string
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
        return readRecordedAbort(world, sourceRunId, sourceHookToken);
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
    return readRecordedAbort(world, sourceRunId, sourceHookToken);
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

async function resumeChild(world: World, token: string, notice: AbortNotice) {
  try {
    await resumeHookOnWorld(world, token, notice);
  } catch (error) {
    // A run that already ended no longer has a receiving hook.
    if (!HookNotFoundError.is(error) && !RunExpiredError.is(error)) throw error;
  }
}

/**
 * The source receipt is already committed. Write its packet before scanning
 * subscribers, then close the stream only once every wake has been accepted.
 * A retry can read the open packet and resume fanout at its last checkpoint.
 */
export async function publishAbortToSubscribers(
  world: World,
  sourceRunId: string,
  sourceHookToken: string,
  abortPayload: Uint8Array,
  encryptionKey: EncryptionKeyParam
): Promise<void> {
  try {
    const stream = getAbortStreamIdFromToken(sourceHookToken);
    const existing = await readFirstChunk(world, sourceRunId, stream);
    // Concurrent publishers can append two packets before either closes the
    // stream. Some Worlds only mark the last page done.
    if (
      existing.done ||
      (existing.hasMore &&
        (await world.streams.getInfo(sourceRunId, stream)).done)
    )
      return;
    const packet = existing.data[0]
      ? abortPacket(existing.data[0].data)
      : abortPayload;
    publishLocalAbort(sourceRunId, stream, packet);
    if (existing.data.length === 0) {
      await world.streams.write(
        sourceRunId,
        stream,
        frameAbortStreamPayload(abortPayload)
      );
    }

    const subscribers = `${stream}_subscribers`;
    // Seal after publishing the packet. This includes every accepted append
    // and lets Worlds skip abandoned stream positions at EOF. A child that
    // loses the race to append reads the source abort itself.
    await world.streams.close(sourceRunId, subscribers);
    const info = await world.streams.getInfo(sourceRunId, subscribers);
    if (info.tailIndex >= 0) {
      const checkpointStream = `${subscribers}_cursor`;
      const checkpoint = existing.data.length
        ? await lastCheckpoint(world, sourceRunId, checkpointStream)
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
    await runBounded(
      [...children].map(
        (id) => () =>
          resumeChild(world, childAbortToken(id, sourceHookToken), notice)
      ),
      RESUME_CONCURRENCY
    );
    if (!page.hasMore && page.done) break;
    if (!page.cursor) throw new Error('Incomplete abort subscriber stream');
    cursor = page.cursor;
    await world.streams.write(sourceRunId, `${subscribers}_cursor`, cursor);
  }
}

/** Finish any fanout interrupted after the source hook receipt committed. */
export async function replayAbortPublications(
  world: World,
  runId: string,
  events: readonly Event[],
  getKey: EncryptionKeyParam
): Promise<void> {
  const sources = new Map<string, string | undefined>();
  for (const event of events) {
    if (event.eventType === 'hook_created') {
      sources.set(event.correlationId, controllerToken(event));
    }
    if (event.eventType !== 'hook_received') continue;
    let token = sources.get(event.correlationId);
    const receivedToken = event.eventData?.token;
    if (
      !sources.has(event.correlationId) &&
      receivedToken?.startsWith('abrt_')
    ) {
      // A restored VM can load a delta beginning after the source hook was
      // created. Check its creation to distinguish it from a user hook with
      // the same token prefix, including after the hook was disposed.
      try {
        const page = await world.events.listByCorrelationId({
          runId,
          correlationId: event.correlationId,
          resolveData: 'none',
          pagination: { limit: 1, sortOrder: 'asc' },
        });
        token = controllerToken(page.data[0]);
      } catch (error) {
        throw new AbortPublicationError(error);
      }
    }
    if (!token) continue;
    sources.set(event.correlationId, undefined); // The first abort wins.
    const packet = event.eventData?.payload;
    if (packet instanceof Uint8Array) {
      await publishAbortToSubscribers(world, runId, token, packet, getKey);
    }
  }
}
