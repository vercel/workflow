import {
  decodeFormatPrefix,
  peekFormatPrefix,
} from './serialization/format.js';
import {
  STATE_REF_REDUCER,
  STATE_SOURCE_REDUCER,
  StateContext,
} from './serialization/state-refs.js';

type Revivers = Record<string, (value: any) => any>;

/**
 * Rebuilds frozen state stored by reference for inspection, without running workflow
 * code.
 *
 * A step input can hold a reference to a frozen value
 * stored by an earlier step, or its change from the value an earlier step was
 * given, and a step output only its change. A resolver is
 * fed the run's persisted payloads once, then its revivers rebuild those values
 * for any step of the run. Keep one resolver per run and reuse it across
 * inspections instead of re-reading the run's history.
 */
export interface StateResolver {
  /**
   * Adds one persisted payload of the run, decrypted and decompressed: the run
   * input, a hook payload or a step output. Add them, and the step inputs
   * (`addStepInput`), in event-log order. Other payloads, and payloads
   * without state records, are ignored.
   *
   * Pass `source` for the run input and hook payloads: the id later state
   * may refer to their strings by, from `stateSourceId('run-input')` or
   * `stateSourceId(event)`.
   */
  add(data: unknown, source?: string): void;
  /**
   * Adds one persisted step input of the run (the `input` of a `step_created`
   * event, or of a `step_started` event that has one), decrypted and
   * decompressed. Later state may refer to a frozen value where it was passed
   * to a step as an argument, so a resolver that is not given the step inputs
   * displays such values as placeholders.
   */
  addStepInput(data: unknown): void;
  /**
   * Revivers that rebuild references and changes from what was added. Merge
   * them over the revivers you hydrate with, for example
   * `{ ...observabilityRevivers, ...resolver.revivers }`. A value whose records
   * were not added displays as a placeholder.
   */
  readonly revivers: Revivers;
  /**
   * How many values the revivers could not rebuild because their records were
   * not added yet. When it grows after hydrating a value, add the run's newer
   * payloads and hydrate the value again.
   */
  readonly unresolved: number;
}

/**
 * @param revivers - The revivers you hydrate with (for example
 *   `observabilityRevivers` and your own), so values inside state decode the
 *   same way they display elsewhere.
 */
export function createStateResolver(revivers: Revivers = {}): StateResolver {
  const context = new StateContext();
  context.allowPlaceholders = true;
  let unresolved = 0;
  const ingest = (
    data: unknown,
    source: string | undefined,
    input: boolean
  ) => {
    if (!(data instanceof Uint8Array) || peekFormatPrefix(data) !== 'devl')
      return;
    try {
      context.ingest(decodeFormatPrefix(data).payload, revivers, source, input);
    } catch {
      // A payload that cannot be read leaves later values as placeholders.
    }
  };
  return {
    get unresolved() {
      return unresolved;
    },
    add(data, source) {
      ingest(data, source, false);
    },
    addStepInput(data) {
      ingest(data, undefined, true);
    },
    revivers: {
      [STATE_REF_REDUCER]: (record: Record<string, unknown>) => {
        try {
          return context.revive(record);
        } catch {
          unresolved++;
          return context.placeholderFor(record);
        }
      },
      [STATE_SOURCE_REDUCER]: context.reviveSourceRef,
    },
  };
}
