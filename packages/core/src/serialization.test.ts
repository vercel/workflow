import { runInContext } from 'node:vm';
import type { WorkflowRuntimeError } from '@workflow/errors';
import {
  EncryptionKeyLookupError,
  FatalError,
  HookConflictError,
  LockConcurrencyTooHighError,
  LockFailedError,
  LockLostError,
  LockWaitlistFullError,
  RateLimitMaxWaitError,
  RetryableError,
  RUN_ERROR_CODES,
  RuntimeDecryptionError,
  SerializationError,
  StreamError,
  WorkflowStartError,
  WorkflowWorldError,
} from '@workflow/errors';
import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from '@workflow/serde';
import { stringify } from 'devalue';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerSerializationClass } from './class-serialization.js';
import { decrypt, encrypt, importKey } from './encryption.js';
import {
  drainFlushableSnapshot,
  type FlushableStreamState,
} from './flushable-stream.js';
import { runtimeLogger } from './logger.js';
import { getStepFunction, registerStepFunction } from './private.js';
import { bytesToBase64, deriveRunKeyPair } from './sealed-box.js';
import {
  decrypt as decryptEnvelope,
  runPayloadKeys,
  sealTo,
} from './serialization/encryption.js';
import {
  cancelAbortReaders,
  decodeFormatPrefix,
  dehydrateDynamicWorkflowCode,
  dehydrateRunError,
  dehydrateStepArguments,
  dehydrateStepError,
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
  dehydrateWorkflowReturnValue,
  encodeWithFormatPrefix,
  getCommonRevivers,
  getDeserializeStream,
  getSerializeStream,
  getStreamType,
  getWorkflowReducers,
  hydrateDynamicWorkflowCode,
  hydrateRunError,
  hydrateStepArguments,
  hydrateStepError,
  hydrateStepReturnValue,
  hydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
  isEncrypted,
  maybeDecrypt,
  maybeEncrypt,
  SerializationFormat,
} from './serialization.js';
import { hydrateData } from './serialization-format.js';
import {
  ABORT_HOOK_TOKEN,
  ABORT_READER_CANCEL,
  ABORT_STREAM_NAME,
  STABLE_ULID,
  STREAM_NAME_SYMBOL,
  STREAM_SERVER_DEPLOYMENT_ID_SYMBOL,
  STREAM_SERVER_PUBLIC_KEY_SYMBOL,
  STREAM_SERVER_RUN_ID_SYMBOL,
} from './symbols.js';
import { createContext } from './vm/index.js';

const makeMockWorld = () => ({
  streams: {
    write: vi.fn().mockResolvedValue(undefined),
    writeMulti: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(
      new ReadableStream({
        start(c) {
          c.close();
        },
      })
    ),
    list: vi.fn().mockResolvedValue([]),
    getInfo: vi.fn().mockResolvedValue(undefined),
  },
});

vi.mock('./runtime/world.js', () => ({
  getWorld: vi.fn(() => makeMockWorld()),
}));

// V2 step-side code paths use getWorldLazy. Mock it identically to getWorld
// so tests that exercise stream writes (e.g. abort listener tests) work in
// both the legacy and V2 paths.
vi.mock('./runtime/get-world-lazy.js', () => ({
  getWorldLazy: vi.fn(() => makeMockWorld()),
}));

const mockRunId = 'wrun_mockidnumber0001';
const noEncryptionKey = undefined;

describe('getStreamType', () => {
  it('should return `undefined` for a regular stream', () => {
    const stream = new ReadableStream();
    expect(stream.locked).toBe(false);
    expect(getStreamType(stream)).toBeUndefined();
    expect(stream.locked).toBe(false);
  });

  it('should return "bytes" for a byte stream', () => {
    const stream = new ReadableStream({
      type: 'bytes',
    });
    expect(stream.locked).toBe(false);
    expect(getStreamType(stream)).toBe('bytes');
    expect(stream.locked).toBe(false);
  });
});

