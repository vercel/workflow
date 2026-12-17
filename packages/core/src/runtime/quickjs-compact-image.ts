/**
 * Encoding of a workflow bundle's compiled memory image, which a build embeds
 * in the generated route so that a new process does not compile the bundle.
 *
 * An image is the engine's memory, full of raw addresses and bytecode. It is
 * only usable by the engine build and the runtime source that made it, for the
 * same bundle, so it starts with a digest of each. It comes from
 * the deployment itself and is trusted like the rest of its code.
 */

import { QuickJS, type Snapshot } from 'quickjs-wasi';
import { compress, decompress } from '../serialization/compression.js';
import { version as coreVersion } from '../version.js';
import type { CompactRealmHandles } from './quickjs-compact-checkpoint.js';

function decodeBase64(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(b64, 'base64');
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Bump when the host code that prepares an image changes in a way that neither
 * the core version nor `runtimeSources` show.
 */
const COMPACT_IMAGE_FORMAT = 1;

const FRAME_MAGIC = [0x57, 0x51, 0x43, 0x49]; // "WQCI"
const FRAME_HEADER_LEN = 8;

/** Builds can spend longer on compression than a snapshot save can. */
const IMAGE_ZSTD_LEVEL = 9;

export interface CompactImageState {
  handles: CompactRealmHandles;
  serdeRootPtr: number;
  /** `exportHandle` tokens, in the order of the runtime's guest functions. */
  guestFunctions: number[];
}

/** What an image was made from. */
export interface CompactImageOrigin {
  /** The engine version and the sources of everything but the bundle. */
  runtimeSources: readonly string[];
  workflowCode: string;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

const runtimeDigest = ({ runtimeSources }: CompactImageOrigin) =>
  sha256(
    JSON.stringify([COMPACT_IMAGE_FORMAT, coreVersion, ...runtimeSources])
  );

function encodeBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString(
      'base64'
    );
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** `<runtime digest>.<bundle digest>.<base64 of the compressed frame>` */
export async function encodeCompactImage(
  origin: CompactImageOrigin,
  state: CompactImageState,
  snapshot: Snapshot
): Promise<string> {
  const header = new TextEncoder().encode(JSON.stringify(state));
  const memory = QuickJS.serializeSnapshot(snapshot);
  const frame = new Uint8Array(
    FRAME_HEADER_LEN + header.length + memory.length
  );
  frame.set(FRAME_MAGIC);
  new DataView(frame.buffer).setUint32(4, header.length, true);
  frame.set(header, FRAME_HEADER_LEN);
  frame.set(memory, FRAME_HEADER_LEN + header.length);
  const stored = (await compress(frame, true, undefined, {
    zstdLevel: IMAGE_ZSTD_LEVEL,
  })) as Uint8Array;
  return [
    await runtimeDigest(origin),
    await sha256(origin.workflowCode),
    encodeBase64(stored),
  ].join('.');
}

/** Throws if the image is damaged or was made from something else. */
export async function decodeCompactImage(
  origin: CompactImageOrigin,
  image: string
): Promise<{ state: CompactImageState; snapshot: Snapshot }> {
  const [runtime, bundle, payload] = image.split('.');
  if (payload === undefined) throw new Error('the image is damaged');
  if (runtime !== (await runtimeDigest(origin))) {
    throw new Error(
      'the image was built for another engine or @workflow/core version'
    );
  }
  // Large bundles take milliseconds to hash, and the platform does that on
  // another thread. Nothing uses the frame until both are done.
  const [expectedBundle, frame] = await Promise.all([
    sha256(origin.workflowCode),
    decompress(decodeBase64(payload)) as Promise<Uint8Array>,
  ]);
  if (bundle !== expectedBundle) {
    throw new Error('the image was built from another bundle');
  }
  if (
    frame.length < FRAME_HEADER_LEN ||
    FRAME_MAGIC.some((byte, i) => frame[i] !== byte)
  ) {
    throw new Error('the image is damaged');
  }
  const memoryStart =
    FRAME_HEADER_LEN +
    new DataView(frame.buffer, frame.byteOffset).getUint32(4, true);
  return {
    state: JSON.parse(
      new TextDecoder().decode(frame.subarray(FRAME_HEADER_LEN, memoryStart))
    ),
    snapshot: QuickJS.deserializeSnapshot(frame.subarray(memoryStart)),
  };
}
