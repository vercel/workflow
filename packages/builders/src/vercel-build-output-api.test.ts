import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMetafileInput } from './base-builder.js';
import { createSwcPlugin } from './swc-esbuild-plugin.js';
import type { VercelBuildOutputConfig } from './types.js';
import { VercelBuildOutputAPIBuilder } from './vercel-build-output-api.js';

const BUILD_TIMEOUT = 120_000;

async function write(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, 'utf8');
}

function getFlowFuncDir(workingDir: string): string {
  return join(
    workingDir,
    '.vercel/output/functions/.well-known/workflow/v1/flow.func'
  );
}

function createBuilder(
  workingDir: string,
  overrides: Partial<VercelBuildOutputConfig> = {}
): VercelBuildOutputAPIBuilder {
  const config: VercelBuildOutputConfig = {
    buildTarget: 'vercel-build-output-api',
    workingDir,
    dirs: ['src'],
    stepsBundlePath: join(workingDir, 'unused-steps.mjs'),
    workflowsBundlePath: join(workingDir, 'unused-workflows.mjs'),
    webhookBundlePath: join(workingDir, 'unused-webhook.mjs'),
    suppressCreateManifestLogs: true,
    ...overrides,
  };
  return new VercelBuildOutputAPIBuilder(config);
}

function executeStep(workingDir: string, stepName: string): string {
  const bundleUrl = pathToFileURL(
    join(getFlowFuncDir(workingDir), 'index.mjs')
  ).href;
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(bundleUrl)});
const steps = globalThis[Symbol.for('@workflow/core//registeredSteps')];
const step = [...steps].find(([id]) => id.endsWith(${JSON.stringify(`//${stepName}`)}))?.[1];
if (!step) throw new Error(${JSON.stringify(`${stepName} step was not registered`)});
process.stdout.write(JSON.stringify(await step()));`,
    ],
    { encoding: 'utf8' }
  );
  return JSON.parse(output);
}

/**
 * Minimal stand-in for the `workflow` package so the builder can resolve
 * its runtime imports inside the temp app.
 */
async function writeWorkflowRuntimeStub(workingDir: string): Promise<void> {
  const packageDir = join(workingDir, 'node_modules/workflow');
  await write(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: 'workflow',
      version: '1.0.0',
      type: 'module',
      exports: {
        './api': './api.js',
        './internal/builtins': './internal/builtins.js',
        './runtime': './runtime.js',
        './runtime/compact-quickjs': './runtime/compact-quickjs.js',
      },
    })
  );
  await write(
    join(packageDir, 'api.js'),
    'export async function resumeWebhook() { return new Response(null, { status: 204 }); }\n'
  );
  await write(
    join(packageDir, 'internal/builtins.js'),
    'export const __workflow_builtins = true;\n'
  );
  await write(
    join(packageDir, 'runtime.js'),
    'export function workflowEntrypoint() { return async function POST() { return new Response(null, { status: 204 }); }; }\n'
  );
}

describe('VercelBuildOutputAPIBuilder ESM output', () => {
  let workingDir: string;

  beforeEach(() => {
    // The native realpath expands Windows 8.3 short names (os.tmpdir() can
    // return C:\Users\RUNNER~1\...), so paths here match the long paths the
    // builder and esbuild resolve.
    workingDir = mkdtempSync(
      join(realpathSync.native(tmpdir()), 'workflow-vercel-')
    );
  });

  afterEach(() => {
    rmSync(workingDir, { recursive: true, force: true });
  });

  it(
    'executes a bundled CJS dependency that references __dirname at module scope',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);

      // google-gax-shaped fixture: a CJS package that computes a path from
      // __dirname at module scope (google-gax/build/src/grpc.js does exactly
      // this), which crashed the whole function at init with
      // `ReferenceError: __dirname is not defined in ES module scope` when
      // inlined into the ESM bundle without the banner shim.
      const packageDir = join(workingDir, 'node_modules/fake-gax');
      await write(
        join(packageDir, 'package.json'),
        JSON.stringify({ name: 'fake-gax', version: '1.0.0', main: 'index.js' })
      );
      await write(
        join(packageDir, 'index.js'),
        `const path = require('path');
