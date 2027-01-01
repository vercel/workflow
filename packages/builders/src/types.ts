import type { WorkflowAfterTransformHook } from './swc-esbuild-plugin.js';

export const validBuildTargets = [
  'standalone',
  'vercel-build-output-api',
  'next',
  'nest',
  'sveltekit',
  'astro',
] as const;
export type BuildTarget = (typeof validBuildTargets)[number];

/**
 * Source map emission mode for generated workflow bundles. Matches esbuild's
 * `sourcemap` option vocabulary:
 *
 * - `true` / `'linked'`: write a separate `.map` file and add a `sourceMappingURL` comment
 * - `'inline'`: emit a base64-encoded source map at the end of the bundle
 * - `'external'`: write a separate `.map` file without the comment
 * - `'both'`: emit both inline and external source maps
 * - `false`: omit source maps entirely
 */
export type SourcemapMode = boolean | 'inline' | 'linked' | 'external' | 'both';

/**
 * Common configuration options shared across all builder types.
 */
interface BaseWorkflowConfig {
  watch?: boolean;
  /**
   * Treat this build as a development build even though it neither watches nor
   * runs under `NODE_ENV=development`.
   *
   * For builders that run inside an edit or test loop rather than ahead of a
   * deploy: `@workflow/nest` rebuilds at application startup, so every
   * `nest start --watch` restart is one of these, and `@workflow/vitest`
   * rebuilds per test run under `NODE_ENV=test`. Both would otherwise be
   * classified as production and get diagnostics meant for a deploy — a
   * half-written import warned about on every restart, and a manifest failure
   * taken as fatal.
   */
  development?: boolean;
  dirs: string[];
  workingDir: string;
  /**
   * Project root used for tracing, discovery, and tsconfig lookup during SWC
   * transforms. Defaults to `workingDir`.
   */
  projectRoot?: string;

  /**
   * Project root used for package and workspace module-specifier resolution
   * during SWC transforms. Defaults to `projectRoot` when set, otherwise
   * `workingDir`.
   */
  moduleSpecifierRoot?: string;

  // Optionally generate a client library for workflow execution. The preferred
  // method of using workflow is to use a loader within a framework (like
  // Next.js) that resolves client bindings on the fly.
  clientBundlePath?: string;

  externalPackages?: string[];

  workflowManifestPath?: string;

  /**
   * Optional observer invoked after each authoritative SWC transform has been
   * accepted into a workflow bundle's manifest.
   *
   * A source file may be observed multiple times across transform modes,
   * bundles, and watch rebuilds. The observer is awaited and cannot replace the
   * transformed code. Throwing rejects the build, allowing integrations to
   * require their derived artifacts to remain consistent with the emitted
   * workflow bundles.
   */
  onAfterTransform?: WorkflowAfterTransformHook;

  // Optional prefix for debug files (e.g., "_" for Astro to ignore them)
  debugFilePrefix?: string;

  // Optional directory where diagnostics artifacts should be written.
  // The workflow manifest is written to workflows-manifest.json inside this dir.
  diagnosticsDir?: string;

  // Optional framework output directory, used by builders that mirror framework
  // artifact locations.
  distDir?: string;

  // Optional route prefix for apps deployed below the origin root.
  basePath?: string;

  // Suppress informational logs emitted by createWorkflowsBundle()
  // (e.g. intermediate/final workflow bundle timing logs).
  suppressCreateWorkflowsBundleLogs?: boolean;

  // Suppress esbuild warnings emitted by createWorkflowsBundle().
  suppressCreateWorkflowsBundleWarnings?: boolean;

  // Suppress informational logs emitted by createWebhookBundle().
  suppressCreateWebhookBundleLogs?: boolean;

  // Suppress informational logs emitted by createManifest().
  suppressCreateManifestLogs?: boolean;

  // Node.js runtime version for Vercel Functions (e.g., "nodejs22.x", "nodejs24.x")
  runtime?: string;

  /**
   * Module to run first in the Vercel Build Output workflow function
   * (`flow.func`), before the workflow runtime and any step module. Use it to
   * set up OpenTelemetry or error reporting in a function that never
   * loads the app's own startup code. Relative paths
   * resolve against `workingDir`. The module is bundled into the function and
   * runs once per function instance. Only the `vercel-build-output-api`
   * target reads it.
   */
  instrumentation?: string;

  /**
   * Controls how source maps are emitted for workflow bundles. Accepts the
   * same values as esbuild's `sourcemap` option.
   *
   * Default is `'inline'` for the step bundle and intermediate workflow
   * bundle (gives readable stack traces for step errors and workflow VM
   * errors). Setting `false` omits source maps entirely, which produces
   * smaller bundles (useful for staying under the Vercel 250MB function
   * limit) at the cost of stack traces that reference generated code.
   *
   * `'external'` and `'linked'` write a separate `.map` file; use these
   * when you want to ship source maps to observability tooling but keep
   * them out of the function bundle.
   *
   * Can also be set via the `WORKFLOW_SOURCEMAP` environment variable;
   * config wins over env var, env var wins over the default.
   */
  sourcemap?: SourcemapMode;

