import { decodeFormatPrefix } from '../serialization/format.js';
import { getCommonRevivers } from '../serialization/reducers/common.js';
import {
  STATE_REF_REDUCER,
  StateContext,
} from '../serialization/state-refs.js';

/**
 * The guest owns workflow identities. Inline step bodies need a host copy
 * of committed versions, like a step worker rebuilding from the log. Feed
 * it the already decrypted records instead of fetching the log per step.
 * A parked heap transfers its mirror once. A storage restore or another
 * reader of the same bytes rebuilds on the first dependency.
 */
export class QuickJSInlineState {
  private context?: StateContext;
  private rebuilding?: Promise<StateContext | undefined>;
  private rebuildingGeneration = -1;
  private generation = 0;
  private ingestedBytes = 0;

  // Estimate from decrypted record/source bytes, not JS allocator size.
  // Recovery already measured its input; count only later ingests on top.
  get estimatedBytes(): number {
    return this.context
      ? this.ingestedBytes + this.context.stats.recoveryBytes
      : 0;
  }

  constructor(restored: boolean) {
    if (!restored) this.context = new StateContext();
  }

  ingest(data: Uint8Array, source?: string) {
    this.generation++;
    if (!this.context) return;
    try {
      this.context.ingest(
        decodeFormatPrefix(data).payload,
        getCommonRevivers() as Record<string, (value: unknown) => unknown>,
        source
      );
      this.ingestedBytes += data.byteLength;
    } catch {
      // A custom value the host can't inspect must not prevent guest replay.
      this.context = undefined;
      this.ingestedBytes = 0;
    }
  }

  forInput(
    input: Uint8Array,
    recover: () => Promise<StateContext | undefined>
  ): StateContext | undefined | Promise<StateContext | undefined> {
    if (this.context) return this.context;
    if (
      !new TextDecoder().decode(input).includes(STATE_REF_REDUCER) ||
      !new StateContext().needsRecovery(decodeFormatPrefix(input).payload)
    )
      return;
    const generation = this.generation;
    // Work delivered during the read may itself be the base of a newer
    // step's input. That step must not share the earlier read.
    if (this.rebuilding && this.rebuildingGeneration !== generation) {
      return this.rebuilding.then(() => this.forInput(input, recover));
    }
    if (!this.rebuilding) {
      this.rebuildingGeneration = generation;
      this.rebuilding = recover()
        .then((context) => {
          if (generation === this.generation) this.context = context;
          return context;
        })
        .finally(() => {
          this.rebuilding = undefined;
        });
    }
    return this.rebuilding;
  }
}