// Module-scope __dirname reference, like google-gax's grpc.js.
const protoFilesDir = path.join(__dirname, '..', 'protos');
exports.getProtoFilesDir = () => protoFilesDir;
exports.getFilename = () => __filename;
`
      );
      await write(
        join(workingDir, 'src/workflows/gax.ts'),
        `import { getProtoFilesDir, getFilename } from 'fake-gax';

export async function readDirs(): Promise<string> {
  'use step';
  return [getProtoFilesDir(), getFilename()].every((p) => typeof p === 'string' && p.length > 0)
    ? 'dirs-ok'
    : 'dirs-missing';
}

export async function gaxWorkflow(): Promise<string> {
  'use workflow';
  return readDirs();
}
`
      );

      await createBuilder(workingDir).build();

      // The bundle must be importable under plain Node (this is where the
      // unshimmed bundle throws, before any workflow code runs) and the step
      // must see defined __dirname/__filename values.
      expect(executeStep(workingDir, 'readDirs')).toBe('dirs-ok');

      // The shim is declared exactly once: the inner steps bundle skips its
      // banner when the outer combined pass provides one
      // (skipEsmRequireBanner), so the import bindings don't collide.
      //
      // Note this covers createCombinedBundle and createWebhookBundle. The
      // same banner is also emitted by createWorkflowsBundle's final wrapper,
      // which is not exercised here.
      const bundle = await readFile(
        join(getFlowFuncDir(workingDir), 'index.mjs'),
        'utf8'
      );
      // The import binding is the assertion that matters: a duplicated banner
      // fails at parse time on the redeclared import, before the `var` ever
      // runs.
      expect(
        bundle.match(/import \{ fileURLToPath as __fileURLToPath \}/g)
      ).toHaveLength(1);
      expect(
        bundle.match(/var __dirname = __pathDirname\(__filename\);/g)
      ).toHaveLength(1);

      // The webhook route is a separately deployed function built by the same
      // build() through its own esbuild pass (createWebhookBundle) — a CJS
      // dependency referencing __dirname reachable from it would have crashed
      // the same way, so it needs the shim too.
      const webhookBundle = await readFile(
        join(
          workingDir,
          '.vercel/output/functions/.well-known/workflow/v1/webhook/[token].func/index.mjs'
        ),
        'utf8'
      );
      expect(
        webhookBundle.match(/import \{ fileURLToPath as __fileURLToPath \}/g)
      ).toHaveLength(1);
      expect(
        webhookBundle.match(/var __dirname = __pathDirname\(__filename\);/g)
      ).toHaveLength(1);
    }
  );

  it(
    'keeps step registrations when the app root package.json has sideEffects: false',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);

      // The generated steps file is written under the app root, so the root
      // `"sideEffects": false` applies to it in the final esbuild pass.
      await write(
        join(workingDir, 'package.json'),
        JSON.stringify({ name: 'app', type: 'module', sideEffects: false })
      );
      await write(
        join(workingDir, 'src/workflows/hello.ts'),
        `export async function hello(): Promise<string> {
  'use step';
  return 'hi';
}

export async function helloWorkflow(): Promise<string> {
  'use workflow';
  return hello();
}
`
      );

      await createBuilder(workingDir).build();

      expect(executeStep(workingDir, 'hello')).toBe('hi');
    }
  );

  it(
    'runs the instrumentation module before the runtime and step modules',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      await write(
        join(workingDir, 'node_modules/workflow/runtime.js'),
        `(globalThis.__loadOrder ??= []).push('runtime');
export function workflowEntrypoint() { return async function POST() { return new Response(null, { status: 204 }); }; }
`
      );
      await write(
        join(workingDir, 'src/instrumentation.ts'),
        `(globalThis as any).__loadOrder ??= [];
