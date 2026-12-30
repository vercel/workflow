import * as fsPromises from 'node:fs/promises';
import { WORKFLOW_QUEUE_TRIGGER } from '@workflow/builders';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalBuilder, VercelBuilder } from './builders.js';
import nitroModule, {
  ALLOW_NON_VERCEL_PRESET_ENV,
  MIN_NITRO_V3_VERSION_FOR_VERCEL,
  WITH_FORWARDED_PROTO_SOURCE,
} from './index.js';
import { workflow as viteWorkflow } from './vite.js';

type StubOptions = {
  routing: boolean;
  majorVersion?: number;
  /** Omit `nitro.meta`, as Nitro releases that predate it do. */
  withoutMeta?: boolean;
  dev?: boolean;
  preset?: string;
  rootDir?: string;
  workspaceDir?: string;
  workflow?: { dirs?: string[]; runtime?: string };
  externals?: {
    external?: Array<string | RegExp | ((id: string) => boolean)>;
  };
  vercel?: Record<string, unknown>;
  moduleSideEffects?: string[];
};

function createNitroStub({
  routing,
  // Current Nitro v3 releases always set `meta.majorVersion`.
  majorVersion = routing ? 3 : undefined,
  withoutMeta = false,
  dev = false,
  preset = 'node-server',
  rootDir = '/tmp/project',
  workspaceDir = '/tmp/project',
  workflow = {},
  externals,
  vercel,
  moduleSideEffects,
}: StubOptions) {
  return {
    routing,
    meta: majorVersion != null && !withoutMeta ? { majorVersion } : undefined,
    options: {
      alias: {},
      buildDir: '/tmp/.nitro',
      dev,
      devHandlers: [],
      externals: externals ?? {},
      handlers: [],
      ...(moduleSideEffects ? { moduleSideEffects } : {}),
      preset,
      rootDir,
      typescript: {},
      vercel: vercel ?? {},
      virtual: {},
      workspaceDir,
      workflow,
    },
    hooks: {
      hook() {},
    },
  } as any;
}

