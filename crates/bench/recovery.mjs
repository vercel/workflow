// One cold handoff. A guest needs only open() -> {deliver, dispose}. An
// optional checkpoint provider can open a capturable session from scratch or
// from opaque bytes. The journal owns prefix validation and the write fence.
import { createHash } from 'node:crypto';
import { transfer } from './handles.mjs';

// Detect accidental corruption before invoking any runtime's loader. This
// experiment uses a trusted cache; a checksum does not authenticate a writer.
const digest = (bytes) => createHash('sha256').update(bytes).digest();

function pack(run, provider, position, bytes) {
  const body = transfer.encode({
    run,
    build: provider.build,
    format: provider.format,
    position,
    bytes,
  });
  return Buffer.concat([digest(body), body]);
}

function unpack(run, provider, data) {
  const body = data.subarray(32);
  if (!digest(body).equals(data.subarray(0, 32)))
    throw Error('Corrupt checkpoint');
  const item = transfer.decode(body);
  if (
    item.run !== run ||
    item.build !== provider.build ||
    item.format !== provider.format ||
    !Number.isSafeInteger(item.position?.turns) ||
    item.position.turns <= 0 ||
    !(item.bytes instanceof Uint8Array)
  )
    throw Error('Incompatible checkpoint');
  return item;
}

async function prepare(journal, adapter, cache) {
  const provider = cache && adapter.checkpoint;
  if (!provider)
    return { ...(await journal.read()), session: await adapter.open() };
  const data = await cache.load(journal.run);
  const saved = data && unpack(journal.run, provider, data);
  const base = saved?.position;
  const read = await journal.read(base);
  if (read.position.turns !== (base?.turns ?? 0) + read.history.length)
    throw Error('Incomplete checkpoint suffix');
  const session = await provider.open(saved?.bytes);
  return { ...read, session, provider, after: base?.turns };
}

function shouldCapture(cache, prepared, record) {
  if (
    !prepared.provider ||
    !cache?.save ||
    record.result !== null ||
    record.terminal
  )
    return false;
  try {
    return cache.shouldCapture
      ? cache.shouldCapture(prepared.position.turns + 1, prepared.after ?? 0)
      : true;
  } catch {
    // Host telemetry or policy failures must never block a normal commit.
    return false;
  }
}

async function persist(cache, run, prepared, position, record, capture) {
  try {
    if (record.result !== null || record.terminal) {
      await cache?.delete(run);
    } else if (capture) {
      // A provider may decline an individual boundary (e.g. native stack).
      // Keep the last usable checkpoint; its suffix will be longer.
      const bytes = await prepared.session.capture();
      if (bytes)
        await cache.save(
          run,
          pack(run, prepared.provider, position, bytes),
          position
        );
    }
  } catch {
    // Optional cache failure cannot undo an acknowledged journal commit.
  }
}

async function decide(journal, adapter, cache, turn) {
  const prepared = await prepare(journal, adapter, cache);
  try {
    const record = prepared.session.deliver(
      prepared.history,
      turn,
      prepared.after
    );
    return { prepared, record };
  } catch (error) {
    prepared.session.dispose();
    throw error;
  }
}

export async function recover(journal, adapter, cache, turn) {
  let decision;
  if (cache && adapter.checkpoint) {
    try {
      decision = await decide(journal, adapter, cache, turn);
    } catch {
      // An invalid prefix, unsupported branch or restored replay divergence
      // is a cache miss. Clear the unusable entry, then obtain a fresh fence.
      try {
        await cache.delete(journal.run);
      } catch {
        // The journal remains authoritative if cache eviction fails.
      }
    }
  }
  const { prepared, record } =
    decision ?? (await decide(journal, adapter, undefined, turn));
  try {
    // Never retry a failed or ambiguous commit as a cache miss.
    const capture = shouldCapture(cache, prepared, record);
    const position = await journal.commit(prepared.position, record, capture);
    await persist(cache, journal.run, prepared, position, record, capture);
    return {
      record,
      after: prepared.after ?? 0,
      replayed: prepared.history.length,
    };
  } finally {
    prepared.session.dispose();
  }
}