(globalThis as any).__loadOrder.push('instrumentation');
`
      );
      await write(
        join(workingDir, 'src/workflows/order.ts'),
        `(globalThis as any).__loadOrder ??= [];
(globalThis as any).__loadOrder.push('step-module');

export async function loadOrder(): Promise<string[]> {
  'use step';
  return (globalThis as any).__loadOrder;
}

export async function orderWorkflow(): Promise<string[]> {
  'use workflow';
  return loadOrder();
}
`
      );

      await createBuilder(workingDir, {
        instrumentation: './src/instrumentation.ts',
      }).build();

      const order = executeStep(workingDir, 'loadOrder') as unknown as string[];
      expect(order[0]).toBe('instrumentation');
      expect(order.filter((m) => m === 'instrumentation')).toHaveLength(1);
      expect(order).toContain('runtime');
      expect(order).toContain('step-module');
    }
  );

  it(
    'shares app modules between the instrumentation module and steps',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      await write(
        join(workingDir, 'src/reporter.ts'),
        `let configuredBy: string | undefined;
export function configure(by: string): void {
  configuredBy = by;
}
export function configuredFrom(): string | undefined {
  return configuredBy;
}
`
      );
      await write(
        join(workingDir, 'src/instrumentation.ts'),
        `import { configure } from './reporter';
configure('instrumentation');
`
      );
      await write(
        join(workingDir, 'src/workflows/report.ts'),
        `import { configuredFrom } from '../reporter';

export async function reporterState(): Promise<string> {
  'use step';
  return configuredFrom() ?? 'not configured';
}
`
      );

      await createBuilder(workingDir, {
        instrumentation: './src/instrumentation.ts',
      }).build();

      expect(executeStep(workingDir, 'reporterState')).toBe('instrumentation');
    }
  );

  it(
    'runs an instrumentation module from a package marked sideEffects: false',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      // A shared telemetry package in a monorepo, which declares itself free
      // of side effects so its other exports tree-shake.
      await write(
        join(workingDir, 'libs/telemetry/package.json'),
        JSON.stringify({ name: 'telemetry', sideEffects: false })
      );
      await write(
        join(workingDir, 'libs/telemetry/setup.ts'),
        `(globalThis as any).__instrumented = true;
`
      );
      await write(
        join(workingDir, 'src/workflows/check.ts'),
        `export async function instrumented(): Promise<boolean> {
  'use step';
  return (globalThis as any).__instrumented === true;
}
`
      );

      await createBuilder(workingDir, {
        instrumentation: './libs/telemetry/setup.ts',
      }).build();

      expect(executeStep(workingDir, 'instrumented')).toBe(true);
    }
  );

  it(
    'preserves transitive setup imports when instrumentation package declares sideEffects false',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      await write(
        join(workingDir, 'libs/telemetry/package.json'),
        JSON.stringify({ name: 'telemetry', sideEffects: false })
      );
      await write(
        join(workingDir, 'libs/telemetry/setup.ts'),
        `(globalThis as any).__setupRan = true;\n`
      );
      await write(
        join(workingDir, 'libs/telemetry/instrumentation.ts'),
        `import './setup';\n(globalThis as any).__instrumentationRan = true;\n`
      );
      await write(
        join(workingDir, 'src/workflows/check.ts'),
        `export async function instrumentationStatus(): Promise<boolean[]> {\n  'use step';\n  return [(globalThis as any).__instrumentationRan === true, (globalThis as any).__setupRan === true];\n}\n`
      );
      await createBuilder(workingDir, {
        instrumentation: './libs/telemetry/instrumentation.ts',
      }).build();
      expect(executeStep(workingDir, 'instrumentationStatus')).toEqual([
        true,
        true,
      ]);
    }
  );

  it(
    'preserves the setup graph while respecting package sideEffects metadata',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      await write(
        join(workingDir, 'package.json'),
        JSON.stringify({ name: 'app', type: 'module', sideEffects: false })
      );
      await write(
        join(workingDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: {
              '@setup/*': ['libs/telemetry/*'],
            },
          },
        })
      );
      await write(
        join(workingDir, 'libs/telemetry/package.json'),
        JSON.stringify({
          name: 'telemetry',
          type: 'module',
          sideEffects: false,
        })
      );
      await write(
        join(workingDir, 'libs/telemetry/reporter.ts'),
        `let configured = 'not configured';
