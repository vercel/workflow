import { PayloadAliases } from '../serialization/payload-aliases.js';
import {
  STATE_REF_REDUCER,
  StateContext,
} from '../serialization/state-refs.js';

// This module runs in the guest, inside the private serde root. Its weak
// maps must key the actual guest objects and travel with them in snapshots.
// Step inputs are never bases, so their ids need only be unique within the
// input. Never draw from the workflow's deterministic crypto stream here.
export function createGuestState() {
  let inputId = 0;
  const state = new StateContext(() => `input-${++inputId}`);
  const parse = JSON.parse;
  return {
    begin: () => state.beginWrite(),
    reduce: state.reduceInput,
    reduceSource: state.reduceSourceRef,
    sourceRef: state.reviveSourceRef,
    revive: state.revive,
    // The host holds this closure only for one parse. All whole records
    // share its decoded payload, reference counts and record index.
    fullReader: (payload: string) => {
      const aliases = new PayloadAliases(parse(payload), STATE_REF_REDUCER);
      return (record: Record<string, unknown>) =>
        state.readFlattened(aliases, () => state.revive(record));
    },
    source: (id: string, value: unknown) => state.addSource(id, value),
  };
}