describe('@workflow/nitro virtual handlers', () => {
  it('registers the combined flow + webhook virtual handlers for Nitro v2', async () => {
    const nitro = createNitroStub({ routing: false });

    await nitroModule.setup(nitro);

    const flowSource = nitro.options.virtual['#workflow/workflows.mjs'];
    expect(flowSource).toContain(
      'import "/tmp/.nitro/workflow/workflows.mjs";'
    );
    expect(flowSource).toContain(
      'import { POST } from "/tmp/.nitro/workflow/workflows.mjs";'
    );
    expect(flowSource).toContain('fromWebHandler');

    const webhookSource = nitro.options.virtual['#workflow/webhook.mjs'];
    expect(webhookSource).toContain(
      'import "/tmp/.nitro/workflow/webhook.mjs";'
    );
    expect(webhookSource).toContain('fromWebHandler');
  });

  it('registers the combined flow + webhook virtual handlers for Nitro v3', async () => {
    const nitro = createNitroStub({ routing: true });

    await nitroModule.setup(nitro);

    const flowSource = nitro.options.virtual['#workflow/workflows.mjs'];
    expect(flowSource).toContain(
      'import "/tmp/.nitro/workflow/workflows.mjs";'
    );
    expect(flowSource).toContain(
      'import { POST } from "/tmp/.nitro/workflow/workflows.mjs";'
    );
    // v3 handlers use the native web handler signature, not h3's
    // `fromWebHandler` adapter.
    expect(flowSource).not.toContain('fromWebHandler');

    const webhookSource = nitro.options.virtual['#workflow/webhook.mjs'];
    expect(webhookSource).toContain(
      'import "/tmp/.nitro/workflow/webhook.mjs";'
    );
    expect(webhookSource).not.toContain('fromWebHandler');
  });

  it('restores the forwarded https scheme in the webhook handler on Nitro v3 Vercel deploys only', async () => {
    const vercel = createNitroStub({ routing: true, preset: 'vercel' });
    await nitroModule.setup(vercel);
    expect(vercel.options.virtual['#workflow/webhook.mjs']).toContain(
      'POST(withForwardedProto(req))'
    );
    // The flow route is reached by the queue, not by webhook senders.
    expect(vercel.options.virtual['#workflow/workflows.mjs']).not.toContain(
      'withForwardedProto'
    );

    const local = createNitroStub({ routing: true });
    await nitroModule.setup(local);
    expect(local.options.virtual['#workflow/webhook.mjs']).not.toContain(
      'withForwardedProto'
    );
  });

  describe('withForwardedProto', () => {
    const withForwardedProto = new Function(
      `${WITH_FORWARDED_PROTO_SOURCE}; return withForwardedProto;`
    )() as (req: any) => any;

    // Shaped like srvx's NodeRequest: `url` reads through a `_url` accessor.
    class SrvxLikeRequest {
      #url: URL;
      headers: Headers;
      constructor(url: string, headers: Record<string, string>) {
        this.#url = new URL(url);
        this.headers = new Headers(headers);
      }
      get _url() {
        return this.#url;
      }
      set _url(url: URL) {
        this.#url = url;
      }
      get url() {
        return this._url.href;
      }
    }

    it('rewrites an http:// srvx request URL when Vercel forwarded https', () => {
      const req = new SrvxLikeRequest(
        'http://app.vercel.app/.well-known/workflow/v1/webhook/abc?x=1',
        { 'x-forwarded-proto': 'https' }
      );
      expect(withForwardedProto(req)).toBe(req);
      expect(req.url).toBe(
        'https://app.vercel.app/.well-known/workflow/v1/webhook/abc?x=1'
      );
    });

    it('leaves the request alone without a forwarded https scheme', () => {
      const req = new SrvxLikeRequest('http://localhost:3000/hook', {
        'x-forwarded-proto': 'http',
      });
      withForwardedProto(req);
      expect(req.url).toBe('http://localhost:3000/hook');
    });

    it('returns a native Request unchanged', () => {
      const req = new Request('http://app.vercel.app/hook', {
        headers: { 'x-forwarded-proto': 'https' },
      });
      expect(withForwardedProto(req)).toBe(req);
      expect(req.url).toBe('http://app.vercel.app/hook');
    });
  });

  it('preserves the side-effect import alongside POST so step registrations are not tree-shaken', async () => {
    // Regression: in Nuxt + Nitro production builds, importing only the
    // `POST` symbol could let the bundler drop top-level step
    // registrations from the workflows.mjs bundle, so the handler loaded
    // but step IDs were missing at runtime.
    const nitro = createNitroStub({ routing: true });

    await nitroModule.setup(nitro);

    for (const buildPath of ['workflows.mjs', 'webhook.mjs']) {
      const source = nitro.options.virtual[`#workflow/${buildPath}`];
      expect(source).toContain(`import "/tmp/.nitro/workflow/${buildPath}";`);
      expect(source).toContain(
        `import { POST } from "/tmp/.nitro/workflow/${buildPath}";`
      );
    }
  });
});