export function configure(value: string) { configured = value; }
export function state() { return configured; }
`
      );
      await write(
        join(workingDir, 'libs/telemetry/nested/alias.ts'),
        `import { configure } from '../reporter';
(globalThis as any).__order ??= [];
(globalThis as any).__order.push('alias');
const unusedRegistration = configure('alias configured');
`
      );
      await symlink(
        join(workingDir, 'libs/telemetry/nested/alias.ts'),
        join(workingDir, 'libs/telemetry/alias-link.ts')
      );
      await write(
        join(workingDir, 'libs/telemetry/nested/register.ts'),
        `(globalThis as any).__order ??= [];
(globalThis as any).__order.push('nested');
`
      );
      await write(
        join(workingDir, 'libs/telemetry/setup.ts'),
        `import './nested/register';
import '@setup/alias-link';
import 'server-only';
import 'vendor-setup';
import 'unrelated';
import './other-package/noop';
(globalThis as any).__order.push('setup');
`
      );
      await write(
        join(workingDir, 'libs/telemetry/other-package/package.json'),
        JSON.stringify({ name: 'nested-package', sideEffects: false })
      );
      await write(
        join(workingDir, 'libs/telemetry/other-package/noop.ts'),
        `(globalThis as any).__order.push('nested-package-should-drop');\n`
      );
      // Third-party modules in the graph must keep SWC's module evaluation,
      // but esbuild must still respect each package's sideEffects metadata.
      await write(
        join(workingDir, 'node_modules/vendor-setup/package.json'),
        JSON.stringify({
          name: 'vendor-setup',
          type: 'module',
          main: 'index.js',
          sideEffects: true,
        })
      );
      await write(
        join(workingDir, 'node_modules/vendor-setup/index.js'),
        `import './setup.js';\nglobalThis.__order.push('vendor-index');\n`
      );
      await write(
        join(workingDir, 'node_modules/vendor-setup/setup.js'),
        `import './deep.js';\nglobalThis.__order.push('vendor-setup');\n`
      );
      await write(
        join(workingDir, 'node_modules/vendor-setup/deep.js'),
        `globalThis.__order.push('vendor-deep');\n`
      );
      await write(
        join(workingDir, 'node_modules/unrelated/package.json'),
        JSON.stringify({
          name: 'unrelated',
          main: 'index.js',
          sideEffects: false,
        })
      );
      await write(
        join(workingDir, 'node_modules/unrelated/index.js'),
        `import './setup.js';\nglobalThis.__order.push('unrelated-should-drop');\n`
      );
      await write(
        join(workingDir, 'node_modules/unrelated/setup.js'),
        `globalThis.__order.push('unrelated-setup-should-drop');\n`
      );
      await write(
        join(workingDir, 'libs/telemetry/instrumentation.ts'),
        `import './setup';
(globalThis as any).__order.push('instrumentation');
`
      );
      await write(
        join(workingDir, 'libs/telemetry/step-only.ts'),
        `(globalThis as any).__order.push('step-only-should-drop');\n`
      );
      await write(
        join(workingDir, 'src/workflows/check.ts'),
        `import '../../libs/telemetry/step-only';
