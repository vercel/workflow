import type { Event, World } from '@workflow/world';
import type { EncryptionKeyParam } from '../serialization/encryption.js';
import { replayAbortPublications } from './abort-subscriptions.js';

/**
 * A step can commit the source receipt just before its own invocation dies.
 * Reconcile that receipt before the owner VM acts on it, including on a live
 * delivery. Only abort sources are remembered across the delivery's passes.
 */
export class AbortPublicationReplay {
  private readonly sources = new Map<string, Event | null>();
  private checkedLength = 0;
  private checkedTail?: string;

  /** Node feeds its accumulated replay log; inspect only the appended suffix. */
  checkLog(
    world: World,
    runId: string,
    events: readonly Event[],
    key: EncryptionKeyParam
  ) {
    // A full reload or a run-ahead repair can replace the suffix. If the old
    // tail no longer occupies its slot, revisit the log; settled sources stay
    // settled. The runtime has already checked the prefix for missing slots.
    const start =
      this.checkedLength &&
      events[this.checkedLength - 1]?.eventId === this.checkedTail
        ? this.checkedLength
        : 0;
    this.checkedLength = events.length;
    this.checkedTail = events.at(-1)?.eventId;
    return this.checkBatch(world, runId, events, key, start);
  }

  /** QuickJS feeds a cold log or a snapshot delta, followed by live batches. */
  async checkBatch(
    world: World,
    runId: string,
    events: readonly Event[],
    key: EncryptionKeyParam,
    start = 0
  ) {
    for (let i = start; i < events.length; i++) {
      const event = events[i]!;
      if (
        event.eventType === 'hook_created' &&
        event.eventData?.token?.startsWith('abrt_')
      ) {
        if (!this.sources.has(event.correlationId))
          this.sources.set(event.correlationId, event);
      } else if (event.eventType === 'hook_received') {
        const created = this.sources.get(event.correlationId);
        if (
          created === null ||
          (!created && !event.eventData?.token?.startsWith('abrt_'))
        )
          continue;
        await replayAbortPublications(
          world,
          runId,
          created ? [created, event] : [event],
          key
        );
        this.sources.set(event.correlationId, null);
      }
    }
  }
}
