import {
  HookForceClaimedError,
  HookNotFoundError,
  WorkflowRuntimeError,
} from '@workflow/errors';
import {
  type Hook,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importKey } from '../encryption.js';
import { bytesToBase64, deriveRunKeyPair } from '../sealed-box.js';
import {
  hydrateStepReturnValue,
  peekFormatPrefix,
  runPayloadKeys,
  SerializationFormat,
} from '../serialization.js';
import { trace } from '../telemetry.js';
import { getHookByToken, resumeHook, resumeWebhook } from './resume-hook.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

/** Hands the next `hook.resume` span to the test, returning what it records. */
function captureResumeSpan(): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  vi.mocked(trace).mockImplementationOnce(((_name: string, fn: any) =>
    fn({
      setAttributes: (attrs: Record<string, unknown>) =>
        Object.assign(attributes, attrs),
      addEvent: () => {},
    })) as any);
  return attributes;
}
vi.mock('../telemetry.js', async (importOriginal) => ({
  // Everything else real: the Request-body stream writes below go through
  // the ordinary span helpers.
  ...(await importOriginal<typeof import('../telemetry.js')>()),
  linkToTraceCarrier: vi.fn(),
  trace: vi.fn((_name, fn) => fn(undefined)),
}));

describe('resumeHook', () => {
  afterEach(() => setWorld(undefined));

  it('rejects a retained Hook after its run ends', async () => {
    const hook = {
      runId: 'wrun_1',
      hookId: 'hook_1',
      token: 'order:1',
      ownerId: 'owner_1',
      projectId: 'project_1',
      environment: 'production',
      createdAt: new Date(),
    } satisfies Hook;
    const run = {
      runId: hook.runId,
      status: 'completed',
      deploymentId: 'deployment_1',
      workflowName: 'processOrder',
      output: undefined,
      completedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      attributes: {},
    } satisfies WorkflowRun;
    const createEvent = vi.fn();
    const getEncryptionKeyForRun = vi.fn();
    const queue = vi.fn();

    setWorld({
      specVersion: SPEC_VERSION_CURRENT,
      hooks: { getByToken: vi.fn().mockResolvedValue(hook) },
      runs: { get: vi.fn().mockResolvedValue(run) },
      events: { create: createEvent },
      getEncryptionKeyForRun,
      queue,
    } as unknown as World);

    await expect(resumeHook(hook.token, {})).rejects.toSatisfy(
      HookNotFoundError.is
    );
    expect(createEvent).not.toHaveBeenCalled();
    expect(getEncryptionKeyForRun).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    '5.2.3',
    '5.3.0',
  ])('keeps hook payload abort packets compatible even with a newer starting client: %s', async (workflowCoreVersion) => {
    const hook = {
      runId: 'wrun_abort',
      hookId: 'hook_abort',
      token: 'abort-test',
      ownerId: 'owner',
      projectId: 'project',
      environment: 'production',
      createdAt: new Date(),
      specVersion: SPEC_VERSION_CURRENT,
      resumeContext: {
        deploymentId: 'dpl_target',
        workflowName: 'abort-test',
        runSpecVersion: SPEC_VERSION_CURRENT,
        workflowCoreVersion,
      },
    } as Hook;
    const write = vi.fn().mockResolvedValue(undefined);
    setWorld({
      specVersion: SPEC_VERSION_CURRENT,
      hooks: { getByToken: vi.fn().mockResolvedValue(hook) },
      runs: { get: vi.fn() },
      events: { create: vi.fn().mockResolvedValue(undefined) },
      streams: { write, close: vi.fn().mockResolvedValue(undefined) },
      getEncryptionKeyForRun: vi.fn().mockResolvedValue(undefined),
      queue: vi.fn().mockResolvedValue(undefined),
      getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
    } as unknown as World);
    const source = new AbortController();
    await resumeHook(hook.token, source.signal);
    source.abort('cancel');
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    expect(peekFormatPrefix(write.mock.calls[0][2])).toBe(
      SerializationFormat.DEVALUE_V1
    );
  });

  describe('payload encryption', () => {
    const RUN_KEY_MATERIAL = new Uint8Array(32).fill(0x4d);

    function makeHook(): Hook {
      return {
        runId: 'wrun_1',
        hookId: 'hook_1',
        token: 'order:1',
        ownerId: 'owner_1',
        projectId: 'project_1',
        environment: 'production',
        createdAt: new Date(),
        specVersion: SPEC_VERSION_CURRENT,
      } as Hook;
    }

    function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
      return {
        runId: 'wrun_1',
        status: 'running',
        deploymentId: 'deployment_1',
        workflowName: 'processOrder',
        specVersion: SPEC_VERSION_CURRENT,
        createdAt: new Date(),
        updatedAt: new Date(),
        attributes: {},
        executionContext: { workflowCoreVersion: '5.0.0-beta.40' },
        ...overrides,
      } as WorkflowRun;
    }

    /** Wire up a world and return the spies plus the captured event. */
    function setupWorld(run: WorkflowRun) {
      const createEvent = vi.fn().mockResolvedValue(undefined);
      const getEncryptionKeyForRun = vi
        .fn()
        .mockResolvedValue(RUN_KEY_MATERIAL);
      const queue = vi.fn().mockResolvedValue(undefined);

      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken: vi.fn().mockResolvedValue(makeHook()) },
        runs: { get: vi.fn().mockResolvedValue(run) },
        events: { create: createEvent },
        getEncryptionKeyForRun,
        queue,
        getDeploymentId: vi.fn().mockResolvedValue('deployment_2'),
      } as unknown as World);

      return { createEvent, getEncryptionKeyForRun, queue };
    }

    function capturedPayload(
      createEvent: ReturnType<typeof vi.fn>
    ): Uint8Array {
      return createEvent.mock.calls[0][1].eventData.payload as Uint8Array;
    }

    it('seals the payload to the run public key without fetching a key', async () => {
      // This is the whole point of the change: a cross-deployment resume
      // should not need `getEncryptionKeyForRun` at all, because that is the
      // ~350ms `run-key` API round trip.
      const { publicKey } = await deriveRunKeyPair(RUN_KEY_MATERIAL);
      const run = makeRun({ encryptionPublicKey: bytesToBase64(publicKey) });
      const { createEvent, getEncryptionKeyForRun } = setupWorld(run);

      await resumeHook('order:1', { approved: true });

      expect(getEncryptionKeyForRun).not.toHaveBeenCalled();
      expect(peekFormatPrefix(capturedPayload(createEvent))).toBe(
        SerializationFormat.SEALED
      );
    });

    it('seals via the stored resume context without reading the run or a key', async () => {
      // Option 1 fast path: when the hook carries a resumeContext with the
      // run's public key inline, a resume needs neither `runs.get` NOR
      // `getEncryptionKeyForRun` — a single `hooks.getByToken`, then seal. This
      // is what folds the public-key hop into the same read that already
      // skips the run fetch.
      const { publicKey } = await deriveRunKeyPair(RUN_KEY_MATERIAL);
      const hook = {
        ...makeHook(),
        resumeContext: {
          deploymentId: 'deployment_1',
          workflowName: 'processOrder',
          runSpecVersion: SPEC_VERSION_CURRENT,
          workflowCoreVersion: '5.0.0-beta.40',
          encryptionPublicKey: bytesToBase64(publicKey),
        },
      } as Hook;
      const runsGet = vi.fn();
      const createEvent = vi.fn().mockResolvedValue(undefined);
      const getEncryptionKeyForRun = vi.fn();

      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken: vi.fn().mockResolvedValue(hook) },
        runs: { get: runsGet },
        events: { create: createEvent },
        getEncryptionKeyForRun,
        queue: vi.fn().mockResolvedValue(undefined),
        getDeploymentId: vi.fn().mockResolvedValue('deployment_2'),
      } as unknown as World);

      await resumeHook('order:1', { approved: true });

      // Single read: no run fetch and no run-key API round trip.
      expect(runsGet).not.toHaveBeenCalled();
      expect(getEncryptionKeyForRun).not.toHaveBeenCalled();
      expect(peekFormatPrefix(capturedPayload(createEvent))).toBe(
        SerializationFormat.SEALED
      );
    });

    it('resumeWebhook default seals the payload with no key lookup', async () => {
      // End-to-end through the webhook entrypoint: a default webhook (no
      // metadata) must resolve no key and still emit a sealed (`encp`) payload,
      // keyed off the run's public key in the resume context. This is the P1
      // fix observed at the byte level.
      const { publicKey } = await deriveRunKeyPair(RUN_KEY_MATERIAL);
      const hook = {
        ...makeHook(),
        isWebhook: true,
        resumeContext: {
          deploymentId: 'deployment_1',
          workflowName: 'processOrder',
          runSpecVersion: SPEC_VERSION_CURRENT,
          workflowCoreVersion: '5.0.0-beta.40',
          encryptionPublicKey: bytesToBase64(publicKey),
        },
      } as Hook;
      const runsGet = vi.fn();
      const createEvent = vi.fn().mockResolvedValue(undefined);
      const getEncryptionKeyForRun = vi.fn();
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken: vi.fn().mockResolvedValue(hook) },
        runs: { get: runsGet },
        events: { create: createEvent },
        getEncryptionKeyForRun,
        queue: vi.fn().mockResolvedValue(undefined),
        getDeploymentId: vi.fn().mockResolvedValue('deployment_2'),
      } as unknown as World);

      const response = await resumeWebhook('order:1', new Request('http://x'));

      expect(response.status).toBe(202);
      expect(runsGet).not.toHaveBeenCalled();
      expect(getEncryptionKeyForRun).not.toHaveBeenCalled();
      expect(peekFormatPrefix(capturedPayload(createEvent))).toBe(
        SerializationFormat.SEALED
      );
    });

    it('produces a payload the owning run can actually open', async () => {
      // End-to-end: seal as the resumer, then hydrate exactly as the owning
      // deployment would after re-deriving its own key material.
      const keyPair = await deriveRunKeyPair(RUN_KEY_MATERIAL);
      const run = makeRun({
        encryptionPublicKey: bytesToBase64(keyPair.publicKey),
      });
      const { createEvent } = setupWorld(run);

      await resumeHook('order:1', { approved: true, count: 7 });

      const keys = runPayloadKeys(await importKey(RUN_KEY_MATERIAL), keyPair);
      const hydrated = await hydrateStepReturnValue(
        capturedPayload(createEvent),
        'wrun_1',
        keys
      );
      expect(hydrated).toEqual({ approved: true, count: 7 });
    });

    it('falls back to the symmetric path when the run has no public key', async () => {
      // Runs created by older SDKs carry no public key; those must keep
      // working exactly as before.
      const run = makeRun();
      const { createEvent, getEncryptionKeyForRun } = setupWorld(run);

      await resumeHook('order:1', { approved: true });

      // The fallback read only the run's metadata, so the key is resolved by
      // runId + the deploymentId it carried (#4645).
      expect(getEncryptionKeyForRun).toHaveBeenCalledWith(run.runId, {
        deploymentId: run.deploymentId,
      });
      expect(peekFormatPrefix(capturedPayload(createEvent))).toBe(
        SerializationFormat.ENCRYPTED
      );
    });

    it('falls back to the symmetric path when the public key is malformed', async () => {
      // A corrupt stored value must degrade to the previous behavior rather
      // than fail the resumption.
      for (const bad of ['not-base64!!', bytesToBase64(new Uint8Array(31))]) {
        const run = makeRun({ encryptionPublicKey: bad });
        const { createEvent, getEncryptionKeyForRun } = setupWorld(run);

        await resumeHook('order:1', { approved: true });

        expect(getEncryptionKeyForRun).toHaveBeenCalled();
        expect(peekFormatPrefix(capturedPayload(createEvent))).toBe(
          SerializationFormat.ENCRYPTED
        );
        setWorld(undefined);
      }
    });

    it('seals even when the target reports a core version predating encp', async () => {
      // Presence of the public key is the gate, deliberately not the version
      // table: a run only has a key if the runtime that created it could open
      // one, which is a stronger attestation than a version compare and stays
      // correct when package versions drift.
      const { publicKey } = await deriveRunKeyPair(RUN_KEY_MATERIAL);
      const run = makeRun({
        encryptionPublicKey: bytesToBase64(publicKey),
        executionContext: { workflowCoreVersion: '4.2.0-beta.64' },
      });
      const { createEvent, getEncryptionKeyForRun } = setupWorld(run);

      await resumeHook('order:1', { approved: true });

      expect(getEncryptionKeyForRun).not.toHaveBeenCalled();
      expect(peekFormatPrefix(capturedPayload(createEvent))).toBe(
        SerializationFormat.SEALED
      );
    });

    it('reuses a caller-supplied symmetric key instead of sealing', async () => {
      // resumeWebhook already had to fetch the symmetric key to hydrate hook
      // metadata, so sealing would add an ECDH without saving a round trip.
      const keyPair = await deriveRunKeyPair(RUN_KEY_MATERIAL);
      const run = makeRun({
        encryptionPublicKey: bytesToBase64(keyPair.publicKey),
      });
      const { createEvent, getEncryptionKeyForRun } = setupWorld(run);

      await resumeHook(
        makeHook(),
        { approved: true },
        await importKey(RUN_KEY_MATERIAL)
      );

      expect(getEncryptionKeyForRun).not.toHaveBeenCalled();
      expect(peekFormatPrefix(capturedPayload(createEvent))).toBe(
        SerializationFormat.ENCRYPTED
      );
    });

    it('writes plaintext when encryption is disabled entirely', async () => {
      const run = makeRun();
      const createEvent = vi.fn().mockResolvedValue(undefined);
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken: vi.fn().mockResolvedValue(makeHook()) },
        runs: { get: vi.fn().mockResolvedValue(run) },
        events: { create: createEvent },
        // No getEncryptionKeyForRun at all — encryption not configured.
        queue: vi.fn().mockResolvedValue(undefined),
        getDeploymentId: vi.fn().mockResolvedValue('deployment_2'),
      } as unknown as World);

      await resumeHook('order:1', { approved: true });

      expect(peekFormatPrefix(capturedPayload(createEvent))).toBe(
        SerializationFormat.DEVALUE_V1
      );
    });
  });

  describe('payload compression codec', () => {
    // Above the compression threshold and highly compressible.
    const LARGE_PAYLOAD = { note: 'recommendation '.repeat(500) };

    function makeHook(resumeContext?: Hook['resumeContext']): Hook {
      return {
        runId: 'wrun_1',
        hookId: 'hook_1',
        token: 'order:1',
        ownerId: 'owner_1',
        projectId: 'project_1',
        environment: 'production',
        createdAt: new Date(),
        specVersion: SPEC_VERSION_CURRENT,
        ...(resumeContext ? { resumeContext } : {}),
      } as Hook;
    }

    function setupWorld(
      hook: Hook,
      executionContext: Record<string, unknown> = {}
    ) {
      const createEvent = vi.fn().mockResolvedValue(undefined);
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken: vi.fn().mockResolvedValue(hook) },
        runs: {
          get: vi.fn().mockResolvedValue({
            runId: 'wrun_1',
            status: 'running',
            deploymentId: 'deployment_1',
            workflowName: 'processOrder',
            specVersion: SPEC_VERSION_CURRENT,
            createdAt: new Date(),
            updatedAt: new Date(),
            attributes: {},
            executionContext: {
              workflowCoreVersion: '5.0.0-beta.40',
              ...executionContext,
            },
          }),
        },
        events: { create: createEvent },
        // Encryption disabled, so the stored payload's outer prefix is the
        // compression codec.
        getEncryptionKeyForRun: vi.fn().mockResolvedValue(undefined),
        queue: vi.fn().mockResolvedValue(undefined),
        getDeploymentId: vi.fn().mockResolvedValue('deployment_2'),
      } as unknown as World);
      return () =>
        peekFormatPrefix(
          createEvent.mock.calls[0][1].eventData.payload as Uint8Array
        );
    }

    it('writes gzip for a run pinned to a Node.js version without zstd', async () => {
      // The producer here runs on a zstd-capable Node.js; the run's
      // deployment does not, so zstd would fail its replay.
      const codec = setupWorld(makeHook(), { nodeVersion: '20.19.0' });
      await resumeHook('order:1', LARGE_PAYLOAD);
      expect(codec()).toBe(SerializationFormat.GZIP);
    });

    it('writes gzip for a run that did not record its Node.js version', async () => {
      const codec = setupWorld(makeHook());
      await resumeHook('order:1', LARGE_PAYLOAD);
      expect(codec()).toBe(SerializationFormat.GZIP);
    });

    it('writes zstd for a run on a Node.js version that decodes it', async () => {
      const codec = setupWorld(makeHook(), { nodeVersion: '24.0.0' });
      await resumeHook('order:1', LARGE_PAYLOAD);
      expect(codec()).toBe(SerializationFormat.ZSTD);
    });

    it('reads the Node.js version from the stored resume context', async () => {
      const resumeContext = {
        deploymentId: 'deployment_1',
        workflowName: 'processOrder',
        runSpecVersion: SPEC_VERSION_CURRENT,
        workflowCoreVersion: '5.0.0-beta.40',
      };
      const zstd = setupWorld(
        makeHook({ ...resumeContext, nodeVersion: '24.0.0' })
      );
      await resumeHook('order:1', LARGE_PAYLOAD);
      expect(zstd()).toBe(SerializationFormat.ZSTD);

      // A context without the field (e.g. from a backend that does not mirror
      // it yet) falls back to gzip even though the run itself recorded 24.
      const gzip = setupWorld(makeHook(resumeContext), {
        nodeVersion: '24.0.0',
      });
      await resumeHook('order:1', LARGE_PAYLOAD);
      expect(gzip()).toBe(SerializationFormat.GZIP);
    });
  });

  describe('force-claim redirect', () => {
    const baseHook = (overrides: Partial<Hook>): Hook =>
      ({
        runId: 'wrun_victim',
        hookId: 'hook_victim',
        token: 'shared',
        ownerId: 'owner_1',
        projectId: 'project_1',
        environment: 'production',
        createdAt: new Date(),
        specVersion: SPEC_VERSION_CURRENT,
        resumeContext: {
          deploymentId: 'dpl_victim',
          workflowName: 'victimWorkflow',
          runSpecVersion: SPEC_VERSION_CURRENT,
        },
        resumeCapabilities: { hookResumeDedupVersion: 1 },
        ...overrides,
      }) as Hook;
    const victimHook = baseHook({});
    const claimerOverrides: Partial<Hook> = {
      runId: 'wrun_claimer',
      hookId: 'hook_claimer',
      resumeContext: {
        deploymentId: 'dpl_claimer',
        workflowName: 'claimerWorkflow',
        runSpecVersion: SPEC_VERSION_CURRENT,
      },
      claimedFrom: { runId: 'wrun_victim', hookId: 'hook_victim' },
    };
    const claimerHook = baseHook(claimerOverrides);
    // `resumeWebhook` defines the lazy metadata getter on the very object the
    // World returned, so tests that go through it get their own records.
    const freshVictim = () => baseHook({});
    const freshClaimer = () => baseHook(claimerOverrides);

    it('follows a HookForceClaimedError to the new owner with the same resumeId and wakes the new owner', async () => {
      const getByToken = vi
        .fn()
        .mockResolvedValueOnce(victimHook)
        .mockResolvedValueOnce(claimerHook);
      const createEvent = vi
        .fn()
        .mockRejectedValueOnce(
          new HookForceClaimedError('shared', 'wrun_claimer', 'hook_claimer')
        )
        .mockResolvedValueOnce(undefined);
      const queue = vi.fn().mockResolvedValue(undefined);
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue,
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      const span = captureResumeSpan();
      const resumed = await resumeHook('shared', { n: 1 });
      expect(resumed.runId).toBe('wrun_claimer');
      expect(span['workflow.hook.lookup_result']).toBe('redirected');
      expect(getByToken).toHaveBeenCalledTimes(2);
      expect(createEvent).toHaveBeenCalledTimes(2);
      expect(createEvent.mock.calls[0][0]).toBe('wrun_victim');
      expect(createEvent.mock.calls[1][0]).toBe('wrun_claimer');
      expect(createEvent.mock.calls[1][1]).toMatchObject({
        eventType: 'hook_received',
        correlationId: 'hook_claimer',
      });
      // The same logical resume: the dedup key does not change across the
      // redirect, so a duplicate landing on the new owner converges.
      const firstResumeId = createEvent.mock.calls[0][2]?.resumeId;
      const secondResumeId = createEvent.mock.calls[1][2]?.resumeId;
      expect(typeof firstResumeId).toBe('string');
      expect(secondResumeId).toBe(firstResumeId);
      // Only the new owner is woken, on its own queue and deployment.
      expect(queue).toHaveBeenCalledTimes(1);
      expect(queue.mock.calls[0][0]).toContain('claimerWorkflow');
      expect(queue.mock.calls[0][1]).toMatchObject({ runId: 'wrun_claimer' });
      expect(queue.mock.calls[0][2]).toMatchObject({
        deploymentId: 'dpl_claimer',
      });
    });

    it('names the new owner’s workflow on a spec 9 resume it was redirected to', async () => {
      // The payload ref is keyed by workflow name: the claimer's write must
      // carry the claimer's name, not the victim's it first resolved.
      const spec9 = (hook: Hook): Hook => ({
        ...hook,
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        resumeContext: {
          ...hook.resumeContext!,
          runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        },
      });
      const getByToken = vi
        .fn()
        .mockResolvedValueOnce(spec9(freshVictim()))
        .mockResolvedValueOnce(spec9(freshClaimer()));
      const createEvent = vi
        .fn()
        .mockRejectedValueOnce(
          new HookForceClaimedError('shared', 'wrun_claimer', 'hook_claimer')
        )
        .mockResolvedValueOnce(undefined);
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue: vi.fn().mockResolvedValue(undefined),
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      await resumeHook('shared', { n: 1 });

      expect(createEvent).toHaveBeenCalledTimes(2);
      expect(createEvent.mock.calls[0][1].eventData.workflowName).toBe(
        'victimWorkflow'
      );
      expect(createEvent.mock.calls[1][0]).toBe('wrun_claimer');
      expect(createEvent.mock.calls[1][1].eventData.workflowName).toBe(
        'claimerWorkflow'
      );
    });

    it('re-resolves once on a not-found rejection and retries when the token now names another hook', async () => {
      // A finished victim that retained its token was taken over: the write to
      // it is refused as not-found (no row to redirect from), but the token
      // now resolves to the claimer.
      const getByToken = vi
        .fn()
        .mockResolvedValueOnce(victimHook)
        .mockResolvedValueOnce(claimerHook);
      const createEvent = vi
        .fn()
        .mockRejectedValueOnce(new HookNotFoundError('hook_victim'))
        .mockResolvedValueOnce(undefined);
      const queue = vi.fn().mockResolvedValue(undefined);
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue,
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      const resumed = await resumeHook('shared', { n: 1 });
      expect(resumed.runId).toBe('wrun_claimer');
      expect(createEvent).toHaveBeenCalledTimes(2);
      expect(queue.mock.calls[0][1]).toMatchObject({ runId: 'wrun_claimer' });
    });

    it('does not follow a not-found to a hook that merely reused the token (no takeover)', async () => {
      // The ordinary handoff: the old run disposed its hook and another run
      // registered the same token normally. A resume still aimed at the OLD
      // hook object stays the HookNotFoundError it always was — the
      // replacement run never asked to receive the old hook's traffic, and a
      // re-resolve only redirects on evidence of a takeover (`claimedFrom`).
      const replacementHook = baseHook({
        runId: 'wrun_replacement',
        hookId: 'hook_replacement',
      });
      const getByToken = vi.fn().mockResolvedValue(replacementHook);
      const createEvent = vi
        .fn()
        .mockRejectedValue(new HookNotFoundError('hook_victim'));
      const queue = vi.fn();
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue,
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      await expect(resumeHook(victimHook, { n: 1 })).rejects.toSatisfy(
        HookNotFoundError.is
      );
      expect(createEvent).toHaveBeenCalledTimes(1);
      expect(createEvent.mock.calls[0][0]).toBe('wrun_victim');
      expect(queue).not.toHaveBeenCalled();
    });

    it("drops a caller-supplied encryption key on redirect and resolves the new owner's own key", async () => {
      // resumeWebhook resolves the victim's symmetric key while hydrating its
      // metadata. The new owner is a different run with different keys, so
      // carrying that key across the redirect would encrypt the payload for
      // the wrong run.
      const claimerKeyPair = await deriveRunKeyPair(new Uint8Array(32).fill(7));
      const claimerWithKey = baseHook({
        ...claimerHook,
        resumeContext: {
          ...claimerHook.resumeContext!,
          encryptionPublicKey: bytesToBase64(claimerKeyPair.publicKey),
        },
      });
      const getByToken = vi.fn().mockResolvedValue(claimerWithKey);
      const createEvent = vi
        .fn()
        .mockRejectedValueOnce(
          new HookForceClaimedError('shared', 'wrun_claimer', 'hook_claimer')
        )
        .mockResolvedValueOnce(undefined);
      const getEncryptionKeyForRun = vi.fn();
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        getEncryptionKeyForRun,
        queue: vi.fn().mockResolvedValue(undefined),
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      const victimKey = await importKey(new Uint8Array(32).fill(0x4d));
      const victimOnEncryptingRuntime = baseHook({
        resumeContext: {
          ...victimHook.resumeContext!,
          workflowCoreVersion: '5.0.0-beta.40',
        },
      });
      await resumeHook(victimOnEncryptingRuntime, { n: 1 }, victimKey);
      expect(createEvent).toHaveBeenCalledTimes(2);
      // First attempt: the supplied symmetric key ('encr'). Redirected
      // attempt: sealed to the new owner's public key, not the victim's key.
      const first = createEvent.mock.calls[0][1].eventData
        .payload as Uint8Array;
      const second = createEvent.mock.calls[1][1].eventData
        .payload as Uint8Array;
      expect(peekFormatPrefix(first)).toBe(SerializationFormat.ENCRYPTED);
      expect(peekFormatPrefix(second)).toBe(SerializationFormat.SEALED);
      expect(getEncryptionKeyForRun).not.toHaveBeenCalled();
    });

    it('never clones the Request of an ordinary webhook resume (no per-delivery tee for users who do not force)', async () => {
      // The reviewer's regression: `Request.clone()` tees the body and
      // buffers the unread copy for the whole payload, on every delivery, to
      // serve a redirect that only a force-claim ever needs. Not acceptable
      // as steady-state cost. A plain successful resume must not clone.
      const clone = vi.spyOn(Request.prototype, 'clone');
      try {
        const createEvent = vi.fn().mockResolvedValue(undefined);
        setWorld({
          specVersion: SPEC_VERSION_CURRENT,
          hooks: { getByToken: vi.fn().mockResolvedValue(freshVictim()) },
          runs: { get: vi.fn() },
          events: { create: createEvent },
          streams: {
            write: vi.fn().mockResolvedValue(undefined),
            writeMulti: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
          },
          getEncryptionKeyForRun: vi.fn(),
          queue: vi.fn().mockResolvedValue(undefined),
          getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
        } as unknown as World);
        const response = await resumeWebhook(
          'shared',
          new Request('http://x', { method: 'POST', body: 'payload' })
        );
        expect(response.status).toBe(202);
        expect(createEvent).toHaveBeenCalledTimes(1);
        expect(clone).not.toHaveBeenCalled();
      } finally {
        clone.mockRestore();
      }
    });

    it('fails a consumed webhook Request that would need a redirect with a retryable error, delivering it nowhere', async () => {
      // A Request body streams to the World once; without an up-front clone
      // it cannot be re-sent to the new owner. The World refused the write to
      // the old owner, so nothing landed anywhere: surface that as a clear,
      // retryable error rather than a body-already-used serialization error
      // or an empty payload for the new owner.
      const clone = vi.spyOn(Request.prototype, 'clone');
      try {
        const getByToken = vi
          .fn()
          .mockResolvedValueOnce(freshVictim())
          .mockResolvedValueOnce(freshClaimer());
        const createEvent = vi
          .fn()
          .mockRejectedValueOnce(
            new HookForceClaimedError('shared', 'wrun_claimer', 'hook_claimer')
          )
          .mockResolvedValueOnce(undefined);
        setWorld({
          specVersion: SPEC_VERSION_CURRENT,
          hooks: { getByToken },
          runs: { get: vi.fn() },
          events: { create: createEvent },
          streams: {
            write: vi.fn().mockResolvedValue(undefined),
            writeMulti: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
          },
          getEncryptionKeyForRun: vi.fn(),
          queue: vi.fn().mockResolvedValue(undefined),
          getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
        } as unknown as World);
        const outcome = await resumeWebhook(
          'shared',
          new Request('http://x', { method: 'POST', body: 'payload' })
        ).then(
          () => undefined,
          (e: unknown) => e
        );
        expect(WorkflowRuntimeError.is(outcome)).toBe(true);
        expect((outcome as Error).message).toMatch(
          /changed owner while this webhook request was being delivered/
        );
        expect((outcome as Error).message).toMatch(/retry the request/);
        expect(HookForceClaimedError.is((outcome as Error).cause)).toBe(true);
        // Exactly one write was attempted; the new owner got nothing.
        expect(createEvent).toHaveBeenCalledTimes(1);
        expect(clone).not.toHaveBeenCalled();
      } finally {
        clone.mockRestore();
      }
    });

    it('still redirects a Request payload whose body was never read (the attempt failed before serializing)', async () => {
      // A finished victim that retained its token was taken over. With no
      // stored resume context the attempt reads the run, finds it ended and
      // answers not-found before the body is touched, so the same Request is
      // re-sent to the relocated owner — no clone.
      const clone = vi.spyOn(Request.prototype, 'clone');
      try {
        const getByToken = vi
          .fn()
          .mockResolvedValueOnce(baseHook({ resumeContext: undefined }))
          .mockResolvedValueOnce(freshClaimer());
        const createEvent = vi.fn().mockResolvedValue(undefined);
        setWorld({
          specVersion: SPEC_VERSION_CURRENT,
          hooks: { getByToken },
          runs: {
            get: vi.fn().mockResolvedValue({
              runId: 'wrun_victim',
              status: 'completed',
              deploymentId: 'dpl_victim',
              workflowName: 'victimWorkflow',
              specVersion: SPEC_VERSION_CURRENT,
              createdAt: new Date(),
              updatedAt: new Date(),
              completedAt: new Date(),
              attributes: {},
            }),
          },
          events: { create: createEvent },
          streams: {
            write: vi.fn().mockResolvedValue(undefined),
            writeMulti: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
          },
          getEncryptionKeyForRun: vi.fn(),
          queue: vi.fn().mockResolvedValue(undefined),
          getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
        } as unknown as World);
        const resumed = await resumeHook(
          'shared',
          new Request('http://x', { method: 'POST', body: 'payload' })
        );
        expect(resumed.runId).toBe('wrun_claimer');
        expect(createEvent).toHaveBeenCalledTimes(1);
        expect(createEvent.mock.calls[0][0]).toBe('wrun_claimer');
        expect(clone).not.toHaveBeenCalled();
      } finally {
        clone.mockRestore();
      }
    });

    it('answers a token that resolves to nothing with one lookup, not two', async () => {
      // The ordinary miss (unknown or expired token) must not pay for the
      // force-claim re-resolve: looking the same token up again straight away
      // asks the same question.
      const getByToken = vi
        .fn()
        .mockRejectedValue(new HookNotFoundError('shared'));
      const createEvent = vi.fn();
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue: vi.fn(),
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      await expect(resumeHook('shared', { n: 1 })).rejects.toSatisfy(
        HookNotFoundError.is
      );
      expect(getByToken).toHaveBeenCalledTimes(1);
      expect(createEvent).not.toHaveBeenCalled();
    });

    it('does not redirect a stale Hook object to an owner that took the token from a different hook', async () => {
      // The stale hook's run disposed it itself; the token was later taken
      // over between two OTHER runs. `claimedFrom` on the current owner is
      // evidence of a takeover, but not of one from this hook.
      const stale = baseHook({ runId: 'wrun_stale', hookId: 'hook_stale' });
      const getByToken = vi.fn().mockResolvedValue(claimerHook);
      const createEvent = vi
        .fn()
        .mockRejectedValue(new HookNotFoundError('hook_stale'));
      const queue = vi.fn();
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue,
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      await expect(resumeHook(stale, { n: 1 })).rejects.toSatisfy(
        HookNotFoundError.is
      );
      expect(createEvent).toHaveBeenCalledTimes(1);
      expect(createEvent.mock.calls[0][0]).toBe('wrun_stale');
      expect(queue).not.toHaveBeenCalled();
    });

    it('follows a Hook object to the owner that took the token from that very hook', async () => {
      const getByToken = vi.fn().mockResolvedValue(claimerHook);
      const createEvent = vi
        .fn()
        .mockRejectedValueOnce(new HookNotFoundError('hook_victim'))
        .mockResolvedValueOnce(undefined);
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue: vi.fn().mockResolvedValue(undefined),
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      const resumed = await resumeHook(victimHook, { n: 1 });
      expect(resumed.runId).toBe('wrun_claimer');
      expect(createEvent.mock.calls.map((c) => c[0])).toEqual([
        'wrun_victim',
        'wrun_claimer',
      ]);
    });

    it('re-resolves after a redirect too, when the token moves again mid-resume (invoke path)', async () => {
      // An executor answering an invocation reports a taken-over hook as
      // HOOK_NOT_FOUND, never as force-claimed, so a chain A -> B -> C during
      // one resume is two not-found re-resolves. Stopping after the first
      // would surface a permanent-looking not-found for a token with a live
      // owner.
      const hookB = baseHook(claimerOverrides);
      const hookC = baseHook({
        runId: 'wrun_c',
        hookId: 'hook_c',
        resumeContext: {
          deploymentId: 'dpl_c',
          workflowName: 'cWorkflow',
          runSpecVersion: SPEC_VERSION_CURRENT,
        },
        claimedFrom: { runId: 'wrun_claimer', hookId: 'hook_claimer' },
      });
      const getByToken = vi
        .fn()
        .mockResolvedValueOnce(victimHook)
        .mockResolvedValueOnce(hookB)
        .mockResolvedValue(hookC);
      const invoke = vi
        .fn()
        .mockResolvedValueOnce({ status: 'rejected', code: 'HOOK_NOT_FOUND' })
        .mockResolvedValueOnce({ status: 'rejected', code: 'HOOK_NOT_FOUND' })
        .mockResolvedValue({ status: 'accepted' });
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        capabilities: { invoke: true },
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: vi.fn() },
        invoke,
        queue: vi.fn(),
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      const resumed = await resumeHook('shared', { n: 1 });
      expect(resumed.runId).toBe('wrun_c');
      expect(invoke.mock.calls.map((c) => c[0])).toEqual([
        'wrun_victim',
        'wrun_claimer',
        'wrun_c',
      ]);
    });

    it('resumeWebhook never delivers into a non-webhook hook a redirect lands on', async () => {
      // A forced createHook() can take a token a webhook holds, and the new
      // owner is never a webhook. A request whose body was not read yet (a
      // GET) would otherwise be redirected into it — delivered through the
      // public webhook endpoint to a hook that endpoint must never reach, and
      // answered 202 where a direct request gets 404.
      const getByToken = vi
        .fn()
        .mockResolvedValueOnce(baseHook({ isWebhook: true }))
        .mockResolvedValue(baseHook({ ...claimerOverrides, isWebhook: false }));
      const createEvent = vi
        .fn()
        .mockRejectedValueOnce(
          new HookForceClaimedError('shared', 'wrun_claimer', 'hook_claimer')
        )
        .mockResolvedValue(undefined);
      const queue = vi.fn().mockResolvedValue(undefined);
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        streams: {
          write: vi.fn().mockResolvedValue(undefined),
          writeMulti: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
        },
        getEncryptionKeyForRun: vi.fn(),
        queue,
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      await expect(
        resumeWebhook('shared', new Request('http://x', { method: 'GET' }))
      ).rejects.toSatisfy(HookNotFoundError.is);
      expect(createEvent.mock.calls.map((c) => c[0])).toEqual(['wrun_victim']);
      expect(queue).not.toHaveBeenCalled();
    });

    it('keeps HookNotFoundError when the token still names the same hook', async () => {
      const getByToken = vi.fn().mockResolvedValue(victimHook);
      const createEvent = vi
        .fn()
        .mockRejectedValue(new HookNotFoundError('hook_victim'));
      const queue = vi.fn();
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue,
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      await expect(resumeHook('shared', { n: 1 })).rejects.toSatisfy(
        HookNotFoundError.is
      );
      expect(createEvent).toHaveBeenCalledTimes(1);
      expect(queue).not.toHaveBeenCalled();
    });

    it('re-looks the token up a few times when the World lags behind a completed takeover', async () => {
      // The World answered hook-force-claimed, so the transfer is done; a
      // lookup index that trails its writes by a few ms (world-local's files)
      // may still miss on the next lookup. Bounded re-lookups, then success.
      const getByToken = vi
        .fn()
        .mockResolvedValueOnce(victimHook)
        .mockRejectedValueOnce(new HookNotFoundError('shared'))
        .mockRejectedValueOnce(new HookNotFoundError('shared'))
        .mockResolvedValueOnce(claimerHook);
      const createEvent = vi
        .fn()
        .mockRejectedValueOnce(
          new HookForceClaimedError('shared', 'wrun_claimer', 'hook_claimer')
        )
        .mockResolvedValueOnce(undefined);
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue: vi.fn().mockResolvedValue(undefined),
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      const resumed = await resumeHook('shared', { n: 1 });
      expect(resumed.runId).toBe('wrun_claimer');
      expect(getByToken).toHaveBeenCalledTimes(4);
      expect(createEvent).toHaveBeenCalledTimes(2);
    });

    it('gives up after a bounded number of redirects', async () => {
      const getByToken = vi.fn().mockResolvedValue(victimHook);
      const createEvent = vi
        .fn()
        .mockRejectedValue(
          new HookForceClaimedError('shared', 'wrun_claimer', 'hook_claimer')
        );
      const queue = vi.fn();
      setWorld({
        specVersion: SPEC_VERSION_CURRENT,
        hooks: { getByToken },
        runs: { get: vi.fn() },
        events: { create: createEvent },
        queue,
        getDeploymentId: vi.fn().mockResolvedValue('dpl_resumer'),
      } as unknown as World);

      // Surfaced as a retryable runtime error naming the contention, not as
      // the victim-side HookForceClaimedError; nothing was delivered.
      await expect(resumeHook('shared', { n: 1 })).rejects.toSatisfy(
        (e: unknown) =>
          WorkflowRuntimeError.is(e) && /changed owner 3 times/.test(e.message)
      );
      // Initial attempt + 3 redirects.
      expect(createEvent).toHaveBeenCalledTimes(4);
      expect(queue).not.toHaveBeenCalled();
    });
  });
});