import { state } from '../../libs/telemetry/reporter';
(globalThis as any).__order.push('step');
export async function instrumentationState() {
  'use step';
  return { order: (globalThis as any).__order, reporter: state() };
}
`
      );
      await createBuilder(workingDir, {
        instrumentation: './libs/telemetry/instrumentation.ts',
      }).build();
      expect(executeStep(workingDir, 'instrumentationState')).toEqual({
        order: [
          'nested',
          'alias',
          'vendor-deep',
          'vendor-setup',
          'vendor-index',
          'setup',
          'instrumentation',
          'step',
        ],
        reporter: 'alias configured',
      });
    }
  );

  it('preserves literal hashes when resolving metafile import suffixes', async () => {
    const project = join(workingDir, 'app#1');
    const setup = join(project, 'src/group#1/setup.ts');
    await write(setup, 'export const ready = true;\n');

    expect(
      await resolveMetafileInput(project, 'src/group#1/setup.ts?mode=active#v1')
    ).toBe(realpathSync.native(setup));
  });

  it(
    'resolves a directory instrumentation entry before applying package ownership',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      await write(
        join(workingDir, 'libs/telemetry/package.json'),
        JSON.stringify({
          name: 'telemetry',
          main: 'index.js',
          sideEffects: false,
        })
      );
      await write(
        join(workingDir, 'libs/telemetry/index.js'),
        `import './setup.js';\nglobalThis.__directoryEntry = true;\n`
      );
      await write(
        join(workingDir, 'libs/telemetry/setup.js'),
        `globalThis.__directorySetup = true;\n`
      );
      await write(
        join(workingDir, 'src/workflows/check.ts'),
        `export async function directoryState() {
  'use step';
  return [(globalThis as any).__directoryEntry, (globalThis as any).__directorySetup];
}
`
      );
      const observed: string[] = [];
      await createBuilder(workingDir, {
        instrumentation: './libs/telemetry',
        onAfterTransform: ({ absolutePath }) => {
          observed.push(absolutePath);
        },
      }).build();
      expect(executeStep(workingDir, 'directoryState')).toEqual([true, true]);
      expect(
        observed.filter(
          (path) => path === join(workingDir, 'libs/telemetry/index.js')
        )
      ).toHaveLength(1);
      expect(
        observed.filter(
          (path) => path === join(workingDir, 'libs/telemetry/setup.js')
        )
      ).toHaveLength(1);
    }
  );

  it(
    'preserves setup imports without sideEffects metadata too',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      await write(
        join(workingDir, 'src/instrumentation.ts'),
        `import './setup';\n`
      );
      await write(
        join(workingDir, 'src/setup.ts'),
        `(globalThis as any).__plainSetup = true;\n`
      );
      await write(
        join(workingDir, 'src/workflows/check.ts'),
        `export async function plainState() {
  'use step';
  return (globalThis as any).__plainSetup === true;
}\n`
      );
      await createBuilder(workingDir, {
        instrumentation: './src/instrumentation.ts',
      }).build();
      expect(executeStep(workingDir, 'plainState')).toBe(true);
    }
  );

  it(
    'still removes a workflow-only missing dependency in a shared step module',
    { timeout: BUILD_TIMEOUT },
    async () => {
      const shared = join(workingDir, 'shared.ts');
      await write(
        shared,
        `import { unavailable } from './not-installed';
