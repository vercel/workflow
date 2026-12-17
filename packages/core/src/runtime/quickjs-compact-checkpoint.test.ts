import { QuickJS } from 'quickjs-wasi';
import { assert, describe, expect, it, vi } from 'vitest';
import { deserialize, serialize } from '../serialization/workflow-vm.js';
import { loadCompactTestEngine } from './quickjs-compact-test-engine.js';
import {
  type CompactQuickJSEngine,
  setCompactQuickJSBuild,
} from './quickjs-precompiled.js';
import { runIdCreatedAt } from './run-id-time.js';

it('restores a compact step checkpoint through the workflow event dispatcher', async () => {
  const { startQuickJSWorkflow } = await import('./quickjs-runtime.js');
  const compactEngine = await loadCompactTestEngine();
  const timestamp = new Date('2025-01-01T00:00:00Z');
  const runId = 'wrun_01ARZ3NDEK0000000000000000';
  const workflowId = 'workflow//compact//workflow';
  const options = {
    compactEngine,
    workflowId,
    workflowRun: {
      runId,
      deploymentId: 'dpl_test',
      workflowName: workflowId,
      input: undefined,
      status: 'running' as const,
      output: undefined,
      error: undefined,
      completedAt: undefined,
      startedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
      specVersion: 2,
    },
    workflowCode: `
        let moduleState = 3;
        const identity = {};
        var step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//compact//step");
        async function workflow(amount) {
          const before = new Error("before");
          const streamName = globalThis[Symbol.for("WORKFLOW_GET_STREAM_ID")]("before-stage");
          let invalid;
          try { btoa("€"); } catch (error) { invalid = error; }
          moduleState += 4;
          const alias = identity;
          const realm = globalThis;
          Object.defineProperty(Object.prototype, "workflowMarker", {
            value: "patched prototype", configurable: true
          });
          globalThis.workflowGlobalMarker = { realm };
          const abs = Object.getOwnPropertyDescriptor(Math, "abs");
          delete Math.abs;
          Object.defineProperty(Math, "abs", { ...abs, configurable: false });
          const url = new URL("https://example.com/path?q=one&q=two");
          const params = new URLSearchParams("filter=open&filter=urgent");
          const request = new Request(url.href, {
            method: "POST",
            headers: [["X-Route", "a"], ["X-Route", "b"]]
          });
          request.headers.owner = request;
          const decoder = new TextDecoder();
          decoder.decode(new Uint8Array([0xe2]), { stream: true });
          const encoder = new TextEncoder();
          const wake = await step();
          return {
            before: before.stack, after: new Error("after").stack, wake, moduleState,
            clock: Date.now(), random: Math.random(),
            same: alias === identity, requestClass: request instanceof Request,
            sameGlobal: realm === globalThis && realm.workflowGlobalMarker.realm === realm,
            inherited: ({}).workflowMarker,
            lastMathKey: Reflect.ownKeys(Math).filter(key => typeof key === "string").at(-1),
            lockedMathKey: !Object.getOwnPropertyDescriptor(Math, "abs").configurable,
            owner: request.headers.owner === request,
            route: request.headers.get("x-route"),
            hostname: url.hostname,
            filters: params.getAll("filter"),
            decoded: decoder.decode(new Uint8Array([0x82, 0xac])),
            encoded: [...encoder.encode("é")],
            streamName,
            base64Roundtrip: atob(btoa(String.fromCharCode(0) + "é")),
            invalidName: invalid.name,
            invalidCode: invalid.code,
            invalidClass: invalid instanceof DOMException,
            errorClass: invalid instanceof Error,
            invalidStack: invalid.stack,
            amount: amount + 1n,
            request,
          };
        }
        globalThis.__private_workflows.set(${JSON.stringify(workflowId)}, workflow);
      `,
  };
  const amount = (1n << 120n) + 42n;
  const input = {
    eventId: 'evnt_start',
    runId,
    createdAt: timestamp,
    eventType: 'run_created' as const,
    eventData: { input: serialize([amount]) },
  };
  const fresh = await startQuickJSWorkflow({ ...options, events: [input] });
  let saved: ReturnType<typeof fresh.snapshot>;
  let correlationId: string;
  try {
    assert(fresh.result.suspended, JSON.stringify(fresh.result.failed));
    correlationId = fresh.result.suspended.pendingOperations[0].correlationId;
    saved = fresh.snapshot();
  } finally {
    fresh.dispose();
  }
  const delta = [
    {
      eventId: 'evnt_step_created',
      runId,
      createdAt: timestamp,
      correlationId,
      eventType: 'step_created' as const,
      eventData: { stepName: 'step//compact//step' },
    },
    {
      eventId: 'evnt_step_completed',
      runId,
      createdAt: timestamp,
      correlationId,
      eventType: 'step_completed' as const,
      eventData: { result: serialize(42) },
    },
  ];
  const replay = await startQuickJSWorkflow({
    ...options,
    events: [input, ...delta],
  });
  const { data, ...metadata } = saved;
  const existingSnapshot = {
    data,
    metadata: {
      ...metadata,
      eventsCursor: input.eventId,
      createdAt: timestamp,
    },
  };
  const restoreVM = vi.spyOn(QuickJS, 'restore');
  const later = new Date(+timestamp + 60_000);
  let restoredSessions: Awaited<ReturnType<typeof startQuickJSWorkflow>>[] = [];
  try {
    restoredSessions = await Promise.all([
      startQuickJSWorkflow({ ...options, events: delta, existingSnapshot }),
      startQuickJSWorkflow({
        ...options,
        events: [
          delta[0],
          {
            ...delta[1],
            createdAt: later,
            eventData: { result: serialize(99) },
          },
        ],
        existingSnapshot,
      }),
    ]);
    const [restored, other] = restoredSessions;
    // Both concurrent deliveries hydrate the same pristine image. One
    // delivery's guest mutations and host clock stay local to its VM.
    expect(restoreVM).toHaveBeenCalledTimes(2);
    expect(restoreVM.mock.calls[0][0]).toBe(restoreVM.mock.calls[1][0]);
    assert(other.result.completed, JSON.stringify(other.result.failed));
    expect(deserialize(other.result.completed.result)).toMatchObject({
      wake: 99,
      clock: +later,
    });
    assert(replay.result.completed);
    assert(restored.result.completed, JSON.stringify(restored.result.failed));
    const control = deserialize(replay.result.completed.result);
    expect(new TextDecoder().decode(replay.result.completed.result)).toContain(
      '"Request"'
    );
    expect(restored.result.completed.result).toEqual(
      replay.result.completed.result
    );
    expect(control).toMatchObject({
      before: expect.stringContaining('workflow'),
      after: expect.stringContaining('workflow'),
      wake: 42,
      clock: +timestamp,
      moduleState: 7,
      same: true,
      sameGlobal: true,
      inherited: 'patched prototype',
      lastMathKey: 'abs',
      lockedMathKey: true,
      requestClass: true,
      owner: true,
      route: 'a, b',
      hostname: 'example.com',
      filters: ['open', 'urgent'],
      decoded: '€',
      encoded: [195, 169],
      streamName: expect.stringContaining('_YmVmb3JlLXN0YWdl'),
      base64Roundtrip: '\u0000é',
      invalidName: 'InvalidCharacterError',
      invalidCode: 5,
      invalidClass: true,
      errorClass: true,
      invalidStack: expect.stringContaining('btoa'),
      amount: amount + 1n,
    });
    expect(deserialize(restored.result.completed.result)).toEqual(control);

    restoreVM.mockRejectedValueOnce(
      new Error('Fixture realm hydration failure')
    );
    const fallback = await startQuickJSWorkflow({
      ...options,
      events: delta,
      existingSnapshot,
    });
    restoredSessions.push(fallback);
    assert(fallback.result.completed, JSON.stringify(fallback.result.failed));
    expect(fallback.result.completed.result).toEqual(
      replay.result.completed.result
    );
  } finally {
    restoreVM.mockRestore();
    for (const session of restoredSessions) session.dispose();
    replay.dispose();
  }
});

