import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { createContext, pinTemporalNow } from './index.js';

const seed = 'entropy seed';
const fixedTimestamp = 1234567890000;

describe('createContext', () => {
  it('should have a deterministic `Math.random()` function', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    expect(vm.runInContext('Math.random()', context)).toEqual(
      0.45558666071890863
    );
    expect(vm.runInContext('Math.random()', context)).toEqual(
      0.17985294630429577
    );
    expect(vm.runInContext('Math.random()', context)).toEqual(
      0.37680233072529035
    );
  });

  it('should have deterministic `Date.now()`', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    expect(vm.runInContext('Date.now()', context)).toEqual(fixedTimestamp);
    expect(vm.runInContext('Date.now()', context)).toEqual(fixedTimestamp);
  });

  it('should have deterministic `Date` constructor when called without arguments', () => {
    const fixedTimestamp = 1234567890000;
    const { context } = createContext({ seed, fixedTimestamp });

    const result1 = vm.runInContext('new Date().getTime()', context);
    const result2 = vm.runInContext('new Date().getTime()', context);

    expect(result1).toEqual(fixedTimestamp);
    expect(result2).toEqual(fixedTimestamp);
  });

  it('should preserve `Date` constructor behavior with arguments', () => {
    const { context } = createContext({ seed, fixedTimestamp });
    const specificTime = 946684800000; // Y2K

    const result = vm.runInContext(
      `new Date(${specificTime}).getTime()`,
      context
    );
    expect(result).toEqual(specificTime);
  });

  it('should support subclassing `Date`', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result = vm.runInContext(
      `
      class Sub extends Date {
        constructor(...args) {
          super(...args);
          this.tag = 'sub';
        }
        label() {
          return 'sub';
        }
      }
      const sub = new Sub(2026, 6, 29);
      const defaulted = new Sub();
      ({
        isSub: sub instanceof Sub,
        isDate: sub instanceof Date,
        keepsMethods: sub.label(),
        keepsFields: sub.tag,
        argsForwarded: sub.getTime() === new Date(2026, 6, 29).getTime(),
        defaultedIsFixed: defaulted.getTime(),
      })
      `,
      context
    );

    expect(result.isSub).toBe(true);
    expect(result.isDate).toBe(true);
    expect(result.keepsMethods).toBe('sub');
    expect(result.keepsFields).toBe('sub');
    expect(result.argsForwarded).toBe(true);
    expect(result.defaultedIsFixed).toEqual(fixedTimestamp);
  });

  it('should keep `Date()` callable without `new`, returning the fixed time string', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result = vm.runInContext('Date()', context);

    expect(result).toBeTypeOf('string');
    expect(result).toEqual(vm.runInContext('new Date().toString()', context));
    // Per spec, `Date()` as a function ignores its arguments
    expect(vm.runInContext('Date(2000, 0, 1)', context)).toEqual(result);
  });

  it('should preserve `Date` static methods', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    expect(
      vm.runInContext("Date.parse('2000-01-01T00:00:00.000Z')", context)
    ).toEqual(946684800000);
    expect(vm.runInContext('Date.UTC(2000, 0, 1)', context)).toEqual(
      946684800000
    );
  });

  it('should have deterministic `crypto.getRandomValues()`', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result1 = vm.runInContext(
      'crypto.getRandomValues(new Uint8Array(4))',
      context
    );
    const result2 = vm.runInContext(
      'crypto.getRandomValues(new Uint8Array(4))',
      context
    );

    // Results should be arrays with same seed-based values
    expect(Array.from(result1 as Uint8Array)).toEqual([116, 46, 96, 94]);
    expect(Array.from(result2 as Uint8Array)).toEqual([95, 100, 80, 41]);
  });

  it('should have deterministic `crypto.randomUUID()`', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const uuid1 = vm.runInContext('crypto.randomUUID()', context);
    const uuid2 = vm.runInContext('crypto.randomUUID()', context);

    expect(uuid1).toBeTypeOf('string');
    expect(uuid2).toBeTypeOf('string');
    expect(uuid1).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(uuid2).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(uuid1).not.toEqual(uuid2); // Should be different UUIDs
  });

  it('should maintain consistency across different context instances with same seed', () => {
    const { context: context1 } = createContext({
      seed,
      fixedTimestamp: 1000000000000,
    });
    const { context: context2 } = createContext({
      seed,
      fixedTimestamp: 1000000000000,
    });

    expect(vm.runInContext('Math.random()', context1)).toEqual(
      vm.runInContext('Math.random()', context2)
    );
    expect(vm.runInContext('Date.now()', context1)).toEqual(
      vm.runInContext('Date.now()', context2)
    );
  });

  it('should return workflow function that can be invoked', async () => {
    async function workflow(w: string) {
      return `hello,${w},${Math.random()},${Date.now()},${crypto.randomUUID()}`;
    }
    const { context } = createContext({ seed, fixedTimestamp });
    const workflowFn = vm.runInContext(`${workflow};workflow`, context);
    expect(workflowFn).toBeTypeOf('function');
    expect(workflowFn).toBeInstanceOf(vm.runInContext('Function', context));
    expect(await workflowFn('world')).toEqual(
      'hello,world,0.45558666071890863,1234567890000,26556528-6a20-4017-bbc9-a891206c6f69'
    );
  });

  it('uses an ordinary global object, not a contextified host object', () => {
    const { context, globalThis: g } = createContext({ seed, fixedTimestamp });

    // Under `vm.constants.DONT_CONTEXTIFY` the context object is the VM's own
    // `globalThis`, so global reads skip Node's named-property interceptor.
    expect(g).toBe(context);
    expect(vm.isContext(context)).toBe(true);
  });

  it('shares top-level declarations of a classic script with the host', () => {
    const { context, globalThis: g } = createContext({ seed, fixedTimestamp });
    (g as any).hostValue = 41;

    vm.runInContext(
      'var bundleVar = hostValue + 1; function bundleFn() { return bundleVar; } globalThis.__private_registry = { bundleFn };',
      context
    );

    expect((g as any).bundleVar).toBe(42);
    expect((g as any).bundleFn()).toBe(42);
    expect((g as any).__private_registry.bundleFn).toBe((g as any).bundleFn);
    expect(vm.runInContext('typeof exports + typeof module', context)).toBe(
      'objectobject'
    );
  });

  it('should allow setting a Symbol on the globalThis object', async () => {
    const { context } = createContext({ seed, fixedTimestamp });
    const symbol = Symbol('foo');

    // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
    context[symbol] = 'bar';

    // Find the symbol with description 'foo' (not the first one, since STABLE_ULID is also set)
    const fooValue = vm.runInContext(
      `const s = Object.getOwnPropertySymbols(globalThis).find(sym => sym.description === 'foo'); globalThis[s]`,
      context
    );
    expect(fooValue).toEqual('bar');
  });

  it('should allow setting a Symbol.for on the globalThis object', async () => {
    const { context } = createContext({ seed, fixedTimestamp });
    const symbol = Symbol.for('foo');

    // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
    context[symbol] = 'bar';

    const fooValue = vm.runInContext(`globalThis[Symbol.for('foo')]`, context);
    expect(fooValue).toEqual('bar');
  });

  it('should have functional `crypto.subtle.digest()`', async () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const promise = vm.runInContext(
      'crypto.subtle.digest("SHA-256", new TextEncoder().encode("hello"))',
      context
    );
    const result = await promise;
    expect(Buffer.from(result).toString('hex')).toEqual(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
    );
  });

  it('should throw an error for `crypto.subtle.generateKey()`', async () => {
    let err: Error | undefined;
    const { context } = createContext({ seed, fixedTimestamp });

    try {
      vm.runInContext(
        'crypto.subtle.generateKey({name: "RSA-OAEP",modulusLength: 4096,publicExponent: new Uint8Array([1, 0, 1]),hash: "SHA-256",},true,["encrypt", "decrypt"],)',
        context
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain('crypto.subtle.generateKey()');
    expect(err?.message).toContain('not available inside a workflow function');
  });

  it('throws for the remaining async `crypto.subtle` methods', () => {
    // These would settle on host threadpool timing (breaking the quiescence
    // invariant a retained VM relies on), so they must stay unreachable.
    const { context } = createContext({ seed, fixedTimestamp });
    for (const call of [
      'crypto.subtle.importKey("raw", new Uint8Array(16), { name: "AES-GCM" }, false, ["encrypt"])',
      'crypto.subtle.encrypt({ name: "AES-GCM" }, {}, new Uint8Array(4))',
      'crypto.subtle.sign("HMAC", {}, new Uint8Array(4))',
      'crypto.subtle.deriveBits({ name: "PBKDF2" }, {}, 128)',
    ]) {
      expect(() => vm.runInContext(call, context)).toThrow(
        /not available inside a workflow function/
      );
    }
  });

  it('should call `onWorkflowError` when a workflow error occurs', async () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const createUseStep =
      (ctx: { onWorkflowError: (err: Error) => void }) => () => () =>
        new Promise(() => {
          setTimeout(() => {
            ctx.onWorkflowError(new Error('workflow error'));
          }, 100);
        });

    let workflowErrorResolve: (err: Error) => void;
    const workflowErrorDeferred = new Promise<Error>((resolve) => {
      workflowErrorResolve = resolve;
    });

    function onWorkflowError(err: Error) {
      workflowErrorResolve?.(err);
    }

    context.useStep = createUseStep({
      onWorkflowError,
    });

    const workflowFn = await vm.runInContext(
      `
      const add = useStep('add');

      async function workflow() {
        await add(1, 2);
        return 'should not be returned';
      }

      workflow;
    `,
      context
    );
    expect(workflowFn).toBeTypeOf('function');

    const result = await Promise.race([workflowFn(), workflowErrorDeferred]);
    expect(result.message).toEqual('workflow error');
  });

  it('should allow updating the fixed timestamp', async () => {
    const { context, updateTimestamp } = createContext({
      seed,
      fixedTimestamp,
    });
    expect(vm.runInContext('Date.now()', context)).toEqual(fixedTimestamp);
    updateTimestamp(1234567890009);
    expect(vm.runInContext('Date.now()', context)).toEqual(1234567890009);
  });

  it('should have functional `btoa()` for base64 encoding', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result = vm.runInContext('btoa("hello world")', context);
    expect(result).toEqual('aGVsbG8gd29ybGQ=');
  });

  it('should have functional `atob()` for base64 decoding', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result = vm.runInContext('atob("aGVsbG8gd29ybGQ=")', context);
    expect(result).toEqual('hello world');
  });

  it('should allow creating basic auth headers using btoa', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    // Simulate creating a basic auth header (common use case)
    const result = vm.runInContext('btoa("api_key:api_secret")', context);
    expect(result).toEqual('YXBpX2tleTphcGlfc2VjcmV0');

    // Verify it can be decoded back
    const decoded = vm.runInContext(`atob("${result}")`, context);
    expect(decoded).toEqual('api_key:api_secret');
  });

  it('should not expose Buffer in the VM context', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result = vm.runInContext('typeof Buffer', context);
    expect(result).toBe('undefined');
  });
});