export async function flow() { 'use workflow'; return unavailable(); }
export async function step() { 'use step'; return 'ok'; }
(globalThis as any).__sharedLoaded = true;
`
      );
      const result = await esbuild.build({
        entryPoints: [shared],
        absWorkingDir: workingDir,
        bundle: true,
        platform: 'node',
        write: false,
        logLevel: 'silent',
        plugins: [
          createSwcPlugin({
            mode: 'step',
            projectRoot: workingDir,
            preserveSideEffectImports: () => true,
          }),
        ],
      });
      expect(result.outputFiles[0].text).toContain('__sharedLoaded');
      expect(result.outputFiles[0].text).not.toContain('not-installed');
    }
  );

  it(
    'honors explicitly external instrumentation imports',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      await write(
        join(workingDir, 'node_modules/external-setup/package.json'),
        JSON.stringify({
          name: 'external-setup',
          type: 'module',
          main: 'index.js',
        })
      );
      await write(
        join(workingDir, 'node_modules/external-setup/index.js'),
        `globalThis.__externalSetup = 'external-executed';\n`
      );
      await write(
        join(workingDir, 'src/instrumentation.ts'),
        `import 'external-setup';\n`
      );
      await write(
        join(workingDir, 'src/workflows/check.ts'),
        `export async function externalState() {
  'use step';
  return (globalThis as any).__externalSetup;
}
`
      );
      await createBuilder(workingDir, {
        instrumentation: './src/instrumentation.ts',
        externalPackages: ['external-setup'],
      }).build();
      const bundle = await readFile(
        join(getFlowFuncDir(workingDir), 'index.mjs'),
        'utf8'
      );
      expect(bundle).toMatch(/(?:from\s*|import\s*)["']external-setup["']/);
      expect(executeStep(workingDir, 'externalState')).toBe(
        'external-executed'
      );
    }
  );

  it(
    'resolves optional static imports according to esbuild external rules',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      await write(
        join(workingDir, 'node_modules/vendor/package.json'),
        JSON.stringify({
          name: 'vendor',
          type: 'module',
          main: 'index.js',
          sideEffects: false,
        })
      );
      await write(
        join(workingDir, 'node_modules/vendor/index.js'),
        `export { value } from './used.js';\nexport { unused } from './unused.js';\n`
      );
      await write(
        join(workingDir, 'node_modules/vendor/used.js'),
        `export const value = 'ready';\n`
      );
      await write(
        join(workingDir, 'node_modules/vendor/unused.js'),
        `import 'missing-optional';\nexport const unused = true;\n`
      );
      await write(
        join(workingDir, 'src/instrumentation.ts'),
        `import { value } from 'vendor';\n(globalThis as any).__setupValue = value;\n`
      );
      await write(
        join(workingDir, 'src/workflows/check.ts'),
        `export async function setupValue() {
  'use step';
  return (globalThis as any).__setupValue;
}\n`
      );

      await expect(
        createBuilder(workingDir, {
          instrumentation: './src/instrumentation.ts',
        }).build()
      ).rejects.toThrow(/missing-optional/);
      await createBuilder(workingDir, {
        instrumentation: './src/instrumentation.ts',
        externalPackages: ['missing-optional'],
      }).build();
      expect(executeStep(workingDir, 'setupValue')).toBe('ready');
      const bundle = await readFile(
        join(getFlowFuncDir(workingDir), 'index.mjs'),
        'utf8'
      );
      expect(bundle).not.toContain('missing-optional');
    }
  );

  it(
    'rejects an explicitly externalized instrumentation module',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      const instrumentation = join(workingDir, 'src/instrumentation.ts');
      await write(instrumentation, 'globalThis.__instrumented = true;\n');
      await write(
        join(workingDir, 'src/workflows/noop.ts'),
        `export async function noop() { 'use step'; return 'ok'; }\n`
      );

      await expect(
        createBuilder(workingDir, {
          instrumentation: './src/instrumentation.ts',
          externalPackages: [instrumentation],
        }).build()
      ).rejects.toThrow(/instrumentation module.*marked external/i);
    }
  );

  it(
    'fails the build when the instrumentation module does not exist',
    { timeout: BUILD_TIMEOUT },
    async () => {
      await writeWorkflowRuntimeStub(workingDir);
      await write(
        join(workingDir, 'src/workflows/noop.ts'),
        `export async function noop(): Promise<string> {
  'use step';
  return 'ok';
}
`
      );

      await expect(
        createBuilder(workingDir, {
          instrumentation: './src/missing-instrumentation.ts',
        }).build()
      ).rejects.toThrow(/missing-instrumentation/);
    }
  );
});

describe('WORKFLOW_VM=quickjs-compact', () => {
  let workingDir: string;

  beforeEach(async () => {
    workingDir = mkdtempSync(join(realpathSync(tmpdir()), 'workflow-vercel-'));
    await writeWorkflowRuntimeStub(workingDir);
    await write(
      join(workingDir, 'node_modules/workflow/runtime.js'),
      `export function workflowEntrypoint(workflowCode, options) {
  globalThis.__route = { workflowCode, options };
  return async function POST() { return new Response(null, { status: 204 }); };
}
`
    );
    await write(
      join(workingDir, 'node_modules/workflow/runtime/compact-quickjs.js'),
      `export { loadCompactQuickJSEngine } from ${JSON.stringify(
        fileURLToPath(
          import.meta.resolve('@workflow/core/runtime/compact-quickjs')
        )
      )};
