import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  type DynamicModule,
  Inject,
  Module,
  type OnApplicationShutdown,
  type OnModuleInit,
  Optional,
  type Provider,
} from '@nestjs/common';
import { ApplicationConfig, HttpAdapterHost } from '@nestjs/core';
import { join } from 'pathe';
import {
  bypassWorkflowBodyParsers,
  fastifyBodyLimitAdvice,
} from './body-parser.js';
import {
  basePathReachesRoutes,
  normalizeBasePath,
  type ResolvedWorkflowModuleOptions,
  resolveModuleOptions,
  setWorkflowBasePath,
  WORKFLOW_MODULE_OPTIONS,
  WORKFLOW_OPTIONS,
  type WorkflowModuleAsyncOptions,
  type WorkflowModuleOptions,
  workflowRoutesExcludedFromGlobalPrefix,
} from './options.js';
import {
  configureWorkflowController,
  WorkflowController,
} from './workflow.controller.js';

export type {
  WorkflowModuleAsyncOptions,
  WorkflowModuleOptions,
} from './options.js';

/**
 * Bundles the controller reads at request time. All three are produced by the
 * same build, so a missing one means the build never ran.
 */
const REQUIRED_BUNDLES = ['steps.mjs', 'workflows.mjs', 'webhook.mjs'] as const;

type WorldLifecycle = {
  queueAuthMode?: string;
  start?: () => Promise<void>;
  close?: () => Promise<void>;
};

type WorkflowRuntime = {
  getWorld: () => Promise<WorldLifecycle>;
  registerWorkflowHandler: (
    route: (req: Request) => Promise<Response>
  ) => Promise<boolean>;
};

/**
 * Load the target World from the host application's `workflow` install.
 *
 * `workflow` depends on `@workflow/nest`, not the other way round, so a static
 * import would close a workspace dependency cycle *and* a bare `import()` is
 * not resolvable from this package at all: under a strict `node_modules` layout
 * (pnpm) nothing links `workflow` into `@workflow/nest`'s resolution paths, so
 * the specifier fails with `ERR_MODULE_NOT_FOUND` even though the application
 * one directory up has it installed.
 *
 * Resolving from the application's root is therefore required, not an
 * optimisation. This mirrors `getRuntimeRequire()` in `@workflow/core`.
 */
async function loadRuntime(
  workingDir: string,
  purpose: string
): Promise<WorkflowRuntime> {
  const specifier = 'workflow/runtime';
  let resolved: string;
  try {
    resolved = pathToFileURL(
      createRequire(join(workingDir, 'package.json')).resolve(specifier)
    ).href;
  } catch (error) {
    throw new Error(
      `[@workflow/nest] ${purpose}, but "${specifier}" ` +
        `could not be resolved from ${workingDir}. Install the \`workflow\` ` +
        `package in your application, or set \`workingDir\` to the directory ` +
        `that has it. (${error instanceof Error ? error.message : error})`
    );
  }
  return (await import(resolved)) as WorkflowRuntime;
}

const IN_PROCESS_WORLD_PACKAGE = '@workflow/world-postgres';

/**
 * Whether `WORKFLOW_TARGET_WORLD` selects a first-party World that delivers
 * over HTTP or by subscription (the Local and Vercel Worlds, under any of
 * their spellings), or none at all (the Local World by default). Such a
 * World takes no flow route and is not built at boot.
 */
function isHttpDeliveringTarget(target: string | undefined): boolean {
  return (
    !target ||
    target === 'local' ||
    target === 'vercel' ||
    target === '@workflow/world-local' ||
    target === '@workflow/world-vercel'
  );
}

async function loadWorld(workingDir: string): Promise<WorldLifecycle> {
  const { getWorld } = await loadRuntime(
    workingDir,
    'manageWorldLifecycle is enabled'
  );
  return await getWorld();
}

/**
 * Shape the dynamic module both `forRoot` and `forRootAsync` return, so the two
 * entry points cannot drift in what they register or export.
 */