describe('a by-token lookup', () => {
  afterEach(() => {
    setWorld(undefined);
  });

  it('finds a start Hook at once, asking the World only once', async () => {
    // A start({ hook }) run's Hook exists from its admission: the lookup is an
    // ordinary one, with no waiting and no retry.
    const hook = {
      runId: 'wrun_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      hookId: 'hook_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      token: 'order:start',
      ownerId: 'owner_1',
      projectId: 'project_1',
      environment: 'production',
      createdAt: new Date(),
    } satisfies Hook;
    const getByToken = vi.fn().mockResolvedValue(hook);
    setWorld({
      specVersion: SPEC_VERSION_CURRENT,
      hooks: { getByToken },
    } as unknown as World);

    expect((await getHookByToken(hook.token)).hookId).toBe(hook.hookId);
    expect(getByToken).toHaveBeenCalledTimes(1);
  });

  it('records a lookup that found nothing as not_found', async () => {
    setWorld({
      specVersion: SPEC_VERSION_CURRENT,
      hooks: {
        getByToken: vi.fn().mockRejectedValue(new HookNotFoundError('t')),
      },
    } as unknown as World);

    const span = captureResumeSpan();
    await resumeHook('t', { n: 1 }).catch(() => undefined);
    expect(span['workflow.hook.lookup_result']).toBe('not_found');
  });
});