`
    );
    await write(
      join(workingDir, 'src/workflows/greet.ts'),
      `export async function greet(name: string): Promise<string> {
  'use step';
  return \`hello \${name}\`;
}

export async function greetWorkflow(): Promise<string> {
  'use workflow';
  return greet('world');
}
`
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(workingDir, { recursive: true, force: true });
  });

  const readRoute = () =>
    readFile(join(getFlowFuncDir(workingDir), 'index.mjs'), 'utf8');

  it(
    'leaves the compact engine out of other builds',
    { timeout: BUILD_TIMEOUT },
    async () => {
      vi.stubEnv('WORKFLOW_VM', 'quickjs');
      await createBuilder(workingDir).build();
      expect(await readRoute()).not.toContain('ompactQuickJS');
    }
  );

  it(
    'embeds the engine and no compiled bundle in development',
    { timeout: BUILD_TIMEOUT },
    async () => {
      vi.stubEnv('WORKFLOW_VM', 'quickjs-compact');
      vi.stubEnv('NODE_ENV', 'development');
      await createBuilder(workingDir).build();
      const route = await readRoute();
      expect(route).toContain('loadEngine');
      expect(route).not.toContain('image:');
    }
  );

  it(
    'embeds the engine and a compiled bundle that a new process starts from',
    { timeout: BUILD_TIMEOUT },
    async () => {
      vi.stubEnv('WORKFLOW_VM', 'quickjs-compact');
      await createBuilder(workingDir).build();

      const core = (file: string) =>
        JSON.stringify(
          new URL(file, import.meta.resolve('@workflow/core/runtime')).href
        );
      const script = `
        import { createRequire } from 'node:module';
        import { pathToFileURL } from 'node:url';
        await import(${JSON.stringify(pathToFileURL(join(getFlowFuncDir(workingDir), 'index.mjs')).href)});
        const { workflowCode, options } = globalThis.__route;
        const { workflowEntrypoint } = await import(${core('./runtime.js')});
        const { getCompactQuickJSEngine } = await import(${core('./runtime/quickjs-precompiled.js')});
        const { startQuickJSWorkflow } = await import(${core('./runtime/quickjs-runtime.js')});
        const { QuickJS } = await import(pathToFileURL(createRequire(${core('./runtime.js')}).resolve('quickjs-wasi')).href);
        const { serialize } = await import(${core('./serialization/workflow-vm.js')});
        workflowEntrypoint(workflowCode, options);
        const workflowId = workflowCode.match(/workflow[/]{2}[^"']*greetWorkflow/)[0];
        const run = {
          runId: 'wrun_01ARZ3NDEK0000000000000001', deploymentId: 'dpl', workflowName: workflowId,
          status: 'running', startedAt: new Date(0), createdAt: new Date(0), updatedAt: new Date(0), specVersion: 2,
        };
        let compiled = 0;
        const { loadContinuationCode } = QuickJS.prototype;
        QuickJS.prototype.loadContinuationCode = function (...args) {
          compiled++;
          return loadContinuationCode.apply(this, args);
        };
        const session = await startQuickJSWorkflow({
          compactEngine: await getCompactQuickJSEngine(), workflowCode, workflowId, workflowRun: run,
          events: [{ eventId: 'e', runId: run.runId, createdAt: new Date(0), eventType: 'run_created', eventData: { input: serialize([]) } }],
        });
        const steps = session.result.suspended?.pendingOperations.map((op) => op.stepId);
        process.stdout.write(JSON.stringify({ compiled, steps, failed: session.result.failed }));
        process.exit(0);`;
      const output = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          encoding: 'utf8',
        })
      );
      expect(output.failed).toBeUndefined();
      expect(output.compiled).toBe(0);
      expect(output.steps).toEqual([expect.stringContaining('greet')]);
    }
  );
});