function createDynamicModule(
  providers: Provider[],
  imports?: DynamicModule['imports']
): DynamicModule {
  return {
    module: WorkflowModule,
    imports,
    controllers: [WorkflowController],
    providers: [
      ...providers,
      // Legacy token, kept so existing `@Inject('WORKFLOW_OPTIONS')` call sites
      // keep resolving.
      { provide: WORKFLOW_OPTIONS, useExisting: WORKFLOW_MODULE_OPTIONS },
    ],
    exports: [WORKFLOW_MODULE_OPTIONS, WORKFLOW_OPTIONS],
    global: true,
  };
}

/**
 * NestJS module that serves the `.well-known/workflow/v1` routes and, unless
 * `skipBuild` is set, builds the workflow bundles during startup.
 *
 * The build toolchain (`@workflow/builders`, esbuild, SWC) is imported lazily,
 * only when a build actually runs. Importing this module must stay free of
 * build-time dependencies so the runtime app can be bundled into a serverless
 * function without dragging in the compiler.
 */
@Module({})
export class WorkflowModule implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @Inject(WORKFLOW_MODULE_OPTIONS)
    private readonly options: ResolvedWorkflowModuleOptions,
    @Optional()
    @Inject(ApplicationConfig)
    private readonly appConfig?: ApplicationConfig,
    @Optional()
    @Inject(HttpAdapterHost)
    private readonly adapterHost?: HttpAdapterHost
  ) {}

  /**
   * Configure the module with static options.
   *
   * @example
   * ```typescript
   * @Module({
   *   imports: [WorkflowModule.forRoot({ basePath: '/api' })],
   * })
   * export class AppModule {}
   * ```
   */
  static forRoot(options: WorkflowModuleOptions = {}): DynamicModule {
    const resolved = resolveModuleOptions(options);
    // The deprecated global keeps working for apps that still call
    // `configureWorkflowController` themselves, and for a controller resolved
    // outside this module's injector.
    configureWorkflowController(resolved.outDir);
    return createDynamicModule([
      { provide: WORKFLOW_MODULE_OPTIONS, useValue: resolved },
    ]);
  }

  /**
   * Configure the module from a factory, so options can come from other
   * providers such as `ConfigService`.
   *
   * @example
   * ```typescript
   * WorkflowModule.forRootAsync({
   *   imports: [ConfigModule],
   *   inject: [ConfigService],
   *   useFactory: (config: ConfigService) => ({
   *     basePath: config.get('API_PREFIX'),
   *   }),
   * })
   * ```
   */
  static forRootAsync(options: WorkflowModuleAsyncOptions): DynamicModule {
    return createDynamicModule(
      [
        {
          provide: WORKFLOW_MODULE_OPTIONS,
          inject: options.inject as never[],
          useFactory: async (...args: never[]) => {
            const resolved = resolveModuleOptions(
              await options.useFactory(...args)
            );
            configureWorkflowController(resolved.outDir);
            return resolved;
          },
        },
      ],
      options.imports as DynamicModule['imports']
    );
  }

  async onModuleInit(): Promise<void> {
    this.#assertNestCoreIsShared();
    const servedPrefix = this.#servedGlobalPrefix();

    // Before anything that can serve a request: NestJS registers its body
    // parsers earlier in `app.init()` than this hook, and they would otherwise
    // 413 the first queue delivery that carries a payload of any size.
    if (this.options.bypassBodyParser) {
      this.#bypassBodyParser(servedPrefix);
    }

    const basePath = this.#resolveEffectiveBasePath(servedPrefix);
    setWorkflowBasePath(basePath);

    if (this.options.skipBuild) {
      this.#assertBundlesExist();
    } else {
      await this.#build(basePath);
    }

    // Before the World starts: a World that delivers in process (the
    // Postgres World) runs its worker only in a process that registered the
    // flow route. Vercel deployments included: the World decides.
    await this.#registerFlowHandler();

    if (this.options.manageWorldLifecycle) {
      await this.#startWorld();
    }

    // Build Output deployments keep the workflow bundles in dedicated
    // functions, never in the Nest catch-all that initializes this module.
    if (this.options.preloadBundles && !process.env.VERCEL) {
      // Deliberately not awaited: preloading is a latency optimisation, and the
      // controller reports a load failure per request with a better message
      // than a startup crash would give.
      void this.#preloadBundles();
    }
  }

  /**
   * Release the World's resources so the process can exit without being killed.
   *
   * Only reached on a signal when the app calls `app.enableShutdownHooks()`;
   * `app.close()` always triggers it.
   */
  async onApplicationShutdown(): Promise<void> {
    if (!this.options.manageWorldLifecycle) return;
    try {
      // `getWorld()` caches the instance on `globalThis`, so this is the same
      // World `#startWorld` started rather than a second one.
      const world = await loadWorld(this.options.workingDir);
      await world.close?.();
    } catch (error) {
      console.error('[@workflow/nest] Failed to close the World:', error);
    }
  }

  /**
   * Decide the prefix the SDK should generate workflow URLs under.
   *
   * A global prefix moves the workflow routes without moving the URLs the SDK
   * generates for queue callbacks and webhooks, so every delivery 404s and runs
   * never progress. NestJS runs `onModuleInit` after it has registered routes,
   * which is after `app.setGlobalPrefix()`, so the real prefix is readable here
   * and the two can be reconciled before the first `start()`.
   *
   * With no explicit `basePath` the global prefix is adopted. An explicit
   * `basePath` wins, because it also covers a sub-path that a reverse proxy
   * mounts the app on and NestJS knows nothing about. Such a `basePath` ends
   * *with* the global prefix (`/proxied/api` for a proxy on `/proxied` and a
   * prefix of `/api`), so only a `basePath` that cannot reach the prefixed
   * routes at all is reported; see {@link basePathReachesRoutes}.
   */
  #resolveEffectiveBasePath(globalPrefix: string): string {
    const configured = this.options.basePath;

    if (!configured) {
      if (globalPrefix) {
        console.log(
          `[@workflow/nest] Generating workflow URLs under the NestJS global ` +
            `prefix "${globalPrefix}".`
        );
      }
      return globalPrefix;
    }

    if (!basePathReachesRoutes(configured, globalPrefix)) {
      console.error(
        `[@workflow/nest] Global prefix mismatch: NestJS serves the workflow ` +
          `routes under "${globalPrefix}" but basePath is "${configured}". ` +
          `Queue deliveries and webhooks will 404 and runs will not progress. ` +
          `Set \`WorkflowModule.forRoot({ basePath: '${globalPrefix}' })\`, or ` +
          `drop basePath to adopt the global prefix automatically.`
      );
    }
    return configured;
  }

  /**
   * The global prefix the workflow routes are *actually* served under.
   *
   * `setGlobalPrefix(prefix, { exclude })` leaves excluded routes at the origin
   * root while the rest of the application moves under the prefix. Adopting the
   * prefix in that case points every generated callback and webhook URL at a
   * path NestJS does not route, which is the same 404 the prefix handling
   * exists to prevent — only harder to spot, because the startup log claims the
   * prefix was adopted correctly.
   */
  #servedGlobalPrefix(): string {
    const configured = normalizeBasePath(
      this.appConfig?.getGlobalPrefix?.() ?? ''
    );
    if (!configured) return '';

    const options = this.appConfig?.getGlobalPrefixOptions?.();
    const flowExcluded = workflowRoutesExcludedFromGlobalPrefix(options);
    const webhookExcluded = workflowRoutesExcludedFromGlobalPrefix(
      options,
      '/.well-known/workflow/v1/webhook/token'
    );

    if (flowExcluded !== webhookExcluded) {
      console.error(
        `[@workflow/nest] The global prefix "${configured}" excludes the ` +
          `workflow ${flowExcluded ? 'flow' : 'webhook'} route but not the ` +
          `other, so no single prefix can address both. Exclude ` +
          `".well-known/workflow/v1/(.*)" as a whole, or exclude none of it.`
      );
    }

    if (flowExcluded) {
      console.log(
        `[@workflow/nest] The NestJS global prefix "${configured}" excludes ` +
          `the workflow routes, so workflow URLs are generated at the origin ` +
          `root.`
      );
      return '';
    }
    return configured;
  }

  /**
   * Report an injector that handed back nothing for NestJS's own core
   * providers.
   *
   * `ApplicationConfig` and `HttpAdapterHost` are injected by class, so they
   * only resolve when this package and the application resolve the *same*
   * copy of `@nestjs/core`. Two copies — the usual cause is a monorepo where a
   * workspace package pins its own `@nestjs/core` next to the application's —
   * give two distinct classes, two distinct injection tokens, and `@Optional()`
   * quietly yields `undefined`. Everything keeps booting; the global prefix is
   * simply never adopted and the body-parser bypass never runs, so queue
   * deliveries 404 or 413 with nothing in the logs to explain it.
   *
   * A standalone application context (`NestFactory.createApplicationContext`)
   * is not this: there the providers resolve and `httpAdapter` is just null,
   * because the app serves no HTTP at all.
   */
  #assertNestCoreIsShared(): void {
    if (this.appConfig && this.adapterHost) return;
    const missing = [
      this.appConfig ? null : 'ApplicationConfig',
      this.adapterHost ? null : 'HttpAdapterHost',
    ].filter(Boolean);
    console.warn(
      `[@workflow/nest] NestJS did not inject ${missing.join(' or ')}. These ` +
        `are injected by class, so the usual cause is @workflow/nest and your ` +
        `application resolving different copies of @nestjs/core. Global ` +
        `prefix handling and the body-parser bypass are both disabled while ` +
        `this is the case, so queue deliveries can 404 or be rejected with ` +
        `413. Deduplicate @nestjs/core so a single copy is installed.`
    );
  }

  /**
   * Make the application's body parsers stand aside for the workflow routes.
   *
   * See `body-parser.ts` for why this is necessary and why it can only happen
   * here.
   */
  #bypassBodyParser(servedPrefix: string): void {
    const adapter = this.adapterHost?.httpAdapter;
    if (!adapter) return;
    let result: ReturnType<typeof bypassWorkflowBodyParsers>;
    try {
      result = bypassWorkflowBodyParsers(adapter, servedPrefix);
    } catch (error) {
      // The bypass reaches into the platform's internals. If a platform
      // version lays them out differently, deliveries over the parser's limit
      // are rejected, which is worse than before but no reason to fail boot.
      console.warn(
        '[@workflow/nest] Could not keep the body parser away from the ' +
          'workflow routes; queue deliveries over its size limit will be ' +
          'rejected with 413.',
        error
      );
      return;
    }
    if (result.platform !== 'fastify') return;
    const advice = fastifyBodyLimitAdvice(result.bodyLimit);
    if (advice) console.warn(advice);
  }

  /**
   * Fail fast when `skipBuild` is set but the bundles were never produced.
   *
   * Without this the application reports a healthy startup and then answers
   * every workflow request with `ERR_MODULE_NOT_FOUND`, which is the shape of a
   * container image built without running `workflow-nest build`.
   *
   * Skipped on Vercel: there the workflow routes are served by the dedicated
   * Build Output functions (`flow.func`, `webhook.func`) that
   * `NestVercelBuilder` emits, not by the in-process `WorkflowController`. The
   * catch-all `__nest.func` that boots this Nest app never contains the
   * local-dev `.nestjs/workflow/*.mjs` bundles, so this assertion would always
   * fail and reject `app.init()`, 500ing every request.
   */
  #assertBundlesExist(): void {
    if (process.env.VERCEL) return;
    const missing = REQUIRED_BUNDLES.filter(
      (name) => !existsSync(join(this.options.outDir, name))
    );
    if (missing.length === 0) return;
    throw new Error(
      `[@workflow/nest] skipBuild is enabled but the workflow bundles are ` +
        `missing from ${this.options.outDir} (${missing.join(', ')}). Run ` +
        `\`workflow-nest build\` as part of your build step, or remove ` +
        `skipBuild so the bundles are built during startup.`
    );
  }

  /**
   * The resolved base path is stamped into the generated flow route, so the
   * bundle republishes it when the route module is evaluated. Without that, a
   * bundle imported after startup would reset the prefix back to the origin
   * root.
   */
  async #build(basePath: string): Promise<void> {
    // Lazy-load the toolchain so it never enters the runtime bundle.
    const [{ NestLocalBuilder }, { createBuildQueue }] = await Promise.all([
      import('./builder.js'),
      import('@workflow/builders'),
    ]);
    // Startup rebuild, re-run on every `nest start --watch` restart, so it
    // is an edit loop rather than a build ahead of a deploy.
    const builder = new NestLocalBuilder({
      ...this.options,
      basePath,
      development: true,
    });
    await createBuildQueue()(() => builder.build());
  }

  async #startWorld(): Promise<void> {
    const world = await loadWorld(this.options.workingDir);
    await world.start?.();
  }

  /**
   * Hands the built flow route to the World (`registerWorkflowHandler`),
   * for a World that delivers in process (the Postgres World): such a World
   * runs no worker in this process until the route is registered, so a
   * failure is fatal, or the app would start, create runs, and never run
   * them. The controller serves the same bundle, so a Nest restart in
   * development (the usual watch mode) picks up a rebuilt route.
   *
   * Runs only when the configuration points at such a World
   * (`WORKFLOW_TARGET_WORLD` names the Postgres World, or the module manages
   * the World's lifecycle, which only a self-hosted World needs). Otherwise
   * nothing here touches the World: an app on the Local or Vercel World
   * builds its World on the first request, as before.
   */
  async #registerFlowHandler(): Promise<void> {
    const target = process.env.WORKFLOW_TARGET_WORLD;
    // The Local and Vercel Worlds never take the route and are not built at
    // boot (they are on the first request). Anything else is asked, unless
    // the module manages the lifecycle, in which case it builds the World
    // anyway.
    if (!this.options.manageWorldLifecycle && isHttpDeliveringTarget(target)) {
      return;
    }
    const { getWorld, registerWorkflowHandler } = await loadRuntime(
      this.options.workingDir,
      'The flow route is registered'
    );
    const expectsInProcess =
      this.options.manageWorldLifecycle || target === IN_PROCESS_WORLD_PACKAGE;
    let world: WorldLifecycle;
    try {
      world = await getWorld();
    } catch (error) {
      // A World of the app's own that cannot be built: not this module's
      // failure to report as fatal, unless the configuration says it is
      // the one that needs the route.
      if (expectsInProcess) throw error;
      console.error(
        '[@workflow/nest] Could not build the World to ask whether it takes the flow route:',
        error instanceof Error ? error.message : error
      );
      return;
    }
    // A World that delivers over HTTP or by subscription takes no route;
    // its bundle is not loaded here (`preloadBundles` may, later).
    if (world.queueAuthMode !== 'deny') return;
    const bundle = (await import(
      pathToFileURL(join(this.options.outDir, 'workflows.mjs')).href
    )) as { POST: (req: Request) => Promise<Response> };
    if (!(await registerWorkflowHandler(bundle.POST))) {
      throw new Error(
        '[@workflow/nest] The World delivers in process but did not take the flow route; this process would run no jobs.'
      );
    }
  }

  async #preloadBundles(): Promise<void> {
    try {
      const { pathToFileURL } = await import('node:url');
      const url = (name: string) =>
        pathToFileURL(join(this.options.outDir, name)).href;
      await import(url('steps.mjs'));
      await import(url('workflows.mjs'));
    } catch (error) {
      console.warn(
        '[@workflow/nest] Could not preload the workflow bundles; the first ' +
          'request will pay the load cost.',
        error instanceof Error ? error.message : error
      );
    }
  }
}
