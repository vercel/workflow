// Host configuration, never supplied by the guest or inferred from a fast
// benchmark. Use one profile per approved build, workflow and storage tier.
import { mapSlots, transfer } from './handles.mjs';

export function checkpointPolicy(
  binding,
  { workflow, format, build, maxBytes, marginNs = 0, samples = [] }
) {
  let profile = null;
  function update(observations, forecast = null) {
    const data = mapSlots([1, profile, observations, forecast], (v) => v, true);
    const frame = binding.advance(
      Buffer.concat([Buffer.from('KP'), transfer.encode(data)])
    );
    if (frame[0] !== 75) throw Error(frame.subarray(1).toString());
    const [next, advice] = transfer.decode(frame.subarray(1));
    profile = next;
    return advice;
  }
  update(samples);
  return {
    accepts(name, provider) {
      return Boolean(
        provider &&
          workflow &&
          format &&
          build &&
          name === workflow &&
          provider.format === format &&
          provider.build === build &&
          Number.isSafeInteger(maxBytes) &&
          maxBytes > 0
      );
    },
    advise(turns, after, hitBps) {
      return update([], {
        turns,
        after,
        hit_bps: hitBps,
        max_bytes: maxBytes,
        margin_ns: marginNs,
      });
    },
    observe: (observations) => update(observations),
    fits: (length) => length <= maxBytes,
  };
}