describe('@workflow/nitro builder lifecycle', () => {
  it('closes a development Nitro instance with its Vite plugin container', async () => {
    const nitro = createNitroStub({ routing: true, dev: true });
    nitro.close = vi.fn(async () => {});
    const plugin = viteWorkflow().find(
      (candidate) => candidate.name === 'workflow:nitro'
    ) as any;

    await plugin.nitro.setup(nitro);
    await plugin.buildEnd?.();

    expect(nitro.close).toHaveBeenCalledOnce();
  });

  it('disposes temporary build contexts after each build', async () => {
    const dispose = vi.fn(async () => {});
    const builder = new LocalBuilder(
      createNitroStub({ routing: true, dev: true })
    );
    Object.assign(builder, {
      getInputFiles: async () => [],
      createCombinedBundle: async () => ({
        manifest: {},
        stepsContext: { dispose },
        interimBundleCtx: { dispose },
      }),
      createWebhookBundle: async () => {},
      createManifest: async () => {},
    });

    await builder.build();

    expect(dispose).toHaveBeenCalledTimes(2);
  });

  /**
   * A LocalBuilder whose builds each take a few milliseconds and log when
   * they start and finish; `failNext` makes the next build that starts fail.
   */
  function recordingBuilder() {
    const builder = new LocalBuilder(
      createNitroStub({ routing: true, dev: true })
    );
    const log: string[] = [];
    let builds = 0;
    let failNext = false;
    Object.assign(builder, {
      getInputFiles: async () => {
        const id = ++builds;
        const fail = failNext;
        failNext = false;
        log.push(`start ${id}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        log.push(`end ${id}`);
        if (fail) throw new Error(`build ${id} failed`);
        return [];
      },
      createCombinedBundle: async () => ({ manifest: {} }),
      createWebhookBundle: async () => {},
      createManifest: async () => {},
    });
    return {
      builder,
      log,
      failNextBuild: () => {
        failNext = true;
      },
    };
  }

  it('coalesces the builds requested while one runs into one build after it', async () => {
    const { builder, log } = recordingBuilder();

    // A burst of dev reloads: the first starts a build, the rest arrive
    // while it runs.
    const burst = [
      builder.build(),
      builder.build(),
      builder.build(),
      builder.build(),
    ];
    await Promise.all(burst);

    // One build covers the rest of the burst, and it starts only after the
    // first finished, so it reads every change the burst was made for.
    expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);

    // A request made once that build started gets a build of its own.
    const running = builder.build();
    await vi.waitFor(() => expect(log).toContain('start 3'));
    await Promise.all([running, builder.build()]);
    expect(log.slice(4)).toEqual(['start 3', 'end 3', 'start 4', 'end 4']);
  });

  it('runs a queued build after a failed one, and reports each outcome to its callers', async () => {
    const { builder, log, failNextBuild } = recordingBuilder();

    failNextBuild();
    const failing = builder.build();
    const queued = builder.build();

    await expect(failing).rejects.toThrow('build 1 failed');
    await expect(queued).resolves.toBeUndefined();
    expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });
});

describe('@workflow/nitro transform boundaries', () => {
  it('does not re-transform generated Nitro build artifacts', async () => {
    const rollupBeforeHooks: Array<(nitro: any, config: any) => void> = [];
    const nitro = createNitroStub({ routing: true });
    nitro.hooks.hook = (
      name: string,
      hook: (nitro: any, config: any) => void
    ) => {
      if (name === 'rollup:before') rollupBeforeHooks.push(hook);
    };

    const plugins = viteWorkflow();
    const viteTransform = plugins.find(
      (plugin) => plugin.name === 'workflow:transform'
    ) as any;
    const viteNitro = plugins.find(
      (plugin) => plugin.name === 'workflow:nitro'
    ) as any;

    await viteNitro.nitro.setup(nitro);

    const config: { plugins: any[] } = { plugins: [] };
    for (const hook of rollupBeforeHooks) {
      hook(nitro, config);
    }
    const nitroTransform = config.plugins.find(
      (plugin: { name?: string }) => plugin.name === 'workflow:transform'
    );

    const code = `
      import { WORKFLOW_SERIALIZE, WORKFLOW_DESERIALIZE } from '@workflow/serde';
      export class Serializable {
        static [WORKFLOW_SERIALIZE](value) { return value; }
        static [WORKFLOW_DESERIALIZE]() { return new Serializable(); }
      }
    `;
    const generatedId = '/tmp/.nitro/vite/services/ssr/assets/index.js';
    const siblingId = '/tmp/.nitro-source/index.js';

    for (const transform of [viteTransform, nitroTransform]) {
      await expect(
        transform.transform.call({}, code, generatedId)
      ).resolves.toBeNull();
      await expect(
        transform.transform.call({}, code, siblingId)
      ).resolves.not.toBeNull();
    }
  });
});

describe('@workflow/nitro Vercel functionRules', () => {
  it('does not configure functionRules outside of Vercel deploys', async () => {
    const nitro = createNitroStub({ routing: true });

    await nitroModule.setup(nitro);

    expect(nitro.options.vercel?.functionRules ?? {}).toEqual({});
  });

  it('does not configure functionRules in dev mode, even when preset is vercel', async () => {
    const nitro = createNitroStub({
      routing: true,
      dev: true,
      preset: 'vercel',
    });

    await nitroModule.setup(nitro);

    expect(nitro.options.vercel?.functionRules ?? {}).toEqual({});
  });

  it('configures the flow function with queue triggers and max duration on Nitro v3 Vercel deploys', async () => {
    const nitro = createNitroStub({
      routing: true,
      preset: 'vercel',
    });

    await nitroModule.setup(nitro);

    const flowRule =
      nitro.options.vercel.functionRules['/.well-known/workflow/v1/flow'];
    expect(flowRule.maxDuration).toBe('max');
    expect(flowRule.experimentalTriggers).toEqual([WORKFLOW_QUEUE_TRIGGER]);
  });

  it('uses the handler route pattern (`:token`, not `**`) for the webhook functionRule', async () => {
    // Regression: keys in `functionRules` must match the route patterns
    // the handlers are registered with, otherwise nitro's vercel preset
    // creates a second `.func` directory next to the real one and shadows
    // the original route in `config.json`.
    const nitro = createNitroStub({
      routing: true,
      preset: 'vercel',
      workflow: { runtime: 'nodejs22.x' },
    });

    await nitroModule.setup(nitro);

    const rules = nitro.options.vercel.functionRules;
    expect(rules).toHaveProperty('/.well-known/workflow/v1/webhook/:token');
    expect(rules).not.toHaveProperty('/.well-known/workflow/v1/webhook/**');

    const handlerRoutes = nitro.options.handlers.map(
      (h: { route: string }) => h.route
    );
    for (const ruleKey of Object.keys(rules)) {
      // Manifest route is only registered when WORKFLOW_PUBLIC_MANIFEST=1,
      // so skip it — it's exercised in a separate test.
      if (ruleKey.endsWith('manifest.json')) continue;
      expect(handlerRoutes).toContain(ruleKey);
    }
  });

  it('propagates workflow.runtime to flow + webhook (and manifest when public) on Nitro v3 Vercel', async () => {
    const previous = process.env.WORKFLOW_PUBLIC_MANIFEST;
    process.env.WORKFLOW_PUBLIC_MANIFEST = '1';
    try {
      const nitro = createNitroStub({
        routing: true,
        preset: 'vercel',
        workflow: { runtime: 'nodejs22.x' },
      });

      await nitroModule.setup(nitro);

      const rules = nitro.options.vercel.functionRules;
      expect(rules['/.well-known/workflow/v1/flow'].runtime).toBe('nodejs22.x');
      expect(rules['/.well-known/workflow/v1/webhook/:token'].runtime).toBe(
        'nodejs22.x'
      );
      expect(rules['/.well-known/workflow/v1/manifest.json'].runtime).toBe(
        'nodejs22.x'
      );
    } finally {
      if (previous === undefined) delete process.env.WORKFLOW_PUBLIC_MANIFEST;
      else process.env.WORKFLOW_PUBLIC_MANIFEST = previous;
    }
  });

  it('omits the webhook + manifest functionRule entries when workflow.runtime is unset', async () => {
    // Without a runtime override there is nothing to attach to these
    // routes, so we shouldn't pollute functionRules — the catch-all
    // base function will serve them.
    const nitro = createNitroStub({
      routing: true,
      preset: 'vercel',
    });

    await nitroModule.setup(nitro);

    const rules = nitro.options.vercel.functionRules;
    expect(rules).not.toHaveProperty('/.well-known/workflow/v1/webhook/:token');
    expect(rules).not.toHaveProperty('/.well-known/workflow/v1/manifest.json');
  });

  it('lets workflow values win over user-provided values on touched fields, but preserves untouched fields like memory', async () => {
    const nitro = createNitroStub({
      routing: true,
      preset: 'vercel',
      vercel: {
        functionRules: {
          '/.well-known/workflow/v1/flow': {
            memory: 3008,
            maxDuration: 10,
            experimentalTriggers: [],
          },
        },
      },
    });

    await nitroModule.setup(nitro);

    const flowRule =
      nitro.options.vercel.functionRules['/.well-known/workflow/v1/flow'];
    // Untouched user field is preserved
    expect(flowRule.memory).toBe(3008);
    // Workflow-required fields win
    expect(flowRule.maxDuration).toBe('max');
    expect(flowRule.experimentalTriggers).toEqual([WORKFLOW_QUEUE_TRIGGER]);
  });

  it('routes Nitro v2 Vercel deploys through the legacy build-output builder, not functionRules', async () => {
    // On Nuxt 4.x (nitropack v2) we still ship via `.vercel/output/config.json`
    // routes, so we must NOT touch functionRules — and we must register a
    // `compiled` hook that runs the VercelBuilder.
    const compiledHooks: Array<() => void> = [];
    const nitro = createNitroStub({
      routing: false,
      majorVersion: 2,
      preset: 'vercel',
    });
    nitro.hooks.hook = (name: string, fn: () => void) => {
      if (name === 'compiled') compiledHooks.push(fn);
    };

    await nitroModule.setup(nitro);

    expect(nitro.options.vercel?.functionRules ?? {}).toEqual({});
    expect(compiledHooks.length).toBe(1);
  });
});

describe('@workflow/nitro isNitroV2 detection', () => {
  // `isNitroV2` isn't exported, but its behavior is observable through
  // whether the v2 legacy path runs. These cases lock the cross-product
  // of (meta.majorVersion, nitro.routing) so a refactor of the helper
  // can't silently reroute Nuxt-on-nitropack-v2 setups through the
  // v3 functionRules path.
  it.each([
    { majorVersion: 2, routing: false, expectLegacy: true },
    { majorVersion: 3, routing: true, expectLegacy: false },
    // Older Nuxt + nitropack v2 setups that pre-date `meta.majorVersion`
    // fall back to "no routing" => v2.
    { majorVersion: undefined, routing: false, expectLegacy: true },
  ])('majorVersion=$majorVersion routing=$routing → legacy=$expectLegacy', async ({
    majorVersion,
    routing,
    expectLegacy,
  }) => {
    const compiledHooks: Array<() => void> = [];
    const nitro = createNitroStub({
      routing,
      majorVersion,
      preset: 'vercel',
    });
    nitro.hooks.hook = (name: string, fn: () => void) => {
      if (name === 'compiled') compiledHooks.push(fn);
    };

    await nitroModule.setup(nitro);

    if (expectLegacy) {
      // legacy path: VercelBuilder runs on `compiled`, functionRules untouched
      expect(compiledHooks.length).toBe(1);
      expect(nitro.options.vercel?.functionRules ?? {}).toEqual({});
    } else {
      // v3 path: functionRules wired up, no `compiled` hook
      expect(compiledHooks.length).toBe(0);
      expect(
        nitro.options.vercel.functionRules['/.well-known/workflow/v1/flow']
      ).toBeDefined();
    }
  });
});

describe('@workflow/nitro Vercel preset check', () => {
  beforeEach(() => {
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv(ALLOW_NON_VERCEL_PRESET_ENV, '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('fails a production build on Vercel that resolved node-server, naming the preset and the fix', async () => {
    const nitro = createNitroStub({ routing: true, preset: 'node-server' });

    const setup = nitroModule.setup(nitro);

    await expect(setup).rejects.toThrow('"node-server" preset');
    await expect(setup).rejects.toThrow('NITRO_PRESET=vercel');
    await expect(setup).rejects.toThrow(`${ALLOW_NON_VERCEL_PRESET_ENV}=1`);
  });

  it.each([
    { preset: 'vercel-static', routing: true },
    { preset: 'vercel-static', routing: false },
    { preset: 'vercel-edge', routing: false },
  ])('fails on the $preset preset (routing=$routing), which never deploys the queue trigger', async ({
    preset,
    routing,
  }) => {
    const nitro = createNitroStub({ routing, preset });

    await expect(nitroModule.setup(nitro)).rejects.toThrow(
      `"${preset}" preset`
    );
  });

  it.each([
    { routing: true, majorVersion: 3 },
    { routing: false, majorVersion: 2 },
  ])('accepts the vercel preset (Nitro v$majorVersion)', async ({
    routing,
    majorVersion,
  }) => {
    const nitro = createNitroStub({ routing, majorVersion, preset: 'vercel' });

    await expect(nitroModule.setup(nitro)).resolves.toBeUndefined();
  });

  it.each([
    'nitro-prerender',
    'nitro-serve',
  ])('ignores the internal %s instance Nitro creates during a build', async (preset) => {
    const nitro = createNitroStub({ routing: true, preset });

    await expect(nitroModule.setup(nitro)).resolves.toBeUndefined();
  });

  it('ignores dev mode', async () => {
    const nitro = createNitroStub({
      routing: true,
      dev: true,
      preset: 'nitro-dev',
    });

    await expect(nitroModule.setup(nitro)).resolves.toBeUndefined();
  });

  it('ignores builds outside Vercel', async () => {
    vi.stubEnv('VERCEL', '');
    const nitro = createNitroStub({ routing: true, preset: 'node-server' });

    await expect(nitroModule.setup(nitro)).resolves.toBeUndefined();
  });

  it('ignores a pulled development environment (VERCEL_ENV=development)', async () => {
    vi.stubEnv('VERCEL_ENV', 'development');
    const nitro = createNitroStub({ routing: true, preset: 'node-server' });

    await expect(nitroModule.setup(nitro)).resolves.toBeUndefined();
  });

  it('can be skipped for builds that deliberately target another platform', async () => {
    vi.stubEnv(ALLOW_NON_VERCEL_PRESET_ENV, '1');
    const nitro = createNitroStub({ routing: true, preset: 'node-server' });

    await expect(nitroModule.setup(nitro)).resolves.toBeUndefined();
    expect(nitro.options.vercel?.functionRules ?? {}).toEqual({});
  });
});

describe('@workflow/nitro minimum Nitro v3 version for Vercel', () => {
  it('fails a Vercel deploy on a Nitro v3 release that predates functionRules support', async () => {
    const nitro = createNitroStub({
      routing: true,
      withoutMeta: true,
      preset: 'vercel',
    });

    await expect(nitroModule.setup(nitro)).rejects.toThrow(
      MIN_NITRO_V3_VERSION_FOR_VERCEL
    );
  });

  it('does not require the minimum version for non-Vercel builds', async () => {
    const nitro = createNitroStub({ routing: true, withoutMeta: true });

    await expect(nitroModule.setup(nitro)).resolves.toBeUndefined();
  });
});

describe('@workflow/nitro externals forwarding', () => {
  for (const [label, Builder] of [
    ['VercelBuilder', VercelBuilder],
    ['LocalBuilder', LocalBuilder],
  ] as const) {
    describe(label, () => {
      it('leaves externalPackages undefined when nitro externals are empty', () => {
        const nitro = createNitroStub({ routing: true });
        const builder = new Builder(nitro) as any;
        expect(builder.config.externalPackages).toBeUndefined();
      });

      it('uses nitro workspaceDir as the workflow projectRoot', () => {
        const nitro = createNitroStub({
          routing: true,
          workspaceDir: '/tmp',
        });
        const builder = new Builder(nitro) as any;
        expect(builder.config.projectRoot).toBe('/tmp');
      });

      it('forwards workflow.dirs to the workflow builder', () => {
        const nitro = createNitroStub({
          routing: true,
          workflow: { dirs: ['server/workflows', 'layers/custom/workflows'] },
        });
        const builder = new Builder(nitro) as any;
        expect(builder.config.dirs).toEqual([
          'server/workflows',
          'layers/custom/workflows',
        ]);
      });

      it('forwards string entries from nitro.options.externals.external', () => {
        const nitro = createNitroStub({
          routing: true,
          externals: { external: ['fsevents', 'pg'] },
        });
        const builder = new Builder(nitro) as any;
        expect(builder.config.externalPackages).toEqual(['fsevents', 'pg']);
      });

      it('skips RegExp and function entries', () => {
        const nitro = createNitroStub({
          routing: true,
          externals: {
            external: [/pkg/, () => true, 'fsevents'],
          },
        });
        const builder = new Builder(nitro) as any;
        expect(builder.config.externalPackages).toEqual(['fsevents']);
      });

      it('leaves externalPackages undefined when all entries are non-strings', () => {
        const nitro = createNitroStub({
          routing: true,
          externals: { external: [/pkg/, () => true] },
        });
        const builder = new Builder(nitro) as any;
        expect(builder.config.externalPackages).toBeUndefined();
      });
    });
  }
});

describe('@workflow/nitro published-package bundling', () => {
  async function forceInlinePlugin() {
    const rollupBeforeHooks: Array<(nitro: any, config: any) => void> = [];
    const nitro = createNitroStub({ routing: true, dev: true });
    nitro.hooks.hook = (
      name: string,
      hook: (nitro: any, config: any) => void
    ) => {
      if (name === 'rollup:before') rollupBeforeHooks.push(hook);
    };
    await nitroModule.setup(nitro);
    const config: { plugins: any[] } = { plugins: [] };
    for (const hook of rollupBeforeHooks) hook(nitro, config);
    return config.plugins.find(
      (plugin: { name?: string }) => plugin.name === 'workflow:force-inline'
    );
  }

  // pnpm layout of an installed `@workflow/core`.
  const corePackageDir =
    '/app/node_modules/.pnpm/@workflow+core@5.0.0/node_modules/@workflow/core';

  it('inlines relative imports between files of an installed workflow package', async () => {
    const plugin = await forceInlinePlugin();
    const resolve = vi.fn(async () => ({
      id: `${corePackageDir}/dist/runtime/run.js`,
      external: true,
    }));

    const result = await plugin.resolveId.handler.call(
      { resolve },
      './run.js',
      `${corePackageDir}/dist/runtime/lifecycle-hooks.js`,
      {}
    );

    expect(result).toEqual({
      id: `${corePackageDir}/dist/runtime/run.js`,
      external: false,
    });
  });

  it('leaves relative imports inside other packages to Nitro', async () => {
    const plugin = await forceInlinePlugin();
    const resolve = vi.fn();

    const result = await plugin.resolveId.handler.call(
      { resolve },
      './utils.js',
      '/app/node_modules/.pnpm/h3@1.0.0/node_modules/h3/dist/index.mjs',
      {}
    );

    expect(result).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('keeps module side effects of workflow packages', async () => {
    const nitro = createNitroStub({
      routing: false,
      moduleSideEffects: ['unenv/polyfill/'],
    });

    await nitroModule.setup(nitro);
    await nitroModule.setup(nitro);

    expect(nitro.options.moduleSideEffects).toEqual([
      'unenv/polyfill/',
      '@workflow/',
      'workflow/',
    ]);
  });

  it('does not add moduleSideEffects when Nitro has no such option', async () => {
    const nitro = createNitroStub({ routing: true });

    await nitroModule.setup(nitro);

    expect(nitro.options).not.toHaveProperty('moduleSideEffects');
  });
});

describe('@workflow/nitro flow asset loader', () => {
  /**
   * The loader `LocalBuilder` generates, with the placeholder rewritten the
   * way the `workflow:flow-assets` plugin does for a chunk at `chunkDir`, and
   * `import.meta.url` replaced by `metaUrl`.
   */
  function loaderFor(chunkDir: string, metaUrl: string) {
    const builder = Object.create(LocalBuilder.prototype) as {
      getFlowAssetLoaderCode(): string;
    };
    const code = builder
      .getFlowAssetLoaderCode()
      .replaceAll(
        JSON.stringify('__WORKFLOW_FLOW_ASSETS_DIR__/'),
        JSON.stringify(chunkDir)
      )
      .replaceAll('import.meta.url', JSON.stringify(metaUrl))
      // A dynamic import can't run in evaluated code under vitest.
      .replace("import('node:fs/promises')", 'Promise.resolve(fs)');
    return new Function('fs', `return ${code}`)(fsPromises) as (
      name: string
    ) => Promise<Uint8Array>;
  }

  async function serverOutput() {
    const { mkdtemp, mkdir, writeFile } = fsPromises;
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { pathToFileURL } = await import('node:url');
    const root = await mkdtemp(join(tmpdir(), 'wf-nitro-assets-'));
    await mkdir(join(root, '__workflow_assets'));
    await mkdir(join(root, 'chunks', 'nitro'), { recursive: true });
    await writeFile(join(root, '__workflow_assets', 'asset.bin'), 'heap');
    return {
      entryUrl: pathToFileURL(join(root, 'index.mjs')).href,
      chunkUrl: pathToFileURL(join(root, 'chunks', 'nitro', 'nitro.mjs')).href,
    };
  }

  it('reads the copy relative to the chunk the route is bundled into (Nitro v3)', async () => {
    const { chunkUrl } = await serverOutput();
    const load = loaderFor('../../__workflow_assets/', chunkUrl);
    expect(Buffer.from(await load('asset.bin')).toString()).toBe('heap');
  });

  it('falls back to the server root when import.meta.url is the entry (Nitro v2, Nuxt)', async () => {
    // Nitro v2 rewrites import.meta.url in every chunk to the server entry's
    // URL, so the chunk-relative path points outside the server output.
    const { entryUrl } = await serverOutput();
    const load = loaderFor('../../__workflow_assets/', entryUrl);
    expect(Buffer.from(await load('asset.bin')).toString()).toBe('heap');
  });

  it('rejects with the chunk-relative error when neither copy exists', async () => {
    const { chunkUrl } = await serverOutput();
    const load = loaderFor('../../__workflow_assets/', chunkUrl);
    await expect(load('missing.bin')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe('@workflow/nitro embedded dashboard client address', () => {
  const DASHBOARD = '#workflow/dashboard-handler';

  it.each([
    ['Nitro v2', false],
    ['Nitro v3', true],
  ])('stamps every dev request under %s', async (_name, routing) => {
    const nitro = createNitroStub({ routing, dev: true });

    await nitroModule.setup(nitro);

    expect(nitro.options.devHandlers).toEqual([
      { route: '', middleware: true, handler: expect.any(Function) },
    ]);
    expect(nitro.options.virtual[DASHBOARD]).toContain(
      'handler(withDevClientAddress('
    );
    expect(nitro.options.virtual[DASHBOARD]).toContain(
      'x-workflow-dev-client-address'
    );
  });

  it('leaves the request as it is in a production build', async () => {
    const nitro = createNitroStub({
      routing: true,
      workflow: { dashboard: true } as never,
    });

    await nitroModule.setup(nitro);

    expect(nitro.options.devHandlers).toEqual([]);
    expect(nitro.options.virtual[DASHBOARD]).toContain(
      'const withDevClientAddress = (request) => request;'
    );
  });
});
