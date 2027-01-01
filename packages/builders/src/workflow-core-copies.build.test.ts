import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  findWorkflowCoreCopyVersions,
  workflowCoreCopyMarker,
} from '@workflow/core/copy-marker';
import * as esbuild from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseBuilder } from './base-builder.js';
import type { StandaloneConfig } from './types.js';
import { ALLOW_MIXED_WORKFLOW_CORE_VERSIONS_ENV } from './workflow-core-copies.js';

/**
 * Reproduces a deployment that bundles two releases of `@workflow/core`, the
 * cause of `CORRUPTED_EVENT_LOG` failures when a run written by one release is
 * replayed by the other, and checks that the build now refuses it.
 *
 * The fixture is a project on core 5.9.1 whose step imports two packages that
 * each bring their own core:
 *
 * - `legacy-audit` pins core 5.7.0 and gets a nested copy, from before core
 *   carried a copy marker. Found through the bundle's inputs.
 * - `vendored-agent` compiles core 5.8.0 into its own `dist`, the way eve
 *   vendors it. There is no `@workflow/core` package.json to read, so it is
 *   found by its copy marker in the output.
 */

class TestBuilder extends BaseBuilder {
  async build(): Promise<void> {}

  createSteps(stepFile: string, outfile: string) {
    return this.createStepsBundle({
      inputFiles: [stepFile],
      outfile,
    });
  }
}

const realTmpdir = realpathSync(tmpdir());

function writeFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf-8');
}

/** A minimal `@workflow/core` release, with or without the copy marker. */
function writeCore(dir: string, version: string, { marker = true } = {}) {
  writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: '@workflow/core',
      version,
      type: 'module',
      exports: { '.': './dist/index.js' },
    })
  );
  writeFile(
    join(dir, 'dist', 'index.js'),
    marker
      ? `const WORKFLOW_CORE_COPY_MARKER = ${JSON.stringify(workflowCoreCopyMarker(version))};\nglobalThis.__coreCopies = [...(globalThis.__coreCopies ?? []), WORKFLOW_CORE_COPY_MARKER];\nexport const version = ${JSON.stringify(version)};\n`
      : `export const version = ${JSON.stringify(version)};\n`
  );
}

