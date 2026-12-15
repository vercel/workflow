/**
 * VM snapshot storage types and helpers backing
 * `Storage.experimental_snapshots`.
 *
 * @experimental Everything exported from this module may change without a
 * major version bump. Worlds are not required to implement snapshot
 * storage.
 */
import { z } from 'zod';

/** @experimental See `Storage.experimental_snapshots`. */
export const SnapshotMetadataSchema = z.object({
  /**
   * Pagination cursor for events.list() — the snapshot was taken at
   * this point in the event log. On restore, only events AFTER this
   * cursor need to be fetched.
   */
  eventsCursor: z.string().nullable(),
  /** Timestamp when the snapshot was created */
  createdAt: z.coerce.date(),
  /**
   * Number of events the run had processed when the snapshot was taken.
   * Restores see only the delta after `eventsCursor`, so guards that need
   * the TOTAL log size (the server-supplied max-events ceiling) add this
   * to the delta. Optional for snapshots written before the field existed
   * (treated as 0 — the ceiling degrades to delta-only for those, exactly
   * the pre-field behavior).
   */
  eventCount: z.number().int().nonnegative().optional(),
  /**
   * Number of draws the run's seeded PRNG had consumed when the snapshot
   * was taken. On restore the runtime re-seeds from the run's BASE seed
   * and fast-forwards this many draws, so correlation-id generation
   * continues at the exact position full replay would have reached —
   * keeping ids identical across snapshot generations AND identical to a
   * no-snapshot run (which is what makes concurrent invocations restored
   * from different snapshots of the same run still collide on the world's
   * per-(runId, correlationId) dedup).
   */
  rngDraws: z.number().int().nonnegative().optional(),
  /**
   * Snapshot-portable token of the engine's host-serde capture root: the
   * container of pristine intrinsics/samples/symbols captured before any
   * user code ran, whose box lives inside the snapshot's memory image. A
   * restore re-adopts it by this token so serde initialization executes
   * no guest code after user code has run. Required to restore (format
   * version >= 2); snapshots without it are treated as a miss.
   */
  serdeRootPtr: z.number().int().optional(),
  /**
   * The monotonic correlation-id ULID factory's last output when the
   * snapshot was taken (undefined if the run had drawn none). The
   * factory's state lives host-side and does not survive into the memory
   * image; on restore the runtime continues the sequence from this value
   * (same-timestamp base32 increment), so a restored invocation emits
   * the exact ids a full replay would — keeping concurrent invocations
   * of the same run dedupable via per-(runId, correlationId) uniqueness.
   */
  lastUlid: z.string().optional(),
  /**
   * Exact engine build (quickjs-wasi package version) that captured the
   * heap image. The image's own QJSS header is identical across builds,
   * so restoring under a different build would pass deserialization and
   * execute as undefined behavior in the interpreter — a real hazard
   * during a rolling deploy that bumps quickjs-wasi, when live snapshots
   * from the old build meet instances running the new one. Readers MUST
   * treat a mismatch (or absence) as a clean miss.
   */
  engineVersion: z.string().optional(),
  /**
   * The deterministic replay clock's high-water mark (ms since epoch) at
   * capture. The clock lives host-side; without this a restored VM's
   * `Date.now()` regresses to the run-creation time until the first
   * delta event advances it, so restores initialize the clock to
   * `max(derived, clockMs)`.
   */
  clockMs: z.number().optional(),
  /**
   * SHA-256 (lowercase hex) of the zstd dictionary the snapshot bytes were
   * compressed against: the deployment's baseline VM heap, which a run's
   * heap mostly repeats. Absent when the bytes were compressed without one.
   * Readers that cannot produce a dictionary with this digest MUST treat
   * the snapshot as a clean miss.
   */
  baselineDigest: z.string().optional(),
  /**
   * The VM's live heap allocation in bytes when the snapshot was taken
   * (QuickJS `memoryUsedSize`). Informational only, not sealed. Unlike the
   * heap image's size, which is the WASM memory's high-water mark and never
   * shrinks, it falls when the VM frees memory, so it is the signal for heap
   * growth. world-vercel sends it as `X-Snapshot-Heap-Bytes`.
   */
  heapBytes: z.number().int().nonnegative().optional(),
  /**
   * Size in bytes of the uncompressed heap image the snapshot was taken
   * from (before framing, compression and encryption). Informational only:
   * nothing restores from it, so it is not part of the sealed metadata.
   * Worlds may report it (world-vercel sends it as `X-Snapshot-Plaintext-Bytes`)
   * so snapshot sizes can be tracked against the runtime's size ceiling.
   */
  plaintextBytes: z.number().int().nonnegative().optional(),
  /**
   * Snapshot format tag. A reader that doesn't recognize the version
   * treats the snapshot as a clean miss (full replay) instead of handing
   * an incompatible heap to the WASM engine.
   */
  formatVersion: z.number().int().optional(),
});