describe('host-timed async', () => {
  it('does not expose any API that settles on host timing', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    expect(vm.runInContext('typeof Atomics.waitAsync', context)).toBe(
      'undefined'
    );
    expect(vm.runInContext('typeof WebAssembly.compile', context)).toBe(
      'undefined'
    );
    expect(vm.runInContext('typeof WebAssembly.instantiate', context)).toBe(
      'undefined'
    );
    expect(
      vm.runInContext('typeof WebAssembly.compileStreaming', context)
    ).toBe('undefined');
    expect(
      vm.runInContext('typeof WebAssembly.instantiateStreaming', context)
    ).toBe('undefined');
    // Deterministic synchronous WebAssembly stays available.
    expect(vm.runInContext('typeof WebAssembly.Module', context)).toBe(
      'function'
    );
  });

  it('does not expose WeakRef or FinalizationRegistry', () => {
    const { context } = createContext({ seed, fixedTimestamp });

    expect(vm.runInContext('typeof WeakRef', context)).toBe('undefined');
    expect(vm.runInContext('typeof FinalizationRegistry', context)).toBe(
      'undefined'
    );
    // WeakMap/WeakSet do not expose GC state and stay available.
    expect(vm.runInContext('typeof WeakMap', context)).toBe('function');
    expect(vm.runInContext('typeof WeakSet', context)).toBe('function');
  });
});