describe('mixed @workflow/core versions in one build', () => {
  let root: string;
  let outfile: string;
  let builder: TestBuilder;

  beforeEach(() => {
    root = mkdtempSync(join(realTmpdir, 'workflow-core-copies-'));
    outfile = join(root, '.workflow', 'steps.mjs');
    builder = new TestBuilder({
      buildTarget: 'standalone',
      workingDir: root,
      dirs: ['.'],
      stepsBundlePath: outfile,
      workflowsBundlePath: join(root, '.workflow', 'workflows.mjs'),
      webhookBundlePath: join(root, '.workflow', 'webhook.mjs'),
    } satisfies StandaloneConfig);

    // The project's own workflow install, on core 5.9.1.
    writeFile(
      join(root, 'node_modules', 'workflow', 'package.json'),
      JSON.stringify({ name: 'workflow', version: '5.9.1', type: 'module' })
    );
    writeFile(
      join(root, 'node_modules', 'workflow', 'internal', 'builtins.js'),
      "import { version } from '@workflow/core';\nexport const __builtins = version;\n"
    );
    writeCore(join(root, 'node_modules', '@workflow', 'core'), '5.9.1');
    // Stands in for the project's own runtime imports of core.
    writeFile(
      join(root, 'node_modules', 'workflow-core-version', 'package.json'),
      JSON.stringify({
        name: 'workflow-core-version',
        type: 'module',
        main: 'index.js',
      })
    );
    writeFile(
      join(root, 'node_modules', 'workflow-core-version', 'index.js'),
      "import { version } from '@workflow/core';\nexport const coreVersion = () => version;\n"
    );

    // A dependency that pins an older workflow and gets a nested copy.
    const legacy = join(root, 'node_modules', 'legacy-audit');
    writeFile(
      join(legacy, 'package.json'),
      JSON.stringify({
        name: 'legacy-audit',
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
        dependencies: { '@workflow/core': '5.7.0' },
      })
    );
    writeFile(
      join(legacy, 'index.js'),
      "import { version } from '@workflow/core';\nexport const auditCore = () => version;\n"
    );
    writeCore(join(legacy, 'node_modules', '@workflow', 'core'), '5.7.0', {
      marker: false,
    });

    // A package that compiles its own core into dist, like eve.
    const vendored = join(root, 'node_modules', 'vendored-agent');
    writeFile(
      join(vendored, 'package.json'),
      JSON.stringify({
        name: 'vendored-agent',
        version: '1.4.0',
        type: 'module',
        main: 'dist/index.js',
      })
    );
    writeFile(
      join(vendored, 'dist', 'index.js'),
      "import { version } from './compiled/@workflow/core/dist/index.js';\nexport const agentCore = () => version;\n"
    );
    writeCore(join(vendored, 'dist', 'compiled', '@workflow', 'core'), '5.8.0');
    // Vendored output has no package.json of its own; drop the one writeCore
    // wrote so only the marker can identify it.
    rmSync(
      join(vendored, 'dist', 'compiled', '@workflow', 'core', 'package.json')
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    delete process.env[ALLOW_MIXED_WORKFLOW_CORE_VERSIONS_ENV];
    vi.restoreAllMocks();
  });

  /** A step that calls `uses`, each imported from the named package. */
  function writeStep(uses: Record<string, string>) {
    const stepFile = join(root, 'src', 'step.ts');
    const imports = Object.entries(uses)
      .map(([name, pkg]) => `import { ${name} } from '${pkg}';`)
      .join('\n');
    const calls = Object.keys(uses)
      .map((name) => `${name}()`)
      .join(', ');
    writeFile(
      stepFile,
      `${imports}
export async function record(id: string) {
  'use step';
  return [id, ${calls}];
}
`
    );
    return stepFile;
  }

  it('reproduction: without the check, the bundle ships every release side by side', async () => {
    process.env[ALLOW_MIXED_WORKFLOW_CORE_VERSIONS_ENV] = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stepFile = writeStep({
      auditCore: 'legacy-audit',
      agentCore: 'vendored-agent',
      coreVersion: 'workflow-core-version',
    });

    await builder.createSteps(stepFile, outfile);

    const bundle = readFileSync(outfile, 'utf8');
    // esbuild renames the colliding `version` bindings (`version2`, ...).
    for (const version of ['5.7.0', '5.8.0', '5.9.1']) {
      expect(bundle).toMatch(new RegExp(`var version\\d* = "${version}"`));
    }
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('more than one version of @workflow/core')
    );
  });

  it('fails the build when a dependency installs an older core', async () => {
    const stepFile = writeStep({
      auditCore: 'legacy-audit',
      coreVersion: 'workflow-core-version',
    });

    const error = await builder.createSteps(stepFile, outfile).then(
      () => undefined,
      (err: unknown) => err as Error
    );

    expect(error?.name).toBe('WorkflowBuildError');
    expect(error?.message).toContain(
      'This build bundles more than one version of @workflow/core'
    );
    expect(error?.message).toContain(
      '5.7.0: node_modules/legacy-audit/node_modules/@workflow/core'
    );
    expect(error?.message).toContain('5.9.1: ');
    expect(error?.message).toContain('CORRUPTED_EVENT_LOG');
  });

  it('fails the build when a package vendors a different core into its dist', async () => {
    const stepFile = writeStep({
      agentCore: 'vendored-agent',
      coreVersion: 'workflow-core-version',
    });

    const error = await builder.createSteps(stepFile, outfile).then(
      () => undefined,
      (err: unknown) => err as Error
    );

    expect(error?.name).toBe('WorkflowBuildError');
    expect(error?.message).toContain('5.8.0: .workflow/steps.mjs');
    expect(error?.message).toContain('5.9.1: ');
  });

  it('passes when an older core is imported but tree-shaken out', async () => {
    // Re-exports from its nested core 5.7.0, but the step only uses `label`,
    // so none of 5.7.0's code reaches the bundle.
    const lib = join(root, 'node_modules', 'legacy-reexport');
    writeFile(
      join(lib, 'package.json'),
      JSON.stringify({
        name: 'legacy-reexport',
        type: 'module',
        main: 'index.js',
        sideEffects: false,
      })
    );
    writeFile(
      join(lib, 'index.js'),
      "export { version as legacyVersion } from '@workflow/core';\nexport const label = () => 'legacy';\n"
    );
    writeCore(join(lib, 'node_modules', '@workflow', 'core'), '5.7.0', {
      marker: false,
    });
    writeFile(
      join(lib, 'node_modules', '@workflow', 'core', 'package.json'),
      JSON.stringify({
        name: '@workflow/core',
        version: '5.7.0',
        type: 'module',
        exports: { '.': './dist/index.js' },
        sideEffects: false,
      })
    );
    const stepFile = writeStep({
      label: 'legacy-reexport',
      coreVersion: 'workflow-core-version',
    });

    await builder.createSteps(stepFile, outfile);

    expect(readFileSync(outfile, 'utf8')).not.toContain('"5.7.0"');
  });

  it('passes when every import resolves to the same core', async () => {
    writeFile(
      join(root, 'node_modules', 'same-core-lib', 'package.json'),
      JSON.stringify({ name: 'same-core-lib', type: 'module', main: 'i.js' })
    );
    writeFile(
      join(root, 'node_modules', 'same-core-lib', 'i.js'),
      "import { version } from '@workflow/core';\nexport const v = () => version;\n"
    );
    const stepFile = writeStep({
      v: 'same-core-lib',
      coreVersion: 'workflow-core-version',
    });

    await builder.createSteps(stepFile, outfile);

    expect(findWorkflowCoreCopyVersions(readFileSync(outfile))).toEqual([
      '5.9.1',
    ]);
  });
});

describe('@workflow/core copy marker', () => {
  it('survives bundling and minification of the real runtime', async () => {
    const require = createRequire(import.meta.url);
    const corePackageJson = join(
      dirname(require.resolve('@workflow/core')),
      '..',
      'package.json'
    );
    const { version } = JSON.parse(readFileSync(corePackageJson, 'utf8')) as {
      version: string;
    };
    for (const minify of [false, true]) {
      const result = await esbuild.build({
        stdin: {
          contents:
            "export { workflowEntrypoint } from '@workflow/core/runtime';",
          resolveDir: import.meta.dirname,
          loader: 'js',
        },
        bundle: true,
        platform: 'node',
        format: 'esm',
        minify,
        write: false,
        logLevel: 'silent',
        external: ['@aws-sdk/*'],
      });
      expect(
        findWorkflowCoreCopyVersions(result.outputFiles[0].contents)
      ).toEqual([version]);
    }
  });
});