/**
 * Current snapshot format version, bumped when the heap layout or the
 * metadata contract changes incompatibly.
 *
 * v2: host-side serde + host-side ULID factory (post-#3263 engine) —
 * adds required `serdeRootPtr` and `lastUlid` continuation state. v1
 * snapshots (in-VM serde era) cannot be restored by this engine and are
 * treated as a miss.
 *
 * v3: the stored bytes frame the heap with the restore-relevant metadata,
 * sealed inside the encryption so it can be checked against the envelope
 * on load, and the heap stops retaining consumed step results. v2
 * snapshots are treated as a miss.
 *
 * v4: the heap releases settled pending operations (keyed in a Map instead
 * of an append-only array). v3 heaps carry the old bookkeeping layout and
 * are treated as a miss.
 *
 * v5: on a single-orchestrator run, `eventsCursor` covers every event the
 * heap consumed. A v4 heap can hold events above its cursor, where a restore
 * does not look for a later write ordered before them, so v4 snapshots are
 * treated as a miss.
 *
 * v6: the bytes may be compressed against the deployment's baseline heap,
 * named by `baselineDigest`, which is sealed with the rest of the metadata.
 * A v5 reader does not know to look for that dictionary, so it must see a
 * v6 snapshot as a miss rather than try to decode it; in turn a v6 reader
 * treats a v5 snapshot as a miss, which costs each in-flight run one full
 * replay after an upgrade.
 *
 * @experimental See `Storage.experimental_snapshots`.
 */
export const SNAPSHOT_FORMAT_VERSION = 6;

/** @experimental See `Storage.experimental_snapshots`. */
export type SnapshotMetadata = z.infer<typeof SnapshotMetadataSchema>;

// ---------------------------------------------------------------------------
// Snapshot envelope
//
// Packs the metadata and the snapshot bytes into ONE self-describing blob so
// that a World backed by a plain blob store can persist both with a single
// atomic write. Two separate writes (bytes here, metadata there) can tear: a
// crash between them — or a concurrent load interleaving them — pairs bytes
// from one suspension with an eventsCursor from another, and the restore
// replays from the wrong log position and silently diverges. The envelope
// makes that structurally impossible, and it also means new metadata fields
// round-trip through every envelope-based World without storage changes.
//
// Layout (little-endian):
//   bytes 0..4   magic "WSNP"
//   byte  4      envelope format version (1)
//   bytes 5..9   u32 metadata JSON byte length
//   bytes 9..9+N metadata JSON (UTF-8, SnapshotMetadataSchema-valid)
//   bytes 9+N..  snapshot data (opaque)
// ---------------------------------------------------------------------------

const ENVELOPE_MAGIC = [0x57, 0x53, 0x4e, 0x50]; // "WSNP"
const ENVELOPE_VERSION = 1;
const ENVELOPE_HEADER_LEN = 9;

/**
 * Encode a snapshot's metadata and bytes into one atomic blob.
 *
 * @experimental See `Storage.experimental_snapshots`.
 */
export function encodeSnapshotEnvelope(
  metadata: SnapshotMetadata,
  data: Uint8Array
): Uint8Array {
  const metaBytes = new TextEncoder().encode(JSON.stringify(metadata));
  const out = new Uint8Array(
    ENVELOPE_HEADER_LEN + metaBytes.length + data.length
  );
  out.set(ENVELOPE_MAGIC, 0);
  out[4] = ENVELOPE_VERSION;
  new DataView(out.buffer).setUint32(5, metaBytes.length, true);
  out.set(metaBytes, ENVELOPE_HEADER_LEN);
  out.set(data, ENVELOPE_HEADER_LEN + metaBytes.length);
  return out;
}

/**
 * Decode a snapshot envelope. Returns null for anything that is not a
 * well-formed, schema-valid envelope (wrong magic, unknown version,
 * truncated, invalid JSON, schema violation) — the caller treats that as
 * a clean miss (full replay) rather than restoring from fabricated or
 * torn state. Never invents metadata.
 *
 * @experimental See `Storage.experimental_snapshots`.
 */
export function decodeSnapshotEnvelope(
  bytes: Uint8Array
): { metadata: SnapshotMetadata; data: Uint8Array } | null {
  if (bytes.length < ENVELOPE_HEADER_LEN) return null;
  for (let i = 0; i < ENVELOPE_MAGIC.length; i++) {
    if (bytes[i] !== ENVELOPE_MAGIC[i]) return null;
  }
  if (bytes[4] !== ENVELOPE_VERSION) return null;
  const metaLen = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength
  ).getUint32(5, true);
  if (ENVELOPE_HEADER_LEN + metaLen > bytes.length) return null;
  try {
    const metaJson = new TextDecoder().decode(
      bytes.subarray(ENVELOPE_HEADER_LEN, ENVELOPE_HEADER_LEN + metaLen)
    );
    // `.passthrough()`: metadata fields introduced by a newer schema
    // survive a decode by this one (the whole point of enveloping the
    // metadata is that new fields never require storage changes) —
    // known fields are still validated.
    const metadata = SnapshotMetadataSchema.passthrough().parse(
      JSON.parse(metaJson)
    ) as SnapshotMetadata;
    return {
      metadata,
      data: bytes.subarray(ENVELOPE_HEADER_LEN + metaLen),
    };
  } catch {
    return null;
  }
}
