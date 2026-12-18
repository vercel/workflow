// One handle per run key. Only the native World ever receives the key.
import { isDeepStrictEqual } from 'node:util';
import { recover } from './recovery.mjs';

export async function configure(world, key, compression = 'zstd') {
  await world.request({
    op: 'configure',
    key: Array.from(key),
    format: 'cbor',
    compression,
  });
}

function observe(policy, result, saved, ns) {
  // Suffix work isn't part of the cost of an exact restore.
  const samples = [];
  if (!result.after) samples.push({ Replay: { turns: result.replayed, ns } });
  else if (!result.replayed) samples.push({ Restore: { ns } });
  if (saved)
    samples.push({ Capture: { ns: saved.ns, packed_bytes: saved.bytes } });
  try {
    if (samples.length) policy.observe(samples);
  } catch {
    // An observation cannot change an acknowledged decision.
  }
}

// Explicit capture/restore modes are controls for paired experiments.
// Adaptive mode requires independent host approval before even probing.
export async function deliverCold(
  world,
  run,
  name,
  adapter,
  turn,
  mode = 'replay'
) {
  const call = (op, fields) => world.request({ op, run_id: run, ...fields });
  const policy = mode?.policy;
  const adaptive = policy?.accepts(name, adapter.checkpoint) === true;
  const enabled = adaptive || mode === 'capture' || mode === 'restore';
  const started = adaptive && process.hrtime.bigint();
  let advice = policy && !adaptive ? 'Disabled' : undefined;
  let loaded;
  let failed = false;
  let captureStart;
  let saved;
  let cursor;
  const journal = {
    run,
    async read(after) {
      if (after && !isDeepStrictEqual(after, loaded.position))
        throw Error('Checkpoint and authenticated cursor disagree');
      const state = after
        ? await call('load_after', { after })
        : await call('load');
      if (
        state.workflow_name !== name ||
        (!after && !['pending', 'running'].includes(state.status))
      )
        throw Error('Unexpected workflow or status');
      return {
        history: state.history,
        position: {
          seq: state.seq,
          turns: state.turns ?? state.history.length,
        },
      };
    },
    async commit(position, record, capture) {
      cursor = await call(capture ? 'commit_checkpoint' : 'commit', {
        expected_seq: position.seq,
        record,
      });
      if (record.result !== null || record.terminal) loaded = undefined;
      if (capture) captureStart = process.hrtime.bigint();
      return cursor;
    },
  };
  const cache = {
    async load() {
      // Unreadable bytes are a cache miss. A fresh provider can recapture
      // after full replay; the journal still authenticates its own reads.
      loaded = await call('load_checkpoint').catch(() => {
        failed = true;
        return undefined;
      });
      return loaded?.value;
    },
    async delete() {
      failed = true;
      if (loaded)
        await call('evict_checkpoint', { generation: loaded.generation });
    },
  };
  if (adaptive) {
    cache.shouldCapture = (turns, after) => {
      advice = policy.advise(turns, after, mode.hitBps);
      return advice === 'Capture';
    };
  }
  if (mode === 'capture' || adaptive) {
    cache.save = async (_, value, position) => {
      if (adaptive && !policy.fits(value.length)) {
        advice = 'OverBudget';
        policy.observe([{ Oversize: { packed_bytes: value.length } }]);
        return;
      }
      const { stored_bytes } = await call('save_checkpoint', {
        position,
        value,
      });
      saved = {
        ns: Number(process.hrtime.bigint() - captureStart),
        bytes: value.length,
        stored: stored_bytes,
      };
    };
  }
  const result = await recover(
    journal,
    adapter,
    enabled ? cache : undefined,
    turn
  );
  if (adaptive && !failed) {
    // Never train on a failed optimization followed by fallback.
    const ns = Number((captureStart ?? process.hrtime.bigint()) - started);
    observe(policy, result, saved, ns);
  }
  return { ...result, saved, cursor, advice };
}
