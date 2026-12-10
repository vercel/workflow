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

  it('rewrites path-aliased imports to relative paths', async () => {
    const outdir = join(testRoot, 'out');
    const srcDir = join(testRoot, 'src');
    const libDir = join(srcDir, 'lib');
    const stepFile = join(srcDir, 'step.ts');

    writeFile(join(libDir, 'config.ts'), 'export const config = {};');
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
    expect(output).toContain('/lib/config.js');
    expect(output).not.toContain('@/lib/config');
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
      fixture.appRoot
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
      fixture.appRoot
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
      fixture.packageRoot
    );
  });
});