describe('a compact step checkpoint of a run in the shared realm', () => {
  const timestamp = new Date('2025-01-01T00:00:00Z');
  const workflowId = 'workflow//compact//workflow';

  async function pauseAtStep(
    body: string,
    runId = 'wrun_01ARZ3NDEK0000000000000001',
    moduleScope = '',
    engine?: CompactQuickJSEngine
  ) {
    const { __peekCompactBundleForTests, startQuickJSWorkflow } = await import(
      './quickjs-runtime.js'
    );
    const compactEngine = engine ?? (await loadCompactTestEngine());
    const options = {
      compactEngine,
      workflowId,
      workflowRun: {
        runId,
        deploymentId: 'dpl_test',
        workflowName: workflowId,
        input: undefined,
        status: 'running' as const,
        output: undefined,
        error: undefined,
        completedAt: undefined,
        startedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
        specVersion: 2,
      },
      workflowCode: `
          var step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//compact//step");
          ${moduleScope}
          globalThis.__private_workflows.set(${JSON.stringify(workflowId)}, async () => {
            ${body}
          });
        `,
    };
    const input = {
      eventId: 'evnt_start',
      runId,
      createdAt: timestamp,
      eventType: 'run_created' as const,
      eventData: { input: serialize([]) },
    };
    const fresh = await startQuickJSWorkflow({ ...options, events: [input] });
    try {
      assert(fresh.result.suspended, JSON.stringify(fresh.result.failed));
      const { correlationId } = fresh.result.suspended.pendingOperations[0];
      const { data, ...metadata } = fresh.snapshot();
      return {
        data,
        correlationId,
        workflowCode: options.workflowCode,
        bundle: await __peekCompactBundleForTests(
          compactEngine,
          options.workflowCode
        ),
        async resume(
          workflowCode = options.workflowCode,
          compactEngine: CompactQuickJSEngine = options.compactEngine
        ) {
          const session = await startQuickJSWorkflow({
            ...options,
            compactEngine,
            workflowCode,
            events: [
              {
                eventId: 'evnt_step_created',
                runId,
                createdAt: timestamp,
                correlationId,
                eventType: 'step_created' as const,
                eventData: { stepName: 'step//compact//step' },
              },
              {
                eventId: 'evnt_step_completed',
                runId,
                createdAt: timestamp,
                correlationId,
                eventType: 'step_completed' as const,
                eventData: { result: serialize(1) },
              },
            ],
            existingSnapshot: {
              data,
              metadata: {
                ...metadata,
                eventsCursor: input.eventId,
                createdAt: timestamp,
              },
            },
          });
          try {
            assert(
              session.result.completed,
              JSON.stringify(session.result.failed)
            );
            return deserialize(session.result.completed.result);
          } finally {
            session.dispose();
          }
        },
      };
    } finally {
      fresh.dispose();
    }
  }

  it('keeps the environment out of storage and reads the current one', async () => {
    vi.stubEnv('COMPACT_TEST_SECRET', 'first-secret-value');
    try {
      const paused = await pauseAtStep(`
          const before = process.env.COMPACT_TEST_SECRET.length;
          await step();
          return [before, process.env.COMPACT_TEST_SECRET];
        `);
      expect(Buffer.from(paused.data).includes('first-secret-value')).toBe(
        false
      );
      // Not even the workflow's own source, which the bundle supplies.
      expect(Buffer.from(paused.data).includes('COMPACT_TEST_SECRET')).toBe(
        false
      );
      vi.stubEnv('COMPACT_TEST_SECRET', 'second-secret-value');
      expect(await paused.resume()).toEqual([18, 'second-secret-value']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps an environment reference the workflow holds', async () => {
    vi.stubEnv('COMPACT_TEST_SETTING', 'original');
    try {
      const paused = await pauseAtStep(`
          const env = process.env;
          await step();
          return env.COMPACT_TEST_SETTING;
        `);
      vi.stubEnv('COMPACT_TEST_SETTING', 'changed');
      expect(await paused.resume()).toBe('original');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('gives each run its own clock origin and globals', async () => {
    // The run id carries the creation time the clock starts from.
    for (const runId of [
      'wrun_01ARZ3NDEK0000000000000001',
      'wrun_01BX5ZZKBK0000000000000002',
    ]) {
      const paused = await pauseAtStep(
        `
            const seen = [performance.timeOrigin, globalThis.leaked, typeof __installPerformance];
            globalThis.leaked = true;
            Array.prototype.leaked = true;
            await step();
            return [...seen, performance.timeOrigin, globalThis.leaked, [].leaked];
          `,
        runId
      );
      const origin = runIdCreatedAt(runId);
      expect(await paused.resume()).toEqual([
        origin,
        undefined,
        'undefined',
        origin,
        true,
        true,
      ]);
    }
  });

  it('keeps code attached to the global object', async () => {
    const paused = await pauseAtStep(`
        globalThis.counter = 1;
        globalThis.removed = 1;
        Object.defineProperty(globalThis, "accessor", { get: () => counter * 10, configurable: true });
        Object.defineProperty(globalThis, "locked", { value: 5, configurable: true });
        const read = {
          counter: () => counter, removed: () => typeof removed, later: () => typeof later,
          accessor: () => accessor, math: () => Math, locked: () => locked,
        };
        const write = (value) => { counter = value; };
        const all = () => Object.values(read).map(fn => fn());
        all();
        delete globalThis.removed;
        await step();
        const seen = [read.counter(), read.removed(), read.later(), read.accessor(), read.locked()];
        let lockedError;
        try { (() => { "use strict"; locked = 6; })(); } catch (error) { lockedError = error.name; }
        globalThis.counter = 2;
        globalThis.removed = 2;
        globalThis.later = 2;
        globalThis.Math = { replaced: true };
        const updated = [read.counter(), read.removed(), read.later(), read.accessor(), read.math().replaced];
        write(3);
        return [seen, lockedError, updated, globalThis.counter];
      `);
    expect(await paused.resume()).toEqual([
      [1, 'undefined', 'undefined', 10, 5],
      'TypeError',
      [2, 'number', 'number', 20, true],
      3,
    ]);
  });

  it('restores every kind of change to a built-in', async () => {
    const paused = await pauseAtStep(`
        const originalMax = Math.max;
        Math.max = () => "replaced";
        delete Math.min;
        Object.defineProperty(Math, "PI", { value: 3.141592653589793 });
        Object.defineProperty(Map.prototype, "size", { get() { return -1; }, configurable: true });
        String.prototype.trim.note = "tagged";
        Array.prototype.push(7);
        Array.prototype.length = 0;
        Object.setPrototypeOf(Reflect, { inherited: 1 });
        Object.freeze(JSON);
        await step();
        return [
          Math.max(1, 2), originalMax(1, 2), typeof Math.min, new Map().size,
          "".trim.note, [].length, Reflect.inherited, Object.isFrozen(JSON),
          Object.isFrozen(Math), JSON.stringify({ ok: 1 }),
        ];
      `);
    expect(await paused.resume()).toEqual([
      'replaced',
      2,
      'undefined',
      -1,
      'tagged',
      0,
      1,
      true,
      false,
      '{"ok":1}',
    ]);
  });

  it('restores changes to prototypes that only syntax reaches', async () => {
    const paused = await pauseAtStep(`
        const values = {
          arrayIterator: [1].values(), mapIterator: new Map().keys(),
          stringIterator: "a"[Symbol.iterator](), helper: [1].values().map(String),
          generator: (function* () {})(), asyncGenerator: (async function* () {})(),
          asyncFunction: async () => {},
        };
        for (const [name, value] of Object.entries(values)) {
          let proto = Object.getPrototypeOf(value);
          if (!Object.hasOwn(proto, Symbol.toStringTag)) proto = Object.getPrototypeOf(proto);
          proto.note = name;
        }
        await step();
        return [
          [].keys().note, new Map().values().note, ""[Symbol.iterator]().note,
          [].values().filter(Boolean).note, (function* () {})().note,
          (async function* () {})().note, (async () => {}).note,
          values.arrayIterator.note, values.generator.note, [...values.helper].join(),
        ];
      `);
    expect(await paused.resume()).toEqual([
      'arrayIterator',
      'mapIterator',
      'stringIterator',
      'helper',
      'generator',
      'asyncGenerator',
      'asyncFunction',
      'arrayIterator',
      'generator',
      '1',
    ]);
  });

  it.each([
    [
      'plain state',
      `const cache = new Map([["a", { n: 1 }]]);
         class Box { #v = 1; bump() { return ++this.#v; } }
         const box = new Box();
         const tag = (strings) => strings;
         const template = () => tag\`x\${1}y\`;
         const first = template();`,
      `cache.get("a").n++; box.bump();
         await step();
         return [cache.get("a").n, box.bump(), first === template(), first.raw.join()];`,
      [2, 3, true, 'x,y'],
      'evaluated',
    ],
    [
      'weak caches keyed by templates and built-ins',
      `const seen = new WeakMap([[Array.prototype, "array"]]);
         const once = (strings) => {
           if (!seen.has(strings)) seen.set(strings, {});
           return seen.get(strings);
         };
         const query = () => once\`select \${1}\`;
         const atLoad = query();`,
      `const { proto } = { proto: query() };
         await step();
         return [query() === atLoad, query() === proto, seen.get(Array.prototype)];`,
      [true, true, 'array'],
      'evaluated',
    ],
    [
      'the environment',
      `const env = typeof process === "undefined" ? undefined : process.env;
         const mode = env?.COMPACT_TEST_MODE;`,
      `const same = env === process.env;
         await step();
         return [mode, same];`,
      ['on', true],
      'evaluated',
    ],
    [
      'the clock object',
      `const clock = performance;
         const now = performance.now;`,
      `const elapsed = now();
         await step();
         return [clock === performance, elapsed, performance.timeOrigin];`,
      [true, 0, runIdCreatedAt('wrun_01ARZ3NDEK0000000000000001')],
      'evaluated',
    ],
    [
      'patched built-ins',
      `let calls = 0;
         const original = Object.getOwnPropertyDescriptor;
         Object.getOwnPropertyDescriptor = function () { calls++; return original.apply(this, arguments); };
         Date.prototype.toISOString = () => "patched";
         Object.defineProperties = () => { throw new Error("patched"); };`,
      `const before = calls;
         await step();
         return [before, calls, new Date(0).toISOString()];`,
      [0, 0, 'patched'],
      'evaluated',
    ],
    [
      'randomness',
      'const drawn = Math.random();',
      'await step(); return [typeof drawn, drawn === Math.random()];',
      ['number', false],
      'compiled',
    ],
    [
      'the time',
      'const loadedAt = Date.now();',
      'await step(); return [loadedAt];',
      [runIdCreatedAt('wrun_01ARZ3NDEK0000000000000001')],
      'compiled',
    ],
    [
      'the time origin, with the error swallowed',
      'let origin; try { origin = performance.timeOrigin; } catch {}',
      'await step(); return [origin];',
      [runIdCreatedAt('wrun_01ARZ3NDEK0000000000000001')],
      'compiled',
    ],
  ])('runs the same with and without a shared bundle image: module scope with %s', async (_name, moduleScope, body, expected, bundle) => {
    vi.stubEnv('COMPACT_TEST_MODE', 'on');
    try {
      const run = (flag: string) => {
        vi.stubEnv('WORKFLOW_QUICKJS_BASELINE_SNAPSHOT', flag);
        return pauseAtStep(body, undefined, moduleScope);
      };
      const alone = await run('0');
      const first = await run('1');
      const second = await run('1');
      expect(first.bundle).toBe(bundle);
      for (const paused of [alone, first, second]) {
        expect(paused.correlationId).toBe(alone.correlationId);
        expect(await paused.resume()).toEqual(expected);
        // A restore does not consume or change the image.
        expect(await paused.resume()).toEqual(expected);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('evaluates the bundle again when the environment changes', async () => {
    try {
      for (const mode of ['one', 'two', 'two', 'one']) {
        vi.stubEnv('COMPACT_TEST_MODE', mode);
        const paused = await pauseAtStep(
          'const held = process.env === env; await step(); return [mode, held];',
          undefined,
          'const env = process.env; const mode = env.COMPACT_TEST_MODE;'
        );
        expect(paused.bundle).toBe('evaluated');
        expect(await paused.resume()).toEqual([mode, true]);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('takes code from the bundle and refuses another one', async () => {
    const library = Array.from(
      { length: 200 },
      (_, i) => `function helper${i}(x) { return x + ${i}; /* library */ }`
    ).join('\n');
    const body = 'await step(); return [helper7(1), helper199(1)];';
    const paused = await pauseAtStep(body, undefined, library);
    expect(Buffer.from(paused.data).includes('library')).toBe(false);
    expect(await paused.resume()).toEqual([8, 200]);
    await expect(
      paused.resume(`${library}; /* deployed later */`)
    ).rejects.toThrow('do not match');
    expect(await paused.resume()).toEqual([8, 200]);
  });

  it.each([
    ['does not parse', 'let = ;', 'SyntaxError'],
    ['throws', 'throw new TypeError("module boom");', 'module boom'],
  ])('reports a bundle that %s on every run', async (_name, code, message) => {
    for (let i = 0; i < 2; i++) {
      await expect(pauseAtStep('', undefined, code)).rejects.toThrow(message);
    }
  });

  describe('with an image made at build time', () => {
    const body =
      'count++; await step(); return [count, helper(1), tag() === seen];';
    const moduleScope = (name: string) => `
        let count = 1;
        function helper(x) { return x + 1; /* ${name} */ }
        const tag = () => ((strings) => strings)\`a\${1}\`;
        const seen = tag();`;
    const expected = [2, 2, true];

    const useImage = (workflowCode: string, image: string) =>
      setCompactQuickJSBuild(workflowCode, {
        loadEngine: loadCompactTestEngine,
        image,
      });

    /** The images are cached per engine object, so this is a new process. */
    async function coldEngine(): Promise<CompactQuickJSEngine> {
      return { ...(await loadCompactTestEngine()) };
    }

    it('starts and resumes without building or compiling anything', async () => {
      const { createCompactImage } = await import('./quickjs-runtime.js');
      const { decompress } = await import('../serialization/compression.js');
      const scope = moduleScope('prebuilt');
      // No image is registered yet, so this run compiles the bundle.
      const compiled = await pauseAtStep(body, undefined, scope);
      const { workflowCode } = compiled;

      vi.stubEnv('COMPACT_TEST_SECRET', 'a secret of the build machine');
      const image = await createCompactImage(await coldEngine(), workflowCode);
      vi.unstubAllEnvs();
      // Builds are reproducible.
      expect(await createCompactImage(await coldEngine(), workflowCode)).toBe(
        image
      );
      const memory = Buffer.from(
        (await decompress(
          Buffer.from(image.split('.')[2], 'base64')
        )) as Uint8Array
      );
      expect(memory.includes('helper')).toBe(true);
      expect(memory.includes('build machine')).toBe(false);

      useImage(workflowCode, image);
      const create = vi.spyOn(QuickJS, 'create');
      const compile = vi.spyOn(
        QuickJS.prototype as unknown as { loadContinuationCode(): void },
        'loadContinuationCode'
      );
      try {
        // Checkpoints are the same with and without the image.
        expect(await compiled.resume(undefined, await coldEngine())).toEqual(
          expected
        );
        const started = await pauseAtStep(
          body,
          undefined,
          scope,
          await coldEngine()
        );
        expect(started.bundle).toBe('evaluated');
        expect(started.correlationId).toBe(compiled.correlationId);
        expect(await started.resume()).toEqual(expected);
        expect(create).not.toHaveBeenCalled();
        expect(compile).not.toHaveBeenCalled();
        expect(
          await started.resume(undefined, await loadCompactTestEngine())
        ).toEqual(expected);
      } finally {
        create.mockRestore();
        compile.mockRestore();
      }
    });

    it.each([
      ['an image of another bundle', (_image: string, other: string) => other],
      ['an empty image', () => ''],
      ['half an image', (image: string) => image.slice(0, image.length / 2)],
    ])('compiles the bundle when given %s', async (name, damage) => {
      const { createCompactImage } = await import('./quickjs-runtime.js');
      const scope = moduleScope(name);
      const { workflowCode } = await pauseAtStep(body, undefined, scope);
      const engine = await coldEngine();
      useImage(
        workflowCode,
        damage(
          await createCompactImage(engine, workflowCode),
          await createCompactImage(engine, `${workflowCode};`)
        )
      );
      const create = vi.spyOn(QuickJS, 'create');
      try {
        const paused = await pauseAtStep(
          body,
          undefined,
          scope,
          await coldEngine()
        );
        expect(await paused.resume()).toEqual(expected);
        expect(create).toHaveBeenCalledTimes(1);
      } finally {
        create.mockRestore();
      }
    });

    it.each([
      ['WORKFLOW_COMPRESSION_CODEC', 'gzip'],
      ['WORKFLOW_DISABLE_COMPRESSION', '1'],
    ])('reads an image built with %s=%s', async (name, value) => {
      const { createCompactImage } = await import('./quickjs-runtime.js');
      const scope = moduleScope(name);
      const { workflowCode } = await pauseAtStep(body, undefined, scope);
      vi.stubEnv(name, value);
      const image = await createCompactImage(await coldEngine(), workflowCode);
      vi.unstubAllEnvs();
      useImage(workflowCode, image);
      const create = vi.spyOn(QuickJS, 'create');
      try {
        const engine = await coldEngine();
        const paused = await pauseAtStep(body, undefined, scope, engine);
        expect(await paused.resume()).toEqual(expected);
        expect(create).not.toHaveBeenCalled();
      } finally {
        create.mockRestore();
      }
    });

    it('refuses an image made by another engine', async () => {
      const { createCompactImage } = await import('./quickjs-runtime.js');
      const scope = moduleScope('other engine');
      const { workflowCode } = await pauseAtStep(body, undefined, scope);
      useImage(
        workflowCode,
        await createCompactImage(
          { ...(await coldEngine()), version: 'compact:other' },
          workflowCode
        )
      );
      const create = vi.spyOn(QuickJS, 'create');
      try {
        const engine = await coldEngine();
        const paused = await pauseAtStep(body, undefined, scope, engine);
        expect(await paused.resume()).toEqual(expected);
        expect(create).toHaveBeenCalledTimes(1);
      } finally {
        create.mockRestore();
      }
    });

    it('reports a bundle that does not parse to the build', async () => {
      const { createCompactImage } = await import('./quickjs-runtime.js');
      await expect(
        createCompactImage(await coldEngine(), 'let = ;')
      ).rejects.toThrow('unexpected token');
    });
  });

  it('preserves non-serializable JS values across suspension', async () => {
    const paused = await pauseAtStep(
      `
        let shared = 10;
        const inc = (n) => { shared += n; return shared; };
        const get = () => shared;
        const compensations = [];
        compensations.push(() => { inc(5); return "rolled-back:" + get(); });
        class SecretBox {
          #secret;
          constructor(v) { this.#secret = v; }
          reveal() { return this.#secret; }
        }
        const box = new SecretBox("classified");
        const localSym = Symbol("local");
        const globalSym = Symbol.for("compact.test.global");
        const keyObj = { id: 1 };
        const weakMap = new WeakMap([[keyObj, "attached"]]);
        const weakSet = new WeakSet([keyObj]);
        const revocable = Proxy.revocable({ count: 3 }, {
          get(target, prop) {
            return prop === "doubled" ? target.count * 2 : target[prop];
          },
        });
        function* counter(start) {
          yield start;
          yield start + 1;
        }
        const gen = counter(7);
        const firstGen = gen.next().value;
        const dynamicFn = new Function("a", "b", "return a * b;");
        const disposed = [];
        const stack = new DisposableStack();
        stack.defer(() => disposed.push("cleaned"));
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const cause = new RangeError("inner");
        const err = new TypeError("outer", { cause });

        inc(2);
        const wake = await step();
        const rolledBack = compensations[0]();
        const secondGen = gen.next().value;
        const proxyBefore = revocable.proxy.doubled;
        revocable.revoke();
        let revokedThrew = false;
        try { void revocable.proxy.doubled; } catch (e) { revokedThrew = e instanceof TypeError; }
        stack.dispose();

        return {
          wake,
          shared: get(),
          rolledBack,
          secret: box.reveal(),
          localDesc: localSym.description,
          sameGlobal: globalSym === Symbol.for("compact.test.global"),
          weakMapVal: weakMap.get(keyObj),
          weakSetHas: weakSet.has(keyObj),
          proxyBefore,
          revokedThrew,
          genValues: [firstGen, secondGen, gen.next().done],
          dynamicResult: dynamicFn(6, 7),
          disposed,
          bytes: [...bytes],
          errInfo: [err instanceof TypeError, err.cause instanceof RangeError, err.cause.message],
        };
      `
    );
    expect(await paused.resume()).toEqual({
      wake: 1,
      shared: 17,
      rolledBack: 'rolled-back:17',
      secret: 'classified',
      localDesc: 'local',
      sameGlobal: true,
      weakMapVal: 'attached',
      weakSetHas: true,
      proxyBefore: 6,
      revokedThrew: true,
      genValues: [7, 8, true],
      dynamicResult: 42,
      disposed: ['cleaned'],
      bytes: [1, 2, 3, 4],
      errInfo: [true, true, 'inner'],
    });
  });
});
