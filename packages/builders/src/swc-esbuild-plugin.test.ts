import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as esbuild from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { applySwcTransformMock } = vi.hoisted(() => ({
  applySwcTransformMock: vi.fn(),
}));

vi.mock('./apply-swc-transform.js', () => ({
  applySwcTransform: applySwcTransformMock,
}));

import {
  createDiscoverEntriesPlugin,
  importParents,
} from './discover-entries-esbuild-plugin.js';
import { createSwcPlugin } from './swc-esbuild-plugin.js';

const realTmpdir = realpathSync(tmpdir());

function writeFile(path: string, contents = ''): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf-8');
}

describe('createSwcPlugin externalizeNonSteps', () => {
  let testRoot: string;

  beforeEach(() => {
    testRoot = mkdtempSync(join(realTmpdir, 'workflow-swc-plugin-'));
    importParents.clear();
    applySwcTransformMock.mockReset();
    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );
  });

  afterEach(() => {
    importParents.clear();
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('reports authoritative transform results to an optional observer', async () => {
    const srcDir = join(testRoot, 'src');
    const stepFile = join(srcDir, 'step.ts');
    const source = 'export const value = 42;';
    const workflowManifest = {
      steps: {
        'src/step.ts': {
          value: {
            stepId: 'step//src/step//value',
          },
        },
      },
    };
    const onAfterTransform = vi.fn();

    writeFile(stepFile, source);
    applySwcTransformMock.mockResolvedValue({
      code: `${source}\n/* transformed */`,
      workflowManifest,
    });

    await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir: join(testRoot, 'out'),
      bundle: true,
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          onAfterTransform,
        }),
      ],
    });

    expect(onAfterTransform).toHaveBeenCalledOnce();
    expect(onAfterTransform).toHaveBeenCalledWith({
      mode: 'step',
      filename: 'src/step.ts',
      absolutePath: stepFile,
      source,
      code: `${source}\n/* transformed */`,
      workflowManifest,
    });
  });

  it('awaits asynchronous transform observers', async () => {
    const stepFile = join(testRoot, 'src', 'step.ts');
    let markObserverStarted: () => void = () => {};
    let releaseObserver: () => void = () => {};
    const observerStarted = new Promise<void>((resolve) => {
      markObserverStarted = resolve;
    });
    const observerBlocked = new Promise<void>((resolve) => {
      releaseObserver = resolve;
    });
    let buildCompleted = false;

    writeFile(stepFile, 'export const value = 42;');

    const build = esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir: join(testRoot, 'out'),
      bundle: true,
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          onAfterTransform: async () => {
            markObserverStarted();
            await observerBlocked;
          },
        }),
      ],
    });
    void build.then(() => {
      buildCompleted = true;
    });

    await observerStarted;
    await Promise.resolve();
    expect(buildCompleted).toBe(false);

    releaseObserver();
    await build;
    expect(buildCompleted).toBe(true);
  });

  it('fails the build when a transform observer throws', async () => {
    const stepFile = join(testRoot, 'src', 'step.ts');

    writeFile(stepFile, 'export const value = 42;');

    await expect(
      esbuild.build({
        entryPoints: [stepFile],
        absWorkingDir: testRoot,
        outdir: join(testRoot, 'out'),
        bundle: true,
        write: false,
        plugins: [
          createSwcPlugin({
            mode: 'step',
            entriesToBundle: [stepFile],
            onAfterTransform: () => {
              throw new Error('transform observer failed');
            },
          }),
        ],
      })
    ).rejects.toThrow(/transform observer failed/);
  });

  it('fails the build when two files emit the same step id', async () => {
    const srcDir = join(testRoot, 'src');
    const firstStepFile = join(srcDir, 'confirmation.ts');
    const secondStepFile = join(srcDir, 'reschedule.ts');
    const onAfterTransform = vi.fn();

    writeFile(firstStepFile, `export const first = true;`);
    writeFile(secondStepFile, `export const second = true;`);

    applySwcTransformMock.mockImplementation(
      async (filename: string, source: string) => ({
        code: source,
        workflowManifest: {
          steps: {
            [filename]: {
              sendMessage: {
                stepId: 'step//shared-package@1.0.0//sendMessage',
              },
            },
          },
        },
      })
    );

    await expect(
      esbuild.build({
        entryPoints: [firstStepFile, secondStepFile],
        absWorkingDir: testRoot,
        outdir: join(testRoot, 'out'),
        bundle: true,
        format: 'esm',
        platform: 'node',
        write: false,
        plugins: [
          createSwcPlugin({
            mode: 'step',
            onAfterTransform,
          }),
        ],
      })
    ).rejects.toThrow(/Duplicate workflow step ID/);
    expect(onAfterTransform).toHaveBeenCalledOnce();
  });

  it('deduplicates identical pnpm peer-variant copies emitting the same step id', async () => {
    // pnpm materializes the same package version once per peer-dependency
    // resolution. Both copies are byte-identical and generate the same
    // canonical step ID, which must not fail the build.
    const source = `export const sendMessage = true;`;
    const firstCopy = join(
      testRoot,
      'node_modules/.pnpm/shared-package@1.0.0_peer-a@1.0.0/node_modules/shared-package/index.ts'
    );
    const secondCopy = join(
      testRoot,
      'node_modules/.pnpm/shared-package@1.0.0_peer-b@2.0.0/node_modules/shared-package/index.ts'
    );
    const onAfterTransform = vi.fn();
    const workflowManifest = {};

    writeFile(firstCopy, source);
    writeFile(secondCopy, source);

    applySwcTransformMock.mockImplementation(
      async (filename: string, fileSource: string) => ({
        code: fileSource,
        workflowManifest: {
          steps: {
            [filename]: {
              sendMessage: {
                stepId: 'step//shared-package@1.0.0//sendMessage',
              },
            },
          },
        },
      })
    );

    const result = await esbuild.build({
      entryPoints: [firstCopy, secondCopy],
      absWorkingDir: testRoot,
      outdir: join(testRoot, 'out'),
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          workflowManifest,
          onAfterTransform,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    expect(onAfterTransform).toHaveBeenCalledTimes(2);
    // Both copies stay in the manifest under the same step ID.
    const steps = (
      workflowManifest as {
        steps?: Record<string, Record<string, { stepId: string }>>;
      }
    ).steps;
    expect(Object.keys(steps ?? {})).toHaveLength(2);
    for (const entries of Object.values(steps ?? {})) {
      expect(entries.sendMessage.stepId).toBe(
        'step//shared-package@1.0.0//sendMessage'
      );
    }
  });

  it('fails the build when pnpm-style copies with different contents emit the same step id', async () => {
    const firstCopy = join(
      testRoot,
      'node_modules/.pnpm/shared-package@1.0.0_peer-a@1.0.0/node_modules/shared-package/index.ts'
    );
    const secondCopy = join(
      testRoot,
      'node_modules/.pnpm/shared-package@1.0.0_peer-b@2.0.0/node_modules/shared-package/index.ts'
    );

    writeFile(firstCopy, `export const sendMessage = 1;`);
    writeFile(secondCopy, `export const sendMessage = 2;`);

    applySwcTransformMock.mockImplementation(
      async (filename: string, fileSource: string) => ({
        code: fileSource,
        workflowManifest: {
          steps: {
            [filename]: {
              sendMessage: {
                stepId: 'step//shared-package@1.0.0//sendMessage',
              },
            },
          },
        },
      })
    );

    await expect(
      esbuild.build({
        entryPoints: [firstCopy, secondCopy],
        absWorkingDir: testRoot,
        outdir: join(testRoot, 'out'),
        bundle: true,
        format: 'esm',
        platform: 'node',
        write: false,
        plugins: [
          createSwcPlugin({
            mode: 'step',
          }),
        ],
      })
    ).rejects.toThrow(/Duplicate workflow step ID/);
  });

  it('fails the build when two files emit the same workflow id', async () => {
    const srcDir = join(testRoot, 'src');
    const firstWorkflowFile = join(srcDir, 'confirmation.ts');
    const secondWorkflowFile = join(srcDir, 'reschedule.ts');

    writeFile(firstWorkflowFile, `export const first = true;`);
    writeFile(secondWorkflowFile, `export const second = true;`);

    applySwcTransformMock.mockImplementation(
      async (filename: string, source: string) => ({
        code: source,
        workflowManifest: {
          workflows: {
            [filename]: {
              sendMessage: {
                workflowId: 'workflow//shared-package@1.0.0//sendMessage',
              },
            },
          },
        },
      })
    );

    await expect(
      esbuild.build({
        entryPoints: [firstWorkflowFile, secondWorkflowFile],
        absWorkingDir: testRoot,
        outdir: join(testRoot, 'out'),
        bundle: true,
        format: 'esm',
        platform: 'node',
        write: false,
        plugins: [
          createSwcPlugin({
            mode: 'workflow',
          }),
        ],
      })
    ).rejects.toThrow(/Duplicate workflow ID/);
  });

  it.each([
    { inputExt: '.ts', outputExt: '.js' },
    { inputExt: '.tsx', outputExt: '.js' },
    { inputExt: '.mts', outputExt: '.mjs' },
    { inputExt: '.cts', outputExt: '.cjs' },
  ])('rewrites externalized $inputExt imports to $outputExt when rewriteTsExtensions is enabled', async ({
    inputExt,
    outputExt,
  }) => {
    const outdir = join(testRoot, 'out');
    const srcDir = join(testRoot, 'src');
    const stepFile = join(srcDir, 'step.ts');

    writeFile(join(srcDir, `dep${inputExt}`), 'export const dep = {};');
    writeFile(stepFile, `import { dep } from './dep';\nconsole.log(dep);`);

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
          rewriteTsExtensions: true,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    expect(output).toContain(`/dep${outputExt}`);
    expect(output).not.toContain(`/dep${inputExt}`);
  });

  it('bundles path-aliased project-local imports inline', async () => {
    // Aliased project-local files must be bundled inline (not externalized
    // as relative paths) because their source on disk may contain further
    // alias imports that Node's ESM loader cannot resolve at runtime.
    // See packages/builders/src/swc-esbuild-plugin.ts for full reasoning.
    const outdir = join(testRoot, 'out');
    const srcDir = join(testRoot, 'src');
    const libDir = join(srcDir, 'lib');
    const stepFile = join(srcDir, 'step.ts');

    writeFile(
      join(libDir, 'config.ts'),
      'export const config = { value: "hello-from-config" };'
    );
    writeFile(
      stepFile,
      `import { config } from '@/lib/config';\nconsole.log(config);`
    );

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      alias: { '@': srcDir },
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
          rewriteTsExtensions: true,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    // The aliased helper should be bundled inline (its content is in the
    // output), not externalized as a relative path or left as a bare alias.
    expect(output).toContain('hello-from-config');
    expect(output).not.toContain('@/lib/config');
    expect(output).not.toMatch(/from\s+["'][^"']*\/lib\/config\.(js|ts)["']/);
  });

  it('bundles transitive aliased imports inside aliased helpers (Mux self-referencing package regression)', async () => {
    // Regression test for https://github.com/muxinc/ai/pull/193.
    //
    // A package self-references its own subpath via tsconfig `paths` (e.g.
    // `@my-pkg/lib/foo` → `src/lib/foo.ts`). A step file imports a helper
    // via the alias, and that helper imports another helper via the alias.
    //
    // Previously the helpers were externalized as relative paths, but their
    // source on disk still contained `import "@my-pkg/lib/..."`. At runtime,
    // Node's ESM loader didn't know about tsconfig paths, fell through to
    // the package's `exports` map, and threw `Package subpath ... is not
    // defined by "exports"`.
    //
    // With the fix, aliased project-local files are bundled inline, so
    // their alias imports are resolved at build time.
    const outdir = join(testRoot, 'out');
    const srcDir = join(testRoot, 'src');
    const libDir = join(srcDir, 'lib');
    const stepFile = join(srcDir, 'step.ts');

    writeFile(
      join(libDir, 'providers.ts'),
      'export const providerName = "anthropic";'
    );
    writeFile(
      join(libDir, 'client-factory.ts'),
      // Helper uses the same alias to reach a sibling — this is the case
      // that broke the Mux build with workflow >= 4.2.0-beta.78.
      `import { providerName } from '@my-pkg/lib/providers';
export const client = { provider: providerName };`
    );
    writeFile(
      stepFile,
      `import { client } from '@my-pkg/lib/client-factory';\nconsole.log(client);`
    );

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      alias: { '@my-pkg': srcDir },
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
          rewriteTsExtensions: true,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    // Both helpers should be bundled inline — no aliased specifiers should
    // leak into the output, where Node's ESM loader would choke on them.
    expect(output).toContain('anthropic');
    expect(output).not.toContain('@my-pkg/lib/providers');
    expect(output).not.toContain('@my-pkg/lib/client-factory');
  });

  it('does not relativize Node.js builtin imports', async () => {
    const outdir = join(testRoot, 'out');
    const srcDir = join(testRoot, 'src');
    const stepFile = join(srcDir, 'step.ts');

    writeFile(
      stepFile,
      `import { createHash } from 'crypto';\nimport { join } from 'node:path';\nconsole.log(createHash, join);`
    );

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    // Builtins should remain as bare specifiers, not relativized paths
    expect(output).toMatch(/from\s+["']crypto["']/);
    expect(output).toMatch(/from\s+["']node:path["']/);
    expect(output).not.toMatch(/from\s+["']\..*crypto["']/);
    expect(output).not.toMatch(/from\s+["']\..*node:path["']/);
  });

  it('does not externalize aliased imports that resolve into node_modules', async () => {
    const outdir = join(testRoot, 'out');
    const srcDir = join(testRoot, 'src');
    const stepFile = join(srcDir, 'step.ts');
    const nodeModulesDir = join(testRoot, 'node_modules', 'some-pkg');

    writeFile(join(nodeModulesDir, 'index.js'), 'export const pkg = "hello";');
    writeFile(stepFile, `import { pkg } from '@pkg';\nconsole.log(pkg);`);

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      alias: { '@pkg': join(nodeModulesDir, 'index.js') },
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    // Should be bundled (inlined), not externalized as a relative node_modules path
    expect(output).toContain('hello');
    expect(output).not.toMatch(/from\s+["'].*node_modules/);
  });

  it('externalizes nested bare package imports that only resolve from a bundled package', async () => {
    const outdir = join(testRoot, 'out');
    const srcDir = join(testRoot, 'src');
    const stepFile = join(srcDir, 'step.ts');
    const parentPkgDir = join(testRoot, 'node_modules', 'parent-pkg');
    const parentPkgIndex = join(parentPkgDir, 'index.js');
    const nativePkgDir = join(parentPkgDir, 'node_modules', 'optional-native');

    writeFile(
      join(parentPkgDir, 'package.json'),
      JSON.stringify({ name: 'parent-pkg', main: 'index.js' })
    );
    writeFile(
      parentPkgIndex,
      `const native = require('optional-native');\nexports.value = native.value;`
    );
    writeFile(
      join(nativePkgDir, 'package.json'),
      JSON.stringify({ name: 'optional-native', main: 'binding.node' })
    );
    writeFile(join(nativePkgDir, 'binding.node'), '');
    writeFile(
      stepFile,
      `import { value } from 'parent-pkg';\nconsole.log(value);`
    );

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile, parentPkgIndex],
          outdir,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    expect(output).toContain('optional-native');
    expect(output).not.toContain('binding.node');
  });

  it.each([
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
  ])('preserves externalized %s extensions by default', async (inputExt) => {
    const outdir = join(testRoot, 'out');
    const srcDir = join(testRoot, 'src');
    const stepFile = join(srcDir, 'step.ts');

    writeFile(join(srcDir, `dep${inputExt}`), 'export const dep = {};');
    writeFile(stepFile, `import { dep } from './dep';\nconsole.log(dep);`);

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    expect(output).toContain(`/dep${inputExt}`);
  });

  it('bundles transitive local TypeScript dependencies with extensionless imports', async () => {
    const outdir = join(testRoot, 'out');
    const stepFile = join(testRoot, 'server', 'workflows', 'my-workflow.ts');
    const constantsFile = join(testRoot, 'shared', 'constants.ts');
    const helpersFile = join(testRoot, 'shared', 'helpers.ts');

    writeFile(helpersFile, `export const HELPER_VALUE = "from-helper";`);
    writeFile(
      constantsFile,
      `import { HELPER_VALUE } from './helpers';\nexport const CATEGORIES = [HELPER_VALUE];`
    );
    writeFile(
      stepFile,
      `import { CATEGORIES } from '../../shared/constants';\nexport async function myStep() {\n  'use step';\n  return CATEGORIES[0];\n}`
    );

    const state = {
      discoveredSteps: new Set<string>(),
      discoveredWorkflows: new Set<string>(),
      discoveredSerdeFiles: new Set<string>(),
    };
    await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      resolveExtensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
      plugins: [createDiscoverEntriesPlugin(state, testRoot)],
    });

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      resolveExtensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
          bundleTransitiveLocalStepDependencies: true,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    expect(output).toContain('from-helper');
    expect(output).not.toMatch(/from\s+["'][^"']*shared\/constants/);
    expect(output).not.toMatch(/from\s+["'][^"']*shared\/helpers/);
  });

  it('externalizes transitive local TypeScript dependencies by default', async () => {
    const outdir = join(testRoot, 'out');
    const stepFile = join(testRoot, 'server', 'workflows', 'my-workflow.ts');
    const constantsFile = join(testRoot, 'shared', 'constants.ts');
    const helpersFile = join(testRoot, 'shared', 'helpers.ts');

    writeFile(helpersFile, `export const HELPER_VALUE = "from-helper";`);
    writeFile(
      constantsFile,
      `import { HELPER_VALUE } from './helpers';\nexport const CATEGORIES = [HELPER_VALUE];`
    );
    writeFile(
      stepFile,
      `import { CATEGORIES } from '../../shared/constants';\nexport async function myStep() {\n  'use step';\n  return CATEGORIES[0];\n}`
    );

    const state = {
      discoveredSteps: new Set<string>(),
      discoveredWorkflows: new Set<string>(),
      discoveredSerdeFiles: new Set<string>(),
    };
    await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      resolveExtensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
      plugins: [createDiscoverEntriesPlugin(state, testRoot)],
    });

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      resolveExtensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    expect(output).not.toContain('from-helper');
    expect(output).toMatch(/from\s+["'][^"']*shared\/constants\.ts["']/);
  });

  it('keeps ordinary package dependencies external when reachable from a bundled step', async () => {
    const outdir = join(testRoot, 'out');
    const stepFile = join(testRoot, 'server', 'workflows', 'my-workflow.ts');
    const pkgDir = join(testRoot, 'node_modules', 'plain-pkg');
    const pkgIndex = join(pkgDir, 'index.js');

    writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'plain-pkg', main: 'index.js' })
    );
    writeFile(pkgIndex, `export const value = "from-package";`);
    writeFile(
      stepFile,
      `import { value } from 'plain-pkg';\nexport async function myStep() {\n  'use step';\n  return value;\n}`
    );

    const state = {
      discoveredSteps: new Set<string>(),
      discoveredWorkflows: new Set<string>(),
      discoveredSerdeFiles: new Set<string>(),
    };
    await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [createDiscoverEntriesPlugin(state, testRoot)],
    });

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
          bundleTransitiveLocalStepDependencies: true,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    expect(output).toMatch(/from\s+["']plain-pkg["']/);
    expect(output).not.toContain('from-package');
  });

  it('bundles package parents when they lead to discovered workflow-related entries', async () => {
    const outdir = join(testRoot, 'out');
    const stepFile = join(testRoot, 'server', 'workflows', 'my-workflow.ts');
    const pkgDir = join(testRoot, 'node_modules', 'workflow-pkg');
    const pkgIndex = join(pkgDir, 'index.js');
    const pkgSerde = join(pkgDir, 'serde.js');

    writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'workflow-pkg', main: 'index.js' })
    );
    writeFile(pkgSerde, `export const value = "from-serde";`);
    writeFile(pkgIndex, `export { value } from './serde.js';`);
    writeFile(
      stepFile,
      `import { value } from 'workflow-pkg';\nexport async function myStep() {\n  'use step';\n  return value;\n}`
    );

    const state = {
      discoveredSteps: new Set<string>(),
      discoveredWorkflows: new Set<string>(),
      discoveredSerdeFiles: new Set<string>(),
    };
    await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [createDiscoverEntriesPlugin(state, testRoot)],
    });

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile, pkgSerde],
          outdir,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    expect(output).toContain('from-serde');
    expect(output).not.toMatch(/from\s+["']workflow-pkg["']/);
  });

  describe('package.json subpath imports that lead to a bundled entry', () => {
    let outdir: string;
    let stepFile: string;
    let serdeFile: string;

    beforeEach(async () => {
      outdir = join(testRoot, 'out');
      stepFile = join(testRoot, 'src', 'workflows', 'my-workflow.ts');
      serdeFile = join(testRoot, 'src', 'lib', 'server', 'emails', 'serde.ts');
      const emailsIndex = join(
        testRoot,
        'src',
        'lib',
        'server',
        'emails',
        'index.ts'
      );

      writeFile(
        join(testRoot, 'package.json'),
        JSON.stringify({ imports: { '#lib/*': './src/lib/*' } })
      );
      writeFile(serdeFile, `export const value = "from-serde";`);
      writeFile(emailsIndex, `export { value } from './serde';`);
      writeFile(
        stepFile,
        `import { value } from '#lib/server/emails';\nexport async function myStep() {\n  'use step';\n  return value;\n}`
      );

      // Record that the emails module leads to the serde file, as discovery
      // does when it walks the app's files.
      await esbuild.build({
        entryPoints: [emailsIndex],
        absWorkingDir: testRoot,
        bundle: true,
        format: 'esm',
        platform: 'node',
        write: false,
        plugins: [
          createDiscoverEntriesPlugin(
            {
              discoveredSteps: new Set<string>(),
              discoveredWorkflows: new Set<string>(),
              discoveredSerdeFiles: new Set<string>(),
            },
            testRoot
          ),
        ],
      });
    });

    function buildStep(external?: string[]) {
      return esbuild.build({
        entryPoints: [stepFile],
        absWorkingDir: testRoot,
        outdir,
        bundle: true,
        format: 'esm',
        platform: 'node',
        write: false,
        logLevel: 'silent',
        external,
        plugins: [
          createSwcPlugin({
            mode: 'step',
            entriesToBundle: [stepFile, serdeFile],
            outdir,
          }),
        ],
      });
    }

    it('keeps the import when it matches an external pattern', async () => {
      const result = await buildStep(['#lib/*']);

      expect(result.errors).toHaveLength(0);
      const output = result.outputFiles[0].text;
      expect(output).toMatch(/from\s+["']#lib\/server\/emails["']/);
      expect(output).not.toContain('from-serde');
    });

    it('fails to resolve an extensionless import without the external', async () => {
      await expect(buildStep()).rejects.toThrow(
        /Could not resolve "#lib\/server\/emails"/
      );
    });
  });

  it('picks up import graph changes on rebuild', async () => {
    const outdir = join(testRoot, 'out');
    const stepFile = join(testRoot, 'server', 'workflows', 'my-workflow.ts');
    const pkgDir = join(testRoot, 'node_modules', 'workflow-pkg');
    const pkgIndex = join(pkgDir, 'index.js');
    const pkgSerde = join(pkgDir, 'serde.js');

    writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'workflow-pkg', main: 'index.js' })
    );
    writeFile(pkgSerde, `export const value = "from-serde";`);
    writeFile(pkgIndex, `export const value = "from-index";`);
    writeFile(
      stepFile,
      `import { value } from 'workflow-pkg';\nexport async function myStep() {\n  'use step';\n  return value;\n}`
    );

    const discover = () =>
      esbuild.build({
        entryPoints: [stepFile],
        absWorkingDir: testRoot,
        bundle: true,
        format: 'esm',
        platform: 'node',
        write: false,
        plugins: [
          createDiscoverEntriesPlugin(
            {
              discoveredSteps: new Set<string>(),
              discoveredWorkflows: new Set<string>(),
              discoveredSerdeFiles: new Set<string>(),
            },
            testRoot
          ),
        ],
      });
    const ctx = await esbuild.context({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile, pkgSerde],
          outdir,
        }),
      ],
    });

    try {
      await discover();
      const before = (await ctx.rebuild()).outputFiles[0].text;
      expect(before).toMatch(/from\s+["']workflow-pkg["']/);

      writeFile(pkgIndex, `export { value } from './serde.js';`);
      await discover();
      const after = (await ctx.rebuild()).outputFiles[0].text;
      expect(after).toContain('from-serde');
      expect(after).not.toMatch(/from\s+["']workflow-pkg["']/);
    } finally {
      await ctx.dispose();
    }
  });

  function writeJose(dir: string, major: number): void {
    writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'jose',
        version: `${major}.0.0`,
        main: 'index.js',
      })
    );
    writeFile(join(dir, 'index.js'), `exports.version = 'jose-${major}';`);
  }

  function writeOidc(dir: string): string {
    const index = join(dir, 'index.js');
    writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'oidc', main: 'index.js' })
    );
    writeFile(index, `exports.version = require('jose').version;`);
    return index;
  }

  function link(target: string, path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path, 'dir');
  }

  function npmLayout(root: string, nestedMajor: number): string {
    const modules = join(root, 'node_modules');
    writeJose(join(modules, 'jose'), 6);
    if (nestedMajor !== 6) {
      writeJose(join(modules, 'oidc', 'node_modules', 'jose'), nestedMajor);
    }
    return writeOidc(join(modules, 'oidc'));
  }

  function pnpmLayout(root: string, nestedMajor: number): string {
    const modules = join(root, 'node_modules');
    const store = join(modules, '.pnpm');
    const oidcModules = join(store, 'oidc@1.0.0', 'node_modules');
    for (const major of new Set([6, nestedMajor])) {
      writeJose(
        join(store, `jose@${major}.0.0`, 'node_modules', 'jose'),
        major
      );
    }
    link(
      join(store, `jose@${nestedMajor}.0.0`, 'node_modules', 'jose'),
      join(oidcModules, 'jose')
    );
    link(
      join(store, 'jose@6.0.0', 'node_modules', 'jose'),
      join(modules, 'jose')
    );
    link(join(oidcModules, 'oidc'), join(modules, 'oidc'));
    return writeOidc(join(oidcModules, 'oidc'));
  }

  async function buildStepImportingOidc(
    layout: (root: string, nestedMajor: number) => string,
    nestedMajor: number
  ): Promise<string> {
    const outdir = join(testRoot, 'out');
    const stepFile = join(testRoot, 'src', 'step.ts');
    const oidcIndex = layout(testRoot, nestedMajor);
    writeFile(
      stepFile,
      `import { version } from 'oidc';\nconsole.log(version);`
    );

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile, realpathSync(oidcIndex)],
          outdir,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    return result.outputFiles[0].text;
  }

  it.each([
    ['npm', npmLayout],
    ['pnpm', pnpmLayout],
  ])('bundles the copy a dependency declares when the project root has another major (%s layout)', async (_name, layout) => {
    const output = await buildStepImportingOidc(layout, 5);

    expect(output).toContain('jose-5');
    expect(output).not.toContain('jose-6');
    expect(output).not.toMatch(/["']jose["']/);
  });

  it.each([
    ['npm', npmLayout],
    ['pnpm', pnpmLayout],
  ])('keeps a dependency import external when it shares the project root copy (%s layout)', async (_name, layout) => {
    const output = await buildStepImportingOidc(layout, 6);

    expect(output).toMatch(/["']jose["']/);
    expect(output).not.toContain('jose-6');
  });

  it('keeps a bare import external when only the project root can resolve it', async () => {
    // A workspace package outside the project imports a package that only
    // the app installs, so resolving from the importer finds nothing.
    const appRoot = join(testRoot, 'apps', 'app');
    const outdir = join(appRoot, 'out');
    const stepFile = join(testRoot, 'packages', 'agent', 'src', 'step.ts');
    writeFile(
      join(appRoot, 'node_modules', 'app-only', 'package.json'),
      JSON.stringify({ name: 'app-only', main: 'index.js' })
    );
    writeFile(
      join(appRoot, 'node_modules', 'app-only', 'index.js'),
      `exports.value = 'app-only-value';`
    );
    writeFile(
      stepFile,
      `import { value } from 'app-only';\nexport async function myStep() {\n  'use step';\n  return value;\n}`
    );

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: appRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile],
          outdir,
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    expect(output).toMatch(/from\s+["']app-only["']/);
    expect(output).not.toContain('app-only-value');
  });
});

describe('createSwcPlugin sideEffectEntries', () => {
  let testRoot: string;

  beforeEach(() => {
    testRoot = mkdtempSync(join(realTmpdir, 'workflow-swc-plugin-'));
    applySwcTransformMock.mockReset();
  });

  afterEach(() => {
    rmSync(testRoot, { recursive: true, force: true });
  });

  /**
   * Helper: creates a fake node_modules package with `"sideEffects": false`
   * in its package.json and a single entry file that exports a side-effectful
   * registration call (simulating what the SWC transform produces).
   */
  function createSideEffectsFalsePackage(
    packageName: string,
    entryCode: string
  ): string {
    const pkgDir = join(testRoot, 'node_modules', packageName);
    writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: packageName,
        version: '1.0.0',
        sideEffects: false,
        main: 'index.js',
      })
    );
    const entryPath = join(pkgDir, 'index.js');
    writeFile(entryPath, entryCode);
    return entryPath;
  }

  it('preserves bare imports of sideEffectEntries packages when bundling without entriesToBundle', async () => {
    const sideEffectCode =
      'globalThis.__registered = globalThis.__registered || [];\nglobalThis.__registered.push("my-pkg");';
    const entryPath = createSideEffectsFalsePackage(
      'my-side-effect-pkg',
      sideEffectCode
    );

    // SWC mock: return the code unchanged (the side effects are already there)
    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );

    const result = await esbuild.build({
      stdin: {
        contents: `import 'my-side-effect-pkg';`,
        resolveDir: testRoot,
        sourcefile: 'virtual-entry.js',
        loader: 'js',
      },
      absWorkingDir: testRoot,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      write: false,
      treeShaking: true,
      logLevel: 'silent',
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          sideEffectEntries: [entryPath],
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    // The registration code should be present in the bundle
    expect(output).toContain('__registered');
  });

  it.each([
    ['without', []],
    ['with', ['side-effect-entry']],
  ])('resolves extensionless package.json subpath imports in workflow mode %s sideEffectEntries', async (_, sideEffectEntries) => {
    // Node, and so esbuild, give subpath-import targets no extension or
    // index lookup. Vite does both, and SvelteKit 3 apps rely on it for
    // `#lib`.
    writeFile(
      join(testRoot, 'package.json'),
      JSON.stringify({ imports: { '#lib/*': './src/lib/*' } })
    );
    writeFile(
      join(testRoot, 'src', 'lib', 'server', 'emails', 'index.ts'),
      'export const sender = "from-emails";'
    );
    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );

    const result = await esbuild.build({
      stdin: {
        contents: `import { sender } from '#lib/server/emails';\nglobalThis.sender = sender;`,
        resolveDir: testRoot,
        sourcefile: 'workflow.ts',
        loader: 'ts',
      },
      absWorkingDir: testRoot,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      write: false,
      logLevel: 'silent',
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          sideEffectEntries: sideEffectEntries.map((entry) =>
            join(testRoot, entry)
          ),
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    expect(result.outputFiles[0].text).toContain('from-emails');
  });

  describe('package.json subpath imports with the workflow bundle options', () => {
    beforeEach(() => {
      applySwcTransformMock.mockImplementation(
        async (_filename: string, source: string) => ({
          code: source,
          workflowManifest: {},
        })
      );
    });

    // Mirrors the esbuild options of the workflow bundle in base-builder.ts.
    function buildWorkflowBundle(
      contents: string,
      sideEffectEntries: string[]
    ) {
      return esbuild.build({
        stdin: {
          contents,
          resolveDir: testRoot,
          sourcefile: 'workflow.ts',
          loader: 'ts',
        },
        absWorkingDir: testRoot,
        bundle: true,
        format: 'cjs',
        platform: 'neutral',
        mainFields: ['module', 'main'],
        conditions: ['workflow'],
        resolveExtensions: [
          '.ts',
          '.tsx',
          '.mts',
          '.cts',
          '.js',
          '.jsx',
          '.mjs',
          '.cjs',
        ],
        write: false,
        logLevel: 'silent',
        plugins: [
          createSwcPlugin({
            mode: 'workflow',
            sideEffectEntries: sideEffectEntries.map((entry) =>
              join(testRoot, entry)
            ),
          }),
        ],
      });
    }

    it.each([
      ['without', []],
      ['with', ['side-effect-entry']],
    ])('keeps esbuild conditions for a dependency conditional import %s sideEffectEntries', async (_, sideEffectEntries) => {
      const pkgDir = join(testRoot, 'node_modules', 'cond-pkg');
      writeFile(
        join(pkgDir, 'package.json'),
        JSON.stringify({
          name: 'cond-pkg',
          type: 'module',
          exports: './index.js',
          imports: {
            '#impl': { node: './node.js', default: './default.js' },
          },
        })
      );
      writeFile(join(pkgDir, 'index.js'), "export { impl } from '#impl';");
      writeFile(join(pkgDir, 'node.js'), 'export const impl = "node-impl";');
      writeFile(
        join(pkgDir, 'default.js'),
        'export const impl = "default-impl";'
      );

      const result = await buildWorkflowBundle(
        "import { impl } from 'cond-pkg';\nglobalThis.impl = impl;",
        sideEffectEntries
      );

      expect(result.errors).toHaveLength(0);
      expect(result.outputFiles[0].text).toContain('default-impl');
      expect(result.outputFiles[0].text).not.toContain('node-impl');
    });

    it.each([
      ['without', []],
      ['with', ['side-effect-entry']],
    ])('keeps the workflow condition for a local conditional import %s sideEffectEntries', async (_, sideEffectEntries) => {
      writeFile(
        join(testRoot, 'package.json'),
        JSON.stringify({
          imports: {
            '#impl': {
              workflow: './src/workflow.js',
              node: './src/node.js',
              default: './src/default.js',
            },
          },
        })
      );
      writeFile(
        join(testRoot, 'src', 'workflow.js'),
        'export const impl = "workflow-impl";'
      );
      writeFile(
        join(testRoot, 'src', 'node.js'),
        'export const impl = "node-impl";'
      );
      writeFile(
        join(testRoot, 'src', 'default.js'),
        'export const impl = "default-impl";'
      );

      const result = await buildWorkflowBundle(
        "import { impl } from '#impl';\nglobalThis.impl = impl;",
        sideEffectEntries
      );

      expect(result.errors).toHaveLength(0);
      expect(result.outputFiles[0].text).toContain('workflow-impl');
      expect(result.outputFiles[0].text).not.toContain('node-impl');
    });

    it('adds the extension lookup to an extensionless local subpath import', async () => {
      writeFile(
        join(testRoot, 'package.json'),
        JSON.stringify({ imports: { '#lib/*': './src/lib/*' } })
      );
      writeFile(
        join(testRoot, 'src', 'lib', 'foo.ts'),
        'export const foo = "from-foo-ts";'
      );

      const result = await buildWorkflowBundle(
        "import { foo } from '#lib/foo';\nglobalThis.foo = foo;",
        []
      );

      expect(result.errors).toHaveLength(0);
      expect(result.outputFiles[0].text).toContain('from-foo-ts');
    });

    it('applies the workflow condition in the extension lookup', async () => {
      writeFile(
        join(testRoot, 'package.json'),
        JSON.stringify({
          imports: {
            '#lib/*': {
              workflow: './src/workflow/*',
              default: './src/default/*',
            },
          },
        })
      );
      writeFile(
        join(testRoot, 'src', 'workflow', 'foo.ts'),
        'export const foo = "workflow-foo";'
      );
      writeFile(
        join(testRoot, 'src', 'default', 'foo.ts'),
        'export const foo = "default-foo";'
      );

      const result = await buildWorkflowBundle(
        "import { foo } from '#lib/foo';\nglobalThis.foo = foo;",
        []
      );

      expect(result.errors).toHaveLength(0);
      expect(result.outputFiles[0].text).toContain('workflow-foo');
      expect(result.outputFiles[0].text).not.toContain('default-foo');
    });

    it('leaves extensionless subpath imports inside node_modules to esbuild', async () => {
      const pkgDir = join(testRoot, 'node_modules', 'loose-pkg');
      writeFile(
        join(pkgDir, 'package.json'),
        JSON.stringify({
          name: 'loose-pkg',
          type: 'module',
          exports: './index.js',
          imports: { '#lib/*': './lib/*' },
        })
      );
      writeFile(join(pkgDir, 'index.js'), "export { foo } from '#lib/foo';");
      writeFile(join(pkgDir, 'lib', 'foo.js'), 'export const foo = 1;');

      await expect(
        buildWorkflowBundle(
          "import { foo } from 'loose-pkg';\nglobalThis.foo = foo;",
          []
        )
      ).rejects.toThrow(/Could not resolve "#lib\/foo"/);
    });
  });

  it('drops bare imports when sideEffectEntries is NOT provided for sideEffects:false packages', async () => {
    const sideEffectCode =
      'globalThis.__registered = globalThis.__registered || [];\nglobalThis.__registered.push("my-pkg");';
    createSideEffectsFalsePackage('my-dropped-pkg', sideEffectCode);

    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );

    const result = await esbuild.build({
      stdin: {
        contents: `import 'my-dropped-pkg';`,
        resolveDir: testRoot,
        sourcefile: 'virtual-entry.js',
        loader: 'js',
      },
      absWorkingDir: testRoot,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      write: false,
      treeShaking: true,
      logLevel: 'silent',
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    // Without sideEffectEntries, esbuild drops the bare import
    expect(output).not.toContain('__registered');
  });

  it('produces no warnings for sideEffectEntries packages', async () => {
    const sideEffectCode =
      'globalThis.__registered = globalThis.__registered || [];\nglobalThis.__registered.push("warned-pkg");';
    const entryPath = createSideEffectsFalsePackage(
      'my-warned-pkg',
      sideEffectCode
    );

    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );

    const result = await esbuild.build({
      stdin: {
        contents: `import 'my-warned-pkg';`,
        resolveDir: testRoot,
        sourcefile: 'virtual-entry.js',
        loader: 'js',
      },
      absWorkingDir: testRoot,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      write: false,
      treeShaking: true,
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          sideEffectEntries: [entryPath],
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    // No "ignored-bare-import" warnings should be produced
    const sideEffectWarnings = result.warnings.filter(
      (w) => w.id === 'ignored-bare-import'
    );
    expect(sideEffectWarnings).toHaveLength(0);
  });

  it('preserves bare imports with entriesToBundle and sideEffectEntries together', async () => {
    const sideEffectCode =
      'globalThis.__registered = globalThis.__registered || [];\nglobalThis.__registered.push("bundled-pkg");';
    const entryPath = createSideEffectsFalsePackage(
      'my-bundled-pkg',
      sideEffectCode
    );

    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );

    const outdir = join(testRoot, 'out');
    const stepFile = join(testRoot, 'src', 'step.ts');
    writeFile(
      stepFile,
      `import 'my-bundled-pkg';\nexport const POST = () => {};`
    );

    const result = await esbuild.build({
      entryPoints: [stepFile],
      absWorkingDir: testRoot,
      outdir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      treeShaking: true,
      logLevel: 'silent',
      plugins: [
        createSwcPlugin({
          mode: 'step',
          entriesToBundle: [stepFile, entryPath],
          outdir,
          sideEffectEntries: [entryPath],
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    // The registration code should be bundled in
    expect(output).toContain('__registered');
  });

  it('preserves bare imports for local files with sideEffects:false in their parent package.json', async () => {
    // Simulate a workspace package with sideEffects: false
    const pkgDir = join(testRoot, 'packages', 'shared');
    writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@myorg/shared',
        version: '1.0.0',
        sideEffects: false,
        main: 'index.js',
      })
    );
    const sharedEntry = join(pkgDir, 'index.js');
    writeFile(sharedEntry, 'globalThis.__sharedRegistered = true;');

    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );

    // Use a relative import to the local file (like the virtual entry does for local files)
    const result = await esbuild.build({
      stdin: {
        contents: `import './packages/shared/index.js';`,
        resolveDir: testRoot,
        sourcefile: 'virtual-entry.js',
        loader: 'js',
      },
      absWorkingDir: testRoot,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      write: false,
      treeShaking: true,
      logLevel: 'silent',
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          sideEffectEntries: [sharedEntry],
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    expect(output).toContain('__sharedRegistered');
  });

  it('keeps legacy entry resolution when instrumentation is not configured', async () => {
    const entryPath = createSideEffectsFalsePackage(
      'entry-pkg',
      'globalThis.__originalRegistration = true;'
    );
    writeFile(join(testRoot, 'aliased.js'), 'globalThis.__aliasLoaded = true;');
    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );

    const result = await esbuild.build({
      stdin: { contents: `import 'entry-pkg';`, resolveDir: testRoot },
      absWorkingDir: testRoot,
      alias: { 'entry-pkg': './aliased.js' },
      bundle: true,
      write: false,
      logLevel: 'silent',
      plugins: [
        createSwcPlugin({ mode: 'step', sideEffectEntries: [entryPath] }),
      ],
    });

    expect(result.outputFiles[0].text).toContain('__originalRegistration');
    expect(result.outputFiles[0].text).not.toContain('__aliasLoaded');
  });

  it('preserves aliased side-effect entries and their suffixes', async () => {
    const entryPath = join(testRoot, 'setup.ts');
    writeFile(
      join(testRoot, 'package.json'),
      JSON.stringify({ sideEffects: false })
    );
    writeFile(entryPath, 'globalThis.__aliasSetup = true;');
    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );
    const result = await esbuild.build({
      stdin: { contents: `import '@setup?version=1';`, resolveDir: testRoot },
      absWorkingDir: testRoot,
      tsconfigRaw: {
        compilerOptions: { baseUrl: '.', paths: { '@setup': ['./setup.ts'] } },
      },
      bundle: true,
      write: false,
      metafile: true,
      logLevel: 'silent',
      plugins: [
        createSwcPlugin({
          mode: 'step',
          instrumentationSideEffectEntries: [entryPath],
        }),
      ],
    });
    expect(result.outputFiles[0].text).toContain('__aliasSetup');
    expect(Object.keys(result.metafile.inputs)).toContain('setup.ts?version=1');
  });

  it('honors an explicitly external alias even when its target is a side-effect entry', async () => {
    const entryPath = join(testRoot, 'setup.ts');
    writeFile(entryPath, 'globalThis.__shouldStayExternal = true;');
    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );
    const result = await esbuild.build({
      stdin: { contents: `import '@setup';`, resolveDir: testRoot },
      absWorkingDir: testRoot,
      tsconfigRaw: {
        compilerOptions: { baseUrl: '.', paths: { '@setup': ['./setup.ts'] } },
      },
      external: ['@setup'],
      bundle: true,
      format: 'esm',
      write: false,
      logLevel: 'silent',
      plugins: [
        createSwcPlugin({
          mode: 'step',
          instrumentationSideEffectEntries: [entryPath],
        }),
      ],
    });
    expect(result.outputFiles[0].text).toContain('import "@setup"');
    expect(result.outputFiles[0].text).not.toContain('__shouldStayExternal');
  });

  it('does not override sideEffects for non-entry modules', async () => {
    // Create two packages - one is a side-effect entry, one is not
    const sideEffectCode = 'globalThis.__entryRegistered = true;';
    const entryPath = createSideEffectsFalsePackage(
      'entry-pkg',
      sideEffectCode
    );

    const nonEntryCode = 'globalThis.__nonEntryRegistered = true;';
    createSideEffectsFalsePackage('non-entry-pkg', nonEntryCode);

    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );

    const result = await esbuild.build({
      stdin: {
        contents: `import 'entry-pkg';\nimport 'non-entry-pkg';`,
        resolveDir: testRoot,
        sourcefile: 'virtual-entry.js',
        loader: 'js',
      },
      absWorkingDir: testRoot,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      write: false,
      treeShaking: true,
      logLevel: 'silent',
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          // Only entry-pkg is listed, non-entry-pkg is not
          sideEffectEntries: [entryPath],
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    const output = result.outputFiles[0].text;
    // entry-pkg should be preserved
    expect(output).toContain('__entryRegistered');
    // non-entry-pkg should be dropped (sideEffects: false is respected)
    expect(output).not.toContain('__nonEntryRegistered');
  });
});

describe('createSwcPlugin projectRoot', () => {
  let testRoot: string;

  beforeEach(() => {
    testRoot = mkdtempSync(join(realTmpdir, 'workflow-swc-plugin-'));
    applySwcTransformMock.mockReset();
    applySwcTransformMock.mockImplementation(
      async (_filename: string, source: string) => ({
        code: source,
        workflowManifest: {},
      })
    );
  });

  afterEach(() => {
    rmSync(testRoot, { recursive: true, force: true });
  });

  function setupFixture() {
    const appRoot = join(testRoot, 'apps', 'chat');
    const packageRoot = join(testRoot, 'packages', 'vade');
    const workflowFile = join(
      packageRoot,
      'src',
      'internal',
      'message',
      'workflow',
      'handle-message.ts'
    );

    writeFile(
      workflowFile,
      `export async function handleMessageWorkflow(message) {
  "use workflow";

  return message;
}
`
    );

    return {
      appRoot,
      packageRoot,
      workflowFile,
    };
  }

  it('passes the explicit projectRoot through to applySwcTransform', async () => {
    const fixture = setupFixture();

    const result = await esbuild.build({
      entryPoints: [fixture.workflowFile],
      absWorkingDir: fixture.packageRoot,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          projectRoot: fixture.appRoot,
          workflowManifest: {},
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    expect(applySwcTransformMock).toHaveBeenCalledWith(
      'src/internal/message/workflow/handle-message.ts',
      expect.stringContaining('"use workflow"'),
      'workflow',
      fixture.workflowFile,
      fixture.appRoot,
      fixture.appRoot,
      {
        sourceMaps: false,
        preserveSideEffectImports: false,
        preserveModuleSideEffects: false,
      }
    );
  });

  it('asks applySwcTransform for a source map when the build emits one', async () => {
    const fixture = setupFixture();

    const result = await esbuild.build({
      entryPoints: [fixture.workflowFile],
      absWorkingDir: fixture.packageRoot,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      sourcemap: 'inline',
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          projectRoot: fixture.appRoot,
          workflowManifest: {},
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    expect(applySwcTransformMock).toHaveBeenCalledWith(
      'src/internal/message/workflow/handle-message.ts',
      expect.stringContaining('"use workflow"'),
      'workflow',
      fixture.workflowFile,
      fixture.appRoot,
      fixture.appRoot,
      {
        sourceMaps: true,
        preserveSideEffectImports: false,
        preserveModuleSideEffects: false,
      }
    );
  });

  it('passes an explicit moduleSpecifierRoot separately from projectRoot', async () => {
    const fixture = setupFixture();
    const tracingRoot = testRoot;

    const result = await esbuild.build({
      entryPoints: [fixture.workflowFile],
      absWorkingDir: fixture.packageRoot,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          projectRoot: tracingRoot,
          moduleSpecifierRoot: fixture.appRoot,
          workflowManifest: {},
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    expect(applySwcTransformMock).toHaveBeenCalledWith(
      'src/internal/message/workflow/handle-message.ts',
      expect.stringContaining('"use workflow"'),
      'workflow',
      fixture.workflowFile,
      tracingRoot,
      fixture.appRoot,
      {
        sourceMaps: false,
        preserveSideEffectImports: false,
        preserveModuleSideEffects: false,
      }
    );
  });

  it('defaults the transform projectRoot to absWorkingDir', async () => {
    const fixture = setupFixture();

    const result = await esbuild.build({
      entryPoints: [fixture.workflowFile],
      absWorkingDir: fixture.packageRoot,
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          workflowManifest: {},
        }),
      ],
    });

    expect(result.errors).toHaveLength(0);
    expect(applySwcTransformMock).toHaveBeenCalledWith(
      'src/internal/message/workflow/handle-message.ts',
      expect.stringContaining('"use workflow"'),
      'workflow',
      fixture.workflowFile,
      fixture.packageRoot,
      fixture.packageRoot,
      {
        sourceMaps: false,
        preserveSideEffectImports: false,
        preserveModuleSideEffects: false,
      }
    );
  });
});