describe('crypto.subtle.digest', () => {
  it.each([
    'SHA-1',
    'SHA-256',
    'SHA-384',
    'SHA-512',
  ])('matches WebCrypto for %s', async (algorithm) => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result = await vm.runInContext(
      `crypto.subtle.digest(${JSON.stringify(algorithm)}, new Uint8Array([1,2,3,4,5,255,0,128]))`,
      context
    );
    const expected = await globalThis.crypto.subtle.digest(
      algorithm,
      new Uint8Array([1, 2, 3, 4, 5, 255, 0, 128])
    );
    expect(result).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(result)).toEqual(new Uint8Array(expected));
  });

  it('accepts the { name } algorithm form and ArrayBuffer input', async () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result = await vm.runInContext(
      'crypto.subtle.digest({ name: "sha-256" }, new ArrayBuffer(4))',
      context
    );
    const expected = await globalThis.crypto.subtle.digest(
      'SHA-256',
      new ArrayBuffer(4)
    );
    expect(new Uint8Array(result)).toEqual(new Uint8Array(expected));
  });

  it('respects typed-array subviews', async () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result = await vm.runInContext(
      'const bytes = new Uint8Array([9, 1, 2, 9]); crypto.subtle.digest("SHA-256", bytes.subarray(1, 3))',
      context
    );
    const expected = await globalThis.crypto.subtle.digest(
      'SHA-256',
      new Uint8Array([1, 2])
    );
    expect(new Uint8Array(result)).toEqual(new Uint8Array(expected));
  });

  it('rejects unsupported algorithms like WebCrypto does', async () => {
    const { context } = createContext({ seed, fixedTimestamp });

    await expect(
      vm.runInContext('crypto.subtle.digest("MD5", new Uint8Array(1))', context)
    ).rejects.toMatchObject({ name: 'NotSupportedError' });
  });

  it.each([
    ['a number', '2000000000'],
    ['a plain object', '({})'],
    ['a string', '"data"'],
    ['null', 'null'],
  ])('rejects %s with TypeError', async (_label, expression) => {
    const { context } = createContext({ seed, fixedTimestamp });

    await expect(
      vm.runInContext(`crypto.subtle.digest("SHA-256", ${expression})`, context)
    ).rejects.toThrow(TypeError);
  });

  it('rejects SharedArrayBuffer-backed views like WebCrypto does', async () => {
    const { context } = createContext({ seed, fixedTimestamp });

    await expect(
      vm.runInContext(
        'crypto.subtle.digest("SHA-256", new Uint8Array(new SharedArrayBuffer(4)))',
        context
      )
    ).rejects.toThrow(TypeError);
  });

  it('reads view ranges from internal slots, ignoring shadowed properties', async () => {
    const { context } = createContext({ seed, fixedTimestamp });

    const result = await vm.runInContext(
      `(() => {
        const view = new Uint8Array([1, 2, 3, 4]);
        Object.defineProperty(view, "byteLength", { value: 0 });
        Object.defineProperty(view, "byteOffset", { value: 2 });
        return crypto.subtle.digest("SHA-256", view);
      })()`,
      context
    );
    const expected = await globalThis.crypto.subtle.digest(
      'SHA-256',
      new Uint8Array([1, 2, 3, 4])
    );
    expect(new Uint8Array(result)).toEqual(new Uint8Array(expected));
  });
});

