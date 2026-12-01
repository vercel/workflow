/**
 * Shows the actual values of frozen state stored by reference.
 *
 * A step input can be a reference to frozen state an earlier step
 * stored, and a step output only its change from that state.
 * Rebuilding them needs the run's earlier payloads. A run state hydrator reads
 * them once, only when a hydrated value needs them, and reuses them for every
 * later inspection of the run.
 */

import {
  createStateResolver,
  decodePayloadWithKey,
  deriveRunPayloadKeys,
  type StateResolver,
  stateSourceId,
} from '@workflow/core/serialization-format';
import { getWebRevivers, hydrateResourceIOAsync } from './hydration';

/** One page of a run's events, oldest first, with their data. */
export interface StateHistoryPage {
  data: readonly unknown[];
  cursor?: string | null;
  hasMore?: boolean;
}

export interface RunStateHydratorOptions {
  /** The run's `input`, as stored (`resolveData: 'all'`). */
  loadRunInput: () => Promise<unknown>;
  /**
   * A page of the run's events in ascending order, with their data, starting
   * after `cursor` (or at the start without one).
   */
  loadEvents: (cursor: string | undefined) => Promise<StateHistoryPage>;
}

export interface RunStateHydrator {
  /**
   * Like `hydrateResourceIOAsync`, but also rebuilds frozen state values,
   * reading the run's history the first time a value needs it.
   */
  hydrate<T>(resource: T, key?: Uint8Array): Promise<T>;
}

type Dict = Record<string, unknown>;

/** Like the runtime's cold recovery, never read more than this many pages per read. */
const MAX_PAGES = 1000;

/**
 * The payload of an event that frozen state values can build on, the id
 * later state refers to its strings by (hook payloads only), and whether it
 * is a step input.
 */
function stateSourceOf(
  event: unknown
): { value: unknown; source?: string; stepInput?: boolean } | undefined {
  if (event === null || typeof event !== 'object') return undefined;
  const { eventType, eventData, eventId } = event as Dict;
  if (eventData === null || typeof eventData !== 'object') return undefined;
  if (eventType === 'hook_received')
    return {
      value: (eventData as Dict).payload,
      source: stateSourceId({
        eventType,
        eventId: typeof eventId === 'string' ? eventId : undefined,
      }),
    };
  if (eventType === 'step_completed')
    return { value: (eventData as Dict).result };
  // Later state may refer to a frozen value where it was passed to a step.
  if (eventType === 'step_created' || eventType === 'step_started')
    return { value: (eventData as Dict).input, stepInput: true };
  return undefined;
}

/**
 * Creates the state hydrator for one run. Keep it for as long as the run is on
 * screen and hydrate every resource of the run through it.
 */
export function createRunStateHydrator(
  options: RunStateHydratorOptions
): RunStateHydrator {
  // A different key can open different payloads, so each key gets its own.
  let state:
    | {
        key: Uint8Array | undefined;
        resolver: StateResolver;
        cursor: string | undefined;
        startedInput: boolean;
        seen: Set<string>;
        /** Set once the whole history has been read. */
        complete: boolean;
        reading: Promise<void> | undefined;
      }
    | undefined;

  const stateFor = (key: Uint8Array | undefined) => {
    if (!state || state.key !== key)
      state = {
        key,
        resolver: createStateResolver(getWebRevivers()),
        cursor: undefined,
        startedInput: false,
        seen: new Set(),
        complete: false,
        reading: undefined,
      };
    return state;
  };

  const add = async (
    resolver: StateResolver,
    value: unknown,
    key: Awaited<ReturnType<typeof deriveRunPayloadKeys>> | undefined,
    source?: string,
    stepInput = false
  ) => {
    if (value === undefined || value === null) return;
    try {
      const data = await decodePayloadWithKey(value, key);
      if (stepInput) resolver.addStepInput(data);
      else resolver.add(data, source);
    } catch {
      // A payload that cannot be read leaves the values built on it as
      // placeholders.
    }
  };

  /**
   * Reads the events added since the last read, in log order, a page at a
   * time, until `resolved` says the value being inspected no longer needs
   * more. Inspecting an early step reads only the start of a long run, and
   * the next inspection continues from there.
   */
  const readHistory = async (
    current: NonNullable<typeof state>,
    resolved: () => Promise<boolean>
  ) => {
    const key = current.key
      ? await deriveRunPayloadKeys(current.key)
      : undefined;
    if (!current.startedInput) {
      // The run input only supplies strings later state may refer to; a run
      // whose input can't be read still rebuilds everything else.
      await add(
        current.resolver,
        await options.loadRunInput().catch(() => undefined),
        key,
        stateSourceId('run-input')
      );
      current.startedInput = true;
    }
    // A cursor that repeats would otherwise loop forever in the browser.
    const cursors = new Set<string>();
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const page = await options.loadEvents(current.cursor);
      for (const event of page.data) {
        // A re-read from the last cursor can repeat events.
        const id = (event as Dict | null)?.eventId;
        if (typeof id === 'string') {
          if (current.seen.has(id)) continue;
          current.seen.add(id);
        }
        const payload = stateSourceOf(event);
        if (payload)
          await add(
            current.resolver,
            payload.value,
            key,
            payload.source,
            payload.stepInput
          );
      }
      if (page.cursor) current.cursor = page.cursor;
      if (!page.hasMore) current.complete = true;
      if (!page.hasMore || !page.cursor || cursors.has(page.cursor)) return;
      cursors.add(page.cursor);
      if (await resolved()) return;
      // Let the page paint and respond between pages of a long run.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };

  return {
    async hydrate(resource, key) {
      const current = stateFor(key);
      const missed = current.resolver.unresolved;
      const hydrated = await hydrateResourceIOAsync(
        resource,
        key,
        current.resolver.revivers
      );
      if (current.resolver.unresolved === missed) return hydrated;
      // Whether what has been read so far rebuilds this resource.
      const resolved = async () => {
        const before = current.resolver.unresolved;
        await hydrateResourceIOAsync(resource, key, current.resolver.revivers);
        return current.resolver.unresolved === before;
      };
      // Concurrent inspections share one read. One started by another
      // inspection may stop before this resource's records, so read on until
      // this resource resolves or the history has been read to the end. Each
      // pass reads at least one page, so this ends.
      for (let pass = 0; pass < MAX_PAGES; pass++) {
        const shared = current.reading !== undefined;
        if (!current.reading)
          current.reading = readHistory(current, resolved).finally(() => {
            current.reading = undefined;
          });
        try {
          await current.reading;
        } catch {
          return hydrated;
        }
        if (!shared || current.complete || (await resolved())) break;
      }
      return hydrateResourceIOAsync(resource, key, current.resolver.revivers);
    },
  };
}