describe('resumeWebhook request URL', () => {
  afterEach(() => setWorld(undefined));

  /**
   * Delivers `request` to a webhook holding `token`, on a world with no
   * encryption, and returns the Request the run would hydrate from the
   * persisted `hook_received` payload.
   */
  async function deliver(
    token: string,
    request: Request,
    streams: Record<string, ReturnType<typeof vi.fn>> = {}
  ): Promise<Request> {
    const hook = {
      runId: 'wrun_1',
      hookId: 'hook_1',
      token,
      ownerId: 'owner_1',
      projectId: 'project_1',
      environment: 'production',
      createdAt: new Date(),
      specVersion: SPEC_VERSION_CURRENT,
      isWebhook: true,
      resumeContext: {
        deploymentId: 'deployment_1',
        workflowName: 'processOrder',
        runSpecVersion: SPEC_VERSION_CURRENT,
      },
    } as Hook;
    const createEvent = vi.fn().mockResolvedValue(undefined);
    setWorld({
      specVersion: SPEC_VERSION_CURRENT,
      hooks: { getByToken: vi.fn().mockResolvedValue(hook) },
      runs: { get: vi.fn() },
      events: { create: createEvent },
      streams: {
        write: vi.fn().mockResolvedValue(undefined),
        writeMulti: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        ...streams,
      },
      getEncryptionKeyForRun: vi.fn().mockResolvedValue(undefined),
      queue: vi.fn().mockResolvedValue(undefined),
      getDeploymentId: vi.fn().mockResolvedValue('deployment_2'),
    } as unknown as World);

    const response = await resumeWebhook(token, request);
    expect(response.status).toBe(202);
    expect(createEvent).toHaveBeenCalledTimes(1);
    return hydrateStepReturnValue(
      createEvent.mock.calls[0][1].eventData.payload,
      'wrun_1',
      undefined
    );
  }

  it('does not persist the token from the built-in webhook route path', async () => {
    const token = 'tok_9f8e7d6c';
    const delivered = await deliver(
      token,
      new Request(
        `https://app.example/.well-known/workflow/v1/webhook/${token}?source=stripe`,
        { method: 'GET', headers: { 'x-event': 'paid' } }
      )
    );
    expect(delivered.url).toBe(
      'https://app.example/.well-known/workflow/v1/webhook/redacted?source=stripe'
    );
    expect(delivered.url).not.toContain(token);
    expect(delivered.method).toBe('GET');
    expect(delivered.headers.get('x-event')).toBe('paid');
  });

  it('does not persist a percent-encoded token or one passed as a query parameter', async () => {
    const token = 'order:1/a b';
    const delivered = await deliver(
      token,
      new Request(
        `https://app.example/hooks/${encodeURIComponent(token)}?token=${encodeURIComponent(token)}`
      )
    );
    expect(delivered.url).toBe(
      'https://app.example/hooks/redacted?token=redacted'
    );
  });

  it('still delivers the body of a request whose URL it rewrote', async () => {
    const token = 'tok_body';
    const write = vi.fn().mockResolvedValue(undefined);
    const writeMulti = vi.fn().mockResolvedValue(undefined);
    const delivered = await deliver(
      token,
      new Request(
        `https://app.example/.well-known/workflow/v1/webhook/${token}`,
        {
          method: 'POST',
          body: 'payload',
        }
      ),
      { write, writeMulti }
    );
    expect(delivered.method).toBe('POST');
    expect(delivered.url).not.toContain(token);
    // The body went to the run's stream, so the copy carried it unread.
    const written = () =>
      [...write.mock.calls, ...writeMulti.mock.calls]
        .flat(2)
        .filter((arg): arg is Uint8Array => arg instanceof Uint8Array)
        .map((bytes) => new TextDecoder().decode(bytes))
        .join('');
    await vi.waitFor(() => expect(written()).toContain('payload'));
  });

  it('keeps the other values of a repeated query parameter, in order', async () => {
    const token = 'tok_repeat';
    const delivered = await deliver(
      token,
      new Request(
        `https://app.example/hooks?token=first&token=${token}&token=last&tag=a`
      )
    );
    const params = new URL(delivered.url).searchParams;
    expect(params.getAll('token')).toEqual(['first', 'redacted', 'last']);
    expect(params.getAll('tag')).toEqual(['a']);
    expect(delivered.url).not.toContain(token);
  });

  it('replaces only whole segments and values, never a substring', async () => {
    const delivered = await deliver(
      'x',
      new Request('https://x.example/x/xx?token=x&other=xx')
    );
    expect(delivered.url).toBe(
      'https://x.example/redacted/xx?token=redacted&other=xx'
    );
  });
});
