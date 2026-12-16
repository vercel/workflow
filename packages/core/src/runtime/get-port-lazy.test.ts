import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWorkflowHealthEndpoint,
  setWorkflowBasePath,
} from '@workflow/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPortLazy,
  NO_PORT_TTL_MS,
  resetPortCacheForTesting,
  setPortResolverForTesting,
  UNCONFIRMED_PORT_MAX_TTL_MS,
  UNCONFIRMED_PORT_TTL_MS,
} from './get-port-lazy.js';

describe('getPortLazy port caching', () => {
  beforeEach(() => {
    vi.stubEnv('PORT', '');
  });

  afterEach(() => {
    vi.useRealTimers();
    resetPortCacheForTesting();
    vi.unstubAllEnvs();
  });

  it('resolves the port once and reuses it on subsequent calls', async () => {
    let calls = 0;
    setPortResolverForTesting(async () => {
      calls++;
      return 3000;
    });

    expect(await getPortLazy()).toBe(3000);
    expect(await getPortLazy()).toBe(3000);
    expect(await getPortLazy()).toBe(3000);

    // The expensive OS query (e.g. spawning `lsof`) runs only once.
    expect(calls).toBe(1);
  });

  it('dedupes concurrent first calls into a single resolution', async () => {
    let calls = 0;
    setPortResolverForTesting(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return 4000;
    });

    const results = await Promise.all([
      getPortLazy(),
      getPortLazy(),
      getPortLazy(),
    ]);

    expect(results).toEqual([4000, 4000, 4000]);
    expect(calls).toBe(1);
  });

  it('reuses a "no port" answer for NO_PORT_TTL_MS, then retries and pins the first concrete port', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let calls = 0;
    setPortResolverForTesting(async () => {
      calls++;
      // Server not listening on the first query, then it comes up.
      return calls < 2 ? undefined : 5000;
    });

    expect(await getPortLazy()).toBeUndefined();
    // Within the TTL the answer is reused: no second OS query.
    vi.advanceTimersByTime(NO_PORT_TTL_MS - 1);
    expect(await getPortLazy()).toBeUndefined();
    expect(calls).toBe(1);

    // Once it expires, discovery runs again and pins the port.
    vi.advanceTimersByTime(1);
    expect(await getPortLazy()).toBe(5000);
    vi.advanceTimersByTime(60_000);
    expect(await getPortLazy()).toBe(5000);
    expect(calls).toBe(2);
  });

  it('keeps retrying after the TTL while no port is found', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let calls = 0;
    setPortResolverForTesting(async () => {
      calls++;
      return undefined;
    });

    for (let i = 0; i < 3; i++) {
      expect(await getPortLazy()).toBeUndefined();
      expect(await getPortLazy()).toBeUndefined();
      vi.advanceTimersByTime(NO_PORT_TTL_MS);
    }
    expect(calls).toBe(3);
  });

  it('pins a port that answered the health probe', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let calls = 0;
    setPortResolverForTesting(async () => {
      calls++;
      return { port: 4200, confirmed: true };
    });

    expect(await getPortLazy()).toBe(4200);
    vi.advanceTimersByTime(UNCONFIRMED_PORT_TTL_MS * 10);
    expect(await getPortLazy()).toBe(4200);
    expect(calls).toBe(1);
  });

  it('does not pin an unconfirmed port: reuses it for its TTL, then rediscovers in the background and pins the confirmed one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const devtoolsPort = 4300;
    const appPort = 4301;
    const answers = [
      { port: devtoolsPort, confirmed: false },
      { port: appPort, confirmed: true },
    ];
    let calls = 0;
    let release: () => void = () => {};
    setPortResolverForTesting(async () => {
      const answer = answers[calls++];
      if (calls > 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return answer;
    });

    expect(await getPortLazy()).toBe(devtoolsPort);
    vi.advanceTimersByTime(UNCONFIRMED_PORT_TTL_MS - 1);
    expect(await getPortLazy()).toBe(devtoolsPort);
    expect(calls).toBe(1);

    // Past the TTL the call that starts rediscovery does not wait for it, and
    // neither do calls while it runs.
    vi.advanceTimersByTime(1);
    expect(await getPortLazy()).toBe(devtoolsPort);
    expect(await getPortLazy()).toBe(devtoolsPort);
    expect(calls).toBe(2);

    release();
    await vi.waitFor(async () => expect(await getPortLazy()).toBe(appPort));
    vi.advanceTimersByTime(UNCONFIRMED_PORT_TTL_MS * 10);
    expect(await getPortLazy()).toBe(appPort);
    expect(calls).toBe(2);
  });

  it('drops an unconfirmed port once rediscovery finds no port', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const answers = [{ port: 4400, confirmed: false }, undefined];
    let calls = 0;
    setPortResolverForTesting(async () => answers[calls++]);

    expect(await getPortLazy()).toBe(4400);
    vi.advanceTimersByTime(UNCONFIRMED_PORT_TTL_MS);
    // Starts the background rediscovery and answers with the old port.
    expect(await getPortLazy()).toBe(4400);
    await vi.waitFor(async () => expect(await getPortLazy()).toBeUndefined());
    expect(calls).toBe(2);
  });

  /**
   * Lets a background rediscovery settle. Only `Date` is faked in these
   * tests, so a macrotask still runs the resolver's pending `.then`.
   */
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  /**
   * Checks that the unconfirmed port is reused for exactly `ttlMs`: no lookup
   * just before it expires, and one background lookup once it has.
   */
  async function expectUnconfirmedReusedFor(
    ttlMs: number,
    port: number,
    calls: () => number
  ) {
    const before = calls();
    vi.advanceTimersByTime(ttlMs - 1);
    expect(await getPortLazy()).toBe(port);
    expect(calls()).toBe(before);
    vi.advanceTimersByTime(1);
    expect(await getPortLazy()).toBe(port);
    expect(calls()).toBe(before + 1);
    await settle();
  }

  it('backs off rediscovery of a port that never confirms, doubling its TTL up to the cap', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const port = 4500;
    let calls = 0;
    setPortResolverForTesting(async () => {
      calls++;
      return { port, confirmed: false };
    });

    expect(await getPortLazy()).toBe(port);
    expect(calls).toBe(1);

    let ttlMs = UNCONFIRMED_PORT_TTL_MS;
    let rounds = 0;
    while (ttlMs < UNCONFIRMED_PORT_MAX_TTL_MS) {
      await expectUnconfirmedReusedFor(ttlMs, port, () => calls);
      ttlMs = Math.min(ttlMs * 2, UNCONFIRMED_PORT_MAX_TTL_MS);
      rounds++;
    }
    expect(rounds).toBeGreaterThan(0);
    // Once at the cap, it stays there.
    await expectUnconfirmedReusedFor(
      UNCONFIRMED_PORT_MAX_TTL_MS,
      port,
      () => calls
    );
    await expectUnconfirmedReusedFor(
      UNCONFIRMED_PORT_MAX_TTL_MS,
      port,
      () => calls
    );
  });

  it('resets the unconfirmed TTL when rediscovery returns a different port', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = 4600;
    const second = 4601;
    // Two identical answers grow the TTL, then the port changes.
    const answers = [first, first, first, second].map((port) => ({
      port,
      confirmed: false,
    }));
    let calls = 0;
    setPortResolverForTesting(async () => answers[calls++]);

    expect(await getPortLazy()).toBe(first);
    await expectUnconfirmedReusedFor(
      UNCONFIRMED_PORT_TTL_MS,
      first,
      () => calls
    );
    const grownTtlMs = Math.min(
      UNCONFIRMED_PORT_TTL_MS * 2,
      UNCONFIRMED_PORT_MAX_TTL_MS
    );
    await expectUnconfirmedReusedFor(grownTtlMs, first, () => calls);
    // The lookup past the grown TTL returns the second port.
    vi.advanceTimersByTime(
      Math.min(grownTtlMs * 2, UNCONFIRMED_PORT_MAX_TTL_MS)
    );
    expect(await getPortLazy()).toBe(first);
    await settle();
    expect(calls).toBe(answers.length);
    expect(await getPortLazy()).toBe(second);

    // A new answer starts again from the base TTL.
    vi.advanceTimersByTime(UNCONFIRMED_PORT_TTL_MS - 1);
    expect(await getPortLazy()).toBe(second);
    expect(calls).toBe(answers.length);
    vi.advanceTimersByTime(1);
    await getPortLazy();
    expect(calls).toBe(answers.length + 1);
  });

  it('pins a port that confirms after unconfirmed answers backed off', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const devtoolsPort = 4700;
    const appPort = 4701;
    const answers = [
      { port: devtoolsPort, confirmed: false },
      { port: devtoolsPort, confirmed: false },
      { port: appPort, confirmed: true },
    ];
    let calls = 0;
    setPortResolverForTesting(async () => answers[calls++]);

    expect(await getPortLazy()).toBe(devtoolsPort);
    await expectUnconfirmedReusedFor(
      UNCONFIRMED_PORT_TTL_MS,
      devtoolsPort,
      () => calls
    );
    vi.advanceTimersByTime(UNCONFIRMED_PORT_MAX_TTL_MS);
    expect(await getPortLazy()).toBe(devtoolsPort);
    await settle();
    expect(await getPortLazy()).toBe(appPort);
    vi.advanceTimersByTime(UNCONFIRMED_PORT_MAX_TTL_MS * 10);
    expect(await getPortLazy()).toBe(appPort);
    expect(calls).toBe(answers.length);
  });

  it('prefers PORT over a cached "no port" answer', async () => {
    setPortResolverForTesting(async () => undefined);

    expect(await getPortLazy()).toBeUndefined();
    vi.stubEnv('PORT', '4100');
    expect(await getPortLazy()).toBe(4100);
  });
});

