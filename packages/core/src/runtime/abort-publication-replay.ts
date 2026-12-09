import type { Event, World } from '@workflow/world';
import type { EncryptionKeyParam } from '../serialization/encryption.js';
import { AbortPublicationError } from './abort-publication-error.js';
import {
  controllerToken,
  finishAbortPublication,
} from './abort-subscriptions.js';
import type { EventCreator } from './helpers.js';

/**
 * A step can commit the source receipt just before its own invocation dies.
 * Reconcile it before the owner VM acts on it. The owner disposes the one-shot
 * hook after publication, so a cold replay needs no I/O for settled aborts.
 */
export class AbortPublicationReplay {
  // null is a settled controller or a user hook with an abort-like token.
  private readonly sources = new Map<string, string | null>();
  private checkedLength = 0;
  private checkedTail?: string;

  constructor(
    private readonly createEvent: EventCreator,
    private readonly eventSpecVersion: number
  ) {}

  /** Node feeds its accumulated replay log; inspect only the appended suffix. */
  async checkLog(
    world: World,
    runId: string,
    events: readonly Event[],
    key: EncryptionKeyParam
  ) {
    const start =
      this.checkedLength &&
      events[this.checkedLength - 1]?.eventId === this.checkedTail
        ? this.checkedLength
        : 0;
    const end = events.length;
    await this.checkBatch(world, runId, events, key, start);
    this.checkedLength = end;
    this.checkedTail = events[end - 1]?.eventId;
  }

  /** QuickJS feeds a cold log or a snapshot delta, followed by live batches. */
  async checkBatch(
    world: World,
    runId: string,
    events: readonly Event[],
    key: EncryptionKeyParam,
    start = 0
  ) {
    const end = events.length;
    // Look ahead before reconciling any receipts: the confirming disposal
    // can be many slots later in the same cold log, past unrelated events.
    for (let i = start; i < end; i++) {
      const event = events[i]!;
      if (
        event.eventType === 'hook_disposed' &&
        event.eventData?.token?.startsWith('abrt_') &&
        !event.eventData.forceClaimedBy
      ) {
        this.sources.set(event.correlationId, null);
      }
    }
    for (let i = start; i < end; i++) {
      const event = events[i]!;
      if (
        event.eventType === 'hook_created' &&
        event.eventData?.token?.startsWith('abrt_') &&
        !this.sources.has(event.correlationId)
      ) {
        this.sources.set(event.correlationId, controllerToken(event) ?? null);
      }
      if (event.eventType !== 'hook_received') continue;
      let token = this.sources.get(event.correlationId);
      if (token === undefined && event.eventData?.token?.startsWith('abrt_')) {
        // A snapshot can omit the creation. A user hook can share this prefix.
        try {
          const page = await world.events.listByCorrelationId({
            runId,
            correlationId: event.correlationId,
            resolveData: 'none',
            pagination: { limit: 1, sortOrder: 'asc' },
          });
          token = controllerToken(page.data[0]) ?? null;
          this.sources.set(event.correlationId, token);
        } catch (error) {
          throw new AbortPublicationError(error);
        }
      }
      if (!token || !(event.eventData?.payload instanceof Uint8Array)) continue;
      await finishAbortPublication(
        world,
        runId,
        event.correlationId,
        token,
        event.eventData.payload,
        key,
        this.createEvent,
        this.eventSpecVersion
      );
      this.sources.set(event.correlationId, null);
    }
  }
}