describe('workflow arguments', () => {
  const { context, globalThis: vmGlobalThis } = createContext({
    seed: 'test',
    fixedTimestamp: 1714857600000,
  });

  it('should work with Date', async () => {
    const date = new Date('2025-07-17T04:30:34.824Z');
    const serialized = await dehydrateWorkflowArguments(
      date,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        68,
        97,
        116,
        101,
        34,
        44,
        49,
        93,
        44,
        34,
        50,
        48,
        50,
        53,
        45,
        48,
        55,
        45,
        49,
        55,
        84,
        48,
        52,
        58,
        51,
        48,
        58,
        51,
        52,
        46,
        56,
        50,
        52,
        90,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;

    expect(runInContext('val instanceof Date', context)).toBe(true);
    expect(hydrated.getTime()).toEqual(date.getTime());
  });

  it('should round-trip strings with unpaired surrogates', async () => {
    const value = ['a\ud800b', 'c\udfffd', '😀'];
    const serialized = await dehydrateWorkflowArguments(
      value,
      mockRunId,
      noEncryptionKey,
      []
    );
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    expect(hydrated).toEqual(value);
  });

  it('should work with invalid Date', async () => {
    const date = new Date('asdf');
    const serialized = await dehydrateWorkflowArguments(
      date,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        68,
        97,
        116,
        101,
        34,
        44,
        49,
        93,
        44,
        34,
        46,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;

    expect(runInContext('val instanceof Date', context)).toBe(true);
    expect(hydrated.getTime()).toEqual(NaN);
  });

  it('should work with BigInt', async () => {
    const bigInt = BigInt('9007199254740992');
    const serialized = await dehydrateWorkflowArguments(
      bigInt,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        66,
        105,
        103,
        73,
        110,
        116,
        34,
        44,
        49,
        93,
        44,
        34,
        57,
        48,
        48,
        55,
        49,
        57,
        57,
        50,
        53,
        52,
        55,
        52,
        48,
        57,
        57,
        50,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    expect(hydrated).toBe(BigInt(9007199254740992));
    expect(typeof hydrated).toBe('bigint');
  });

  it('should work with BigInt negative', async () => {
    const bigInt = BigInt('-12345678901234567890');
    const serialized = await dehydrateWorkflowArguments(
      bigInt,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        66,
        105,
        103,
        73,
        110,
        116,
        34,
        44,
        49,
        93,
        44,
        34,
        45,
        49,
        50,
        51,
        52,
        53,
        54,
        55,
        56,
        57,
        48,
        49,
        50,
        51,
        52,
        53,
        54,
        55,
        56,
        57,
        48,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    expect(hydrated).toBe(BigInt('-12345678901234567890'));
    expect(typeof hydrated).toBe('bigint');
  });

  it('should work with Map', async () => {
    const map = new Map([
      [2, 'foo'],
      [6, 'bar'],
    ]);
    const serialized = await dehydrateWorkflowArguments(
      map,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        77,
        97,
        112,
        34,
        44,
        49,
        93,
        44,
        91,
        50,
        44,
        53,
        93,
        44,
        91,
        51,
        44,
        52,
        93,
        44,
        50,
        44,
        34,
        102,
        111,
        111,
        34,
        44,
        91,
        54,
        44,
        55,
        93,
        44,
        54,
        44,
        34,
        98,
        97,
        114,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;

    expect(runInContext('val instanceof Map', context)).toBe(true);
  });

  it('should work with Set', async () => {
    const set = new Set([1, '2', true]);
    const serialized = await dehydrateWorkflowArguments(
      set,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        83,
        101,
        116,
        34,
        44,
        49,
        93,
        44,
        91,
        50,
        44,
        51,
        44,
        52,
        93,
        44,
        49,
        44,
        34,
        50,
        34,
        44,
        116,
        114,
        117,
        101,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;

    expect(runInContext('val instanceof Set', context)).toBe(true);
  });

  it('should work with WritableStream', async () => {
    const stream = new WritableStream();
    const serialized = await dehydrateWorkflowArguments(
      stream,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized instanceof Uint8Array).toBe(true);
    // Verify the serialized data contains WritableStream reference
    const serializedStr = new TextDecoder().decode(serialized);
    expect(serializedStr).toContain('WritableStream');

    class OurWritableStream {}
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      {
        WritableStream: OurWritableStream,
      }
    );
    expect(hydrated).toBeInstanceOf(OurWritableStream);
    const streamName = hydrated[STREAM_NAME_SYMBOL];
    expect(streamName).toMatch(/^strm_[0-9A-Z]{26}$/);
  });

  // When a user writable is already backed by a workflow server
  // stream (because it was hydrated by a step-side reviver or created
  // via step-context `getWritable()`), forwarding it across a
  // `start()` boundary must emit the original `(runId, name)` in the
  // dehydrated descriptor and MUST NOT install any pipe through the
  // user's writable. The child run's step-side reviver then opens a
  // server writable against the original `(runId, name)` directly,
  // so writes survive for the full lifetime of the child run — not
  // just for the dehydrating step's process.
  it('forwards original (runId, name) for a tagged WritableStream', async () => {
    const userWritable = new WritableStream();
    Object.defineProperty(userWritable, STREAM_NAME_SYMBOL, {
      value: 'strm_parentstreamname',
      writable: false,
    });
    Object.defineProperty(userWritable, STREAM_SERVER_RUN_ID_SYMBOL, {
      value: 'wrun_parent',
      writable: false,
    });
    Object.defineProperty(userWritable, STREAM_SERVER_DEPLOYMENT_ID_SYMBOL, {
      value: 'dpl_parent',
      writable: false,
    });

    expect(userWritable.locked).toBe(false);
    const serialized = await dehydrateWorkflowArguments(
      userWritable,
      'wrun_child',
      noEncryptionKey,
      []
    );
    // If the reducer had piped through the user's writable, the lock
    // would be acquired here.
    expect(userWritable.locked).toBe(false);
    // The dehydrated descriptor should carry both the original name
    // and the original runId so the child's reviver can open the
    // writable against the parent's server stream directly.
    const text = new TextDecoder().decode(serialized as Uint8Array);
    expect(text).toContain('strm_parentstreamname');
    expect(text).toContain('wrun_parent');
    expect(text).toContain('dpl_parent');
  });

  it('uses the forwarded stream deployment to resolve its encryption key', async () => {
    const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
    const getEncryptionKeyForRun = vi
      .fn()
      .mockResolvedValue(new Uint8Array(32).fill(7));
    const runsGet = vi.fn();
    const world = {
      ...makeMockWorld(),
      runs: { get: runsGet },
      getEncryptionKeyForRun,
    } as any;
    vi.mocked(getWorldLazy).mockReturnValue(world);

    try {
      const parentWritable = new WritableStream();
      Object.defineProperty(parentWritable, STREAM_NAME_SYMBOL, {
        value: 'strm_parentstreamname',
        writable: false,
      });
      Object.defineProperty(parentWritable, STREAM_SERVER_RUN_ID_SYMBOL, {
        value: 'wrun_parent',
        writable: false,
      });
      Object.defineProperty(
        parentWritable,
        STREAM_SERVER_DEPLOYMENT_ID_SYMBOL,
        {
          value: 'dpl_parent',
          writable: false,
        }
      );

      const serialized = await dehydrateStepArguments(
        parentWritable,
        'wrun_child',
        noEncryptionKey
      );
      const ops: Promise<void>[] = [];
      const streamStates: FlushableStreamState[] = [];
      const hydrated = (await hydrateStepArguments(
        serialized,
        'wrun_child',
        noEncryptionKey,
        ops,
        globalThis,
        {},
        'dpl_child',
        streamStates
      )) as WritableStream<string>;

      const writer = hydrated.getWriter();
      await writer.write('cross-deployment');
      expect(streamStates).toHaveLength(1);
      await Promise.all(streamStates.map(drainFlushableSnapshot));
      await writer.close();
      await Promise.all(ops);

      expect(getEncryptionKeyForRun).toHaveBeenCalledWith('wrun_parent', {
        deploymentId: 'dpl_parent',
      });
      expect(runsGet).not.toHaveBeenCalled();
    } finally {
      vi.mocked(getWorldLazy).mockImplementation(() => makeMockWorld() as any);
    }
  });

  it('seals forwarded writes to the owner public key with no lookups', async () => {
    // The whole point of carrying the public key in the descriptor: a child on
    // another deployment must be able to write to the parent's stream without
    // fetching the parent run OR its symmetric key. Either lookup would
    // reintroduce the round trip this design removes.
    const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
    const ownerMaterial = new Uint8Array(32).fill(0x2b);
    const ownerKeyPair = await deriveRunKeyPair(ownerMaterial);

    const getEncryptionKeyForRun = vi.fn();
    const runsGet = vi.fn();
    const world = {
      ...makeMockWorld(),
      runs: { get: runsGet },
      getEncryptionKeyForRun,
    } as any;
    vi.mocked(getWorldLazy).mockReturnValue(world);

    try {
      const parentWritable = new WritableStream();
      for (const [sym, value] of [
        [STREAM_NAME_SYMBOL, 'strm_sealedparent'],
        [STREAM_SERVER_RUN_ID_SYMBOL, 'wrun_parent'],
        [STREAM_SERVER_DEPLOYMENT_ID_SYMBOL, 'dpl_parent'],
        [
          STREAM_SERVER_PUBLIC_KEY_SYMBOL,
          bytesToBase64(ownerKeyPair.publicKey),
        ],
      ] as const) {
        Object.defineProperty(parentWritable, sym, { value, writable: false });
      }

      const serialized = await dehydrateStepArguments(
        parentWritable,
        'wrun_child',
        noEncryptionKey
      );
      const ops: Promise<void>[] = [];
      const hydrated = (await hydrateStepArguments(
        serialized,
        'wrun_child',
        noEncryptionKey,
        ops,
        globalThis,
        {},
        'dpl_child'
      )) as WritableStream<string>;

      const writer = hydrated.getWriter();
      await writer.write('sealed-cross-deployment');
      await writer.close();
      await Promise.all(ops);

      // Neither lookup happened — that is the whole win.
      expect(getEncryptionKeyForRun).not.toHaveBeenCalled();
      expect(runsGet).not.toHaveBeenCalled();

      // And the frames really are sealed to the owner: decode what was
      // written to the server and open it with the owner's keypair.
      const written = world.streams.write.mock.calls
        .map((c: any[]) => c[2])
        .filter((c: unknown) => c instanceof Uint8Array) as Uint8Array[];
      expect(written.length).toBeGreaterThan(0);

      const frame = written[0];
      // [4-byte length][encp][sealed...]
      expect(new TextDecoder().decode(frame.subarray(4, 8))).toBe('encp');

      const ownerKeys = runPayloadKeys(
        await importKey(ownerMaterial),
        ownerKeyPair
      );
      const opened = await decryptEnvelope(frame.subarray(4), ownerKeys);
      expect(hydrateData(opened as Uint8Array, {})).toBe(
        'sealed-cross-deployment'
      );
    } finally {
      vi.mocked(getWorldLazy).mockImplementation(() => makeMockWorld() as any);
    }
  });

  it('keeps the owner public key across a workflow -> step forward', async () => {
    // The end-to-end shape is two hops, not one: `start()` hands the parent's
    // writable to the CHILD WORKFLOW, and the child workflow then hands it to
    // the step that actually writes. So the handle is revived and re-serialized
    // in between.
    //
    // The revivers used to re-attach only the stream name, runId and
    // deploymentId, so the owner's public key was silently dropped on that
    // middle hop and the step fell back to fetching the owner's symmetric key
    // — reintroducing exactly the round trip this design removes. Sealing
    // therefore never engaged for `start()`-forwarded streams in practice,
    // even though the single-hop test above passed.
    const ownerMaterial = new Uint8Array(32).fill(0x2b);
    const ownerKeyPair = await deriveRunKeyPair(ownerMaterial);
    const ownerPublicKey = bytesToBase64(ownerKeyPair.publicKey);

    const parentWritable = new WritableStream();
    for (const [sym, value] of [
      [STREAM_NAME_SYMBOL, 'strm_sealedparent'],
      [STREAM_SERVER_RUN_ID_SYMBOL, 'wrun_parent'],
      [STREAM_SERVER_DEPLOYMENT_ID_SYMBOL, 'dpl_parent'],
      [STREAM_SERVER_PUBLIC_KEY_SYMBOL, ownerPublicKey],
    ] as const) {
      Object.defineProperty(parentWritable, sym, { value, writable: false });
    }

    // Hop 1: parent serializes into the child's workflow arguments, and the
    // child's workflow revives the handle.
    const forwarded = await dehydrateWorkflowArguments(
      parentWritable,
      'wrun_child',
      noEncryptionKey
    );
    const inChildWorkflow = (await hydrateWorkflowArguments(
      forwarded,
      'wrun_child',
      noEncryptionKey
    )) as WritableStream<string>;

    // The revived handle must still advertise the owner's key, or hop 2 has
    // nothing to forward.
    expect((inChildWorkflow as any)[STREAM_SERVER_PUBLIC_KEY_SYMBOL]).toBe(
      ownerPublicKey
    );

    // Hop 2: the child workflow passes it to the step that writes. The
    // descriptor the step receives is what decides sealed vs symmetric.
    const toStep = (await dehydrateStepArguments(
      inChildWorkflow,
      'wrun_child',
      noEncryptionKey
    )) as any;

    // The step payload is devalue-encoded bytes, so decode before matching —
    // JSON-stringifying the Uint8Array would just yield a map of byte indices.
    const wire = new TextDecoder().decode(toStep as Uint8Array);
    expect(wire).toContain('encryptionPublicKey');
    expect(wire).toContain(ownerPublicKey);
  });

  it('publishes this run public key when a step revives a workflow-body writable', async () => {
    // `getWritable()` in a workflow body returns a handle with only a name: the
    // workflow VM holds no key material, so nothing can publish the owner key
    // there. The handle reaches a step, and reviving it is the first moment the
    // run's own key is in scope — so that is where the key gets attached.
    //
    // It cannot be done later at serialization time: `start()` dehydrates its
    // arguments with the CHILD's runId and key, so the owner's key is gone by
    // then. This is the shape eve uses — a driver workflow takes a writable in
    // its workflow body and forwards it into per-turn child runs.
    const material = new Uint8Array(32).fill(0x5c);
    const keys = runPayloadKeys(
      await importKey(material),
      await deriveRunKeyPair(material)
    );

    const handle = new WritableStream();
    Object.defineProperty(handle, STREAM_NAME_SYMBOL, {
      value: 'strm_fromworkflowbody',
      writable: false,
    });
    // Deliberately no public-key symbol — that is the case under test.

    const toStep = await dehydrateStepArguments(
      handle,
      'wrun_owner',
      noEncryptionKey
    );
    const ops: Promise<void>[] = [];
    const revived = (await hydrateStepArguments(
      toStep,
      'wrun_owner',
      keys,
      ops,
      globalThis,
      {},
      'dpl_owner'
    )) as WritableStream<string>;

    expect((revived as any)[STREAM_SERVER_PUBLIC_KEY_SYMBOL]).toBe(
      bytesToBase64(keys.keyPair.publicKey)
    );

    // And it survives the forward that `start()` performs, which is what puts
    // the receiving run on the sealed path.
    const forwarded = new TextDecoder().decode(
      (await dehydrateWorkflowArguments(
        revived,
        'wrun_child',
        noEncryptionKey
      )) as Uint8Array
    );
    expect(forwarded).toContain(bytesToBase64(keys.keyPair.publicKey));
  });

  it('does NOT publish its own key when reviving another run stream', async () => {
    // The guard that matters. Advertising our key on a stream someone else owns
    // would make the receiver seal to us, and the real owner could never open
    // what was written.
    const material = new Uint8Array(32).fill(0x5c);
    const keys = runPayloadKeys(
      await importKey(material),
      await deriveRunKeyPair(material)
    );

    const handle = new WritableStream();
    for (const [sym, v] of [
      [STREAM_NAME_SYMBOL, 'strm_someoneelse'],
      [STREAM_SERVER_RUN_ID_SYMBOL, 'wrun_a_different_run'],
    ] as const) {
      Object.defineProperty(handle, sym, { value: v, writable: false });
    }

    const toStep = await dehydrateStepArguments(
      handle,
      'wrun_owner',
      noEncryptionKey
    );
    const ops: Promise<void>[] = [];
    const revived = (await hydrateStepArguments(
      toStep,
      'wrun_owner',
      keys,
      ops,
      globalThis,
      {},
      'dpl_owner'
    )) as WritableStream<string>;

    // Sanity: the foreign owner really did survive, so the assertion below is
    // about the guard and not about a handle that lost its identity.
    expect((revived as any)[STREAM_SERVER_RUN_ID_SYMBOL]).toBe(
      'wrun_a_different_run'
    );
    expect((revived as any)[STREAM_SERVER_PUBLIC_KEY_SYMBOL]).toBeUndefined();
  });

  it('falls back to the symmetric path when the descriptor has no public key', async () => {
    // Descriptors written by older SDKs carry no key; those must keep working.
    const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
    const getEncryptionKeyForRun = vi
      .fn()
      .mockResolvedValue(new Uint8Array(32).fill(7));
    const world = {
      ...makeMockWorld(),
      runs: { get: vi.fn() },
      getEncryptionKeyForRun,
    } as any;
    vi.mocked(getWorldLazy).mockReturnValue(world);

    try {
      const parentWritable = new WritableStream();
      for (const [sym, value] of [
        [STREAM_NAME_SYMBOL, 'strm_nokey'],
        [STREAM_SERVER_RUN_ID_SYMBOL, 'wrun_parent'],
        [STREAM_SERVER_DEPLOYMENT_ID_SYMBOL, 'dpl_parent'],
      ] as const) {
        Object.defineProperty(parentWritable, sym, { value, writable: false });
      }

      const serialized = await dehydrateStepArguments(
        parentWritable,
        'wrun_child',
        noEncryptionKey
      );
      const ops: Promise<void>[] = [];
      const hydrated = (await hydrateStepArguments(
        serialized,
        'wrun_child',
        noEncryptionKey,
        ops,
        globalThis,
        {},
        'dpl_child'
      )) as WritableStream<string>;

      const writer = hydrated.getWriter();
      await writer.write('legacy');
      await writer.close();
      await Promise.all(ops);

      expect(getEncryptionKeyForRun).toHaveBeenCalledWith('wrun_parent', {
        deploymentId: 'dpl_parent',
      });
    } finally {
      vi.mocked(getWorldLazy).mockImplementation(() => makeMockWorld() as any);
    }
  });

  it('keeps nonces unique across sealed frames sharing one content key', async () => {
    // The KEM is amortized per writer, so all frames of one stream share an
    // ephemeral key and content key. Safety therefore rests entirely on the
    // per-frame random nonce: identical plaintext must still produce distinct
    // ciphertext. A counter here would repeat `(key, nonce)` after a reconnect
    // or a durable replay.
    const ownerKeyPair = await deriveRunKeyPair(new Uint8Array(32).fill(0x3c));

    async function writeFrames(count: number): Promise<Uint8Array[]> {
      const frames: Uint8Array[] = [];
      const serialize = getSerializeStream(
        {} as any,
        sealTo(ownerKeyPair.publicKey)
      );
      const read = (async () => {
        const reader = serialize.readable.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          frames.push(value);
        }
      })();
      const writer = serialize.writable.getWriter();
      for (let i = 0; i < count; i++) await writer.write('identical');
      await writer.close();
      await read;
      return frames;
    }

    const frames = await writeFrames(20);
    // Ephemeral public key sits after [4-byte length][encp]: one per stream.
    const ephemerals = new Set(
      frames.map((f) => Array.from(f.subarray(8, 40)).join(','))
    );
    expect(ephemerals.size).toBe(1);
    // But every frame is still distinct, i.e. no nonce was reused.
    expect(new Set(frames.map((f) => Array.from(f).join(','))).size).toBe(20);

    // A second writer incarnation — a reconnect or a replay — must not inherit
    // the first one's content key, so its ephemeral key differs.
    const replayed = await writeFrames(20);
    const replayEphemeral = Array.from(replayed[0].subarray(8, 40)).join(',');
    expect(ephemerals.has(replayEphemeral)).toBe(false);
  });

  it('loads the owner run for forwarded descriptors from older deployments', async () => {
    const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
    const parentRun = {
      runId: 'wrun_parent',
      deploymentId: 'dpl_parent',
    };
    const getEncryptionKeyForRun = vi
      .fn()
      .mockResolvedValue(new Uint8Array(32).fill(9));
    const runsGet = vi.fn().mockResolvedValue(parentRun);
    const world = {
      ...makeMockWorld(),
      runs: { get: runsGet },
      getEncryptionKeyForRun,
    } as any;
    vi.mocked(getWorldLazy).mockReturnValue(world);

    try {
      const legacyWritable = new WritableStream();
      Object.defineProperty(legacyWritable, STREAM_NAME_SYMBOL, {
        value: 'strm_legacyparent',
        writable: false,
      });
      Object.defineProperty(legacyWritable, STREAM_SERVER_RUN_ID_SYMBOL, {
        value: 'wrun_parent',
        writable: false,
      });

      const serialized = await dehydrateStepArguments(
        legacyWritable,
        'wrun_child',
        noEncryptionKey
      );
      const ops: Promise<void>[] = [];
      const hydrated = (await hydrateStepArguments(
        serialized,
        'wrun_child',
        noEncryptionKey,
        ops
      )) as WritableStream<string>;

      const writer = hydrated.getWriter();
      await writer.write('legacy-descriptor');
      await writer.close();
      await Promise.all(ops);

      // Metadata only: the lookup needs the owner's deploymentId, not its
      // payloads (#4645).
      expect(runsGet).toHaveBeenCalledWith('wrun_parent', {
        resolveData: 'none',
      });
      expect(getEncryptionKeyForRun).toHaveBeenCalledWith('wrun_parent', {
        deploymentId: parentRun.deploymentId,
      });
    } finally {
      vi.mocked(getWorldLazy).mockImplementation(() => makeMockWorld() as any);
    }
  });

  describe('forwarded writable key lookup is deferred to the first write', () => {
    /**
     * A descriptor from a deployment that predates deployment ids and public
     * keys on the wire, so the reviver has to fall back to reading the owning
     * run — the request that timed out in #3935.
     */
    const dehydrateLegacyForwardedWritable = (
      dehydrate:
        | typeof dehydrateStepArguments
        | typeof dehydrateWorkflowReturnValue
    ) => {
      const ownerWritable = new WritableStream();
      Object.defineProperty(ownerWritable, STREAM_NAME_SYMBOL, {
        value: 'strm_ownerstream',
        writable: false,
      });
      Object.defineProperty(ownerWritable, STREAM_SERVER_RUN_ID_SYMBOL, {
        value: 'wrun_owner',
        writable: false,
      });
      return dehydrate(ownerWritable, 'wrun_local', noEncryptionKey);
    };

    const installTimingOutWorld = async () => {
      const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
      // The shape `makeRequest` raises on a timed-out read in world-vercel.
      const runsGet = vi
        .fn()
        .mockRejectedValue(
          new WorkflowWorldError(
            'GET /v2/runs/wrun_owner?remoteRefBehavior=resolve timed out after 71779ms',
            { code: 'TIMEOUT' }
          )
        );
      const getEncryptionKeyForRun = vi
        .fn()
        .mockResolvedValue(new Uint8Array(32).fill(5));
      vi.mocked(getWorldLazy).mockReturnValue({
        ...makeMockWorld(),
        runs: { get: runsGet },
        getEncryptionKeyForRun,
      } as any);
      return { runsGet };
    };

    const captureUnhandledRejections = () => {
      const seen: unknown[] = [];
      const onUnhandled = (reason: unknown) => seen.push(reason);
      process.on('unhandledRejection', onUnhandled);
      return {
        messages: () => seen.map((r) => (r as Error)?.message),
        stop: () => process.off('unhandledRejection', onUnhandled),
      };
    };

    /** Give Node a macrotask boundary to run its unhandled-rejection check. */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

    afterEach(async () => {
      const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
      vi.mocked(getWorldLazy).mockImplementation(() => makeMockWorld() as any);
    });

    // Regression test for #3935. Hydrating a payload that merely *contains* a
    // forwarded writable used to start the owner-run read immediately and hand
    // the reviver the unobserved promise. Nothing awaits it until the first
    // write, so a failing lookup crashed the process with an unhandled
    // rejection — even for a caller that never touched the stream.
    it('makes no request and leaves no unhandled rejection when a client hydrates a return value it never writes to', async () => {
      const { runsGet } = await installTimingOutWorld();
      const serialized = await dehydrateLegacyForwardedWritable(
        dehydrateWorkflowReturnValue
      );
      const capture = captureUnhandledRejections();

      try {
        const hydrated = (await hydrateWorkflowReturnValue(
          serialized,
          'wrun_local',
          noEncryptionKey,
          []
        )) as WritableStream<string>;
        await settle();

        expect(hydrated).toBeInstanceOf(WritableStream);
        // The crash in #3935: the lookup's rejection had no handler.
        expect(capture.messages()).toEqual([]);
        // And a stream nobody writes to should make no request at all.
        expect(runsGet).not.toHaveBeenCalled();
      } finally {
        capture.stop();
      }
    });

    it('makes no request and leaves no unhandled rejection when a step hydrates arguments it never writes to', async () => {
      const { runsGet } = await installTimingOutWorld();
      const serialized = await dehydrateLegacyForwardedWritable(
        dehydrateStepArguments
      );
      const capture = captureUnhandledRejections();

      try {
        const hydrated = (await hydrateStepArguments(
          serialized,
          'wrun_local',
          noEncryptionKey,
          []
        )) as WritableStream<string>;
        await settle();

        expect(hydrated).toBeInstanceOf(WritableStream);
        // The crash in #3935: the lookup's rejection had no handler.
        expect(capture.messages()).toEqual([]);
        // And a stream nobody writes to should make no request at all.
        expect(runsGet).not.toHaveBeenCalled();
      } finally {
        capture.stop();
      }
    });

    it('surfaces a failed lookup on the writer that needed the key', async () => {
      const { runsGet } = await installTimingOutWorld();
      const serialized = await dehydrateLegacyForwardedWritable(
        dehydrateStepArguments
      );
      const capture = captureUnhandledRejections();

      try {
        const hydrated = (await hydrateStepArguments(
          serialized,
          'wrun_local',
          noEncryptionKey,
          []
        )) as WritableStream<string>;

        const writer = hydrated.getWriter();
        // `write()` early-acks, so the failure lands on `closed` — catchable,
        // as the world error itself so its retry semantics survive.
        await writer.write('payload').catch(() => {});
        await expect(writer.closed).rejects.toMatchObject({
          name: 'WorkflowWorldError',
          code: 'TIMEOUT',
        });
        expect(runsGet).toHaveBeenCalledTimes(1);

        await settle();
        expect(capture.messages()).toEqual([]);
      } finally {
        capture.stop();
      }
    });

    it('resolves the owner key at most once across many writes', async () => {
      const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
      const runsGet = vi
        .fn()
        .mockResolvedValue({ runId: 'wrun_owner', deploymentId: 'dpl_owner' });
      const getEncryptionKeyForRun = vi
        .fn()
        .mockResolvedValue(new Uint8Array(32).fill(3));
      vi.mocked(getWorldLazy).mockReturnValue({
        ...makeMockWorld(),
        runs: { get: runsGet },
        getEncryptionKeyForRun,
      } as any);

      const serialized = await dehydrateLegacyForwardedWritable(
        dehydrateStepArguments
      );
      const ops: Promise<void>[] = [];
      const hydrated = (await hydrateStepArguments(
        serialized,
        'wrun_local',
        noEncryptionKey,
        ops
      )) as WritableStream<string>;

      const writer = hydrated.getWriter();
      await writer.write('one');
      await writer.write('two');
      await writer.write('three');
      await writer.close();
      await Promise.all(ops);

      expect(runsGet).toHaveBeenCalledTimes(1);
      expect(getEncryptionKeyForRun).toHaveBeenCalledTimes(1);
    });
  });

  it('should work with ReadableStream', async () => {
    const stream = new ReadableStream();
    const serialized = await dehydrateWorkflowArguments(
      stream,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized instanceof Uint8Array).toBe(true);
    // Verify the serialized data contains ReadableStream reference
    const serializedStr = new TextDecoder().decode(serialized);
    expect(serializedStr).toContain('ReadableStream');

    class OurReadableStream {}
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      {
        ReadableStream: OurReadableStream,
      }
    );
    expect(hydrated).toBeInstanceOf(OurReadableStream);
    const streamName = hydrated[STREAM_NAME_SYMBOL];
    expect(streamName).toMatch(/^strm_[0-9A-Z]{26}$/);
  });

  it('should work with Headers', async () => {
    const headers = new Headers();
    headers.set('foo', 'bar');
    headers.append('set-cookie', 'a');
    headers.append('set-cookie', 'b');
    const serialized = await dehydrateWorkflowArguments(
      headers,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        72,
        101,
        97,
        100,
        101,
        114,
        115,
        34,
        44,
        49,
        93,
        44,
        91,
        50,
        44,
        53,
        44,
        56,
        93,
        44,
        91,
        51,
        44,
        52,
        93,
        44,
        34,
        102,
        111,
        111,
        34,
        44,
        34,
        98,
        97,
        114,
        34,
        44,
        91,
        54,
        44,
        55,
        93,
        44,
        34,
        115,
        101,
        116,
        45,
        99,
        111,
        111,
        107,
        105,
        101,
        34,
        44,
        34,
        97,
        34,
        44,
        91,
        54,
        44,
        57,
        93,
        44,
        34,
        98,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    expect(hydrated).toBeInstanceOf(Headers);
    expect(hydrated.get('foo')).toEqual('bar');
    expect(hydrated.get('set-cookie')).toEqual('a, b');
  });

  it('should work with Response', async () => {
    const response = new Response('Hello, world!', {
      status: 202,
      statusText: 'Custom',
      headers: new Headers([
        ['foo', 'bar'],
        ['set-cookie', 'a'],
        ['set-cookie', 'b'],
      ]),
    });
    const serialized = await dehydrateWorkflowArguments(
      response,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized instanceof Uint8Array).toBe(true);
    // Verify the serialized data contains Response reference
    const serializedStr = new TextDecoder().decode(serialized);
    expect(serializedStr).toContain('Response');
    expect(serializedStr).toContain('ReadableStream');

    class OurResponse {
      public headers;
      public body;
      constructor(body, init) {
        this.body = body || init.body;
        this.headers = init.headers;
      }
    }
    class OurReadableStream {}
    class OurHeaders {}
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      {
        Headers: OurHeaders,
        Response: OurResponse,
        ReadableStream: OurReadableStream,
      }
    );
    expect(hydrated).toBeInstanceOf(OurResponse);
    expect(hydrated.headers).toBeInstanceOf(OurHeaders);
    expect(hydrated.body).toBeInstanceOf(OurReadableStream);
    // Verify stream name is generated correctly
    const bodyStreamName = hydrated.body[STREAM_NAME_SYMBOL];
    expect(bodyStreamName).toMatch(/^strm_[0-9A-Z]{26}$/);
  });

  // Nitro's `fast-response` polyfill replaces `globalThis.Response` with
  // srvx's `FastResponse`, which extends the native class by prototype
  // linking (`Object.setPrototypeOf`). `fetch()` still returns native
  // responses, which don't carry the subclass's prototype.
  describe('when globalThis.Response is replaced with a subclass', () => {
    const NativeResponse = globalThis.Response;
    function FastResponse(
      this: unknown,
      body?: BodyInit | null,
      init?: ResponseInit
    ) {
      return Reflect.construct(NativeResponse, [body, init], FastResponse);
    }
    Object.setPrototypeOf(FastResponse, NativeResponse);
    FastResponse.prototype = Object.create(NativeResponse.prototype, {
      constructor: { value: FastResponse, writable: true, configurable: true },
    });

    afterEach(() => {
      globalThis.Response = NativeResponse;
    });

    it('serializes a native Response returned from a step', async () => {
      const response = new NativeResponse('{"id":1}', {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
      globalThis.Response = FastResponse as unknown as typeof Response;
      expect(response instanceof FastResponse).toBe(false);

      const serialized = await dehydrateStepReturnValue(
        response,
        mockRunId,
        noEncryptionKey,
        []
      );
      const wire = new TextDecoder().decode(serialized as Uint8Array);
      expect(wire).toContain('Response');

      const hydrated = (await hydrateStepReturnValue(
        serialized,
        mockRunId,
        noEncryptionKey
      )) as Response;
      expect(hydrated.status).toBe(201);
      expect(hydrated.headers.get('content-type')).toBe('application/json');
    });

    it("still serializes the subclass's own instances", async () => {
      globalThis.Response = FastResponse as unknown as typeof Response;
      const response = new (FastResponse as unknown as typeof Response)('ok', {
        status: 202,
      });

      const serialized = await dehydrateStepReturnValue(
        response,
        mockRunId,
        noEncryptionKey,
        []
      );
      const hydrated = (await hydrateStepReturnValue(
        serialized,
        mockRunId,
        noEncryptionKey
      )) as Response;
      expect(hydrated.status).toBe(202);
    });
  });

  it('should work with URLSearchParams', async () => {
    const params = new URLSearchParams('a=1&b=2&a=3');

    const serialized = await dehydrateWorkflowArguments(
      params,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        85,
        82,
        76,
        83,
        101,
        97,
        114,
        99,
        104,
        80,
        97,
        114,
        97,
        109,
        115,
        34,
        44,
        49,
        93,
        44,
        34,
        97,
        61,
        49,
        38,
        98,
        61,
        50,
        38,
        97,
        61,
        51,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;
    expect(runInContext('val instanceof URLSearchParams', context)).toBe(true);
    expect(hydrated.getAll('a')).toEqual(['1', '3']);
    expect(hydrated.getAll('b')).toEqual(['2']);
    expect(hydrated.toString()).toEqual('a=1&b=2&a=3');
    expect(Array.from(hydrated.entries())).toEqual([
      ['a', '1'],
      ['b', '2'],
      ['a', '3'],
    ]);
  });

  it('should work with empty URLSearchParams', async () => {
    const params = new URLSearchParams();

    const serialized = await dehydrateWorkflowArguments(
      params,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        85,
        82,
        76,
        83,
        101,
        97,
        114,
        99,
        104,
        80,
        97,
        114,
        97,
        109,
        115,
        34,
        44,
        49,
        93,
        44,
        34,
        46,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;
    expect(runInContext('val instanceof URLSearchParams', context)).toBe(true);
    expect(hydrated.toString()).toEqual('');
    expect(Array.from(hydrated.entries())).toEqual([]);
  });

  it('should work with empty ArrayBuffer', async () => {
    const buffer = new ArrayBuffer(0);

    const serialized = await dehydrateWorkflowArguments(
      buffer,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        65,
        114,
        114,
        97,
        121,
        66,
        117,
        102,
        102,
        101,
        114,
        34,
        44,
        49,
        93,
        44,
        34,
        46,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;
    expect(runInContext('val instanceof ArrayBuffer', context)).toBe(true);
    expect(hydrated.byteLength).toEqual(0);
  });

  it('should work with empty Uint8Array', async () => {
    const array = new Uint8Array(0);

    const serialized = await dehydrateWorkflowArguments(
      array,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        85,
        105,
        110,
        116,
        56,
        65,
        114,
        114,
        97,
        121,
        34,
        44,
        49,
        93,
        44,
        34,
        46,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;
    expect(runInContext('val instanceof Uint8Array', context)).toBe(true);
    expect(hydrated.length).toEqual(0);
    expect(hydrated.byteLength).toEqual(0);
  });

  it('should work with empty Int32Array', async () => {
    const array = new Int32Array(0);

    const serialized = await dehydrateWorkflowArguments(
      array,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        73,
        110,
        116,
        51,
        50,
        65,
        114,
        114,
        97,
        121,
        34,
        44,
        49,
        93,
        44,
        34,
        46,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;
    expect(runInContext('val instanceof Int32Array', context)).toBe(true);
    expect(hydrated.length).toEqual(0);
    expect(hydrated.byteLength).toEqual(0);
  });

  it('should work with empty Float64Array', async () => {
    const array = new Float64Array(0);

    const serialized = await dehydrateWorkflowArguments(
      array,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(serialized).toMatchInlineSnapshot(`
      Uint8Array [
        100,
        101,
        118,
        108,
        91,
        91,
        34,
        70,
        108,
        111,
        97,
        116,
        54,
        52,
        65,
        114,
        114,
        97,
        121,
        34,
        44,
        49,
        93,
        44,
        34,
        46,
        34,
        93,
      ]
    `);

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    vmGlobalThis.val = hydrated;
    expect(runInContext('val instanceof Float64Array', context)).toBe(true);
    expect(hydrated.length).toEqual(0);
    expect(hydrated.byteLength).toEqual(0);
  });

  it('should work with Request (without responseWritable)', async () => {
    // Mock STABLE_ULID to return a deterministic value
    const originalStableUlid = (globalThis as any)[STABLE_ULID];
    (globalThis as any)[STABLE_ULID] = () => '01ARZ3NDEKTSV4RRFFQ69G5FA1';

    try {
      const request = new Request('https://example.com/api', {
        method: 'POST',
        headers: new Headers([
          ['content-type', 'application/json'],
          ['x-custom', 'value'],
        ]),
        body: 'Hello, world!',
        duplex: 'half',
      } as RequestInit);

      const serialized = await dehydrateWorkflowArguments(
        request,
        mockRunId,
        noEncryptionKey,
        []
      );
      expect(serialized).toMatchInlineSnapshot(`
        Uint8Array [
          100,
          101,
          118,
          108,
          91,
          91,
          34,
          82,
          101,
          113,
          117,
          101,
          115,
          116,
          34,
          44,
          49,
          93,
          44,
          123,
          34,
          109,
          101,
          116,
          104,
          111,
          100,
          34,
          58,
          50,
          44,
          34,
          117,
          114,
          108,
          34,
          58,
          51,
          44,
          34,
          104,
          101,
          97,
          100,
          101,
          114,
          115,
          34,
          58,
          52,
          44,
          34,
          98,
          111,
          100,
          121,
          34,
          58,
          49,
          50,
          44,
          34,
          100,
          117,
          112,
          108,
          101,
          120,
          34,
          58,
          49,
          54,
          125,
          44,
          34,
          80,
          79,
          83,
          84,
          34,
          44,
          34,
          104,
          116,
          116,
          112,
          115,
          58,
          47,
          47,
          101,
          120,
          97,
          109,
          112,
          108,
          101,
          46,
          99,
          111,
          109,
          47,
          97,
          112,
          105,
          34,
          44,
          91,
          34,
          72,
          101,
          97,
          100,
          101,
          114,
          115,
          34,
          44,
          53,
          93,
          44,
          91,
          54,
          44,
          57,
          93,
          44,
          91,
          55,
          44,
          56,
          93,
          44,
          34,
          99,
          111,
          110,
          116,
          101,
          110,
          116,
          45,
          116,
          121,
          112,
          101,
          34,
          44,
          34,
          97,
          112,
          112,
          108,
          105,
          99,
          97,
          116,
          105,
          111,
          110,
          47,
          106,
          115,
          111,
          110,
          34,
          44,
          91,
          49,
          48,
          44,
          49,
          49,
          93,
          44,
          34,
          120,
          45,
          99,
          117,
          115,
          116,
          111,
          109,
          34,
          44,
          34,
          118,
          97,
          108,
          117,
          101,
          34,
          44,
          91,
          34,
          82,
          101,
          97,
          100,
          97,
          98,
          108,
          101,
          83,
          116,
          114,
          101,
          97,
          109,
          34,
          44,
          49,
          51,
          93,
          44,
          123,
          34,
          110,
          97,
          109,
          101,
          34,
          58,
          49,
          52,
          44,
          34,
          116,
          121,
          112,
          101,
          34,
          58,
          49,
          53,
          125,
          44,
          34,
          115,
          116,
          114,
          109,
          95,
          48,
          49,
          65,
          82,
          90,
          51,
          78,
          68,
          69,
          75,
          84,
          83,
          86,
          52,
          82,
          82,
          70,
          70,
          81,
          54,
          57,
          71,
          53,
          70,
          65,
          49,
          34,
          44,
          34,
          98,
          121,
          116,
          101,
          115,
          34,
          44,
          34,
          104,
          97,
          108,
          102,
          34,
          93,
        ]
      `);

      class OurRequest {
        public method;
        public url;
        public headers;
        public body;
        public duplex;
        constructor(url, init) {
          this.method = init.method;
          this.url = url;
          this.headers = init.headers;
          this.body = init.body;
          this.duplex = init.duplex;
        }
      }
      class OurReadableStream {}
      class OurHeaders {}
      const hydrated = await hydrateWorkflowArguments(
        serialized,
        mockRunId,
        noEncryptionKey,
        {
          Request: OurRequest,
          Headers: OurHeaders,
          ReadableStream: OurReadableStream,
        }
      );
      expect(hydrated).toBeInstanceOf(OurRequest);
      expect(hydrated.method).toBe('POST');
      expect(hydrated.url).toBe('https://example.com/api');
      expect(hydrated.headers).toBeInstanceOf(OurHeaders);
      expect(hydrated.body).toBeInstanceOf(OurReadableStream);
      expect(hydrated.duplex).toBe('half');
    } finally {
      (globalThis as any)[STABLE_ULID] = originalStableUlid;
    }
  });

  it('should work with Request (with responseWritable)', async () => {
    // Mock STABLE_ULID to return deterministic values
    const originalStableUlid = (globalThis as any)[STABLE_ULID];
    let ulidCounter = 0;
    (globalThis as any)[STABLE_ULID] = () => {
      const ulids = [
        '01ARZ3NDEKTSV4RRFFQ69G5FA1',
        '01ARZ3NDEKTSV4RRFFQ69G5FA2',
      ] as const;
      return ulids[ulidCounter++];
    };

    try {
      const request = new Request('https://example.com/webhook', {
        method: 'POST',
        headers: new Headers({ 'content-type': 'application/json' }),
        body: 'webhook payload',
        duplex: 'half',
      } as RequestInit);

      // Simulate webhook behavior by attaching a responseWritable stream
      const responseWritable = new WritableStream();
      request[Symbol.for('WEBHOOK_RESPONSE_WRITABLE')] = responseWritable;

      const serialized = await dehydrateWorkflowArguments(
        request,
        mockRunId,
        noEncryptionKey,
        []
      );
      expect(serialized).toMatchInlineSnapshot(`
        Uint8Array [
          100,
          101,
          118,
          108,
          91,
          91,
          34,
          82,
          101,
          113,
          117,
          101,
          115,
          116,
          34,
          44,
          49,
          93,
          44,
          123,
          34,
          109,
          101,
          116,
          104,
          111,
          100,
          34,
          58,
          50,
          44,
          34,
          117,
          114,
          108,
          34,
          58,
          51,
          44,
          34,
          104,
          101,
          97,
          100,
          101,
          114,
          115,
          34,
          58,
          52,
          44,
          34,
          98,
          111,
          100,
          121,
          34,
          58,
          57,
          44,
          34,
          100,
          117,
          112,
          108,
          101,
          120,
          34,
          58,
          49,
          51,
          44,
          34,
          114,
          101,
          115,
          112,
          111,
          110,
          115,
          101,
          87,
          114,
          105,
          116,
          97,
          98,
          108,
          101,
          34,
          58,
          49,
          52,
          125,
          44,
          34,
          80,
          79,
          83,
          84,
          34,
          44,
          34,
          104,
          116,
          116,
          112,
          115,
          58,
          47,
          47,
          101,
          120,
          97,
          109,
          112,
          108,
          101,
          46,
          99,
          111,
          109,
          47,
          119,
          101,
          98,
          104,
          111,
          111,
          107,
          34,
          44,
          91,
          34,
          72,
          101,
          97,
          100,
          101,
          114,
          115,
          34,
          44,
          53,
          93,
          44,
          91,
          54,
          93,
          44,
          91,
          55,
          44,
          56,
          93,
          44,
          34,
          99,
          111,
          110,
          116,
          101,
          110,
          116,
          45,
          116,
          121,
          112,
          101,
          34,
          44,
          34,
          97,
          112,
          112,
          108,
          105,
          99,
          97,
          116,
          105,
          111,
          110,
          47,
          106,
          115,
          111,
          110,
          34,
          44,
          91,
          34,
          82,
          101,
          97,
          100,
          97,
          98,
          108,
          101,
          83,
          116,
          114,
          101,
          97,
          109,
          34,
          44,
          49,
          48,
          93,
          44,
          123,
          34,
          110,
          97,
          109,
          101,
          34,
          58,
          49,
          49,
          44,
          34,
          116,
          121,
          112,
          101,
          34,
          58,
          49,
          50,
          125,
          44,
          34,
          115,
          116,
          114,
          109,
          95,
          48,
          49,
          65,
          82,
          90,
          51,
          78,
          68,
          69,
          75,
          84,
          83,
          86,
          52,
          82,
          82,
          70,
          70,
          81,
          54,
          57,
          71,
          53,
          70,
          65,
          49,
          34,
          44,
          34,
          98,
          121,
          116,
          101,
          115,
          34,
          44,
          34,
          104,
          97,
          108,
          102,
          34,
          44,
          91,
          34,
          87,
          114,
          105,
          116,
          97,
          98,
          108,
          101,
          83,
          116,
          114,
          101,
          97,
          109,
          34,
          44,
          49,
          53,
          93,
          44,
          123,
          34,
          110,
          97,
          109,
          101,
          34,
          58,
          49,
          54,
          125,
          44,
          34,
          115,
          116,
          114,
          109,
          95,
          48,
          49,
          65,
          82,
          90,
          51,
          78,
          68,
          69,
          75,
          84,
          83,
          86,
          52,
          82,
          82,
          70,
          70,
          81,
          54,
          57,
          71,
          53,
          70,
          65,
          50,
          34,
          93,
        ]
      `);

      class OurRequest {
        public method;
        public url;
        public headers;
        public body;
        public duplex;
        public responseWritable;
        public respondWith;
        constructor(url, init) {
          this.method = init.method;
          this.url = url;
          this.headers = init.headers;
          this.body = init.body;
          this.duplex = init.duplex;
        }
      }
      class OurReadableStream {}
      class OurWritableStream {}
      class OurHeaders {}
      const hydrated = await hydrateWorkflowArguments(
        serialized,
        mockRunId,
        noEncryptionKey,
        {
          Request: OurRequest,
          Headers: OurHeaders,
          ReadableStream: OurReadableStream,
          WritableStream: OurWritableStream,
        }
      );
      expect(hydrated).toBeInstanceOf(OurRequest);
      expect(hydrated.method).toBe('POST');
      expect(hydrated.url).toBe('https://example.com/webhook');
      expect(hydrated.headers).toBeInstanceOf(OurHeaders);
      expect(hydrated.body).toBeInstanceOf(OurReadableStream);
      expect(hydrated.duplex).toBe('half');
      // responseWritable should be moved to the symbol
      expect(hydrated.responseWritable).toBeUndefined();
      expect(hydrated[Symbol.for('WEBHOOK_RESPONSE_WRITABLE')]).toBeInstanceOf(
        OurWritableStream
      );
      // respondWith should throw an error when called from workflow context
      expect(hydrated.respondWith).toBeInstanceOf(Function);
      expect(() => hydrated.respondWith()).toThrow(
        '`respondWith()` must be called from within a step function'
      );
    } finally {
      (globalThis as any)[STABLE_ULID] = originalStableUlid;
    }
  });

  it('separates producer uploads from workflow readback pipes', async () => {
    const request = new Request('https://example.com/webhook', {
      method: 'POST',
      body: 'webhook payload',
      duplex: 'half',
    } as RequestInit);
    request[Symbol.for('WEBHOOK_RESPONSE_WRITABLE')] = new WritableStream();
    const uploadOps: Promise<void>[] = [];
    const readbackOps: Promise<void>[] = [];

    await dehydrateStepReturnValue(
      request,
      mockRunId,
      noEncryptionKey,
      uploadOps,
      globalThis,
      false,
      false,
      false,
      undefined,
      readbackOps
    );

    // The request body is producer -> workflow and must finish before the
    // event commit. The manual response writable is workflow -> producer and
    // cannot finish until after the workflow has been woken.
    expect(uploadOps).toHaveLength(1);
    expect(readbackOps).toHaveLength(1);
    await Promise.allSettled([...uploadOps, ...readbackOps]);
  });

  it('should throw error for an unsupported type', async () => {
    class Foo {}
    let err: WorkflowRuntimeError | undefined;
    try {
      await dehydrateWorkflowArguments(
        new Foo(),
        mockRunId,
        noEncryptionKey,
        []
      );
    } catch (err_) {
      err = err_ as WorkflowRuntimeError;
    }
    expect(err).toBeDefined();
    expect(err?.message).toContain(
      // Hint text comes from `formatSerializationError` and now points at
      // the foundations docs instead of a hardcoded type list. See
      // packages/core/src/serialization/errors.ts.
      `Ensure you're passing workflow serializable types. Check the serialization docs to see what's serializable: https://workflow-sdk.dev/docs/foundations/serialization`
    );
  });
});

describe('workflow return value', () => {
  it('should throw error for an unsupported type', async () => {
    class Foo {}
    let err: WorkflowRuntimeError | undefined;
    try {
      await dehydrateWorkflowReturnValue(new Foo(), mockRunId, noEncryptionKey);
    } catch (err_) {
      err = err_ as WorkflowRuntimeError;
    }
    expect(err).toBeDefined();
    expect(err?.message).toContain(
      `Ensure you're returning workflow serializable types. Check the serialization docs to see what's serializable: https://workflow-sdk.dev/docs/foundations/serialization`
    );
  });
});

describe('step arguments', () => {
  it('should throw error for an unsupported type', async () => {
    class Foo {}
    let err: WorkflowRuntimeError | undefined;
    try {
      await dehydrateStepArguments(
        new Foo(),
        mockRunId,
        noEncryptionKey,
        globalThis
      );
    } catch (err_) {
      err = err_ as WorkflowRuntimeError;
    }
    expect(err).toBeDefined();
    expect(err?.message).toContain(
      // Hint text comes from `formatSerializationError` and now points at
      // the foundations docs instead of a hardcoded type list. See
      // packages/core/src/serialization/errors.ts.
      `Ensure you're passing workflow serializable types. Check the serialization docs to see what's serializable: https://workflow-sdk.dev/docs/foundations/serialization`
    );
  });
});

describe('cross-VM Error serialization', () => {
  // Create a VM context that mimics the real workflow VM setup (with
  // Request/Response/ReadableStream/WritableStream from the host context)
  const { context, globalThis: vmGlobalThis } = createContext({
    seed: 'test-error',
    fixedTimestamp: 1714857600000,
  });
  // The real workflow VM (workflow.ts) sets these on vmGlobalThis.
  // Without them, other reducers would throw on `instanceof` checks.
  vmGlobalThis.Request = globalThis.Request;
  vmGlobalThis.Response = globalThis.Response;
  vmGlobalThis.ReadableStream = globalThis.ReadableStream;
  vmGlobalThis.WritableStream = globalThis.WritableStream;

  it('should serialize a host-context Error when using VM globalThis', async () => {
    // This simulates the scenario where an Error (created in the host
    // context) is passed as an argument to a step function. The serialization
    // uses VM's globalThis, so `instanceof vmGlobal.Error` would fail for
    // host-context errors. Using types.isNativeError() fixes this.
    //
    // The custom `name` is intentionally NOT one of the dedicated subclass
    // names (FatalError, RetryableError, TypeError, …) so the value falls
    // through to the generic Error reducer, which is the path under test.
    const hostError = new Error('host error');
    hostError.name = 'CustomError';

    const serialized = await dehydrateStepArguments(
      [hostError],
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );

    const ops: Promise<void>[] = [];
    const hydrated = await hydrateStepArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      ops,
      vmGlobalThis
    );

    // The reviver creates errors with `new global.Error()` (VM's Error),
    // so `instanceof` against the host Error fails. Check duck-type instead.
    expect((hydrated[0] as Error).name).toBe('CustomError');
    expect((hydrated[0] as Error).message).toBe('host error');
    // Verify it's an instance of the VM's Error
    vmGlobalThis.__testVal = hydrated[0];
    expect(runInContext('__testVal instanceof Error', context)).toBe(true);
  });

  it('should serialize a VM-context Error when using VM globalThis', async () => {
    // See note on the previous test about the custom `name` being
    // intentionally chosen to bypass the dedicated subclass reducers.
    const vmError = runInContext(
      '(() => { const e = new Error("vm error"); e.name = "CustomError"; return e; })()',
      context
    );

    const serialized = await dehydrateStepArguments(
      [vmError],
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );

    const ops: Promise<void>[] = [];
    const hydrated = await hydrateStepArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      ops,
      vmGlobalThis
    );

    // The reviver creates errors with `new global.Error()` (VM's Error),
    // so `instanceof` against the host Error fails. Check duck-type instead.
    expect((hydrated[0] as Error).name).toBe('CustomError');
    expect((hydrated[0] as Error).message).toBe('vm error');
    // Verify it's an instance of the VM's Error
    vmGlobalThis.__testVal = hydrated[0];
    expect(runInContext('__testVal instanceof Error', context)).toBe(true);
  });

  it('should serialize Error subclass from host context through workflow reducers', async () => {
    // User-defined subclass with a non-special `name` so the value flows
    // through the generic Error reducer (which uses `new global.Error(...)`)
    // rather than one of the dedicated subclass reducers.
    class CustomError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'CustomError';
      }
    }
    const error = new CustomError('step failed');

    const serialized = await dehydrateStepArguments(
      { error },
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      ops,
      vmGlobalThis
    )) as { error: Error };

    // The reviver creates errors with `new global.Error()` (VM's Error)
    expect(hydrated.error.name).toBe('CustomError');
    expect(hydrated.error.message).toBe('step failed');
    // Verify it's an instance of the VM's Error
    vmGlobalThis.__testVal = hydrated.error;
    expect(runInContext('__testVal instanceof Error', context)).toBe(true);
  });
});

describe('step return value', () => {
  it('should throw error for an unsupported type', async () => {
    class Foo {}
    let err: WorkflowRuntimeError | undefined;
    try {
      await dehydrateStepReturnValue(new Foo(), mockRunId, noEncryptionKey, []);
    } catch (err_) {
      err = err_ as WorkflowRuntimeError;
    }

    expect(err).toBeDefined();
    expect(err?.message).toContain(
      `Ensure you're returning workflow serializable types. Check the serialization docs to see what's serializable: https://workflow-sdk.dev/docs/foundations/serialization`
    );
  });
});

describe('DataView serialization', () => {
  /**
   * A step that returns a `DataView` must persist the bytes that view spans
   * and nothing else.
   *
   * Left to devalue's built-in `DataView` encoding, the payload is the whole
   * backing `ArrayBuffer` plus the view's offset and length. Node hands out
   * small `Buffer`s as windows onto a shared 8 KiB pool, so "the whole
   * backing buffer" for a `DataView` over a `Buffer.allocUnsafe(n)` is a
   * slab of unrelated prior allocations — and a step return is written to
   * the run's event log, where it outlives the process that leaked it.
   */
  it('writes only the viewed bytes of a pooled DataView to a step return', async () => {
    // A neighbour in the pool, allocated first so the pool offset the view
    // lands on sits after it. `Buffer.allocUnsafe` does not zero what it
    // hands back, so these bytes are exactly the kind of residue that must
    // not reach the event log.
    const neighbour = Buffer.allocUnsafe(256);
    neighbour.fill('SECRET-POOL-RESIDUE-');

    const viewed = Buffer.allocUnsafe(4);
    viewed.set([1, 2, 3, 4]);
    const dataView = new DataView(
      viewed.buffer,
      viewed.byteOffset,
      viewed.byteLength
    );

    // Precondition: this really is a pooled view, not a standalone buffer.
    // Without it a passing assertion below would prove nothing.
    expect(dataView.buffer.byteLength).toBeGreaterThan(dataView.byteLength);

    const serialized = (await dehydrateStepReturnValue(
      dataView,
      mockRunId,
      noEncryptionKey,
      []
    )) as Uint8Array;

    const wire = new TextDecoder().decode(serialized);
    expect(wire).not.toContain('ArrayBuffer');
    // Every byte of the payload is accounted for by the four viewed bytes:
    // base64 of the pool would be several KiB of it.
    expect(wire).toBe('devl[["DataViewBytes",1],"AQIDBA=="]');

    const hydrated = (await hydrateStepReturnValue(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as DataView;

    expect(hydrated).toBeInstanceOf(DataView);
    expect(hydrated.byteOffset).toBe(0);
    expect(hydrated.byteLength).toBe(4);
    expect(hydrated.buffer.byteLength).toBe(4);
    expect([...new Uint8Array(hydrated.buffer)]).toEqual([1, 2, 3, 4]);
  });

  it('writes only the viewed window of a subview onto a larger buffer', async () => {
    const backing = new Uint8Array(64);
    for (let i = 0; i < backing.length; i++) backing[i] = i;
    const dataView = new DataView(backing.buffer, 8, 4);

    const serialized = (await dehydrateStepReturnValue(
      dataView,
      mockRunId,
      noEncryptionKey,
      []
    )) as Uint8Array;

    const hydrated = (await hydrateStepReturnValue(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as DataView;

    expect([...new Uint8Array(hydrated.buffer)]).toEqual([8, 9, 10, 11]);
    expect(hydrated.getUint8(0)).toBe(8);
    expect(hydrated.getUint8(3)).toBe(11);
  });

  it('round-trips a zero-length DataView', async () => {
    const serialized = await dehydrateStepReturnValue(
      new DataView(new ArrayBuffer(8), 4, 0),
      mockRunId,
      noEncryptionKey,
      []
    );

    const hydrated = (await hydrateStepReturnValue(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as DataView;

    expect(hydrated).toBeInstanceOf(DataView);
    expect(hydrated.byteLength).toBe(0);
    expect(hydrated.buffer.byteLength).toBe(0);
  });

  it('revives into the workflow VM realm', async () => {
    const { globalThis: vmGlobalThis, context } = createContext({
      seed: 'test',
      fixedTimestamp: 1714857600000,
    });

    const serialized = await dehydrateStepReturnValue(
      new DataView(new Uint8Array([9, 8, 7]).buffer),
      mockRunId,
      noEncryptionKey,
      []
    );

    vmGlobalThis.val = await hydrateStepReturnValue(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );

    expect(runInContext('val instanceof DataView', context)).toBe(true);
    expect(runInContext('val.byteLength', context)).toBe(3);
    expect(runInContext('val.getUint8(0)', context)).toBe(9);
  });

  it('revives a pre-existing DataView payload with its bounds', async () => {
    // devalue's built-in encoding: a reference to the whole backing
    // ArrayBuffer, with the subview bounds alongside it. This is what is
    // already in event logs, and the tuple below records the two bytes
    // [2, 3] of a four-byte buffer.
    //
    // devalue skips its built-in branch for any tag that has a custom
    // reviver, and hands a custom reviver the hydrated referent rather than
    // the tuple — so a reviver registered under `DataView` could not see
    // `1, 2` and would widen this back to the whole buffer. That is why the
    // new encoding uses its own tag; this pins that the old one is
    // untouched.
    const legacy = [
      ['DataView', 1, 1, 2],
      ['ArrayBuffer', 2],
      Buffer.from([1, 2, 3, 4]).toString('base64'),
    ];

    const hydrated = hydrateData(legacy, getCommonRevivers()) as DataView;

    expect(hydrated).toBeInstanceOf(DataView);
    expect(hydrated.byteOffset).toBe(1);
    expect(hydrated.byteLength).toBe(2);
    expect(hydrated.getUint8(0)).toBe(2);
    expect(hydrated.getUint8(1)).toBe(3);
  });

  it('keeps the old and new encodings distinguishable on the wire', async () => {
    const serialized = (await dehydrateStepReturnValue(
      new DataView(new Uint8Array([1, 2, 3, 4]).buffer, 1, 2),
      mockRunId,
      noEncryptionKey,
      []
    )) as Uint8Array;

    // The reducer claims the value before devalue's built-in DataView
    // branch can run, so the built-in tag never appears in a new payload
    // and cannot collide with the tuples already in event logs.
    const wire = new TextDecoder().decode(serialized);
    expect(wire).toBe('devl[["DataViewBytes",1],"AgM="]');
  });
});

describe.skipIf(typeof Float16Array !== 'function')(
  'unclaimed typed array serialization',
  () => {
    /**
     * No reducer claims `Float16Array`, so it reaches devalue's built-in
     * typed-array encoding, which emits the view's whole backing buffer plus
     * offset/length. The hardened `viewInfo` operation must hand devalue only
     * the viewed bytes, or a view onto Node's shared `Buffer` pool leaks
     * unrelated allocations into the event log. See the `DataView` tests
     * above for the same hazard on a claimed type.
     */
    it('writes only the viewed bytes of a pooled Float16Array to a step return', async () => {
      const neighbour = Buffer.allocUnsafe(256);
      neighbour.fill('SECRET-POOL-RESIDUE-');

      const viewed = Buffer.allocUnsafe(4);
      viewed.set([0x00, 0x3c, 0x00, 0x40]); // 1.0, 2.0 as little-endian f16
      const f16 = new Float16Array(viewed.buffer, viewed.byteOffset, 2);

      // Precondition: really a pooled view.
      expect(f16.buffer.byteLength).toBeGreaterThan(f16.byteLength);

      const serialized = (await dehydrateStepReturnValue(
        f16,
        mockRunId,
        noEncryptionKey,
        []
      )) as Uint8Array;

      const wire = new TextDecoder().decode(serialized);
      expect(wire).not.toContain(Buffer.from('SECRET').toString('base64'));
      expect(wire).toBe(
        `devl[["Float16Array",1],["ArrayBuffer",2],"${Buffer.from([0x00, 0x3c, 0x00, 0x40]).toString('base64')}"]`
      );

      const hydrated = (await hydrateStepReturnValue(
        serialized,
        mockRunId,
        noEncryptionKey
      )) as Float16Array;

      expect(hydrated).toBeInstanceOf(Float16Array);
      expect(hydrated.byteOffset).toBe(0);
      expect(hydrated.buffer.byteLength).toBe(4);
      expect([...hydrated]).toEqual([1, 2]);
    });

    it('round-trips a Float16Array that spans its whole buffer', async () => {
      const f16 = new Float16Array([0.5, -1, 65504]);
      const serialized = await dehydrateStepReturnValue(
        f16,
        mockRunId,
        noEncryptionKey,
        []
      );
      const hydrated = (await hydrateStepReturnValue(
        serialized,
        mockRunId,
        noEncryptionKey
      )) as Float16Array;
      expect([...hydrated]).toEqual([0.5, -1, 65504]);
    });

    it('round-trips a zero-length Float16Array subview', async () => {
      const serialized = await dehydrateStepReturnValue(
        new Float16Array(new ArrayBuffer(8), 4, 0),
        mockRunId,
        noEncryptionKey,
        []
      );
      const hydrated = (await hydrateStepReturnValue(
        serialized,
        mockRunId,
        noEncryptionKey
      )) as Float16Array;
      expect(hydrated).toBeInstanceOf(Float16Array);
      expect(hydrated.length).toBe(0);
      expect(hydrated.buffer.byteLength).toBe(0);
    });
  }
);

describe('step function serialization', () => {
  const { globalThis: vmGlobalThis } = createContext({
    seed: 'test',
    fixedTimestamp: 1714857600000,
  });

  it('should detect step function by checking for stepId property', () => {
    const stepName = 'myStep';
    const stepFn = async (x: number) => x * 2;

    // Attach stepId like useStep() does
    Object.defineProperty(stepFn, 'stepId', {
      value: stepName,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Verify the property is attached correctly
    expect((stepFn as any).stepId).toBe(stepName);
  });

  it('should not have stepId on regular functions', () => {
    const regularFn = async (x: number) => x * 2;

    // Regular functions should not have stepId
    expect((regularFn as any).stepId).toBeUndefined();
  });

  it('should lookup registered step function by name', () => {
    const stepName = 'myRegisteredStep';
    const stepFn = async (x: number) => x * 2;

    // Register the step function
    registerStepFunction(stepName, stepFn);

    // Should be retrievable by name
    const retrieved = getStepFunction(stepName);
    expect(retrieved).toBe(stepFn);
  });

  it('should return undefined for non-existent registered step function', () => {
    const retrieved = getStepFunction('nonExistentStep');
    expect(retrieved).toBeUndefined();
  });

  it('should lookup builtin response step by bare ID alias', () => {
    const registeredStepId =
      'step//workflow/internal/builtins@4.2.0-beta.71//__builtin_response_text';
    const stepFn = async () => 'ok';

    registerStepFunction(registeredStepId, stepFn);

    const retrieved = getStepFunction('__builtin_response_text');
    expect(retrieved).toBe(stepFn);
  });

  it('should deserialize step function name through reviver', async () => {
    const stepName = 'step//test//testStep';
    const stepFn = async () => 42;

    // Register the step function
    registerStepFunction(stepName, stepFn);

    // Create a function with stepId property (like registerStepFunction does)
    const fnWithStepId = async () => 42;
    Object.defineProperty(fnWithStepId, 'stepId', {
      value: stepName,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Serialize using workflow reducers (which handle StepFunction)
    const dehydrated = await dehydrateStepArguments(
      [fnWithStepId],
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    // Hydrate it back using step revivers
    const ops: Promise<void>[] = [];
    const hydrated = await hydrateStepArguments(
      dehydrated,
      mockRunId,
      noEncryptionKey,
      ops,
      globalThis
    );

    // The hydrated result should be the registered step function
    expect(hydrated[0]).toBe(stepFn);
  });

  it('should deserialize step function using workflows/example path aliases', async () => {
    const registeredStepId = 'step//./example/workflows/99_e2e//doubleNumber';
    const aliasedStepId = 'step//./workflows/99_e2e//doubleNumber';
    const stepFn = async () => 42;

    registerStepFunction(registeredStepId, stepFn);

    const fnWithStepId = async () => 42;
    Object.defineProperty(fnWithStepId, 'stepId', {
      value: aliasedStepId,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    const dehydrated = await dehydrateStepArguments(
      [fnWithStepId],
      mockRunId,
      undefined,
      globalThis
    );
    const hydrated = await hydrateStepArguments(
      dehydrated,
      mockRunId,
      undefined,
      [],
      globalThis
    );
    const result = hydrated[0];

    expect(result).toBe(stepFn);
  });

  it('should deserialize step function using workflows/src path aliases', async () => {
    const registeredStepId = 'step//./src/workflows/99_e2e//doubleFromSrc';
    const aliasedStepId = 'step//./workflows/99_e2e//doubleFromSrc';
    const stepFn = async () => 42;

    registerStepFunction(registeredStepId, stepFn);

    const fnWithStepId = async () => 42;
    Object.defineProperty(fnWithStepId, 'stepId', {
      value: aliasedStepId,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    const dehydrated = await dehydrateStepArguments(
      [fnWithStepId],
      mockRunId,
      undefined,
      globalThis
    );
    const hydrated = await hydrateStepArguments(
      dehydrated,
      mockRunId,
      undefined,
      [],
      globalThis
    );
    const result = hydrated[0];

    expect(result).toBe(stepFn);
  });

  it('should throw error when reviver cannot find registered step function', async () => {
    // Create a function with a non-existent stepId
    const fnWithNonExistentStepId = async () => 42;
    Object.defineProperty(fnWithNonExistentStepId, 'stepId', {
      value: 'nonExistentStep',
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Serialize the step function reference
    const dehydrated = await dehydrateStepArguments(
      [fnWithNonExistentStepId],
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    // Hydrating should throw an error
    const ops: Promise<void>[] = [];
    let err: Error | undefined;
    try {
      await hydrateStepArguments(
        dehydrated,
        mockRunId,
        noEncryptionKey,
        ops,
        globalThis
      );
    } catch (err_) {
      err = err_ as Error;
    }

    expect(err).toBeDefined();
    expect(err?.message).toContain('Step function "nonExistentStep" not found');
    expect(err?.message).toContain(
      'Make sure the step file is included in your build'
    );
  });

  it('should dehydrate step function passed as argument to a step', async () => {
    const stepName = 'step//workflows/test.ts//myStep';
    const stepFn = async (x: number) => x * 2;

    // Register the step function
    registerStepFunction(stepName, stepFn);

    // Attach stepId to the function (like useStep() does)
    Object.defineProperty(stepFn, 'stepId', {
      value: stepName,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Simulate passing a step function as an argument within a workflow
    // When calling a step from within a workflow context
    const args = [stepFn, 42];

    // This should serialize the step function by its name using the reducer
    const dehydrated = await dehydrateStepArguments(
      args,
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    // Verify it dehydrated successfully
    expect(dehydrated).toBeDefined();
    expect(dehydrated instanceof Uint8Array).toBe(true);
    // The dehydrated structure is a binary format from devalue
    // It should contain the step function serialized as its name
    const dehydratedStr = new TextDecoder().decode(dehydrated);
    expect(dehydratedStr).toContain(stepName);
    expect(dehydratedStr).toContain('42');
  });

  it('should dehydrate and hydrate step function with closure variables', async () => {
    const stepName = 'step//workflows/test.ts//calculate';

    // Create a step function that accesses closure variables
    const { __private_getClosureVars } = await import(
      './step/get-closure-vars.js'
    );
    const { contextStorage } = await import('./step/context-storage.js');

    const stepFn = async (x: number) => {
      const { multiplier, prefix } = __private_getClosureVars();
      const result = x * multiplier;
      return `${prefix}${result}`;
    };

    // Register the step function
    registerStepFunction(stepName, stepFn);

    // Simulate what useStep() does - attach stepId and closure vars function
    Object.defineProperty(stepFn, 'stepId', {
      value: stepName,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    const closureVars = { multiplier: 3, prefix: 'Result: ' };
    Object.defineProperty(stepFn, '__closureVarsFn', {
      value: () => closureVars,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Serialize the step function with closure variables
    const args = [stepFn, 7];
    const dehydrated = await dehydrateStepArguments(
      args,
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    // Verify it serialized
    expect(dehydrated).toBeDefined();
    expect(dehydrated instanceof Uint8Array).toBe(true);
    const serialized = new TextDecoder().decode(dehydrated);
    expect(serialized).toContain(stepName);
    expect(serialized).toContain('multiplier');
    expect(serialized).toContain('prefix');

    // Now hydrate it back
    const hydrated = await hydrateStepArguments(
      dehydrated,
      'test-run-123',
      noEncryptionKey,
      [],
      vmGlobalThis
    );
    expect(Array.isArray(hydrated)).toBe(true);
    expect(hydrated).toHaveLength(2);

    const hydratedStepFn = hydrated[0];
    const hydratedArg = hydrated[1];

    expect(typeof hydratedStepFn).toBe('function');
    expect(hydratedArg).toBe(7);

    // Invoke the hydrated step function within a context
    const result = await contextStorage.run(
      {
        stepMetadata: {
          stepName: 'step//workflows/test.ts//addNumbers',
          stepId: 'test-step',
          stepStartedAt: new Date(),
          attempt: 1,
        },
        workflowMetadata: {
          workflowName: 'workflow//workflows/test.ts//testWorkflow',
          workflowRunId: 'test-run',
          workflowStartedAt: new Date(),
          url: 'http://localhost:3000',
          features: { encryption: false },
        },
        ops: [],
      },
      () => hydratedStepFn(7)
    );

    // Verify the closure variables were accessible and used correctly
    expect(result).toBe('Result: 21');
  });

  it('should dehydrate and hydrate step function with closureVars + boundThis combined', async () => {
    // The end-to-end shape exercised by the SWC plugin's lexical-`this`
    // capture: a nested arrow step closes over both lexical `this` AND a
    // surrounding closure variable. After serialization, the step-bundle
    // reviver must run the registered body inside the closure-vars
    // AsyncLocalStorage frame *and* invoke it with `apply(boundThis,
    // args)`.
    const stepName = 'step//workflows/test.ts//addToInstance';

    const { __private_getClosureVars } = await import(
      './step/get-closure-vars.js'
    );
    const { contextStorage } = await import('./step/context-storage.js');

    const stepFn = async function (this: { value: number }, amount: number) {
      const { delta } = __private_getClosureVars() as { delta: number };
      return this.value + amount + delta;
    };
    registerStepFunction(stepName, stepFn);

    Object.defineProperty(stepFn, 'stepId', {
      value: stepName,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.defineProperty(stepFn, '__closureVarsFn', {
      value: () => ({ delta: 7 }),
      writable: false,
      enumerable: false,
      configurable: false,
    });
    // Simulate the `__boundThis` marker that the step proxy's overridden
    // `.bind` (in step.ts) would attach. Plain object instead of a real
    // class instance so the test focuses on the reducer/reviver plumbing.
    const instance = { value: 5 };
    Object.defineProperty(stepFn, '__boundThis', {
      value: instance,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Round-trip through the workflow→step serialization pipeline.
    const dehydrated = await dehydrateStepArguments(
      [stepFn, 3],
      mockRunId,
      noEncryptionKey,
      globalThis
    );
    const hydrated = (await hydrateStepArguments(
      dehydrated,
      'test-run-123',
      noEncryptionKey,
      []
    )) as [(amount: number) => Promise<number>, number];

    expect(typeof hydrated[0]).toBe('function');
    expect(hydrated[1]).toBe(3);

    // Invoke the rehydrated step function inside a step-context frame
    // (otherwise the closure-vars wrapper throws). The wrapper must
    // bind `this` to `instance` *and* expose `delta = 7` via
    // `__private_getClosureVars()`.
    const result = await contextStorage.run(
      {
        stepMetadata: {
          stepName,
          stepId: 'test-step',
          stepStartedAt: new Date(),
          attempt: 1,
        },
        workflowMetadata: {
          workflowName: 'workflow//workflows/test.ts//testWorkflow',
          workflowRunId: 'test-run',
          workflowStartedAt: new Date(),
          url: 'http://localhost:3000',
          features: { encryption: false },
        },
        ops: [],
      },
      () => hydrated[0](3)
    );

    // value(5) + amount(3) + delta(7) = 15
    expect(result).toBe(15);
  });

  it('should preserve `boundArgs` (partial application) across serialization', async () => {
    // The step proxy's overridden `.bind` also stashes prefilled args
    // (`useStep(...).bind(thisArg, x)`) so partial application survives
    // the round trip. The SWC plugin only ever emits `.bind(this)` today,
    // so this codifies the safety net for future hand-written callers.
    const stepName = 'step//workflows/test.ts//partialApply';

    const stepFn = async function (
      this: { tag: string },
      prefilled: number,
      runtimeArg: number
    ) {
      return `${this.tag}:${prefilled}+${runtimeArg}`;
    };
    registerStepFunction(stepName, stepFn);

    Object.defineProperty(stepFn, 'stepId', {
      value: stepName,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.defineProperty(stepFn, '__boundThis', {
      value: { tag: 'bound' },
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.defineProperty(stepFn, '__boundArgs', {
      value: [10],
      writable: false,
      enumerable: false,
      configurable: false,
    });

    const dehydrated = await dehydrateStepArguments(
      [stepFn],
      mockRunId,
      noEncryptionKey,
      globalThis
    );
    const hydrated = (await hydrateStepArguments(
      dehydrated,
      'test-run-123',
      noEncryptionKey,
      []
    )) as [(runtimeArg: number) => Promise<string>];

    // The hydrated proxy should already have `prefilled = 10` baked in,
    // so the caller only supplies `runtimeArg`.
    const result = await hydrated[0](32);
    expect(result).toBe('bound:10+32');
  });

  it('should serialize step function to object through reducer', () => {
    const stepName = 'step//workflows/test.ts//anotherStep';
    const stepFn = async () => 'result';

    // Attach stepId to the function (like useStep() does)
    Object.defineProperty(stepFn, 'stepId', {
      value: stepName,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Get the reducer and verify it detects the step function
    const reducer = getWorkflowReducers(globalThis).StepFunction;
    const result = reducer(stepFn);

    // Should return object with stepId
    expect(result).toEqual({ stepId: stepName });
  });

  it('should hydrate step function from workflow arguments using WORKFLOW_USE_STEP', async () => {
    // This tests the flow: client mode serializes step function with stepId,
    // workflow mode deserializes it using WORKFLOW_USE_STEP from vmGlobalThis
    const stepId = 'step//workflows/test.ts//addNumbers';

    // Create a VM context like the workflow runner does
    const { globalThis: vmGlobalThis } = createContext({
      seed: 'test',
      fixedTimestamp: 1714857600000,
    });

    // Set up WORKFLOW_USE_STEP on the VM's globalThis (like workflow.ts does)
    const mockUseStep = (id: string) => {
      const fn = (...args: any[]) => {
        // Return a promise that resolves with args (like useStep wrapper does)
        return Promise.resolve({ calledWithStepId: id, args });
      };
      fn.stepId = id;
      return fn;
    };
    (vmGlobalThis as any)[Symbol.for('WORKFLOW_USE_STEP')] = mockUseStep;

    // Create a function with stepId (like SWC plugin does in client mode)
    const clientStepFn = async (a: number, b: number) => a + b;
    Object.defineProperty(clientStepFn, 'stepId', {
      value: stepId,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Serialize from client side using external reducers
    const ops: Promise<void>[] = [];
    const dehydrated = await dehydrateWorkflowArguments(
      [clientStepFn, 3, 5],
      mockRunId,
      noEncryptionKey,
      ops,
      globalThis
    );

    // Hydrate in workflow context using VM's globalThis
    const hydrated = await hydrateWorkflowArguments(
      dehydrated,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );

    // Verify the hydrated result
    expect(Array.isArray(hydrated)).toBe(true);
    expect(hydrated).toHaveLength(3);

    const [hydratedStepFn, arg1, arg2] = hydrated;

    // The step function should be a function (from useStep wrapper)
    expect(typeof hydratedStepFn).toBe('function');
    expect(arg1).toBe(3);
    expect(arg2).toBe(5);

    // The hydrated function should have stepId
    expect(hydratedStepFn.stepId).toBe(stepId);
  });

  it('should throw error when WORKFLOW_USE_STEP is not set on globalThis', async () => {
    const stepId = 'step//workflows/test.ts//missingUseStep';

    // Create a VM context WITHOUT setting up WORKFLOW_USE_STEP
    const { globalThis: vmGlobalThis } = createContext({
      seed: 'test',
      fixedTimestamp: 1714857600000,
    });

    // Create a function with stepId
    const clientStepFn = async (a: number, b: number) => a + b;
    Object.defineProperty(clientStepFn, 'stepId', {
      value: stepId,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Serialize from client side
    const ops: Promise<void>[] = [];
    const dehydrated = await dehydrateWorkflowArguments(
      [clientStepFn],
      mockRunId,
      noEncryptionKey,
      ops,
      globalThis
    );

    // Hydrating should throw because WORKFLOW_USE_STEP is not set
    await expect(
      hydrateWorkflowArguments(
        dehydrated,
        mockRunId,
        noEncryptionKey,
        vmGlobalThis
      )
    ).rejects.toThrow('WORKFLOW_USE_STEP not found on global object');
  });
});

describe('custom class serialization', () => {
  const { context, globalThis: vmGlobalThis } = createContext({
    seed: 'test',
    fixedTimestamp: 1714857600000,
  });

  // Make the serialization symbols available inside the VM
  (vmGlobalThis as any).WORKFLOW_SERIALIZE = WORKFLOW_SERIALIZE;
  (vmGlobalThis as any).WORKFLOW_DESERIALIZE = WORKFLOW_DESERIALIZE;

  // Define registerSerializationClass inside the VM so that it uses the VM's globalThis.
  // In production, the workflow bundle includes the full function code, so globalThis
  // inside it refers to the VM's global. We simulate that here.
  runInContext(
    `
    const WORKFLOW_CLASS_REGISTRY = Symbol.for('workflow-class-registry');
    function registerSerializationClass(classId, cls) {
      let registry = globalThis[WORKFLOW_CLASS_REGISTRY];
      if (!registry) {
        registry = new Map();
        globalThis[WORKFLOW_CLASS_REGISTRY] = registry;
      }
      registry.set(classId, cls);
      Object.defineProperty(cls, 'classId', {
        value: classId,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    }
    globalThis.registerSerializationClass = registerSerializationClass;
    `,
    context
  );

  it('should serialize and deserialize a class with WORKFLOW_SERIALIZE/DESERIALIZE', async () => {
    // Define the class in the host context (for serialization)
    class Point {
      constructor(
        public x: number,
        public y: number
      ) {}

      static [WORKFLOW_SERIALIZE](instance: Point) {
        return { x: instance.x, y: instance.y };
      }

      static [WORKFLOW_DESERIALIZE](data: { x: number; y: number }) {
        return new Point(data.x, data.y);
      }
    }

    // The classId is normally generated by the SWC compiler
    (Point as any).classId = 'test/Point';

    // Register the class on the host for serialization
    registerSerializationClass('test/Point', Point);

    // Define and register the class inside the VM (simulates workflow bundle)
    // In production, the SWC plugin generates this code in the workflow bundle
    runInContext(
      `
      class Point {
        constructor(x, y) {
          this.x = x;
          this.y = y;
        }
        static [WORKFLOW_SERIALIZE](instance) {
          return { x: instance.x, y: instance.y };
        }
        static [WORKFLOW_DESERIALIZE](data) {
          return new Point(data.x, data.y);
        }
      }
      Point.classId = 'test/Point';
      registerSerializationClass('test/Point', Point);
      `,
      context
    );

    const point = new Point(10, 20);
    const serialized = await dehydrateWorkflowArguments(
      point,
      mockRunId,
      noEncryptionKey,
      []
    );

    // Verify it serialized with the Instance type
    expect(serialized).toBeDefined();
    expect(serialized instanceof Uint8Array).toBe(true);
    // Check that the serialized data contains the classId
    const serializedStr = new TextDecoder().decode(serialized);
    expect(serializedStr).toContain('test/Point');

    // Hydrate it back (inside the VM context)
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    // Note: hydrated is an instance of the VM's Point class, not the host's
    // so we check constructor.name instead of instanceof
    expect(hydrated.constructor.name).toBe('Point');
    expect(hydrated.x).toBe(10);
    expect(hydrated.y).toBe(20);
  });

  it('should serialize nested custom serializable objects', async () => {
    // Define the class in the host context (for serialization)
    class Vector {
      constructor(
        public dx: number,
        public dy: number
      ) {}

      static [WORKFLOW_SERIALIZE](instance: Vector) {
        return { dx: instance.dx, dy: instance.dy };
      }

      static [WORKFLOW_DESERIALIZE](data: { dx: number; dy: number }) {
        return new Vector(data.dx, data.dy);
      }
    }

    // The classId is normally generated by the SWC compiler
    (Vector as any).classId = 'test/Vector';

    // Register the class on the host for serialization
    registerSerializationClass('test/Vector', Vector);

    // Define and register the class inside the VM
    runInContext(
      `
      class Vector {
        constructor(dx, dy) {
          this.dx = dx;
          this.dy = dy;
        }
        static [WORKFLOW_SERIALIZE](instance) {
          return { dx: instance.dx, dy: instance.dy };
        }
        static [WORKFLOW_DESERIALIZE](data) {
          return new Vector(data.dx, data.dy);
        }
      }
      Vector.classId = 'test/Vector';
      registerSerializationClass('test/Vector', Vector);
      `,
      context
    );

    const data = {
      name: 'test',
      vector: new Vector(5, 10),
      nested: {
        anotherVector: new Vector(1, 2),
      },
    };

    const serialized = await dehydrateWorkflowArguments(
      data,
      mockRunId,
      noEncryptionKey,
      []
    );
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );

    expect(hydrated.name).toBe('test');
    expect(hydrated.vector.constructor.name).toBe('Vector');
    expect(hydrated.vector.dx).toBe(5);
    expect(hydrated.vector.dy).toBe(10);
    expect(hydrated.nested.anotherVector.constructor.name).toBe('Vector');
    expect(hydrated.nested.anotherVector.dx).toBe(1);
    expect(hydrated.nested.anotherVector.dy).toBe(2);
  });

  it('should serialize custom class in an array', async () => {
    // Define the class in the host context (for serialization)
    class Item {
      constructor(public id: string) {}

      static [WORKFLOW_SERIALIZE](instance: Item) {
        return { id: instance.id };
      }

      static [WORKFLOW_DESERIALIZE](data: { id: string }) {
        return new Item(data.id);
      }
    }

    // The classId is normally generated by the SWC compiler
    (Item as any).classId = 'test/Item';

    // Register the class on the host for serialization
    registerSerializationClass('test/Item', Item);

    // Define and register the class inside the VM
    runInContext(
      `
      class Item {
        constructor(id) {
          this.id = id;
        }
        static [WORKFLOW_SERIALIZE](instance) {
          return { id: instance.id };
        }
        static [WORKFLOW_DESERIALIZE](data) {
          return new Item(data.id);
        }
      }
      Item.classId = 'test/Item';
      registerSerializationClass('test/Item', Item);
      `,
      context
    );

    const items = [new Item('a'), new Item('b'), new Item('c')];

    const serialized = await dehydrateWorkflowArguments(
      items,
      mockRunId,
      noEncryptionKey,
      []
    );
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );

    expect(Array.isArray(hydrated)).toBe(true);
    expect(hydrated).toHaveLength(3);
    expect(hydrated[0].constructor.name).toBe('Item');
    expect(hydrated[0].id).toBe('a');
    expect(hydrated[1].constructor.name).toBe('Item');
    expect(hydrated[1].id).toBe('b');
    expect(hydrated[2].constructor.name).toBe('Item');
    expect(hydrated[2].id).toBe('c');
  });

  it('should work with step arguments', async () => {
    class Config {
      constructor(
        public setting: string,
        public value: number
      ) {}

      static [WORKFLOW_SERIALIZE](instance: Config) {
        return { setting: instance.setting, value: instance.value };
      }

      static [WORKFLOW_DESERIALIZE](data: { setting: string; value: number }) {
        return new Config(data.setting, data.value);
      }
    }

    // The classId is normally generated by the SWC compiler
    (Config as any).classId = 'test/Config';

    // Register the class for deserialization
    registerSerializationClass('test/Config', Config);

    const config = new Config('maxRetries', 3);
    const serialized = await dehydrateStepArguments(
      [config],
      mockRunId,
      noEncryptionKey,
      globalThis
    );
    const hydrated = await hydrateStepArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      [],
      globalThis
    );

    expect(Array.isArray(hydrated)).toBe(true);
    expect(hydrated[0]).toBeInstanceOf(Config);
    expect(hydrated[0].setting).toBe('maxRetries');
    expect(hydrated[0].value).toBe(3);
  });

  it('should work with step return values', async () => {
    class Result {
      constructor(
        public success: boolean,
        public data: string
      ) {}

      static [WORKFLOW_SERIALIZE](instance: Result) {
        return { success: instance.success, data: instance.data };
      }

      static [WORKFLOW_DESERIALIZE](data: { success: boolean; data: string }) {
        return new Result(data.success, data.data);
      }
    }

    // The classId is normally generated by the SWC compiler
    (Result as any).classId = 'test/Result';

    // Register the class for deserialization
    registerSerializationClass('test/Result', Result);

    const result = new Result(true, 'completed');
    const serialized = await dehydrateStepReturnValue(
      result,
      mockRunId,
      noEncryptionKey,
      []
    );
    // Step return values are hydrated with workflow revivers
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    expect(hydrated).toBeInstanceOf(Result);
    expect(hydrated.success).toBe(true);
    expect(hydrated.data).toBe('completed');
  });

  it('should not serialize classes without WORKFLOW_SERIALIZE', async () => {
    class PlainClass {
      constructor(public value: string) {}
    }

    const instance = new PlainClass('test');

    // Should throw because PlainClass is not serializable
    await expect(
      dehydrateWorkflowArguments(instance, mockRunId, noEncryptionKey, [])
    ).rejects.toThrow();
  });

  it('should throw error when classId is missing', async () => {
    // NOTE: Missing `classId` property so serializatoin will fail.
    class NoClassId {
      constructor(public value: string) {}

      static [WORKFLOW_SERIALIZE](instance: NoClassId) {
        return { value: instance.value };
      }

      static [WORKFLOW_DESERIALIZE](data: { value: string }) {
        return new NoClassId(data.value);
      }
    }

    const instance = new NoClassId('test');

    // Should throw with our specific error message about missing classId
    let errorMessage = '';
    try {
      await dehydrateWorkflowArguments(
        instance,
        mockRunId,
        noEncryptionKey,
        []
      );
    } catch (e: any) {
      errorMessage = e.cause?.message || e.message;
    }
    expect(errorMessage).toMatch(/must have a static "classId" property/);
  });

  it('should serialize class with complex data types in payload', async () => {
    class ComplexData {
      constructor(
        public items: Map<string, number>,
        public created: Date
      ) {}

      static [WORKFLOW_SERIALIZE](instance: ComplexData) {
        return { items: instance.items, created: instance.created };
      }

      static [WORKFLOW_DESERIALIZE](data: {
        items: Map<string, number>;
        created: Date;
      }) {
        return new ComplexData(data.items, data.created);
      }
    }

    // The classId is normally generated by the SWC compiler
    (ComplexData as any).classId = 'test/ComplexData';

    // Register the class for deserialization
    registerSerializationClass('test/ComplexData', ComplexData);

    const map = new Map([
      ['a', 1],
      ['b', 2],
    ]);
    const date = new Date('2025-01-01T00:00:00.000Z');
    const complex = new ComplexData(map, date);

    const serialized = await dehydrateWorkflowArguments(
      complex,
      mockRunId,
      noEncryptionKey,
      []
    );
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    expect(hydrated).toBeInstanceOf(ComplexData);
    expect(hydrated.items).toBeInstanceOf(Map);
    expect(hydrated.items.get('a')).toBe(1);
    expect(hydrated.items.get('b')).toBe(2);
    expect(hydrated.created).toBeInstanceOf(Date);
    expect(hydrated.created.toISOString()).toBe('2025-01-01T00:00:00.000Z');
  });

  it('should pass class as this context to WORKFLOW_SERIALIZE and WORKFLOW_DESERIALIZE', async () => {
    // This test verifies that serialize.call(cls, value) and deserialize.call(cls, data)
    // properly pass the class as `this` context, which is required when the serializer/deserializer
    // needs to access static properties or methods on the class

    class Counter {
      // Static property that the serializer uses via `this`
      static serializedCount = 0;
      static deserializedCount = 0;

      constructor(public value: number) {}

      static [WORKFLOW_SERIALIZE](this: typeof Counter, instance: Counter) {
        // biome-ignore lint/complexity/noThisInStatic: intentionally testing `this` context binding
        this.serializedCount++;
        // biome-ignore lint/complexity/noThisInStatic: intentionally testing `this` context binding
        return { value: instance.value, serializedAt: this.serializedCount };
      }

      static [WORKFLOW_DESERIALIZE](
        this: typeof Counter,
        data: { value: number; serializedAt: number }
      ) {
        // biome-ignore lint/complexity/noThisInStatic: intentionally testing `this` context binding
        this.deserializedCount++;
        return new Counter(data.value);
      }
    }

    // The classId is normally generated by the SWC compiler
    (Counter as any).classId = 'test/Counter';

    // Register the class for serialization/deserialization
    registerSerializationClass('test/Counter', Counter);

    // Reset counters
    Counter.serializedCount = 0;
    Counter.deserializedCount = 0;

    // Serialize an instance - this should increment serializedCount via `this`
    const counter = new Counter(42);
    const serialized = await dehydrateWorkflowArguments(
      counter,
      mockRunId,
      noEncryptionKey,
      []
    );

    // Verify serialization used `this` correctly
    expect(Counter.serializedCount).toBe(1);

    // Deserialize - this should increment deserializedCount via `this`
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    // Verify deserialization used `this` correctly
    expect(Counter.deserializedCount).toBe(1);
    expect(hydrated).toBeInstanceOf(Counter);
    expect(hydrated.value).toBe(42);

    // Serialize another instance to verify counter increments
    const counter2 = new Counter(100);
    await dehydrateWorkflowArguments(counter2, mockRunId, noEncryptionKey, []);
    expect(Counter.serializedCount).toBe(2);
  });
});

describe('custom Error subclass serialization', () => {
  const { context, globalThis: vmGlobalThis } = createContext({
    seed: 'test-error-serde',
    fixedTimestamp: 1714857600000,
  });

  // Make the serialization symbols available inside the VM
  (vmGlobalThis as any).WORKFLOW_SERIALIZE = WORKFLOW_SERIALIZE;
  (vmGlobalThis as any).WORKFLOW_DESERIALIZE = WORKFLOW_DESERIALIZE;

  // Define registerSerializationClass inside the VM so that it uses the VM's globalThis.
  runInContext(
    `
    const WORKFLOW_CLASS_REGISTRY = Symbol.for('workflow-class-registry');
    function registerSerializationClass(classId, cls) {
      let registry = globalThis[WORKFLOW_CLASS_REGISTRY];
      if (!registry) {
        registry = new Map();
        globalThis[WORKFLOW_CLASS_REGISTRY] = registry;
      }
      registry.set(classId, cls);
      Object.defineProperty(cls, 'classId', {
        value: classId,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    }
    globalThis.registerSerializationClass = registerSerializationClass;
    `,
    context
  );

  it('should use custom serialization for Error subclass with WORKFLOW_SERIALIZE instead of generic Error serialization', async () => {
    // Define an Error subclass with custom serialization that preserves extra fields
    class AppError extends Error {
      constructor(
        message: string,
        public code: number,
        public details: string
      ) {
        super(message);
        this.name = 'AppError';
      }

      static [WORKFLOW_SERIALIZE](instance: AppError) {
        return {
          message: instance.message,
          code: instance.code,
          details: instance.details,
        };
      }

      static [WORKFLOW_DESERIALIZE](data: {
        message: string;
        code: number;
        details: string;
      }) {
        return new AppError(data.message, data.code, data.details);
      }
    }

    // The classId is normally generated by the SWC compiler
    (AppError as any).classId = 'test/AppError';

    // Register the class on the host for serialization
    registerSerializationClass('test/AppError', AppError);

    // Define and register the class inside the VM
    runInContext(
      `
      class AppError extends Error {
        constructor(message, code, details) {
          super(message);
          this.name = 'AppError';
          this.code = code;
          this.details = details;
        }
        static [WORKFLOW_SERIALIZE](instance) {
          return { message: instance.message, code: instance.code, details: instance.details };
        }
        static [WORKFLOW_DESERIALIZE](data) {
          return new AppError(data.message, data.code, data.details);
        }
      }
      AppError.classId = 'test/AppError';
      registerSerializationClass('test/AppError', AppError);
      `,
      context
    );

    const error = new AppError('not found', 404, 'Resource does not exist');

    // Serialize using workflow arguments (which uses getCommonReducers)
    const serialized = await dehydrateWorkflowArguments(
      error,
      mockRunId,
      noEncryptionKey,
      []
    );

    // Verify the serialized data uses Instance (custom class), NOT Error
    const serializedStr = new TextDecoder().decode(serialized);
    expect(serializedStr).toContain('test/AppError');
    expect(serializedStr).toContain('Instance');
    expect(serializedStr).not.toMatch(/"Error"/);

    // Hydrate it back
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );

    // The hydrated object should be an AppError with custom fields preserved
    expect(hydrated.constructor.name).toBe('AppError');
    expect(hydrated.message).toBe('not found');
    expect(hydrated.code).toBe(404);
    expect(hydrated.details).toBe('Resource does not exist');
  });

  it('should still serialize plain Error instances using the generic Error reducer', async () => {
    const error = new Error('plain error');

    const serialized = await dehydrateWorkflowArguments(
      error,
      mockRunId,
      noEncryptionKey,
      []
    );

    // Verify it uses the Error reducer, not Instance
    const serializedStr = new TextDecoder().decode(serialized);
    expect(serializedStr).toContain('Error');
    expect(serializedStr).not.toContain('Instance');

    // Hydrate it back
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    expect(hydrated).toBeInstanceOf(Error);
    expect(hydrated.message).toBe('plain error');
  });

  it('should serialize Error subclass WITHOUT WORKFLOW_SERIALIZE using generic Error reducer', async () => {
    // An Error subclass that does NOT implement custom serialization
    class SimpleError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'SimpleError';
      }
    }

    const error = new SimpleError('simple error');

    const serialized = await dehydrateWorkflowArguments(
      error,
      mockRunId,
      noEncryptionKey,
      []
    );

    // Should use generic Error serialization since no WORKFLOW_SERIALIZE
    const serializedStr = new TextDecoder().decode(serialized);
    expect(serializedStr).toContain('Error');
    expect(serializedStr).not.toContain('Instance');

    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    expect(hydrated).toBeInstanceOf(Error);
    expect(hydrated.name).toBe('SimpleError');
    expect(hydrated.message).toBe('simple error');
  });

  it('should use custom serialization for Error subclass in step arguments', async () => {
    class StepError extends Error {
      constructor(
        message: string,
        public statusCode: number
      ) {
        super(message);
        this.name = 'StepError';
      }

      static [WORKFLOW_SERIALIZE](instance: StepError) {
        return { message: instance.message, statusCode: instance.statusCode };
      }

      static [WORKFLOW_DESERIALIZE](data: {
        message: string;
        statusCode: number;
      }) {
        return new StepError(data.message, data.statusCode);
      }
    }

    (StepError as any).classId = 'test/StepError';
    registerSerializationClass('test/StepError', StepError);

    const error = new StepError('bad request', 400);

    const serialized = await dehydrateStepArguments(
      [error],
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    const ops: Promise<void>[] = [];
    const hydrated = await hydrateStepArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      ops,
      globalThis
    );

    expect(Array.isArray(hydrated)).toBe(true);
    expect(hydrated[0]).toBeInstanceOf(StepError);
    expect(hydrated[0].message).toBe('bad request');
    expect((hydrated[0] as StepError).statusCode).toBe(400);
  });

  it('should use custom serialization for Error subclass in step return values', async () => {
    class ReturnError extends Error {
      constructor(
        message: string,
        public errorCode: string
      ) {
        super(message);
        this.name = 'ReturnError';
      }

      static [WORKFLOW_SERIALIZE](instance: ReturnError) {
        return { message: instance.message, errorCode: instance.errorCode };
      }

      static [WORKFLOW_DESERIALIZE](data: {
        message: string;
        errorCode: string;
      }) {
        return new ReturnError(data.message, data.errorCode);
      }
    }

    (ReturnError as any).classId = 'test/ReturnError';
    registerSerializationClass('test/ReturnError', ReturnError);

    const error = new ReturnError('timeout', 'ERR_TIMEOUT');

    const serialized = await dehydrateStepReturnValue(
      error,
      mockRunId,
      noEncryptionKey,
      []
    );

    // Step return values are hydrated with workflow revivers
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      globalThis
    );

    expect(hydrated).toBeInstanceOf(ReturnError);
    expect(hydrated.message).toBe('timeout');
    expect(hydrated.errorCode).toBe('ERR_TIMEOUT');
  });
});

describe('built-in Error subclass serialization', () => {
  const { context, globalThis: vmGlobalThis } = createContext({
    seed: 'test-error-subclass',
    fixedTimestamp: 1714857600000,
  });
  vmGlobalThis.Request = globalThis.Request;
  vmGlobalThis.Response = globalThis.Response;
  vmGlobalThis.ReadableStream = globalThis.ReadableStream;
  vmGlobalThis.WritableStream = globalThis.WritableStream;

  // Round-trip within the same (host) context — for testing type preservation
  async function roundTrip(value: unknown) {
    const serialized = await dehydrateStepReturnValue(
      value,
      mockRunId,
      noEncryptionKey
    );
    return hydrateStepReturnValue(
      serialized,
      mockRunId,
      noEncryptionKey,
      globalThis
    );
  }

  it('should round-trip TypeError', async () => {
    const error = new TypeError('bad argument');
    const hydrated = (await roundTrip(error)) as TypeError;
    expect(hydrated).toBeInstanceOf(TypeError);
    expect(hydrated.message).toBe('bad argument');
    expect(hydrated.stack).toBeDefined();
  });

  it('should round-trip RangeError', async () => {
    const error = new RangeError('out of bounds');
    const hydrated = (await roundTrip(error)) as RangeError;
    expect(hydrated).toBeInstanceOf(RangeError);
    expect(hydrated.message).toBe('out of bounds');
  });

  it('should round-trip SyntaxError', async () => {
    const error = new SyntaxError('unexpected token');
    const hydrated = (await roundTrip(error)) as SyntaxError;
    expect(hydrated).toBeInstanceOf(SyntaxError);
    expect(hydrated.message).toBe('unexpected token');
  });

  it('should round-trip URIError', async () => {
    const error = new URIError('bad URI');
    const hydrated = (await roundTrip(error)) as URIError;
    expect(hydrated).toBeInstanceOf(URIError);
    expect(hydrated.message).toBe('bad URI');
  });

  it('should round-trip ReferenceError', async () => {
    const error = new ReferenceError('x is not defined');
    const hydrated = (await roundTrip(error)) as ReferenceError;
    expect(hydrated).toBeInstanceOf(ReferenceError);
    expect(hydrated.message).toBe('x is not defined');
  });

  it('should round-trip EvalError', async () => {
    const error = new EvalError('eval failed');
    const hydrated = (await roundTrip(error)) as EvalError;
    expect(hydrated).toBeInstanceOf(EvalError);
    expect(hydrated.message).toBe('eval failed');
  });

  it('should round-trip AggregateError', async () => {
    const errors = [new Error('first'), new TypeError('second')];
    const aggregate = new AggregateError(errors, 'multiple failures');
    const hydrated = (await roundTrip(aggregate)) as AggregateError;
    expect(hydrated).toBeInstanceOf(AggregateError);
    expect(hydrated.message).toBe('multiple failures');
    expect(hydrated.errors).toHaveLength(2);
    expect(hydrated.errors[0]).toBeInstanceOf(Error);
    expect((hydrated.errors[0] as Error).message).toBe('first');
    expect(hydrated.errors[1]).toBeInstanceOf(TypeError);
    expect((hydrated.errors[1] as Error).message).toBe('second');
  });

  it('should round-trip AggregateError with non-Error entries in errors array', async () => {
    const aggregate = new AggregateError(
      ['string error', 42, { code: 'ERR' }],
      'mixed errors'
    );
    const hydrated = (await roundTrip(aggregate)) as AggregateError;
    expect(hydrated).toBeInstanceOf(AggregateError);
    expect(hydrated.errors).toHaveLength(3);
    expect(hydrated.errors[0]).toBe('string error');
    expect(hydrated.errors[1]).toBe(42);
    expect(hydrated.errors[2]).toEqual({ code: 'ERR' });
  });

  it('should round-trip an Error renamed to AggregateError without errors', async () => {
    const error = Object.assign(new Error('all upstreams failed'), {
      name: 'AggregateError',
    });
    const hydrated = (await roundTrip(error)) as AggregateError;
    expect(hydrated).toBeInstanceOf(AggregateError);
    expect(hydrated.message).toBe('all upstreams failed');
    expect(hydrated.errors).toEqual([]);
  });

  it('should round-trip plain Error with custom name', async () => {
    const error = new Error('something failed');
    error.name = 'CustomError';
    const hydrated = (await roundTrip(error)) as Error;
    expect(hydrated).toBeInstanceOf(Error);
    expect(hydrated.name).toBe('CustomError');
    expect(hydrated.message).toBe('something failed');
  });

  it('should preserve cause on Error', async () => {
    const cause = new TypeError('root cause');
    const error = new Error('wrapper', { cause });
    const hydrated = (await roundTrip(error)) as Error;
    expect(hydrated).toBeInstanceOf(Error);
    expect(hydrated.message).toBe('wrapper');
    expect(hydrated.cause).toBeInstanceOf(TypeError);
    expect((hydrated.cause as TypeError).message).toBe('root cause');
  });

  it('should preserve deeply nested cause chain', async () => {
    const root = new ReferenceError('x is not defined');
    const middle = new TypeError('invalid operation', { cause: root });
    const outer = new Error('operation failed', { cause: middle });
    const hydrated = (await roundTrip(outer)) as Error;
    expect(hydrated).toBeInstanceOf(Error);
    expect(hydrated.message).toBe('operation failed');
    const hydratedMiddle = hydrated.cause as TypeError;
    expect(hydratedMiddle).toBeInstanceOf(TypeError);
    expect(hydratedMiddle.message).toBe('invalid operation');
    const hydratedRoot = hydratedMiddle.cause as ReferenceError;
    expect(hydratedRoot).toBeInstanceOf(ReferenceError);
    expect(hydratedRoot.message).toBe('x is not defined');
  });

  it('should preserve non-Error cause values', async () => {
    const error = new Error('failed', { cause: 'string cause' });
    const hydrated = (await roundTrip(error)) as Error;
    expect(hydrated.cause).toBe('string cause');
  });

  it('should not set cause on hydrated Error when original had no cause', async () => {
    const error = new Error('no cause');
    expect('cause' in error).toBe(false);
    const hydrated = (await roundTrip(error)) as Error;
    expect(hydrated.message).toBe('no cause');
    expect('cause' in hydrated).toBe(false);
  });

  it('should use specific serialization key for Error subclasses', async () => {
    const error = new TypeError('test');
    const serialized = await dehydrateStepReturnValue(
      error,
      mockRunId,
      noEncryptionKey
    );
    const str = new TextDecoder().decode(
      (serialized as Uint8Array).subarray(4)
    );
    expect(str).toContain('TypeError');
    expect(str).not.toMatch(/"Error"/);
  });

  it('should use generic Error key for unrecognized Error subclass', async () => {
    class MyError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'MyError';
      }
    }
    const error = new MyError('custom');
    const hydrated = (await roundTrip(error)) as Error;
    expect(hydrated).toBeInstanceOf(Error);
    expect(hydrated.name).toBe('MyError');
    expect(hydrated.message).toBe('custom');
  });

  it('should round-trip TypeError across VM boundaries', async () => {
    const hostError = new TypeError('host type error');
    const serialized = await dehydrateStepReturnValue(
      hostError,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = await hydrateStepReturnValue(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    runInContext('var __testVal = null', context);
    (vmGlobalThis as any).__testVal = hydrated;
    expect(runInContext('__testVal instanceof TypeError', context)).toBe(true);
    expect(runInContext('__testVal.message', context)).toBe('host type error');
  });
});

describe('DOMException serialization', () => {
  const { context, globalThis: vmGlobalThis } = createContext({
    seed: 'test-domexception',
    fixedTimestamp: 1714857600000,
  });
  vmGlobalThis.Request = globalThis.Request;
  vmGlobalThis.Response = globalThis.Response;
  vmGlobalThis.ReadableStream = globalThis.ReadableStream;
  vmGlobalThis.WritableStream = globalThis.WritableStream;

  async function roundTrip(value: unknown) {
    const serialized = await dehydrateStepReturnValue(
      value,
      mockRunId,
      noEncryptionKey
    );
    return hydrateStepReturnValue(
      serialized,
      mockRunId,
      noEncryptionKey,
      globalThis
    );
  }

  it('should round-trip DOMException with AbortError name', async () => {
    const error = new DOMException('operation aborted', 'AbortError');
    const hydrated = (await roundTrip(error)) as DOMException;
    expect(hydrated).toBeInstanceOf(DOMException);
    expect(hydrated.message).toBe('operation aborted');
    expect(hydrated.name).toBe('AbortError');
    // code is derived from name automatically
    expect(hydrated.code).toBe(20);
  });

  it('should round-trip DOMException with NotFoundError name', async () => {
    const error = new DOMException('resource not found', 'NotFoundError');
    const hydrated = (await roundTrip(error)) as DOMException;
    expect(hydrated).toBeInstanceOf(DOMException);
    expect(hydrated.message).toBe('resource not found');
    expect(hydrated.name).toBe('NotFoundError');
    expect(hydrated.code).toBe(8);
  });

  it('should round-trip DOMException with default name', async () => {
    // When no name is provided, DOMException defaults to "Error"
    const error = new DOMException('something failed');
    const hydrated = (await roundTrip(error)) as DOMException;
    expect(hydrated).toBeInstanceOf(DOMException);
    expect(hydrated.message).toBe('something failed');
    expect(hydrated.name).toBe('Error');
    expect(hydrated.code).toBe(0);
  });

  it('should preserve cause on DOMException when manually set', async () => {
    const error = new DOMException('aborted', 'AbortError');
    (error as any).cause = new TypeError('underlying cause');
    const hydrated = (await roundTrip(error)) as DOMException;
    expect(hydrated).toBeInstanceOf(DOMException);
    expect(hydrated.message).toBe('aborted');
    expect(hydrated.name).toBe('AbortError');
    expect((hydrated.cause as Error).message).toBe('underlying cause');
  });

  it('should not set cause on DOMException when original had none', async () => {
    const error = new DOMException('no cause', 'AbortError');
    expect('cause' in error).toBe(false);
    const hydrated = (await roundTrip(error)) as DOMException;
    expect(hydrated.message).toBe('no cause');
    expect('cause' in hydrated).toBe(false);
  });

  it('should use DOMException serialization key (not generic Error)', async () => {
    const error = new DOMException('test', 'AbortError');
    const serialized = await dehydrateStepReturnValue(
      error,
      mockRunId,
      noEncryptionKey
    );
    const str = new TextDecoder().decode(
      (serialized as Uint8Array).subarray(4)
    );
    expect(str).toContain('DOMException');
    expect(str).not.toMatch(/"Error"/);
  });

  it('should round-trip DOMException across VM boundaries', async () => {
    const hostError = new DOMException('host abort', 'AbortError');
    const serialized = await dehydrateStepReturnValue(
      hostError,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = await hydrateStepReturnValue(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );
    runInContext('var __testVal = null', context);
    (vmGlobalThis as any).__testVal = hydrated;
    expect(runInContext('__testVal instanceof DOMException', context)).toBe(
      true
    );
    expect(runInContext('__testVal.message', context)).toBe('host abort');
    expect(runInContext('__testVal.name', context)).toBe('AbortError');
  });

  it('should round-trip an instance of a DOMException subclass', async () => {
    class TimeoutException extends DOMException {}
    const error = new TimeoutException('too slow', 'TimeoutError');
    const hydrated = (await roundTrip(error)) as DOMException;
    expect(hydrated).toBeInstanceOf(DOMException);
    expect(hydrated.message).toBe(error.message);
    expect(hydrated.name).toBe(error.name);
  });

  describe('plain objects with a `constructor` field', () => {
    // A `constructor` key is ordinary data in JSON, so it says nothing about
    // the type of the object that holds it.
    const data = {
      ...JSON.parse('{"constructor":{"name":"DOMException"},"status":"open"}'),
      orgId: 'org_1',
    };

    it.each([
      [
        'workflow arguments',
        async (value: unknown) =>
          hydrateWorkflowArguments(
            await dehydrateWorkflowArguments(value, mockRunId, noEncryptionKey),
            mockRunId,
            noEncryptionKey
          ),
      ],
      [
        'step arguments',
        async (value: unknown) =>
          hydrateStepArguments(
            await dehydrateStepArguments(value, mockRunId, noEncryptionKey),
            mockRunId,
            noEncryptionKey
          ),
      ],
      ['step return values and hook payloads', roundTrip],
      [
        'workflow return values',
        async (value: unknown) =>
          hydrateWorkflowReturnValue(
            await dehydrateWorkflowReturnValue(
              value,
              mockRunId,
              noEncryptionKey
            ),
            mockRunId,
            noEncryptionKey
          ),
      ],
    ])('should keep every field in %s', async (_boundary, throughBoundary) => {
      const input = [data, { nested: data }];
      const hydrated = await throughBoundary(input);
      expect(hydrated).toEqual(input);
      expect((hydrated as unknown[])[0]).not.toBeInstanceOf(Error);
    });

    it('should reject an inherited `constructor` instead of dropping fields', async () => {
      // `Object.assign` runs the `__proto__` setter, so the parsed value
      // becomes the prototype and `constructor` is not an own property.
      const value = Object.assign(
        {},
        JSON.parse('{"__proto__":{"constructor":{"name":"DOMException"}}}'),
        { orgId: data.orgId }
      );
      expect(Object.hasOwn(value, 'constructor')).toBe(false);
      await expect(roundTrip(value)).rejects.toThrow(SerializationError);
    });
  });

  it('should have DOMException available in VM context by default', () => {
    // DOMException is a standard Web API that is passed through to the VM
    // context by createContext(), so it should always be available.
    const { context: freshContext } = createContext({
      seed: 'test-dom-available',
      fixedTimestamp: 1714857600000,
    });
    expect(runInContext('typeof DOMException', freshContext)).toBe('function');
    const result = runInContext(
      'new DOMException("test", "AbortError")',
      freshContext
    );
    expect(result).toBeInstanceOf(DOMException);
    expect(result.name).toBe('AbortError');
    expect(result.message).toBe('test');
  });
});

describe('Workflow error serialization', () => {
  // FatalError, RetryableError, and HookConflictError are first-class serialization targets
  // (handled by dedicated reducers/revivers in the common reducers module),
  // so unlike user-defined classes they round-trip without any
  // `registerSerializationClass` setup. This is what makes them usable
  // from environments that don't run the SWC plugin (e.g. the vitest e2e
  // runner, ad-hoc Node scripts, etc.).

  async function roundTrip(value: unknown) {
    const serialized = await dehydrateStepReturnValue(
      value,
      mockRunId,
      noEncryptionKey
    );
    return hydrateStepReturnValue(
      serialized,
      mockRunId,
      noEncryptionKey,
      globalThis
    );
  }

  it('should round-trip FatalError preserving type and message', async () => {
    const error = new FatalError('step failed permanently');
    const hydrated = (await roundTrip(error)) as FatalError;
    expect(hydrated).toBeInstanceOf(FatalError);
    expect(hydrated.message).toBe('step failed permanently');
    expect(hydrated.fatal).toBe(true);
    expect(hydrated.name).toBe('FatalError');
    expect(FatalError.is(hydrated)).toBe(true);
  });

  it('should round-trip FatalError preserving stack', async () => {
    const error = new FatalError('with stack');
    const originalStack = error.stack;
    const hydrated = (await roundTrip(error)) as FatalError;
    expect(hydrated.stack).toBe(originalStack);
  });

  it('should serialize FatalError using its dedicated reducer key', async () => {
    const error = new FatalError('test');
    const serialized = await dehydrateStepReturnValue(
      error,
      mockRunId,
      noEncryptionKey
    );
    const str = new TextDecoder().decode(
      (serialized as Uint8Array).subarray(4)
    );
    // devalue marks reduced values with `["KeyName",N]` arrays. Asserting on
    // the literal marker (not just the string "FatalError") proves the
    // dedicated FatalError reducer matched, rather than the generic Error
    // reducer producing a payload that happens to contain "FatalError" in
    // the `name` field.
    expect(str).toContain('["FatalError",');
    expect(str).not.toContain('["Error",');
    expect(str).not.toContain('Instance');
  });

  it('should round-trip RetryableError preserving type, message, and retryAfter', async () => {
    const retryDate = new Date('2025-01-01T00:00:00.000Z');
    const error = new RetryableError('temporary failure', {
      retryAfter: retryDate,
    });
    const hydrated = (await roundTrip(error)) as RetryableError;
    expect(hydrated).toBeInstanceOf(RetryableError);
    expect(hydrated.message).toBe('temporary failure');
    expect(hydrated.name).toBe('RetryableError');
    expect(hydrated.retryAfter).toBeInstanceOf(Date);
    expect(hydrated.retryAfter.toISOString()).toBe('2025-01-01T00:00:00.000Z');
    expect(RetryableError.is(hydrated)).toBe(true);
  });

  it('should round-trip RetryableError preserving stack', async () => {
    const error = new RetryableError('with stack');
    const originalStack = error.stack;
    const hydrated = (await roundTrip(error)) as RetryableError;
    expect(hydrated.stack).toBe(originalStack);
  });

  it('should serialize RetryableError using its dedicated reducer key', async () => {
    const error = new RetryableError('test');
    const serialized = await dehydrateStepReturnValue(
      error,
      mockRunId,
      noEncryptionKey
    );
    const str = new TextDecoder().decode(
      (serialized as Uint8Array).subarray(4)
    );
    // See note on the FatalError variant above: assert on the devalue
    // marker `["KeyName",N]` to prove the dedicated reducer matched.
    expect(str).toContain('["RetryableError",');
    expect(str).not.toContain('["Error",');
    expect(str).not.toContain('Instance');
  });

  it('should round-trip HookConflictError preserving token and conflicting run id', async () => {
    const error = new HookConflictError('approval-token', 'wrun_conflicting');
    const hydrated = (await roundTrip(error)) as HookConflictError;
    expect(hydrated).toBeInstanceOf(HookConflictError);
    expect(HookConflictError.is(hydrated)).toBe(true);
    expect(hydrated.token).toBe('approval-token');
    expect(hydrated.conflictingRunId).toBe('wrun_conflicting');
    expect(hydrated.message).toContain('wrun_conflicting');
  });

  it("should round-trip a refused start's HookConflictError with its start wording", async () => {
    const error = new HookConflictError('approval-token', 'wrun_owner', {
      kind: 'start',
    });
    const hydrated = (await roundTrip(error)) as HookConflictError;
    expect(hydrated).toBeInstanceOf(HookConflictError);
    expect(hydrated.kind).toBe('start');
    expect(hydrated.message).toMatch(
      /^No run was created: workflow run "wrun_owner" already owns this hook token/
    );
    expect(hydrated.message).not.toContain('approval-token');
  });

  it('should round-trip WorkflowStartError preserving the candidate and stage', async () => {
    const error = new WorkflowStartError(
      'wrun_candidate',
      'admission',
      new Error('gateway timed out')
    );
    const hydrated = (await roundTrip(error)) as WorkflowStartError;
    expect(hydrated).toBeInstanceOf(WorkflowStartError);
    expect(WorkflowStartError.is(hydrated)).toBe(true);
    expect(hydrated.runId).toBe('wrun_candidate');
    expect(hydrated.stage).toBe('admission');
    expect(hydrated.message).toBe(error.message);
    expect((hydrated.cause as Error).message).toBe('gateway timed out');
  });

  it('should round-trip the lock errors preserving their fields', async () => {
    const full = (await roundTrip(
      new LockWaitlistFullError('stripe:acct')
    )) as LockWaitlistFullError;
    expect(full).toBeInstanceOf(LockWaitlistFullError);
    expect(full).toMatchObject({
      name: 'LockWaitlistFullError',
      key: 'stripe:acct',
    });
    const leaseExpiresAt = new Date('2026-12-11T10:00:00.000Z');
    const original = new LockLostError('stripe:acct', 42, leaseExpiresAt);
    const lost = (await roundTrip(original)) as LockLostError;
    expect(lost).toBeInstanceOf(LockLostError);
    expect(lost).toMatchObject({
      name: 'LockLostError',
      key: 'stripe:acct',
      fencingToken: 42,
      reason: 'lease_expired',
      message: original.message,
    });
    expect(lost.leaseExpiresAt).toBeInstanceOf(Date);
    expect(+lost.leaseExpiresAt).toBe(+leaseExpiresAt);
    expect(LockLostError.is(lost)).toBe(true);
    const high = (await roundTrip(
      new LockConcurrencyTooHighError('stripe:acct', 300, 256)
    )) as LockConcurrencyTooHighError;
    expect(high).toBeInstanceOf(LockConcurrencyTooHighError);
    expect(high).toMatchObject({
      name: 'LockConcurrencyTooHighError',
      key: 'stripe:acct',
      concurrency: 300,
      maxConcurrency: 256,
    });
    expect(LockConcurrencyTooHighError.is(high)).toBe(true);
    const highNoMost = (await roundTrip(
      new LockConcurrencyTooHighError('stripe:acct', 300)
    )) as LockConcurrencyTooHighError;
    expect(highNoMost.concurrency).toBe(300);
    expect(highNoMost.maxConcurrency).toBeUndefined();
    const failed = (await roundTrip(
      new LockFailedError('stripe:acct', 'some_future_reason')
    )) as LockFailedError;
    expect(failed).toBeInstanceOf(LockFailedError);
    expect(failed).toMatchObject({
      name: 'LockFailedError',
      key: 'stripe:acct',
      reason: 'some_future_reason',
    });
    expect(LockFailedError.is(failed)).toBe(true);
  });

  it('should round-trip RateLimitMaxWaitError preserving the key and slot', async () => {
    const wouldAcquireAt = new Date('2026-01-01T00:05:00.000Z');
    const error = new RateLimitMaxWaitError('openai', wouldAcquireAt);
    const hydrated = (await roundTrip(error)) as RateLimitMaxWaitError;
    expect(hydrated).toBeInstanceOf(RateLimitMaxWaitError);
    expect(RateLimitMaxWaitError.is(hydrated)).toBe(true);
    expect(hydrated.key).toBe('openai');
    expect(hydrated.wouldAcquireAt).toEqual(wouldAcquireAt);
    expect(hydrated.message).toBe(error.message);
  });

  it('should serialize WorkflowStartError using its dedicated reducer key', async () => {
    const serialized = await dehydrateStepReturnValue(
      new WorkflowStartError('wrun_candidate', 'queue'),
      mockRunId,
      noEncryptionKey
    );
    const str = new TextDecoder().decode(
      (serialized as Uint8Array).subarray(4)
    );
    expect(str).toContain('["WorkflowStartError",');
    expect(str).not.toContain('["Error",');
  });

  it('should serialize HookConflictError using its dedicated reducer key', async () => {
    const error = new HookConflictError('approval-token', 'wrun_conflicting');
    const serialized = await dehydrateStepReturnValue(
      error,
      mockRunId,
      noEncryptionKey
    );
    const str = new TextDecoder().decode(
      (serialized as Uint8Array).subarray(4)
    );
    expect(str).toContain('["HookConflictError",');
    expect(str).not.toContain('["Error",');
    expect(str).not.toContain('Instance');
  });

  it('should preserve cause on FatalError when present', async () => {
    const cause = new Error('underlying issue');
    const error = new FatalError('fatal with cause');
    (error as Error).cause = cause;
    const hydrated = (await roundTrip(error)) as FatalError;
    expect(hydrated).toBeInstanceOf(FatalError);
    expect(hydrated.message).toBe('fatal with cause');
    expect((hydrated as Error).cause).toBeInstanceOf(Error);
    expect(((hydrated as Error).cause as Error).message).toBe(
      'underlying issue'
    );
  });

  it('should not set cause on hydrated FatalError when original had no cause', async () => {
    const error = new FatalError('no cause');
    expect('cause' in error).toBe(false);
    const hydrated = (await roundTrip(error)) as FatalError;
    expect('cause' in hydrated).toBe(false);
  });

  it('should preserve cause on RetryableError when present', async () => {
    const cause = new Error('underlying retry issue');
    const error = new RetryableError('retry with cause');
    (error as Error).cause = cause;
    const hydrated = (await roundTrip(error)) as RetryableError;
    expect(hydrated).toBeInstanceOf(RetryableError);
    expect(hydrated.message).toBe('retry with cause');
    expect((hydrated as Error).cause).toBeInstanceOf(Error);
    expect(((hydrated as Error).cause as Error).message).toBe(
      'underlying retry issue'
    );
  });

  it('should round-trip RetryableError with retryAfter Date that has specific value', async () => {
    const retryDate = new Date('2099-12-31T23:59:59.999Z');
    const error = new RetryableError('future retry', {
      retryAfter: retryDate,
    });
    const hydrated = (await roundTrip(error)) as RetryableError;
    expect(hydrated.retryAfter).toBeInstanceOf(Date);
    expect(hydrated.retryAfter.getTime()).toBe(retryDate.getTime());
  });
});

// ---------------------------------------------------------------------------
// dehydrate/hydrate{Step,Run}Error helpers
//
// These dedicated helpers wrap the step/workflow reducers + format-prefix
// encoding + optional encryption for the values that flow through
// `step_failed` / `step_retrying` / `run_failed` events. The tests below
// exercise the public API directly (rather than through a workflow context)
// to lock down the round-trip contract.
// ---------------------------------------------------------------------------
describe('dehydrate/hydrateStepError', () => {
  // FatalError needs to be registered (the SWC plugin does this in production
  // by inlining the registration; in unit tests we register manually).
  beforeAll(() => {
    registerSerializationClass('@workflow/errors//FatalError', FatalError);
    registerSerializationClass(
      '@workflow/errors//RetryableError',
      RetryableError
    );
  });

  it('should round-trip a FatalError preserving class identity, message, and stack', async () => {
    const original = new FatalError('boom');
    original.stack = 'Error: boom\n    at someFn (file.js:1:1)';
    const serialized = await dehydrateStepError(
      original,
      mockRunId,
      noEncryptionKey
    );
    expect(serialized).toBeInstanceOf(Uint8Array);

    const hydrated = (await hydrateStepError(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as FatalError;

    expect(hydrated).toBeInstanceOf(FatalError);
    expect(FatalError.is(hydrated)).toBe(true);
    expect(hydrated.message).toBe('boom');
    expect(hydrated.stack).toBe(original.stack);
    expect(hydrated.fatal).toBe(true);
  });

  it('should round-trip a generic Error preserving name, message, and stack', async () => {
    const original = new Error('plain error');
    original.stack = 'Error: plain error\n    at somewhere (a.js:1:1)';
    const serialized = await dehydrateStepError(
      original,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = (await hydrateStepError(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as Error;

    expect(hydrated).toBeInstanceOf(Error);
    expect(hydrated.name).toBe('Error');
    expect(hydrated.message).toBe('plain error');
    expect(hydrated.stack).toBe(original.stack);
  });

  it('should round-trip a built-in Error subclass (TypeError) with its identity', async () => {
    const original = new TypeError('bad type');
    const serialized = await dehydrateStepError(
      original,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = (await hydrateStepError(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as TypeError;

    expect(hydrated).toBeInstanceOf(TypeError);
    expect(hydrated.name).toBe('TypeError');
    expect(hydrated.message).toBe('bad type');
  });

  it('should round-trip non-Error thrown values (string)', async () => {
    // Steps may throw any JS value, not only Errors. Ensure the helper
    // round-trips strings, numbers, and plain objects without coercion.
    const serialized = await dehydrateStepError(
      'thrown string',
      mockRunId,
      noEncryptionKey
    );
    const hydrated = await hydrateStepError(
      serialized,
      mockRunId,
      noEncryptionKey
    );
    expect(hydrated).toBe('thrown string');
  });

  it('should round-trip non-Error thrown values (plain object)', async () => {
    const obj = { code: 'X', detail: { nested: true } };
    const serialized = await dehydrateStepError(
      obj,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = (await hydrateStepError(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as typeof obj;
    expect(hydrated).toEqual(obj);
    expect(hydrated).not.toBe(obj);
  });

  it('should round-trip an Error cause chain', async () => {
    const root = new Error('root cause');
    const wrapped = new FatalError('wrapped');
    (wrapped as Error).cause = root;
    const serialized = await dehydrateStepError(
      wrapped,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = (await hydrateStepError(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as FatalError;
    expect(FatalError.is(hydrated)).toBe(true);
    expect(hydrated.message).toBe('wrapped');
    expect((hydrated as Error).cause).toBeInstanceOf(Error);
    expect(((hydrated as Error).cause as Error).message).toBe('root cause');
  });

  it('should round-trip through encryption when a key is provided', async () => {
    const key = await importKey(crypto.getRandomValues(new Uint8Array(32)));
    const original = new FatalError('encrypted');
    const serialized = await dehydrateStepError(original, mockRunId, key);
    expect(serialized).toBeInstanceOf(Uint8Array);
    // The ciphertext should not contain the plaintext message.
    expect(new TextDecoder().decode(serialized)).not.toContain('encrypted');

    const hydrated = (await hydrateStepError(
      serialized,
      mockRunId,
      key
    )) as FatalError;
    expect(FatalError.is(hydrated)).toBe(true);
    expect(hydrated.message).toBe('encrypted');
  });

  it('should produce binary output prefixed with the DEVALUE_V1 format byte', async () => {
    // Lock down the wire contract so storage backends keep working.
    const serialized = await dehydrateStepError(
      new Error('x'),
      mockRunId,
      noEncryptionKey
    );
    const { format } = decodeFormatPrefix(serialized);
    expect(format).toBe(SerializationFormat.DEVALUE_V1);
  });

  it('should throw WorkflowRuntimeError when given an unserializable value', async () => {
    // A class instance with no WORKFLOW_SERIALIZE/registration is not
    // serializable and must surface a runtime error rather than producing
    // bogus output.
    class Unregistered {
      foo = 'bar';
    }
    let err: WorkflowRuntimeError | undefined;
    try {
      await dehydrateStepError(new Unregistered(), mockRunId, noEncryptionKey);
    } catch (e) {
      err = e as WorkflowRuntimeError;
    }
    expect(err).toBeDefined();
    expect(err?.message).toContain('step error');
  });

  it('hydrateStepError should reject unknown format prefixes', async () => {
    // Manufacture a payload with a bogus format byte to assert the
    // helper rejects it instead of returning garbage.
    const bogus = new Uint8Array([0xff, 0, 0, 0, 0]);
    await expect(
      hydrateStepError(bogus, mockRunId, noEncryptionKey)
    ).rejects.toThrow(/(Unknown|Invalid) (serialization )?format/i);
  });
});

describe('dehydrate/hydrateDynamicWorkflowCode', () => {
  const code =
    'globalThis.__private_workflows ??= new Map();\nasync function workflow() { "use workflow"; return 1; }\n';

  it('round-trips through compression and encryption', async () => {
    const previousCodec = process.env.WORKFLOW_COMPRESSION_CODEC;
    process.env.WORKFLOW_COMPRESSION_CODEC = 'gzip';
    try {
      const compressibleCode = `${code}${'// repetitive generated code\n'.repeat(100)}`;
      const material = new Uint8Array(32).fill(0x7d);
      const keys = runPayloadKeys(
        await importKey(material),
        await deriveRunKeyPair(material)
      );
      const stored = await dehydrateDynamicWorkflowCode(
        compressibleCode,
        keys,
        true
      );
      expect(isEncrypted(stored)).toBe(true);
      const decrypted = await decryptEnvelope(stored, keys);
      expect(decodeFormatPrefix(decrypted as Uint8Array).format).toBe(
        SerializationFormat.GZIP
      );
      expect(await hydrateDynamicWorkflowCode(stored, keys)).toBe(
        compressibleCode
      );
    } finally {
      if (previousCodec === undefined) {
        delete process.env.WORKFLOW_COMPRESSION_CODEC;
      } else {
        process.env.WORKFLOW_COMPRESSION_CODEC = previousCodec;
      }
    }
  });

  it('round-trips unencrypted and uncompressed', async () => {
    const stored = await dehydrateDynamicWorkflowCode(code, undefined);
    expect(await hydrateDynamicWorkflowCode(stored, undefined)).toBe(code);
  });

  it('is readable by the generic hydrator the CLI and UI use', async () => {
    const stored = await dehydrateDynamicWorkflowCode(code, undefined);
    expect(hydrateData(stored, {})).toBe(code);
  });

  describe('when encryption is required', () => {
    const material = new Uint8Array(32).fill(0x3c);
    async function runKeys() {
      return runPayloadKeys(
        await importKey(material),
        await deriveRunKeyPair(material)
      );
    }

    it('rejects plaintext code when the run has a key', async () => {
      const stored = await dehydrateDynamicWorkflowCode(code, undefined);
      await expect(
        hydrateDynamicWorkflowCode(stored, await runKeys())
      ).rejects.toThrow(/must be encrypted.*"devl"/);
    });

    it('rejects plaintext code when the run was started with encryption', async () => {
      const stored = await dehydrateDynamicWorkflowCode(code, undefined);
      await expect(
        hydrateDynamicWorkflowCode(stored, undefined, {
          encryptionRequired: true,
        })
      ).rejects.toBeInstanceOf(SerializationError);
    });

    it('rejects code sealed to the run public key', async () => {
      const { publicKey } = await deriveRunKeyPair(material);
      const stored = await dehydrateDynamicWorkflowCode(
        code,
        sealTo(publicKey)
      );
      expect(decodeFormatPrefix(stored).format).toBe(
        SerializationFormat.SEALED
      );
      await expect(
        hydrateDynamicWorkflowCode(stored, await runKeys())
      ).rejects.toThrow(/must be encrypted.*"encp"/);
    });

    it('rejects compressed plaintext code when the run has a key', async () => {
      const stored = await dehydrateDynamicWorkflowCode(
        `${code}${'// padding\n'.repeat(200)}`,
        undefined,
        true
      );
      await expect(
        hydrateDynamicWorkflowCode(stored, await runKeys())
      ).rejects.toBeInstanceOf(SerializationError);
    });

    it('accepts code encrypted with the run key', async () => {
      const keys = await runKeys();
      const stored = await dehydrateDynamicWorkflowCode(code, keys);
      await expect(
        hydrateDynamicWorkflowCode(stored, keys, { encryptionRequired: true })
      ).resolves.toBe(code);
    });
  });

  it('rejects a payload that is not a string with SerializationError', async () => {
    const prefixed = encodeWithFormatPrefix(
      SerializationFormat.DEVALUE_V1,
      new TextEncoder().encode(stringify({ a: 1 }))
    );
    await expect(
      hydrateDynamicWorkflowCode(prefixed, undefined)
    ).rejects.toBeInstanceOf(SerializationError);
  });

  it('rejects a corrupt payload with SerializationError, not a raw SyntaxError', async () => {
    const prefixed = encodeWithFormatPrefix(
      SerializationFormat.DEVALUE_V1,
      new TextEncoder().encode('{not json')
    );
    await expect(
      hydrateDynamicWorkflowCode(prefixed, undefined)
    ).rejects.toBeInstanceOf(SerializationError);
  });
});

describe('dehydrate/hydrateRunError', () => {
  // The run-error helpers use the workflow reducers (vs. the step reducers
  // used above), but the surface contract is the same. These tests cover the
  // run-side specifically so the two pipelines can evolve independently.
  beforeAll(() => {
    registerSerializationClass('@workflow/errors//FatalError', FatalError);
  });

  it('should round-trip a FatalError preserving class identity', async () => {
    const original = new FatalError('run-level fatal');
    const serialized = await dehydrateRunError(
      original,
      mockRunId,
      noEncryptionKey
    );
    expect(serialized).toBeInstanceOf(Uint8Array);

    const hydrated = (await hydrateRunError(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as FatalError;

    expect(hydrated).toBeInstanceOf(FatalError);
    expect(FatalError.is(hydrated)).toBe(true);
    expect(hydrated.message).toBe('run-level fatal');
    expect(hydrated.fatal).toBe(true);
  });

  it('should round-trip a custom property bag thrown by the workflow', async () => {
    // Workflows may throw arbitrary values; ensure plain object shape is
    // preserved including nested structures.
    const value = {
      reason: 'bad-input',
      attempted: [1, 2, 3],
      meta: { user: 'alice' },
    };
    const serialized = await dehydrateRunError(
      value,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = await hydrateRunError(
      serialized,
      mockRunId,
      noEncryptionKey
    );
    expect(hydrated).toEqual(value);
  });

  it('should round-trip through encryption when a key is provided', async () => {
    const key = await importKey(crypto.getRandomValues(new Uint8Array(32)));
    const original = new Error('top-secret message');
    const serialized = await dehydrateRunError(original, mockRunId, key);
    expect(new TextDecoder().decode(serialized)).not.toContain('top-secret');

    const hydrated = (await hydrateRunError(
      serialized,
      mockRunId,
      key
    )) as Error;
    expect(hydrated).toBeInstanceOf(Error);
    expect(hydrated.message).toBe('top-secret message');
  });

  it('should preserve the cause chain on a thrown FatalError', async () => {
    const root = new TypeError('root type error');
    const wrapped = new FatalError('outer fatal');
    (wrapped as Error).cause = root;
    const serialized = await dehydrateRunError(
      wrapped,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = (await hydrateRunError(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as FatalError;
    expect(FatalError.is(hydrated)).toBe(true);
    expect(hydrated.message).toBe('outer fatal');
    const cause = (hydrated as Error).cause as Error;
    expect(cause).toBeInstanceOf(TypeError);
    expect(cause.message).toBe('root type error');
  });

  it('should round-trip a RuntimeDecryptionError preserving its diagnostic context', async () => {
    // RuntimeDecryptionError self-registers on globalThis via Symbol.for
    // when `@workflow/errors` is imported, so the reviver can resolve it.
    const original = new RuntimeDecryptionError(
      'AES-256-GCM decryption failed: The operation failed for an operation-specific reason',
      {
        cause: Object.assign(new Error('boom'), { name: 'OperationError' }),
        context: {
          operation: 'decrypt',
          byteLength: 1234,
          formatPrefix: 'encr',
        },
      }
    );
    const serialized = await dehydrateRunError(
      original,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = (await hydrateRunError(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as RuntimeDecryptionError;

    expect(RuntimeDecryptionError.is(hydrated)).toBe(true);
    expect(hydrated.message).toContain('AES-256-GCM decryption failed');
    // The diagnostic context must survive the dehydrate → hydrate round trip.
    expect(hydrated.context).toEqual({
      operation: 'decrypt',
      byteLength: 1234,
      formatPrefix: 'encr',
    });
    // The underlying DOMException cause is preserved too.
    const cause = (hydrated as Error).cause as Error;
    expect(cause?.name).toBe('OperationError');
  });

  it('should round-trip StreamError as a catchable error type', async () => {
    const original = new StreamError('stream write failed', {
      cause: new Error('HTTP 500'),
      status: 503,
      url: 'https://workflow.example/stream',
    });
    const serialized = await dehydrateRunError(
      original,
      mockRunId,
      noEncryptionKey
    );
    const hydrated = (await hydrateRunError(
      serialized,
      mockRunId,
      noEncryptionKey
    )) as StreamError;

    expect(StreamError.is(hydrated)).toBe(true);
    expect(hydrated).toBeInstanceOf(StreamError);
    expect(hydrated).toMatchObject({
      message: 'stream write failed',
      status: 503,
      url: 'https://workflow.example/stream',
      code: RUN_ERROR_CODES.STREAM_ERROR,
    });
    expect((hydrated.cause as Error).message).toBe('HTTP 500');
  });

  it('should produce DEVALUE_V1-prefixed binary output', async () => {
    const serialized = await dehydrateRunError(
      new Error('x'),
      mockRunId,
      noEncryptionKey
    );
    const { format } = decodeFormatPrefix(serialized);
    expect(format).toBe(SerializationFormat.DEVALUE_V1);
  });

  it('should throw WorkflowRuntimeError when given an unserializable value', async () => {
    class Unregistered {
      foo = 'bar';
    }
    let err: WorkflowRuntimeError | undefined;
    try {
      await dehydrateRunError(new Unregistered(), mockRunId, noEncryptionKey);
    } catch (e) {
      err = e as WorkflowRuntimeError;
    }
    expect(err).toBeDefined();
    expect(err?.message).toContain('run error');
  });
});

describe('encryption-failure propagation through dehydrate wrappers', () => {
  // A CryptoKey imported with only the 'decrypt' usage makes subtle.encrypt()
  // throw, which the encryption layer wraps as RuntimeDecryptionError. The
  // dehydrate wrappers must NOT reframe that as a SerializationError, or the
  // run-failure classifier would mislabel an SDK encryption failure as a
  // USER_ERROR.
  async function decryptOnlyKey() {
    return importKey(crypto.getRandomValues(new Uint8Array(32)), ['decrypt']);
  }

  it('dehydrateWorkflowReturnValue preserves RuntimeDecryptionError', async () => {
    const key = await decryptOnlyKey();
    const error = await dehydrateWorkflowReturnValue(
      { hello: 'world' },
      mockRunId,
      key
    ).catch((e) => e);
    expect(RuntimeDecryptionError.is(error)).toBe(true);
    expect(error.context?.operation).toBe('encrypt');
  });

  it('dehydrateStepReturnValue preserves RuntimeDecryptionError', async () => {
    const key = await decryptOnlyKey();
    const error = await dehydrateStepReturnValue(
      { hello: 'world' },
      mockRunId,
      key
    ).catch((e: unknown) => e);
    expect(RuntimeDecryptionError.is(error)).toBe(true);
  });

  it('dehydrateRunError preserves RuntimeDecryptionError', async () => {
    const key = await decryptOnlyKey();
    const error = await dehydrateRunError(
      new Error('thrown by workflow'),
      mockRunId,
      key
    ).catch((e) => e);
    expect(RuntimeDecryptionError.is(error)).toBe(true);
  });
});

describe('format prefix system', () => {
  const { globalThis: vmGlobalThis } = createContext({
    seed: 'test',
    fixedTimestamp: 1714857600000,
  });

  it('should encode data with format prefix', async () => {
    const data = { message: 'hello' };
    const serialized = await dehydrateWorkflowArguments(
      data,
      mockRunId,
      noEncryptionKey,
      []
    );

    // Check that the first 4 bytes are the format prefix "devl"
    const prefix = new TextDecoder().decode(serialized.subarray(0, 4));
    expect(prefix).toBe('devl');
  });

  it('should decode prefixed data correctly', async () => {
    const data = { message: 'hello', count: 42 };
    const serialized = await dehydrateWorkflowArguments(
      data,
      mockRunId,
      noEncryptionKey,
      []
    );
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      mockRunId,
      noEncryptionKey,
      vmGlobalThis
    );

    expect(hydrated).toEqual({ message: 'hello', count: 42 });
  });

  it('should handle all dehydrate/hydrate function pairs with format prefix', async () => {
    const testData = { test: 'data', nested: { value: 123 } };

    // Workflow arguments
    const workflowArgs = await dehydrateWorkflowArguments(
      testData,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(new TextDecoder().decode(workflowArgs.subarray(0, 4))).toBe('devl');
    expect(
      await hydrateWorkflowArguments(
        workflowArgs,
        mockRunId,
        noEncryptionKey,
        vmGlobalThis
      )
    ).toEqual(testData);

    // Workflow return value
    const workflowReturn = await dehydrateWorkflowReturnValue(
      testData,
      mockRunId,
      noEncryptionKey,
      globalThis
    );
    expect(new TextDecoder().decode(workflowReturn.subarray(0, 4))).toBe(
      'devl'
    );
    expect(
      await hydrateWorkflowReturnValue(
        workflowReturn,
        mockRunId,
        noEncryptionKey,
        [],
        vmGlobalThis
      )
    ).toEqual(testData);

    // Step arguments
    const stepArgs = await dehydrateStepArguments(
      testData,
      mockRunId,
      noEncryptionKey,
      globalThis
    );
    expect(new TextDecoder().decode(stepArgs.subarray(0, 4))).toBe('devl');
    expect(
      await hydrateStepArguments(
        stepArgs,
        mockRunId,
        noEncryptionKey,
        [],
        vmGlobalThis
      )
    ).toEqual(testData);

    // Step return value
    const stepReturn = await dehydrateStepReturnValue(
      testData,
      mockRunId,
      noEncryptionKey,
      []
    );
    expect(new TextDecoder().decode(stepReturn.subarray(0, 4))).toBe('devl');
    expect(
      await hydrateStepReturnValue(
        stepReturn,
        mockRunId,
        noEncryptionKey,
        vmGlobalThis
      )
    ).toEqual(testData);
  });

  it('should throw error for unknown format prefix', async () => {
    // Create data with an unknown 4-character format prefix
    const unknownFormat = new TextEncoder().encode('unkn{"test":true}');

    await expect(
      hydrateWorkflowArguments(
        unknownFormat,
        mockRunId,
        noEncryptionKey,
        vmGlobalThis
      )
    ).rejects.toThrow(/Unsupported serialization format/);
  });

  it('should throw error for data too short to contain format prefix', async () => {
    const tooShort = new TextEncoder().encode('dev');

    await expect(
      hydrateWorkflowArguments(
        tooShort,
        mockRunId,
        noEncryptionKey,
        vmGlobalThis
      )
    ).rejects.toThrow(/Data too short to contain format prefix/);
  });
});

describe('decodeFormatPrefix legacy compatibility', () => {
  it('should handle legacy object data (non-Uint8Array)', () => {
    const legacyData = { message: 'hello', count: 42 };
    const result = decodeFormatPrefix(legacyData);

    expect(result.format).toBe(SerializationFormat.DEVALUE_V1);
    expect(result.payload).toBeInstanceOf(Uint8Array);

    // The payload should be JSON-encoded
    const decoded = new TextDecoder().decode(result.payload);
    expect(JSON.parse(decoded)).toEqual(legacyData);
  });

  it('should handle legacy array data (non-Uint8Array)', () => {
    const legacyData = [1, 2, 'three', { nested: true }];
    const result = decodeFormatPrefix(legacyData);

    expect(result.format).toBe(SerializationFormat.DEVALUE_V1);
    expect(result.payload).toBeInstanceOf(Uint8Array);

    const decoded = new TextDecoder().decode(result.payload);
    expect(JSON.parse(decoded)).toEqual(legacyData);
  });

  it('should handle legacy undefined data (non-Uint8Array)', () => {
    const legacyData = undefined;
    const result = decodeFormatPrefix(legacyData);

    expect(result.format).toBe(SerializationFormat.DEVALUE_V1);
    expect(result.payload).toBeInstanceOf(Uint8Array);

    // JSON.stringify(undefined) returns undefined (not a string),
    // which when encoded produces an empty Uint8Array
    expect(result.payload.length).toBe(0);
  });

  it('should still correctly handle v2 Uint8Array data', () => {
    // Create valid v2 data with 'devl' prefix
    const payload = new TextEncoder().encode('["test"]');
    const v2Data = new Uint8Array(4 + payload.length);
    v2Data.set(new TextEncoder().encode('devl'), 0);
    v2Data.set(payload, 4);

    const result = decodeFormatPrefix(v2Data);

    expect(result.format).toBe(SerializationFormat.DEVALUE_V1);
    expect(result.payload).toBeInstanceOf(Uint8Array);

    const decoded = new TextDecoder().decode(result.payload);
    expect(decoded).toBe('["test"]');
  });
});

// ---------------------------------------------------------------------------
// getSerializeStream / getDeserializeStream
// ---------------------------------------------------------------------------

describe('getSerializeStream', () => {
  // Empty reducers work for plain JSON-compatible values
  const reducers = {} as any;

  /** Write values and collect output concurrently (avoids backpressure deadlock) */
  async function serializeValues(values: unknown[]): Promise<Uint8Array[]> {
    const serialize = getSerializeStream(reducers, undefined);
    const results: Uint8Array[] = [];

    // Start reading before writing to avoid backpressure deadlock
    const readPromise = (async () => {
      const reader = serialize.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        results.push(value);
      }
    })();

    const writer = serialize.writable.getWriter();
    for (const value of values) {
      await writer.write(value);
    }
    await writer.close();
    await readPromise;
    return results;
  }

  /** Feed Uint8Array chunks into a deserialize stream and collect results */
  async function deserializeChunks(
    chunks: Uint8Array[],
    revivers: any
  ): Promise<unknown[]> {
    const deserialize = getDeserializeStream(revivers, undefined);
    const results: unknown[] = [];

    const readPromise = (async () => {
      const reader = deserialize.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        results.push(value);
      }
    })();

    const writer = deserialize.writable.getWriter();
    for (const chunk of chunks) {
      await writer.write(chunk);
    }
    await writer.close();
    await readPromise;
    return results;
  }

  it('should serialize each chunk with format prefix and length framing', async () => {
    const chunks = await serializeValues([{ hello: 'world' }, 42]);
    expect(chunks).toHaveLength(2);

    for (const chunk of chunks) {
      expect(chunk).toBeInstanceOf(Uint8Array);
      // Each chunk should be: [4-byte length][devl...payload...]
      expect(chunk.length).toBeGreaterThan(8); // 4 header + 4 prefix + payload

      // Read the length header
      const view = new DataView(
        chunk.buffer,
        chunk.byteOffset,
        chunk.byteLength
      );
      const frameLength = view.getUint32(0, false);
      expect(frameLength).toBe(chunk.length - 4);

      // Read the format prefix
      const prefix = new TextDecoder().decode(chunk.subarray(4, 8));
      expect(prefix).toBe('devl');
    }
  });

  it('should produce chunks that getDeserializeStream can parse', async () => {
    const revivers = getCommonRevivers(globalThis) as any;
    const original = [
      { message: 'hello', count: 42 },
      [1, 2, 3],
      'plain string',
      null,
    ];

    const serialized = await serializeValues(original);
    const results = await deserializeChunks(serialized, revivers);

    expect(results).toHaveLength(4);
    expect(results[0]).toEqual({ message: 'hello', count: 42 });
    expect(results[1]).toEqual([1, 2, 3]);
    expect(results[2]).toBe('plain string');
    expect(results[3]).toBe(null);
  });

  it('should handle deserializing when chunks are concatenated', async () => {
    const revivers = getCommonRevivers(globalThis) as any;
    const serialized = await serializeValues([{ a: 1 }, { b: 2 }, { c: 3 }]);

    // Concatenate all chunks into a single Uint8Array (simulates
    // transport coalescing multiple chunks into one read)
    const totalLength = serialized.reduce((sum, c) => sum + c.length, 0);
    const concatenated = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of serialized) {
      concatenated.set(chunk, offset);
      offset += chunk.length;
    }

    const results = await deserializeChunks([concatenated], revivers);
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ a: 1 });
    expect(results[1]).toEqual({ b: 2 });
    expect(results[2]).toEqual({ c: 3 });
  });

  it('should handle deserializing when chunks are split arbitrarily', async () => {
    const revivers = getCommonRevivers(globalThis) as any;
    const serialized = await serializeValues([{ key: 'value' }]);
    const fullData = serialized[0];

    // Split the chunk at an arbitrary point (in the middle of the frame)
    const splitPoint = Math.floor(fullData.length / 2);
    const part1 = fullData.slice(0, splitPoint);
    const part2 = fullData.slice(splitPoint);

    const results = await deserializeChunks([part1, part2], revivers);
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({ key: 'value' });
  });
});

describe('getDeserializeStream legacy fallback', () => {
  const revivers = getCommonRevivers(globalThis) as any;

  /** Feed Uint8Array chunks into a deserialize stream and collect results */
  async function deserializeChunks(chunks: Uint8Array[]): Promise<unknown[]> {
    const deserialize = getDeserializeStream(revivers, undefined);
    const results: unknown[] = [];

    const readPromise = (async () => {
      const reader = deserialize.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        results.push(value);
      }
    })();

    const writer = deserialize.writable.getWriter();
    for (const chunk of chunks) {
      await writer.write(chunk);
    }
    await writer.close();
    await readPromise;
    return results;
  }

  it('should parse legacy newline-delimited devalue text', async () => {
    const { stringify } = await import('devalue');
    const encoder = new TextEncoder();

    const line1 = `${stringify({ hello: 'world' })}\n`;
    const line2 = `${stringify(42)}\n`;
    const legacyData = encoder.encode(line1 + line2);

    const results = await deserializeChunks([legacyData]);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({ hello: 'world' });
    expect(results[1]).toBe(42);
  });

  it('should parse legacy single-line chunks', async () => {
    const { stringify } = await import('devalue');
    const encoder = new TextEncoder();

    const chunk1 = encoder.encode(`${stringify('hello')}\n`);
    const chunk2 = encoder.encode(`${stringify('world')}\n`);

    const results = await deserializeChunks([chunk1, chunk2]);
    expect(results).toHaveLength(2);
    expect(results[0]).toBe('hello');
    expect(results[1]).toBe('world');
  });
});

describe('stream encryption round-trip', () => {
  // Real 32-byte AES-256 test key
  const testKeyRaw = new Uint8Array([
    0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
    0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
    0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
  ]);
  let cryptoKey: CryptoKey;
  beforeAll(async () => {
    cryptoKey = await importKey(testKeyRaw);
  });

  const reducers = {} as any;
  const revivers = getCommonRevivers(globalThis) as any;

  /** Serialize values through an encrypted stream */
  async function encryptedSerialize(values: unknown[]): Promise<Uint8Array[]> {
    const serialize = getSerializeStream(reducers, cryptoKey);
    const results: Uint8Array[] = [];
    const readPromise = (async () => {
      const reader = serialize.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        results.push(value);
      }
    })();
    const writer = serialize.writable.getWriter();
    for (const value of values) {
      await writer.write(value);
    }
    await writer.close();
    await readPromise;
    return results;
  }

  /** Deserialize chunks through a decrypting stream */
  async function encryptedDeserialize(
    chunks: Uint8Array[],
    key: CryptoKey | undefined
  ): Promise<unknown[]> {
    const deserialize = getDeserializeStream(revivers, key);
    const results: unknown[] = [];
    const readPromise = (async () => {
      const reader = deserialize.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        results.push(value);
      }
    })();
    const writer = deserialize.writable.getWriter();
    for (const chunk of chunks) {
      await writer.write(chunk);
    }
    await writer.close();
    await readPromise;
    return results;
  }

  it('should produce encrypted frames with encr prefix inside length header', async () => {
    const chunks = await encryptedSerialize([{ hello: 'world' }]);
    expect(chunks).toHaveLength(1);

    const chunk = chunks[0];
    // Frame structure: [4-byte length][encr...encrypted payload...]
    expect(chunk.length).toBeGreaterThan(8);

    // Length header should be valid
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const frameLength = view.getUint32(0, false);
    expect(frameLength).toBe(chunk.length - 4);

    // Format prefix should be 'encr' (not 'devl')
    const prefix = new TextDecoder().decode(chunk.subarray(4, 8));
    expect(prefix).toBe('encr');
  });

  it('should round-trip encrypted serialize -> deserialize with correct key', async () => {
    const original = [
      { message: 'secret', count: 42 },
      [1, 2, 3],
      'plain string',
      null,
      true,
    ];

    const encrypted = await encryptedSerialize(original);
    const results = await encryptedDeserialize(encrypted, cryptoKey);

    expect(results).toHaveLength(5);
    expect(results[0]).toEqual({ message: 'secret', count: 42 });
    expect(results[1]).toEqual([1, 2, 3]);
    expect(results[2]).toBe('plain string');
    expect(results[3]).toBe(null);
    expect(results[4]).toBe(true);
  });

  it('should handle multiple encrypted frames concatenated into a single chunk', async () => {
    const encrypted = await encryptedSerialize([{ a: 1 }, { b: 2 }, { c: 3 }]);

    // Concatenate all frames into one big chunk (simulating transport coalescing)
    const totalLength = encrypted.reduce((sum, c) => sum + c.length, 0);
    const concatenated = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of encrypted) {
      concatenated.set(chunk, offset);
      offset += chunk.length;
    }

    const results = await encryptedDeserialize([concatenated], cryptoKey);
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ a: 1 });
    expect(results[1]).toEqual({ b: 2 });
    expect(results[2]).toEqual({ c: 3 });
  });

  it('should handle encrypted frames split across multiple transport chunks', async () => {
    const encrypted = await encryptedSerialize([{ data: 'split me' }]);
    const frame = encrypted[0];

    // Split the single frame into two chunks at an arbitrary point
    const splitPoint = Math.floor(frame.length / 2);
    const chunk1 = frame.slice(0, splitPoint);
    const chunk2 = frame.slice(splitPoint);

    const results = await encryptedDeserialize([chunk1, chunk2], cryptoKey);
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({ data: 'split me' });
  });

  it('should error when encrypted data is encountered without a key', async () => {
    const encrypted = await encryptedSerialize([{ secret: true }]);

    // Try to deserialize without a key — should error
    const deserialize = getDeserializeStream(revivers, undefined);

    const readPromise = (async () => {
      const reader = deserialize.readable.getReader();
      const results: unknown[] = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        results.push(value);
      }
      return results;
    })();

    const writer = deserialize.writable.getWriter();
    for (const chunk of encrypted) {
      // The write or close may throw because controller.error() aborts the stream
      await writer.write(chunk).catch(() => {});
    }
    await writer.close().catch(() => {});

    await expect(readPromise).rejects.toThrow(
      'Encrypted stream data encountered but no encryption key is available'
    );
  });

  it('should error with a RuntimeDecryptionError carrying the encr prefix when a frame is tampered', async () => {
    const encrypted = await encryptedSerialize([{ secret: true }]);
    const frame = encrypted[0];

    // Tamper with the last byte (inside the GCM auth tag) to force an
    // auth-tag verification failure during stream decryption.
    const tampered = new Uint8Array(frame);
    tampered[tampered.length - 1] ^= 0xff;

    const deserialize = getDeserializeStream(revivers, cryptoKey);
    const readPromise = (async () => {
      const reader = deserialize.readable.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    })();

    const writer = deserialize.writable.getWriter();
    // The write/close may reject because controller.error() aborts the stream.
    await writer.write(tampered).catch(() => {});
    await writer.close().catch(() => {});

    const error = await readPromise.catch((e) => e);
    expect(RuntimeDecryptionError.is(error)).toBe(true);
    // The stream decrypt path must enrich the context with the real outer
    // envelope prefix (`encr`), not the nonce bytes — mirroring the regular
    // payload decryption path.
    expect(error.context).toMatchObject({
      operation: 'decrypt',
      formatPrefix: 'encr',
    });
  });

  it('should not encrypt when cryptoKey is undefined', async () => {
    // Serialize without encryption
    const serialize = getSerializeStream(reducers, undefined);
    const results: Uint8Array[] = [];
    const readPromise = (async () => {
      const reader = serialize.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        results.push(value);
      }
    })();
    const writer = serialize.writable.getWriter();
    await writer.write({ hello: 'world' });
    await writer.close();
    await readPromise;

    // Should have 'devl' prefix (not 'encr')
    const prefix = new TextDecoder().decode(results[0].subarray(4, 8));
    expect(prefix).toBe('devl');

    // Should be deserializable without a key
    const deserialized = await encryptedDeserialize(results, undefined);
    expect(deserialized[0]).toEqual({ hello: 'world' });
  });

  it('should handle large payloads with encryption', async () => {
    // Create a large object that produces a significant serialized payload
    const largeArray = Array.from({ length: 1000 }, (_, i) => ({
      index: i,
      value: `item-${i}`,
      nested: { a: i * 2, b: i * 3 },
    }));

    const encrypted = await encryptedSerialize([largeArray]);
    const results = await encryptedDeserialize(encrypted, cryptoKey);

    expect(results).toHaveLength(1);
    expect(results[0]).toEqual(largeArray);
  });

  /** Write one chunk through a serialize stream and return the stream's error */
  async function serializeError(
    key: Parameters<typeof getSerializeStream>[1],
    value: unknown
  ): Promise<unknown> {
    const serialize = getSerializeStream(reducers, key);
    const readPromise = serialize.readable.getReader().read();
    const writer = serialize.writable.getWriter();
    await writer.write(value).catch(() => {});
    return readPromise.then(
      () => expect.fail('expected the serialize stream to error'),
      (error: unknown) => error
    );
  }

  it.each([
    { label: 'transport failure', options: { code: 'TRANSPORT' } },
    { label: 'timeout', options: { code: 'TIMEOUT' } },
    { label: '503', options: { status: 503 } },
  ])('should pass a key lookup $label through unwrapped so the step retries', async ({
    options,
  }) => {
    const lookupError = new WorkflowWorldError(
      'GET /v1/workflow/run-key failed',
      options
    );

    const error = await serializeError(() => Promise.reject(lookupError), {
      hello: 'world',
    });

    expect(error).toBe(lookupError);
  });

  /** The shape world-vercel throws for a non-2xx run-key response */
  function runKeyFetchError(status: number): Error {
    return Object.assign(new Error(`Failed to fetch run key: HTTP ${status}`), {
      name: 'RunKeyFetchError',
      status,
    });
  }

  it.each([
    429, 500, 503,
  ])('should pass a key lookup HTTP %i without a world error type through unwrapped so the step retries', async (status) => {
    const lookupError = runKeyFetchError(status);

    const error = await serializeError(() => Promise.reject(lookupError), {
      hello: 'world',
    });

    expect(error).toBe(lookupError);
  });

  it.each([
    {
      label: '404',
      lookupError: new WorkflowWorldError('GET /v1/workflow/run-key failed', {
        status: 404,
      }),
    },
    {
      label: 'HTTP 404 without a world error type',
      lookupError: runKeyFetchError(404),
    },
    { label: 'non-world error', lookupError: new Error('bad key material') },
  ])('should raise a fatal EncryptionKeyLookupError for a key lookup $label', async ({
    lookupError,
  }) => {
    const error = await serializeError(() => Promise.reject(lookupError), {
      hello: 'world',
    });

    expect(error).toBeInstanceOf(EncryptionKeyLookupError);
    expect(FatalError.is(error)).toBe(true);
    expect((error as EncryptionKeyLookupError).cause).toBe(lookupError);
    expect((error as Error).message).toContain(lookupError.message);
  });

  it('should still raise a SerializationError for a chunk that cannot be serialized', async () => {
    const error = await serializeError(async () => cryptoKey, {
      fn: () => {},
    });

    expect(error).toBeInstanceOf(SerializationError);
  });
});

describe('stream sealing round-trip (encp)', () => {
  const K = new Uint8Array(32).fill(0x33);
  const reducers = {} as any;
  const revivers = getCommonRevivers(globalThis) as any;

  let keyPair: Awaited<ReturnType<typeof deriveRunKeyPair>>;
  let runKeys: ReturnType<typeof runPayloadKeys>;
  beforeAll(async () => {
    keyPair = await deriveRunKeyPair(K);
    runKeys = runPayloadKeys(await importKey(K), keyPair);
  });

  /** Drive a serialize stream with the given key, collecting frames. */
  async function serializeWith(
    key: Parameters<typeof getSerializeStream>[1],
    values: unknown[]
  ): Promise<Uint8Array[]> {
    const serialize = getSerializeStream(reducers, key);
    const results: Uint8Array[] = [];
    const readPromise = (async () => {
      const reader = serialize.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        results.push(value);
      }
    })();
    const writer = serialize.writable.getWriter();
    for (const value of values) await writer.write(value);
    await writer.close();
    await readPromise;
    return results;
  }

  async function deserializeWith(
    key: Parameters<typeof getDeserializeStream>[1],
    chunks: Uint8Array[]
  ): Promise<unknown[]> {
    const deserialize = getDeserializeStream(revivers, key);
    const results: unknown[] = [];
    const readPromise = (async () => {
      const reader = deserialize.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        results.push(value);
      }
    })();
    const writer = deserialize.writable.getWriter();
    for (const chunk of chunks) await writer.write(chunk);
    await writer.close();
    await readPromise;
    return results;
  }

  it('emits encp-prefixed frames with the length header in the clear', async () => {
    const frames = await serializeWith(sealTo(keyPair.publicKey), [
      { hello: 'world' },
    ]);
    expect(frames).toHaveLength(1);

    const frame = frames[0];
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    // Frame boundaries must stay readable without any key so a reader can
    // still find them regardless of transport chunking.
    expect(view.getUint32(0, false)).toBe(frame.length - 4);
    expect(new TextDecoder().decode(frame.subarray(4, 8))).toBe('encp');
  });

  it('round-trips: cross-run writer seals frames, owning run opens them', async () => {
    const original = [
      { message: 'secret', count: 42 },
      [1, 2, 3],
      'plain',
      null,
    ];
    const sealed = await serializeWith(sealTo(keyPair.publicKey), original);
    expect(await deserializeWith(runKeys, sealed)).toEqual(original);
  });

  it('handles sealed frames coalesced into one transport chunk', async () => {
    const sealed = await serializeWith(sealTo(keyPair.publicKey), [
      { a: 1 },
      { b: 2 },
      { c: 3 },
    ]);
    const total = sealed.reduce((sum, c) => sum + c.length, 0);
    const concatenated = new Uint8Array(total);
    let offset = 0;
    for (const chunk of sealed) {
      concatenated.set(chunk, offset);
      offset += chunk.length;
    }

    expect(await deserializeWith(runKeys, [concatenated])).toEqual([
      { a: 1 },
      { b: 2 },
      { c: 3 },
    ]);
  });

  it('handles a sealed frame split across transport chunks', async () => {
    const sealed = await serializeWith(sealTo(keyPair.publicKey), [
      { data: 'split me' },
    ]);
    const frame = sealed[0];
    const mid = Math.floor(frame.length / 2);

    expect(
      await deserializeWith(runKeys, [frame.slice(0, mid), frame.slice(mid)])
    ).toEqual([{ data: 'split me' }]);
  });

  it('amortizes one KEM across all frames of a stream', async () => {
    // Sealing per frame would mean a keygen + ECDH + HKDF per chunk. The
    // session reuses one encapsulation, so every frame carries the same
    // ephemeral public key — that is the observable signal of amortization.
    const frames = await serializeWith(
      sealTo(keyPair.publicKey),
      Array.from({ length: 25 }, (_, i) => ({ i }))
    );

    // Ephemeral public key sits after [4-byte length][encp].
    const ephemerals = new Set(
      frames.map((f) => Array.from(f.subarray(8, 40)).join(','))
    );
    expect(ephemerals.size).toBe(1);

    // ...and it still round-trips.
    expect(await deserializeWith(runKeys, frames)).toEqual(
      Array.from({ length: 25 }, (_, i) => ({ i }))
    );
  });

  it('never repeats a (content key, nonce) pair across frames', async () => {
    // Regression guard for the nonce-reuse hazard: every frame carries
    // identical plaintext, so any reuse of a (key, nonce) pair would show up
    // as byte-identical ciphertext. Under AES-GCM that leaks the plaintext
    // XOR and the auth subkey, which would let anyone with read access forge
    // frames.
    const frames = await serializeWith(
      sealTo(keyPair.publicKey),
      Array.from({ length: 100 }, () => ({ same: 'payload' }))
    );

    const bodies = new Set(frames.map((f) => Array.from(f).join(',')));
    expect(bodies.size).toBe(100);
  });

  it('never reuses a content key across writers, so reconnects and replays are safe', async () => {
    // Each stream instance is a fresh writer — modelling a reconnect or a
    // durable replay. Every incarnation must derive its own content key, so
    // that restarting frame numbering at zero can never collide.
    const runs = await Promise.all(
      Array.from({ length: 10 }, () =>
        serializeWith(sealTo(keyPair.publicKey), [{ frame: 0 }])
      )
    );

    // The ephemeral public key sits right after the 4-byte length header and
    // the 4-byte 'encp' prefix.
    const ephemeralKeys = new Set(
      runs.map((frames) => Array.from(frames[0].subarray(8, 40)).join(','))
    );
    expect(ephemeralKeys.size).toBe(10);

    // Every replay still decodes correctly.
    for (const frames of runs) {
      expect(await deserializeWith(runKeys, frames)).toEqual([{ frame: 0 }]);
    }
  });

  it('decodes frames from multiple writers despite the single-entry cache', async () => {
    // The reader caches one decapsulation, keyed by ephemeral public key. Two
    // writers on one stream means alternating keys and therefore cache
    // eviction on every frame — correctness must not depend on hit rate.
    const a = await serializeWith(sealTo(keyPair.publicKey), [
      { writer: 'a', n: 1 },
      { writer: 'a', n: 2 },
    ]);
    const b = await serializeWith(sealTo(keyPair.publicKey), [
      { writer: 'b', n: 1 },
      { writer: 'b', n: 2 },
    ]);

    // Sanity: the two writers really did use different ephemeral keys.
    expect(Array.from(a[0].subarray(8, 40)).join(',')).not.toBe(
      Array.from(b[0].subarray(8, 40)).join(',')
    );

    // Interleave them so the cache is evicted on each frame.
    const interleaved = [a[0], b[0], a[1], b[1]];
    expect(await deserializeWith(runKeys, interleaved)).toEqual([
      { writer: 'a', n: 1 },
      { writer: 'b', n: 1 },
      { writer: 'a', n: 2 },
      { writer: 'b', n: 2 },
    ]);
  });

  it('keeps decoding after a corrupt sealed frame poisons nothing', async () => {
    // A failed decapsulation must not leave a broken entry cached, or one bad
    // frame would take out every later frame from the same writer.
    const good = await serializeWith(sealTo(keyPair.publicKey), [{ ok: true }]);
    const corrupt = new Uint8Array(good[0]);
    // Corrupt the ephemeral key into a low-order point so decapsulation fails
    // (as opposed to merely failing the auth tag).
    corrupt.fill(0, 8, 40);

    const deserialize = getDeserializeStream(revivers, runKeys);
    const readPromise = (async () => {
      const reader = deserialize.readable.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    })();
    const writer = deserialize.writable.getWriter();
    await writer.write(corrupt).catch(() => {});
    await writer.close().catch(() => {});
    await expect(readPromise).rejects.toThrow(RuntimeDecryptionError);

    // A fresh reader with the same keys still works.
    expect(await deserializeWith(runKeys, good)).toEqual([{ ok: true }]);
  });

  it('errors when sealed frames arrive without a run keypair', async () => {
    const sealed = await serializeWith(sealTo(keyPair.publicKey), [
      { secret: true },
    ]);

    // A bare symmetric key cannot open sealed frames.
    const deserialize = getDeserializeStream(revivers, await importKey(K));
    const readPromise = (async () => {
      const reader = deserialize.readable.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    })();
    const writer = deserialize.writable.getWriter();
    for (const chunk of sealed) await writer.write(chunk).catch(() => {});
    await writer.close().catch(() => {});

    const error = await readPromise.catch((e) => e);
    expect(RuntimeDecryptionError.is(error)).toBe(true);
    expect(error.message).toMatch(/no run keypair is available/);
    expect(error.context).toMatchObject({
      operation: 'decrypt',
      formatPrefix: 'encp',
    });
  });

  it('errors with the encp prefix in context when a sealed frame is tampered', async () => {
    const sealed = await serializeWith(sealTo(keyPair.publicKey), [
      { secret: true },
    ]);
    const tampered = new Uint8Array(sealed[0]);
    tampered[tampered.length - 1] ^= 0xff;

    const deserialize = getDeserializeStream(revivers, runKeys);
    const readPromise = (async () => {
      const reader = deserialize.readable.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    })();
    const writer = deserialize.writable.getWriter();
    await writer.write(tampered).catch(() => {});
    await writer.close().catch(() => {});

    const error = await readPromise.catch((e) => e);
    expect(RuntimeDecryptionError.is(error)).toBe(true);
    expect(error.context).toMatchObject({
      operation: 'decrypt',
      formatPrefix: 'encp',
    });
  });

  it("still writes symmetric frames for a run's own stream", async () => {
    // Same-run streams keep using `encr` even though the holder of
    // RunPayloadKeys could seal — see the PayloadKey docs.
    const frames = await serializeWith(runKeys, [{ own: true }]);
    expect(new TextDecoder().decode(frames[0].subarray(4, 8))).toBe('encr');
    expect(await deserializeWith(runKeys, frames)).toEqual([{ own: true }]);
  });
});

describe('encryption integration', () => {
  // Real 32-byte AES-256 test key (raw bytes for importKey)
  const testKeyRaw = new Uint8Array([
    0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
    0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
    0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
  ]);
  // A different key for wrong-key tests
  const wrongKeyRaw = new Uint8Array(32);
  wrongKeyRaw.fill(0xff);

  let testKey: CryptoKey;
  let wrongKey: CryptoKey;
  beforeAll(async () => {
    testKey = await importKey(testKeyRaw);
    wrongKey = await importKey(wrongKeyRaw);
  });

  it('should encrypt workflow arguments when key is provided', async () => {
    const testRunId = 'wrun_test123';
    const testValue = { message: 'secret data', count: 42 };

    const encrypted = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      [],
      globalThis,
      false
    );

    // Should be a Uint8Array with 'encr' prefix
    expect(encrypted).toBeInstanceOf(Uint8Array);
    const prefix = new TextDecoder().decode(
      (encrypted as Uint8Array).subarray(0, 4)
    );
    expect(prefix).toBe('encr');
  });

  it('should decrypt workflow arguments with correct key', async () => {
    const testRunId = 'wrun_test123';
    const testValue = { message: 'secret data', count: 42 };

    const encrypted = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      [],
      globalThis,
      false
    );

    const decrypted = await hydrateWorkflowArguments(
      encrypted,
      testRunId,
      testKey,
      globalThis,
      {}
    );

    expect(decrypted).toEqual(testValue);
  });

  it('should fail to decrypt with wrong key', async () => {
    const testRunId = 'wrun_test123';
    const testValue = { message: 'secret data' };

    const encrypted = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      [],
      globalThis,
      false
    );

    // AES-GCM auth tag check should fail with wrong key
    await expect(
      hydrateWorkflowArguments(encrypted, testRunId, wrongKey, globalThis, {})
    ).rejects.toThrow();
  });

  it('should not encrypt when no key is provided', async () => {
    const testRunId = 'wrun_test123';
    const testValue = { message: 'plain data' };

    const serialized = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      undefined,
      [],
      globalThis,
      false
    );

    // Should be a Uint8Array with 'devl' prefix (not encrypted)
    expect(serialized).toBeInstanceOf(Uint8Array);
    const prefix = new TextDecoder().decode(
      (serialized as Uint8Array).subarray(0, 4)
    );
    expect(prefix).toBe('devl');
  });

  it('should handle unencrypted data when key is provided', async () => {
    const testRunId = 'wrun_test123';
    const testValue = { message: 'plain data' };

    // Serialize without encryption
    const serialized = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      undefined,
      [],
      globalThis,
      false
    );

    // Hydrate with key — should still work because data isn't encrypted
    const hydrated = await hydrateWorkflowArguments(
      serialized,
      testRunId,
      testKey,
      globalThis,
      {}
    );

    expect(hydrated).toEqual(testValue);
  });

  it('should encrypt step arguments', async () => {
    const testRunId = 'wrun_test123';
    const testValue = ['arg1', { nested: 'value' }, 123];

    const encrypted = await dehydrateStepArguments(
      testValue,
      testRunId,
      testKey,
      globalThis,
      false
    );

    // Should have 'encr' prefix
    expect(encrypted).toBeInstanceOf(Uint8Array);
    const prefix = new TextDecoder().decode(
      (encrypted as Uint8Array).subarray(0, 4)
    );
    expect(prefix).toBe('encr');

    // Should round-trip correctly
    const decrypted = await hydrateStepArguments(
      encrypted,
      testRunId,
      testKey,
      [],
      globalThis
    );

    expect(decrypted).toEqual(testValue);
  });

  it('should encrypt step return values', async () => {
    const testRunId = 'wrun_test123';
    const testValue = { result: 'success', data: [1, 2, 3] };

    const encrypted = await dehydrateStepReturnValue(
      testValue,
      testRunId,
      testKey,
      [],
      globalThis
    );

    // Should have 'encr' prefix
    expect(encrypted).toBeInstanceOf(Uint8Array);
    const prefix = new TextDecoder().decode(
      (encrypted as Uint8Array).subarray(0, 4)
    );
    expect(prefix).toBe('encr');

    // Should round-trip correctly
    const decrypted = await hydrateStepReturnValue(
      encrypted,
      testRunId,
      testKey,
      globalThis
    );

    expect(decrypted).toEqual(testValue);
  });

  it('should encrypt workflow return values', async () => {
    const testRunId = 'wrun_test123';
    const testValue = { final: 'result', timestamp: Date.now() };

    const encrypted = await dehydrateWorkflowReturnValue(
      testValue,
      testRunId,
      testKey,
      globalThis
    );

    // Should have 'encr' prefix
    expect(encrypted).toBeInstanceOf(Uint8Array);
    const prefix = new TextDecoder().decode(
      (encrypted as Uint8Array).subarray(0, 4)
    );
    expect(prefix).toBe('encr');

    // Should round-trip correctly
    const decrypted = await hydrateWorkflowReturnValue(
      encrypted,
      testRunId,
      testKey,
      [],
      globalThis,
      {}
    );

    expect(decrypted).toEqual(testValue);
  });

  it('should produce different ciphertext for same plaintext (nonce randomness)', async () => {
    const testRunId = 'wrun_test123';
    const testValue = { message: 'same data' };

    const encrypted1 = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      [],
      globalThis,
      false
    );

    const encrypted2 = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      [],
      globalThis,
      false
    );

    // Both should decrypt to the same value
    const decrypted1 = await hydrateWorkflowArguments(
      encrypted1,
      testRunId,
      testKey,
      globalThis
    );
    const decrypted2 = await hydrateWorkflowArguments(
      encrypted2,
      testRunId,
      testKey,
      globalThis
    );
    expect(decrypted1).toEqual(testValue);
    expect(decrypted2).toEqual(testValue);

    // But the ciphertext should differ due to random nonce
    expect(encrypted1).not.toEqual(encrypted2);
  });

  it('should throw when decrypting encrypted data without a key', async () => {
    const testRunId = 'wrun_test123';
    const testValue = { message: 'secret' };

    const encrypted = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      [],
      globalThis,
      false
    );

    await expect(
      hydrateWorkflowArguments(encrypted, testRunId, undefined, globalThis)
    ).rejects.toThrow('Encrypted data encountered but no encryption key');
  });

  it('should round-trip Date through encryption', async () => {
    const testRunId = 'wrun_test123';
    const testValue = new Date('2025-07-17T04:30:34.824Z');

    const encrypted = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      []
    );
    const decrypted = await hydrateWorkflowArguments(
      encrypted,
      testRunId,
      testKey
    );

    expect(decrypted).toBeInstanceOf(Date);
    expect((decrypted as Date).toISOString()).toBe('2025-07-17T04:30:34.824Z');
  });

  it('should round-trip Map through encryption', async () => {
    const testRunId = 'wrun_test123';
    const testValue = new Map([
      ['key1', 'value1'],
      ['key2', 42],
    ]);

    const encrypted = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      []
    );
    const decrypted = (await hydrateWorkflowArguments(
      encrypted,
      testRunId,
      testKey
    )) as Map<string, unknown>;

    expect(decrypted).toBeInstanceOf(Map);
    expect(decrypted.get('key1')).toBe('value1');
    expect(decrypted.get('key2')).toBe(42);
  });

  it('should round-trip Set through encryption', async () => {
    const testRunId = 'wrun_test123';
    const testValue = new Set([1, 'two', true]);

    const encrypted = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      []
    );
    const decrypted = (await hydrateWorkflowArguments(
      encrypted,
      testRunId,
      testKey
    )) as Set<unknown>;

    expect(decrypted).toBeInstanceOf(Set);
    expect(decrypted.has(1)).toBe(true);
    expect(decrypted.has('two')).toBe(true);
    expect(decrypted.has(true)).toBe(true);
  });

  it('should round-trip BigInt through encryption', async () => {
    const testRunId = 'wrun_test123';
    const testValue = BigInt('9007199254740992');

    const encrypted = await dehydrateWorkflowArguments(
      testValue,
      testRunId,
      testKey,
      []
    );
    const decrypted = await hydrateWorkflowArguments(
      encrypted,
      testRunId,
      testKey
    );

    expect(decrypted).toBe(BigInt('9007199254740992'));
  });
});

describe('encrypt/decrypt primitives', () => {
  const testKeyRaw = new Uint8Array([
    0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
    0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
    0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
  ]);
  let testKey: CryptoKey;
  beforeAll(async () => {
    testKey = await importKey(testKeyRaw);
  });

  it('should round-trip arbitrary data', async () => {
    const data = new TextEncoder().encode('hello world');
    const encrypted = await encrypt(testKey, data);
    const decrypted = await decrypt(testKey, encrypted);
    expect(decrypted).toEqual(data);
  });

  it('should round-trip empty data', async () => {
    const data = new Uint8Array(0);
    const encrypted = await encrypt(testKey, data);
    const decrypted = await decrypt(testKey, encrypted);
    expect(decrypted).toEqual(data);
  });

  it('should produce nonce + ciphertext output', async () => {
    const data = new TextEncoder().encode('test');
    const encrypted = await encrypt(testKey, data);
    // Output should be: 12 bytes nonce + ciphertext (at least 16 bytes for GCM auth tag)
    expect(encrypted.byteLength).toBeGreaterThanOrEqual(12 + 16);
  });

  it('should produce different ciphertext each time (random nonce)', async () => {
    const data = new TextEncoder().encode('same input');
    const enc1 = await encrypt(testKey, data);
    const enc2 = await encrypt(testKey, data);
    // Different nonces → different ciphertext
    expect(enc1).not.toEqual(enc2);
    // But both decrypt to the same plaintext
    expect(await decrypt(testKey, enc1)).toEqual(data);
    expect(await decrypt(testKey, enc2)).toEqual(data);
  });

  it('should reject keys that are not 32 bytes via importKey', async () => {
    const shortKey = new Uint8Array(16);
    await expect(importKey(shortKey)).rejects.toThrow(
      'Encryption key must be exactly 32 bytes'
    );
  });

  it('should reject truncated ciphertext', async () => {
    const tooShort = new Uint8Array(10); // Less than nonce (12) + auth tag (16)
    await expect(decrypt(testKey, tooShort)).rejects.toThrow(
      'Encrypted data too short'
    );
  });

  it('should fail with wrong key (auth tag mismatch)', async () => {
    const data = new TextEncoder().encode('secret');
    const encrypted = await encrypt(testKey, data);
    const wrongKey = await importKey(new Uint8Array(32).fill(0xff));
    await expect(decrypt(wrongKey, encrypted)).rejects.toThrow();
  });

  it('should fail with tampered ciphertext', async () => {
    const data = new TextEncoder().encode('integrity check');
    const encrypted = await encrypt(testKey, data);
    // Flip a byte in the ciphertext (past the nonce)
    encrypted[15] ^= 0xff;
    await expect(decrypt(testKey, encrypted)).rejects.toThrow();
  });
});

describe('maybeEncrypt / maybeDecrypt', () => {
  const testKeyRaw = new Uint8Array([
    0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
    0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
    0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
  ]);
  let testKey: CryptoKey;
  beforeAll(async () => {
    testKey = await importKey(testKeyRaw);
  });

  it('should pass through data unchanged when key is undefined', async () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const result = await maybeEncrypt(data, undefined);
    expect(result).toBe(data); // Same reference
  });

  it('should encrypt and add "encr" prefix when key is provided', async () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const result = await maybeEncrypt(data, testKey);
    expect(result).not.toBe(data);
    expect(isEncrypted(result)).toBe(true);
  });

  it('should round-trip through maybeEncrypt/maybeDecrypt', async () => {
    const data = new Uint8Array([10, 20, 30, 40, 50]);
    const encrypted = await maybeEncrypt(data, testKey);
    const decrypted = await maybeDecrypt(encrypted, testKey);
    expect(decrypted).toEqual(data);
  });

  it('should pass through non-Uint8Array values in maybeDecrypt', async () => {
    const legacyData = [1, 'hello', { key: 'value' }];
    const result = await maybeDecrypt(legacyData, testKey);
    expect(result).toBe(legacyData); // Same reference
  });

  it('should pass through unencrypted Uint8Array in maybeDecrypt', async () => {
    // Data with 'devl' prefix (not encrypted)
    const prefix = new TextEncoder().encode('devl');
    const payload = new TextEncoder().encode('test');
    const data = new Uint8Array(prefix.length + payload.length);
    data.set(prefix, 0);
    data.set(payload, prefix.length);

    const result = await maybeDecrypt(data, testKey);
    expect(result).toBe(data); // Same reference — not encrypted, passed through
  });

  it('should throw when encrypted data has no key', async () => {
    const data = new Uint8Array([1, 2, 3]);
    const encrypted = await maybeEncrypt(data, testKey);
    await expect(maybeDecrypt(encrypted, undefined)).rejects.toThrow(
      'Encrypted data encountered but no encryption key'
    );
  });
});

describe('isEncrypted', () => {
  it('should return true for data with "encr" prefix', () => {
    const prefix = new TextEncoder().encode('encr');
    const data = new Uint8Array(prefix.length + 10);
    data.set(prefix, 0);
    expect(isEncrypted(data)).toBe(true);
  });

  it('should return false for data with "devl" prefix', () => {
    const prefix = new TextEncoder().encode('devl');
    const data = new Uint8Array(prefix.length + 10);
    data.set(prefix, 0);
    expect(isEncrypted(data)).toBe(false);
  });

  it('should return false for non-Uint8Array values', () => {
    expect(isEncrypted('hello')).toBe(false);
    expect(isEncrypted(42)).toBe(false);
    expect(isEncrypted(null)).toBe(false);
    expect(isEncrypted(undefined)).toBe(false);
    expect(isEncrypted([1, 2, 3])).toBe(false);
  });

  it('should return false for data shorter than prefix length', () => {
    expect(isEncrypted(new Uint8Array(2))).toBe(false);
  });
});

// ============================================================================
// AbortController / AbortSignal serialization
// ============================================================================

describe('AbortController serialization', () => {
  const { globalThis: vmGlobalThis } = createContext({
    seed: 'test-abort-serde',
    fixedTimestamp: 1714857600000,
  });
  // The workflow VM does NOT use the real AbortController/AbortSignal
  // (their prototypes have getter-only properties like `aborted`).
  // The real workflow VM uses lightweight stubs from workflow/abort-controller.ts.
  // Workflow revivers use Object.create(global.AbortController?.prototype ?? {})
  // which falls back to a plain object when the VM doesn't have them set.

  // Set up common web globals that workflow reducers check via instanceof
  vmGlobalThis.Request = globalThis.Request;
  vmGlobalThis.Response = globalThis.Response;
  vmGlobalThis.Headers = globalThis.Headers;
  vmGlobalThis.ReadableStream = globalThis.ReadableStream;
  vmGlobalThis.WritableStream = globalThis.WritableStream;

  describe('workflow arguments (external → workflow)', () => {
    it('AbortController round-trip preserves type, signal.aborted === false', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT0000000000001';
      try {
        const controller = new AbortController();
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          controller,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        );

        // Workflow revivers produce stubs with symbols and properties
        expect(hydrated.signal).toBeDefined();
        expect(hydrated.signal.aborted).toBe(false);
        expect((hydrated as any)[ABORT_STREAM_NAME]).toBeDefined();
        expect((hydrated as any)[ABORT_HOOK_TOKEN]).toBeDefined();
        expect((hydrated.signal as any)[ABORT_STREAM_NAME]).toBeDefined();
        expect((hydrated.signal as any)[ABORT_HOOK_TOKEN]).toBeDefined();
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('revived signal addEventListener fires when signal aborts (regression: was no-op stub)', async () => {
      // Regression: workflow-VM revivers previously produced plain objects
      // with addEventListener: () => {}. signal.addEventListener('abort', fn)
      // after hydration silently dropped the listener. Now revivers use
      // WorkflowAbortSignal so listeners actually fire.
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT0000000000ADD';
      try {
        const controller = new AbortController();
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          controller,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        );

        let fired = 0;
        hydrated.signal.addEventListener('abort', () => {
          fired += 1;
        });

        // Drive the abort through _setAborted (the same path the events
        // consumer uses on replay) — the listener must fire.
        hydrated.signal._setAborted('addEventListener-fires-reason');

        expect(fired).toBe(1);
        expect(hydrated.signal.aborted).toBe(true);
        expect(hydrated.signal.reason).toBe('addEventListener-fires-reason');

        // throwIfAborted on the revived signal must throw with the reason
        expect(() => hydrated.signal.throwIfAborted()).toThrow(
          'addEventListener-fires-reason'
        );
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('revived already-aborted signal fires addEventListener synchronously', async () => {
      // Native AbortSignal fires addEventListener('abort', fn) microtask-async
      // when already-aborted; WorkflowAbortSignal fires synchronously for
      // deterministic replay. Either way, the listener must fire.
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT0000000000ADX';
      try {
        const controller = new AbortController();
        controller.abort('pre-aborted');
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          controller,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        );

        let fired = 0;
        hydrated.signal.addEventListener('abort', () => {
          fired += 1;
        });
        // Synchronous on WorkflowAbortSignal (deterministic for replay).
        expect(fired).toBe(1);
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('already-aborted AbortController: signal.aborted === true after hydration', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT0000000000002';
      try {
        const controller = new AbortController();
        controller.abort('test reason');
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          controller,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        );

        expect(hydrated.signal.aborted).toBe(true);
        expect(hydrated.signal.reason).toBe('test reason');
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('AbortSignal (standalone) round-trip', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT0000000000003';
      try {
        const controller = new AbortController();
        const signal = controller.signal;
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          signal,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        );

        expect(hydrated.aborted).toBe(false);
        expect((hydrated as any)[ABORT_STREAM_NAME]).toBeDefined();
        expect((hydrated as any)[ABORT_HOOK_TOKEN]).toBeDefined();
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('AbortSignal.abort() static: serialized with aborted=true', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT0000000000004';
      try {
        // Use a string reason because the default DOMException from
        // AbortSignal.abort() is not serializable (isNativeError returns
        // false for DOMException)
        const signal = AbortSignal.abort('aborted');
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          signal,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        );

        expect(hydrated.aborted).toBe(true);
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('AbortSignal.abort("custom reason"): reason preserved through round-trip', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT0000000000005';
      try {
        const signal = AbortSignal.abort('custom reason');
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          signal,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        );

        expect(hydrated.aborted).toBe(true);
        expect(hydrated.reason).toBe('custom reason');
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });
  });

  describe('step arguments (workflow → step)', () => {
    it('AbortController dehydrated with workflow reducers, hydrated with step revivers', async () => {
      // Create a controller stub as the workflow VM would produce:
      // a plain object with ABORT_STREAM_NAME/ABORT_HOOK_TOKEN symbols
      // and a signal property (mimicking workflow revivers output)
      const controller: any = {};
      controller[ABORT_STREAM_NAME] = 'strm_01ABORT0000000000006_system_abort';
      controller[ABORT_HOOK_TOKEN] = 'abrt_01ABORT0000000000006';
      const signal: any = {};
      signal[ABORT_STREAM_NAME] = 'strm_01ABORT0000000000006_system_abort';
      signal[ABORT_HOOK_TOKEN] = 'abrt_01ABORT0000000000006';
      signal.aborted = false;
      signal.reason = undefined;
      controller.signal = signal;

      // The workflow reducers check instanceof, so we need the VM
      // to recognize these as AbortController/AbortSignal. Set up
      // simple constructors whose prototypes these objects inherit from.
      const origAC = vmGlobalThis.AbortController;
      const origAS = vmGlobalThis.AbortSignal;
      function FakeAC() {}
      function FakeAS() {}
      Object.setPrototypeOf(controller, FakeAC.prototype);
      Object.setPrototypeOf(signal, FakeAS.prototype);
      vmGlobalThis.AbortController = FakeAC;
      vmGlobalThis.AbortSignal = FakeAS;

      const serialized = await dehydrateStepArguments(
        controller,
        mockRunId,
        noEncryptionKey,
        vmGlobalThis
      );

      const ops: Promise<void>[] = [];
      const hydrated = await hydrateStepArguments(
        serialized,
        mockRunId,
        noEncryptionKey,
        ops
      );

      // Step revivers use reviveAbortController which creates a real AbortController
      expect(hydrated).toBeInstanceOf(AbortController);
      expect(hydrated.signal.aborted).toBe(false);
      expect((hydrated as any)[ABORT_STREAM_NAME]).toBe(
        'strm_01ABORT0000000000006_system_abort'
      );
      expect((hydrated as any)[ABORT_HOOK_TOKEN]).toBe(
        'abrt_01ABORT0000000000006'
      );

      vmGlobalThis.AbortController = origAC;
      vmGlobalThis.AbortSignal = origAS;
    });

    it('AbortSignal as standalone step argument', async () => {
      // Create a signal stub as the workflow VM would produce
      const signal: any = {};
      signal[ABORT_STREAM_NAME] = 'strm_01ABORT0000000000007_system_abort';
      signal[ABORT_HOOK_TOKEN] = 'abrt_01ABORT0000000000007';
      signal.aborted = false;
      signal.reason = undefined;

      const origAS = vmGlobalThis.AbortSignal;
      function FakeAS() {}
      Object.setPrototypeOf(signal, FakeAS.prototype);
      vmGlobalThis.AbortSignal = FakeAS;

      const serialized = await dehydrateStepArguments(
        signal,
        mockRunId,
        noEncryptionKey,
        vmGlobalThis
      );

      const ops: Promise<void>[] = [];
      const hydrated = await hydrateStepArguments(
        serialized,
        mockRunId,
        noEncryptionKey,
        ops
      );

      // Step revivers revive AbortSignal via reviveAbortController().signal
      expect(hydrated).toBeInstanceOf(AbortSignal);
      expect(hydrated.aborted).toBe(false);

      vmGlobalThis.AbortSignal = origAS;
    });

    it('stream reader triggers abort when abort payload arrives', async () => {
      // Override the global getWorld mock to return a readFromStream that
      // delivers an actual abort payload, verifying the stream reader in
      // reviveAbortController processes it correctly (not masked by the
      // default immediately-closed stream mock).
      const { getWorld } = await import('./runtime/world.js');
      // Encode the payload through the same machinery the writer uses so
      // hydrateStepArguments on the read side decodes to {reason: ...}.
      const abortPayload = (await dehydrateStepArguments(
        { aborted: true, reason: 'stream-abort-reason' },
        mockRunId,
        noEncryptionKey
      )) as Uint8Array;
      const getStreamMock = vi.fn().mockResolvedValue(
        new ReadableStream({
          start(c) {
            c.enqueue(abortPayload);
            c.close();
          },
        })
      );
      const oneShotWorld = {
        streams: {
          write: vi.fn().mockResolvedValue(undefined),
          writeMulti: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          get: getStreamMock,
          list: vi.fn().mockResolvedValue([]),
          getInfo: vi.fn().mockResolvedValue(undefined),
        },
      } as any;
      vi.mocked(getWorld).mockReturnValueOnce(oneShotWorld);
      const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
      vi.mocked(getWorldLazy).mockReturnValueOnce(oneShotWorld);
      const controller: any = {};
      controller[ABORT_STREAM_NAME] = 'strm_01ABORT0000000000STRM_system_abort';
      controller[ABORT_HOOK_TOKEN] = 'abrt_01ABORT0000000000STRM';
      const signal: any = {};
      signal[ABORT_STREAM_NAME] = 'strm_01ABORT0000000000STRM_system_abort';
      signal[ABORT_HOOK_TOKEN] = 'abrt_01ABORT0000000000STRM';
      signal.aborted = false;
      signal.reason = undefined;
      controller.signal = signal;

      const origAC = vmGlobalThis.AbortController;
      const origAS = vmGlobalThis.AbortSignal;
      function FakeAC() {}
      function FakeAS() {}
      Object.setPrototypeOf(controller, FakeAC.prototype);
      Object.setPrototypeOf(signal, FakeAS.prototype);
      vmGlobalThis.AbortController = FakeAC;
      vmGlobalThis.AbortSignal = FakeAS;

      const serialized = await dehydrateStepArguments(
        controller,
        mockRunId,
        noEncryptionKey,
        vmGlobalThis
      );

      const ops: Promise<void>[] = [];
      const hydrated = await hydrateStepArguments(
        serialized,
        mockRunId,
        noEncryptionKey,
        ops
      );

      expect(hydrated).toBeInstanceOf(AbortController);
      expect(hydrated.signal.aborted).toBe(false);

      // Wait for the stream reader op to process the abort payload
      await Promise.all(ops);

      expect(hydrated.signal.aborted).toBe(true);
      expect(hydrated.signal.reason).toBe('stream-abort-reason');

      vmGlobalThis.AbortController = origAC;
      vmGlobalThis.AbortSignal = origAS;
    });

    it('aborting the original signal after serialization fires the listener and writes the abort packet', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORTEXT00000000001';

      const writeMock = vi.fn().mockResolvedValue(undefined);
      const { getWorld } = await import('./runtime/world.js');
      const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
      const mockWorld = {
        streams: {
          write: writeMock,
          writeMulti: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          get: vi.fn().mockResolvedValue(
            new ReadableStream({
              start(c) {
                c.close();
              },
            })
          ),
          list: vi.fn().mockResolvedValue([]),
          getInfo: vi.fn().mockResolvedValue(undefined),
        },
      } as any;
      vi.mocked(getWorld).mockReturnValue(mockWorld);
      vi.mocked(getWorldLazy).mockReturnValue(mockWorld);

      try {
        // External (non-workflow) controller — native AbortController.
        const controller = new AbortController();
        const ops: Promise<void>[] = [];

        await dehydrateWorkflowArguments(
          controller,
          mockRunId,
          noEncryptionKey,
          ops
        );

        expect(controller.signal.aborted).toBe(false);
        expect(writeMock).not.toHaveBeenCalled();

        // Abort AFTER serialization. The reducer attached an `abort` listener
        // that should fire here and push a stream-write op.
        controller.abort('aborted-after-serialization');

        await Promise.all(ops);

        expect(writeMock).toHaveBeenCalled();
        const [runIdArg, streamNameArg, chunks] = writeMock.mock.calls[0];
        expect(runIdArg).toBe(mockRunId);
        expect(String(streamNameArg)).toContain('_system_abort');
        // writeMulti path flattens into chunks[]; write path passes a single
        // Uint8Array. Normalize to a single Uint8Array and hydrate via the
        // same machinery the real reader uses — the listener writes a
        // dehydrated payload, not raw JSON.
        const buffer = Array.isArray(chunks)
          ? new Uint8Array(chunks.flatMap((c: Uint8Array) => Array.from(c)))
          : (chunks as Uint8Array);
        const hydrated = (await hydrateStepArguments(
          buffer,
          mockRunId,
          noEncryptionKey
        )) as { aborted: boolean; reason: unknown };
        expect(hydrated).toEqual({
          aborted: true,
          reason: 'aborted-after-serialization',
        });
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
        vi.mocked(getWorld).mockReset();
        vi.mocked(getWorldLazy).mockReset();
      }
    });

    it('listener-side abort writes a packet the reader can hydrate (regression: bare JSON.stringify did not survive hydrateStepArguments)', async () => {
      // Regression: attachAbortListenerOnce previously wrote
      //   JSON.stringify({ reason: signal.reason })
      // but the reader hydrates with hydrateStepArguments, which expects the
      // dehydrated envelope. With a structured reason (DOMException), the
      // bare JSON.stringify path drops the reason entirely (string-coerces
      // to "[object DOMException]") and the reader's catch falls back to
      // controller.abort() with no reason. Exercise the round-trip end to end.
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORTDOMEX00000001';

      let writtenPayload: Uint8Array | undefined;
      const streamData = new Map<string, Uint8Array>();
      const writeMock = vi
        .fn()
        .mockImplementation(async (...args: unknown[]) => {
          const last = args[args.length - 1];
          const payload =
            last instanceof Uint8Array
              ? last
              : Array.isArray(last)
                ? new Uint8Array(
                    (last as Uint8Array[]).flatMap((c) => Array.from(c))
                  )
                : undefined;
          if (payload) {
            writtenPayload = payload;
            streamData.set(String(args[1]), payload);
          }
        });
      const getMock = vi.fn().mockImplementation(async (_runId, name) => {
        const payload = streamData.get(String(name));
        if (!payload) {
          return new ReadableStream({
            start(c) {
              c.close();
            },
          });
        }
        return new ReadableStream({
          start(c) {
            c.enqueue(payload);
            c.close();
          },
        });
      });

      const { getWorld } = await import('./runtime/world.js');
      const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
      const mockWorld = {
        streams: {
          write: writeMock,
          writeMulti: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          get: getMock,
          list: vi.fn().mockResolvedValue([]),
          getInfo: vi.fn().mockResolvedValue(undefined),
        },
      } as any;
      vi.mocked(getWorld).mockReturnValue(mockWorld);
      vi.mocked(getWorldLazy).mockReturnValue(mockWorld);

      try {
        const controller = new AbortController();
        const ops: Promise<void>[] = [];

        // External → workflow reducer attaches the listener.
        await dehydrateWorkflowArguments(
          controller,
          mockRunId,
          noEncryptionKey,
          ops
        );

        // Now abort the *original* (external) controller with a DOMException.
        // The bug was: the listener wrote bare JSON.stringify({reason}),
        // which (a) string-coerces DOMException to "[object DOMException]"
        // and (b) is not in the format `hydrateStepArguments` expects, so
        // the reader's catch falls through to `controller.abort()` with no
        // reason. The fix dehydrates via the same machinery the reader uses.
        const reason = new DOMException('user cancelled', 'AbortError');
        controller.abort(reason);

        await Promise.all(ops);

        expect(writeMock).toHaveBeenCalled();
        expect(writtenPayload).toBeDefined();

        // The written packet must hydrate cleanly with full type fidelity —
        // not as raw JSON, and not with a stringified reason.
        const decoded = (await hydrateStepArguments(
          writtenPayload as Uint8Array,
          mockRunId,
          noEncryptionKey
        )) as { aborted: boolean; reason: unknown };
        expect(decoded.aborted).toBe(true);
        expect(decoded.reason).toBeInstanceOf(DOMException);
        expect((decoded.reason as DOMException).name).toBe('AbortError');
        expect((decoded.reason as DOMException).message).toBe('user cancelled');
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
        vi.mocked(getWorld).mockReset();
        vi.mocked(getWorldLazy).mockReset();
      }
    });

    it('cancelAbortReaders cancels the reader when the signal is nested inside a Request', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORTREQ0000000001';

      try {
        // Build a Request whose signal is tagged as workflow-managed so the
        // Request reducer serializes it (plain native signals are stripped).
        // The Request constructor copies the signal internally, so tag the
        // Request's own signal after construction.
        const controller = new AbortController();
        const request = new Request('https://example.com/api', {
          method: 'POST',
          signal: controller.signal,
        });
        (request.signal as any)[ABORT_STREAM_NAME] =
          'strm_01ABORTREQ0000000001_system_abort';
        (request.signal as any)[ABORT_HOOK_TOKEN] = 'abrt_01ABORTREQ0000000001';

        const ops: Promise<void>[] = [];
        // external → workflow reducer tags + attaches listener; step reviver
        // (via hydrateStepArguments) installs the stream reader.
        const serialized = await dehydrateWorkflowArguments(
          request,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = (await hydrateStepArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          ops
        )) as Request;

        expect(hydrated).toBeInstanceOf(Request);
        expect(hydrated.signal.aborted).toBe(false);
        const hydratedSignal = hydrated.signal as AbortSignal & {
          [K in typeof ABORT_READER_CANCEL]?: AbortController;
        };
        const readerCancel = hydratedSignal[ABORT_READER_CANCEL];
        expect(readerCancel).toBeInstanceOf(AbortController);
        expect(readerCancel?.signal.aborted).toBe(false);

        // Simulate step completion — cancelAbortReaders walks the step args.
        // The Request wraps the signal, so the walker must descend into it.
        cancelAbortReaders(hydrated);

        expect(readerCancel?.signal.aborted).toBe(true);
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });
  });

  describe('step return value (step → workflow)', () => {
    it('AbortController dehydrated with step reducers, hydrated with workflow revivers', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT0000000000008';
      try {
        const controller = new AbortController();
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateStepReturnValue(
          controller,
          mockRunId,
          noEncryptionKey,
          ops
        );

        // hydrateStepReturnValue uses workflow revivers (stubs)
        const hydrated = await hydrateStepReturnValue(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        );

        expect(hydrated.signal).toBeDefined();
        expect(hydrated.signal.aborted).toBe(false);
        expect((hydrated as any)[ABORT_STREAM_NAME]).toBeDefined();
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('AbortSignal as standalone step return value', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT0000000000009';
      try {
        const controller = new AbortController();
        const signal = controller.signal;
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateStepReturnValue(
          signal,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = await hydrateStepReturnValue(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        );

        expect(hydrated.aborted).toBe(false);
        expect((hydrated as any)[ABORT_STREAM_NAME]).toBeDefined();
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });
  });

  describe('nested and compound structures', () => {
    it('AbortController nested in object: { ctrl: new AbortController() }', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT000000000000A';
      try {
        const controller = new AbortController();
        const data = { ctrl: controller, extra: 'hello' };
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          data,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = (await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        )) as { ctrl: any; extra: string };

        expect(hydrated.ctrl.signal).toBeDefined();
        expect(hydrated.ctrl.signal.aborted).toBe(false);
        expect((hydrated.ctrl as any)[ABORT_STREAM_NAME]).toBeDefined();
        expect(hydrated.extra).toBe('hello');
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('array of controllers: [ctrl1, ctrl2] get distinct stream names', async () => {
      let callCount = 0;
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => {
        callCount++;
        return `01ABORT00000000000${callCount.toString().padStart(2, '0')}`;
      };
      try {
        const ctrl1 = new AbortController();
        const ctrl2 = new AbortController();
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          [ctrl1, ctrl2],
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = (await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        )) as any[];

        // Both should have signal properties (workflow stubs)
        expect(hydrated[0].signal).toBeDefined();
        expect(hydrated[1].signal).toBeDefined();

        // They should have distinct stream names
        const name1 = (hydrated[0] as any)[ABORT_STREAM_NAME];
        const name2 = (hydrated[1] as any)[ABORT_STREAM_NAME];
        expect(name1).toBeDefined();
        expect(name2).toBeDefined();
        expect(name1).not.toBe(name2);
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('same controller serialized twice reuses the same stream name (WeakMap dedup)', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT000000000000D';
      try {
        const controller = new AbortController();
        const ops: Promise<void>[] = [];

        // Serialize the same controller in two different positions
        const serialized = await dehydrateWorkflowArguments(
          { a: controller, b: controller },
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = (await hydrateWorkflowArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          vmGlobalThis
        )) as { a: any; b: any };

        // Both should share the same stream name (dedup via symbol on the original)
        const nameA = (hydrated.a as any)[ABORT_STREAM_NAME];
        const nameB = (hydrated.b as any)[ABORT_STREAM_NAME];
        expect(nameA).toBeDefined();
        expect(nameA).toBe(nameB);
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });
  });

  describe('integration with Request', () => {
    it('Request with workflow-managed signal preserves signal through step hydration', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT000000000000E';
      try {
        // The Request constructor copies the signal internally, so symbols
        // set on the original controller.signal won't appear on request.signal.
        // To test the Request+signal serialization path, set the symbol
        // directly on the Request's own signal after construction.
        const controller = new AbortController();
        controller.abort('request cancelled');
        const request = new Request('https://example.com/api', {
          method: 'POST',
          signal: controller.signal,
        });
        (request.signal as any)[ABORT_STREAM_NAME] =
          'strm_01ABORT000000000000E_system_abort';
        (request.signal as any)[ABORT_HOOK_TOKEN] = 'abrt_01ABORT000000000000E';
        const ops: Promise<void>[] = [];

        const serialized = await dehydrateWorkflowArguments(
          request,
          mockRunId,
          noEncryptionKey,
          ops
        );

        const hydrated = (await hydrateStepArguments(
          serialized,
          mockRunId,
          noEncryptionKey,
          ops
        )) as Request;

        expect(hydrated).toBeInstanceOf(Request);
        expect(hydrated.url).toBe('https://example.com/api');
        expect(hydrated.method).toBe('POST');
        expect(hydrated.signal).toBeDefined();
        expect(hydrated.signal.aborted).toBe(true);
        expect(hydrated.signal.reason).toBe('request cancelled');
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('Request with already-aborted plain signal preserves abort state', async () => {
      // When a signal has already aborted before serialization (e.g. the
      // caller cancelled the request before sending it), the abort state
      // must be preserved so the hydrated step sees aborted=true. Plain
      // signals that are NOT aborted are dropped (covered by other tests)
      // because forwarding fresh signals would mint stream infrastructure
      // for the auto-generated signal on every `new Request(url)`.
      const controller = new AbortController();
      controller.abort('user timeout');
      const request = new Request('https://example.com/api', {
        method: 'GET',
        signal: controller.signal,
      });
      const ops: Promise<void>[] = [];

      const serialized = await dehydrateWorkflowArguments(
        request,
        mockRunId,
        noEncryptionKey,
        ops
      );

      const hydrated = (await hydrateStepArguments(
        serialized,
        mockRunId,
        noEncryptionKey,
        ops
      )) as Request;

      expect(hydrated).toBeInstanceOf(Request);
      expect(hydrated.url).toBe('https://example.com/api');
      expect(hydrated.method).toBe('GET');
      expect(hydrated.signal.aborted).toBe(true);
      expect(hydrated.signal.reason).toBe('user timeout');
    });
  });

  describe('encryption', () => {
    const testKeyRaw = new Uint8Array([
      0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
      0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
      0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
    ]);
    let testKey: CryptoKey;
    beforeAll(async () => {
      testKey = await importKey(testKeyRaw);
    });

    it('AbortController round-trip with encryption enabled', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT000000000000F';
      try {
        const controller = new AbortController();
        const ops: Promise<void>[] = [];

        const encrypted = await dehydrateWorkflowArguments(
          controller,
          mockRunId,
          testKey,
          ops,
          globalThis,
          false
        );

        // Should have 'encr' prefix
        expect(encrypted).toBeInstanceOf(Uint8Array);
        const prefix = new TextDecoder().decode(
          (encrypted as Uint8Array).subarray(0, 4)
        );
        expect(prefix).toBe('encr');

        const decrypted = await hydrateWorkflowArguments(
          encrypted,
          mockRunId,
          testKey,
          vmGlobalThis,
          {}
        );

        expect(decrypted.signal).toBeDefined();
        expect(decrypted.signal.aborted).toBe(false);
        expect((decrypted as any)[ABORT_STREAM_NAME]).toBeDefined();
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });

    it('AbortSignal round-trip with encryption enabled', async () => {
      const originalStableUlid = (globalThis as any)[STABLE_ULID];
      (globalThis as any)[STABLE_ULID] = () => '01ABORT000000000000G';
      try {
        const signal = AbortSignal.abort('encrypted reason');
        const ops: Promise<void>[] = [];

        const encrypted = await dehydrateWorkflowArguments(
          signal,
          mockRunId,
          testKey,
          ops,
          globalThis,
          false
        );

        // Should have 'encr' prefix
        expect(encrypted).toBeInstanceOf(Uint8Array);
        const prefix = new TextDecoder().decode(
          (encrypted as Uint8Array).subarray(0, 4)
        );
        expect(prefix).toBe('encr');

        const decrypted = await hydrateWorkflowArguments(
          encrypted,
          mockRunId,
          testKey,
          vmGlobalThis,
          {}
        );

        expect(decrypted.aborted).toBe(true);
        expect(decrypted.reason).toBe('encrypted reason');
      } finally {
        (globalThis as any)[STABLE_ULID] = originalStableUlid;
      }
    });
  });
});

describe('WorkflowFunction serialization', () => {
  it('should serialize a function with workflowId and hydrate as a function with workflowId', async () => {
    const workflowFn = Object.assign(
      async () => {
        /* workflow body */
      },
      { workflowId: 'wf_myWorkflow' }
    );
    const dehydrated = await dehydrateStepReturnValue(
      workflowFn,
      'wrun_test',
      undefined
    );
    const hydrated = await hydrateStepReturnValue(
      dehydrated,
      'wrun_test',
      undefined
    );
    // Deserialized as a function with .workflowId that throws on direct call
    expect(typeof hydrated).toBe('function');
    expect((hydrated as any).workflowId).toBe('wf_myWorkflow');
    expect(() => (hydrated as any)()).toThrow(
      'Workflow functions cannot be called directly'
    );
  });

  it('should roundtrip through step arguments as a function with workflowId', async () => {
    const workflowFn = Object.assign(
      async () => {
        /* workflow body */
      },
      { workflowId: 'wf_argTest' }
    );
    const dehydrated = await dehydrateStepArguments(
      [workflowFn],
      'wrun_test',
      undefined
    );
    const hydrated = await hydrateStepArguments(
      dehydrated,
      'wrun_test',
      undefined
    );
    expect(typeof hydrated[0]).toBe('function');
    expect((hydrated[0] as any).workflowId).toBe('wf_argTest');
    expect(() => (hydrated[0] as any)()).toThrow(
      'Workflow functions cannot be called directly'
    );
  });

  it('should not match plain objects with workflowId (only functions)', async () => {
    const workflowMeta = { workflowId: 'wf_otherWorkflow' };
    const dehydrated = await dehydrateStepReturnValue(
      workflowMeta,
      'wrun_test',
      undefined
    );
    const hydrated = await hydrateStepReturnValue(
      dehydrated,
      'wrun_test',
      undefined
    );
    expect(hydrated).toEqual({ workflowId: 'wf_otherWorkflow' });
  });

  it('should roundtrip workflow function reference through step arguments', async () => {
    const workflowFn = Object.assign(
      async () => {
        /* workflow body */
      },
      { workflowId: 'wf_childWorkflow' }
    );
    const dehydrated = await dehydrateStepArguments(
      [workflowFn, [42]],
      'wrun_test',
      undefined
    );
    const hydrated = await hydrateStepArguments(
      dehydrated,
      'wrun_test',
      undefined
    );
    expect(hydrated[0]).toHaveProperty('workflowId', 'wf_childWorkflow');
    expect(hydrated[1]).toEqual([42]);
  });

  it('should not match objects without workflowId', async () => {
    const plainObj = { name: 'test', value: 42 };
    const dehydrated = await dehydrateStepReturnValue(
      plainObj,
      'wrun_test',
      undefined
    );
    const hydrated = await hydrateStepReturnValue(
      dehydrated,
      'wrun_test',
      undefined
    );
    expect(hydrated).toEqual({ name: 'test', value: 42 });
  });

  it('should not match functions without workflowId', async () => {
    const plainFn = Object.assign(
      async () => {
        /* some function */
      },
      { someOtherProp: 'test' }
    );
    await expect(
      dehydrateStepReturnValue(plainFn, 'wrun_test', undefined)
    ).rejects.toThrow('Failed to serialize');
  });
});

// Regression tests for #5055. A reducer starts piping a stream as soon as it
// serializes it, but the ops list it pushes the pipe onto is only awaited
// later (after the rest of the value is serialized, after the step body
// returns) or never (when the step fails). A source that errors in that gap,
// like a returned `fetch()` body whose socket closes, used to reject with no
// handler attached: an unhandled rejection, which ends the process on Vercel.
describe('stream pipe ops are observed as soon as they are created (#5055)', () => {
  /** The error undici's `fetch` errors a body stream with when its socket closes. */
  const terminated = () =>
    new TypeError('terminated', {
      cause: Object.assign(new Error('other side closed'), {
        code: 'UND_ERR_SOCKET',
      }),
    });

  /**
   * A stream whose transport has already failed. A `fetch()` response body is
   * a byte stream, which takes the step reducers' byte-stream pipe.
   */
  const terminatedBody = (type?: 'bytes') =>
    new ReadableStream<Uint8Array>({
      type,
      start(controller) {
        controller.error(terminated());
      },
    } as UnderlyingDefaultSource<Uint8Array>);

  const captureUnhandledRejections = () => {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown) => seen.push(reason);
    process.on('unhandledRejection', onUnhandled);
    return {
      messages: () => seen.map((r) => (r as Error)?.message),
      stop: () => process.off('unhandledRejection', onUnhandled),
    };
  };

  /** Give Node a macrotask boundary to run its unhandled-rejection check. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  // The step executor dehydrates a return value with the run's encryption key
  // (world-vercel always supplies one) and unframed byte streams, then calls
  // `Promise.all(ops)`. Encrypting the payload awaits WebCrypto, which crosses
  // a macrotask boundary after the reducer has started the pipe, so a source
  // that has already failed rejects before that handler exists.
  it.each([
    ['unframed byte stream', 'bytes', false],
    ['framed byte stream', 'bytes', true],
    ['object stream', undefined, false],
  ] as const)('an encrypted step return value carrying a failed %s', async (_label, type, framed) => {
    const key = await importKey(crypto.getRandomValues(new Uint8Array(32)));
    const capture = captureUnhandledRejections();
    try {
      const ops: Promise<unknown>[] = [];
      const body = terminatedBody(type);
      expect(getStreamType(body)).toBe(type);
      await dehydrateStepReturnValue(
        { body },
        mockRunId,
        key,
        ops,
        globalThis,
        false,
        framed
      );
      // The step executor attaches its handler right after dehydration.
      const all = Promise.all(ops);
      await expect(all).rejects.toThrow('terminated');
      await settle();
      expect(capture.messages()).toEqual([]);
    } finally {
      capture.stop();
    }
  });

  it('a stream nobody awaits, as when the step that wrote it fails', async () => {
    const capture = captureUnhandledRejections();
    const debug = vi.spyOn(runtimeLogger, 'debug');
    try {
      const ops: Promise<unknown>[] = [];
      await dehydrateStepReturnValue(
        { body: terminatedBody() },
        mockRunId,
        noEncryptionKey,
        ops
      );
      await settle();
      expect(ops).toHaveLength(1);
      expect(capture.messages()).toEqual([]);
      // Nothing awaits this list, so the debug log is the error's only trace.
      expect(debug).toHaveBeenCalledWith('Stream pipe failed', {
        errorName: 'TypeError',
        errorMessage: 'terminated',
        cause: 'other side closed',
      });
    } finally {
      debug.mockRestore();
      capture.stop();
    }
  });

  it('workflow arguments carrying a failed stream', async () => {
    const capture = captureUnhandledRejections();
    try {
      const ops: Promise<void>[] = [];
      await dehydrateWorkflowArguments(
        [terminatedBody()],
        mockRunId,
        noEncryptionKey,
        ops
      );
      await settle();
      expect(ops).toHaveLength(1);
      await expect(Promise.all(ops)).rejects.toThrow('terminated');
      expect(capture.messages()).toEqual([]);
    } finally {
      capture.stop();
    }
  });

  /**
   * A World live read that connects, then is cut `afterMs` later, the way
   * world-vercel's live read ends when the server cuts the connection: the
   * body errors with undici's `TypeError: terminated`. Cancelling it first
   * stops the cut, as cancelling a `fetch()` body closes its connection.
   */
  const liveReadCutAfter = (afterMs: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = vi.fn(() => clearTimeout(timer));
    const stream = new ReadableStream<Uint8Array>({
      type: 'bytes',
      start(controller) {
        timer = setTimeout(() => controller.error(terminated()), afterMs);
      },
      cancel,
    } as UnderlyingByteSource);
    return { stream, cancel };
  };

  const withLiveRead = async <T>(
    read: ReadableStream<Uint8Array>,
    body: (get: ReturnType<typeof vi.fn>) => Promise<T>
  ): Promise<T> => {
    const { getWorldLazy } = await import('./runtime/get-world-lazy.js');
    const world = makeMockWorld();
    world.streams.get.mockResolvedValue(read);
    vi.mocked(getWorldLazy).mockReturnValue(world as any);
    try {
      return await body(world.streams.get);
    } finally {
      vi.mocked(getWorldLazy).mockImplementation(() => makeMockWorld() as any);
    }
  };

  // A step that returns a `WritableStream` it created gets a readback pipe:
  // a live read of the stream's server copy, piped into the writable. The
  // read stays open after the step returns, and when it is cut the pipe
  // rejects with undici's error, whose stack is entirely undici's socket
  // close. On the failed-step path nothing ever awaits the list.
  it("a returned WritableStream's readback, whose live read is cut after the step returns", async () => {
    const key = await importKey(crypto.getRandomValues(new Uint8Array(32)));
    const liveRead = liveReadCutAfter(20);
    const capture = captureUnhandledRejections();
    try {
      await withLiveRead(liveRead.stream, async (get) => {
        const ops: Promise<unknown>[] = [];
        await dehydrateStepReturnValue(
          { sink: new WritableStream() },
          mockRunId,
          key,
          ops
        );
        await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
        // The step has returned. The read is cut later.
        await new Promise((resolve) => setTimeout(resolve, 40));
        await settle();
        expect(capture.messages()).toEqual([]);
        // Whoever does await the list still sees the cut.
        await expect(Promise.all(ops)).rejects.toThrow('terminated');
      });
    } finally {
      capture.stop();
    }
  });

  // A step that receives a workflow `AbortSignal` opens a live read of the
  // signal's abort stream for the length of the step. That read handles its
  // own errors: a cut after the step returns closes the read and leaves the
  // signal as it was, whether or not the step's teardown reached the signal.
  it.each([
    ['cancelled when the step returns', true],
    ['never cancelled', false],
  ] as const)("a step's AbortSignal live read cut after the step returns (%s)", async (_label, cancel) => {
    const liveRead = liveReadCutAfter(20);
    const capture = captureUnhandledRejections();
    try {
      await withLiveRead(liveRead.stream, async (get) => {
        const input = await dehydrateWorkflowArguments(
          new AbortController().signal,
          mockRunId,
          noEncryptionKey
        );
        const ops: Promise<void>[] = [];
        const signal = (await hydrateStepArguments(
          input,
          mockRunId,
          noEncryptionKey,
          ops
        )) as AbortSignal;
        await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(liveRead.stream.locked).toBe(true));
        // The step returns; its teardown cancels the readers it can reach.
        if (cancel) cancelAbortReaders(signal);
        await new Promise((resolve) => setTimeout(resolve, 40));
        await settle();
        expect(capture.messages()).toEqual([]);
        await expect(Promise.all(ops)).resolves.toBeDefined();
        expect(signal.aborted).toBe(false);
        expect(liveRead.cancel).toHaveBeenCalledTimes(cancel ? 1 : 0);
      });
    } finally {
      capture.stop();
    }
  });
});