// Node reads `NODE_PATH` once at startup into its global lookup paths.
// Package-manager bins (pnpm, npx) set it to a store directory that contains
// every workspace package, which would make `@workflow/utils` resolvable from
// anywhere and hide the strict-layout behavior under test.
const reinitModulePaths = () =>
  (Module as unknown as { _initPaths: () => void })._initPaths();

describe('getPortLazy resolution', () => {
  let root: string;

  beforeEach(() => {
    vi.stubEnv('PORT', '');
    vi.stubEnv('NODE_PATH', '');
    reinitModulePaths();
    resetPortCacheForTesting();
    root = mkdtempSync(join(tmpdir(), 'wf-get-port-'));
  });

  afterEach(() => {
    resetPortCacheForTesting();
    setWorkflowBasePath(undefined);
    vi.unstubAllEnvs();
    reinitModulePaths();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Lays out a pnpm-style strict tree: the app links `workflow` from a store
   * directory, and `@workflow/utils` is only reachable from that store entry,
   * never from the app root.
   */
  function createStrictLayout(
    detectedPort: number,
    getPortSource = `exports.getPort = async () => ${detectedPort};`
  ): string {
    const app = join(root, 'app');
    const store = join(root, 'store');
    const workflowPkg = join(store, 'node_modules', 'workflow');
    const utilsPkg = join(store, 'node_modules', '@workflow', 'utils');
    mkdirSync(join(app, 'node_modules'), { recursive: true });
    mkdirSync(workflowPkg, { recursive: true });
    mkdirSync(utilsPkg, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{"name":"app"}');
    writeFileSync(
      join(workflowPkg, 'package.json'),
      '{"name":"workflow","main":"index.js"}'
    );
    writeFileSync(join(workflowPkg, 'index.js'), '');
    writeFileSync(
      join(utilsPkg, 'package.json'),
      JSON.stringify({
        name: '@workflow/utils',
        exports: { './get-port': './get-port.cjs' },
      })
    );
    writeFileSync(join(utilsPkg, 'get-port.cjs'), getPortSource);
    symlinkSync(
      workflowPkg,
      join(app, 'node_modules', 'workflow'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    return app;
  }

  it('finds @workflow/utils through the workflow package when the app does not depend on it', async () => {
    const detectedPort = 4561;
    vi.spyOn(process, 'cwd').mockReturnValue(createStrictLayout(detectedPort));

    expect(await getPortLazy()).toBe(detectedPort);
  });

  it('probes with detectWorkflowPort, including a single port, at the app base path', async () => {
    const detectedPort = 4565;
    const calls = join(root, 'calls.json');
    vi.spyOn(process, 'cwd').mockReturnValue(
      createStrictLayout(
        detectedPort,
        `exports.detectWorkflowPort = async (options) => {
          require('node:fs').writeFileSync(${JSON.stringify(calls)}, JSON.stringify(options));
          return { port: ${detectedPort}, confirmed: true };
        };
        exports.getPort = async () => 1;`
      )
    );
    setWorkflowBasePath('/base');

    expect(await getPortLazy()).toBe(detectedPort);
    const options = JSON.parse(readFileSync(calls, 'utf8'));
    expect(options).toEqual({
      endpoint: createWorkflowHealthEndpoint(),
      probeSinglePort: true,
    });
    expect(options.endpoint.startsWith('/base/')).toBe(true);
  });

  it('prefers the PORT environment variable over detection', async () => {
    const detectedPort = 4562;
    const envPort = 4563;
    vi.spyOn(process, 'cwd').mockReturnValue(createStrictLayout(detectedPort));
    vi.stubEnv('PORT', String(envPort));

    expect(await getPortLazy()).toBe(envPort);
  });

  it('ignores an invalid PORT value', async () => {
    const detectedPort = 4564;
    vi.spyOn(process, 'cwd').mockReturnValue(createStrictLayout(detectedPort));
    vi.stubEnv('PORT', 'not-a-port');

    expect(await getPortLazy()).toBe(detectedPort);
  });

  it('returns undefined and warns once when get-port cannot be resolved', async () => {
    const app = join(root, 'empty-app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{"name":"empty-app"}');
    vi.spyOn(process, 'cwd').mockReturnValue(app);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const warnings = () =>
      warn.mock.calls.filter((args) =>
        String(args[0]).includes('Could not detect the port')
      );

    expect(await getPortLazy()).toBeUndefined();
    expect(warnings()).toHaveLength(1);
    expect(String(warnings()[0][0])).toContain('PORT');

    // The failed loader is cached for the process, so it does not warn again.
    expect(await getPortLazy()).toBeUndefined();
    expect(warnings()).toHaveLength(1);
  });
});