  /**
   * Whether workflow discovery descends into `node_modules`. Defaults to
   * `true`: workflow/step/serde files shipped by dependencies that declare a
   * `workflow`/`@workflow/*` dependency are discovered and compiled into the
   * app's bundles.
   *
   * Set to `false` to opt out: imports from your application code that resolve
   * into `node_modules` are not followed, so the build never reads, scans, or
   * descends into dependency file graphs. This skips the cost of scanning
   * `node_modules` and stops third-party workflow/step/serde code from being
   * discovered. Useful when a dependency ships workflow code you don't want
   * compiled into your app, or trips discovery with `"use workflow"`/`"use
   * step"` strings you don't intend to run.
   *
   * The SDK's own runtime serde classes (e.g. `Run`) stay registered: they are
   * reached through a seeded entry point that lives under `node_modules`, and
   * imports *within* `node_modules` are still followed.
   *
   * Can also be set via the `WORKFLOW_DISCOVER_NODE_MODULES` environment
   * variable (`0`/`false` to disable); config wins over env var, env var wins
   * over the default.
   */
  discoverWorkflowsInNodeModules?: boolean;

  /**
   * Register every serde class discovery finds, instead of only those that
   * workflows, steps and the files that call the SDK lead to. Set it for a
   * framework with auto-imports: they leave no import to follow.
   */
  keepUnreachableSerdeFiles?: boolean;
}

/**
 * Configuration for standalone (CLI-based) builds.
 */
export interface StandaloneConfig extends BaseWorkflowConfig {
  buildTarget: 'standalone';
  stepsBundlePath: string;
  workflowsBundlePath: string;
  webhookBundlePath: string;
}

/**
 * Configuration for Vercel Build Output API builds.
 */
export interface VercelBuildOutputConfig extends BaseWorkflowConfig {
  buildTarget: 'vercel-build-output-api';
  stepsBundlePath: string;
  workflowsBundlePath: string;
  webhookBundlePath: string;
}

/**
 * Configuration for Next.js builds.
 */
export interface NextConfig extends BaseWorkflowConfig {
  buildTarget: 'next';
  // Next.js builder computes paths dynamically, so these are not used
  stepsBundlePath: string;
  workflowsBundlePath: string;
  webhookBundlePath: string;

  /**
   * Experimental: route segment the generated workflow routes are emitted
   * below, so they answer at `<prefix>/.well-known/workflow/v1/*` instead of
   * `/.well-known/workflow/v1/*`. Undefined keeps the app-root layout.
   *
   * A path of one or more plain segments, with or without surrounding slashes
   * (`/dashboard`, `dashboard/`); the builder normalizes it and rejects anything that
   * would not address a Next.js route.
   *
   * Unlike Next.js' `basePath`, which moves the whole app, this moves only the
   * workflow routes. `basePath` must still carry the prefix so runtime URLs
   * (webhook URLs, the local/Postgres queue target, health probes) address the
   * routes where they were emitted.
   *
   * Set from `withWorkflow`'s `workflows.experimentalRoutePrefix` option.
   */
  experimentalRoutePrefix?: string;
}

/**
 * Configuration for SvelteKit builds.
 */
export interface SvelteKitConfig extends BaseWorkflowConfig {
  buildTarget: 'sveltekit';
  // SvelteKit builder computes paths dynamically, so these are not used
  stepsBundlePath: string;
  workflowsBundlePath: string;
  webhookBundlePath: string;
}

/**
 * Configuration for Astro builds.
 */
export interface AstroConfig extends BaseWorkflowConfig {
  buildTarget: 'astro';
  // Astro builder computes paths dynamically, so these are not used
  stepsBundlePath: string;
  workflowsBundlePath: string;
  webhookBundlePath: string;
}

/**
 * Configuration for NestJS builds.
 */
export interface NestConfig extends BaseWorkflowConfig {
  buildTarget: 'nest';
  // NestJS builder computes paths dynamically, so these are not used
  stepsBundlePath: string;
  workflowsBundlePath: string;
  webhookBundlePath: string;
}

/**
 * Discriminated union of all builder configuration types.
 */
export type WorkflowConfig =
  | StandaloneConfig
  | VercelBuildOutputConfig
  | NextConfig
  | NestConfig
  | SvelteKitConfig
  | AstroConfig;

export function isValidBuildTarget(
  target: string | undefined
): target is BuildTarget {
  return !!target && validBuildTargets.includes(target as BuildTarget);
}