describe('Temporal.Now', () => {
  /** A `Temporal.Now` shaped like the draft behind Node 24's flag. */
  function fakeTemporal(clock: () => number) {
    const zone = { id: 'Europe/Berlin' };
    const instant = (ms: number) => ({
      ms,
      toZonedDateTimeISO: (timeZone: unknown) => ({
        ms,
        timeZone,
        toPlainDateTime: () => ({ kind: 'PlainDateTime', ms, timeZone }),
        toPlainDate: () => ({ kind: 'PlainDate', ms, timeZone }),
        toPlainTime: () => ({ kind: 'PlainTime', ms, timeZone }),
      }),
    });
    const Now = {
      timeZone: () => zone,
      instant: () => instant(clock()),
      plainDateTime: () => clock(),
      plainDateISO: () => clock(),
      notAFunction: 42,
    };
    return {
      zone,
      g: {
        Temporal: { Instant: { fromEpochMilliseconds: instant }, Now },
      } as unknown as typeof globalThis,
      Now: Now as Record<string, any>,
    };
  }

  it('derives every clock-reading function from the given clock', () => {
    let logical = fixedTimestamp;
    const { g, Now, zone } = fakeTemporal(() => Date.now());
    pinTemporalNow(g, () => logical);

    expect(Now.instant().ms).toBe(fixedTimestamp);
    expect(Now.plainDateISO()).toEqual({
      kind: 'PlainDate',
      ms: fixedTimestamp,
      timeZone: zone,
    });
    expect(Now.plainDateISO('UTC').timeZone).toBe('UTC');
    logical += 1000;
    expect(Now.instant().ms).toBe(fixedTimestamp + 1000);
    // The time zone reads no clock and is left alone.
    expect(Now.timeZone()).toBe(zone);
    expect(Now.notAFunction).toBe(42);
  });

  it('throws for a clock-reading function it does not recognize', () => {
    const { g, Now } = fakeTemporal(() => Date.now());
    pinTemporalNow(g, () => fixedTimestamp);

    expect(() => Now.plainDateTime()).toThrow(
      '`Temporal.Now.plainDateTime()` is not available inside a workflow function.'
    );
    expect(Now.plainDateTime.name).toBe('plainDateTime');
    expect(Object.getOwnPropertyDescriptor(Now, 'plainDateTime')).toMatchObject(
      { writable: true, enumerable: false, configurable: true }
    );
  });

  it('does nothing in a realm without Temporal', () => {
    const g = {} as typeof globalThis;
    expect(() => pinTemporalNow(g, () => fixedTimestamp)).not.toThrow();
  });

  // Native Temporal ships in Node 26, and in older Node behind
  // --harmony-temporal.
  const nativeTemporal =
    vm.runInContext('typeof Temporal', vm.createContext()) === 'object';

  describe.runIf(nativeTemporal)('native', () => {
    it('reads the logical clock and follows timestamp updates', () => {
      const { context, updateTimestamp } = createContext({
        seed,
        fixedTimestamp,
      });

      expect(
        vm.runInContext('Temporal.Now.instant().epochMilliseconds', context)
      ).toBe(fixedTimestamp);
      expect(
        vm.runInContext(
          'Temporal.Now.zonedDateTimeISO("UTC").toString()',
          context
        )
      ).toBe('2009-02-13T23:31:30+00:00[UTC]');
      expect(
        vm.runInContext('Temporal.Now.plainDateISO("UTC").toString()', context)
      ).toBe('2009-02-13');
      expect(
        vm.runInContext(
          'Temporal.Now.plainDateTimeISO("UTC").toString()',
          context
        )
      ).toBe('2009-02-13T23:31:30');
      expect(
        vm.runInContext('Temporal.Now.plainTimeISO("UTC").toString()', context)
      ).toBe('23:31:30');

      updateTimestamp(fixedTimestamp + 60_000);
      expect(
        vm.runInContext('Temporal.Now.instant().epochMilliseconds', context)
      ).toBe(fixedTimestamp + 60_000);
    });

    it('defaults to the time zone Date uses for local time', () => {
      const { context } = createContext({ seed, fixedTimestamp });
      expect(
        vm.runInContext(
          'Temporal.Now.zonedDateTimeISO().offsetNanoseconds / 6e10 === -new Date().getTimezoneOffset()',
          context
        )
      ).toBe(true);
    });

    it('returns values of the context realm and leaves the host Temporal alone', () => {
      const { context } = createContext({ seed, fixedTimestamp });
      expect(
        vm.runInContext(
          'Temporal.Now.instant() instanceof Temporal.Instant',
          context
        )
      ).toBe(true);
      expect(
        vm.runInContext('Object.prototype.toString.call(Temporal.Now)', context)
      ).toBe('[object Temporal.Now]');
      const host = vm.runInContext('globalThis', vm.createContext());
      expect(
        Math.abs(host.Temporal.Now.instant().epochMilliseconds - Date.now())
      ).toBeLessThan(60_000);
      expect(vm.runInContext('Temporal.Now', context)).not.toBe(Temporal.Now);
    });

    it('pins every clock-reading function the engine ships', () => {
      const { context } = createContext({ seed, fixedTimestamp });
      // Every value a pinned function returns, read at the logical time.
      const leaks = vm.runInContext(
        `const zoned = Temporal.Instant.fromEpochMilliseconds(${fixedTimestamp}).toZonedDateTimeISO('UTC');
        const expected = new Set([
          zoned.toInstant(), zoned, zoned.toPlainDateTime(), zoned.toPlainDate(), zoned.toPlainTime(),
        ].map(String));
        Object.getOwnPropertyNames(Temporal.Now)
          .filter((n) => n !== 'timeZoneId' && n !== 'timeZone')
          .filter((n) => {
            let value;
            try { value = Temporal.Now[n]('UTC'); } catch { return false; }
            return !expected.has(String(value));
          })`,
        context
      );
      expect(leaks).toEqual([]);
    });

    it('allows the host Temporal clock to advance independently', async () => {
      const timers = await import('node:timers/promises');

      const { context } = createContext({
        seed,
        fixedTimestamp,
      });

      const before = Temporal.Now.instant().epochMilliseconds;

      await timers.setTimeout(50);

      const after = Temporal.Now.instant().epochMilliseconds;

      expect(after).toBeGreaterThan(before);

      expect(
        vm.runInContext('Temporal.Now.instant().epochMilliseconds', context)
      ).toBe(fixedTimestamp);
    });
  });
});
